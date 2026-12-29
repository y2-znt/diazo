import { nanoid } from 'nanoid'
import { and, asc, desc, eq, gt, inArray, lt, max, ne, or } from 'drizzle-orm'
import { loggable, refusal, writeTable, WriteLost } from './db/failure.ts'
import { db } from './db/index.ts'
import { blockWrite, writeSlot, writesSealed } from './db/writeLog.ts'
import { runEvents, runs as runsTable } from './db/schema.ts'
import { storable } from './storable.ts'
import type { ServerMessage } from '../shared/types.ts'
import { readCardRoute, sameRoute, type CardRoute } from '../shared/cardRoute.ts'
import {
  isOpen,
  isResumable,
  isRunEventType,
  isRunKind,
  isRunOutcome,
  isRunState,
  isSettled,
  isWorkOver,
  progressOf,
  ROOM_REVIEWS_MAX,
  transition,
  type Run,
  type RunEffort,
  type RunEvent,
  type RunEventBody,
  type RunKind,
  type RunOwner,
  type RunPage,
  type RunReviewDecisionPayload,
  type RunState,
  type RunStepsPayload,
  type RunUsagePayload,
  type TransitionOptions,
} from '../shared/runs.ts'

/**
 * The run registry (docs/runs.md): every open run of this process and the
 * latest settled ones, in memory, mirrored to Postgres in order.
 *
 * Each change is applied here first, broadcast to the canvas room as a `run`
 * (the row) or `run:event` (one event), then written through a per-run queue
 * so rows and events land in the order they happened. A write that fails is
 * logged and never fails the run it describes. The REST read serves a run's
 * events from memory and falls back to the database for what memory dropped.
 */

type Broadcast = (canvasId: string, msg: ServerMessage) => void

let broadcast: Broadcast = () => {}

export function wireRuns(b: Broadcast) {
  broadcast = b
}

/** Events a run keeps in memory; older ones are read back from the database. */
const EVENTS_KEPT = 2_000
/** Runs kept in memory after their work ended (settled, or waiting for a
 *  review), newest first; an older one is read back when it is acted on. */
const SETTLED_KEPT = 300
/** The largest page GET /api/runs/:id answers. */
export const RUN_PAGE_MAX = 500
/** The highest `seq` the column holds (an int4): "no upper bound" in a read.
 *  Number.MAX_SAFE_INTEGER would overflow the parameter on Postgres. */
const SEQ_MAX = 2_147_483_647
/** How far back boot reloads the runs a person may still act on. */
const HYDRATE_WINDOW_MS = 14 * 24 * 60 * 60_000
const HYDRATE_LIMIT = 5_000
/** The runs of one chat thread read back at most, the newest. */
const THREAD_RUNS_MAX = 50

interface Entry {
  run: Run
  /** the newest events, contiguous, ending at `seq` */
  events: RunEvent[]
  /** the last seq handed out */
  seq: number
  /** this run's writes, chained so they land in order */
  writes: Promise<void>
  /** the copy whose row is written; another one in `run` is still on its way */
  saved?: Run
  /** the events the database refused, for `landed` to write again */
  refused?: RunEvent[]
  /** queued writes not settled yet */
  pending: number
}

const entries = new Map<string, Entry>()
/** entries evicted from memory that still have writes or rows to land */
const forgotten = new Set<Entry>()
const byTask = new Map<string, string>()
const byChat = new Map<string, string>()
/** ids of the runs whose work is over, oldest first, for eviction */
const settledOrder: string[] = []

export { isResumable }

/* ---- persistence (swapped out in tests) ---- */

type RunRow = typeof runsTable.$inferInsert

function toRow(run: Run): RunRow {
  return {
    id: run.id,
    canvasId: run.canvasId,
    pageId: run.pageId ?? null,
    kind: run.kind,
    agent: run.agent,
    ownerId: run.owner.userId ?? null,
    ownerName: run.owner.name,
    state: run.state,
    title: run.title,
    frameIds: run.frameIds,
    model: run.model ?? null,
    effort: run.effort ?? null,
    provider: run.provider ?? null,
    attempt: run.attempt,
    tokensIn: run.tokensIn,
    tokensOut: run.tokensOut,
    costUsd: run.costUsd ?? null,
    error: run.error ?? null,
    createdAt: run.createdAt,
    startedAt: run.startedAt ?? null,
    endedAt: run.endedAt ?? null,
    taskId: run.taskId ?? null,
    chatMessageId: run.chatMessageId ?? null,
    threadId: run.threadId ?? null,
    progress: run.progress ?? null,
    agentRunId: run.agentRunId ?? null,
    route: run.route?.to ?? null,
    routeAgent: run.route?.agent ?? null,
    outcome: run.outcome ?? null,
  }
}

