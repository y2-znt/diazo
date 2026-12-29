/*
 * Post-commit faults in the write log (server/db/writeLog.ts): a write that
 * reached Postgres but answered with an error, or answered more than
 * WRITE_TURN_MS late, must leave the confirmed last write in the database and
 * never let the verified drain answer ok with a stale row. Deterministic
 * seeds, fake database and fake clock; no Postgres.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

interface Mode {
  /** queries that commit or answer beyond WRITE_TURN_MS */
  late: boolean
  /** errors thrown after the database took the write */
  afterCommit: boolean
  /** drain cycles with writes attempted while sealed */
  blocked: boolean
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

describe('post-commit faults', () => {
  it('N28 abandons an old refusal before replay when a newer success covers it', async () => {
    const log: typeof import('../server/db/writeLog.ts') = await import('../server/db/writeLog.ts')
    const db: Db = { r: { x: 0, y: 0 } }
    const keys = log.writeSlot('t', 'c', 'r')
    let oldCalls = 0
    const oldWrite = async () => {
      oldCalls++
      if (oldCalls === 1) throw new Error('connection lost')
      db.r = { x: 1, y: 1 }
      throw new Error('lost after commit')
    }
    log.swallow(log.inOrder('c', oldWrite), oldWrite, keys, 'c')
    await vi.advanceTimersByTimeAsync(1)

    let release = () => {}
    const blocker = log.inOrder('c', () => new Promise<void>((resolve) => (release = resolve)))
    const replaying = log.retrySettledWrites()
    await vi.advanceTimersByTimeAsync(1)

    const newer = async () => {
      delete db.r
    }
    log.swallow(log.inOrder('d', newer), newer, keys, 'd')
    await vi.advanceTimersByTimeAsync(1)
    expect(db.r).toBeUndefined()

    release()
    await Promise.all([blocker, replaying])
    await vi.advanceTimersByTimeAsync(1)

    expect(oldCalls).toBe(1)
    expect(await log.drainWrites()).toEqual([])
    expect(db.r).toBeUndefined()
  })

  it('N29 replays a newer write still in flight when an older write lands first', async () => {
    const log: typeof import('../server/db/writeLog.ts') = await import('../server/db/writeLog.ts')
    const db: Db = {}
    const keys = log.writeSlot('t', 'c', 'r')
    let commitOld = () => {}
    let answerNew = () => {}
    let newCalls = 0
    const oldWrite = async () => {
      await new Promise<void>((resolve) => (commitOld = resolve))
      db.r = { x: 1, y: 1 }
    }
    const newWrite = async () => {
      newCalls++
      db.r = { x: 2, y: 2 }
      if (newCalls === 1) await new Promise<void>((resolve) => (answerNew = resolve))
    }
    log.swallow(log.inOrder('c', oldWrite), oldWrite, keys, 'c')
    log.swallow(log.inOrder('c', newWrite), newWrite, keys, 'c')
    await vi.advanceTimersByTimeAsync(10_000)
    commitOld()
    await vi.advanceTimersByTimeAsync(20)
    expect(db.r).toEqual({ x: 1, y: 1 })

    answerNew()
    await vi.advanceTimersByTimeAsync(20)
    expect(db.r).toEqual({ x: 2, y: 2 })

    expect(await log.drainWrites()).toEqual([])
    expect(db.r).toEqual({ x: 2, y: 2 })
  })
})

