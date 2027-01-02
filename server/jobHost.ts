import { createHash, timingSafeEqual } from 'node:crypto'
import express, { type Request, type Response, type Router } from 'express'
import type Anthropic from '@anthropic-ai/sdk'
import { CallToolRequestSchema, isJSONRPCRequest } from '@modelcontextprotocol/sdk/types.js'
import { and, eq, inArray, isNull, lt, ne, notInArray, or } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { AgentRunOutcome } from '../shared/agentRuns.ts'
import { roleAllows } from '../shared/canvasRole.ts'
import { canvasRole } from './access.ts'
import * as actions from './actions.ts'
import * as chat from './chatOwner.ts'
import type { CallAnswer, LoopJob } from './agentLoop.ts'
import { isBanned } from './auth.ts'
import { loggable, WriteLost } from './db/failure.ts'
import { db } from './db/index.ts'
import * as persist from './db/persist.ts'
import { agentJobs, runs as runsTable } from './db/schema.ts'
import { asJob, follow, unfollow, writesSealed } from './db/writeLog.ts'
import { env } from './env.ts'
import * as externalRuns from './externalRuns.ts'
import {
  CALL_ID,
  DONE,
  HALT,
  nextSchema,
  progressSchema,
  settleSchema,
  type JobModel,
  type NextAnswer,
  type NextRequest,
  type OpenAnswer,
  type ProgressBatch,
  type SettleRequest,
} from './jobContract.ts'
import {
  claimRun,
  isRepeatable,
  LATER_MS,
  onFeedback,
  openSession,
  reviveSession,
  toolsNamed,
  type SavedSession,
  type Session,
} from './resident.ts'
import { agentRunner } from './residentRunner.ts'
import { getAccount, withFreshToken } from './modelAccounts.ts'
import {
  ModelAccountsUnavailable,
  clearAgentJobsInRust,
  closeAgentJobInRust,
  closeAgentRunJobsInRust,
  closeEndedAgentJobsInRust,
  deleteAgentJobInRust,
  purgeAgentJobsInRust,
  rustOwnsJobs,
  writeAgentJobInRust,
  type AgentJobFields,
} from './rustOwned.ts'
import * as runFrames from './runFrames.ts'
import { serveRunTools, type RunToolAnswer, type RunToolCall } from './runMcp.ts'
import { LEASE_MS, timeoutReason } from './runner.ts'
import { queueDeps } from './runQueue.ts'
import * as runs from './runs.ts'
import { storable } from './storable.ts'
import { store } from './store.ts'
import { dismissWorker } from './workerLink.ts'

/**
 * The web process's side of a run a worker executes (docs/runs.md, Modes):
 * the run's session (server/resident.ts) served over HTTP, for as long as the
 * worker holds the run's lease.
 *
 * What the session holds in memory is written with every answer, so a
 * restarted web process goes on where the last one stood. A request with an
 * id is answered once: sent again, it gets the same answer, and a write that
 * may or may not have gone through is never made a second time.
 *
 * An answer with status 200 says that all of it is in the database (streamed
 * text: at the end of its turn). When the database refused a part, the worker
 * hears 503, and sending the same request again writes that part again, without
 * doing the work twice.
 */

/** Another run of the canvas is at work. */
const BUSY_MS = 2_000
/** How long the row of a closed access is kept, to answer that it is closed. */
const KEEP_CLOSED_MS = 24 * 60 * 60_000
/** How often the old rows are looked for. */
const PURGE_MS = 60 * 60_000
/** What the database refused of a run that is over is written again this often. */
const FINISH_AGAIN_MS = 5_000
/** How a run ends when settling it broke half-way. */
const NOT_SETTLED = 'Diazo hit a snag before finishing. Retry when you are ready.'

type JobRow = typeof agentJobs.$inferSelect

/** The last request with an id, as stored: `answer` once it was given. */
interface LastCall {
  id: string
  answer?: unknown
}

/** What the access row keeps of a run at work. */
interface Stored {
  session: SavedSession
  model: JobModel
  tools: string[]
}

