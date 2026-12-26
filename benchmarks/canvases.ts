/*
 * Opening a canvas: the Node server as it is, a Node that would keep its
 * packed answer, and the Rust server in front, which keeps it (ADR 0017). Then
 * the same while somebody edits the canvas. The Node that keeps it checks no
 * session and no access right, which the two others do.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import compression from 'compression'
import express from 'express'
import type { Pool } from 'undici'
import { freePort } from '../tests/freePort.ts'
import { createFixtures } from './lib/fixtures.ts'
import { createPool, runLoad } from './lib/load.ts'
import { median, percentile } from './lib/report.ts'
import { readUsage, startBenchServer } from './lib/server.ts'

const RUN_SECONDS = 2
const ROUNDS = 3
const EDITS_PER_SECOND = 10
const KEEP = '--keep'
const CONCURRENCY = 4

/** The least a Node that keeps its answer has to do: Express, and the bytes. */
function keep(from: string, cookie: string): void {
  const app = express()
  app.disable('x-powered-by')
  app.use(compression())
  let kept: { body: Buffer; etag: string } | undefined
  app.get('/api/canvases/:id', async (req, res) => {
    if (!kept) {
      const answer = await fetch(from + req.path, { headers: { cookie, 'accept-encoding': 'gzip' } })
      kept = { body: gzipSync(Buffer.from(await answer.arrayBuffer())), etag: answer.headers.get('etag')! }
    }
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', ETag: kept.etag })
    res.send(kept.body)
  })
  const server = createServer(app).listen(0, '127.0.0.1', () =>
    console.log(`:${(server.address() as AddressInfo).port}`),
  )
}

const children: ChildProcess[] = []

async function start(command: string, args: string[], env: Record<string, string> = {}) {
  const child = spawn(command, args, {
    env: { PATH: process.env.PATH, NODE_ENV: 'production', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(child)
  const base = await new Promise<string>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`${command} exited with ${code}`)))
    child.stdout.once('data', (chunk: Buffer) => {
      const port = /:(\d+)$/.exec(chunk.toString().trim())?.[1]
      if (port) resolve(`http://127.0.0.1:${port}`)
      else reject(new Error(`${command} gave no address`))
    })
  })
  return { base, pid: child.pid! }
}