async function simulate(seed: number, mode: Mode) {
  vi.resetModules()
  const log: typeof import('../server/db/writeLog.ts') = await import('../server/db/writeLog.ts')
  const r = rng(seed)
  const db: Db = {}
  const mem: Db = {}
  const trace: string[] = []
  const faults = { lateAnswers: 0, errorsAfterCommit: 0, blocked: 0 }
  let healthy = false
  let commits = 0
  let askedCount = 0
  const exec =
    (label: string, apply: Apply, ghostFirst = true, first = { v: true }) =>
    async () => {
      const replay = !first.v
      first.v = false
      const slow = !healthy && mode.late && r() < 0.3
      const latency = slow ? 11_000 + r() * 6_000 : r() * 40
      const fail = !healthy && r() < 0.3
      await new Promise((done) => setTimeout(done, latency))
      if (fail) {
        trace.push(`${label} refused`)
        throw new Error('blip')
      }
      apply(db)
      commits++
      trace.push(`${label} commit${replay ? ' (replay)' : ''}`)
      if (!healthy && mode.late && r() < 0.3) {
        const delay = r() < 0.5 ? 11_000 + r() * 5_000 : r() * 60
        if (delay > log.WRITE_TURN_MS) faults.lateAnswers++
        await new Promise((done) => setTimeout(done, delay))
        trace.push(`${label} answered`)
      }
      if (!healthy && mode.afterCommit && (replay || ghostFirst) && r() < 0.25) {
        faults.errorsAfterCommit++
        trace.push(`${label} error after commit`)
        throw new Error('lost')
      }
    }
  const jobs = ['a', 'b']
  jobs.forEach((job) => log.follow(job))
  const landings: Promise<unknown>[] = []
  const asked: { apply: Apply; on: boolean }[] = []

  const drainCycle = async () => {
    trace.push('-- drain cycle')
    log.sealWrites()
    log.followAll()
    landings.push(
      log.drainWrites().then(
        () => {},
        () => {},
      ),
    )
    await vi.advanceTimersByTimeAsync(r() * 3000)
    for (let q = 0; q < 2; q++) {
      const n = ++askedCount
      const row = `r${Math.floor(r() * 2)}`
      const apply: Apply = (to) => {
        to[row] = { x: n, y: n }
      }
      const redo = exec(`#${n} blocked ${row}`, apply)
      trace.push(`#${n} blocked ${row}`)
      asked.push({ apply, on: true })
      faults.blocked++
      log.blockWrite('t', redo, log.writeSlot('t', 'c', row), 'c')
    }
    let blockedReplayed = false
    const replayBlocked = log
      .replayBlockedWritesUnsealed()
      .catch(() => {})
      .then(() => {
        blockedReplayed = true
      })
    landings.push(replayBlocked)
    for (let wait = 0; wait < 40 && !blockedReplayed; wait++) await vi.advanceTimersByTimeAsync(5000)
    expect(blockedReplayed).toBe(true)
    landings.push(log.retrySettledWrites().catch(() => {}))
    await vi.advanceTimersByTimeAsync(1000)
    log.unsealWrites()
    trace.push('-- resumed')
  }

  for (let i = 0; i < 14; i++) {
    const row = `r${Math.floor(r() * 2)}`
    const kind = r()
    const n = ++askedCount
    const base = ['t', 'c', row]
    let apply: Apply
    let keys: string[]
    if (kind < 0.35) {
      apply = (to) => {
        to[row] = { x: n, y: n }
      }
      keys = [log.writeSlot(...base)]
    } else if (kind < 0.6) {
      apply = (to) => {
        if (to[row]) to[row] = { ...to[row], x: n }
      }
      keys = [log.writeSlot(...base, 'x')]
    } else if (kind < 0.8) {
      apply = (to) => {
        if (to[row]) to[row] = { ...to[row], y: n }
      }
      keys = [log.writeSlot(...base, 'y')]
    } else if (kind < 0.9) {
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
    const label = `#${n} ${keys[0]}${kind >= 0.8 ? ' delete' : ''}`
    const waited = r() < 0.3
    const work = exec(label, apply, !waited)
    trace.push(`${label} asked`)
    if (kind < 0.35 && r() < 0.5) {
      keys = [log.writeSlot(...base, 'x'), log.writeSlot(...base, 'y'), log.writeSlot(...base, 'row')]
    }
    const entry = { apply, on: true }
    asked.push(entry)
    const queue = r() < 0.25 ? 'd' : 'c'
    if (waited) {
      trace.push(`#${n} is waited`)
      landings.push(
        log.waitedFor(queue, work, work, keys).then(
          () => {},
          () => {
            entry.on = false
            trace.push(`#${n} told failed`)
          },
        ),
      )
    } else {
      const go = () => log.swallow(log.inOrder(queue, work), work, keys, queue)
      if (r() < 0.5) log.asJob(jobs[Math.floor(r() * 2)]!, go)
      else go()
    }
    if (r() < 0.25) landings.push(log.retrySettledWrites().catch(() => {}))
    if (r() < 0.25) landings.push(log.landed(jobs[Math.floor(r() * 2)]!).catch(() => {}))
    if (mode.blocked && r() < 0.15) await drainCycle()
    await vi.advanceTimersByTimeAsync(r() < 0.3 ? 12_000 * r() : r() * 60)
  }

  healthy = true
  log.sealWrites()
  log.followAll()
  let result: UnlandedWrite[] = []
  const draining = log.drainWrites().then((failures) => {
    result = failures
  })
  await vi.advanceTimersByTimeAsync(200_000)
  await draining
  const atOk = JSON.stringify(db, Object.keys(db).sort().concat('x', 'y'))
  const commitsAtOk = commits
  await vi.advanceTimersByTimeAsync(100_000)
  await Promise.all(landings)
  for (const entry of asked) if (entry.on) entry.apply(mem)
  const want = JSON.stringify(mem, Object.keys(mem).sort().concat('x', 'y'))
  const got = JSON.stringify(db, Object.keys(db).sort().concat('x', 'y'))
  return {
    ok: result.length === 0,
    staleAtOk: atOk !== want,
    wrong: got !== want,
    late: commits - commitsAtOk,
    faults,
    trace,
    want,
    got,
  }
}

const SEEDS = 300

for (const [name, mode] of Object.entries({
  'sans écriture bloquée': { late: true, afterCommit: true, blocked: false },
  'avec écriture bloquée': { late: true, afterCommit: true, blocked: true },
} as Record<string, Mode>))
  it(`keeps order and a clean drain with late answers and errors after commit, ${name}`, async () => {
    let bad = 0
    let staleAtOk = 0
    let late = 0
    let notOk = 0
    const faults = { lateAnswers: 0, errorsAfterCommit: 0, blocked: 0 }
    let first: { seed: number; want: string; got: string; trace: string[] } | undefined
    for (let seed = 1; seed <= SEEDS; seed++) {
      const outcome = await simulate(seed, mode)
      faults.lateAnswers += outcome.faults.lateAnswers
      faults.errorsAfterCommit += outcome.faults.errorsAfterCommit
      faults.blocked += outcome.faults.blocked
      if (!outcome.ok) notOk++
      if (outcome.ok && outcome.staleAtOk) staleAtOk++
      if (outcome.ok && (outcome.wrong || outcome.staleAtOk)) {
        bad++
        if (!first || outcome.trace.length < first.trace.length) first = { seed, ...outcome }
      }
      if (outcome.ok && outcome.late) late++
    }
    if (first) {
      process.stdout.write(
        `##DIA60-0 ${name} seed ${first.seed}\n  want ${first.want}\n  got  ${first.got}\n  ${first.trace.join('\n  ')}\n`,
      )
    }
    expect(faults.lateAnswers).toBeGreaterThan(0)
    expect(faults.errorsAfterCommit).toBeGreaterThan(0)
    if (mode.blocked) expect(faults.blocked).toBeGreaterThan(0)
    expect.soft({ bad, staleAtOk, late, notOk }).toEqual({ bad: 0, staleAtOk: 0, late: 0, notOk: 0 })
  }, 180_000)
