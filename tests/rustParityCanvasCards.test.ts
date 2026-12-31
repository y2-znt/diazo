/*
 * DIA-209 slice 2: plan launch, board card routes and task rows through the
 * Rust owner, with Node keeping only its memory and runs in step.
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

const plan = (status = 'proposed', screens = 2) => ({
  status,
  summary: 'Settings flow',
  screens: Array.from({ length: screens }, (_, index) => ({
    name: index === 0 ? 'Profile' : `Screen ${index + 1}`,
    width: 1440,
    height: 900,
    outline: `outline ${index + 1}`,
    reuse: index === 0 ? ['Button', '--ink'] : undefined,
    references:
      index === 0 ? [{ libraryId: 'ref-a', canvasId: 'lib', frameId: 'f1', label: 'Card', why: 'matches' }] : undefined,
  })),
  openQuestions: ['Dark mode?'],
})

describe.skipIf(!available)('Rust plan launch and board cards on Postgres', () => {
  let local: LocalPostgres | undefined
  let db: Awaited<ReturnType<typeof startPostgresDatabase>>
  let server: Server
  let owner: Client
  let other: Client
  let third: Client
  let fixture: pg.Client
  const env = () => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: 'canvas-cards-tests-secret-only-for-testing',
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
    for (const table of ['tasks', 'chat_messages']) {
      await db.pg.query(
        `create trigger writer_audit_${table} after insert or update or delete on ${table}
         for each row execute function record_writer()`,
      )
    }
    server = await boot(env(), undefined, inject('templateDir'))
    owner = await new Client(server).signUp('cards-owner@test.dev', 'Owner')
    other = await new Client(server).signUp('cards-other@test.dev', 'Other')
    third = await new Client(server).signUp('cards-third@test.dev', 'Third')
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

  async function canvas(client: Client, name: string) {
    const created = await client.post('/api/canvases', { name })
    expect(created.status, await created.clone().text()).toBe(200)
    return ((await created.json()) as { id: string }).id
  }

  async function insertPlan(id: string, canvasId: string, screens = 2) {
    await fixture.query(
      `insert into chat_messages (id, canvas_id, from_name, agent, text, plan, at)
       values ($1, $2, 'Diazo', true, $3, $4::jsonb, $5)`,
      [id, canvasId, `Plan ${id}`, JSON.stringify(plan('proposed', screens)), Date.now()],
    )
  }

  it('launches a plan all-or-nothing, queues one card per screen and writes only through Rust', async () => {
    const canvasId = await canvas(owner, 'Plans')
    await insertPlan('plan-big', canvasId, 4)
    const room = await owner.room(canvasId)
    try {
      const denied = await owner.post('/api/chat/plan-big/launch')
      expect(denied.status, await denied.clone().text()).toBe(403)
      expect(await denied.json()).toMatchObject({ error: 'resident_limit', used: 3, limit: 3 })
      expect(await allowance(owner)).toMatchObject({ used: 0, limit: 3 })
      expect((await db.pg.query('select id from tasks where canvas_id=$1', [canvasId])).length).toBe(0)
    } finally {
      room.close()
    }
    await owner.patch('/api/chat/plan-big/plan', {
      plan: {
        summary: 'Settings flow',
        screens: [
          {
            name: 'Profile',
            width: 1440,
            height: 900,
            outline: 'outline 1',
            reuse: ['Button', '--ink'],
            references: [{ libraryId: 'ref-a', canvasId: 'lib', frameId: 'f1', label: 'Card', why: 'matches' }],
          },
          { name: 'Billing', width: 390, height: 844, outline: 'outline 2' },
        ],
      },
    })
    const roomOpen = await owner.room(canvasId)
    try {
      const launched = await owner.post('/api/chat/plan-big/launch')
      expect(launched.status, await launched.clone().text()).toBe(200)
      const body = (await launched.json()) as {
        message: {
          id: string
          plan: {
            status: string
            taskIds: string[]
            launchedBy?: string
            launchedByUserId?: string
            launchedAt?: number
          }
        }
        cards: Array<Record<string, unknown>>
      }
      expect(body.message.plan).toMatchObject({
        status: 'launched',
        launchedBy: 'Owner',
        launchedByUserId: expect.any(String),
        launchedAt: expect.any(Number),
      })
      expect(body.cards).toHaveLength(2)
      expect(body.message.plan.taskIds).toEqual(body.cards.map((card) => card.id))
      expect(body.cards[0]).toMatchObject({
        queuedBy: 'Owner',
        queuedByUserId: expect.any(String),
        agentName: '',
        pipeline: ['doop'],
        stage: 0,
        references: [{ libraryId: 'ref-a', canvasId: 'lib', frameId: 'f1', label: 'Card', why: 'matches' }],
      })
      expect(body.cards[0]!.status).toContain('Profile — outline 1')
      expect(body.cards[0]!.status).toContain('Reuse from the project: Button, --ink.')
      expect(body.cards[0]!.status).toContain('From the design plan: Settings flow')
      expect(body.cards[1]!.status).toContain('Billing — outline 2')
      expect(await allowance(owner)).toMatchObject({ used: 2, limit: 3 })
      const rows = await db.pg.query<{ id: string; status: string; queued_by: string }>(
        'select id, status, queued_by from tasks where canvas_id=$1 order by started_at',
        [canvasId],
      )
      expect(rows.map((row) => row.id).sort()).toEqual(body.cards.map((card) => String(card.id)).sort())
      await until(
        () =>
          roomOpen.messages.filter((m) => m.type === 'task').length >= 2 &&
          roomOpen.messages.some((m) => m.type === 'chat' && (m.message as { agent?: boolean }).agent),
        'task and chat room messages',
      )
      const history = (await (await owner.get(`/api/canvases/${canvasId}/chat`)).json()) as Array<{
        text: string
        agent?: boolean
        plan?: { status: string }
      }>
      expect(history[0]).toMatchObject({
        agent: true,
        text: 'Go design — queued 2 cards on the board: “Profile”, “Billing”. The plan above says where each one stands.',
      })
      expect(history.find((message) => message.plan)?.plan?.status).toBe('launched')
      const again = await owner.post('/api/chat/plan-big/launch')
      expect([again.status, await again.json()]).toEqual([409, { error: 'plan is launched' }])
      const stranger = await other.post('/api/chat/plan-big/launch')
      expect([stranger.status, await stranger.json()]).toEqual([
        403,
        { error: 'this canvas is private — ask the owner for access' },
      ])
    } finally {
      roomOpen.close()
    }
    const writers = await db.pg.query<{ tbl: string; writer: string }>(
      'select distinct tbl, writer from writer_audit order by tbl, writer',
    )
    expect(writers).toEqual([
      { tbl: 'chat_messages', writer: 'rust' },
      { tbl: 'tasks', writer: 'rust' },
    ])
  })

  it('creates, routes, stops, retries and completes cards through Rust', async () => {
    const canvasId = await canvas(other, 'Cards')
    const base = `/api/canvases/${canvasId}/cards`
    const created = await other.post(base, {
      title: '  Make it blue  ',
      agents: ['doop', 'polish', 'doop', 'nope'],
      scope: { frameId: 'missing', selector: 'body' },
      runner: { provider: 'openai-key', model: ' gpt-5 ', effort: 'high' },
    })
    expect(created.status, await created.clone().text()).toBe(200)
    const card = (await created.json()) as Record<string, unknown>
    expect(card).toMatchObject({
      status: 'Make it blue',
      queuedBy: 'Other',
      pipeline: ['doop', 'polish'],
      stage: 0,
      runner: { provider: 'openai-key', model: 'gpt-5', effort: 'high' },
      heldTask: expect.any(String),
    })
    expect(card.scope).toBeUndefined()
    expect(await allowance(other)).toMatchObject({ used: 1, limit: 3 })
    const duplicate = await other.post(base, {
      title: 'Make it blue',
      agents: ['doop', 'polish'],
      runner: { provider: 'openai-key', model: 'gpt-5', effort: 'high' },
    })
    expect((await duplicate.json()).id).toBe(card.id)
    expect(await allowance(other)).toMatchObject({ used: 2, limit: 3 })
    const third = await other.post(base, { title: 'Third card' })
    expect(third.status).toBe(200)
    expect(await allowance(other)).toMatchObject({ used: 3, limit: 3 })
    const denied = await other.post(base, { title: 'Over the limit' })
    expect([denied.status, await denied.json()]).toEqual([403, { error: 'resident_limit', used: 3, limit: 3 }])
    expect((await other.post(base, { title: '   ' })).status).toBe(400)
    expect((await other.post(base, { title: 'Bad', route: { to: 'any', agent: 'Codex' } })).status).toBe(400)
    expect((await other.post(base, { title: 'Bad', route: { to: 'outside', agent: 'Diazo' } })).status).toBe(400)
    const outside = await other.post(base, {
      title: 'Left for Codex',
      route: { to: 'outside', agent: '  Codex ' },
    })
    expect(outside.status).toBe(200)
    const outsideCard = (await outside.json()) as Record<string, unknown>
    expect(outsideCard.route).toEqual({ to: 'outside', agent: 'Codex' })
    expect(await allowance(other)).toMatchObject({ used: 3, limit: 3 })
    const routeDenied = await other.patch(`${base}/${String(outsideCard.id)}/route`, { to: 'any' })
    expect([routeDenied.status, await routeDenied.json()]).toEqual([
      403,
      { error: 'resident_limit', used: 3, limit: 3 },
    ])
    const gaveBack = await other.patch(`${base}/${String(card.id)}/route`, { to: 'outside' })
    expect(gaveBack.status, await gaveBack.clone().text()).toBe(200)
    const gaveBackBody = (await gaveBack.json()) as Record<string, unknown>
    expect(gaveBackBody).toMatchObject({ route: { to: 'outside' } })
    expect(gaveBackBody.heldTask).toBeUndefined()
    expect(await allowance(other)).toMatchObject({ used: 2, limit: 3 })
    const same = await other.patch(`${base}/${String(card.id)}/route`, { to: 'outside' })
    expect(same.status).toBe(200)
    expect(await allowance(other)).toMatchObject({ used: 2, limit: 3 })
    expect((await other.patch(`${base}/missing/route`, { to: 'any' })).status).toBe(404)
    expect((await other.patch(`${base}/${String(card.id)}/route`, { to: 'inside' })).status).toBe(400)
    // stop and retry the outside card: neither spends a resident task
    const stopped = await other.post(`${base}/${String(card.id)}/stop`)
    expect(stopped.status, await stopped.clone().text()).toBe(200)
    const stoppedCard = (await stopped.json()) as Record<string, unknown>
    expect(stoppedCard.failureReason).toBe('Stopped by Other.')
    expect(stoppedCard.failedAt).toEqual(expect.any(Number))
    const retried = await other.post(`${base}/${String(card.id)}/retry`)
    expect(retried.status).toBe(200)
    const retriedBody = (await retried.json()) as Record<string, unknown>
    expect(retriedBody).toMatchObject({ agentName: '', queuedBy: 'Other' })
    expect(retriedBody.failedAt).toBeUndefined()
    expect(await allowance(other)).toMatchObject({ used: 2, limit: 3 })
    const done = await other.post(`/api/canvases/${canvasId}/cards/${String(outsideCard.id)}/done`)
    expect(done.status).toBe(200)
    expect(await done.json()).toMatchObject({ endedAt: expect.any(Number) })
    expect((await other.post(`${base}/missing/done`)).status).toBe(404)
    expect((await other.post(`${base}/missing/stop`)).status).toBe(404)
    const beforeMissing = await allowance(other)
    expect((await other.post(`${base}/missing/retry`)).status).toBe(404)
    expect(await allowance(other)).toEqual(beforeMissing)
  })

  it('meters retry back to the resident and keeps held tasks on the card', async () => {
    const canvasId = await canvas(third, 'Retry')
    const base = `/api/canvases/${canvasId}/cards`
    const card = (await (await third.post(base, { title: 'Retry me' })).json()) as Record<string, unknown>
    expect(await allowance(third)).toMatchObject({ used: 1, limit: 3 })
    await third.post(`${base}/${String(card.id)}/stop`)
    const retried = await third.post(`${base}/${String(card.id)}/retry`)
    expect(retried.status, await retried.clone().text()).toBe(200)
    expect(await allowance(third)).toMatchObject({ used: 2, limit: 3 })
    expect(await retried.json()).toMatchObject({ heldTask: expect.any(String) })
    const released = await third.patch(`${base}/${String(card.id)}/route`, { to: 'outside' })
    expect(released.status, await released.clone().text()).toBe(200)
    expect(await allowance(third)).toMatchObject({ used: 1, limit: 3 })
    const back = await third.patch(`${base}/${String(card.id)}/route`, { to: 'any' })
    expect(back.status).toBe(200)
    expect(await allowance(third)).toMatchObject({ used: 2, limit: 3 })
    const [row] = await db.pg.query<{ held_task: string | null }>('select held_task from tasks where id=$1', [card.id])
    expect(row?.held_task).toEqual(expect.any(String))
    const outside = (await (
      await third.post(base, { title: 'For an agent', route: { to: 'outside' } })
    ).json()) as Record<string, unknown>
    expect(await allowance(third)).toMatchObject({ used: 2, limit: 3 })
    await third.post(`${base}/${String(outside.id)}/stop`)
    expect((await third.post(`${base}/${String(outside.id)}/retry`)).status).toBe(200)
    expect(await allowance(third)).toMatchObject({ used: 2, limit: 3 })
  })
})