async function main(database: string) {
  execFileSync('cargo', ['build', '--release', '--locked', '-p', 'diazo-server'], { stdio: 'inherit' })
  const abort = new AbortController()
  for (const name of ['SIGINT', 'SIGTERM'] as const)
    process.on(name, () => abort.abort(new Error(`stopped by ${name}`)))
  let shared: Record<string, string> = {}
  const node = await startBenchServer(
    abort.signal,
    (dir) =>
      (shared = {
        DATABASE_URL: database,
        BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      }),
  )
  const pools: Pool[] = []
  try {
    const { cookie, canvases } = await createFixtures(node.base, abort.signal)
    const url = `/api/canvases/${canvases.large}`
    const keeper = await start(process.execPath, [
      ...['--import', import.meta.resolve('tsx'), fileURLToPath(import.meta.url)],
      ...[KEEP, node.base, cookie],
    ])
    const rust = await start('target/release/diazo-server', [], {
      ...shared,
      PORT: String(await freePort()),
      BETTER_AUTH_URL: node.base,
      NODE_SERVER_URL: node.base,
    })
    const ways = [
      { way: 'Node today, gzip', base: node.base, encoding: 'gzip', pids: [node.pid] },
      { way: 'Node today, br', base: node.base, encoding: 'br', pids: [node.pid] },
      { way: 'Node that keeps it, gzip', base: keeper.base, encoding: 'gzip', pids: [keeper.pid] },
      { way: 'Rust in front, gzip', base: rust.base, encoding: 'gzip', pids: [rust.pid, node.pid] },
    ].map((way) => {
      const pool = createPool(way.base, CONCURRENCY)
      pools.push(pool)
      return { ...way, pool }
    })

    const cases = [
      { name: 'nobody edits', edits: false, ways },
      /* the Node that keeps it never hears of an edit here */
      {
        name: `${EDITS_PER_SECOND} edits a second`,
        edits: true,
        ways: ways.filter(({ base }) => base !== keeper.base),
      },
    ]
    const frame = await fetch(node.base + url, { headers: { cookie } })
      .then((res) => res.json() as Promise<{ frames: { id: string }[] }>)
      .then(({ frames }) => frames[0]!.id)
    let x = 0
    const edit = () =>
      fetch(`${node.base}/api/frames/${frame}`, {
        method: 'PATCH',
        headers: { cookie, origin: node.base, 'content-type': 'application/json' },
        body: JSON.stringify({ x: ++x }),
      }).then((res) => {
        if (!res.ok) throw new Error(`edit: ${res.status}`)
      })

    const reference = gunzipSync(await read(ways[0]!.pool, url, cookie)).toString()
    for (const { pool, way, encoding } of ways)
      if (encoding === 'gzip' && gunzipSync(await read(pool, url, cookie)).toString() !== reference)
        throw new Error(`${way}: another canvas`)

    const table: Record<string, Record<string, number>> = {}
    for (const { name, edits, ways } of cases) {
      const runs = new Map(ways.map(({ way }) => [way, [] as Record<string, number>[]]))
      /* the first round only warms up; in turn, so a slower moment reaches all */
      for (let round = 0; round <= ROUNDS; round++) {
        for (const { way, pool, encoding, pids } of ways) {
          const usage = async () => {
            const all = await Promise.all(pids.map(readUsage))
            return all.reduce((total, { cpuSeconds }) => total + cpuSeconds, 0)
          }
          const before = await usage()
          let failed: unknown
          const timer =
            edits && setInterval(() => void edit().catch((error: unknown) => (failed = error)), 1000 / EDITS_PER_SECOND)
          const request = {
            method: 'GET' as const,
            path: url,
            headers: { cookie, 'accept-encoding': encoding },
          }
          const result = await runLoad(pool, CONCURRENCY, RUN_SECONDS, () => request, abort.signal)
          if (timer) clearInterval(timer)
          const after = await usage()
          const served = result.latenciesMs.length
          if (failed) throw failed
          if (result.errors || !served) throw new Error(`${name}, ${way}: ${result.errors} errors, ${served} answers`)
          if (!round) continue
          const sorted = result.latenciesMs.sort((a, b) => a - b)
          runs.get(way)!.push({
            'req/s': served / result.seconds,
            'p50 ms': percentile(sorted, 50)!,
            'p99 ms': percentile(sorted, 99)!,
            'CPU ms/req': ((after - before) * 1000) / served,
            'KB/res': result.bytes / served / 1024,
          })
        }
      }
      for (const [way, all] of runs)
        table[`${name}, ${way}`] = Object.fromEntries(
          Object.keys(all[0]!).map((key) => [key, Number(median(all.map((run) => run[key]!))!.toFixed(3))]),
        )
    }
    console.log(
      `${(reference.length / 1024).toFixed(0)} KB of JSON, ${CONCURRENCY} at once, median of ${ROUNDS} runs of ${RUN_SECONDS} s`,
    )
    console.table(table)
  } finally {
    await Promise.all(pools.map((pool) => pool.destroy()))
    for (const child of children) child.kill()
    await node.stop()
  }
}

async function read(pool: Pool, path: string, cookie: string): Promise<Buffer> {
  const answer = await pool.request({ method: 'GET', path, headers: { cookie, 'accept-encoding': 'gzip' } })
  return Buffer.from(await answer.body.arrayBuffer())
}

const LOCAL = ['localhost', '127.0.0.1', '[::1]']

const [first = '', from, cookie] = process.argv.slice(2)
if (first === KEEP && from && cookie) keep(from, cookie)
else if (LOCAL.includes(URL.parse(first)?.hostname ?? '')) await main(first)
else throw new Error('Give the address of an empty Postgres on this machine: it is written to')
