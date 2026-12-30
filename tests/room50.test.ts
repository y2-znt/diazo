import { describe, expect, it } from 'vitest'
import {
  ROOM50,
  compareResults,
  markdownComparison,
  processStats,
  roomFrameHtml,
  summarize,
  type AgentRunSample,
  type ResourceSample,
  type Room50Result,
  type Stats,
} from '../benchmarks/lib/room50.ts'

const stat = (p50: number, p95: number, p99: number, max = p99): Stats => ({
  n: 100,
  p50,
  p95,
  p99,
  max,
  mean: (p50 + p95) / 2,
})

const agentRun = (ok: boolean): AgentRunSample => ({
  runId: 'room50-agent-run-1',
  frameId: 'frame-1',
  marker: 'room50-real-agent-1',
  releasedAtMs: 18000,
  appliedMs: ok ? 200 : null,
  lastClientMs: ok ? 250 : null,
  deliveredClients: ok ? 50 : 49,
  runState: ok ? 'needs_review' : 'failed',
  runError: ok ? null : 'run failed',
  ok,
  detail: ok ? null : 'state=failed',
})

const result = (
  mode: 'rust' | 'node',
  p95: number,
  broadcast95 = p95,
  overrides: Partial<Room50Result> = {},
): Room50Result => ({
  schema: 1,
  mode,
  base: `http://127.0.0.1:${mode === 'rust' ? 4530 : 4531}`,
  startedAt: '2026-12-30T18:00:00.000Z',
  durationSec: 90,
  warmupSec: 10,
  agent: 'substitute-outside-agent',
  build: { commit: 'b179264b', binary: 'target/release/diazo-server', binarySha256: 'a'.repeat(64) },
  dataset: {
    canvasId: 'c1',
    users: 50,
    pages: 4,
    frames: 500,
    htmlBytes: 20480,
    tokens: 40,
    guidelines: 4,
    comments: 20,
  },
  machine: {
    cpus: 12,
    totalMemBytes: 1,
    platform: 'test',
    loadBefore: [1, 1, 1],
    loadAfter: [1, 1, 1],
    loadDuringMax1: 1,
  },
  throughput: { durationSec: 90, httpEdits: 2700, editsPerSec: 30, presenceMessages: 20000, presencePerSec: 222 },
  http: {
    total: 2700,
    ok: 2700,
    errors: 0,
    timeouts: 0,
    byStatus: {},
    errorSamples: [],
    all: stat(3, p95, p95 + 5),
    byOp: { 'hot-patch': stat(2, p95, p95 + 2), 'agent-substitute': stat(2, p95, p95 + 2) },
  },
  broadcast: {
    total: 2500,
    missed: 0,
    missingDeliveries: 0,
    all: stat(1, broadcast95, broadcast95 + 1),
    endToEnd: stat(4, p95, p95 + 2),
    byType: { 'frame:updated': stat(1, broadcast95, broadcast95 + 1) },
  },
  presence: {
    sent: 20000,
    completed: 20000,
    missed: 0,
    missingDeliveries: 0,
    fanout: stat(1, broadcast95, broadcast95 + 1),
    byType: { cursor: stat(1, broadcast95, broadcast95 + 1) },
  },
  framesLoad: { total: 40, errors: 0, latency: stat(100, 200, 250) },
  join: {
    initial: { n: 50, errors: 0, latency: stat(300, 600, 700) },
    reconnect: { n: 75, errors: 0, latency: stat(300, 600, 700) },
  },
  reconnect: { waves: 2, closedClients: 75, closeCodes: { '1006': 75 } },
  db: { samples: 100, connectionsMax: 5, activeMax: 3, waitingLocksMax: 0 },
  ownerHealth:
    mode === 'rust'
      ? {
          samples: 100,
          bytesStart: 10 * 1024 * 1024,
          bytesPeak: 11 * 1024 * 1024,
          bytesEnd: 10 * 1024 * 1024,
          canvasesPeak: 1,
          loadsPeak: 1,
          evictions: 0,
          reloadsAfterDoubt: 0,
          uncertainPeak: 0,
          queueDepthPeak: 8,
          queueWaitMsPeak: 300,
          queueMaxDepth: 8,
          queueMaxWaitMs: 30000,
        }
      : null,
  resources: {
    node: { rssStartMb: 400, rssPeakMb: 500, rssEndMb: 450, cpuPctAvg: 10, cpuSecondsTotal: 9 },
    rust: mode === 'rust' ? { rssStartMb: 70, rssPeakMb: 90, rssEndMb: 80, cpuPctAvg: 30, cpuSecondsTotal: 27 } : null,
    generatorCpuPct: 25,
    samples: [],
  },
  finalState: {
    ok: true,
    apiMismatches: 0,
    dbMismatches: 0,
    clientMismatches: 0,
    clientsChecked: 50,
    framesChecked: 500,
    checks: 1000,
    samples: [],
  },
  errors: { unexpectedDisconnects: 0, wsErrors: 0, requestExceptions: 0, parseErrors: 0, notes: [] },
  ...overrides,
})

