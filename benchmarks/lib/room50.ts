/* Shared shapes and report math for the 50-person room measure (DIA-60-10).

   The load generator writes one JSON result per pass. This file turns those
   passes into the Markdown comparison and applies the thresholds agreed
   before the measure: no lost or differing edit, no unexplained error, and a
   p95 for edits and broadcasts at most 5 ms above the Node-only twin. */

import { median, percentile } from './report.ts'

export const ROOM50 = {
  users: 50,
  pages: 4,
  framesPerPage: 125,
  htmlBytes: 20 * 1024,
  tokens: 40,
  guidelines: 4,
  comments: 20,
  durationSec: 90,
  warmupSec: 10,
  thresholdMs: 5,
  password: 'room50-copy-only-password',
  canvasName: 'Room 50 load',
} as const

export type Room50Mode = 'rust' | 'node'

export interface Stats {
  n: number
  p50: number | null
  p95: number | null
  p99: number | null
  max: number | null
  mean: number | null
}

export interface ProcessStats {
  rssStartMb: number | null
  rssPeakMb: number | null
  rssEndMb: number | null
  cpuPctAvg: number | null
  cpuSecondsTotal: number | null
}

export interface ResourceSample {
  t: number
  nodeRssMb?: number
  nodeCpuPct?: number
  rustRssMb?: number
  rustCpuPct?: number
}

export interface Room50Result {
  schema: 1
  mode: Room50Mode
  base: string
  startedAt: string
  durationSec: number
  warmupSec: number
  agent: 'substitute-outside-agent' | 'real-agent'
  build: {
    commit: string | null
    binary: string | null
    binarySha256: string | null
  }
  dataset: {
    canvasId: string
    users: number
    pages: number
    frames: number
    htmlBytes: number
    tokens: number
    guidelines: number
    comments: number
  }
  machine: {
    cpus: number
    totalMemBytes: number
    platform: string
    loadBefore: [number, number, number]
    loadAfter: [number, number, number]
    loadDuringMax1: number
  }
  throughput: {
    durationSec: number
    httpEdits: number
    editsPerSec: number
    presenceMessages: number
    presencePerSec: number
  }
  http: {
    total: number
    ok: number
    errors: number
    timeouts: number
    byStatus: Record<string, number>
    errorSamples: string[]
    all: Stats
    byOp: Record<string, Stats>
  }
  broadcast: {
    total: number
    missed: number
    missingDeliveries: number
    all: Stats
    endToEnd: Stats
    byType: Record<string, Stats>
  }
  presence: {
    sent: number
    completed: number
    missed: number
    missingDeliveries: number
    fanout: Stats
    byType: Record<string, Stats>
  }
  framesLoad: { total: number; errors: number; latency: Stats }
  join: {
    initial: { n: number; errors: number; latency: Stats }
    reconnect: { n: number; errors: number; latency: Stats }
  }
  reconnect: { waves: number; closedClients: number; closeCodes: Record<string, number> }
  db: { samples: number; connectionsMax: number; activeMax: number; waitingLocksMax: number } | null
  ownerHealth: {
    samples: number
    bytesStart: number | null
    bytesPeak: number | null
    bytesEnd: number | null
    canvasesPeak: number | null
    loadsPeak: number | null
    evictions: number | null
    reloadsAfterDoubt: number | null
    uncertainPeak: number | null
    queueDepthPeak: number | null
    queueWaitMsPeak: number | null
    queueMaxDepth: number | null
    queueMaxWaitMs: number | null
  } | null
  agentRuns?: AgentRunSample[]
  resources: {
    node: ProcessStats | null
    rust: ProcessStats | null
    generatorCpuPct: number | null
    samples: ResourceSample[]
  }
  finalState: {
    ok: boolean
    apiMismatches: number
    dbMismatches: number
    clientMismatches: number
    clientsChecked: number
    framesChecked: number
    checks: number
    samples: string[]
  }
  errors: {
    unexpectedDisconnects: number
    wsErrors: number
    requestExceptions: number
    parseErrors: number
    notes: string[]
  }
}

