import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { cpus, platform, release, totalmem } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createFixtures, frameHtml, type Fixtures } from './lib/fixtures.ts'
import { createPool, runLoad, type LoadRequest } from './lib/load.ts'
import { markdownTable, percentile, summarize, type RunMetrics, type ScenarioReport } from './lib/report.ts'
import { readUsage, rustPid, startBenchServer } from './lib/server.ts'

interface Scenario {
  name: string
  concurrency: number[]
  request: (worker: number) => LoadRequest
}

const HEALTH: Scenario = {
  name: 'GET /healthz',
  concurrency: [10, 50, 100],
  request: () => ({ method: 'GET', path: '/healthz' }),
}

function apiScenarios({ cookie, canvases, frameIds }: Fixtures, origin: string): Scenario[] {
  const reads = (['small', 'large'] as const).flatMap((size) =>
    (['gzip', 'identity'] as const).map((encoding): Scenario => ({
      name: `GET canvas, ${size === 'small' ? 10 : 50} frames, ${encoding}`,
      concurrency: [10, 50],
      request: () => ({
        method: 'GET',
        path: `/api/canvases/${canvases[size]}`,
        headers: { cookie, 'accept-encoding': encoding },
      }),
    })),
  )
  /* two bodies per frame, neither the initial HTML, alternated across warmup
     and runs so every write really changes the frame */
  const bodies = frameIds.map((_, i) => [1, 2].map((v) => JSON.stringify({ html: frameHtml(i + v * 1000) })))
  const sent = frameIds.map(() => 0)
  const write: Scenario = {
    name: 'PATCH frame HTML, 20 KB',
    concurrency: [10],
    request: (worker) => {
      const frame = worker % frameIds.length
      return {
        method: 'PATCH',
        path: `/api/frames/${frameIds[frame]}`,
        headers: { cookie, origin, 'content-type': 'application/json' },
        body: bodies[frame]![sent[frame]!++ % 2]!,
      }
    },
  }
  return [...reads, write]
}

function localTarget(value: string): string {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('--target requires HTTP or HTTPS')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw new Error(`--target must be a local server, got ${url.hostname}`)
  return url.origin
}

