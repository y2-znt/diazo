/*
 * Rooms that stay open for hours (ADR 0017): people on several canvases, edits
 * and cursors all along, and the memory of each server once a minute. Then the
 * Rust server is stopped twice, first at once (SIGKILL), then properly
 * (SIGTERM), while the edits go on.
 */
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import pg from 'pg'
import WebSocket from 'ws'
import { createFixtures, frameHtml } from './lib/fixtures.ts'
import { median, percentile } from './lib/report.ts'
import { readUsage, rustPid, startBenchServer } from './lib/server.ts'

const ROOMS = 5
const PEOPLE = 20
const FRAMES = 10
const EDIT_EVERY_MS = 2_000
const CURSOR_EVERY_MS = 200
/** One person of one room leaves, and somebody else opens the canvas. */
const VISIT_EVERY_MS = 10_000
/** What the browser waits for before it comes back (src/lib/ws.ts). */
const BACK_AFTER_MS = 1_200

const { values } = parseArgs({
  options: {
    database: { type: 'string' },
    bin: { type: 'string' },
    minutes: { type: 'string', default: '480' },
    /** after each of the two stops */
    after: { type: 'string', default: '10' },
  },
})
if (!values.database) throw new Error('--database is missing: an empty Postgres, it is written to')
const abort = new AbortController()
const { signal } = abort
for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => abort.abort(new Error(`stopped by ${name}`)))

const count = {
  edits: 0,
  editsSentAgain: 0,
  /** a connected person who got the next edit of a frame without this one */
  missed: 0,
  /** a connected person who did not have an edit when the next one was made */
  late: 0,
  /** a canvas opened after an edit that does not show it */
  stale: 0,
  dropped: 0,
  /** a canvas that did not open, and was asked for again */
  opensSentAgain: 0,
  /** somebody who left without ever getting in */
  neverIn: 0,
  /** the failures above that no stop explains */
  outsideStops: 0,
  visits: 0,
}
/** Around a stop, one edit after the other: some are on their way when it happens. */
let hurry = false
function failed(what: 'editsSentAgain' | 'dropped' | 'opensSentAgain' | 'neverIn') {
  count[what]++
  if (!hurry) count.outsideStops++
}
const times: number[] = []

interface Frame {
  id: string
  x: number
}

class Person {
  readonly frames = new Map<string, number>()
  here = false
  private ws?: WebSocket
  private gone = false

  constructor(
    readonly room: Room,
    private readonly base: string,
    private readonly cookie: string,
  ) {
    this.open()
  }

  private open() {
    const ws = new WebSocket(`${this.base.replace('http', 'ws')}/ws`, { headers: { cookie: this.cookie } })
    this.ws = ws
    ws.on('error', () => {})
    ws.on('open', () => {
      const clientId = randomBytes(6).toString('hex')
      this.send({ type: 'join', canvasId: this.room.canvasId, clientId, name: 'Bench', kind: 'user', deferHtml: true })
    })
    ws.on('message', (data: Buffer) => {
      const type = /^\{"type":"([^"]+)"/.exec(data.toString('latin1', 0, 64))?.[1]
      if (type === 'init') {
        for (const { id, x } of JSON.parse(data.toString()).canvas.frames as Frame[]) this.frames.set(id, x)
        this.here = true
      } else if (type === 'frame:updated') {
        const { id, x } = JSON.parse(data.toString()).frame as Frame
        const known = this.frames.get(id)
        if (known !== undefined && x !== known && x !== known + 1) count.missed++
        this.frames.set(id, x)
      }
    })
    ws.on('close', () => {
      if (this.gone) return
      if (this.here) failed('dropped')
      this.here = false
      setTimeout(() => this.gone || this.open(), BACK_AFTER_MS)
    })
  }

  send(message: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  leave() {
    if (!this.here) failed('neverIn')
    this.gone = true
    this.ws?.close()
  }
}

/** Every edit adds one to the `x` of its frame, so a hole shows. */
class Room {
  readonly accepted = new Map<string, { x: number; html?: string }>()
  people: Person[] = []
  constructor(readonly canvasId: string) {}

