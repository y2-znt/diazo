/*
 * ADR 0019, step 2: a verified drain of canvas writes before a handover to
 * Rust. Node refuses new canvas writes and new work, waits for the requests
 * already inside, flushes every debounced and queued write, waits for each
 * one with no turn limit and makes refused ones again. A write attempted
 * while sealed is kept and replayed, never dropped. It answers ok, or lists
 * what did not land and stays the owner. Nothing calls it by default; the
 * internal route needs the shared secret of the canvas versions file (same
 * as the other internal routes).
 */
import type { Frame } from '../shared/types.ts'
import { loggable, writeTable } from './db/failure.ts'
import * as persist from './db/persist.ts'
import {
  blockedWriteLabels,
  drainWrites,
  followAll,
  hasBlockedWrites,
  replayBlockedWrites,
  replayBlockedWritesUnsealed,
  retrySettledWrites,
  sealWrites,
  unsealWrites,
} from './db/writeLog.ts'
import * as runFrames from './runFrames.ts'
import * as runs from './runs.ts'
import { store } from './store.ts'

export interface DrainFailure {
  table: string
  error: string
}

export type DrainResult = { ok: true } | { ok: false; failed: DrainFailure[] }

type Failure = { table?: string; error: unknown }
type GetFrame = (id: string) => Frame | undefined
type State = 'owner' | 'draining' | 'drained'

/** How long a drain waits for non-read requests already inside before it
 *  cancels and leaves Node the owner. Database writes still have no limit. */
export const REQUEST_DRAIN_MS = 3_000

/** How long a resume waits for already settled refusals to retry before
 *  reopening writes; a stuck database must not keep Node closed. */
export const RETRY_SETTLED_MS = 1_000

let state: State = 'owner'
let inFlight: Promise<DrainResult> | undefined
/** bumped by a resume so a drain still under way stops affecting the state */
let generation = 0
/** non-read requests and background writers inside Node right now */
let activeWork = 0
const idleWaiters: (() => void)[] = []

function wakeActiveWork(): void {
  for (const wake of idleWaiters.splice(0)) wake()
}

/** Count work that may write canvas data without checking the state; for work
 *  launched by an already-counted operation (a tick's runAutomation). */
export function holdCanvasWork(): () => void {
  activeWork++
  let released = false
  return () => {
    if (released) return
    released = true
    activeWork--
    if (activeWork === 0) wakeActiveWork()
  }
}

/** Register work that may write canvas data; returns the release, or
 *  undefined when the server is draining and takes no new work. */
export function beginCanvasWork(): (() => void) | undefined {
  if (state !== 'owner') return undefined
  return holdCanvasWork()
}

function waitForActiveWork(timeoutMs: number, cancelled: () => boolean): Promise<boolean> {
  if (activeWork === 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    let done = false
    const finish = (ready: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const at = idleWaiters.indexOf(wake)
      if (at >= 0) idleWaiters.splice(at, 1)
      resolve(ready)
    }
    const wake = () => {
      if (activeWork === 0) finish(true)
      else if (cancelled()) finish(false)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    idleWaiters.push(wake)
  })
}

/** True while Node refuses new canvas writes (draining, or drained and
 *  waiting for the restart that hands them to Rust). */
export function canvasWritesClosed(): boolean {
  return state !== 'owner'
}

export function canvasDrainState(): State {
  return state
}

function errorText(error: unknown): string {
  const logged = loggable(error)
  if (typeof logged === 'string') return logged
  if (logged instanceof Error) return logged.message
  return String(logged)
}

function resultOf(failures: readonly Failure[]): DrainResult {
  if (!failures.length) return { ok: true }
  const seen = new Set<string>()
  const failed: DrainFailure[] = []
  for (const { table, error } of failures) {
    const row = { table: table ?? writeTable(error) ?? 'unknown', error: errorText(error) }
    const key = `${row.table}\u0000${row.error}`
    if (seen.has(key)) continue
    seen.add(key)
    failed.push(row)
  }
  return { ok: false, failed }
}

function blockedFailures(): Failure[] {
  return blockedWriteLabels().map((table) => ({
    table,
    error: new Error(`a write was attempted while draining (${table})`),
  }))
}

function cancelled(): DrainResult {
  return resultOf([{ table: 'canvas_drain', error: new Error('the canvas drain was cancelled by a resume') }])
}

function appendFailures(result: DrainResult, extra: readonly Failure[]): DrainResult {
  if (!extra.length) return result
  if (result.ok) return resultOf(extra)
  return resultOf([...result.failed.map(({ table, error }) => ({ table, error: new Error(error) })), ...extra])
}