/** One real agent run during a pass: released when the bench opens its gate. */
export interface AgentRunSample {
  runId: string
  frameId: string
  marker: string
  /** Milliseconds after the recording phase started; null if never released. */
  releasedAtMs: number | null
  /** Release to the frame's HTML carrying the marker in Postgres. */
  appliedMs: number | null
  /** Release to the last of the 50 clients receiving the frame:updated with the marker. */
  lastClientMs: number | null
  deliveredClients: number
  runState: string | null
  runError: string | null
  ok: boolean
  detail: string | null
}

export interface DatasetFrame {
  id: string
  pageId: string
  name: string
  index: number
}

export interface Dataset {
  schema: 1
  createdAt: string
  canvasId: string
  canvasName: string
  password: string
  users: { email: string; name: string }[]
  pages: { id: string; name: string }[]
  frames: DatasetFrame[]
  hotFrameIds: string[]
  coldFrameIds: string[]
  tokens: string[]
  guidelines: string[]
  comments: string[]
  htmlBytes: number
}

/** Deterministic, ASCII-only frame HTML of exactly `bytes` bytes. */
export function roomFrameHtml(seed: number, bytes: number = ROOM50.htmlBytes, marker = ''): string {
  const head = `<!doctype html><html><body><main data-room50="${seed}">`
  const tail = `${marker}<!-- room50 frame ${seed} --></main></body></html>`
  const room = Math.max(0, bytes - Buffer.byteLength(head) - Buffer.byteLength(tail))
  let body = ''
  for (let i = 0; body.length < room; i++) {
    body += `<section class="r${(seed * 31 + i) % 97}" style="padding:12px"><h2>Block ${i}</h2><p>Frame ${seed}, paragraph ${i}.</p></section>`
  }
  return head + body.slice(0, room) + tail
}

const finite = (values: readonly number[]): number[] => values.filter((value) => Number.isFinite(value))

export const round3 = (value: number): number => Math.round(value * 1000) / 1000

export function summarize(values: readonly number[]): Stats {
  const clean = finite(values)
  if (!clean.length) return { n: 0, p50: null, p95: null, p99: null, max: null, mean: null }
  const sorted = [...clean].sort((a, b) => a - b)
  return {
    n: sorted.length,
    p50: round3(percentile(sorted, 50)!),
    p95: round3(percentile(sorted, 95)!),
    p99: round3(percentile(sorted, 99)!),
    max: round3(sorted[sorted.length - 1]!),
    mean: round3(clean.reduce((total, value) => total + value, 0) / clean.length),
  }
}

export function processStats(samples: readonly ResourceSample[], key: 'node' | 'rust'): ProcessStats | null {
  const points = samples.filter((sample) => sample[`${key}RssMb`] !== undefined)
  if (!points.length) return null
  const rss = points.map((sample) => sample[`${key}RssMb`]!)
  const cpu = points
    .map((sample) => sample[`${key}CpuPct`])
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  const seconds = (points[points.length - 1]!.t - points[0]!.t) / 1000
  const average = cpu.length && seconds > 0 ? cpu.reduce((total, value) => total + value, 0) / cpu.length : null
  return {
    rssStartMb: round3(rss[0]!),
    rssPeakMb: round3(Math.max(...rss)),
    rssEndMb: round3(rss[rss.length - 1]!),
    cpuPctAvg: average === null ? null : round3(average),
    cpuSecondsTotal: average === null ? null : round3((average / 100) * seconds),
  }
}

type Pick = (result: Room50Result) => number | null | undefined

interface Row {
  metric: string
  unit: string
  pick: Pick
  threshold?: 'node+5ms'
}

const statsPick =
  (key: 'http' | 'broadcast' | 'broadcastEndToEnd' | 'presence' | 'framesLoad', stat: keyof Stats): Pick =>
  (result) => {
    const stats =
      key === 'http'
        ? result.http.all
        : key === 'broadcast'
          ? result.broadcast.all
          : key === 'broadcastEndToEnd'
            ? result.broadcast.endToEnd
            : key === 'presence'
              ? result.presence.fanout
              : result.framesLoad.latency
    const value = stats[stat]
    return typeof value === 'number' ? value : null
  }

const opPick =
  (op: string, stat: keyof Stats = 'p95'): Pick =>
  (result) => {
    const value = result.http.byOp[op]?.[stat]
    return typeof value === 'number' ? value : null
  }