interface Live {
  id: string
  runId: string
  session: Session
  model: JobModel
  /** the tools its loop was given: it may call no other */
  tools: readonly Anthropic.Tool[]
  /** the number of the last progress batch taken */
  progress: number
  /** the last request with an id, as this process found it stored */
  before?: LastCall
  /** the canvas stays loaded until this is called */
  release: () => void
  /** requests are taken one at a time */
  tail: Promise<unknown>
  /** the request with an id under way, or the last one answered */
  asked?: { id: string; answer: Promise<unknown> }
  /** what its work gave, until it is written */
  worked?: { id: string; result: unknown }
  /** the worker's last word was taken: never a second time */
  settled: boolean
  /** when the run ended, or went back to the queue, under its worker */
  left?: number
  /** its session let go: only what it wrote may still have to land */
  released: boolean
  /** what is left to write is tried again then, whether the worker asks or not */
  finishing?: ReturnType<typeof setTimeout>
}

/** No request is worked for it any more. */
const isOver = (job: Live) => job.settled || job.left !== undefined

/** The work of a request failed: asking again changes nothing. */
class WorkFailed extends Error {}

/** The access is closed, or was never given. */
class Refused extends Error {
  constructor(readonly status: 401 | 410) {
    super(status === 401 ? 'unknown job' : 'the run is over')
  }
}

const live = new Map<string, Live>()
/** sessions being brought back after a restart */
const reviving = new Map<string, Promise<Live | undefined>>()
/** requests being answered: a shutdown waits for them */
const serving = new Set<Promise<void>>()
/** opens under way: one asked for twice is one */
const opening = new Map<string, Promise<OpenAnswer>>()
const openingCanvas = new Set<string>()
let draining = false

/* ---- the access rows: Rust writes them when it owns the job host ---- */

async function closeJob(id: string, now = Date.now()): Promise<void> {
  if (rustOwnsJobs()) return closeAgentJobInRust(id, now)
  await db
    .update(agentJobs)
    .set({ endedAt: now, state: null, lastCall: null })
    .where(and(eq(agentJobs.id, id), isNull(agentJobs.endedAt)))
}

async function closeRunJobs(runId: string, exceptId?: string, now = Date.now()): Promise<void> {
  if (rustOwnsJobs()) return closeAgentRunJobsInRust(runId, exceptId, now)
  await db
    .update(agentJobs)
    .set({ endedAt: now, state: null, lastCall: null })
    .where(
      and(
        exceptId ? and(eq(agentJobs.runId, runId), ne(agentJobs.id, exceptId)) : eq(agentJobs.runId, runId),
        isNull(agentJobs.endedAt),
      ),
    )
}

async function closeEndedRunJobs(now = Date.now()): Promise<void> {
  if (rustOwnsJobs()) return closeEndedAgentJobsInRust(now)
  const over = db
    .select({ id: runsTable.id })
    .from(runsTable)
    .where(notInArray(runsTable.state, ['queued', 'running']))
  await db
    .update(agentJobs)
    .set({ endedAt: now, state: null, lastCall: null })
    .where(and(inArray(agentJobs.runId, over), isNull(agentJobs.endedAt)))
}

async function deleteJob(id: string): Promise<void> {
  if (rustOwnsJobs()) return deleteAgentJobInRust(id)
  await db.delete(agentJobs).where(eq(agentJobs.id, id))
}

async function purgeJobs(before: number, createdBefore: number): Promise<void> {
  if (rustOwnsJobs()) return purgeAgentJobsInRust(before, createdBefore)
  await db.delete(agentJobs).where(or(lt(agentJobs.endedAt, before), lt(agentJobs.createdAt, createdBefore)))
}

/* ---- access ---- */

function sameToken(token: string, hash: string): boolean {
  const given = createHash('sha256').update(token).digest()
  const stored = Buffer.from(hash, 'hex')
  return given.length === stored.length && timingSafeEqual(given, stored)
}

/** The access row behind a request: the token is its own, nobody closed it,
 *  and the worker it was given to still holds the run's lease. */
async function authorized(req: Request): Promise<JobRow> {
  const token = req.headers.authorization?.replace(/^Bearer /, '') ?? ''
  const [found] = await db
    .select({ job: agentJobs, leaseOwner: runsTable.leaseOwner, leaseUntil: runsTable.leaseUntil })
    .from(agentJobs)
    .innerJoin(runsTable, eq(runsTable.id, agentJobs.runId))
    .where(eq(agentJobs.id, req.params.id ?? ''))
  if (!found || !sameToken(token, found.job.tokenHash)) throw new Refused(401)
  const { job, leaseOwner, leaseUntil } = found
  if (job.endedAt !== null || leaseOwner !== job.owner || leaseUntil <= Date.now()) throw new Refused(410)
  return job
}

