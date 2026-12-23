/*
 * One GET for a route that may move to Rust (ADR 0017): answered by Node, by
 * Rust, and by Rust through Node's relay. In turn, over the same files.
 */
import { cpSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { startRust } from '../tests/rustParityRig.ts'
import { createPool, runLoad } from './lib/load.ts'
import { median, percentile } from './lib/report.ts'
import { readUsage, startBenchServer } from './lib/server.ts'

const CONCURRENCY = 50
const WARMUP_SECONDS = 2
const RUN_SECONDS = 4
const ROUNDS = 5

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { bin: { type: 'string', default: 'target/release/diazo-server' }, files: { type: 'string' } },
})
const route = positionals[0]
if (!route || !/^\/[!-~]*$/.test(route))
  throw new Error('usage: rustRoute.ts /path [--files <folder>] [--bin <diazo-server>]')

const abort = new AbortController()
for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => abort.abort(new Error(`stopped by ${name}`)))

const node = await startBenchServer(abort.signal)
let rust: Awaited<ReturnType<typeof startRust>> | undefined
let relay: typeof node | undefined
try {
  if (values.files) cpSync(values.files, node.dir, { recursive: true })
  rust = await startRust(values.bin, { cwd: node.dir, env: { NODE_ENV: 'production' } })
  const rustBase = `http://127.0.0.1:${rust.port}`
  /* its own folder holds none of the files: an answer can only come from Rust */
  relay = await startBenchServer(abort.signal, { RUST_SERVER_URL: rustBase })
  const servers = [
    { name: 'Node', base: node.base, pids: [node.pid] },
    { name: 'Rust', base: rustBase, pids: [rust.child.pid!] },
    { name: 'Rust through Node', base: relay.base, pids: [relay.pid, rust.child.pid!] },
  ].map((server) => ({ ...server, pool: createPool(server.base, CONCURRENCY), runs: [] as Record<string, number>[] }))

  const usage = async (pids: number[]) => {
    const all = await Promise.all(pids.map(readUsage))
    return {
      cpuSeconds: all.reduce((sum, one) => sum + one.cpuSeconds, 0),
      rssBytes: all.reduce((sum, one) => sum + one.rssBytes, 0),
    }
  }
  const load = (pool: (typeof servers)[number]['pool'], seconds: number) =>
    runLoad(pool, CONCURRENCY, seconds, () => ({ method: 'GET', path: route }), abort.signal)

  for (const { pool } of servers) await load(pool, WARMUP_SECONDS)
  for (let round = 0; round < ROUNDS; round++) {
    for (const { name, pids, pool, runs } of servers) {
      const before = await usage(pids)
      const result = await load(pool, RUN_SECONDS)
      const after = await usage(pids)
      const served = result.latenciesMs.length
      if (result.errors || !served) throw new Error(`${name}: ${result.errors} errors, ${served} answers`)
      const sorted = result.latenciesMs.sort((a, b) => a - b)
      runs.push({
        'req/s': served / result.seconds,
        'p50 ms': percentile(sorted, 50)!,
        'p99 ms': percentile(sorted, 99)!,
        'server CPU µs/req': ((after.cpuSeconds - before.cpuSeconds) * 1e6) / served,
        'RSS MB': after.rssBytes / 1024 ** 2,
        'KB/res': result.bytes / served / 1024,
      })
    }
  }
  console.log(`GET ${route}, ${CONCURRENCY} at once, median of ${ROUNDS} runs of ${RUN_SECONDS} s`)
  console.table(
    Object.fromEntries(
      servers.map(({ name, runs }) => [
        name,
        Object.fromEntries(
          Object.keys(runs[0]!).map((key) => [key, Number(median(runs.map((run) => run[key]!))!.toFixed(1))]),
        ),
      ]),
    ),
  )
  await Promise.all(servers.map(({ pool }) => pool.destroy()))
} finally {
  rust?.child.kill()
  await relay?.stop()
  await node.stop()
}
