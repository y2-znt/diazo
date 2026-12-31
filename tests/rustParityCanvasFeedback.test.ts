/*
 * DIA-209 slice 3: task feedback routes and `feedback` rows through the Rust
 * owner, with Node keeping only its memory and runs in step.
 */
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres } from './realPostgres.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = Boolean(binary && (url || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''

describe.skipIf(!available)('Rust task feedback on Postgres', () => {
  let local: LocalPostgres | undefined
  let db: Awaited<ReturnType<typeof startPostgresDatabase>>
  let server: Server
  let owner: Client
  let other: Client
  let fixture: pg.Client
  const env = () => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: 'canvas-feedback-tests-secret-only-for-testing',
    DIAZO_TEST_CANVAS_OWNER: '1',
    DIAZO_TEST_CANVAS_LOAD: '1',
    RESIDENT_TASK_LIMIT: '3',
    ...(BIN ? { RUST_SERVER_BIN: BIN } : {}),
  })

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    db = await startPostgresDatabase(url || local!.url)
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
    for (const table of ['feedback', 'decisions']) {
      await db.pg.query(
        `create trigger writer_audit_${table} after insert or update or delete on ${table}
         for each row execute function record_writer()`,
      )
    }
    server = await boot(env(), undefined, inject('templateDir'))
    owner = await new Client(server).signUp('feedback-owner@test.dev', 'Owner')
    other = await new Client(server).signUp('feedback-other@test.dev', 'Other')
    fixture = new pg.Client({ connectionString: db.pg.url })
    await fixture.connect()
  })

  afterAll(async () => {
    await fixture?.end()
    server?.stop()
    await server?.stopped
    await db?.remove()
    await local?.stop()
  })

  const allowance = async (client: Client) =>
    (await (await client.get('/api/agent-allowance')).json()) as { used: number; limit: number }

  async function canvas(client: Client, name: string) {
    const created = await client.post('/api/canvases', { name })
    expect(created.status, await created.clone().text()).toBe(200)
    return ((await created.json()) as { id: string }).id
  }

  async function seedTask(canvasId: string, id: string) {
    await fixture.query(
      `insert into tasks (id, canvas_id, agent_name, color, status, started_at, auto, runner)
       values ($1, $2, 'Diazo', '#E8650A', 'Working on it', $3, false, $4)`,
      [id, canvasId, Date.now(), JSON.stringify({ provider: 'openai-key', model: 'gpt-5' })],
    )
    await db.pg.query("delete from writer_audit where writer = 'node'")
  }

  it('adds and retries feedback through Rust, synced to Node memory and the room', async () => {
    const canvasId = await canvas(owner, 'Feedback')
    await seedTask(canvasId, 'task-feedback')
    const room = await owner.room(canvasId)
    try {
      const missing = await owner.post('/api/tasks/missing-task/feedback', { text: 'Hello' })
      expect([missing.status, await missing.json()]).toEqual([404, { error: 'task not found' }])
      const stranger = await other.post('/api/tasks/task-feedback/feedback', { text: 'Hello' })
      expect([stranger.status, await stranger.json()]).toEqual([
        403,
        { error: 'this canvas is private — ask the owner for access' },
      ])
      expect(await allowance(owner)).toMatchObject({ used: 0, limit: 3 })
      const empty = await owner.post('/api/tasks/task-feedback/feedback', { text: '   ' })
      expect([empty.status, await empty.json()]).toEqual([400, { error: 'empty text' }])
      expect(await allowance(owner)).toMatchObject({ used: 0, limit: 3 })
      const added = await owner.post('/api/tasks/task-feedback/feedback', { text: '  Make it green  ' })
      expect(added.status, await added.clone().text()).toBe(200)
      const first = (await added.json()) as Record<string, unknown>
      expect(first).toMatchObject({
        taskId: 'task-feedback',
        canvasId,
        agentName: 'Diazo',
        targetAgent: 'Diazo',
        from: 'Owner',
        fromUserId: expect.any(String),
        runner: { provider: 'openai-key', model: 'gpt-5' },
        text: 'Make it green',
        at: expect.any(Number),
      })
      expect(first.deliveredAt).toBeUndefined()
      expect(await allowance(owner)).toMatchObject({ used: 1, limit: 3 })
      const [row] = await db.pg.query<{ target_agent: string; text: string }>(
        'select target_agent, text from feedback where id = $1',
        [first.id],
      )
      expect(row).toEqual({ target_agent: 'Diazo', text: 'Make it green' })
      await until(
        () => room.messages.some((m) => m.type === 'feedback' && (m.feedback as { id?: string }).id === first.id),
        'feedback room message',
      )
      const second = await owner.post('/api/tasks/task-feedback/feedback', { text: 'Second note' })
      expect(second.status).toBe(200)
      expect(await allowance(owner)).toMatchObject({ used: 2, limit: 3 })
      const late = await owner.room(canvasId)
      try {
        const init = late.messages.find((m) => m.type === 'init') as { feedback?: Array<{ id: string }> } | undefined
        expect(init?.feedback?.map((entry) => entry.id)).toContain(first.id)
      } finally {
        late.close()
      }
      await fixture.query(
        `insert into feedback (id, task_id, canvas_id, agent_name, target_agent, from_name, from_user_id,
           text, at, delivered_at, claimed_by, completed_at, failed_at, failure_reason)
         values ('failed-feedback', 'task-feedback', $1, 'Diazo', 'Diazo', 'Owner', 'owner-id',
           'Fix contrast', $2, $3, 'Diazo', $4, $5, 'boom')`,
        [canvasId, Date.now() - 1000, Date.now() - 900, Date.now() - 800, Date.now() - 700],
      )
      await db.pg.query("delete from writer_audit where writer = 'node'")
      const retried = await owner.post('/api/feedback/failed-feedback/retry')
      expect(retried.status, await retried.clone().text()).toBe(200)
      const retriedBody = (await retried.json()) as Record<string, unknown>
      expect(retriedBody).toMatchObject({
        id: 'failed-feedback',
        text: 'Fix contrast',
      })
      expect(retriedBody.deliveredAt).toBeUndefined()
      expect(retriedBody.claimedBy).toBeUndefined()
      expect(retriedBody.completedAt).toBeUndefined()
      expect(retriedBody.failedAt).toBeUndefined()
      expect(retriedBody.failureReason).toBeUndefined()
      expect(await allowance(owner)).toMatchObject({ used: 3, limit: 3 })
      const [cleared] = await db.pg.query<{
        delivered_at: number | null
        claimed_by: string | null
        failed_at: number | null
        failure_reason: string | null
      }>('select delivered_at, claimed_by, failed_at, failure_reason from feedback where id = $1', ['failed-feedback'])
      expect(cleared).toEqual({ delivered_at: null, claimed_by: null, failed_at: null, failure_reason: null })
      const limited = await owner.post('/api/tasks/task-feedback/feedback', { text: 'Over limit' })
      expect([limited.status, await limited.json()]).toEqual([403, { error: 'resident_limit', used: 3, limit: 3 }])
      const unknown = await owner.post('/api/feedback/missing-feedback/retry')
      expect([unknown.status, await unknown.json()]).toEqual([404, { error: 'feedback not found' }])
      expect(await allowance(owner)).toMatchObject({ used: 3, limit: 3 })
      const writers = await db.pg.query<{ tbl: string; writer: string }>(
        "select distinct tbl, writer from writer_audit where tbl = 'feedback' order by writer",
      )
      expect(writers).toEqual([{ tbl: 'feedback', writer: 'rust' }])
    } finally {
      room.close()
    }
  })
})