async function measure(
  pool: ReturnType<typeof createPool>,
  pids: number[],
  scenario: Scenario,
  concurrency: number,
  seconds: number,
  signal: AbortSignal,
): Promise<RunMetrics> {
  const usage = async () => {
    const all = await Promise.all(pids.map(readUsage))
    return {
      rssBytes: all.reduce((total, { rssBytes }) => total + rssBytes, 0),
      cpuSeconds: all.reduce((total, { cpuSeconds }) => total + cpuSeconds, 0),
    }
  }
  const before = pids.length ? await usage() : null
  let maxRss = before?.rssBytes ?? 0
  let samplingError: unknown
  let sampling: Promise<void> = Promise.resolve()
  const sampler =
    before &&
    setInterval(() => {
      sampling = sampling.then(usage).then(
        ({ rssBytes }) => void (maxRss = Math.max(maxRss, rssBytes)),
        (error: unknown) => {
          samplingError = error
        },
      )
    }, 1000)
  const cpuBefore = process.cpuUsage()
  const result = await runLoad(pool, concurrency, seconds, scenario.request, signal).finally(() =>
    clearInterval(sampler ?? undefined),
  )
  const cpu = process.cpuUsage(cpuBefore)
  const after = before && (await usage())
  await sampling
  if (samplingError) throw samplingError

  const sorted = result.latenciesMs.sort((a, b) => a - b)
  const total = sorted.length + result.errors
  return {
    requestsPerSecond: sorted.length / result.seconds,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    errorRate: total ? result.errors / total : 1,
    bytesPerResponse: sorted.length ? result.bytes / sorted.length : 0,
    serverCpuPercent: before && after ? ((after.cpuSeconds - before.cpuSeconds) / result.seconds) * 100 : null,
    serverMaxSampledRssBytes: after ? Math.max(maxRss, after.rssBytes) : null,
    generatorCpuPercent: ((cpu.user + cpu.system) / 1e6 / result.seconds) * 100,
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      quick: { type: 'boolean', default: false },
      target: { type: 'string' },
      database: { type: 'string' },
      bin: { type: 'string' },
      warmup: { type: 'string' },
      duration: { type: 'string' },
      runs: { type: 'string' },
    },
  })
  const positive = (raw: string | undefined, fallback: number) => {
    const value = raw === undefined ? fallback : Number(raw)
    if (!(Number.isFinite(value) && value > 0)) throw new Error(`expected a positive number, got ${raw}`)
    return value
  }
  const warmup = positive(values.warmup, values.quick ? 1 : 10)
  const duration = positive(values.duration, values.quick ? 2 : 30)
  const runs = Math.ceil(positive(values.runs, values.quick ? 1 : 5))
  const target = values.target === undefined ? null : localTarget(values.target)

  /* read before the run: the checkout may change during it */
  const root = path.dirname(fileURLToPath(import.meta.url))
  const commit =
    process.env.DOOP_BUILD_SHA ||
    execFileSync('git', ['describe', '--always', '--dirty', '--abbrev=40', '--exclude=*'], { cwd: root })
      .toString()
      .trim()

  const abort = new AbortController()
  const { signal } = abort
  for (const name of ['SIGINT', 'SIGTERM'] as const)
    process.on(name, () => abort.abort(new Error(`stopped by ${name}`)))

  const server = target
    ? null
    : await startBenchServer(signal, () => ({
        ...(values.database ? { DATABASE_URL: values.database } : {}),
        ...(values.bin ? { RUST_SERVER_BIN: path.resolve(values.bin) } : {}),
      }))
  void server?.exited.then(() => abort.abort(new Error('the server under test exited')))
  const base = target ?? server!.base

  const reports: ScenarioReport[] = []
  try {
    const rust = values.bin && server ? await rustPid(server.pid) : undefined
    if (values.bin && !rust) throw new Error('the Rust server is not there')
    const pids = [server?.pid, rust].filter((pid) => pid !== undefined)
    /* against a server we did not start, create no account and write nothing */
    const scenarios = target ? [HEALTH] : [HEALTH, ...apiScenarios(await createFixtures(base, signal), base)]
    for (const scenario of scenarios) {
      for (const concurrency of scenario.concurrency) {
        console.log(`> ${scenario.name} (concurrency ${concurrency})`)
        const pool = createPool(base, concurrency)
        try {
          const { errors } = await runLoad(pool, concurrency, warmup, scenario.request, signal)
          if (errors) console.error(`  ${errors} requests failed during warmup`)
          const samples: RunMetrics[] = []
          for (let i = 0; i < runs; i++)
            samples.push(await measure(pool, pids, scenario, concurrency, duration, signal))
          reports.push(summarize(scenario.name, concurrency, samples, errors))
        } finally {
          await pool.destroy()
        }
      }
    }
  } finally {
    await server?.stop()
  }

  const meta = {
    date: new Date().toISOString(),
    commit,
    node: process.version,
    machine: `${cpus()[0]?.model}, ${cpus().length} cores, ${Math.round(totalmem() / 1024 ** 3)} GB`,
    os: `${platform()} ${release()}`,
    target:
      target ??
      `isolated server (NODE_ENV=production, ${values.database ? 'Postgres' : 'PGlite'}${values.bin ? ', behind Rust' : ''})`,
    warmupSeconds: warmup,
    durationSeconds: duration,
    runs,
  }
  const outDir = path.join(root, 'results')
  mkdirSync(outDir, { recursive: true })
  const file = path.join(outDir, `http-${meta.date.replace(/[:.]/g, '-')}.json`)
  writeFileSync(file, JSON.stringify({ meta, scenarios: reports }, null, 2))
  console.log(`\n${markdownTable(reports)}\n\n${JSON.stringify(meta, null, 2)}\n\nWritten to ${file}`)

  if (reports.some((report) => report.worstErrorRate > 0 || report.warmupErrors > 0)) {
    console.error('Some requests failed: these numbers are not a valid baseline.')
    process.exitCode = 1
  }
}

await main()