  behind(id: string): Person[] {
    return this.people.filter((person) => person.here && person.frames.get(id) !== this.accepted.get(id)!.x)
  }
}

const node = await startBenchServer(signal, () => ({
  DATABASE_URL: values.database!,
  ...(values.bin ? { RUST_SERVER_BIN: path.resolve(values.bin) } : {}),
}))
void node.exited.then(() => abort.abort(new Error('the Node server stopped')))

const folder = fileURLToPath(new URL('results/', import.meta.url))
mkdirSync(folder, { recursive: true })
const log = path.join(
  folder,
  `hours-${values.bin ? 'rust' : 'node'}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
)
const note = (entry: Record<string, unknown>) => {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry })
  appendFileSync(log, `${line}\n`)
  console.log(line)
}

const { base } = node
const { cookie } = await createFixtures(base, signal)
const headers = { cookie, origin: base, 'content-type': 'application/json' }
const post = async <T>(url: string, body: unknown): Promise<T> => {
  const res = await fetch(base + url, { method: 'POST', headers, body: JSON.stringify(body) })
  if (!res.ok) throw new Error(`POST ${url}: ${res.status}`)
  return (await res.json()) as T
}
const opened = async (room: Room) => {
  const res = await fetch(`${base}/api/canvases/${room.canvasId}`, {
    headers: { cookie },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`GET canvas: ${res.status}`)
  return ((await res.json()) as { frames: (Frame & { html: string })[] }).frames
}

const rooms: Room[] = []
for (let r = 0; r < ROOMS; r++) {
  const room = new Room((await post<{ id: string }>('/api/canvases', { name: `Room ${r}` })).id)
  for (let f = 0; f < FRAMES; f++) {
    const place = { name: `Frame ${f}`, x: 0, y: f * 600, width: 720, height: 520, html: frameHtml(f) }
    room.accepted.set((await post<{ id: string }>(`/api/canvases/${room.canvasId}/frames`, place)).id, { x: 0 })
  }
  room.people = Array.from({ length: PEOPLE }, () => new Person(room, base, cookie))
  rooms.push(room)
}
const everyoneHere = () => rooms.every(({ people }) => people.every(({ here }) => here))
async function waitForEveryone(ms = 60_000): Promise<number> {
  const start = performance.now()
  while (!everyoneHere()) {
    signal.throwIfAborted()
    if (performance.now() - start > ms) throw new Error('somebody did not come back')
    await sleep(20)
  }
  return Math.round(performance.now() - start)
}
await waitForEveryone()

let editing = true
/** Until it is accepted, as a person would. */
async function edit(room: Room, id: string, change: { x: number; html?: string }) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    const start = performance.now()
    const res = await fetch(`${base}/api/frames/${id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(change),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined)
    await res?.arrayBuffer().catch(() => undefined)
    if (res?.ok) {
      times.push(performance.now() - start)
      room.accepted.set(id, { ...room.accepted.get(id), ...change })
      count.edits++
      return
    }
    if (res && res.status < 500) throw new Error(`PATCH frame: ${res.status}`)
    failed('editsSentAgain')
    await sleep(100)
  }
}
async function openUntilItWorks(room: Room) {
  for (;;) {
    signal.throwIfAborted()
    const frames = await opened(room).catch(() => undefined)
    if (frames) return frames
    failed('opensSentAgain')
    await sleep(100)
  }
}
async function keepEditing(room: Room, offset: number) {
  const ids = [...room.accepted.keys()]
  await sleep(offset)
  for (let n = 0; editing; n++) {
    signal.throwIfAborted()
    const id = ids[n % ids.length]!
    const x = room.accepted.get(id)!.x + 1
    await edit(room, id, n % 5 ? { x } : { x, html: frameHtml(n) })
    /* also around a stop: the next edit of this frame would hide that this one was lost */
    const shown = await openUntilItWorks(room)
    if (shown.find((frame) => frame.id === id)?.x !== x) count.stale++
    if (hurry) continue
    await sleep(EDIT_EVERY_MS)
    count.late += room.behind(id).length
  }
}
const editors = rooms.map((room, i) => keepEditing(room, (i * EDIT_EVERY_MS) / ROOMS))
for (const editor of editors) editor.catch((error: unknown) => abort.abort(error))

