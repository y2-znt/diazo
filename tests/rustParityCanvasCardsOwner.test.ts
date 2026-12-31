/*
 * DIA-209 under CANVAS_OWNER=rust: a card queued and worked by the Node
 * resident reaches its `tasks` row only through the Rust internal API.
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
const AUTH = 'canvas-cards-owner-secret-for-tests'
const SECRET = Buffer.alloc(64, 'd')
const PASSWORD = 'password12345'

describe.skipIf(!available)('board cards through Rust and the Node worker', () => {
  let local: LocalPostgres | undefined
  let stub: StubModel
  let dir: string

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    stub = await StubModel.start()
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-cards-owner-'))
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

  async function auditTasks(db: TestDatabase) {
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
    for (const table of ['tasks', 'chat_messages']) {
      await db.pg.query(
        `create trigger writer_audit_${table} after insert or update or delete on ${table}
         for each row execute function record_writer()`,
      )
    }
  }

  it('claims, works and completes a card without Node writing its task row', async () => {
    const db = await startPostgresDatabase(url || local!.url)
    const file = versionsFile()
    let server: Server | undefined
    const html = '<!doctype html><html><body><h1>Hello</h1></body></html>'
    try {
      await auditTasks(db)
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const owner = await signIn(server, 'cards-worker@test.dev', 'Owner')
      const created = await owner.post('/api/canvases', { name: 'Worker cards' })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string }
      const frame = (await (
        await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Home', width: 800, height: 600, html })
      ).json()) as { id: string }
      const room = await owner.room(canvas.id)
      try {
        stub.says((turn) => {
          if (turn.since.length === 0) {
            return {
              calls: [{ name: 'edit_frame_html', args: { frame_id: frame.id, find: 'Hello', replace: 'Hi' } }],
            }
          }
          return { text: 'Done.' }
        })
        const queued = await owner.post(`/api/canvases/${canvas.id}/cards`, { title: 'Greet the visitor' })
        expect(queued.status, await queued.clone().text()).toBe(200)
        const card = (await queued.json()) as { id: string }
        const done = await until(async () => {
          const [row] = await db.pg.query<{
            agent_name: string
            claimed_at: string | null
            ended_at: string | null
            failed_at: string | null
            status: string
          }>('select agent_name, claimed_at, ended_at, failed_at, status from tasks where id=$1', [card.id])
          return row?.ended_at ? row : undefined
        }, 'card finished')
        expect(done).toMatchObject({ agent_name: 'Diazo', failed_at: null, status: 'Greet the visitor' })
        expect(done.claimed_at).not.toBeNull()
        await until(async () => {
          const [row] = await db.pg.query<{ state: string }>('select state from runs where task_id=$1', [card.id])
          return row && ['needs_review', 'done'].includes(row.state) ? row : undefined
        }, 'card run finished')
        const [updated] = await db.pg.query<{ html: string }>('select html from frames where id=$1', [frame.id])
        expect(updated?.html).toContain('Hi')
        await until(
          () =>
            room.messages.some(
              (m) =>
                m.type === 'task' &&
                (m.task as { id?: string; endedAt?: number }).id === card.id &&
                (m.task as { endedAt?: number }).endedAt,
            ),
          'task room update',
        )
        const init = room.messages.find((m) => m.type === 'init') as { tasks?: unknown[] } | undefined
        expect(Array.isArray(init?.tasks)).toBe(true)
        const writers = await db.pg.query<{ tbl: string; writer: string }>(
          'select distinct tbl, writer from writer_audit order by tbl, writer',
        )
        expect(writers).toEqual([{ tbl: 'tasks', writer: 'rust' }])
      } finally {
        room.close()
      }
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('fails a card through Rust, then retries it and finishes on the worker', async () => {
    const db = await startPostgresDatabase(url || local!.url)
    const file = versionsFile()
    let server: Server | undefined
    const html = '<!doctype html><html><body><h1>Hello</h1></body></html>'
    try {
      await auditTasks(db)
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const owner = await signIn(server, 'cards-retry@test.dev', 'Owner')
      const created = await owner.post('/api/canvases', { name: 'Retry cards' })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string }
      const frame = (await (
        await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Home', width: 800, height: 600, html })
      ).json()) as { id: string }
      stub.says(() => {
        throw new StubRefusal(400)
      })
      const queued = await owner.post(`/api/canvases/${canvas.id}/cards`, { title: 'Break then work' })
      expect(queued.status, await queued.clone().text()).toBe(200)
      const card = (await queued.json()) as { id: string }
      const failed = await until(async () => {
        const [row] = await db.pg.query<{ failed_at: string | null; failure_reason: string | null }>(
          'select failed_at, failure_reason from tasks where id=$1',
          [card.id],
        )
        return row?.failed_at ? row : undefined
      }, 'card failed')
      expect(failed.failure_reason).toMatch(/snag|turns|request|Refused/)
      await until(async () => {
        const [row] = await db.pg.query<{ state: string }>(
          'select state from runs where task_id=$1 order by created_at desc limit 1',
          [card.id],
        )
        return row?.state === 'failed' ? row : undefined
      }, 'failed run')
      stub.says((turn) => {
        if (turn.since.length === 0) {
          return {
            calls: [{ name: 'edit_frame_html', args: { frame_id: frame.id, find: 'Hello', replace: 'Hi' } }],
          }
        }
        return { text: 'Done.' }
      })
      const retried = await owner.post(`/api/canvases/${canvas.id}/cards/${card.id}/retry`)
      expect(retried.status, await retried.clone().text()).toBe(200)
      const done = await until(async () => {
        const [row] = await db.pg.query<{ ended_at: string | null; failed_at: string | null }>(
          'select ended_at, failed_at from tasks where id=$1',
          [card.id],
        )
        return row?.ended_at && !row.failed_at ? row : undefined
      }, 'retried card finished')
      expect(done.ended_at).toEqual(expect.any(Number))
      const writers = await db.pg.query<{ writer: string }>(
        "select distinct writer from writer_audit where tbl = 'tasks'",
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
})
