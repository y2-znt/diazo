import { firstGap, isOpen, mergeRunEvents, type Run, type RunEvent } from '../../shared/runs'

/* The client's copy of the canvas's runs (shared/runs.ts): the rows, newest
   first, and the recent events of each, kept bounded. The store holds them;
   the functions here are pure so the bounds and the seq merge are testable. */

/** Runs the client keeps; open ones are never dropped for a settled one. */
export const RUNS_KEPT = 40
/** Events kept per run: enough for a long run's steps and streamed text. */
export const EVENTS_KEPT = 2_000

export interface RunSlice {
  /** newest first */
  runs: Run[]
  /** each run's events, in seq order */
  runEvents: Record<string, RunEvent[]>
  /** the lowest seq a run's events are meant to start from: 1, or where the
   *  cap cut the oldest off (so the cut is not read as a gap) */
  runEventsFloor: Record<string, number>
}

/** The agent is not at work on it: a question, a plan or frames wait on the person. */
export function waitsOnPerson(run: Run): boolean {
  return run.state === 'needs_input' || run.state === 'needs_review'
}

/** The runs that wait on a person: the questions and plans first, the oldest
 *  on top since its agent has waited longest, then the newest reviews. */
export function runsWaiting<R extends Run>(runs: readonly R[]): R[] {
  const asked = runs.filter((run) => run.state === 'needs_input')
  const left = runs.filter((run) => run.state === 'needs_review')
  return [...asked.sort((a, b) => a.createdAt - b.createdAt), ...left.sort((a, b) => b.createdAt - a.createdAt)]
}

/** The run of each card that waits on a person, by card id: its agent still
 *  has the card, or just finished it, and is not at work on it. */
export function cardsWaiting(runs: readonly Run[]): ReadonlyMap<string, Run> {
  return new Map(runsWaiting(runs).flatMap((run): [string, Run][] => (run.taskId ? [[run.taskId, run]] : [])))
}

function bounded(runs: Run[]): Run[] {
  if (runs.length <= RUNS_KEPT) return runs
  const openCount = runs.filter((run) => isOpen(run.state)).length
  let room = Math.max(0, RUNS_KEPT - openCount)
  return runs.filter((run) => isOpen(run.state) || room-- > 0)
}

/** Drop the events of runs no longer kept. */
function pruned<T>(record: Record<string, T>, runs: readonly Run[]): Record<string, T> {
  const kept = new Set(runs.map((run) => run.id))
  const keys = Object.keys(record)
  if (keys.every((id) => kept.has(id))) return record
  return Object.fromEntries(Object.entries(record).filter(([id]) => kept.has(id)))
}

/** The rows `init` carried, replacing what the client held. Events of runs
 *  still listed stay: the room's replay never resends them. */
export function setRuns(slice: RunSlice, runs: readonly Run[]): RunSlice {
  const next = bounded([...runs].sort((a, b) => b.createdAt - a.createdAt))
  return { runs: next, runEvents: pruned(slice.runEvents, next), runEventsFloor: pruned(slice.runEventsFloor, next) }
}

/** A `run` message: the row, new or changed. */
export function upsertRun(slice: RunSlice, run: Run): RunSlice {
  const has = slice.runs.some((r) => r.id === run.id)
  const list = has
    ? slice.runs.map((r) => (r.id === run.id ? run : r))
    : [run, ...slice.runs].sort((a, b) => b.createdAt - a.createdAt)
  const next = bounded(list)
  return { runs: next, runEvents: pruned(slice.runEvents, next), runEventsFloor: pruned(slice.runEventsFloor, next) }
}

/** Events from the room or from a REST page, merged by seq: duplicates are
 *  dropped, order is restored, the oldest go past the cap. */
export function addRunEvents(slice: RunSlice, runId: string, events: readonly RunEvent[]): RunSlice {
  if (!events.length) return slice
  const current = slice.runEvents[runId] ?? []
  const merged = mergeRunEvents(current, events)
  if (merged === current) return slice
  /* only the cap moves the floor: a page that has not arrived yet is a gap */
  const kept = merged.length > EVENTS_KEPT ? merged.slice(merged.length - EVENTS_KEPT) : merged
  const floor = kept === merged ? undefined : kept[0]!.seq
  return {
    ...slice,
    runEvents: { ...slice.runEvents, [runId]: kept },
    runEventsFloor:
      floor !== undefined && floor > (slice.runEventsFloor[runId] ?? 1)
        ? { ...slice.runEventsFloor, [runId]: floor }
        : slice.runEventsFloor,
  }
}

/** Where a run's events stop being contiguous, as the `after` to ask the
 *  server for, or undefined when nothing is missing. A run with no events
 *  yet misses everything. */
export function missingAfter(slice: RunSlice, runId: string): number | undefined {
  const events = slice.runEvents[runId]
  if (!events?.length) return 0
  const gap = firstGap(events, slice.runEventsFloor[runId] ?? 1)
  return gap === undefined ? undefined : gap - 1
}
