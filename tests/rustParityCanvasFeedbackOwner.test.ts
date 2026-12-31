/*
 * DIA-209 under CANVAS_OWNER=rust: the Node worker claims, fails, retries and
 * completes task feedback through the Rust internal API, never writing the
 * feedback rows itself.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres, type TestDatabase } from './realPostgres.ts'
import { StubModel, StubRefusal } from './stubModel.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = Boolean(binary && (url || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-feedback-owner-secret-for-tests'
const SECRET = Buffer.alloc(64, 'e')
const PASSWORD = 'password12345'

describe.skipIf(!available)('task feedback through Rust and the Node worker', () => {
  let local: LocalPostgres | undefined
  let stub: StubModel
  let dir: string

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    stub = await StubModel.start()
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-feedback-owner-'))
  }, 120_000)
  afterAll(async () => {
    await stub?.stop()
    await local?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  let fileCount = 0
  function versionsFile(): string {
    const file = path.join(dir, `versions-${++fileCount}`)
    writeFileSync(file, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 65_536)]))
    return file
  }
  const nodeEnv = (db: TestDatabase, file: string) => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH,
    CANVAS_VERSIONS_FILE: file,
    CANVAS_OWNER: 'rust',
    RUST_SERVER_BIN: BIN,
    RESIDENT_TASK_LIMIT: '25',
    DOOP_RUNNER_LEASE_MS: '1200',
    ...stub.tierEnv(),
  })

  async function signIn(server: Server, email: string, name: string): Promise<Client> {
    const client = new Client(server)
    const res = await client.post('/api/auth/sign-up/email', { email, password: PASSWORD, name })
    if (res.status !== 200) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`)
    return client
  }

  async function auditFeedback(db: TestDatabase) {
    await db.pg.query('create table writer_audit (tbl text, op text, writer text)')
    await db.pg.query(
      `create function record_writer() returns trigger language plpgsql as $$
       begin
         insert into writer_audit values (
           tg_table_name,
           tg_op,
           case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end);
         return coalesce(new, old);
       end $$`,
    )
    await db.pg.query(
      `create trigger writer_audit_feedback after insert or update or delete on feedback
       for each row execute function record_writer()`,
    )
  }

  async function seedTask(db: TestDatabase, canvasId: string) {
    await db.pg.query(
      `insert into tasks (id, canvas_id, agent_name, color, status, started_at, auto)
       values ('feedback-task', $1, 'Diazo', '#E8650A', 'Working on it', $2, false)`,
      [canvasId, Date.now()],
    )
    await db.pg.query("delete from writer_audit where writer = 'node'")
  }

  it('fails and retries task feedback through Rust and finishes on the worker', async () => {
    const db = await startPostgresDatabase(url || local!.url)
    let server: Server | undefined
    try {
      await auditFeedback(db)
      server = await boot(nodeEnv(db, versionsFile()), undefined, inject('templateDir'))
      const owner = await signIn(server, 'feedback-worker@test.dev', 'Owner')
      const created = await owner.post('/api/canvases', { name: 'Feedback worker' })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string }
      await seedTask(db, canvas.id)
      stub.says(() => {
        throw new StubRefusal(400)
      })
      const added = await owner.post('/api/tasks/feedback-task/feedback', { text: 'Make it blue' })
      expect(added.status, await added.clone().text()).toBe(200)
      const feedback = (await added.json()) as { id: string }
      const failed = await until(async () => {
        const [row] = await db.pg.query<{ failed_at: number | null; failure_reason: string | null }>(
          'select failed_at, failure_reason from feedback where id=$1',
          [feedback.id],
        )
        return row?.failed_at ? row : undefined
      }, 'feedback failed')
      expect(failed.failure_reason).toMatch(/snag|turns|request|Refused/)
      stub.says(() => ({ text: 'Done.' }))
      const retried = await owner.post(`/api/feedback/${feedback.id}/retry`)
      expect(retried.status, await retried.clone().text()).toBe(200)
      const done = await until(async () => {
        const [row] = await db.pg.query<{
          delivered_at: number | null
          claimed_by: string | null
          completed_at: number | null
          failed_at: number | null
          failure_reason: string | null
        }>('select delivered_at, claimed_by, completed_at, failed_at, failure_reason from feedback where id=$1', [
          feedback.id,
        ])
        return row?.completed_at && !row.failed_at ? row : undefined
      }, 'feedback completed')
      expect(done).toMatchObject({ claimed_by: 'Diazo', failed_at: null, failure_reason: null })
      expect(done.delivered_at).toEqual(expect.any(Number))
      const decisions = await until(async () => {
        const rows = await db.pg.query<{ text: string; source: string; from_name: string }>(
          'select text, source, from_name from decisions where canvas_id=$1',
          [canvas.id],
        )
        return rows.length > 0 ? rows : undefined
      }, 'decision captured from feedback')
      expect(decisions).toContainEqual({ text: 'Make it blue', source: 'feedback', from_name: 'Owner' })
      const writers = await db.pg.query<{ writer: string }>(
        "select distinct writer from writer_audit where tbl = 'feedback'",
      )
      expect(writers.map((row) => row.writer)).toEqual(['rust'])
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('reconciles interrupted feedback in Rust at boot', async () => {
    const db = await startPostgresDatabase(url || local!.url)
    let first: Server | undefined
    let second: Server | undefined
    try {
      await auditFeedback(db)
      first = await boot(nodeEnv(db, versionsFile()), undefined, inject('templateDir'))
      const owner = await signIn(first, 'feedback-boot@test.dev', 'Owner')
      const created = await owner.post('/api/canvases', { name: 'Feedback boot' })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string }
      first.stop()
      await first.stopped
      first = undefined
      const now = Date.now()
      await db.pg.query(
        `insert into feedback (id, task_id, canvas_id, agent_name, target_agent, from_name, from_user_id,
           text, at, delivered_at, claimed_by)
         values ('interrupted-feedback', 'feedback-task', $1, 'Diazo', 'Diazo', 'Owner', 'owner-id',
           'Keep it readable', $2, $3, 'Diazo')`,
        [canvas.id, now - 1000, now - 500],
      )
      await db.pg.query("delete from writer_audit where writer = 'node'")
      second = await boot(nodeEnv(db, versionsFile()), undefined, inject('templateDir'))
      const failed = await until(async () => {
        const [row] = await db.pg.query<{ failed_at: number | null; failure_reason: string | null }>(
          'select failed_at, failure_reason from feedback where id=$1',
          ['interrupted-feedback'],
        )
        return row?.failed_at ? row : undefined
      }, 'interrupted feedback reconciled')
      expect(failed.failure_reason).toBe('Interrupted by a server restart. Retry when you are ready.')
      const writers = await db.pg.query<{ writer: string }>(
        "select distinct writer from writer_audit where tbl = 'feedback'",
      )
      expect(writers.map((row) => row.writer)).toEqual(['rust'])
    } finally {
      if (first) {
        first.stop()
        await first.stopped
      }
      if (second) {
        second.stop()
        await second.stopped
      }
      await db.remove()
    }
  })
})
