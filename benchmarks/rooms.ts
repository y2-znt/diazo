/*
 * What a room costs the server (ADR 0017): one message to everyone on a canvas,
 * then opening it, with more and more people there.
 */
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { parseArgs } from 'node:util'
import WebSocket from 'ws'
import { startRust } from '../tests/rustParityRig.ts'
import { createFixtures } from './lib/fixtures.ts'
import { median, percentile } from './lib/report.ts'
import { readUsage, startBenchServer } from './lib/server.ts'

const RUN_SECONDS = 1
const ROUNDS = 3
const PEOPLE = [2, 10, 50]

const { values } = parseArgs({ options: { bin: { type: 'string' }, database: { type: 'string' } } })
const abort = new AbortController()
for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => abort.abort(new Error(`stopped by ${name}`)))

interface Person {
  ws: WebSocket
  /** resolves with the next message of this type, not parsed */
  next(type: string): Promise<Buffer>
}

async function enter(base: string, cookie: string, canvasId: string): Promise<Person> {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { cookie } })
  const waiting = new Map<string, (data: Buffer) => void>()
  ws.on('message', (data: Buffer) => {
    const type = /^\{"type":"([^"]+)"/.exec(data.toString('latin1', 0, 64))?.[1] ?? ''
    waiting.get(type)?.(data)
    waiting.delete(type)
  })
  const next = (type: string) =>
    new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${type} within 10 s`)), 10_000)
      waiting.set(type, (data) => {
        clearTimeout(timer)
        resolve(data)
      })
    })
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject))
  const opened = next('init')
  const clientId = randomBytes(6).toString('hex')
  ws.send(JSON.stringify({ type: 'join', canvasId, clientId, name: 'Bench', kind: 'user', deferHtml: true }))
  await opened
  return { ws, next }
}

let versions = ''
const node = await startBenchServer(abort.signal, (dir) => ({
  CANVAS_VERSIONS_FILE: (versions = path.join(dir, 'versions')),
  ...(values.database ? { DATABASE_URL: values.database } : {}),
}))
let rust: Awaited<ReturnType<typeof startRust>> | undefined
try {
  const { cookie, canvases, frameIds } = await createFixtures(node.base, abort.signal)
  const ways = [{ way: 'Node', base: node.base, pids: [node.pid] }]
  if (values.bin) {
    rust = await startRust(values.bin, { env: { NODE_SERVER_URL: node.base, CANVAS_VERSIONS_FILE: versions } })
    ways.push({ way: 'Rust', base: `http://127.0.0.1:${rust.port}`, pids: [node.pid, rust.child.pid!] })
  }
  const table: Record<string, Record<string, number>> = {}
  let x = 0
  const patch = async (url: string, change: Record<string, unknown>) => {
    const res = await fetch(node.base + url, {
      method: 'PATCH',
      headers: { cookie, origin: node.base, 'content-type': 'application/json' },
      body: JSON.stringify(change),
    })
    if (!res.ok) throw new Error(`PATCH ${url}: ${res.status}`)
    await res.arrayBuffer()
  }
  for (const people of PEOPLE) {
    const runs = new Map<string, Record<string, number>[]>()
    for (let round = 0; round <= ROUNDS; round++) {
      for (const { way, base, pids } of ways) {
        const room = await Promise.all(Array.from({ length: people }, () => enter(base, cookie, canvases.small)))
        const everyone = (type: string, to: Person[]) => Promise.all(to.map((person) => person.next(type)))
        const steps: Record<string, () => Promise<unknown>> = {
          cursor: async () => {
            const heard = everyone('cursor', room.slice(1))
            room[0]!.ws.send(JSON.stringify({ type: 'cursor', x: ++x, y: 20 }))
            await heard
          },
          'edit of a 20 KB frame': async () => {
            const heard = everyone('frame:updated', room)
            await Promise.all([patch(`/api/frames/${frameIds[0]}`, { x: ++x }), heard])
          },
        }
        if (people === PEOPLE[0]) {
          const open = async () => (await enter(base, cookie, canvases.large)).ws.terminate()
          steps['opening 1 MB'] = open
          steps['renaming, then opening 1 MB'] = async () => {
            await patch(`/api/canvases/${canvases.large}`, { name: `Large ${++x}` })
            await open()
          }
        }
        for (const [step, once] of Object.entries(steps)) {
          const cpu = () => Promise.all(pids.map(async (pid) => (await readUsage(pid)).cpuSeconds))
          const before = await cpu()
          const times: number[] = []
          const end = performance.now() + RUN_SECONDS * 1000
          while (performance.now() < end) {
            abort.signal.throwIfAborted()
            const start = performance.now()
            await once()
            times.push(performance.now() - start)
          }
          const after = await cpu()
          if (!round) continue
          const [nodeCpu, rustCpu = 0] = after.map((total, i) => ((total - before[i]!) * 1e6) / times.length)
          const sorted = times.sort((a, b) => a - b)
          const name = `${step}, ${people} people, ${way}`
          if (!runs.has(name)) runs.set(name, [])
          runs.get(name)!.push({
            'p50 ms': percentile(sorted, 50)!,
            'p99 ms': percentile(sorted, 99)!,
            'Node CPU µs': nodeCpu!,
            'Rust CPU µs': rustCpu,
          })
        }
        for (const { ws } of room) ws.terminate()
      }
    }
    for (const [name, all] of runs)
      table[name] = Object.fromEntries(
        Object.keys(all[0]!).map((key) => [key, Number(median(all.map((run) => run[key]!))!.toFixed(2))]),
      )
  }
  console.log(`median of ${ROUNDS} runs of ${RUN_SECONDS} s`)
  console.table(table)
} finally {
  rust?.child.kill()
  await node.stop()
}
