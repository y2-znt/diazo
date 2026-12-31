/*
 * The history of a canvas, read from the database (ADR 0017): one large version
 * of a frame, the list of them, and the past of a design doc. With Node alone,
 * then with Rust in front of it when `--bin` names the binary.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import pg from 'pg'
import { startRust } from '../tests/rustParityRig.ts'
import { createFixtures } from './lib/fixtures.ts'
import { createPool, runLoad } from './lib/load.ts'
import { median, percentile } from './lib/report.ts'
import { readUsage, startBenchServer } from './lib/server.ts'

const CONCURRENCY = 4
const RUN_SECONDS = 2
const ROUNDS = 5
const LARGE = 1024 * 1024
const DOC = 20 * 1024
const VERSIONS = 50

const { values } = parseArgs({ options: { bin: { type: 'string' }, database: { type: 'string' } } })
if (!values.database) throw new Error('usage: history.ts --database <an empty Postgres> [--bin <diazo-server>]')
const abort = new AbortController()
for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => abort.abort(new Error(`stopped by ${name}`)))

/** Real HTML, repeated up to a size. */
const page = readFileSync(new URL('../docs/DESIGN.md', import.meta.url), 'utf8')
const text = (size: number, mark: number) =>
  `<!-- ${mark} -->${page.repeat(Math.ceil(size / page.length))}`.slice(0, size)

let versions = ''
const env = { DATABASE_URL: values.database, BETTER_AUTH_SECRET: 'bench-secret-bench-secret-bench-secret' }
const node = await startBenchServer(abort.signal, (dir) => ({
  ...env,
  CANVAS_VERSIONS_FILE: (versions = path.join(dir, 'versions')),
}))
const db = new pg.Client(values.database)
let rust: Awaited<ReturnType<typeof startRust>> | undefined
try {
  await db.connect()
  const { cookie, canvases, frameIds } = await createFixtures(node.base, abort.signal)
  const canvas = canvases.small
  const frame = frameIds[0]!
  for (let i = 0; i < VERSIONS; i++) {
    await db.query(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by)
       values ($1, $2, $3, $4, 1440, 900, $5, 'Bench')`,
      [`v${i}`, frame, canvas, i ? text(DOC, i) : text(LARGE, i), i],
    )
    await db.query(
      `insert into guideline_versions (id, canvas_id, name, markdown, saved_at, saved_by)
       values ($1, $2, 'design.md', $3, $4, 'Bench')`,
      [`g${i}`, canvas, text(DOC, i), i],
    )
  }
  const ways = [{ way: 'Node', base: node.base, pids: [node.pid] }]
  if (values.bin) {
    rust = await startRust(values.bin, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: node.base, CANVAS_VERSIONS_FILE: versions },
    })
    ways.push({ way: 'Rust', base: `http://127.0.0.1:${rust.port}`, pids: [node.pid, rust.child.pid!] })
  }
  const routes = {
    'a version of 1 MB': `/api/frames/${frame}/versions/v0`,
    'the 50 versions of a frame': `/api/frames/${frame}/versions`,
    'the 50 versions of a 20 KB doc': `/api/canvases/${canvas}/guidelines/design.md/history`,
  }
  const table: Record<string, Record<string, number>> = {}
  for (const [name, url] of Object.entries(routes)) {
    const runs = new Map(ways.map(({ way }) => [way, [] as Record<string, number>[]]))
    const request = { method: 'GET' as const, path: url, headers: { cookie, 'accept-encoding': 'gzip' } }
    for (let round = 0; round <= ROUNDS; round++) {
      /* in turn, so a slower moment of the machine reaches both */
      for (const { way, base, pids } of ways) {
        const pool = createPool(base, CONCURRENCY)
        const cpu = () => Promise.all(pids.map(async (pid) => (await readUsage(pid)).cpuSeconds))
        const before = await cpu()
        const result = await runLoad(pool, CONCURRENCY, RUN_SECONDS, () => request, abort.signal)
        const after = await cpu()
        await pool.destroy()
        const served = result.latenciesMs.length
        if (result.errors || !served) throw new Error(`${name}, ${way}: ${result.errors} errors, ${served} answers`)
        if (!round) continue
        const [nodeCpu, rustCpu = 0] = after.map((total, i) => ((total - before[i]!) * 1000) / served)
        const sorted = result.latenciesMs.sort((a, b) => a - b)
        runs.get(way)!.push({
          'p50 ms': percentile(sorted, 50)!,
          'p99 ms': percentile(sorted, 99)!,
          'Node CPU ms': nodeCpu!,
          'Rust CPU ms': rustCpu,
          'KB/res': result.bytes / served / 1024,
        })
      }
    }
    for (const [way, all] of runs)
      table[`${name}, ${way}`] = Object.fromEntries(
        Object.keys(all[0]!).map((key) => [key, Number(median(all.map((run) => run[key]!))!.toFixed(2))]),
      )
  }
  console.log(`${CONCURRENCY} at once, median of ${ROUNDS} runs of ${RUN_SECONDS} s`)
  console.table(table)
} finally {
  rust?.child.kill()
  await db.end()
  await node.stop()
}