export function fromRow(row: typeof runsTable.$inferSelect): Run {
  const effort = row.effort as RunEffort | null
  const route = readCardRoute(row.route, row.routeAgent)
  return {
    id: row.id,
    canvasId: row.canvasId,
    ...(row.pageId ? { pageId: row.pageId } : {}),
    kind: isRunKind(row.kind) ? row.kind : 'task',
    agent: row.agent,
    owner: { ...(row.ownerId ? { userId: row.ownerId } : {}), name: row.ownerName },
    state: isRunState(row.state) ? row.state : 'failed',
    title: row.title,
    frameIds: Array.isArray(row.frameIds) ? row.frameIds.filter((id): id is string => typeof id === 'string') : [],
    ...(row.model ? { model: row.model } : {}),
    ...(effort ? { effort } : {}),
    ...(row.provider ? { provider: row.provider } : {}),
    attempt: row.attempt,
    tokensIn: row.tokensIn,
    tokensOut: row.tokensOut,
    ...(row.costUsd !== null ? { costUsd: row.costUsd } : {}),
    ...(row.error ? { error: row.error } : {}),
    createdAt: row.createdAt,
    ...(row.startedAt !== null ? { startedAt: row.startedAt } : {}),
    ...(row.endedAt !== null ? { endedAt: row.endedAt } : {}),
    ...(row.taskId ? { taskId: row.taskId } : {}),
    ...(row.chatMessageId ? { chatMessageId: row.chatMessageId } : {}),
    ...(row.threadId ? { threadId: row.threadId } : {}),
    ...(row.progress ? { progress: row.progress } : {}),
    ...(row.agentRunId ? { agentRunId: row.agentRunId } : {}),
    ...(route ? { route } : {}),
    ...(isRunOutcome(row.outcome) ? { outcome: row.outcome } : {}),
  }
}

function fromEventRow(row: typeof runEvents.$inferSelect): RunEvent | undefined {
  if (!isRunEventType(row.type)) return undefined
  return { runId: row.runId, seq: row.seq, at: row.at, type: row.type, payload: row.payload } as RunEvent
}

/* `db` is unset until initDb() runs: unit tests drive the registry without one */
const hasDb = () => Boolean(db)

