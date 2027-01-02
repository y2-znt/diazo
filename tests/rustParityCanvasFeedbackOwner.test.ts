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
    for (const table of ['activity', 'decisions']) {
      await db.pg.query(
        `create trigger writer_audit_${table} after insert or update or delete on ${table}
         for each row execute function record_writer()`,
      )
    }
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
      await until(async () => {
        const [row] = await db.pg.query<{ state: string }>(
          "select state from runs where canvas_id=$1 and kind='review' order by created_at desc limit 1",
          [canvas.id],
        )
        return row?.state === 'failed' ? row : undefined
      }, 'review run failed')
      await new Promise((resolve) => setTimeout(resolve, 200))
      const updates = await db.pg.query<{ n: number }>(
        "select count(*)::int as n from writer_audit where tbl='feedback' and op='UPDATE'",
      )
      expect(updates[0]?.n).toBe(2)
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
      const canvasWriters = await db.pg.query<{ tbl: string; writer: string }>(
        "select distinct tbl, writer from writer_audit where tbl in ('activity', 'decisions') order by tbl, writer",
      )
      expect(canvasWriters).toEqual([
        { tbl: 'activity', writer: 'rust' },
        { tbl: 'decisions', writer: 'rust' },
      ])
      const activity = await until(async () => {
        const rows = await db.pg.query<{ message: string }>(
          'select message from activity where canvas_id=$1 order by at',
          [canvas.id],
        )
        const messages = rows.map((row) => row.message)
        return messages.includes('retried agent feedback') &&
          messages.includes('left feedback on Diazo’s task: “Make it blue”')
          ? messages
          : undefined
      }, 'feedback activity written by Rust')
      expect(activity).toEqual(
        expect.arrayContaining(['left feedback on Diazo’s task: “Make it blue”', 'retried agent feedback']),
      )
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

  it('works a claimed card when taking feedback fails, then picks the feedback up later', async () => {
    const db = await startPostgresDatabase(url || local!.url)
    const html = '<!doctype html><html><body><h1>Hello</h1></body></html>'
    let first: Server | undefined
    let second: Server | undefined
    try {
      await auditFeedback(db)
      first = await boot(nodeEnv(db, versionsFile()), undefined, inject('templateDir'))
      const owner = await signIn(first, 'feedback-refused@test.dev', 'Owner')
      const created = await owner.post('/api/canvases', { name: 'Feedback refused' })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string }
      const frame = (await (
        await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Home', width: 800, height: 600, html })
      ).json()) as { id: string }
      const cookies = new Map(owner.cookies)
      const [user] = await db.pg.query<{ id: string }>('select id from "user" where email=$1', [
        'feedback-refused@test.dev',
      ])
      const userId = user!.id
      first.stop()
      await first.stopped
      first = undefined
      const now = Date.now()
      await db.pg.query(
        `insert into tasks (id, canvas_id, agent_name, color, status, started_at, auto, queued_by, queued_by_user_id, pipeline, stage)
         values ('refused-card', $1, '', '#E8650A', 'Edit the frame', $2, false, 'Owner', $3, 'doop', 0)`,
        [canvas.id, now - 1000, userId],
      )
      await db.pg.query(
        `insert into tasks (id, canvas_id, agent_name, color, status, started_at, auto)
         values ('refused-task', $1, 'Diazo', '#E8650A', 'Working', $2, false)`,
        [canvas.id, now - 900],
      )
      await db.pg.query(
        `insert into feedback (id, task_id, canvas_id, agent_name, target_agent, from_name, from_user_id, text, at)
         values ('refused-feedback', 'refused-task', $1, 'Diazo', 'Diazo', 'Owner', $2, 'Fix the corner', $3)`,
        [canvas.id, userId, now - 800],
      )
      await db.pg.query("delete from writer_audit where writer = 'node'")
      await db.pg.query(
        `create function test_refuse_feedback_update() returns trigger language plpgsql as $$
         begin raise exception 'refused for the test'; end $$`,
      )
      await db.pg.query(
        `create trigger test_refuse_feedback_update before update on feedback
         for each row execute function test_refuse_feedback_update()`,
      )
      stub.says((turn) => {
        if (turn.since.length === 0) {
          return {
            calls: [{ name: 'edit_frame_html', args: { frame_id: frame.id, find: 'Hello', replace: 'Hi' } }],
          }
        }
        return { text: 'Done.' }
      })
      second = await boot(nodeEnv(db, versionsFile()), undefined, inject('templateDir'))
      const again = new Client(second)
      again.cookies = cookies
      const cardDone = await until(async () => {
        const [row] = await db.pg.query<{ ended_at: number | null; failed_at: number | null }>(
          'select ended_at, failed_at from tasks where id=$1',
          ['refused-card'],
        )
        return row?.ended_at && !row.failed_at ? row : undefined
      }, 'claimed card finished while feedback take was refused')
      expect(cardDone.ended_at).toEqual(expect.any(Number))
      const [updated] = await db.pg.query<{ html: string }>('select html from frames where id=$1', [frame.id])
      expect(updated?.html).toContain('Hi')
      const [open] = await db.pg.query<{ delivered_at: number | null; failed_at: number | null }>(
        'select delivered_at, failed_at from feedback where id=$1',
        ['refused-feedback'],
      )
      expect(open).toEqual({ delivered_at: null, failed_at: null })
      await db.pg.query('drop trigger test_refuse_feedback_update on feedback')
      await db.pg.query('drop function test_refuse_feedback_update()')
      stub.says(() => ({ text: 'Done.' }))
      const wake = await again.post('/api/tasks/refused-task/feedback', { text: 'Second note' })
      expect(wake.status, await wake.clone().text()).toBe(200)
      await until(async () => {
        const [row] = await db.pg.query<{ completed_at: number | null }>(
          'select completed_at from feedback where id=$1',
          ['refused-feedback'],
        )
        return row?.completed_at ? row : undefined
      }, 'refused feedback picked up on the next sweep')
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
