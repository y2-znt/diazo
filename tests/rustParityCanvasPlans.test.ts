/*
 * DIA-209 first slice: chat plan edits, reference removal and cancel, plus
 * ask retry and stop, served by the Rust chat owner with the same responses,
 * rooms, metering and run hooks as Node.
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

describe.skipIf(!available)('Rust chat plans and asks on Postgres', () => {
  let local: LocalPostgres | undefined
  let db: Awaited<ReturnType<typeof startPostgresDatabase>>
  let server: Server
  let owner: Client
  let commenter: Client
  let stranger: Client
  let fixture: pg.Client
  const env = () => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: 'canvas-plans-tests-secret-only-for-testing',
    DIAZO_TEST_CANVAS_OWNER: '1',
    DIAZO_TEST_CANVAS_LOAD: '1',
    RESIDENT_TASK_LIMIT: '25',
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
    await db.pg.query(
      `create trigger writer_audit_chat after insert or update or delete on chat_messages
       for each row execute function record_writer()`,
    )
    server = await boot(env(), undefined, inject('templateDir'))
    owner = await new Client(server).signUp('plans-owner@test.dev', 'Owner')
    commenter = await new Client(server).signUp('plans-commenter@test.dev', 'Commenter')
    stranger = await new Client(server).signUp('plans-stranger@test.dev', 'Stranger')
    fixture = new pg.Client({ connectionString: db.pg.url })
    await fixture.connect()
    await fixture.query("set statement_timeout='4s'")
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

  async function canvas(name: string) {
    const created = await owner.post('/api/canvases', { name })
    expect(created.status, await created.clone().text()).toBe(200)
    const c = (await created.json()) as { id: string }
    expect((await owner.patch(`/api/canvases/${c.id}`, { linkAccess: 'comment' })).status).toBe(200)
    return c.id
  }

  async function insertMessage(row: {
    id: string
    canvasId: string
    threadId?: string
    from?: string
    agent?: boolean
    text?: string
    plan?: unknown
    at: number
    forAgent?: boolean
    claimedBy?: string
    claimedAt?: number
    answeredAt?: number
    failedAt?: number
    failureReason?: string
  }) {
    await fixture.query(
      `insert into chat_messages (id, canvas_id, thread_id, from_name, from_user_id, agent, text,
        plan, at, for_agent, target_agent, claimed_by, claimed_at, answered_at, failed_at, failure_reason)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        row.id,
        row.canvasId,
        row.threadId ?? null,
        row.from ?? 'Agent',
        row.forAgent ? 'owner-id' : null,
        row.agent ?? false,
        row.text ?? row.id,
        row.plan === undefined ? null : JSON.stringify(row.plan),
        row.at,
        row.forAgent ?? false,
        row.forAgent ? 'Diazo' : null,
        row.claimedBy ?? null,
        row.claimedAt ?? null,
        row.answeredAt ?? null,
        row.failedAt ?? null,
        row.failureReason ?? null,
      ],
    )
  }

  it('edits and removes references, cancels plans, retries and stops asks through Rust only', async () => {
    const canvasId = await canvas('Plans')
    const base = `/api/canvases/${canvasId}/chat`
    const plan = (status = 'proposed') => ({
      status,
      summary: 'Pricing flow',
      screens: [
        {
          name: 'Pricing',
          width: 1440,
          height: 900,
          outline: 'plans and tiers',
          reuse: ['Button', '--ink'],
          references: [
            { libraryId: 'ref-a', canvasId: 'lib', frameId: 'f1', label: 'Card', why: 'matches' },
            { libraryId: 'ref-b', canvasId: 'lib', frameId: 'f2', label: 'Table', why: 'tiers' },
          ],
        },
        { name: 'Checkout', width: 390, height: 844, outline: 'pay' },
      ],
      openQuestions: ['Dark mode?'],
    })

    await insertMessage({ id: 'ask-open', canvasId, from: 'Owner', text: 'plan pricing', at: 1000, forAgent: true })
    await insertMessage({
      id: 'plan-edit',
      canvasId,
      threadId: 'ask-open',
      agent: true,
      plan: plan(),
      at: 1001,
    })
    await insertMessage({
      id: 'plan-cancel',
      canvasId,
      agent: true,
      plan: plan(),
      at: 1003,
    })
    await insertMessage({
      id: 'ask-retry',
      canvasId,
      from: 'Owner',
      text: 'retry me',
      at: 1005,
      forAgent: true,
      claimedBy: 'Diazo',
      claimedAt: 1006,
      failedAt: 1007,
      failureReason: 'boom',
    })
    await insertMessage({
      id: 'ask-answered',
      canvasId,
      from: 'Owner',
      text: 'answered',
      at: 1008,
      forAgent: true,
      answeredAt: 1009,
    })
    await insertMessage({
      id: 'ask-plain',
      canvasId,
      from: 'Owner',
      text: 'plain note',
      at: 1010,
    })

    const room = await owner.room(canvasId)
    try {
      const edited = await owner.patch('/api/chat/plan-edit/plan', {
        plan: {
          summary: '  Tighter scope  ',
          screens: [
            {
              name: ' Pricing ',
              outline: ' fresh outline ',
              width: '63.6',
              height: '9000',
              reuse: [' Button ', 7, 'Token', 'Button'],
              references: [
                { canvas_id: 'lib', frame_id: 'f1', label: ' Card ', why: ' why ', item_id: ' item ' },
                { libraryId: 'ref-a', canvasId: 'lib', frameId: 'f2', label: 'A', why: 'WA' },
                { libraryId: 'ref-b', canvasId: 'lib', frameId: 'f3', label: 'B', why: 'WB' },
                { libraryId: 'ref-c', canvasId: 'lib', frameId: 'f4', label: 'C', why: 'WC' },
                { libraryId: 'ref-d', canvasId: 'lib', frameId: 'f5', label: 'D', why: 'WD' },
                { libraryId: 'ref-e', canvasId: 'lib', frameId: 'f6', label: 'E', why: 'WE' },
                { libraryId: 'ref-f', canvasId: 'lib', frameId: 'f7', label: 'F', why: 'WF' },
                { libraryId: 'ref-g', canvasId: 'lib', frameId: 'f8', label: 'G', why: 'WG' },
                { libraryId: 'ref-h', canvasId: 'lib', frameId: 'f9', label: 'H', why: 'WH' },
              ],
            },
            { name: '', outline: 'bad', width: 10, height: 10 },
            null,
            { name: 'Checkout', outline: 'second', width: 200.5, height: 64 },
          ],
          open_questions: [' Q1 ', '', 'Q2'],
        },
      })
      expect(edited.status, await edited.clone().text()).toBe(200)
      const editedBody = await edited.json()
      expect(editedBody.plan).toEqual({
        summary: 'Tighter scope',
        screens: [
          {
            name: 'Pricing',
            outline: 'fresh outline',
            width: 64,
            height: 8192,
            reuse: ['Button', 'Token', 'Button'],
            references: [
              { libraryId: 'lib:f1', canvasId: 'lib', frameId: 'f1', label: 'Card', why: 'why', itemId: 'item' },
              { libraryId: 'ref-a', canvasId: 'lib', frameId: 'f2', label: 'A', why: 'WA' },
              { libraryId: 'ref-b', canvasId: 'lib', frameId: 'f3', label: 'B', why: 'WB' },
              { libraryId: 'ref-c', canvasId: 'lib', frameId: 'f4', label: 'C', why: 'WC' },
              { libraryId: 'ref-d', canvasId: 'lib', frameId: 'f5', label: 'D', why: 'WD' },
              { libraryId: 'ref-e', canvasId: 'lib', frameId: 'f6', label: 'E', why: 'WE' },
              { libraryId: 'ref-f', canvasId: 'lib', frameId: 'f7', label: 'F', why: 'WF' },
              { libraryId: 'ref-g', canvasId: 'lib', frameId: 'f8', label: 'G', why: 'WG' },
            ],
          },
          { name: 'Checkout', outline: 'second', width: 201, height: 64 },
        ],
        openQuestions: ['Q1', 'Q2'],
        status: 'approved',
      })

      const invalid = await owner.patch('/api/chat/plan-edit/plan', { plan: { summary: 'x', screens: [] } })
      expect([invalid.status, await invalid.json()]).toEqual([400, { error: 'not a plan' }])

      const removed = await owner.req('/api/chat/plan-edit/plan/references', {
        method: 'DELETE',
        body: JSON.stringify({ screen: '0', libraryId: 'ref-a' }),
      })
      expect(removed.status, await removed.clone().text()).toBe(200)
      const removedBody = await removed.json()
      expect(removedBody.plan.screens[0].references.map((r: { libraryId: string }) => r.libraryId)).toEqual([
        'lib:f1',
        'ref-b',
        'ref-c',
        'ref-d',
        'ref-e',
        'ref-f',
        'ref-g',
      ])
      const badRef = await owner.req('/api/chat/plan-edit/plan/references', {
        method: 'DELETE',
        body: JSON.stringify({ screen: -1, libraryId: 'ref-b' }),
      })
      expect([badRef.status, await badRef.json()]).toEqual([400, { error: 'screen index and libraryId required' }])
      const missingRef = await owner.req('/api/chat/plan-edit/plan/references', {
        method: 'DELETE',
        body: JSON.stringify({ screen: 0, libraryId: 'nope' }),
      })
      expect([missingRef.status, await missingRef.json()]).toEqual([
        404,
        { error: 'reference not found or plan is closed' },
      ])

      const canceled = await owner.post('/api/chat/plan-cancel/cancel')
      expect(canceled.status, await canceled.clone().text()).toBe(200)
      expect((await canceled.json()).plan.status).toBe('canceled')
      const repeatCancel = await owner.post('/api/chat/plan-cancel/cancel')
      expect([repeatCancel.status, await repeatCancel.json()]).toEqual([409, { error: 'plan is canceled' }])
      const closedEdit = await owner.patch('/api/chat/plan-cancel/plan', { plan: { summary: 'x', screens: [] } })
      expect([closedEdit.status, await closedEdit.json()]).toEqual([400, { error: 'not a plan' }])
      const closedValid = await owner.patch('/api/chat/plan-cancel/plan', {
        plan: { summary: 'x', screens: [{ name: 'a', outline: 'b', width: 1, height: 1 }] },
      })
      expect([closedValid.status, await closedValid.json()]).toEqual([409, { error: 'plan is canceled' }])
      const closedRef = await owner.req('/api/chat/plan-cancel/plan/references', {
        method: 'DELETE',
        body: JSON.stringify({ screen: 0, libraryId: 'ref-a' }),
      })
      expect([closedRef.status, await closedRef.json()]).toEqual([
        404,
        { error: 'reference not found or plan is closed' },
      ])

      const before = await allowance(owner)
      const retried = await owner.post('/api/chat/ask-retry/retry')
      expect(retried.status, await retried.clone().text()).toBe(200)
      const retriedBody = await retried.json()
      expect(retriedBody).not.toHaveProperty('failedAt')
      expect(retriedBody).not.toHaveProperty('failureReason')
      expect(retriedBody).not.toHaveProperty('claimedBy')
      expect((await allowance(owner)).used).toBe(before.used + 1)
      const stillOpen = await owner.post('/api/chat/ask-open/retry')
      expect([stillOpen.status, await stillOpen.json()]).toEqual([409, { error: 'ask is not waiting for a retry' }])
      expect((await allowance(owner)).used).toBe(before.used + 1)
      const answered = await owner.post('/api/chat/ask-answered/retry')
      expect([answered.status, await answered.json()]).toEqual([409, { error: 'ask is not waiting for a retry' }])
      expect((await allowance(owner)).used).toBe(before.used + 1)

      const stopped = await owner.post('/api/chat/ask-open/stop')
      expect(stopped.status, await stopped.clone().text()).toBe(200)
      const stoppedBody = await stopped.json()
      expect(stoppedBody).toMatchObject({ id: 'ask-open', failureReason: 'Stopped by Owner.' })
      expect(stoppedBody.failedAt).toEqual(expect.any(Number))
      const stopAgain = await owner.post('/api/chat/ask-open/stop')
      expect([stopAgain.status, await stopAgain.json()]).toEqual([409, { error: 'ask is not waiting or running' }])
      const stopAnswered = await owner.post('/api/chat/ask-answered/stop')
      expect([stopAnswered.status, await stopAnswered.json()]).toEqual([
        409,
        { error: 'ask is not waiting or running' },
      ])

      for (const [client, method, route, body, status, error] of [
        [owner, 'PATCH', '/api/chat/nope/plan', { plan: {} }, 404, 'plan not found'],
        [stranger, 'PATCH', '/api/chat/nope/plan', { plan: {} }, 404, 'plan not found'],
        [owner, 'POST', '/api/chat/ask-plain/retry', undefined, 404, 'ask not found'],
        [owner, 'POST', '/api/chat/ask-plain/stop', undefined, 404, 'ask not found'],
        [
          commenter,
          'PATCH',
          '/api/chat/plan-edit/plan',
          { plan: { summary: 'x', screens: [{ name: 'a', outline: 'b', width: 1, height: 1 }] } },
          403,
          'you can view this canvas but not edit it — ask the owner for edit access',
        ],
      ] as const) {
        const res = await client.req(route, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        expect([res.status, await res.json()], `${method} ${route}`).toEqual([
          status,
          expect.objectContaining({ error }),
        ])
      }

      await until(
        () =>
          ['plan-edit', 'plan-cancel', 'ask-retry', 'ask-open'].every((id) =>
            room.messages.some((m) => m.type === 'chat' && (m.message as { id?: string })?.id === id),
          ),
        'chat room messages for plan and ask actions',
      )
    } finally {
      room.close()
    }

    const history = await (await owner.get(base)).json()
    expect(history.find((m: { id: string }) => m.id === 'ask-retry')).not.toHaveProperty('failedAt')
    expect(history.find((m: { id: string }) => m.id === 'ask-open')).toMatchObject({
      failureReason: 'Stopped by Owner.',
    })
    expect(history.find((m: { id: string }) => m.id === 'plan-cancel').plan.status).toBe('canceled')
  })

  it('matches Node on plan refusals and never writes chat rows from Node', async () => {
    const canvasId = await canvas('Parity')
    await insertMessage({ id: 'parity-ask', canvasId, from: 'Owner', text: 'hi', at: 2000, forAgent: true })
    await insertMessage({
      id: 'parity-plan',
      canvasId,
      threadId: 'parity-ask',
      agent: true,
      plan: {
        status: 'proposed',
        summary: 'One',
        screens: [
          {
            name: 'Home',
            width: 400,
            height: 300,
            outline: 'home',
            references: [
              { libraryId: 'ref-bool', canvasId: 'lib', frameId: 'a', label: 'A', why: 'layout' },
              { libraryId: 'ref-wide', canvasId: 'lib', frameId: 'b', label: 'B', why: 'colours' },
            ],
          },
        ],
      },
      at: 2001,
    })
    await insertMessage({ id: 'parity-failed', canvasId, at: 2002, forAgent: true, failedAt: 2003 })
    const control = await boot(
      { ...env(), RUST_SERVER_BIN: '', DIAZO_TEST_CANVAS_OWNER: '' },
      undefined,
      inject('templateDir'),
    )
    try {
      const compare = async (client: Client, method: string, route: string, body?: unknown) => {
        const reference = new Client(control)
        reference.cookies = client.cookies
        const send = async (c: Client) => {
          const response = await c.req(route, { method, body: body === undefined ? undefined : JSON.stringify(body) })
          return [response.status, await response.text()] as const
        }
        expect.soft(await send(client), `${method} ${route}`).toEqual(await send(reference))
      }
      await compare(owner, 'PATCH', '/api/chat/nope/plan', { plan: {} })
      await compare(owner, 'POST', '/api/chat/nope/cancel')
      await compare(owner, 'DELETE', '/api/chat/parity-plan/plan/references', { screen: 1, libraryId: 'x' })
      await compare(owner, 'DELETE', '/api/chat/parity-plan/plan/references', {
        screen: [false],
        libraryId: 'ref-bool',
      })
      await compare(owner, 'DELETE', '/api/chat/parity-plan/plan/references', {
        screen: '0x100000000',
        libraryId: 'ref-wide',
      })
      await compare(owner, 'POST', '/api/chat/parity-ask/retry')
      await compare(owner, 'POST', '/api/chat/parity-plan/stop')
      await compare(owner, 'POST', '/api/chat/nope/retry')
    } finally {
      control.stop()
      await control.stopped
    }
    const writers = await db.pg.query<{ writer: string }>(
      "select distinct writer from writer_audit where tbl = 'chat_messages'",
    )
    expect(writers.map((row) => row.writer)).toEqual(['rust'])
  })
})