/** Whether the person the run works for may still ask this of the agent. A
 *  run nobody signed in asked for is the canvas's own, as it is inline. */
async function askerMay({ runId, session }: Live): Promise<boolean> {
  const run = runs.getRun(runId)
  const canvas = store.getCanvas(session.canvasId)
  if (!run || !canvas) return false
  const asker = run.owner.userId
  if (!asker) return true
  const need = session.kind === 'chat' || runs.isReviewRun(run) ? 'comment' : 'edit'
  return roleAllows(canvasRole(asker, canvas), need) && !(await isBanned(asker))
}

/** The job a request is for, back in memory if this process just started, as
 *  long as the person it works for may ask it. */
async function jobFor(row: JobRow): Promise<Live> {
  const job = live.get(row.id) ?? (await revive(row))
  if (job && !isOver(job) && !job.session.over()) {
    if (await askerMay(job)) return job
    await refuseAsker(job)
  } else if (job) leave(job)
  else await closeJob(row.id)
  throw new Refused(410)
}

/* ---- open ---- */

function open(row: JobRow): Promise<OpenAnswer> {
  const under = opening.get(row.id)
  if (under) return under
  follow(row.id)
  const answer = (async () => {
    const opened = await openOnce(row)
    /* nothing to work: the access is of no use, and the next try has its own */
    if (opened.status !== 'job' && !live.has(row.id)) await deleteJob(row.id)
    return opened
  })().finally(() => {
    opening.delete(row.id)
    if (!live.has(row.id)) unfollow(row.id)
  })
  opening.set(row.id, answer)
  return answer
}

async function openOnce(row: JobRow): Promise<OpenAnswer> {
  /* asked again: the answer got lost, or this process restarted since */
  const known = live.get(row.id) ?? (await revive(row))
  if (known) return jobAnswer(known)
  const run = runs.getRun(row.runId) ?? (await runs.holdRun(row.runId))
  if (!run || row.state) return { status: 'gone' }
  if (run.state !== 'queued') {
    /* its row still says that it waits: the write that said more was lost */
    await runs.landed(run.id).catch(report)
    return { status: 'gone' }
  }
  const { canvasId } = run
  if (isWorkedOn(canvasId, run.id)) return { status: 'wait', retryMs: BUSY_MS }
  openingCanvas.add(canvasId)
  let release = () => {}
  try {
    await store.load(canvasId)
    release = store.hold(canvasId)
    const claimed = await claimRun(run.id, false)
    if (claimed.status === 'claimed') {
      const session = openSession(claimed.claim)
      const job = track({ row, session, model: claimed.model, tools: [], release })
      release = () => {}
      await closeRunJobs(run.id, row.id)
      return await jobAnswer(job)
    }
    if (claimed.status === 'web-only') {
      const until = Date.now() + LEASE_MS
      const [lease] = await db.select().from(runsTable).where(eq(runsTable.id, run.id))
      if (!lease || !(await queueDeps.handOver(run.id, row.owner, agentRunner.owner, until, Date.now())))
        return { status: 'gone' }
      agentRunner.work(lease)
      return { status: 'kept' }
    }
    if (runs.getRun(run.id)?.state === 'queued') return { status: 'wait', retryMs: LATER_MS }
    await runs.landed(run.id).catch(report)
    return { status: 'gone' }
  } finally {
    openingCanvas.delete(canvasId)
    release()
  }
}

/** One run of the agent at a time on a canvas, as inline sweeps it. */
function isWorkedOn(canvasId: string, runId: string): boolean {
  const mine = new Set(agentRunner.heldRuns())
  return (
    openingCanvas.has(canvasId) ||
    [...live.values()].some((job) => job.session.canvasId === canvasId && isLettingGo(job)) ||
    runs
      .openRuns(canvasId)
      .some(
        (run) =>
          run.id !== runId &&
          run.kind !== 'external' &&
          !externalRuns.holderOf(run.id) &&
          (run.state === 'running' || mine.has(run.id)),
      )
  )
}

/** The call under way when its run ended is given this long: past it, the next
 *  run of the canvas does not wait for it any more. */
const isLettingGo = ({ left, released }: Live) => left !== undefined && !released && Date.now() - left < LEASE_MS