let moves = 0
const cursors = setInterval(() => {
  moves++
  for (const { people } of rooms) people[0]!.send({ type: 'cursor', x: moves % 5000, y: 20 })
}, CURSOR_EVERY_MS)
const visits = setInterval(() => {
  const room = rooms[count.visits++ % ROOMS]!
  room.people.pop()!.leave()
  room.people.push(new Person(room, base, cookie))
}, VISIT_EVERY_MS)

const openFiles = async (pid: number) =>
  process.platform === 'linux' ? (await readdir(`/proc/${pid}/fd`)).length : undefined
async function measure(pid: number | undefined) {
  if (!pid) return undefined
  const [{ rssBytes, cpuSeconds }, files] = await Promise.all([readUsage(pid), openFiles(pid)])
  return { mb: Math.round((rssBytes / 1024 ** 2) * 10) / 10, cpuSeconds, files }
}
let minute = 0
async function watch(minutes: number) {
  for (let i = 0; i < minutes; i++) {
    const start = Date.now()
    await sleep(60_000, undefined, { signal })
    const over = Date.now() - start - 60_000
    const sorted = times.splice(0).sort((a, b) => a - b)
    const rust = values.bin ? await rustPid(node.pid) : undefined
    note({
      minute: ++minute,
      node: await measure(node.pid),
      rust: await measure(rust),
      editMs: { p50: median(sorted), p99: percentile(sorted, 99) },
      ...count,
      /* the computer slept */
      ...(over > 5_000 ? { asleepSeconds: Math.round(over / 1000) } : {}),
    })
  }
}

/** Nobody edits for a moment: everybody must then have every accepted edit. */
async function compare(when: string) {
  const client = new pg.Client(values.database)
  await client.connect()
  let wrong = 0
  for (const room of rooms) {
    const [shown, { rows }] = await Promise.all([
      opened(room),
      client.query<Frame & { html: string }>('select id, x, html from frames where canvas_id = $1', [room.canvasId]),
    ])
    for (const [id, { x, html }] of room.accepted) {
      wrong += room.behind(id).length
      for (const list of [shown, rows]) {
        const frame = list.find((frame) => frame.id === id)
        if (frame?.x !== x || (html !== undefined && frame.html !== html)) wrong++
      }
    }
  }
  await client.end()
  note({ compared: when, wrong, everyoneHere: everyoneHere(), ...count })
  return wrong
}

let wrong = 0
try {
  note({ rooms: ROOMS, people: PEOPLE, minutes: Number(values.minutes), behindRust: !!values.bin })
  await watch(Number(values.minutes))
  if (values.bin) {
    for (const how of ['SIGKILL', 'SIGTERM'] as const) {
      hurry = true
      await sleep(EDIT_EVERY_MS + 1_000)
      const old = await rustPid(node.pid)
      const before = { ...count }
      process.kill(old!, how)
      const start = performance.now()
      while (count.dropped === before.dropped && performance.now() - start < 10_000) await sleep(5)
      await waitForEveryone()
      const backMs = Math.round(performance.now() - start)
      let now: number | undefined
      while (!(now = await rustPid(node.pid)) || now === old) await sleep(20, undefined, { signal })
      const rustBackMs = Math.round(performance.now() - start)
      await sleep(1_000)
      hurry = false
      note({
        stopped: how,
        everyoneBackMs: backMs,
        rustBackMs,
        edits: count.edits - before.edits,
        dropped: count.dropped - before.dropped,
        editsSentAgain: count.editsSentAgain - before.editsSentAgain,
        opensSentAgain: count.opensSentAgain - before.opensSentAgain,
        stale: count.stale - before.stale,
      })
      await watch(Number(values.after))
    }
  }
  editing = false
  await Promise.all(editors)
  clearInterval(visits)
  clearInterval(cursors)
  await waitForEveryone()
  await sleep(2_000)
  wrong = await compare('at the end')
  if (wrong || count.missed || count.late || count.stale || count.outsideStops) process.exitCode = 1
} finally {
  editing = false
  clearInterval(visits)
  clearInterval(cursors)
  for (const { people } of rooms) for (const person of people) person.leave()
  await node.stop()
}