export const runDeps = {
  now: () => Date.now(),
  newId: () => `run_${nanoid(10)}`,
  saveRun: async (run: Run) => {
    if (!hasDb()) return
    const row = storable(toRow(run))
    await db.insert(runsTable).values(row).onConflictDoUpdate({ target: runsTable.id, set: row })
  },
  saveEvent: async (event: RunEvent) => {
    if (!hasDb()) return
    await db
      .insert(runEvents)
      .values({ runId: event.runId, seq: event.seq, at: event.at, type: event.type, payload: storable(event.payload) })
      .onConflictDoNothing()
  },
  loadRun: async (id: string): Promise<Run | undefined> => {
    if (!hasDb()) return undefined
    const [row] = await db.select().from(runsTable).where(eq(runsTable.id, id)).limit(1)
    return row ? fromRow(row) : undefined
  },
  loadEvents: async (runId: string, after: number, before: number, limit: number): Promise<RunEvent[]> => {
    if (!hasDb()) return []
    const rows = await db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, after), lt(runEvents.seq, before)))
      .orderBy(asc(runEvents.seq))
      .limit(limit)
    return rows.flatMap((row) => fromEventRow(row) ?? [])
  },
  /** a run's events of some types before a seq, oldest first: the first
   *  `limit` of them, or the last `limit` with `newest` (the resume note) */
  loadEventsOfTypes: async (
    runId: string,
    types: readonly RunEvent['type'][],
    before: number,
    limit: number,
    newest: boolean,
  ): Promise<RunEvent[]> => {
    if (!hasDb()) return []
    const rows = await db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), inArray(runEvents.type, [...types]), lt(runEvents.seq, before)))
      .orderBy(newest ? desc(runEvents.seq) : asc(runEvents.seq))
      .limit(limit)
    if (newest) rows.reverse()
    return rows.flatMap((row) => fromEventRow(row) ?? [])
  },
  /** the last seq written for a run (0 when it has no event) */
  loadLastSeq: async (runId: string): Promise<number> => {
    if (!hasDb()) return 0
    const [row] = await db
      .select({ seq: max(runEvents.seq) })
      .from(runEvents)
      .where(eq(runEvents.runId, runId))
    return row?.seq ?? 0
  },
  loadCanvasRuns: async (canvasId: string, limit: number): Promise<Run[]> => {
    if (!hasDb()) return []
    const rows = await db
      .select()
      .from(runsTable)
      .where(eq(runsTable.canvasId, canvasId))
      .orderBy(desc(runsTable.createdAt))
      .limit(limit)
    return rows.map(fromRow)
  },
  loadThreadRuns: async (canvasId: string, threadId: string): Promise<Run[]> => {
    if (!hasDb()) return []
    const rows = await db
      .select()
      .from(runsTable)
      .where(and(eq(runsTable.canvasId, canvasId), eq(runsTable.threadId, threadId)))
      .orderBy(desc(runsTable.createdAt))
      .limit(THREAD_RUNS_MAX)
    return rows.map(fromRow)
  },
  /** what boot reloads: every run not done, recent enough to act on */
  loadActionable: async (since: number): Promise<{ run: Run; seq: number }[]> => {
    if (!hasDb()) return []
    const rows = await db
      .select()
      .from(runsTable)
      .where(
        and(
          ne(runsTable.state, 'done'),
          or(gt(runsTable.createdAt, since), inArray(runsTable.state, ['queued', 'running', 'needs_input'])),
        ),
      )
      .orderBy(desc(runsTable.createdAt))
      .limit(HYDRATE_LIMIT)
    if (!rows.length) return []
    const seqs = await db
      .select({ runId: runEvents.runId, seq: max(runEvents.seq) })
      .from(runEvents)
      .where(
        inArray(
          runEvents.runId,
          rows.map((row) => row.id),
        ),
      )
      .groupBy(runEvents.runId)
    const seqOf = new Map(seqs.map((s) => [s.runId, s.seq ?? 0]))
    return rows.map((row) => ({ run: fromRow(row), seq: seqOf.get(row.id) ?? 0 }))
  },
}

function retire(entry: Entry) {
  if (forgotten.has(entry) && entry.pending === 0 && entry.saved === entry.run && !(entry.refused?.length ?? 0)) {
    forgotten.delete(entry)
  }
}

function enqueue(entry: Entry, write: () => Promise<void>) {
  entry.pending++
  entry.writes = entry.writes
    .then(write)
    .catch((err: unknown) => console.error('[runs] could not write', loggable(err)))
    .finally(() => {
      entry.pending--
      retire(entry)
    })
}

function publishRun(entry: Entry) {
  const current = entry.run
  const run = { ...current, frameIds: [...current.frameIds] }
  broadcast(run.canvasId, { type: 'run', run })
  if (writesSealed()) {
    blockWrite(
      'runs',
      async () => {
        await runDeps.saveRun(run)
        entry.saved = current
        retire(entry)
      },
      writeSlot('runs', entry.run.canvasId, entry.run.id),
    )
    return
  }
  enqueue(entry, async () => {
    await runDeps.saveRun(run)
    entry.saved = current
  })
}

function indexRun(run: Run) {
  if (run.taskId) byTask.set(run.taskId, run.id)
  if (run.chatMessageId) byChat.set(run.chatMessageId, run.id)
}

function forget(id: string) {
  const entry = entries.get(id)
  if (!entry) return
  entries.delete(id)
  if (entry.pending > 0 || entry.saved !== entry.run || entry.refused?.length) forgotten.add(entry)
  if (entry.run.taskId && byTask.get(entry.run.taskId) === id) byTask.delete(entry.run.taskId)
  if (entry.run.chatMessageId && byChat.get(entry.run.chatMessageId) === id) byChat.delete(entry.run.chatMessageId)
  for (const listener of forgetListeners) listener(id)
}

const forgetListeners = new Set<(runId: string) => void>()

/** Told when a run leaves this process's memory: what is held beside it
 *  goes too (server/runFrames.ts). Returns the unsubscribe. */
export function onRunForgotten(listener: (runId: string) => void): () => void {
  forgetListeners.add(listener)
  return () => forgetListeners.delete(listener)
}

