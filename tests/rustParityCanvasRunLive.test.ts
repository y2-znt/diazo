/*
 * DIA-211: live run messages from Node reach the native Rust room under
 * CANVAS_OWNER=rust, with costs kept for editors and nothing sent to guests.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type Server } from './harness.ts'
import { createFrame, RunBoard } from './runRig.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres, type TestDatabase } from './realPostgres.ts'
import { StubModel } from './stubModel.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = Boolean(binary && (url || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-run-live-secret-for-testing'
const SECRET = Buffer.alloc(64, 'l')
const PASSWORD = 'password12345'

type RoomMessage = Record<string, unknown>

interface LiveRun {
  id?: string
  state?: string
  costUsd?: number
}

interface LiveEvent {
  runId?: string
  type?: string
  payload?: { costUsd?: number }
}

const isLive = (m: RoomMessage) => m.type === 'run' || m.type === 'run:event' || m.type === 'run:frame'

function liveRun(room: { messages: RoomMessage[] }, id: string): LiveRun | undefined {
  for (let i = room.messages.length - 1; i >= 0; i--) {
    const msg = room.messages[i]!
    if (msg.type !== 'run') continue
    const run = msg.run as LiveRun | undefined
    if (run?.id === id) return run
  }
  return undefined
}

function liveEvent(room: { messages: RoomMessage[] }, id: string): LiveEvent | undefined {
  for (let i = room.messages.length - 1; i >= 0; i--) {
    const msg = room.messages[i]!
    if (msg.type !== 'run:event') continue
    const event = msg.event as LiveEvent | undefined
    if (event?.runId === id) return event
  }
  return undefined
}

function liveFrame(room: { messages: RoomMessage[] }, id: string): boolean {
  return room.messages.some((msg) => msg.type === 'run:frame' && msg.runId === id && typeof msg.frameId === 'string')
}

describe.skipIf(!available)('live run messages in the Rust native room', () => {
  let local: LocalPostgres | undefined
  let stub: StubModel
  let dir: string
  let db: TestDatabase
  let server: Server
  let owner: Client
  let viewer: Client
  let canvas: string
  let versions: string
  let secret: string
  const sockets: WebSocket[] = []

  async function signIn(email: string, name: string): Promise<Client> {
    const client = new Client(server)
    const res = await client.post('/api/auth/sign-up/email', { email, password: PASSWORD, name })
    if (res.status !== 200) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`)
    return client
  }

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    stub = await StubModel.start()
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-run-live-'))
    versions = path.join(dir, 'versions')
    writeFileSync(versions, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 65_536)]))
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
      `create trigger writer_audit_run_frames after insert or update or delete on run_frames
       for each row execute function record_writer()`,
    )
    server = await boot(
      {
        DATABASE_URL: db.pg.url,
        EMBEDDED_POSTGRES_BIN: '',
        SMTP_HOST: '',
        BETTER_AUTH_SECRET: AUTH,
        CANVAS_VERSIONS_FILE: versions,
        CANVAS_OWNER: 'rust',
        RUST_SERVER_BIN: BIN,
        RESIDENT_TASK_LIMIT: '25',
        DOOP_RUNNER_LEASE_MS: '1200',
        ...stub.tierEnv(),
      },
      undefined,
      inject('templateDir'),
    )
    secret = readFileSync(versions).subarray(8, 72).toString('latin1')
    owner = await signIn('run-live-owner@test.dev', 'Owner')
    viewer = await signIn('run-live-viewer@test.dev', 'Viewer')
    const created = await owner.post('/api/canvases', { name: 'Live runs' })
    expect(created.status, await created.clone().text()).toBe(200)
    canvas = ((await created.json()) as { id: string }).id
    expect((await owner.patch(`/api/canvases/${canvas}`, { linkAccess: 'view' })).status).toBe(200)
  }, 240_000)

  afterAll(async () => {
    for (const ws of sockets) ws.close()
    server?.stop({ keepData: true })
    await server?.stopped
    await stub?.stop()
    await db?.remove()
    await local?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  function connect(cookie?: string): Promise<{ ws: WebSocket; messages: RoomMessage[] }> {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, cookie ? { headers: { Cookie: cookie } } : {})
    sockets.push(ws)
    const messages: RoomMessage[] = []
    ws.on('message', (data) => messages.push(JSON.parse(String(data)) as RoomMessage))
    return new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve())
      ws.on('error', reject)
    }).then(async () => {
      ws.send(
        JSON.stringify({
          type: 'join',
          canvasId: canvas,
          clientId: `live-${Math.random()}`,
          name: 'Live',
          kind: 'user',
        }),
      )
      await until(() => messages.some((m) => m.type === 'init'), 'room init')
      return { ws, messages }
    })
  }

  it('relays a real run live to the native room, and never to guests', async () => {
    const editor = await connect(owner.header())
    const reader = await connect(viewer.header())
    const guest = await connect()
    stub.says((turn) =>
      turn.since.length === 0 ? { text: 'Drawing.', calls: [createFrame('Pricing')] } : { text: 'Ready.' },
    )
    const board = new RunBoard(owner, canvas)
    const card = await board.queueCard('Draw a pricing page')
    const run = await board.runOf(card, 'needs_review')
    await until(() => liveRun(editor, run.id)?.state === 'needs_review', 'the editor hears the run finish')
    await until(() => liveRun(reader, run.id)?.state === 'needs_review', 'the viewer hears the run finish')
    for (const room of [editor, reader]) {
      expect(liveEvent(room, run.id)).toBeDefined()
      expect(liveFrame(room, run.id)).toBe(true)
    }
    expect(guest.messages.filter(isLive)).toEqual([])
    const frames = await until(async () => {
      const rows = await db.pg.query<{
        run_id: string
        canvas_id: string
        name: string
        created: boolean
        decision: string
      }>('select run_id, canvas_id, name, created, decision from run_frames where run_id=$1', [run.id])
      return rows.length > 0 ? rows : undefined
    }, 'the run frame record')
    expect(frames).toContainEqual({
      run_id: run.id,
      canvas_id: canvas,
      name: 'Pricing',
      created: true,
      decision: 'pending',
    })
    const writers = await db.pg.query<{ writer: string }>(
      "select distinct writer from writer_audit where tbl = 'run_frames'",
    )
    expect(writers.map((row) => row.writer)).toEqual(['rust'])
  })

  it('strips costs from live run messages for non-editors and guests', async () => {
    const editor = await connect(owner.header())
    const reader = await connect(viewer.header())
    const guest = await connect()
    const headers = { 'content-type': 'application/json', 'x-diazo-secret': secret }
    const now = Date.now()
    const messages = [
      {
        type: 'run',
        run: {
          id: 'run_live_cost',
          canvasId: canvas,
          kind: 'task',
          agent: 'Diazo',
          owner: { name: 'Owner' },
          state: 'running',
          title: 'Cost',
          frameIds: [],
          attempt: 1,
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 1.25,
          createdAt: now,
        },
      },
      {
        type: 'run:event',
        event: {
          runId: 'run_live_cost',
          seq: 1,
          at: now,
          type: 'usage',
          payload: { tokensIn: 10, tokensOut: 5, costUsd: 2.5 },
        },
      },
    ]
    for (const msg of messages) {
      const res = await fetch(`${server.base}/internal/rooms/${canvas}/emit`, {
        method: 'POST',
        headers,
        body: JSON.stringify(msg),
      })
      expect(res.status).toBe(200)
    }
    await until(
      () =>
        liveRun(editor, 'run_live_cost') &&
        liveRun(reader, 'run_live_cost') &&
        liveEvent(editor, 'run_live_cost') &&
        liveEvent(reader, 'run_live_cost'),
      'live run messages',
    )
    expect(liveRun(editor, 'run_live_cost')!.costUsd).toBe(1.25)
    expect(liveRun(reader, 'run_live_cost')!).not.toHaveProperty('costUsd')
    expect(liveEvent(editor, 'run_live_cost')!.payload!.costUsd).toBe(2.5)
    expect(liveEvent(reader, 'run_live_cost')!.payload!).not.toHaveProperty('costUsd')
    expect(guest.messages.filter(isLive)).toEqual([])
  })
})