const presencePick =
  (type: string, stat: keyof Stats = 'p95'): Pick =>
  (result) => {
    const value = result.presence.byType[type]?.[stat]
    return typeof value === 'number' ? value : null
  }

const joinPick =
  (phase: 'initial' | 'reconnect', stat: keyof Stats): Pick =>
  (result) => {
    const value = result.join[phase].latency[stat]
    return typeof value === 'number' ? value : null
  }

const direct =
  (pick: (result: Room50Result) => number | null | undefined): Pick =>
  (result) => {
    const value = pick(result)
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }

const ROWS: Row[] = [
  { metric: 'HTTP edits, all — p50', unit: 'ms', pick: statsPick('http', 'p50') },
  { metric: 'HTTP edits, all — p95', unit: 'ms', pick: statsPick('http', 'p95'), threshold: 'node+5ms' },
  { metric: 'HTTP edits, all — p99', unit: 'ms', pick: statsPick('http', 'p99') },
  { metric: 'HTTP edits, all — max', unit: 'ms', pick: statsPick('http', 'max') },
  { metric: 'HTTP hot frame PATCH — p95', unit: 'ms', pick: opPick('hot-patch') },
  { metric: 'HTTP cold frame PATCH — p95', unit: 'ms', pick: opPick('cold-patch') },
  { metric: 'HTTP frame HTML edit (agent substitute) — p95', unit: 'ms', pick: opPick('agent-substitute') },
  {
    metric: 'Agent edit released → DB commit — max',
    unit: 'ms',
    pick: direct((result) => {
      const values = (result.agentRuns ?? [])
        .map((run) => run.appliedMs)
        .filter((value): value is number => typeof value === 'number')
      return values.length ? Math.max(...values) : null
    }),
  },
  {
    metric: 'Agent edit released → last of 50 clients — max',
    unit: 'ms',
    pick: direct((result) => {
      const values = (result.agentRuns ?? [])
        .map((run) => run.lastClientMs)
        .filter((value): value is number => typeof value === 'number')
      return values.length ? Math.max(...values) : null
    }),
  },
  { metric: 'HTTP frame create — p95', unit: 'ms', pick: opPick('frame-create') },
  { metric: 'HTTP frame delete — p95', unit: 'ms', pick: opPick('frame-delete') },
  { metric: 'HTTP comment create — p95', unit: 'ms', pick: opPick('comment-create') },
  { metric: 'Broadcast commit → last of 50 — p50', unit: 'ms', pick: statsPick('broadcast', 'p50') },
  {
    metric: 'Broadcast commit → last of 50 — p95',
    unit: 'ms',
    pick: statsPick('broadcast', 'p95'),
    threshold: 'node+5ms',
  },
  { metric: 'Broadcast commit → last of 50 — p99', unit: 'ms', pick: statsPick('broadcast', 'p99') },
  { metric: 'Broadcast request start → last of 50 — p95', unit: 'ms', pick: statsPick('broadcastEndToEnd', 'p95') },
  { metric: 'Presence fan-out to last peer — p50', unit: 'ms', pick: statsPick('presence', 'p50') },
  { metric: 'Presence fan-out to last peer — p95', unit: 'ms', pick: statsPick('presence', 'p95') },
  { metric: 'Presence cursor fan-out — p95', unit: 'ms', pick: presencePick('cursor') },
  { metric: 'Presence viewport fan-out — p95', unit: 'ms', pick: presencePick('viewport') },
  { metric: 'Join/init, 50 at once — p50', unit: 'ms', pick: joinPick('initial', 'p50') },
  { metric: 'Join/init, 50 at once — p95', unit: 'ms', pick: joinPick('initial', 'p95') },
  { metric: 'Join/init, 50 at once — p99', unit: 'ms', pick: joinPick('initial', 'p99') },
  { metric: 'Join/init, reconnect wave — p95', unit: 'ms', pick: joinPick('reconnect', 'p95') },
  { metric: 'frames:load page burst — p50', unit: 'ms', pick: statsPick('framesLoad', 'p50') },
  { metric: 'frames:load page burst — p95', unit: 'ms', pick: statsPick('framesLoad', 'p95') },
  { metric: 'frames:load page burst — p99', unit: 'ms', pick: statsPick('framesLoad', 'p99') },
  { metric: 'frames:load page burst — max', unit: 'ms', pick: statsPick('framesLoad', 'max') },
  { metric: 'Sustained HTTP edits', unit: '/s', pick: direct((result) => result.throughput.editsPerSec) },
  {
    metric: 'Sustained presence messages sent',
    unit: '/s',
    pick: direct((result) => result.throughput.presencePerSec),
  },
  { metric: 'Postgres connections, max', unit: '', pick: direct((result) => result.db?.connectionsMax) },
  { metric: 'Postgres active queries, max', unit: '', pick: direct((result) => result.db?.activeMax) },
  {
    metric: 'Canvas bytes in owner memory, start',
    unit: 'MB',
    pick: direct((result) => mb(result.ownerHealth?.bytesStart)),
  },
  {
    metric: 'Canvas bytes in owner memory, peak',
    unit: 'MB',
    pick: direct((result) => mb(result.ownerHealth?.bytesPeak)),
  },
  { metric: 'Owner queue depth, peak', unit: '', pick: direct((result) => result.ownerHealth?.queueDepthPeak) },
  {
    metric: 'Owner queue wait, peak single operation',
    unit: 'ms',
    pick: direct((result) => result.ownerHealth?.queueWaitMsPeak),
  },
  { metric: 'Owner queue cumulative wait', unit: 'ms', pick: direct((result) => result.ownerHealth?.queueMaxWaitMs) },
  { metric: 'Owner worst queue depth', unit: '', pick: direct((result) => result.ownerHealth?.queueMaxDepth) },
  { metric: 'Owner evictions', unit: '', pick: direct((result) => result.ownerHealth?.evictions) },
  { metric: 'Owner reloads after doubt', unit: '', pick: direct((result) => result.ownerHealth?.reloadsAfterDoubt) },
  { metric: 'Node RSS, peak', unit: 'MB', pick: direct((result) => result.resources.node?.rssPeakMb) },
  { metric: 'Node RSS, end', unit: 'MB', pick: direct((result) => result.resources.node?.rssEndMb) },
  { metric: 'Node CPU, average', unit: '% of a core', pick: direct((result) => result.resources.node?.cpuPctAvg) },
  { metric: 'Rust RSS, peak', unit: 'MB', pick: direct((result) => result.resources.rust?.rssPeakMb) },
  {
    metric: 'Combined Node + Rust RSS, peak',
    unit: 'MB',
    pick: direct((result) => {
      if (!result.resources.node && !result.resources.rust) return null
      return (result.resources.node?.rssPeakMb ?? 0) + (result.resources.rust?.rssPeakMb ?? 0)
    }),
  },
  { metric: 'Rust RSS, end', unit: 'MB', pick: direct((result) => result.resources.rust?.rssEndMb) },
  { metric: 'Rust CPU, average', unit: '% of a core', pick: direct((result) => result.resources.rust?.cpuPctAvg) },
  {
    metric: 'Load generator CPU, average',
    unit: '% of a core',
    pick: direct((result) => result.resources.generatorCpuPct),
  },
  { metric: 'HTTP errors', unit: '', pick: direct((result) => result.http.errors) },
  { metric: 'HTTP timeouts / exceptions', unit: '', pick: direct((result) => result.http.timeouts) },
  { metric: 'Broadcast mutations with a missed client', unit: '', pick: direct((result) => result.broadcast.missed) },
  { metric: 'Presence messages missed', unit: '', pick: direct((result) => result.presence.missed) },
  {
    metric: 'Join/init errors',
    unit: '',
    pick: direct((result) => result.join.initial.errors + result.join.reconnect.errors),
  },
  { metric: 'frames:load errors', unit: '', pick: direct((result) => result.framesLoad.errors) },
  { metric: 'Unexpected WebSocket closes', unit: '', pick: direct((result) => result.errors.unexpectedDisconnects) },
  {
    metric: 'Lost/differing edits, API + DB + clients',
    unit: '',
    pick: direct(
      (result) => result.finalState.apiMismatches + result.finalState.dbMismatches + result.finalState.clientMismatches,
    ),
  },
]