/** A run whose work is over stays readable from memory a while; the oldest go first. */
function noteOver(id: string) {
  const at = settledOrder.indexOf(id)
  if (at >= 0) settledOrder.splice(at, 1)
  settledOrder.push(id)
  while (settledOrder.length > SETTLED_KEPT) {
    const old = settledOrder.shift()!
    const entry = entries.get(old)
    if (entry && isWorkOver(entry.run.state)) forget(old)
  }
}

function push(entry: Entry, body: RunEventBody): RunEvent {
  const event = { ...body, runId: entry.run.id, seq: ++entry.seq, at: runDeps.now() } as RunEvent
  entry.events.push(event)
  if (entry.events.length > EVENTS_KEPT) entry.events.splice(0, entry.events.length - EVENTS_KEPT)
  broadcast(entry.run.canvasId, { type: 'run:event', event })
  if (writesSealed()) {
    blockWrite(
      'run_events',
      () => runDeps.saveEvent(event),
      writeSlot('run_events', entry.run.canvasId, event.runId, event.seq),
    )
    return event
  }
  enqueue(entry, async () => {
    try {
      await runDeps.saveEvent(event)
    } catch (err) {
      const refused = (entry.refused ??= [])
      if (refused.length < EVENTS_KEPT) refused.push(event)
      throw err
    }
  })
  return event
}

/* ---- the registry ---- */

export interface OpenRunInput {
  canvasId: string
  kind: RunKind
  agent: string
  owner: RunOwner
  title: string
  pageId?: string
  frameIds?: string[]
  model?: string
  effort?: RunEffort
  provider?: string
  taskId?: string
  chatMessageId?: string
  threadId?: string
  /** a run opened by the agent picking work up starts running */
  running?: boolean
}

const MAX_TITLE = 4_000

/** A new run, queued (or running), with its first state event. */
export function openRun(input: OpenRunInput): Run {
  const now = runDeps.now()
  const run: Run = {
    id: runDeps.newId(),
    canvasId: input.canvasId,
    ...(input.pageId ? { pageId: input.pageId } : {}),
    kind: input.kind,
    agent: input.agent,
    owner: input.owner,
    state: 'queued',
    title: input.title.trim().slice(0, MAX_TITLE),
    frameIds: [...new Set(input.frameIds ?? [])],
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
    createdAt: now,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.chatMessageId ? { chatMessageId: input.chatMessageId } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {}),
  }
  const entry: Entry = { run, events: [], seq: 0, writes: Promise.resolve(), pending: 0 }
  entries.set(run.id, entry)
  indexRun(run)
  publishRun(entry)
  push(entry, { type: 'state', payload: { from: null, to: 'queued' } })
  if (input.running) moveRun(run.id, 'running')
  return entry.run
}

export function getRun(id: string): Run | undefined {
  return entries.get(id)?.run
}

/** A run wherever it is: in memory, or read from the database without being
 *  held here. */
export async function findRun(id: string): Promise<Run | undefined> {
  return entries.get(id)?.run ?? (await runDeps.loadRun(id))
}

export function runForTask(taskId: string): Run | undefined {
  const id = byTask.get(taskId)
  return id ? entries.get(id)?.run : undefined
}

export function runForChat(messageId: string): Run | undefined {
  const id = byChat.get(messageId)
  return id ? entries.get(id)?.run : undefined
}

/** Told of every move after it is recorded: the run as it is now, the state
 *  it left and what the move said (who, why). */
export type RunMoveListener = (run: Run, from: RunState, options: TransitionOptions) => void

const moveListeners = new Set<RunMoveListener>()

/** Follow every run's moves (server/externalRuns.ts hears a Stop this way,
 *  whichever route caused it). Returns the unsubscribe. */
export function onRunMoved(listener: RunMoveListener): () => void {
  moveListeners.add(listener)
  return () => moveListeners.delete(listener)
}

/** Move a run through the state machine (shared/runs.ts); a move the machine
 *  does not allow changes nothing and returns undefined. */
export function moveRun(id: string, to: RunState, options: TransitionOptions = {}): Run | undefined {
  const entry = entries.get(id)
  if (!entry) return undefined
  const from = entry.run.state
  const moved = transition(entry.run, to, runDeps.now(), options)
  if (!moved) return undefined
  entry.run = moved.run
  publishRun(entry)
  push(entry, moved.event)
  announceMove(entry, from, options)
  return entry.run
}