async function replayBlocked(): Promise<void> {
  while (hasBlockedWrites()) await replayBlockedWritesUnsealed()
}

async function step(failures: Failure[], work: () => Promise<readonly Failure[]>): Promise<void> {
  try {
    failures.push(...(await work()))
  } catch (error) {
    failures.push({ error })
  }
}

/** Flush and verify every canvas write, pausing nothing: the caller already
 *  stopped new work (shutdown), or `drainCanvas` did it. */
export async function verifyCanvasWrites(getFrame: GetFrame = (id) => store.getFrame(id)): Promise<DrainResult> {
  followAll()
  const failures: Failure[] = []
  await step(failures, async () => {
    await persist.flush(getFrame)
    return []
  })
  await step(failures, async () => drainWrites())
  await step(failures, async () => replayBlockedWrites())
  const failedFrames = failures.some(({ table, error }) => (table ?? writeTable(error)) === 'frames')
  if (persist.dirtyFrameCount() > 0 && !failedFrames) {
    failures.push({ table: 'frames', error: new Error('frame writes are still pending after the drain') })
  }
  await step(failures, () => runs.drainRuns())
  await step(failures, () => runFrames.drainRunFrames())
  await step(failures, async () => replayBlockedWrites())
  return resultOf(failures)
}

/** The verified drain: refuses new canvas writes, waits for the non-read
 *  requests already inside, pauses new runs, flushes and verifies everything.
 *  On success Node stays closed for writes until a restart or
 *  `resumeCanvasWrites`; on failure it resumes as the owner and replays what
 *  was blocked meanwhile. Never answers ok while a blocked write remains. */
export function drainCanvas(getFrame?: GetFrame): Promise<DrainResult> {
  if (inFlight) return inFlight
  if (state === 'drained') {
    if (hasBlockedWrites()) return Promise.resolve(resultOf(blockedFailures()))
    return Promise.resolve({ ok: true })
  }
  const ticket = ++generation
  state = 'draining'
  const self: { run?: Promise<DrainResult> } = {}
  const run = (async () => {
    let resumeRunner: (() => void) | undefined
    try {
      const { agentRunner } = await import('./residentRunner.ts')
      resumeRunner = () => agentRunner.resume()
      if (ticket !== generation) return cancelled()
      agentRunner.pause()
      const ready = await waitForActiveWork(REQUEST_DRAIN_MS, () => ticket !== generation)
      if (ticket !== generation) return cancelled()
      let result: DrainResult
      if (!ready) {
        result = resultOf([
          {
            table: 'requests',
            error: new Error(`non-read requests were still open after ${REQUEST_DRAIN_MS} ms`),
          },
        ])
      } else {
        sealWrites()
        result = await verifyCanvasWrites(getFrame)
        await agentRunner.flushLeases()
        if (ticket !== generation) return cancelled()
        const active = runs.activeRunFailures()
        if (active.length) result = appendFailures(result, active)
        if (result.ok && hasBlockedWrites()) {
          result = await verifyCanvasWrites(getFrame)
          await agentRunner.flushLeases()
          if (ticket !== generation) return cancelled()
          const again = runs.activeRunFailures()
          if (again.length) result = appendFailures(result, again)
        }
      }
      if (ticket !== generation) return cancelled()
      if (result.ok && hasBlockedWrites()) result = resultOf(blockedFailures())
      if (result.ok) {
        state = 'drained'
      } else {
        await replayBlocked().catch(() => {})
        unsealWrites()
        state = 'owner'
        if (ticket === generation) resumeRunner()
      }
      return result
    } catch (error) {
      if (ticket === generation) {
        await replayBlocked().catch(() => {})
        unsealWrites()
        state = 'owner'
        resumeRunner?.()
      }
      return ticket === generation ? resultOf([{ error }]) : cancelled()
    } finally {
      if (inFlight === self.run) inFlight = undefined
    }
  })()
  self.run = run
  inFlight = run
  return run
}

/** Take canvas writes again after a drain or a cancelled handover. A drain
 *  stuck on a write that never settles is left behind rather than awaited.
 *  Writes already queued are replayed while Node stays closed, so a newer
 *  edit always queues behind them and has the last word. */
export async function resumeCanvasWrites(): Promise<void> {
  generation++
  state = 'draining'
  inFlight = undefined
  sealWrites()
  wakeActiveWork()
  await replayBlocked()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      retrySettledWrites(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RETRY_SETTLED_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
  unsealWrites()
  state = 'owner'
  const { agentRunner } = await import('./residentRunner.ts')
  agentRunner.resume()
}