const mb = (bytes: number | null | undefined) => (typeof bytes === 'number' ? round3(bytes / 1024 ** 2) : null)

export interface ComparisonRow {
  metric: string
  unit: string
  rustValues: number[]
  nodeValues: number[]
  rustMedian: number | null
  nodeMedian: number | null
  delta: number | null
  threshold: string
  pass: boolean | null
}

export interface ComparisonCheck {
  name: string
  ok: boolean
  detail: string
}

export interface Room50Comparison {
  rustPasses: number
  nodePasses: number
  rows: ComparisonRow[]
  checks: ComparisonCheck[]
  criteriaMet: boolean
}

const passValues = (results: Room50Result[], pick: Pick): number[] =>
  results
    .map((result) => pick(result))
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))

const cleanMedian = (values: number[]): number | null => {
  const value = median(values)
  return value === null ? null : round3(value)
}

export function compareResults(rust: Room50Result[], node: Room50Result[]): Room50Comparison {
  if (!rust.length || !node.length) throw new Error('both Rust and Node-only passes are required')
  if ([...rust, ...node].some((result) => !result.db))
    throw new Error('every pass needs --pg-url: PostgreSQL was not checked')
  const rows: ComparisonRow[] = ROWS.map((row) => {
    const rustValues = passValues(rust, row.pick)
    const nodeValues = passValues(node, row.pick)
    const rustMedian = cleanMedian(rustValues)
    const nodeMedian = cleanMedian(nodeValues)
    const delta = rustMedian !== null && nodeMedian !== null ? round3(rustMedian - nodeMedian) : null
    const pass =
      row.threshold === 'node+5ms' && rustMedian !== null && nodeMedian !== null
        ? rustMedian <= nodeMedian + ROOM50.thresholdMs
        : null
    return {
      metric: row.metric,
      unit: row.unit,
      rustValues,
      nodeValues,
      rustMedian,
      nodeMedian,
      delta,
      threshold: row.threshold ?? '',
      pass,
    }
  })
  const row = (metric: string) => rows.find((item) => item.metric === metric)
  const all = [...rust, ...node]
  const lost = all.reduce(
    (total, result) =>
      total + result.finalState.apiMismatches + result.finalState.dbMismatches + result.finalState.clientMismatches,
    0,
  )
  const errors = all.reduce(
    (total, result) =>
      total +
      result.http.errors +
      result.http.timeouts +
      result.framesLoad.errors +
      result.join.initial.errors +
      result.join.reconnect.errors +
      result.errors.unexpectedDisconnects +
      result.errors.wsErrors +
      result.errors.requestExceptions +
      result.errors.parseErrors,
    0,
  )
  const missed = all.reduce(
    (total, result) =>
      total + result.broadcast.missed + result.presence.missed + (result.ownerHealth?.uncertainPeak ?? 0),
    0,
  )
  const edit95 = row('HTTP edits, all — p95')
  const broadcast95 = row('Broadcast commit → last of 50 — p95')
  const pool = all.reduce((total, result) => total + (result.http.byStatus['503'] ?? 0), 0)
  const checks: ComparisonCheck[] = [
    {
      name: 'Zero confirmed edit lost or differing (API, DB, 50 clients)',
      ok: lost === 0 && all.every((result) => result.finalState.ok),
      detail: `mismatches ${lost}`,
    },
    {
      name: 'Zero unexplained error',
      ok: errors === 0 && missed === 0,
      detail: `errors ${errors}, missed deliveries ${missed}`,
    },
    {
      name: 'Zero 503 outside a drain',
      ok: pool === 0,
      detail: `HTTP 503: ${pool}`,
    },
    {
      name: 'p95 HTTP edit ≤ Node-only + 5 ms',
      ok: edit95?.pass === true,
      detail:
        edit95?.delta === null || edit95?.delta === undefined
          ? 'missing'
          : `Rust ${edit95.rustMedian} ms, Node ${edit95.nodeMedian} ms, delta ${edit95.delta.toFixed(3)} ms`,
    },
    {
      name: 'p95 broadcast ≤ Node-only + 5 ms',
      ok: broadcast95?.pass === true,
      detail:
        broadcast95?.delta === null || broadcast95?.delta === undefined
          ? 'missing'
          : `Rust ${broadcast95.rustMedian} ms, Node ${broadcast95.nodeMedian} ms, delta ${broadcast95.delta.toFixed(3)} ms`,
    },
  ]
  const agentRuns = all.flatMap((result) => result.agentRuns ?? [])
  const hasAgentRuns = all.some((result) => (result.agentRuns?.length ?? 0) > 0 || result.agent === 'real-agent')
  if (hasAgentRuns) {
    const okRuns = agentRuns.filter((run) => run.ok).length
    const passesWithRuns = all.filter((result) => (result.agentRuns?.length ?? 0) > 0).length
    checks.push({
      name: 'Real agent edits: every run finished and reached 50/50 clients',
      ok: passesWithRuns === all.length && okRuns === agentRuns.length,
      detail: `${okRuns}/${agentRuns.length} runs ok, ${passesWithRuns}/${all.length} passes with runs`,
    })
  }
  return {
    rustPasses: rust.length,
    nodePasses: node.length,
    rows,
    checks,
    criteriaMet: checks.every((check) => check.ok),
  }
}

