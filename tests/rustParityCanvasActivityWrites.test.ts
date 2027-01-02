/*
 * DIA-214 writes: under CANVAS_OWNER=rust, Rust writes `activity` and
 * `decisions` and broadcasts them in the native room.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres, type TestDatabase } from './realPostgres.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = Boolean(binary && (url || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-activity-writes-secret-for-testing'
const SECRET = Buffer.alloc(64, 'w')
const PASSWORD = 'password12345'

type RoomMessage = Record<string, unknown>

describe.skipIf(!available)('Rust activity and decision writes on Postgres', () => {
  let local: LocalPostgres | undefined
  let dir: string
  let db: TestDatabase
  let server: Server
  let owner: Client
  let canvas: string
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
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-activity-writes-'))
    const versions = path.join(dir, 'versions')
    writeFileSync(versions, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 65_536)]))
    db = await startPostgresDatabase(url || local!.url)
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
      },
      undefined,
      inject('templateDir'),
    )
    secret = readFileSync(versions).subarray(8, 72).toString('latin1')
    owner = await signIn('activity-writes-owner@test.dev', 'Owner')
    const created = await owner.post('/api/canvases', { name: 'Activity writes' })
    expect(created.status, await created.clone().text()).toBe(200)
    canvas = ((await created.json()) as { id: string }).id
    expect((await owner.patch(`/api/canvases/${canvas}`, { linkAccess: 'view' })).status).toBe(200)
  }, 240_000)

  afterAll(async () => {
    for (const ws of sockets) ws.close()
    server?.stop({ keepData: true })
    await server?.stopped
    await db?.remove()
    await local?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  function connect(cookie?: string): Promise<{ messages: RoomMessage[] }> {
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
          clientId: `writes-${Math.random()}`,
          name: 'W',
          kind: 'user',
        }),
      )
      await until(() => messages.some((m) => m.type === 'init'), 'room init')
      return { messages }
    })
  }

  it('logs a card activity in Rust and sends it to members, not guests', async () => {
    const editor = await connect(owner.header())
    const guest = await connect()
    const added = await owner.post(`/api/canvases/${canvas}/cards`, { title: 'Draw a pricing page' })
    expect(added.status, await added.clone().text()).toBe(200)
    const seen = (room: { messages: RoomMessage[] }) =>
      room.messages.find(
        (m) =>
          m.type === 'activity' &&
          (m.item as { actorName?: string; message?: string })?.actorName === 'Owner' &&
          String((m.item as { message?: string })?.message).includes('Draw a pricing page'),
      )
    await until(() => seen(editor), 'the activity message')
    expect(seen(editor)).toMatchObject({
      type: 'activity',
      item: {
        actorName: 'Owner',
        actorKind: 'user',
        actorColor: expect.any(String),
        at: expect.any(Number),
      },
    })
    expect(seen(guest)).toBeUndefined()
    const message = (seen(editor)!.item as { message: string }).message
    const rows = await db.pg.query<{ actor_name: string; actor_kind: string; message: string }>(
      'select actor_name, actor_kind, message from activity where canvas_id=$1',
      [canvas],
    )
    expect(rows).toContainEqual({ actor_name: 'Owner', actor_kind: 'user', message })
  })

  it('writes a decision in Rust and sends it to members, not guests', async () => {
    const editor = await connect(owner.header())
    const guest = await connect()
    const decision = {
      id: 'dec_live_1',
      text: 'Keep the spacing tight',
      source: 'feedback',
      from: 'Owner',
      agentName: 'Diazo',
      at: Date.now(),
    }
    const res = await fetch(`${server.base}/internal/canvas-decisions/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-diazo-secret': secret },
      body: JSON.stringify({ canvasId: canvas, decision, broadcast: true }),
    })
    expect(res.status).toBe(204)
    const seen = (room: { messages: RoomMessage[] }) =>
      room.messages.find((m) => m.type === 'decision' && (m.decision as { id?: string })?.id === decision.id)
    await until(() => seen(editor), 'the decision message')
    expect(seen(editor)).toMatchObject({ type: 'decision', decision })
    expect(seen(guest)).toBeUndefined()
    const rows = await db.pg.query<{ text: string; source: string; from_name: string; agent_name: string }>(
      'select text, source, from_name, agent_name from decisions where canvas_id=$1 and id=$2',
      [canvas, decision.id],
    )
    expect(rows).toEqual([{ text: decision.text, source: 'feedback', from_name: 'Owner', agent_name: 'Diazo' }])
  })
})
