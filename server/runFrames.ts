import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { loggable, refusal, writeTable } from './db/failure.ts'
import { db } from './db/index.ts'
import { blockWrite, writeSlot, writesSealed } from './db/writeLog.ts'
import { runFrames as table } from './db/schema.ts'
import { store } from './store.ts'
import { env } from './env.ts'
import { removeRunFramesInRust, saveRunFrameInRust } from './rustOwned.ts'
import * as runs from './runs.ts'
import type { Frame, ServerMessage } from '../shared/types.ts'
import { FRAME_REVIEWS, isWorkOver, type FrameReview, type PendingFrames, type RunFrame } from '../shared/runs.ts'

/**
 * The frames each run created or changed, and what a person decided about
 * them (docs/runs.md, Review).
 *
 * A write names its execution (`actor.runId`): the resident's metered run,
 * which can serve several cards, or the run of the card an outside agent
 * claimed. While that execution is bound to its runs here, its first write to
 * a frame files the frame as it was (`beforeVersionId`) for each of them.
 *
 * Records of the runs this process holds live in memory, written through in
 * order; the others are read from the database when somebody asks.
 */

/** A frame as a revert removed it; its HTML is the version `versionId`. */
export type RemovedFrame = Pick<
  Frame,
  'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'z' | 'rotation' | 'hidden' | 'locked'
> & { versionId: string }

export interface RunFrameRecord {
  runId: string
  frameId: string
  canvasId: string
  name: string
  /** the run created the frame, rather than changed it */
  created: boolean
  beforeVersionId?: string
  afterVersionId?: string
  /** the executions of the run that wrote it, as its versions name them */
  executions: string[]
  decision: FrameReview
  decidedBy?: { userId?: string; name: string }
  decidedAt?: number
  removed?: RemovedFrame
  touchedAt: number
}

/** The frame a write is on, as a record names it. */
type WrittenFrame = Pick<Frame, 'id' | 'canvasId' | 'name'>

/* ---- persistence (swapped out in tests) ---- */

type Row = typeof table.$inferSelect

function toRow(record: RunFrameRecord): typeof table.$inferInsert {
  return {
    runId: record.runId,
    frameId: record.frameId,
    canvasId: record.canvasId,
    name: record.name,
    created: record.created,
    beforeVersionId: record.beforeVersionId ?? null,
    afterVersionId: record.afterVersionId ?? null,
    executions: record.executions,
    decision: record.decision,
    decidedBy: record.decidedBy?.userId ?? null,
    decidedByName: record.decidedBy?.name ?? null,
    decidedAt: record.decidedAt ?? null,
    removed: record.removed ?? null,
    touchedAt: record.touchedAt,
  }
}

function fromRow(row: Row): RunFrameRecord {
  return {
    runId: row.runId,
    frameId: row.frameId,
    canvasId: row.canvasId,
    name: row.name,
    created: row.created,
    ...(row.beforeVersionId ? { beforeVersionId: row.beforeVersionId } : {}),
    ...(row.afterVersionId ? { afterVersionId: row.afterVersionId } : {}),
    executions: row.executions,
    decision: FRAME_REVIEWS.find((review) => review === row.decision) ?? 'pending',
    ...(row.decidedByName !== null
      ? { decidedBy: { ...(row.decidedBy ? { userId: row.decidedBy } : {}), name: row.decidedByName } }
      : {}),
    ...(row.decidedAt !== null ? { decidedAt: row.decidedAt } : {}),
    ...(row.removed ? { removed: row.removed as RemovedFrame } : {}),
    touchedAt: row.touchedAt,
  }
}

/* `db` is unset until initDb() runs: unit tests drive this without one */
const hasDb = () => Boolean(db)

/** Run ids named in one query at most. */
const LOAD_BATCH = 500

