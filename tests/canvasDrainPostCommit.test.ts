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

  for (const settledFirst of [true, false])
    it(`an ambiguous failure replays a covering newer write that may have started (${settledFirst ? 'settled' : 'in flight'})`, async () => {
      const log: typeof import('../server/db/writeLog.ts') = await import('../server/db/writeLog.ts')
      let row = 0
      let oldCalls = 0
      let newCalls = 0
      let commitOld = () => {}
      let answerNew = () => {}
      const oldWrite = async () => {
        if (++oldCalls === 1) {
          await new Promise<void>((resolve) => (commitOld = resolve))
          row = 1
          throw new Error('lost after commit')
        }
        row = 1
      }
      const newWrite = async () => {
        row = 2
        if (++newCalls === 1 && !settledFirst) await new Promise<void>((resolve) => (answerNew = resolve))
      }
      const keys = log.writeSlot('t', 'c', 'r')
      log.swallow(log.inOrder('c', oldWrite), oldWrite, keys, 'c')
      log.swallow(log.inOrder('c', newWrite), newWrite, keys, 'c')
      await vi.advanceTimersByTimeAsync(10_001)
      expect(row).toBe(2)

      commitOld()
      await vi.advanceTimersByTimeAsync(20)
      if (!settledFirst) answerNew()
      await vi.advanceTimersByTimeAsync(20)
      expect(row).toBe(2)
      await vi.advanceTimersByTimeAsync(300_000)
      expect(row).toBe(2)

      expect(await log.drainWrites()).toEqual([])
      expect(row).toBe(2)
      expect(oldCalls).toBe(1)
    })
})

describe('healthy path', () => {
  for (const url of ['postgres://x', ''])
    for (const kind of ['swallow', 'waitedFor'] as const)
      it(`20 overlapping writes cost 20 queries with ${kind} ${url ? 'with' : 'without'} DATABASE_URL`, async () => {
        vi.stubEnv('DATABASE_URL', url)
        const log: typeof import('../server/db/writeLog.ts') = await import('../server/db/writeLog.ts')
        let calls = 0
        let row = 0
        const seen: number[] = []
        for (let i = 1; i <= 20; i++) {
          const w = async () => {
            calls++
            await new Promise<void>((resolve) => setTimeout(resolve, 5))
            row = i
            seen.push(i)
          }
          if (kind === 'swallow') log.swallow(log.inOrder('c', w), w, 'frames:c:r', 'c')
          else void log.waitedFor('c', w, w, 'frames:c:r')
          await vi.advanceTimersByTimeAsync(2)
        }
        await vi.advanceTimersByTimeAsync(5000)
        expect(calls).toBe(20)
        expect(row).toBe(20)
        expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
        expect(await log.drainWrites()).toEqual([])
        expect(calls).toBe(20)
      })

  for (const [writes, ms, gap] of [
    [20, 400, 0],
    [300, 50, 0],
    [40, 400, 300],
  ] as const)
    it(`a long healthy queue of ${writes} writes of ${ms} ms every ${gap} ms costs ${writes} queries with no replay`, async () => {
      const log: typeof import('../server/db/writeLog.ts') = await import('../server/db/writeLog.ts')
      let calls = 0
      const seen: number[] = []
      for (let i = 1; i <= writes; i++) {
        const w = async () => {
          calls++
          await new Promise<void>((resolve) => setTimeout(resolve, ms))
          seen.push(i)
        }
        log.swallow(log.inOrder('c', w), w, 'frames:c:r', 'c')
        if (gap) await vi.advanceTimersByTimeAsync(gap)
      }
      await vi.advanceTimersByTimeAsync(120_000)
      expect(calls).toBe(writes)
      expect(seen).toEqual(Array.from({ length: writes }, (_, i) => i + 1))
      expect(await log.drainWrites()).toEqual([])
      expect(calls).toBe(writes)
    })

  it('a write outside the log keeps the last word over a burst', async () => {
    const log: typeof import('../server/db/writeLog.ts') = await import('../server/db/writeLog.ts')
    let row = ''
    const w = (value: string) => async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
      row = value
    }
    log.swallow(log.inOrder('h', w('delivery1')), w('delivery1'), 'webhooks:h', 'h')
    log.swallow(log.inOrder('h', w('delivery2')), w('delivery2'), 'webhooks:h', 'h')
    void log.inOrder('h', w('user edit'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(row).toBe('user edit')
  })
})

interface AskedWrite {
  apply: Apply
  on: boolean
}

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
  let okWhileFaulty = 0
  let staleWhileFaulty = 0
  const snapshot = (rows: Db) => JSON.stringify(rows, Object.keys(rows).sort().concat('x', 'y'))
  /* An ok drain promises every write accepted before it started is in the
     database. A cycle drain may finish after unseal while newer writes are
     asked; those are left to the log, so only check when none arrived. */
  const checkDrain = (failures: UnlandedWrite[], accepted: number) => {
    if (failures.length !== 0) return
    okWhileFaulty++
    if (asked.length !== accepted) return
    const expected: Db = {}
    for (const entry of asked) if (entry.on) entry.apply(expected)
    const want = snapshot(expected)
    const got = snapshot(db)
    if (got !== want) {
      staleWhileFaulty++
      trace.push(`-- drain ok during faults: want ${want} got ${got}`)
    }
  }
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
  const asked: AskedWrite[] = []

  const drainCycle = async () => {
    trace.push('-- drain cycle')
    log.sealWrites()
    log.followAll()
    const accepted = asked.length
    landings.push(
      log.drainWrites().then(
        (failures) => checkDrain(failures, accepted),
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
      const entry: AskedWrite = { apply, on: true }
      const redo = exec(`#${n} blocked ${row}`, apply)
      trace.push(`#${n} blocked ${row}`)
      asked.push(entry)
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
    const entry: AskedWrite = { apply, on: true }
    const work = exec(label, apply, !waited)
    trace.push(`${label} asked`)
    if (kind < 0.35 && r() < 0.5) {
      keys = [log.writeSlot(...base, 'x'), log.writeSlot(...base, 'y'), log.writeSlot(...base, 'row')]
    }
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

  /* a drain while faults are still active: if it answers ok, the row must match */
  log.sealWrites()
  log.followAll()
  const accepted = asked.length
  const faulty = log.drainWrites().then((failures) => checkDrain(failures, accepted))
  await vi.advanceTimersByTimeAsync(200_000)
  await faulty
  healthy = true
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
    okWhileFaulty,
    staleWhileFaulty,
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
    let okWhileFaulty = 0
    let staleWhileFaulty = 0
    const faults = { lateAnswers: 0, errorsAfterCommit: 0, blocked: 0 }
    let first: { seed: number; want: string; got: string; trace: string[] } | undefined
    for (let seed = 1; seed <= SEEDS; seed++) {
      const outcome = await simulate(seed, mode)
      faults.lateAnswers += outcome.faults.lateAnswers
      faults.errorsAfterCommit += outcome.faults.errorsAfterCommit
      faults.blocked += outcome.faults.blocked
      okWhileFaulty += outcome.okWhileFaulty
      staleWhileFaulty += outcome.staleWhileFaulty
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
    expect(okWhileFaulty).toBeGreaterThan(0)
    expect.soft({ bad, staleAtOk, late, notOk, staleWhileFaulty }).toEqual({
      bad: 0,
      staleAtOk: 0,
      late: 0,
      notOk: 0,
      staleWhileFaulty: 0,
    })
  }, 180_000)