/** The job, prepared from the canvas as it is now. */
async function jobAnswer(job: Live): Promise<OpenAnswer> {
  const { session } = job
  if (isOver(job)) return { status: 'gone' }
  if (!(await askerMay(job))) {
    await refuseAsker(job)
    return { status: 'gone' }
  }
  let prepared: LoopJob
  try {
    await session.attach()
    prepared = await session.prepare()
  } catch (err) {
    if (session.over()) return { status: 'gone' }
    console.error('[jobs] could not prepare a run', loggable(err))
    const message = err instanceof Error ? err.message : String(err)
    await settle(job, { end: 'crashed', turns: 0, summary: '', error: { kind: 'other', message } })
    return { status: 'gone' }
  }
  job.tools = prepared.tools
  await save(job)
  return { status: 'job', job: prepared, model: job.model }
}

/* ---- a run at work ---- */

function track(of: Pick<Live, 'session' | 'model' | 'tools' | 'release'> & { row: JobRow }): Live {
  const { row, session, model, tools, release } = of
  const before = row.lastCall as LastCall | null
  const job: Live = {
    id: row.id,
    runId: row.runId,
    session,
    model,
    tools,
    release,
    progress: row.progress,
    ...(before ? { before } : {}),
    tail: Promise.resolve(),
    settled: false,
    released: false,
  }
  live.set(job.id, job)
  follow(job.id)
  return job
}

/** The session this process does not have: it started after the run did. */
function revive(row: JobRow): Promise<Live | undefined> {
  const under = reviving.get(row.id)
  if (under) return under
  const job = reviveOnce(row).finally(() => reviving.delete(row.id))
  reviving.set(row.id, job)
  return job
}

async function reviveOnce(row: JobRow): Promise<Live | undefined> {
  const stored = row.state as Stored | null
  if (!stored) return undefined
  const run = await runs.catchUp(row.runId)
  if (!run) return undefined
  await store.load(run.canvasId)
  const release = store.hold(run.canvasId)
  const session = await reviveSession(run, stored.session)
  if (!session) {
    /* the process before this one may have died in the middle of settling it */
    await runFrames.runFrameRecords(run.id)
    actions.endLikeItsWork(run.id)
    release()
    return undefined
  }
  const job = track({ row, session, model: stored.model, tools: toolsNamed(stored.tools), release })
  try {
    await session.attach()
  } catch (err) {
    /* asked again, it is brought back from the start */
    live.delete(job.id)
    session.close()
    release()
    throw err
  }
  console.log(`[jobs] run ${run.id} goes on after a restart`)
  return job
}

/** The session is done with the canvas. `outcome`: how the run ended, when the
 *  session did not settle it. */
function letGo(job: Live, outcome?: AgentRunOutcome) {
  job.released = true
  job.session.close(outcome)
  job.release()
  /* what waited for this one to end */
  onFeedback(job.session.canvasId)
}

/** The run ended, or went back to the queue, under its worker, which is
 *  refused from here on. The call under way ends first: what it still writes
 *  is part of what the run did, and a review shows it. */
function leave(job: Live) {
  if (isOver(job)) return
  job.left = Date.now()
  /* read now: a stopped run may be retried before the call under way ends */
  const outcome = runs.getRun(job.runId)?.state === 'stopped' ? 'stopped' : 'failed'
  void queue(job, async () => {
    letGo(job, outcome)
    await finish(job)
  }).catch(report)
}

/** The last of a run that is over: all of it is in the database, and its access
 *  is closed. Tried again until then, for a worker that does not ask again. */
async function finish(job: Live): Promise<void> {
  try {
    await landed(job).catch((err: unknown) => {
      if (!(err instanceof WriteLost)) throw err
      console.error(`[jobs] a part of run ${job.runId} is lost:`, loggable(err))
    })
    await closeJob(job.id)
  } catch (err) {
    job.finishing ??= setTimeout(() => {
      delete job.finishing
      queue(job, () => finish(job)).catch(report)
    }, FINISH_AGAIN_MS).unref()
    throw err
  }
  clearTimeout(job.finishing)
  live.delete(job.id)
  unfollow(job.id)
}

/** Close what nobody closed: the run ended while this process was down or
 *  starting, and its worker is gone too. Then delete the rows nobody can use:
 *  closed for a day, or given longer ago than that and any run may take (its
 *  worker died before it opened it). */