function announceMove(entry: Entry, from: RunState, options: TransitionOptions) {
  const { id, state } = entry.run
  if (isWorkOver(state)) noteOver(id)
  else {
    const at = settledOrder.indexOf(id)
    if (at >= 0) settledOrder.splice(at, 1)
  }
  for (const listener of moveListeners) {
    try {
      listener(entry.run, from, options)
    } catch (err) {
      console.error('[runs] a move listener failed', err)
    }
  }
}

/**
 * A move is a row and an event, and a process may die with only the event
 * written: the run then stands where its last `state` event says. Its row
 * follows, and the event is not told again. For a run whose events were all
 * written once (`landed`), so that the last one is never behind the row.
 */
export async function catchUp(id: string): Promise<Run | undefined> {
  const [last] = await readEventsOfTypes(id, ['state'], { last: 1 })
  const entry = entries.get(id)
  if (!entry || last?.type !== 'state') return entry?.run
  const { to, by, reason, resumed } = last.payload
  const options = { ...(by ? { by } : {}), ...(reason ? { reason } : {}), ...(resumed ? { resumed } : {}) }
  const moved = transition(entry.run, to, last.at, options)
  if (!moved) return entry.run
  const from = entry.run.state
  entry.run = moved.run
  publishRun(entry)
  announceMove(entry, from, options)
  return entry.run
}

export type RunPatch = Partial<
  Pick<Run, 'kind' | 'agent' | 'model' | 'effort' | 'provider' | 'agentRunId' | 'pageId' | 'title'>
>

/** Change what the row says about the run (its agent, model…), not its state. */
export function updateRun(id: string, patch: RunPatch): Run | undefined {
  const entry = entries.get(id)
  if (!entry) return undefined
  const next = { ...entry.run }
  let changed = false
  for (const [key, value] of Object.entries(patch) as [keyof RunPatch, string | undefined][]) {
    if (value === undefined || next[key] === value) continue
    ;(next as Record<string, unknown>)[key] = value
    changed = true
  }
  if (!changed) return entry.run
  entry.run = next
  publishRun(entry)
  return entry.run
}

/** The effort the run's model really works at (server/agentModel.ts), or none
 *  for a model without the control: what the pick asked for gives way to it. */
export function setRunEffort(id: string, effort: RunEffort | undefined) {
  const entry = entries.get(id)
  if (!entry || entry.run.effort === effort) return
  const { effort: _asked, ...run } = entry.run
  entry.run = effort ? { ...run, effort } : run
  publishRun(entry)
}

/** Who the run's card is left for, or anyone (shared/cardRoute.ts). */
export function setRunRoute(id: string, route: CardRoute | undefined) {
  const entry = entries.get(id)
  if (!entry || sameRoute(entry.run.route, route)) return
  const { route: _before, ...run } = entry.run
  entry.run = route ? { ...run, route } : run
  publishRun(entry)
}

/** The agent said its steps, or moved to another: a `steps` event, and where
 *  it is on the row, so a list shows it without reading events. */
export function setSteps(id: string, payload: RunStepsPayload) {
  const entry = entries.get(id)
  const progress = progressOf(payload)
  if (!entry || !progress || isWorkOver(entry.run.state)) return
  push(entry, { type: 'steps', payload })
  entry.run = { ...entry.run, progress }
  publishRun(entry)
}

/** Frames the run is about before it touches any: they join the row's list. */
export function addFrames(id: string, frameIds: readonly string[]) {
  const entry = entries.get(id)
  const fresh = frameIds.filter((frameId) => !entry?.run.frameIds.includes(frameId))
  if (!entry || !fresh.length) return
  entry.run = { ...entry.run, frameIds: [...entry.run.frameIds, ...new Set(fresh)] }
  publishRun(entry)
}

/** One event of a run still at work. Once its work is over it takes no more:
 *  whatever its last tool call reports after a Stop is not part of its story.
 *  Only a person's decision on one of its frames (recordDecision) is. */
export function emit(id: string, body: Exclude<RunEventBody, { type: 'review_decision' }>): RunEvent | undefined {
  const entry = entries.get(id)
  if (!entry || isWorkOver(entry.run.state)) return undefined
  return push(entry, body)
}

/** A person decided on one of the run's frames: possible until it is done. */
export function recordDecision(id: string, payload: RunReviewDecisionPayload): RunEvent | undefined {
  const entry = entries.get(id)
  if (!entry || entry.run.state === 'done') return undefined
  return push(entry, { type: 'review_decision', payload })
}

