/*
 * Random check of the ordering model: fake database with columns, late and
 * refused writes, waitedFor failures, abandoned retries and split keys, fake
 * clock. No Postgres; the real journal is driven in-process.
 */
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import type { UnlandedWrite } from '../server/db/writeLog.ts'

type Row = { x: number; y: number }
type Db = Record<string, Row>
type Apply = (to: Db) => void
const rng = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296
}
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('DATABASE_URL', 'postgres://x')
  vi.resetModules()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})
type Mode = { slow: number; waited: boolean; jobs: boolean; replaySlow: boolean; retry?: boolean; split?: boolean }
async function run(seed: number, mode: Mode) {
  vi.resetModules()
  const log: typeof import('../server/db/writeLog.ts') = await import('../server/db/writeLog.ts')
  const r = rng(seed)
  const db: Db = {},
    mem: Db = {}
  let healthy = false
  let commits = 0
  let v = 0
  const trace: string[] = []
  const exec =
    (label: string, apply: Apply, first = { v: true }) =>
    async () => {
      const again = !first.v
      first.v = false
      const lat = !healthy && (mode.replaySlow || !again) && r() < mode.slow ? 11000 + r() * 6000 : r() * 40
      const fail = !healthy && r() < 0.35
      await new Promise((x) => setTimeout(x, lat))
      if (fail) {
        trace.push(`${label} refused`)
        throw new Error('blip')
      }
      apply(db)
      commits++
      trace.push(`${label} commit${again ? ' (replay)' : ''}`)
    }
  const jobs = ['a', 'b']
  if (mode.jobs) jobs.forEach((j) => log.follow(j))
  const landings: Promise<unknown>[] = []
  const asked: { apply: Apply; on: boolean }[] = []
  for (let i = 0; i < 14; i++) {
    const row = 'r' + Math.floor(r() * 2),
      k = r(),
      n = ++v
    const base = ['t', 'c', row]
    let apply: Apply, keys: string[]
    if (k < 0.35) {
      apply = (to) => {
        to[row] = { x: n, y: n }
      }
      keys = [log.writeSlot(...base)]
    } else if (k < 0.6) {
      apply = (to) => {
        if (to[row]) to[row] = { ...to[row], x: n }
      }
      keys = [log.writeSlot(...base, 'x')]
    } else if (k < 0.8) {
      apply = (to) => {
        if (to[row]) to[row] = { ...to[row], y: n }
      }
      keys = [log.writeSlot(...base, 'y')]
    } else if (k < 0.9) {
      apply = (to) => {
        delete to[row]
      }
      keys = [log.writeSlot(...base)]
    } else {
      apply = (to) => {
        for (const id of Object.keys(to)) delete to[id]
      }
      keys = [log.writeSlot('t', 'c')]
    }
    const label = `#${n} ${keys[0]}${k >= 0.8 ? ' delete' : ''}`
    const w = exec(label, apply)
    trace.push(`${label} asked`)
    if (mode.split && k < 0.35 && r() < 0.5) {
      keys = [log.writeSlot(...base, 'x'), log.writeSlot(...base, 'y'), log.writeSlot(...base, 'row')]
    }
    const entry = { apply, on: true }
    asked.push(entry)
    if (mode.waited && r() < 0.3) {
      trace.push(`#${n} is waited`)
      landings.push(
        log.waitedFor('c', w, w, keys).then(
          () => {},
          () => {
            entry.on = false
            trace.push(`#${n} told failed`)
          },
        ),
      )
    } else {
      const go = () => log.swallow(log.inOrder('c', w), w, keys, 'c')
      if (mode.jobs && r() < 0.5) log.asJob(jobs[Math.floor(r() * 2)]!, go)
      else go()
    }
    if (mode.retry && r() < 0.25) landings.push(log.retrySettledWrites().catch(() => {}))
    if (mode.jobs && r() < 0.25) landings.push(log.landed(jobs[Math.floor(r() * 2)]!).catch(() => {}))
    await vi.advanceTimersByTimeAsync(r() < 0.3 ? 12000 * r() : r() * 60)
  }
  healthy = true
  log.sealWrites()
  log.followAll()
  let result: UnlandedWrite[] = []
  const d = log.drainWrites().then((f) => (result = f))
  await vi.advanceTimersByTimeAsync(200000)
  await d
  const at = commits,
    atOk = JSON.stringify(db, Object.keys(db).sort().concat('x', 'y'))
  await vi.advanceTimersByTimeAsync(100000)
  await Promise.all(landings)
  for (const e of asked) if (e.on) e.apply(mem)
  const want = JSON.stringify(mem, Object.keys(mem).sort().concat('x', 'y')),
    got = JSON.stringify(db, Object.keys(db).sort().concat('x', 'y'))
  return {
    ok: result.length === 0,
    wrongAtOk: atOk !== want,
    wrong: got !== want,
    late: commits - at,
    trace,
    want,
    got,
  }
}
for (const [name, mode] of Object.entries({
  waited: { slow: 0, waited: true, jobs: false, replaySlow: false },
  'waited, all late': { slow: 0.15, waited: true, jobs: true, replaySlow: true },
  'retries abandoned, all late': { slow: 0.15, waited: false, jobs: true, replaySlow: true, retry: true },
  'split keys, all': { slow: 0.15, waited: true, jobs: true, replaySlow: true, retry: true, split: true },
} as Record<string, Mode>))
  it(`Y ${name}`, async () => {
    let bad = 0
    let late = 0
    let notOk = 0
    let first: string | undefined
    const N = 250
    for (let s = 1; s <= N; s++) {
      const o = await run(s, mode)
      if (!o.ok) notOk++
      if (o.ok && (o.wrong || o.wrongAtOk)) {
        bad++
        if (!first) {
          first = `seed ${s} want ${o.want} got ${o.got}\n${o.trace.join('\n')}`
        }
      }
      if (o.ok && o.late) late++
    }
    expect.soft({ bad, late, notOk, first }).toEqual({ bad: 0, late: 0, notOk: 0, first: undefined })
  }, 60000)
