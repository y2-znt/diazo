/*
 * What it costs to stand in front of Node (ADR 0017): the same requests to the
 * Node server directly, then through the Rust one. In turn, never together.
 */
import { parseArgs } from 'node:util'
import { startRust } from '../tests/rustParityRig.ts'
import { createFixtures } from './lib/fixtures.ts'
import { createPool, runLoad } from './lib/load.ts'
import { median, percentile } from './lib/report.ts'
import { readUsage, startBenchServer } from './lib/server.ts'

const RUN_SECONDS = 3
const ROUNDS = 3

const { values } = parseArgs({ options: { bin: { type: 'string', default: 'target/release/diazo-server' } } })
const abort = new AbortController()
for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => abort.abort(new Error(`stopped by ${name}`)))

const node = await startBenchServer(abort.signal)
let rust: Awaited<ReturnType<typeof startRust>> | undefined
try {
  const { cookie, canvases } = await createFixtures(node.base, abort.signal)
  rust = await startRust(values.bin, { env: { NODE_SERVER_URL: node.base } })
  const front = rust.child.pid!
  const cases = [
    { name: 'healthz', path: '/healthz', concurrency: 1 },
    { name: 'healthz', path: '/healthz', concurrency: 50 },
    { name: 'large canvas, gzip', path: `/api/canvases/${canvases.large}`, concurrency: 4 },
    { name: 'large canvas, plain', path: `/api/canvases/${canvases.large}`, concurrency: 4, plain: true },
  ]
  const table: Record<string, Record<string, number>> = {}
  for (const { name, path, concurrency, plain } of cases) {
    const headers = { cookie, 'accept-encoding': plain ? 'identity' : 'gzip' }
    const ways = [
      { way: 'direct', base: node.base },
      { way: 'through Rust', base: `http://127.0.0.1:${rust.port}` },
    ].map((way) => ({ ...way, pool: createPool(way.base, concurrency), runs: [] as Record<string, number>[] }))
    const load = (pool: (typeof ways)[number]['pool'], seconds: number) =>
      runLoad(pool, concurrency, seconds, () => ({ method: 'GET', path, headers }), abort.signal)
    for (const { pool } of ways) await load(pool, 1)
    for (let round = 0; round < ROUNDS; round++) {
      for (const { way, pool, runs } of ways) {
        const before = await Promise.all([readUsage(node.pid), readUsage(front)])
        const result = await load(pool, RUN_SECONDS)
        const after = await Promise.all([readUsage(node.pid), readUsage(front)])
        const served = result.latenciesMs.length
        if (result.errors || !served) throw new Error(`${name}, ${way}: ${result.errors} errors, ${served} answers`)
        const sorted = result.latenciesMs.sort((a, b) => a - b)
        const cpu = after.map((usage, i) => ((usage.cpuSeconds - before[i]!.cpuSeconds) * 1e6) / served)
        runs.push({
          'req/s': served / result.seconds,
          'p50 ms': percentile(sorted, 50)!,
          'p99 ms': percentile(sorted, 99)!,
          'Node CPU µs/req': cpu[0]!,
          'Rust CPU µs/req': cpu[1]!,
          'Rust RSS MB': after[1]!.rssBytes / 1024 ** 2,
        })
      }
    }
    for (const { way, pool, runs } of ways) {
      table[`${name}, ${concurrency} at once, ${way}`] = Object.fromEntries(
        Object.keys(runs[0]!).map((key) => [key, Number(median(runs.map((run) => run[key]!))!.toFixed(2))]),
      )
      await pool.destroy()
    }
  }
  console.log(`median of ${ROUNDS} runs of ${RUN_SECONDS} s`)
  console.table(table)
} finally {
  rust?.child.kill()
  await node.stop()
}