export const runFrameDeps = {
  now: () => Date.now(),
  save: async (record: RunFrameRecord) => {
    if (!hasDb()) return
    if (env.CANVAS_OWNER === 'rust') return saveRunFrameInRust(record)
    const row = toRow(record)
    await db
      .insert(table)
      .values(row)
      .onConflictDoUpdate({ target: [table.runId, table.frameId], set: row })
  },
  remove: async (runId: string, frameIds: readonly string[]) => {
    if (!hasDb()) return
    if (env.CANVAS_OWNER === 'rust') return removeRunFramesInRust(runId, frameIds)
    await db.delete(table).where(and(eq(table.runId, runId), inArray(table.frameId, [...frameIds])))
  },
  load: async (runIds: readonly string[]): Promise<RunFrameRecord[]> => {
    if (!hasDb()) return []
    const out: RunFrameRecord[] = []
    for (let i = 0; i < runIds.length; i += LOAD_BATCH) {
      const batch = runIds.slice(i, i + LOAD_BATCH)
      const rows = await db.select().from(table).where(inArray(table.runId, batch))
      out.push(...rows.map(fromRow))
    }
    return out
  },
  /** every run's record of one frame */
  loadFrame: async (frameId: string): Promise<RunFrameRecord[]> => {
    if (!hasDb()) return []
    return (await db.select().from(table).where(eq(table.frameId, frameId))).map(fromRow)
  },
  loadRemoved: async (frameId: string): Promise<RunFrameRecord | undefined> => {
    if (!hasDb()) return undefined
    const [row] = await db
      .select()
      .from(table)
      .where(and(eq(table.frameId, frameId), isNotNull(table.removed)))
      .orderBy(sql`${table.decidedAt} desc nulls last`)
      .limit(1)
    return row ? fromRow(row) : undefined
  },
}

/* one chain for every write: they are few, and a read waits for all of them */
let writes: Promise<void> = Promise.resolve()

/** run id -> the frames whose record the database refused */
const refused = new Map<string, Set<string>>()

function enqueue(canvasId: string, runId: string, frameIds: readonly string[], write: () => Promise<void>) {
  if (writesSealed()) {
    blockWrite('run_frames', write, writeSlot('run_frames', canvasId, runId, ...frameIds))
    return
  }
  writes = writes.then(write).catch((err: unknown) => {
    console.error('[run-frames] could not write', loggable(err))
    refused.set(runId, new Set([...(refused.get(runId) ?? []), ...frameIds]))
  })
}

/** The records of these runs are in the database: a refused one is written
 *  again first, as it is now. Throws when it is refused again (`refusal`). */
export async function landed(runIds: readonly string[]): Promise<void> {
  const written = writes.then(async () => {
    for (const runId of runIds) {
      for (const frameId of refused.get(runId) ?? []) {
        const record = held.get(runId)?.get(frameId)
        await (record ? runFrameDeps.save(record) : runFrameDeps.remove(runId, [frameId]))
        refused.get(runId)?.delete(frameId)
      }
    }
  })
  writes = written.catch(() => {})
  await written.catch((err: unknown) => Promise.reject(refusal(err)))
}

/** Settles once every write queued so far has landed. */
export function flushRunFrames(): Promise<void> {
  return writes
}

export interface UnlandedRunFrameWrite {
  table?: string
  error: unknown
}

/** A verified drain of the run frame records: what was refused is written
 *  again, kept for another try when it still refuses. */
export async function drainRunFrames(): Promise<UnlandedRunFrameWrite[]> {
  const failures: UnlandedRunFrameWrite[] = []
  await writes
  for (const [runId, frameIds] of [...refused]) {
    for (const frameId of [...frameIds]) {
      const record = held.get(runId)?.get(frameId)
      try {
        await (record ? runFrameDeps.save(record) : runFrameDeps.remove(runId, [frameId]))
        frameIds.delete(frameId)
        if (frameIds.size === 0) refused.delete(runId)
      } catch (err) {
        failures.push({ table: writeTable(err), error: err })
      }
    }
  }
  return failures
}

/* ---- the records ---- */

type Records = Map<string, RunFrameRecord> // frameId -> record

/** the records of the runs held here; a run without an entry is not loaded */
const held = new Map<string, Records>()
/** execution id -> the runs its writes belong to */
const bound = new Map<string, readonly string[]>()

type Broadcast = (canvasId: string, msg: ServerMessage) => void

let broadcast: Broadcast = () => {}

export function wireRunFrames(b: Broadcast) {
  broadcast = b
}

const changeOf = (record: RunFrameRecord): RunFrame['change'] => (record.created ? 'created' : 'changed')