/** The run touched a frame: a frame_touched event, and the frame joins the
 *  row's list (once). */
export function touchFrame(id: string, frameId: string, details: { name?: string; created?: boolean } = {}) {
  const entry = entries.get(id)
  if (!entry || isWorkOver(entry.run.state)) return
  push(entry, {
    type: 'frame_touched',
    payload: {
      frameId,
      ...(details.name ? { name: details.name } : {}),
      ...(details.created ? { created: true } : {}),
    },
  })
  if (entry.run.frameIds.includes(frameId)) return
  entry.run = { ...entry.run, frameIds: [...entry.run.frameIds, frameId] }
  publishRun(entry)
}

/** What a model call consumed: a usage event while the run is open, and the
 *  row's token totals either way (a stopped run still paid for its last
 *  turn). The cost comes from the ledger once the execution is priced
 *  (addCost), so a price-table estimate and a provider's figure never add up
 *  twice. */
export function addUsage(id: string, usage: RunUsagePayload) {
  const entry = entries.get(id)
  if (!entry) return
  if (!isWorkOver(entry.run.state)) push(entry, { type: 'usage', payload: usage })
  entry.run = {
    ...entry.run,
    tokensIn: entry.run.tokensIn + usage.tokensIn,
    tokensOut: entry.run.tokensOut + usage.tokensOut,
  }
  publishRun(entry)
}

/** One execution's priced cost (server/agentRuns.ts), added to the row. */
export function addCost(id: string, costUsd: number) {
  const entry = entries.get(id)
  if (!entry || !(costUsd > 0)) return
  entry.run = { ...entry.run, costUsd: (entry.run.costUsd ?? 0) + costUsd }
  publishRun(entry)
}

/** The runs of a canvas this process holds, newest first. */
export function canvasRuns(canvasId: string, limit = 50): Run[] {
  return [...entries.values()]
    .map((entry) => entry.run)
    .filter((run) => run.canvasId === canvasId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit)
}

/** The runs of a canvas whose latest change is not in the database yet: a
 *  query leaves them out and takes these copies (server/runList.ts). */
export function unsavedRuns(canvasId: string): Run[] {
  return [...entries.values()]
    .filter((entry) => entry.run.canvasId === canvasId && entry.saved !== entry.run)
    .map((entry) => entry.run)
}

/** Runs a room's `init` carries at most; ROOM_REVIEWS_MAX of them may wait for
 *  a review. The rest reads over GET /api/canvases/:id/runs. */
export const ROOM_RUNS_MAX = 50

/** What a room's `init` says of the canvas's runs: the ones at work or
 *  waiting on an answer first, then the newest waiting for a review, then the
 *  newest settled ones. Newest first. */
export function roomRuns(canvasId: string): Run[] {
  const all = canvasRuns(canvasId, Number.MAX_SAFE_INTEGER)
  const active = all.filter((run) => !isWorkOver(run.state))
  const reviews = all.filter((run) => run.state === 'needs_review').slice(0, ROOM_REVIEWS_MAX)
  const settled = all.filter((run) => isSettled(run.state))
  return [...active, ...reviews, ...settled].slice(0, ROOM_RUNS_MAX).sort((a, b) => b.createdAt - a.createdAt)
}

/** A canvas's runs for GET /api/canvases/:id/runs: the live copies first,
 *  then older ones from the database, newest first. */
export async function listRuns(canvasId: string, limit = 50): Promise<Run[]> {
  const held = canvasRuns(canvasId, limit)
  const stored = await runDeps.loadCanvasRuns(canvasId, limit).catch((err: unknown) => {
    console.error('[runs] could not list runs', err)
    return []
  })
  const seen = new Set(held.map((run) => run.id))
  return [...held, ...stored.filter((run) => !seen.has(run.id))]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit)
}

/** The runs of a chat thread, oldest first: its asks, and the cards its plans
 *  queued. From the database but for the ones held here, which are newer. */
export async function threadRuns(canvasId: string, threadId: string): Promise<Run[]> {
  const held = [...entries.values()].map((entry) => entry.run).filter((run) => run.threadId === threadId)
  const stored = await runDeps.loadThreadRuns(canvasId, threadId)
  const newer = new Set(held.map((run) => run.id))
  return [...stored.filter((run) => !newer.has(run.id)), ...held].sort((a, b) => a.createdAt - b.createdAt)
}