async function purge(): Promise<void> {
  /* the runs this start ended are in the database first */
  await runs.flushRuns()
  const now = Date.now()
  await closeEndedRunJobs(now)
  const before = now - KEEP_CLOSED_MS
  await purgeJobs(before, before - env.DOOP_RUN_TIMEOUT_MS)
}

async function write(job: Live, fields: Partial<typeof agentJobs.$inferInsert>): Promise<void> {
  if (rustOwnsJobs()) {
    const patch: AgentJobFields = {}
    if ('state' in fields) patch.state = fields.state
    if ('lastCall' in fields) patch.lastCall = fields.lastCall
    if (typeof fields.progress === 'number') patch.progress = fields.progress
    await writeAgentJobInRust(job.id, patch)
    return
  }
  await db
    .update(agentJobs)
    .set(fields)
    .where(and(eq(agentJobs.id, job.id), isNull(agentJobs.endedAt)))
}

/** Write what the job did, then its session as it stands and the request that
 *  brought it there. */
async function save(job: Live, lastCall?: LastCall): Promise<void> {
  const state: Stored = {
    session: job.session.save(),
    model: job.model,
    tools: job.tools.map((tool) => tool.name),
  }
  await landed(job)
  await write(job, { state: storable(state), ...(lastCall ? { lastCall: storable(lastCall) } : {}) })
}

/** What the job did so far is in the database: the frames, every row, the run's
 *  events and records. Throws when it is not, and may be called again; what can
 *  never be written is a `WriteLost`. */
async function landed({ id, session: { canvasId, runIds } }: Live): Promise<void> {
  const parts = await Promise.allSettled([
    persist.landed(id, canvasId, (frameId) => store.getFrame(frameId)),
    runFrames.landed(runIds),
    ...runIds.map(runs.landed),
  ])
  const refused = parts.flatMap((part) => (part.status === 'rejected' ? [part.reason as unknown] : []))
  if (refused.length) throw refused.find((err) => !(err instanceof WriteLost)) ?? refused[0]
}

function queue<T>(job: Live, work: () => Promise<T>): Promise<T> {
  const next = job.tail.then(work)
  job.tail = next.catch(() => {})
  return next
}

interface Once<T> {
  /** its work may be done again when a restart cut it off */
  rerun: boolean
  /** its answer is stored, to be given again after a restart */
  keep: boolean
  work: () => Promise<T>
  /** the answer when a restart cut off work that may not be done again */
  cut?: () => T
}

/** Do the work of a request with an id once, however often it is sent. */
function once<T>(job: Live, id: string, { rerun, keep, work, cut }: Once<T>): Promise<T> {
  if (job.asked?.id === id) return job.asked.answer as Promise<T>
  const answer = queue(job, async () => {
    if (isOver(job)) throw new Refused(410)
    if (job.worked?.id !== id) {
      const { before } = job
      if (before?.id === id && 'answer' in before) return before.answer as T
      const result = before?.id === id && !rerun && cut ? cut() : await makeCall(job, id, rerun, work)
      job.worked = { id, result }
    }
    const result = job.worked.result as T
    /* answered once all of it is stored: the worker never has to wonder */
    await save(job, keep ? { id, answer: result } : { id })
    return result
  })
  job.asked = { id, answer }
  /* it could not be written: the same request, sent again, tries that again */
  answer.catch(() => {
    if (job.asked?.answer === answer) delete job.asked
  })
  return answer
}

async function makeCall<T>(job: Live, id: string, rerun: boolean, work: () => Promise<T>): Promise<T> {
  /* said before it is done: a process that finds this without an answer knows
     the work may have gone through */
  if (!rerun) await write(job, { lastCall: { id } })
  try {
    return await work()
  } catch (err) {
    console.error(`[jobs] a request of run ${job.runId} failed`, loggable(err))
    throw new WorkFailed(err instanceof Error ? err.message : String(err))
  }
}

/* ---- the requests ---- */

