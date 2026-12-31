import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FRAME_HTML_BYTES, frameHtml } from '../benchmarks/lib/fixtures.ts'
import { median, percentile, summarize, type RunMetrics } from '../benchmarks/lib/report.ts'
import { parseCpuTime, startBenchServer } from '../benchmarks/lib/server.ts'

const run = (requestsPerSecond: number, errorRate = 0): RunMetrics => ({
  requestsPerSecond,
  p50Ms: 1,
  p95Ms: 2,
  p99Ms: 3,
  errorRate,
  bytesPerResponse: 100,
  serverCpuPercent: null,
  serverMaxSampledRssBytes: null,
  generatorCpuPercent: 10,
})

describe('benchmark statistics', () => {
  it('takes nearest-rank percentiles', () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1)
    expect([percentile(samples, 50), percentile(samples, 95), percentile(samples, 99)]).toEqual([50, 95, 99])
    expect(percentile([], 95)).toBeNull()
  })

  it('takes the median of odd and even sets', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 3, 2])).toBe(2.5)
  })

  it('reports the worst error rate and the spread, not only medians', () => {
    const report = summarize('s', 1, [run(90), run(100), run(110, 0.5)])
    expect(report.median.requestsPerSecond).toBe(100)
    expect(report.worstErrorRate).toBe(0.5)
    expect(report.median.serverCpuPercent).toBeNull()
    expect(report.spread).toBeCloseTo(0.2)
  })

  it('reads the CPU time formats of ps', () => {
    expect(parseCpuTime('1:02.50')).toBe(62.5)
    expect(parseCpuTime('01:02:03')).toBe(3723)
    expect(parseCpuTime('1-00:00:01')).toBe(86_401)
  })

  it('builds frames of a fixed size and content', () => {
    expect(Buffer.byteLength(frameHtml(7))).toBe(FRAME_HTML_BYTES)
    expect(frameHtml(7)).toBe(frameHtml(7))
    expect(frameHtml(7)).not.toBe(frameHtml(8))
  })
})

describe('benchmark server', () => {
  it('serves, then leaves no process or directory behind', async () => {
    const server = await startBenchServer(new AbortController().signal)
    try {
      expect((await fetch(`${server.base}/healthz`)).ok).toBe(true)
    } finally {
      await Promise.all([server.stop(), server.stop()])
    }
    expect(existsSync(server.dir)).toBe(false)
    expect(() => process.kill(server.pid, 0)).toThrow()
  }, 70_000)

  it('cleans up when stopped during boot', async () => {
    const abort = new AbortController()
    const starting = startBenchServer(abort.signal)
    setTimeout(() => abort.abort(new Error('stop')), 200)
    await expect(starting).rejects.toThrow('stop')
  }, 70_000)
})