/** A run and its events after `after`, at most `limit` of them: what a
 *  client that (re)connects reads before following the room. */
export async function readRun(id: string, after = 0, limit = RUN_PAGE_MAX): Promise<RunPage | undefined> {
  const size = Math.max(1, Math.min(RUN_PAGE_MAX, Math.floor(limit)))
  const from = Math.max(0, Math.floor(after))
  const entry = entries.get(id)
  if (entry) {
    const firstHeld = entry.events[0]?.seq ?? entry.seq + 1
    let events: RunEvent[] = []
    if (from + 1 < firstHeld) {
      /* the start of the story left memory (or predates this process) */
      await entry.writes
      events = await runDeps.loadEvents(id, from, firstHeld, size)
    }
    if (events.length < size) {
      const last = events.at(-1)?.seq ?? from
      events = [...events, ...entry.events.filter((e) => e.seq > last).slice(0, size - events.length)]
    }
    const lastSeq = events.at(-1)?.seq ?? from
    return {
      run: { ...entry.run, frameIds: [...entry.run.frameIds] },
      events,
      ...(lastSeq < entry.seq ? { nextAfter: lastSeq } : {}),
    }
  }
  const run = await runDeps.loadRun(id)
  if (!run) return undefined
  const events = await runDeps.loadEvents(id, from, SEQ_MAX, size + 1)
  const page = events.slice(0, size)
  return { run, events: page, ...(events.length > size ? { nextAfter: page.at(-1)!.seq } : {}) }
}

/** Wait until every write queued so far has landed (tests, shutdown). */
export async function flushRuns(): Promise<void> {
  await Promise.all([...entries.values(), ...forgotten].map((entry) => entry.writes))
}

export interface UnlandedRunWrite {
  table?: string
  error: unknown
}

/** A verified drain of every run this process holds: what the database
 *  refused is written again, kept for another try when it still refuses. */
export async function drainRuns(): Promise<UnlandedRunWrite[]> {
  const failures: UnlandedRunWrite[] = []
  const held = [...new Set([...entries.values(), ...forgotten])]
  await Promise.all(held.map((entry) => entry.writes))
  for (const entry of held) {
    while (entry.refused?.[0]) {
      const event = entry.refused[0]
      try {
        await runDeps.saveEvent(event)
      } catch (err) {
        failures.push({ table: writeTable(err), error: err })
        break
      }
      entry.refused.shift()
    }
    const { run } = entry
    if (entry.saved !== run) {
      try {
        await runDeps.saveRun(run)
        entry.saved = run
      } catch (err) {
        failures.push({ table: writeTable(err), error: err })
      }
    }
    retire(entry)
  }
  return failures
}

/** Runs still at work that a handover must leave alone: a normal stop saves
 *  them and the next start resumes them, but a canvas drain refuses them. */
export function activeRunFailures(): { table: string; error: Error }[] {
  const failures: { table: string; error: Error }[] = []
  for (const entry of entries.values()) {
    if (!isWorkOver(entry.run.state)) {
      failures.push({
        table: 'runs',
        error: new Error(`run ${entry.run.id} is still ${entry.run.state}`),
      })
    }
  }
  return failures
}

/* ---- boot ---- */

export const INTERRUPTED_REASON = 'Interrupted by a server restart. Retry when you are ready.'

/**
 * Reload the runs a person may still act on. A run left `running` that can be
 * resumed stays as it is: its lease runs out and the runner puts it back in
 * the queue as a new attempt (or an outside agent's claim, restored from the
 * row, carries on). One that cannot be resumed fails, after an error event.
 */
export async function hydrateRuns(): Promise<void> {
  const loaded = await runDeps.loadActionable(runDeps.now() - HYDRATE_WINDOW_MS)
  for (const { run, seq } of loaded.reverse()) {
    if (entries.has(run.id)) continue
    entries.set(run.id, { run, events: [], seq, writes: Promise.resolve(), saved: run, pending: 0 })
    indexRun(run)
    if (isWorkOver(run.state)) noteOver(run.id)
  }
  for (const { run } of loaded) {
    if (run.state !== 'running' || isResumable(run)) continue
    emit(run.id, { type: 'error', payload: { reason: INTERRUPTED_REASON, retryable: true } })
    moveRun(run.id, 'failed', { error: INTERRUPTED_REASON })
  }
}

/** The most events of one type list a read returns. */
const TYPED_READ_MAX = 10_000