/** The room marks a frame while a run's work on it waits for a decision. */
function tellRoom(record: RunFrameRecord, change: RunFrame['change'] | null) {
  broadcast(record.canvasId, { type: 'run:frame', runId: record.runId, frameId: record.frameId, change })
}

/** What a room's `init` says of it: every frame still to decide on, of the
 *  canvas's runs held here. */
export function pendingFrames(canvasId: string): PendingFrames {
  const pending: PendingFrames = {}
  for (const [runId, records] of held) {
    for (const record of records.values()) {
      if (record.canvasId !== canvasId || !isUndecided(record)) continue
      ;(pending[runId] ??= {})[record.frameId] = changeOf(record)
    }
  }
  return pending
}

function put(record: RunFrameRecord) {
  const records = held.get(record.runId) ?? new Map<string, RunFrameRecord>()
  const before = records.get(record.frameId)?.decision
  held.set(record.runId, records.set(record.frameId, record))
  if (before !== record.decision) tellRoom(record, record.decision === 'pending' ? changeOf(record) : null)
  enqueue(record.canvasId, record.runId, [record.frameId], () => runFrameDeps.save(record))
}

function drop(runId: string, frameIds: readonly string[]) {
  if (!frameIds.length) return
  const records = held.get(runId)
  const canvasId = frameIds.flatMap((frameId) => records?.get(frameId)?.canvasId ?? [])[0] ?? ''
  for (const frameId of frameIds) {
    const record = records?.get(frameId)
    if (record?.decision === 'pending') tellRoom(record, null)
    records?.delete(frameId)
  }
  enqueue(canvasId, runId, frameIds, () => runFrameDeps.remove(runId, frameIds))
}

/** Read the records of some runs into memory, unless they are there. */
export async function loadRunFrames(runIds: readonly string[]): Promise<void> {
  const missing = runIds.filter((id) => !held.has(id))
  if (!missing.length) return
  await writes
  const records = await runFrameDeps.load(missing)
  /* a write that came first created its own entry: it knows better */
  const fresh = missing.filter((id) => !held.has(id))
  for (const id of fresh) held.set(id, new Map())
  const wanted = new Set(fresh)
  for (const record of records) if (wanted.has(record.runId)) held.get(record.runId)!.set(record.frameId, record)
}

/** A run's records, first touched first. A run this process does not hold is
 *  read without being kept: another process may still be writing it. */
export async function runFrameRecords(runId: string): Promise<RunFrameRecord[]> {
  if (runs.getRun(runId)) await loadRunFrames([runId])
  let records = [...(held.get(runId)?.values() ?? [])]
  if (!held.has(runId)) {
    await writes
    records = await runFrameDeps.load([runId])
  }
  return records.sort((a, b) => a.touchedAt - b.touchedAt)
}

/** Every run's record of one frame. */
export async function recordsOnFrame(frameId: string): Promise<RunFrameRecord[]> {
  await writes
  const stored = (await runFrameDeps.loadFrame(frameId)).filter((record) => !held.has(record.runId))
  const inMemory = [...held.values()].flatMap((records) => records.get(frameId) ?? [])
  return [...inMemory, ...stored]
}

/** The run left a frame, still on the canvas, that nobody has decided on. */
export function hasPendingFrame(runId: string): boolean {
  return [...(held.get(runId)?.values() ?? [])].some(isUndecided)
}

/** Still to decide: no decision yet, and still on the canvas. */
export function isUndecided(record: RunFrameRecord): boolean {
  return record.decision === 'pending' && (env.CANVAS_OWNER === 'rust' || Boolean(store.getFrame(record.frameId)))
}

export interface DecisionRecord {
  decision: Exclude<FrameReview, 'pending'>
  by: { userId?: string; name: string }
  /** the version filed of what a revert replaced */
  afterVersionId?: string
  removed?: RemovedFrame
}

export function recordDecision(record: RunFrameRecord, input: DecisionRecord): RunFrameRecord {
  const decided: RunFrameRecord = {
    ...record,
    decision: input.decision,
    decidedBy: input.by,
    decidedAt: runFrameDeps.now(),
    ...(input.afterVersionId ? { afterVersionId: input.afterVersionId } : {}),
    ...(input.removed ? { removed: input.removed } : {}),
  }
  put(decided)
  return decided
}

