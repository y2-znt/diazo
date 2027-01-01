/*
 * DIA-214 read slice: activity and design decisions in a room's `init`,
 * compared between Node and the Rust native room on a real Postgres.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary, startRust, type RustServer } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres } from './realPostgres.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })

const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = Boolean(binary && (url || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-activity-decisions-secret-only'
const SECRET = Buffer.alloc(64, 'a')

describe.skipIf(!available)('Rust room activity and decisions on Postgres', () => {
  let local: LocalPostgres | undefined
  let db: Awaited<ReturnType<typeof startPostgresDatabase>>
  let control: Server
  let rust: RustServer
  let dir: string
  let versions: string
  let owner: Client
  let canvasId: string

  const nodeEnv = () => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH,
    RESIDENT_TASK_LIMIT: '25',
  })

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    db = await startPostgresDatabase(url || local!.url)
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-activity-decisions-'))
    versions = path.join(dir, 'versions')
    writeFileSync(versions, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 65_536)]))

    control = await boot(nodeEnv(), undefined, inject('templateDir'))
    owner = await new Client(control).signUp('activity-decisions@test.dev', 'Owner')
    const created = await owner.post('/api/canvases', { name: 'Activity and decisions' })
    expect(created.status, await created.clone().text()).toBe(200)
    canvasId = ((await created.json()) as { id: string }).id
    const cookies = new Map(owner.cookies)
    control.stop({ keepData: true })
    await control.stopped

    const now = Date.now()
    await db.pg.query(
      `insert into activity
         (id, canvas_id, actor_name, actor_kind, actor_color, message, frame_id, at, run_id)
       values
         ('act_2', $1, 'Diazo', 'agent', '#123456', 'changed frame “Hero”', 'frame_hero', $2, 'run_2'),
         ('act_1', $1, 'Owner', 'user', '#abcdef', 'pinned “Hero” to Memory', null, $3, null),
         ('act_3', $1, 'Diazo', 'agent', '#123456', 'older line', null, $4, 'run_3')`,
      [canvasId, now - 20, now - 10, now - 30],
    )
    await db.pg.query(
      `insert into decisions
         (id, canvas_id, text, summary, source, frame_id, from_name, agent_name, at, distilled_at)
       values
         ('dec_2', $1, 'Use tighter spacing', 'Tight spacing', 'comment', 'frame_hero', 'Owner', 'Diazo', $2, $3),
         ('dec_1', $1, 'Keep the hero simple', null, 'chat', null, 'Owner', null, $4, null)`,
      [canvasId, now - 15, now - 5, now - 25],
    )
    await db.pg.query(
      `insert into activity (id, canvas_id, actor_name, actor_kind, actor_color, message, at)
       select 'bulk_a' || i, $1, 'B', 'user', '#1', 'm' || i, $2::bigint - i
       from generate_series(1, 120) i`,
      [canvasId, now - 1000],
    )
    await db.pg.query(
      `insert into decisions (id, canvas_id, text, source, from_name, at)
       select 'bulk_d' || i, $1, 't' || i, 'chat', 'B', $2::bigint - i
       from generate_series(1, 120) i`,
      [canvasId, now - 1000],
    )

    control = await boot(nodeEnv(), control.dataDir, inject('templateDir'))
    owner = new Client(control)
    owner.cookies = cookies

    rust = await startRust(BIN, {
      env: {
        DATABASE_URL: db.pg.url,
        BETTER_AUTH_SECRET: AUTH,
        CANVAS_VERSIONS_FILE: versions,
        BETTER_AUTH_URL: control.base,
        NODE_SERVER_URL: 'http://127.0.0.1:1',
        DIAZO_TEST_CANVAS_OWNER: '1',
      },
    })
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    control?.stop()
    await control?.stopped
    await db?.remove()
    await local?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  async function roomInit(port: number): Promise<Record<string, unknown>> {
    const ws = new WebSocket(`ws://localhost:${port}/ws`, { headers: { Cookie: owner.header() } })
    const messages: Record<string, unknown>[] = []
    ws.on('message', (data) => messages.push(JSON.parse(String(data)) as Record<string, unknown>))
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve())
      ws.on('error', reject)
    })
    ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `activity-${Math.random()}`, name: 't', kind: 'user' }))
    const init = (await until(() => messages.find((m) => m.type === 'init'), 'room init')) as Record<string, unknown>
    ws.close()
    return init
  }

  it('sends the same activity and decisions arrays as Node', async () => {
    const nodeInit = await roomInit(control.port)
    const rustInit = await roomInit(rust.port)
    const nodeActivity = nodeInit.activity as Record<string, unknown>[]
    const nodeDecisions = nodeInit.decisions as Record<string, unknown>[]

    expect(rustInit.activity).toEqual(nodeInit.activity)
    expect(rustInit.decisions).toEqual(nodeInit.decisions)
    expect(nodeActivity).toHaveLength(100)
    expect(nodeDecisions).toHaveLength(100)
    expect(nodeActivity[99]).toMatchObject({ id: 'bulk_a97' })
    expect(nodeDecisions[99]).toMatchObject({ id: 'bulk_d98' })

    expect(nodeActivity.slice(0, 3)).toEqual([
      {
        id: 'act_1',
        actorName: 'Owner',
        actorKind: 'user',
        actorColor: '#abcdef',
        message: 'pinned “Hero” to Memory',
        at: expect.any(Number),
      },
      {
        id: 'act_2',
        actorName: 'Diazo',
        actorKind: 'agent',
        actorColor: '#123456',
        message: 'changed frame “Hero”',
        frameId: 'frame_hero',
        at: expect.any(Number),
        runId: 'run_2',
      },
      {
        id: 'act_3',
        actorName: 'Diazo',
        actorKind: 'agent',
        actorColor: '#123456',
        message: 'older line',
        at: expect.any(Number),
        runId: 'run_3',
      },
    ])
    expect(nodeDecisions.slice(0, 2)).toEqual([
      {
        id: 'dec_2',
        text: 'Use tighter spacing',
        summary: 'Tight spacing',
        source: 'comment',
        frameId: 'frame_hero',
        from: 'Owner',
        agentName: 'Diazo',
        at: expect.any(Number),
        distilledAt: expect.any(Number),
      },
      {
        id: 'dec_1',
        text: 'Keep the hero simple',
        source: 'chat',
        from: 'Owner',
        at: expect.any(Number),
      },
    ])
  })
})