describe('room50 statistics', () => {
  it('builds deterministic heavy frames and keeps the marker', () => {
    const html = roomFrameHtml(7, 20 * 1024, '<!--marker-7-->')
    expect(Buffer.byteLength(html)).toBe(20 * 1024)
    expect(html).toContain('<!--marker-7-->')
    expect(html).toContain('data-room50="7"')
    expect(html).toBe(roomFrameHtml(7, 20 * 1024, '<!--marker-7-->'))
    expect(html).not.toBe(roomFrameHtml(8, 20 * 1024, '<!--marker-7-->'))
  })

  it('summarizes percentiles and ignores nothing finite', () => {
    const stats = summarize(Array.from({ length: 100 }, (_, i) => i + 1))
    expect(stats).toMatchObject({ n: 100, p50: 50, p95: 95, p99: 99, max: 100, mean: 50.5 })
    expect(summarize([])).toEqual({ n: 0, p50: null, p95: null, p99: null, max: null, mean: null })
  })

  it('derives RSS and CPU averages from resource samples', () => {
    const samples: ResourceSample[] = [
      { t: 0, nodeRssMb: 100, rustRssMb: 50 },
      { t: 1000, nodeRssMb: 120, nodeCpuPct: 20, rustRssMb: 70, rustCpuPct: 10 },
      { t: 2000, nodeRssMb: 110, nodeCpuPct: 40, rustRssMb: 60, rustCpuPct: 30 },
    ]
    expect(processStats(samples, 'node')).toMatchObject({
      rssStartMb: 100,
      rssPeakMb: 120,
      rssEndMb: 110,
      cpuPctAvg: 30,
    })
    expect(processStats(samples, 'rust')).toMatchObject({ rssStartMb: 50, rssPeakMb: 70, rssEndMb: 60, cpuPctAvg: 20 })
    expect(processStats([{ t: 0 }], 'node')).toBeNull()
  })
})