const num = (value: number | null | undefined, digits = 3): string =>
  typeof value === 'number' ? value.toFixed(digits).replace(/\.?0+$/, '') : 'n/a'

const values = (list: number[]): string => (list.length ? list.map((value) => num(value, 2)).join(', ') : 'n/a')

export function markdownComparison(comparison: Room50Comparison, results: Room50Result[] = []): string {
  const lines: string[] = []
  lines.push('# 50-person room measure — Rust owner vs Node-only twin', '')
  lines.push(`- Passes: Rust ${comparison.rustPasses}, Node-only ${comparison.nodePasses}.`)
  if (results.length) {
    const commits = [...new Set(results.map((result) => result.build?.commit).filter((value) => value))]
    const binaries = [
      ...new Set(
        results
          .map((result) => (result.build?.binarySha256 ? `${result.build.binarySha256.slice(0, 12)}…` : ''))
          .filter((value) => value),
      ),
    ]
    lines.push(
      `- Build: commit ${commits.length ? commits.join(', ') : 'n/a'}, server binary sha256 ${binaries.length ? binaries.join(', ') : 'n/a'}.`,
    )
    lines.push(
      '- Broadcast commit → last is measured from the HTTP acknowledgement (sent after commit and enqueue); the request-start → last row includes edit latency.',
    )
    lines.push('- Machine load (1 min) before → after, peak during:')
    for (const result of results) {
      const m = result.machine
      lines.push(
        `  - ${result.mode} ${result.startedAt}: ${num(m.loadBefore[0], 2)} → ${num(m.loadAfter[0], 2)}, peak ${num(m.loadDuringMax1, 2)} on ${m.cpus} CPUs`,
      )
    }
    const runs = results.flatMap((result) => result.agentRuns ?? [])
    if (results.some((result) => result.agent === 'real-agent')) {
      lines.push(
        `- Agent edits: ${runs.length} real runner runs through DIA-60-9 on the local test model (no external call), ${runs.filter((run) => run.ok).length} ok.`,
      )
    } else {
      lines.push('- Agent edits: substitute HTTP write, outside the agent (DIA-60-9 not in this pass).')
    }
  }
  lines.push('', '## Metrics', '')
  lines.push('| Metric | Rust median | Rust passes | Node-only median | Node-only passes | Δ Rust − Node | Threshold |')
  lines.push('| --- | ---: | --- | ---: | --- | ---: | --- |')
  for (const row of comparison.rows) {
    lines.push(
      `| ${row.metric}${row.unit ? ` (${row.unit})` : ''} | ${num(row.rustMedian)} | ${values(row.rustValues)} | ${num(row.nodeMedian)} | ${values(row.nodeValues)} | ${row.delta === null ? 'n/a' : `${row.delta > 0 ? '+' : ''}${num(row.delta)}`} | ${row.pass === null ? row.threshold || '—' : row.pass ? '≤ Node + 5 ms: met' : '≤ Node + 5 ms: FAILED'} |`,
    )
  }
  lines.push('', '## Criteria', '')
  lines.push('| Criterion | Result | Detail |')
  lines.push('| --- | --- | --- |')
  for (const check of comparison.checks)
    lines.push(`| ${check.name} | ${check.ok ? 'met' : 'FAILED'} | ${check.detail} |`)
  lines.push('', `Overall on these thresholds: **${comparison.criteriaMet ? 'met' : 'not met'}**.`, '')
  return lines.join('\n')
}