async function callTool(job: Live, id: string, name: string, input: unknown): Promise<CallAnswer> {
  const { session } = job
  /* a chat session refuses what it does not offer itself, and says what to do
     instead (resident.ts, execChatTool) */
  if (session.kind !== 'chat' && !job.tools.some((tool) => tool.name === name)) return notOffered(id, name)
  const repeatable = isRepeatable(name)
  return once<CallAnswer>(job, id, {
    rerun: repeatable,
    keep: !repeatable,
    work: () => session.call({ type: 'tool_use', id, name, input }),
    cut: () => {
      const detail = 'Cut off by a restart: it may already be done.'
      for (const runId of session.runIds)
        runs.emit(runId, { type: 'step_end', payload: { stepId: id, tool: name, ok: false, detail } })
      return {
        result: {
          type: 'tool_result',
          tool_use_id: id,
          content: `The server restarted while ${name} was running, so it may or may not have been applied. Look at the canvas before you do it again.`,
          is_error: true,
        },
      }
    },
  })
}

const notOffered = (id: string, name: string): CallAnswer => ({
  result: { type: 'tool_result', tool_use_id: id, content: `unknown tool ${name}`, is_error: true },
})

function progress(job: Live, { n, events }: ProgressBatch): Promise<void> {
  return queue(job, async () => {
    if (isOver(job)) throw new Refused(410)
    if (n > job.progress) {
      /* counted before it is told: a batch is never told twice */
      await write(job, { progress: n })
      job.progress = n
      for (const event of events) {
        if (event.type === 'text') job.session.text(event.text)
        else if (event.type === 'interrupted') job.session.interrupted(event.attempt)
        else await job.session.turn({ content: [], ...(event.usage ? { usage: event.usage } : {}) })
      }
    }
    /* the end of a turn: its words and what it cost are stored */
    if (events.some((event) => event.type === 'turn')) await save(job)
  })
}

function next(job: Live, { id, ...pause }: NextRequest): Promise<NextAnswer> {
  return once<NextAnswer>(job, id, {
    rerun: true,
    keep: true,
    work: async () => {
      const nudge = await job.session.next(pause)
      return nudge === undefined ? {} : { nudge }
    },
  })
}

/** The last word on a run. Sent again after it was taken, it only writes what
 *  the database refused, or finds the access closed: the run is settled. */
async function settle(job: Live, request: SettleRequest): Promise<void> {
  if (request.end === 'timeout') return fail(job, timeoutReason(request.afterMs))
  await queue(job, async () => {
    if (!job.settled) {
      if (isOver(job) || job.session.over()) throw new Refused(410)
      job.settled = true
      try {
        await job.session.settle(request)
      } catch (err) {
        /* it may have told a part already, and would tell it twice */
        console.error(`[jobs] run ${job.runId} could not be settled`, loggable(err))
        await chat.failLostRun(job.runId, NOT_SETTLED)
      }
      letGo(job)
    }
    await finish(job)
  })
}

/** End the run at once, failed, whatever its worker is waiting for. */
async function fail(job: Live, reason: string): Promise<void> {
  await chat.failLostRun(job.runId, reason)
  leave(job)
  await runs.landed(job.runId)
}

/** The person the run works for may not ask this any more. */
function refuseAsker(job: Live): Promise<void> {
  const name = runs.getRun(job.runId)?.owner.name || 'The person who asked'
  return fail(job, `${name} no longer has access to this canvas.`)
}

/* ---- the routes ---- */

function refuse(res: Response, err: unknown) {
  if (res.headersSent) return
  if (err instanceof Refused) res.status(err.status).json({ error: err.message })
  else if (err instanceof WorkFailed || err instanceof WriteLost) res.status(500).json({ error: err.message })
  else {
    /* the database, most likely: the worker asks again */
    console.error('[jobs] could not answer a worker', loggable(err))
    res.status(503).json({ error: 'try again' })
  }
}

type Handler = (req: Request, res: Response) => Promise<void>

/** Answer a worker, unless this process is on its way out. */
function route(handler: Handler) {
  return (req: Request, res: Response) => {
    if (draining || writesSealed()) {
      res.status(503).json({ error: 'restarting, try again' })
      return
    }
    req.body = storable<unknown>(req.body)
    const request = asJob(req.params.id ?? '', () => handler(req, res))
      .catch((err: unknown) => refuse(res, err))
      .finally(() => serving.delete(request))
    serving.add(request)
  }
}

