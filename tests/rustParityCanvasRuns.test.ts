/*
 * DIA-210: the read side of runs in Rust, compared with Node on a real
 * Postgres: list, run list, one run and its events, replay timeline, reviewed
 * frames, usage and the room's `runs` and `pendingFrames` arrays.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type Server } from './harness.ts'
import { differences, rustBinary, send, startRust, type RustServer } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres, type TestDatabase } from './realPostgres.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = Boolean(binary && (url || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-runs-secret-only-for-testing'
const SECRET = Buffer.alloc(64, 'r')
const T = Date.now() - 120_000

describe.skipIf(!available)('Rust run reads on Postgres', () => {
  let local: LocalPostgres | undefined
  let db: TestDatabase
  let control: Server
  let rust: RustServer
  let dir: string
  let versions: string
  let owner: Client
  let viewer: Client
  let stranger: Client
  let canvas: string
  let other: string
  let privateCanvas: string
  let emptyCanvas: string
  let home: string
  let made: string

  const env = () => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH,
    RESIDENT_TASK_LIMIT: '25',
  })

  const insertRun = async (row: Record<string, unknown>) => {
    const names = Object.keys(row)
    const values = names.map((name) => row[name])
    const marks = names.map((name, index) => {
      if (name === 'frame_ids' || name === 'progress') return `$${index + 1}::jsonb`
      return `$${index + 1}`
    })
    await db.pg.query(
      `insert into runs (${names.map((name) => `"${name}"`).join(', ')}) values (${marks.join(', ')})`,
      values,
    )
  }

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    db = await startPostgresDatabase(url || local!.url)
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-runs-parity-'))
    versions = path.join(dir, 'versions')
    writeFileSync(versions, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 65_536)]))

    control = await boot(env(), undefined, inject('templateDir'))
    owner = await new Client(control).signUp('runs-owner@test.dev', 'Owner')
    viewer = await new Client(control).signUp('runs-viewer@test.dev', 'Viewer')
    stranger = await new Client(control).signUp('runs-stranger@test.dev', 'Stranger')
    const ownerId = ((await (await owner.get('/api/me')).json()) as { id: string }).id
    canvas = ((await (await owner.post('/api/canvases', { name: 'Runs parity' })).json()) as { id: string }).id
    other = ((await (await owner.post('/api/canvases', { name: 'Other runs' })).json()) as { id: string }).id
    privateCanvas = ((await (await owner.post('/api/canvases', { name: 'Private runs' })).json()) as { id: string }).id
    emptyCanvas = ((await (await owner.post('/api/canvases', { name: 'Empty runs' })).json()) as { id: string }).id
    expect((await owner.patch(`/api/canvases/${canvas}`, { linkAccess: 'comment' })).status).toBe(200)
    home = (
      (await (await owner.post(`/api/canvases/${canvas}/frames`, { name: 'Home', html: '<p>Home</p>' })).json()) as {
        id: string
      }
    ).id
    made = (
      (await (await owner.post(`/api/canvases/${canvas}/frames`, { name: 'New', html: '<p>New</p>' })).json()) as {
        id: string
      }
    ).id

    const controlDir = control.dataDir
    control.stop({ keepData: true })
    await control.stopped
    control = undefined as unknown as Server

    await insertRun({
      id: 'run_queued_old',
      canvas_id: canvas,
      kind: 'chat',
      agent: 'Diazo',
      owner_id: ownerId,
      owner_name: 'Owner',
      state: 'queued',
      title: 'Queued old',
      frame_ids: JSON.stringify([]),
      cost_usd: 0.01,
      created_at: T + 10,
      chat_message_id: 'chat-1',
      thread_id: 'thread-a',
    })
    await insertRun({
      id: 'run_running',
      canvas_id: canvas,
      page_id: 'page-running',
      kind: 'task',
      agent: 'Codex',
      owner_id: ownerId,
      owner_name: 'Owner',
      state: 'running',
      title: 'Running',
      frame_ids: JSON.stringify([home]),
      model: 'gpt-5',
      effort: 'high',
      provider: 'openai-key',
      attempt: 2,
      tokens_in: 10,
      tokens_out: 5,
      cost_usd: 0.5,
      created_at: T + 20,
      started_at: T + 21,
      task_id: 'task-running',
      thread_id: 'thread-b',
      progress: JSON.stringify({ index: 2, total: 3, label: 'Second' }),
      route: 'outside',
      route_agent: 'Codex',
      lease_until: Date.now() + 86_400_000,
      lease_owner: 'runner:test',
    })
    await insertRun({
      id: 'run_review',
      canvas_id: canvas,
      kind: 'task',
      agent: 'Diazo',
      owner_id: ownerId,
      owner_name: 'Owner',
      state: 'needs_review',
      title: 'Review me',
      frame_ids: JSON.stringify([home, made]),
      cost_usd: 0.25,
      created_at: T + 30,
      started_at: T + 31,
      ended_at: T + 32,
      task_id: 'task-review',
    })
    await insertRun({
      id: 'run_done',
      canvas_id: canvas,
      kind: 'task',
      agent: 'Diazo',
      owner_name: 'Owner',
      state: 'done',
      title: 'Done',
      frame_ids: JSON.stringify([]),
      cost_usd: 0.38,
      created_at: T + 40,
      started_at: T + 41,
      ended_at: T + 42,
      task_id: 'task-done',
      outcome: 'kept',
    })
    await insertRun({
      id: 'run_failed',
      canvas_id: canvas,
      kind: 'review',
      agent: 'Diazo',
      owner_name: 'Owner',
      state: 'failed',
      title: 'Failed',
      frame_ids: JSON.stringify([]),
      cost_usd: 0.03,
      error: 'boom',
      created_at: T + 50,
      started_at: T + 51,
      ended_at: T + 52,
    })
    await insertRun({
      id: 'run_stopped',
      canvas_id: canvas,
      kind: 'chat',
      agent: 'Diazo',
      owner_name: 'Owner',
      state: 'stopped',
      title: 'Stopped',
      frame_ids: JSON.stringify([]),
      cost_usd: 0.07,
      created_at: T + 60,
      started_at: T + 61,
      ended_at: T + 62,
      chat_message_id: 'chat-2',
      thread_id: 'thread-a',
    })
    await insertRun({
      id: 'queued_outside',
      canvas_id: canvas,
      kind: 'task',
      agent: 'Diazo',
      owner_name: 'Owner',
      state: 'queued',
      title: 'Left for Codex',
      frame_ids: JSON.stringify([]),
      created_at: T + 15,
      task_id: 'task-outside',
      route: 'outside',
      route_agent: 'Codex',
    })
    await insertRun({
      id: 'other_queued',
      canvas_id: other,
      kind: 'task',
      agent: 'Diazo',
      owner_name: 'Owner',
      state: 'queued',
      title: 'Other queued',
      frame_ids: JSON.stringify([]),
      created_at: T + 5,
    })
    await insertRun({
      id: 'tie_b',
      canvas_id: canvas,
      kind: 'task',
      agent: 'Diazo',
      owner_name: 'Owner',
      state: 'done',
      title: 'Tie B',
      frame_ids: JSON.stringify([]),
      created_at: T + 70,
    })
    await insertRun({
      id: 'tie_a',
      canvas_id: canvas,
      kind: 'task',
      agent: 'Diazo',
      owner_name: 'Owner',
      state: 'done',
      title: 'Tie A',
      frame_ids: JSON.stringify([]),
      created_at: T + 70,
    })
    await insertRun({
      id: 'private_run',
      canvas_id: privateCanvas,
      kind: 'task',
      agent: 'Diazo',
      owner_name: 'Owner',
      state: 'done',
      title: 'Private run',
      frame_ids: JSON.stringify([]),
      cost_usd: 0.12,
      created_at: T + 80,
    })

    const events = [
      [1, T + 21, 'state', { from: 'queued', to: 'running' }],
      [2, T + 22, 'text', { delta: 'Hi' }],
      [3, T + 23, 'usage', { tokensIn: 10, tokensOut: 5, costUsd: 0.5 }],
      [4, T + 24, 'frame_touched', { frameId: home, name: 'Home' }],
      [5, T + 25, 'steps', { steps: ['One', 'Two', 'Three'], current: 2 }],
    ] as const
    for (const [seq, at, type, payload] of events) {
      await db.pg.query('insert into run_events (run_id, seq, at, type, payload) values ($1,$2,$3,$4,$5::jsonb)', [
        'run_running',
        seq,
        at,
        type,
        JSON.stringify(payload),
      ])
    }
    await db.pg.query('insert into run_events (run_id, seq, at, type, payload) values ($1,$2,$3,$4,$5::jsonb)', [
      'run_done',
      1,
      T + 41,
      'usage',
      JSON.stringify({ tokensIn: 1, tokensOut: 2, costUsd: 0.38 }),
    ])

    await db.pg.query(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind, run_id)
       values ('v_before', $1, $2, '<p>before</p>', 400, 300, $3, 'Owner', 'user', null),
              ('v_run', $1, $2, '<p>run</p>', 400, 300, $4, 'Diazo', 'agent', 'exec_timeline'),
              ('v_after', $1, $2, '<p>after</p>', 400, 300, $5, 'Owner', 'user', null),
              ('v_two_before', $6, $2, '<p>two before</p>', 200, 100, $3, 'Owner', 'user', null),
              ('v_two_run', $6, $2, '<p>two run</p>', 200, 100, $4, 'Diazo', 'agent', 'run_review'),
              ('v_two_after', $6, $2, '<p>two after</p>', 200, 100, $5, 'Owner', 'user', null)`,
      [home, canvas, T + 90, T + 110, T + 130, made],
    )
    await db.pg.query(
      `insert into activity (id, canvas_id, actor_name, actor_kind, actor_color, message, frame_id, at, run_id)
       values ('a1', $1, 'Diazo', 'agent', '#111111', 'changed frame “Home”', $2, $3, 'exec_timeline'),
              ('a2', $1, 'Diazo', 'agent', '#111111', 'created frame “New”', $4, $5, 'exec_timeline'),
              ('a3', $6, 'Diazo', 'agent', '#111111', 'other canvas', null, $7, 'exec_timeline')`,
      [canvas, home, T + 111, made, T + 112, other, T + 113],
    )
    await db.pg.query(
      `insert into agent_runs (id, canvas_id, kind, agent, label, provider, payer_id, models,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, cost_estimated,
         outcome, started_at, ended_at)
       values ('exec_timeline', $1, 'design', 'Diazo', 'Diazo (gpt-5)', 'openai', null, $2::jsonb,
               1000, 200, 0, 0, 0.04, true, 'done', $3, $4),
              ('u1', $1, 'design', 'Diazo', 'Doop (claude-sonnet-4-6)', 'anthropic', null, $5::jsonb,
               1000000, 1000000, 0, 0, 18, true, 'done', $6, $7),
              ('u2', $1, 'chat', 'Diazo', 'Chat', 'openai', null, $8::jsonb,
               100000, 2000, 1000, 0, null, false, 'stopped', $9, $10),
              ('u3', $1, 'chat', 'Diazo', 'Bad models', 'mystery', null, '"oops"'::jsonb,
               5, 5, 0, 0, null, false, 'failed', $11, $12)`,
      [
        canvas,
        JSON.stringify([
          { model: 'gpt-5', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ]),
        T + 100,
        T + 200,
        JSON.stringify([
          {
            model: 'claude-sonnet-4-6',
            inputTokens: 1000000,
            outputTokens: 1000000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            extra: 'stripped',
          },
        ]),
        T + 210,
        T + 220,
        JSON.stringify([
          { model: 'gpt-5', inputTokens: 100000, outputTokens: 2000, cacheReadTokens: 1000, cacheWriteTokens: 0 },
          { model: 'mystery-model', inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          {
            model: 'claude-haiku-4-5',
            inputTokens: 100,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.0005,
          },
        ]),
        T + 300,
        T + 310,
        T + 400,
        T + 410,
      ],
    )
    await db.pg.query(
      `insert into run_frames (run_id, frame_id, canvas_id, name, created, before_version_id, after_version_id,
         executions, decision, decided_by, decided_by_name, decided_at, touched_at)
       values ('run_review', $1, $2, 'Home', false, 'v_before', null, $3::jsonb, 'pending', null, null, null, $4),
              ('run_review', $5, $2, 'New', true, null, null, $3::jsonb, 'pending', null, null, null, $6),
              ('run_review', 'gone', $2, 'Gone', true, null, null, '[]'::jsonb, 'kept', 'owner-id', 'Owner', $7, $8),
              ('run_failed', $1, $2, 'Home', false, 'v_before', null, '[]'::jsonb, 'pending', null, null, null, $9)`,
      [home, canvas, JSON.stringify(['exec_timeline']), T + 32, made, T + 33, T + 34, T + 35, T + 52],
    )

    control = await boot(env(), controlDir, inject('templateDir'))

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

  async function both(url: string, client: Client, headers: OutgoingHttpHeaders = {}) {
    const asked = { cookie: client.header(), ...headers }
    const [a, b] = await Promise.all([send(control.port, 'GET', url, asked), send(rust.port, 'GET', url, asked)])
    const diff = differences(a, b)
    if (JSON.stringify(diff) !== JSON.stringify(['header:x-powered-by'])) {
      throw new Error(
        `${url}\ndiffs=${diff.join(',')}\nnode=${a.status} ${a.body.slice(0, 4000)}\nrust=${b.status} ${b.body.slice(0, 4000)}`,
      )
    }
    return b.body
  }

  async function bothJson<T>(url: string, client: Client): Promise<T> {
    return JSON.parse(await both(url, client)) as T
  }

  async function roomInit(port: number, client: Client, canvasId: string) {
    const ws = new WebSocket(`ws://localhost:${port}/ws`, { headers: { Cookie: client.header() } })
    const messages: { type: string; runs?: unknown; pendingFrames?: unknown }[] = []
    ws.on('message', (data) => messages.push(JSON.parse(String(data))))
    await new Promise<void>((resolve) => ws.on('open', () => resolve()))
    ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `runs-${Math.random()}`, name: 't', kind: 'user' }))
    const init = await until(() => messages.find((m) => m.type === 'init'), 'init')
    ws.close()
    return init
  }

  it('reads empty lists, missing runs and refusals the same', async () => {
    const emptyBase = `/api/canvases/${emptyCanvas}`
    expect(JSON.parse(await both(`${emptyBase}/runs`, owner))).toEqual([])
    expect(JSON.parse(await both(`${emptyBase}/run-list`, owner))).toEqual({
      runs: [],
      counts: { needs_me: 0, working: 0, settled: 0 },
    })
    expect(JSON.parse(await both(`${emptyBase}/usage`, owner))).toMatchObject({
      runs: [],
      byModel: [],
      total: {
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 0,
        costUsd: 0,
        unpricedRuns: 0,
        costEstimated: false,
      },
    })
    await both('/api/runs/missing/frames', owner)
    await both('/api/canvases/nope/runs', owner)
    await both('/api/canvases/nope/run-list', owner)
    await both('/api/canvases/nope/usage', owner)
    await both(`/api/canvases/${privateCanvas}/runs/missing`, owner)
    await both(`/api/canvases/${privateCanvas}/runs/exec_timeline`, owner)
    await both(`/api/canvases/${canvas}/runs`, viewer)
    await both(`/api/canvases/${privateCanvas}/runs`, stranger)
    await both(`/api/runs/private_run/frames`, stranger)
    await both(`/api/runs/private_run/frames`, viewer)
    await both(`/api/canvases/${canvas}/usage`, viewer)
    await both(`/api/canvases/${canvas}/usage`, stranger)
    await both(`/api/canvases/${canvas}/runs/exec_timeline`, viewer)
    const guest = new Client(control)
    await both(`/api/canvases/${canvas}/runs`, guest)
    await both('/api/runs/run_running', guest)
    await both('/api/runs/run_review/frames', guest)
  })

  it('lists runs with costs only for editors and pages them', async () => {
    const base = `/api/canvases/${canvas}`
    const asEditor = await bothJson<{ id: string; costUsd?: number }[]>(`${base}/runs`, owner)
    expect(asEditor.find((run) => run.id === 'run_running')?.costUsd).toBe(0.5)
    const asViewer = await bothJson<{ id: string; costUsd?: number }[]>(`${base}/runs`, viewer)
    expect(asViewer.every((run) => run.costUsd === undefined)).toBe(true)
    await both(`${base}/runs?limit=2`, owner)
    await both(`${base}/runs?limit=0`, owner)
    await both(`${base}/runs?limit=9999`, owner)
    await both(`${base}/runs?limit=-3`, owner)

    for (const query of [
      '',
      `?since=${T}`,
      '?filter=needs_me',
      '?filter=working',
      '?filter=settled',
      '?agent=Diazo&kind=task',
      '?thread=thread-a',
      '?kind=chat&filter=settled',
      '?limit=2',
      '?limit=0.5',
      `?since=${T}&limit=3`,
    ]) {
      await both(`${base}/run-list${query}`, owner)
      await both(`${base}/run-list${query}`, viewer)
    }
    for (const query of [
      '?filter=mine',
      '?kind=meeting',
      '?since=today',
      '?since=-1',
      '?cursor=zz',
      '?filter=toString',
      '?agent=a&agent=b',
      '?agent%5B%5D=a',
    ]) {
      await both(`${base}/run-list${query}`, owner)
    }

    let cursor = ''
    let pages = 0
    do {
      const body = await bothJson<{ nextCursor?: string; runs: { id: string }[] }>(
        `${base}/run-list?limit=2${cursor}`,
        owner,
      )
      cursor = body.nextCursor ? `&cursor=${body.nextCursor}` : ''
      pages++
      expect(pages).toBeLessThan(20)
    } while (cursor)
    expect(pages).toBeGreaterThan(2)
  })

  it('reads one run page by page, hiding costs from viewers', async () => {
    await both('/api/runs/run_running', owner)
    await both('/api/runs/run_running?after=1&limit=2', owner)
    await both('/api/runs/run_running?after=1&limit=2', viewer)
    await both('/api/runs/run_running?after=4', viewer)
    await both('/api/runs/run_running?after=5', owner)
    await both('/api/runs/run_running?after=0&limit=0', owner)
    await both('/api/runs/run_done', viewer)
    await both('/api/runs/run_done', owner)
    await both('/api/runs/missing', owner)
    await both('/api/runs/run_running?after=bad', owner)
  })

  it('reads replay timelines and reviewed frames the same', async () => {
    await both(`/api/canvases/${canvas}/runs/exec_timeline`, owner)
    await both(`/api/canvases/${privateCanvas}/runs/exec_timeline`, owner)
    await both(`/api/canvases/${canvas}/runs/missing`, owner)
    await both('/api/runs/run_review/frames', owner)
    await both('/api/runs/run_review/frames', viewer)
    await both('/api/runs/run_failed/frames', owner)
    await both('/api/runs/run_done/frames', owner)
    await both('/api/runs/missing/frames', owner)
    await both('/api/canvases/nope/runs/exec_timeline', owner)
    await both(`/api/canvases/${privateCanvas}/runs/exec_timeline`, stranger)
  })

  it('reads the usage report and removes cost from non-editors', async () => {
    const report = await bothJson<{
      runs: unknown[]
      byModel: unknown[]
      total: Record<string, unknown>
    }>(`/api/canvases/${canvas}/usage`, owner)
    expect(report.runs).toHaveLength(4)
    expect(report.byModel.length).toBeGreaterThan(2)
    expect(report.total).toMatchObject({ runs: 4, unpricedRuns: 2 })
  })

  it('sends the same runs and pendingFrames in room init, without costs to viewers', async () => {
    const ownerInit = await roomInit(control.port, owner, canvas)
    const rustOwner = await roomInit(rust.port, owner, canvas)
    expect(JSON.stringify(rustOwner.runs)).toBe(JSON.stringify(ownerInit.runs))
    expect(JSON.stringify(rustOwner.pendingFrames)).toBe(JSON.stringify(ownerInit.pendingFrames))

    const viewerInit = await roomInit(control.port, viewer, canvas)
    const rustViewer = await roomInit(rust.port, viewer, canvas)
    expect(JSON.stringify(rustViewer.runs)).toBe(JSON.stringify(viewerInit.runs))
    expect(JSON.stringify(rustViewer.pendingFrames)).toBe(JSON.stringify(viewerInit.pendingFrames))
    expect(JSON.stringify(rustViewer.runs)).not.toContain('costUsd')
  })
})