/**
 * A run's events of some types, oldest first, before `before` (a seq): all of
 * them up to a cap, or the last `last`. From memory when it holds the run's
 * whole story, else from the database once this process's writes landed.
 */
export async function readEventsOfTypes(
  id: string,
  types: readonly RunEvent['type'][],
  range: { before?: number; last?: number } = {},
): Promise<RunEvent[]> {
  const before = Math.min(range.before ?? SEQ_MAX, SEQ_MAX)
  const limit = Math.min(range.last ?? TYPED_READ_MAX, TYPED_READ_MAX)
  const entry = entries.get(id)
  if (entry && (entry.seq === 0 || entry.events[0]?.seq === 1)) {
    const held = entry.events.filter((e) => e.seq < before && types.includes(e.type))
    return range.last ? held.slice(-limit) : held.slice(0, limit)
  }
  await entry?.writes
  return runDeps.loadEventsOfTypes(id, types, before, limit, Boolean(range.last))
}

/** Wait until the writes queued so far for one run have landed: a lease is
 *  taken on a row that exists. */
export async function whenWritten(id: string): Promise<void> {
  await entries.get(id)?.writes
}

/**
 * Everything this process knows of a run is in the database: what was refused
 * is written again first. Throws when it is refused again (`refusal`).
 */
export async function landed(id: string): Promise<void> {
  const entry = entries.get(id)
  if (!entry) return
  const written = entry.writes.then(async () => {
    let lost: WriteLost | undefined
    while (entry.refused?.[0]) {
      try {
        await runDeps.saveEvent(entry.refused[0])
      } catch (err) {
        const error = refusal(err)
        if (!(error instanceof WriteLost)) throw error
        lost = error
      }
      entry.refused.shift()
    }
    const { run } = entry
    if (entry.saved !== run) {
      await runDeps.saveRun(run).catch((err: unknown) => Promise.reject(refusal(err)))
      entry.saved = run
    }
    if (lost) throw lost
  })
  entry.writes = written.catch(() => {})
  await written
}

/**
 * Hold a run this process no longer has in memory, to act on it again: its row
 * and its last seq, read from the database, so the events written here follow
 * the ones already written.
 */
export async function holdRun(id: string): Promise<Run | undefined> {
  const held = entries.get(id)
  if (held) return held.run
  const [run, seq] = await Promise.all([runDeps.loadRun(id), runDeps.loadLastSeq(id)])
  if (!run || entries.has(id)) return entries.get(id)?.run ?? run
  entries.set(id, { run, events: [], seq, writes: Promise.resolve(), saved: run, pending: 0 })
  indexRun(run)
  if (isWorkOver(run.state)) noteOver(id)
  return run
}

/** The ids of every run this process holds. */
export function heldRunIds(): string[] {
  return [...entries.keys()]
}

/** Every run this process holds (tests). */
export function _resetRuns() {
  entries.clear()
  forgotten.clear()
  byTask.clear()
  byChat.clear()
  settledOrder.length = 0
}

/* ---- streamed text ---- */

/** How often streamed model text becomes an event. */
export const TEXT_FLUSH_MS = 100

export interface TextStream {
  push(delta: string): void
  /** emit what is buffered now: before a step, or when the turn ends */
  flush(): void
}

/**
 * Model text as coalesced `text` events: deltas are buffered and emitted
 * about every TEXT_FLUSH_MS, to every run `targets` names at that moment (a
 * resident batch serves one run per card it claimed).
 */
export function textStream(targets: () => readonly string[], interval = TEXT_FLUSH_MS): TextStream {
  let buffer = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (!buffer) return
    const delta = buffer
    buffer = ''
    for (const id of targets()) emit(id, { type: 'text', payload: { delta } })
  }
  return {
    push(delta) {
      if (!delta) return
      buffer += delta
      timer ??= setTimeout(flush, interval)
    },
    flush,
  }
}

/** A run of comments and feedback. A drift card's is a `review` too, but a card
 *  stands behind it. */
export const isReviewRun = (run: Run) => run.kind === 'review' && !run.taskId

/** Every open run this process holds, on any canvas. */
export function allOpenRuns(): Run[] {
  return [...entries.values()].map((entry) => entry.run).filter((run) => isOpen(run.state))
}

/** Open runs of a canvas (the room's `init`). */
export function openRuns(canvasId: string): Run[] {
  return canvasRuns(canvasId, Number.MAX_SAFE_INTEGER).filter((run) => isOpen(run.state))
}