/** The frame a revert removed, by its id: what restoring one of its versions
 *  brings back. */
export async function removedFrame(frameId: string): Promise<RunFrameRecord | undefined> {
  return (await recordsOnFrame(frameId))
    .filter((record) => record.removed)
    .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))[0]
}

/* ---- what an execution writes ---- */

/** From now on, writes naming `executionId` belong to these runs. Their
 *  records must be in memory already (loadRunFrames). */
export function openExecution(executionId: string, runIds: readonly string[]) {
  bound.set(executionId, runIds)
}

export function closeExecution(executionId: string) {
  bound.delete(executionId)
}

/** The runs an execution's write counts for: the ones still at work. A card
 *  finished earlier in the same batch keeps the frames it had. */
function writers(executionId: string | undefined): string[] {
  if (!executionId) return []
  return (bound.get(executionId) ?? []).filter((id) => {
    const run = runs.getRun(id)
    return run !== undefined && !isWorkOver(run.state)
  })
}

/** The execution's next write to this frame is a run's first one since the
 *  last decision: the state it replaces has to be filed. */
export function needsBefore(executionId: string | undefined, frameId: string): boolean {
  return writers(executionId).some((runId) => (held.get(runId)?.get(frameId)?.decision ?? 'reverted') !== 'pending')
}

function note(executionId: string, frame: WrittenFrame, before: { created: true } | { versionId?: string }) {
  for (const runId of writers(executionId)) {
    const known = held.get(runId)?.get(frame.id)
    if (known?.decision === 'pending') {
      if (known.executions.includes(executionId) && known.name === frame.name) continue
      put({ ...known, name: frame.name, executions: [...new Set([...known.executions, executionId])] })
      continue
    }
    put({
      runId,
      frameId: frame.id,
      canvasId: frame.canvasId,
      name: frame.name,
      created: 'created' in before,
      ...('versionId' in before && before.versionId ? { beforeVersionId: before.versionId } : {}),
      executions: [executionId],
      decision: 'pending',
      touchedAt: runFrameDeps.now(),
    })
  }
}

/** The execution created a frame. */
export function noteCreated(executionId: string | undefined, frame: WrittenFrame) {
  if (executionId) note(executionId, frame, { created: true })
}

/** The execution changed a frame; `versionId` is the state it replaced, when
 *  the write filed one. */
export function noteWritten(executionId: string | undefined, frame: WrittenFrame, versionId?: string) {
  if (executionId) note(executionId, frame, versionId ? { versionId } : {})
}

/** A frame left the canvas: the runs still at work have nothing to show for it. */
export function forgetDeleted(frameId: string) {
  for (const [runId, records] of held) {
    const run = runs.getRun(runId)
    if (run && !isWorkOver(run.state) && records.has(frameId)) drop(runId, [frameId])
  }
}

/** One card's frame, made by a runner that serves several cards at once: the
 *  execution alone does not say which card it is for (server/githubRecon.ts). */
export function noteCreatedFor(runId: string, executionId: string | undefined, frame: WrittenFrame) {
  if (!runs.getRun(runId)) return
  put({
    runId,
    frameId: frame.id,
    canvasId: frame.canvasId,
    name: frame.name,
    created: true,
    executions: executionId ? [executionId] : [],
    decision: 'pending',
    touchedAt: runFrameDeps.now(),
  })
}

/* A run that ends done without a review leaves nothing to decide. */
runs.onRunMoved((run, from) => {
  if (run.state !== 'done' || from === 'needs_review') return
  const pending = [...(held.get(run.id)?.values() ?? [])].filter((record) => record.decision === 'pending')
  drop(
    run.id,
    pending.map((record) => record.frameId),
  )
})

runs.onRunForgotten((runId) => {
  held.delete(runId)
})

/** Boot: the records of the runs the registry just loaded. */
export function hydrateRunFrames(): Promise<void> {
  return loadRunFrames(runs.heldRunIds())
}

/** Forget everything (tests). */
export function _resetRunFrames() {
  held.clear()
  bound.clear()
  refused.clear()
}
