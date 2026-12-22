export interface RunMetrics {
  requestsPerSecond: number
  /** null when no request succeeded */
  p50Ms: number | null
  p95Ms: number | null
  p99Ms: number | null
  errorRate: number
  bytesPerResponse: number
  serverCpuPercent: number | null
  serverMaxSampledRssBytes: number | null
  generatorCpuPercent: number
}

export interface ScenarioReport {
  name: string
  concurrency: number
  median: Omit<RunMetrics, 'errorRate'>
  /** one failing run must not hide behind a median */
  worstErrorRate: number
  warmupErrors: number
  /** (max - min) / median of requests per second across runs */
  spread: number
  runs: RunMetrics[]
}

/** Nearest-rank percentile; null when there is no sample. */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!
}

export function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

export function summarize(name: string, concurrency: number, runs: RunMetrics[], warmupErrors = 0): ScenarioReport {
  const keys = (Object.keys(runs[0]!) as (keyof RunMetrics)[]).filter((key) => key !== 'errorRate')
  const middle = Object.fromEntries(
    keys.map((key) => [key, median(runs.map((run) => run[key]).filter((v): v is number => v !== null))]),
  ) as unknown as ScenarioReport['median']
  const worstErrorRate = Math.max(...runs.map((run) => run.errorRate))
  const rates = runs.map((run) => run.requestsPerSecond)
  const spread = middle.requestsPerSecond ? (Math.max(...rates) - Math.min(...rates)) / middle.requestsPerSecond : 0
  return { name, concurrency, median: middle, worstErrorRate, warmupErrors, spread, runs }
}

export function markdownTable(reports: ScenarioReport[]): string {
  const head = [
    'Scenario',
    'Conc.',
    'req/s',
    'p50 ms',
    'p95 ms',
    'p99 ms',
    'KB/res',
    'Errors',
    'CPU %',
    'Max RSS MB',
    'Load CPU %',
    'Spread',
  ]
  const fixed = (value: number | null, digits: number) => value?.toFixed(digits) ?? 'n/a'
  const rows = reports.map(({ name, concurrency, median: m, worstErrorRate, spread }) => [
    name,
    concurrency,
    m.requestsPerSecond.toFixed(0),
    fixed(m.p50Ms, 1),
    fixed(m.p95Ms, 1),
    fixed(m.p99Ms, 1),
    (m.bytesPerResponse / 1024).toFixed(1),
    `${(worstErrorRate * 100).toFixed(2)}%`,
    fixed(m.serverCpuPercent, 0),
    fixed(m.serverMaxSampledRssBytes === null ? null : m.serverMaxSampledRssBytes / 1024 ** 2, 0),
    m.generatorCpuPercent.toFixed(0),
    `${(spread * 100).toFixed(1)}%`,
  ])
  return [head, head.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n')
}