describe('room50 comparison', () => {
  it('passes when Rust stays within 5 ms and loses nothing', () => {
    const comparison = compareResults(
      [result('rust', 12, 6), result('rust', 13, 7)],
      [result('node', 10, 5), result('node', 11, 5)],
    )
    const edit = comparison.rows.find((row) => row.metric === 'HTTP edits, all — p95')!
    const broadcast = comparison.rows.find((row) => row.metric === 'Broadcast commit → last of 50 — p95')!
    expect(edit).toMatchObject({ rustMedian: 12.5, nodeMedian: 10.5, delta: 2, pass: true })
    expect(broadcast).toMatchObject({ rustMedian: 6.5, nodeMedian: 5, delta: 1.5, pass: true })
    expect(comparison.criteriaMet).toBe(true)
    const markdown = markdownComparison(comparison, [result('rust', 12), result('node', 10)])
    expect(markdown).toContain('50-person room measure')
    expect(markdown).toContain('Overall on these thresholds: **met**')
    expect(markdown).not.toContain('NaN')
  })

  it('fails on more than 5 ms, lost edits, missed broadcasts, 503s or errors', () => {
    const slow = compareResults([result('rust', 16)], [result('node', 10)])
    expect(slow.rows.find((row) => row.metric === 'HTTP edits, all — p95')!.pass).toBe(false)
    expect(slow.criteriaMet).toBe(false)
    expect(markdownComparison(slow)).toContain('≤ Node + 5 ms: FAILED')

    const bad = result('rust', 12, 6, {
      finalState: {
        ok: false,
        apiMismatches: 0,
        dbMismatches: 0,
        clientMismatches: 50,
        clientsChecked: 50,
        framesChecked: 500,
        checks: 1,
        samples: ['token stale'],
      },
      broadcast: { ...result('rust', 12).broadcast, missed: 2, missingDeliveries: 100 },
      http: { ...result('rust', 12).http, byStatus: { 503: 1 } },
    })
    const failed = compareResults([bad], [result('node', 10)])
    expect(failed.criteriaMet).toBe(false)
    expect(failed.checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([
      'Zero confirmed edit lost or differing (API, DB, 50 clients)',
      'Zero unexplained error',
      'Zero 503 outside a drain',
    ])
  })

  it('passes with real agent runs delivered to all 50 clients', () => {
    const rust = result('rust', 12, 12, { agent: 'real-agent', agentRuns: [agentRun(true), agentRun(true)] })
    const node = result('node', 10, 10, { agent: 'real-agent', agentRuns: [agentRun(true), agentRun(true)] })
    const comparison = compareResults([rust], [node])
    expect(comparison.criteriaMet).toBe(true)
    expect(comparison.checks.find((check) => check.name.startsWith('Real agent edits'))).toMatchObject({
      ok: true,
      detail: '4/4 runs ok, 2/2 passes with runs',
    })
    expect(comparison.rows.find((row) => row.metric === 'Agent edit released → DB commit — max')!.rustMedian).toBe(200)
    expect(
      comparison.rows.find((row) => row.metric === 'Agent edit released → last of 50 clients — max')!.nodeMedian,
    ).toBe(250)
    const markdown = markdownComparison(comparison, [rust, node])
    expect(markdown).toContain('4 real runner runs through DIA-60-9')
    expect(markdown).toContain('4 ok')
  })

  it('fails when a real agent run fails', () => {
    const rust = result('rust', 12, 12, { agent: 'real-agent', agentRuns: [agentRun(true), agentRun(false)] })
    const node = result('node', 10, 10, { agent: 'real-agent', agentRuns: [agentRun(true)] })
    const comparison = compareResults([rust], [node])
    expect(comparison.criteriaMet).toBe(false)
    expect(comparison.checks.find((check) => check.name.startsWith('Real agent edits'))).toMatchObject({
      ok: false,
      detail: '2/3 runs ok, 2/2 passes with runs',
    })
    expect(comparison.checks.filter((check) => !check.ok).map((check) => check.name)).toContain(
      'Real agent edits: every run finished and reached 50/50 clients',
    )
  })

  it('fails when one pass has no real agent runs and another has some', () => {
    const rust = result('rust', 12, 12, { agent: 'real-agent', agentRuns: [agentRun(true)] })
    const node = result('node', 10, 10)
    const comparison = compareResults([rust], [node])
    expect(comparison.criteriaMet).toBe(false)
    expect(comparison.checks.find((check) => check.name.startsWith('Real agent edits'))).toMatchObject({
      ok: false,
      detail: '1/1 runs ok, 1/2 passes with runs',
    })
    expect(markdownComparison(comparison, [rust, node])).toContain('1 real runner runs through DIA-60-9')
  })

  it('rejects an empty side and keeps missing metrics as n/a', () => {
    expect(() => compareResults([], [result('node', 10)])).toThrow()
    const nodeOnly = result('node', 10)
    const comparison = compareResults([result('rust', 12)], [nodeOnly])
    const canvasBytes = comparison.rows.find((row) => row.metric === 'Canvas bytes in owner memory, peak')!
    expect(canvasBytes.rustMedian).toBe(11)
    expect(comparison.rows.find((row) => row.metric === 'Rust RSS, peak')!.rustMedian).toBe(90)
    expect(comparison.rows.find((row) => row.metric === 'Combined Node + Rust RSS, peak')!.rustMedian).toBe(590)
    expect(ROOM50.thresholdMs).toBe(5)
    expect(ROOM50.users).toBe(50)
    expect(markdownComparison(comparison, [result('rust', 12), nodeOnly])).toContain('Build: commit b179264b')
  })

  it('refuses a comparison when a pass was not checked against PostgreSQL', () => {
    const unchecked = { ...result('rust', 12), db: null }
    expect(() => compareResults([unchecked], [result('node', 10)])).toThrow(
      'every pass needs --pg-url: PostgreSQL was not checked',
    )
    expect(() => compareResults([result('rust', 12)], [{ ...result('node', 10), db: null }])).toThrow(
      'every pass needs --pg-url: PostgreSQL was not checked',
    )
  })
})