export function agentJobsRouter(): Router {
  const router = express.Router()
  router.post(
    '/:id/open',
    route(async (req, res) => {
      res.json(await open(await authorized(req)))
    }),
  )
  router.post(
    '/:id/refresh-chatgpt',
    route(async (req, res) => {
      const job = await jobFor(await authorized(req))
      const payer = job.model.payerId
      if (!payer) throw new Refused(410)
      try {
        const account = await getAccount(payer, 'chatgpt')
        if (!account?.enabled) throw new Error('the connected account changed — reconnect it')
        await withFreshToken(account)
        res.json({ result: null })
      } catch (error) {
        if (error instanceof ModelAccountsUnavailable) throw error
        res.json({ error: { message: 'The ChatGPT connection could not be refreshed. Reconnect it in Settings.' } })
      }
    }),
  )
  router.all(
    '/:id/mcp',
    route(async (req, res) => {
      const job = await jobFor(await authorized(req))
      if (Array.isArray(req.body)) return void res.status(400).json({ error: 'one request at a time' })
      const answerTo = async ({ name, input, meta }: RunToolCall): Promise<RunToolAnswer> => {
        const given = meta[CALL_ID]
        const id = typeof given === 'string' && given ? given.slice(0, 200) : nanoid()
        const { result, halt, done } = await callTool(job, id, name, input)
        return { result, meta: { ...(halt ? { [HALT]: halt } : {}), ...(done ? { [DONE]: true } : {}) } }
      }
      /* the call is made before MCP answers it: what stops it here (the
         database, a run that is over) is then an HTTP status, like everywhere */
      const call = isJSONRPCRequest(req.body) ? CallToolRequestSchema.safeParse(req.body) : undefined
      const { name = '', arguments: input = {}, _meta: meta = {} } = call?.data?.params ?? {}
      const answer = call?.success ? await answerTo({ name, input, meta }) : undefined
      await serveRunTools(req, res, job.tools, (asked) => (answer ? Promise.resolve(answer) : answerTo(asked)), {
        json: true,
      })
    }),
  )
  router.post(
    '/:id/progress',
    route(async (req, res) => {
      const batch = progressSchema.safeParse(req.body)
      if (!batch.success) return void res.status(400).json({ error: 'not a progress batch' })
      await progress(await jobFor(await authorized(req)), batch.data)
      res.json({})
    }),
  )
  router.post(
    '/:id/next',
    route(async (req, res) => {
      const pause = nextSchema.safeParse(req.body)
      if (!pause.success) return void res.status(400).json({ error: 'not a pause' })
      res.json(await next(await jobFor(await authorized(req)), pause.data))
    }),
  )
  router.post(
    '/:id/settle',
    route(async (req, res) => {
      const outcome = settleSchema.safeParse(req.body)
      if (!outcome.success) return void res.status(400).json({ error: 'not an outcome' })
      const row = await authorized(req)
      const known = live.get(row.id)
      await settle(known?.settled ? known : await jobFor(row), outcome.data)
      res.json({})
    }),
  )
  return router
}

/* ---- this process ---- */

const report = (err: unknown) => console.error('[jobs] the database refused a write', loggable(err))

/** Follow the runs: one that ends or goes back to the queue under its worker
 *  (a person stopped it, its lease ran out) closes the access to it. */
export function followJobs(): () => void {
  purge().catch(report)
  const purging = setInterval(() => void purge().catch(report), PURGE_MS)
  purging.unref()
  const unfollowRuns = runs.onRunMoved((run, from) => {
    if (from !== 'running') return
    const job = [...live.values()].find((entry) => entry.runId === run.id && entry.left === undefined)
    if (job?.settled) return
    if (job) leave(job)
    dismissWorker(run.id)
    closeRunJobs(run.id).catch(report)
  })
  return () => {
    clearInterval(purging)
    unfollowRuns()
  }
}

/** Inline, no worker has access to anything: whatever separate mode left goes. */
export async function forgetJobs(): Promise<void> {
  if (rustOwnsJobs()) return clearAgentJobsInRust()
  await db.delete(agentJobs)
}

/** Shutting down: the requests under way are answered, the others are told to
 *  come back, and every run at work is left where the next process finds it. */
export async function drainJobs(graceMs: number): Promise<void> {
  draining = true
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.allSettled([...serving]),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs))),
  ])
  clearTimeout(timer)
  await Promise.allSettled([...live.values()].map((job) => (isOver(job) ? landed(job) : save(job))))
}

/** Runs workers execute now, for /healthz. */
export const liveJobs = () => [...live.values()].filter((job) => !isOver(job)).length
