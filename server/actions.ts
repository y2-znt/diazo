import type { LibraryInfo } from '../shared/library.ts'
import type { ResolvedMentions } from '../shared/personMentions.ts'
import { nanoid } from 'nanoid'
import { MAX_DECISION_CHARS } from '../shared/designDecisions.ts'
import { prepareChunk, prepareFrameHtml, referencesComponent } from './components.ts'
import { COMPONENT_ATTR, type ComponentDef, type ComponentIssue } from '../shared/components.ts'
import { maxPages, PageLimitError, store } from './store.ts'
import { env } from './env.ts'
import { logCanvasActivityInRust, writeCanvasDecisionInRust } from './rustOwned.ts'
import * as persist from './db/persist.ts'
import * as runLifecycle from './runLifecycle.ts'
import * as externalRuns from './externalRuns.ts'
import * as runFrames from './runFrames.ts'
import {
  allOpenRuns,
  emit as emitRunEvent,
  getRun,
  isResumable,
  isReviewRun,
  moveRun,
  onRunForgotten,
  runForChat,
  runForTask,
  setRunEffort,
  setRunRoute,
} from './runs.ts'
import * as thumbs from './thumbs.ts'
import { colorFor } from '../shared/types.ts'
import type { StackWrite } from '../shared/frameStack.ts'
import {
  DEFAULT_ROLE_ID,
  mentionedRole,
  normalizePipeline,
  roleByAgentName,
  roleById,
  roleName,
} from '../shared/agents.ts'
import { MAX_ATTACHMENTS, type AskContext, type AskDesign } from '../shared/askContext.ts'
import { canvasPages, framePageId } from '../shared/pages.ts'
import { isWorkOver, toRunEffort, type Run, type RunKind } from '../shared/runs.ts'
import { routeAllows, routeNames, sameRoute, type CardRoute, type CardRouteChoice } from '../shared/cardRoute.ts'
import {
  applyCompositionOps,
  newComposition,
  type Composition,
  type CompositionBody,
  type CompositionOp,
} from '../shared/motion.ts'
import { dropRenderJobs } from './motionJobs.ts'
import { FRAME_COMMENT_SELECTOR, isCanvasComment, type CommentAnchorInput } from '../shared/comments.ts'
import {
  INTENT_OF_COLOR,
  isMark,
  type MarkComment,
  type MarkInk,
  type MarkIntent,
  type MarkRef,
  type MarkTarget,
  type Review,
} from '../shared/reviewInk.ts'
import { isElementId } from '../shared/elementId.ts'
import {
  approvalCategory,
  changesRequestedStatus,
  DEFAULT_FRAME_STATUSES,
  findFrameStatus,
  frameStatusOf,
  isApproved,
  isReopened,
  isSignOff,
  readyForReviewStatus,
  statusRecord,
  statusView,
  type FrameStatus,
  type FrameStatusView,
} from '../shared/frameStatuses.ts'
import { frameStatusesOf } from './frameStatusLists.ts'
import {
  MAX_SKILL_CHARS,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILLS,
  SKILL_NAME_RE,
  invokedSkills,
  skillSlug,
  type CanvasSkill,
} from '../shared/skills.ts'
import { parseRunnerPick, runnerKey, type RunnerPick } from '../shared/agentRunner.ts'
import { hasElementId, stampElementId } from './elementIds.ts'
import { decodeEscapedHtml, looksEscapedHtml, repairEscapedHtml } from './escapedHtml.ts'
import { fontsForCanvas } from './fonts.ts'
import { withFontFaces } from '../shared/fonts.ts'
import { withWebFontLinks } from '../shared/webFonts.ts'
import {
  MAX_TOKENS,
  MAX_TOKEN_DESCRIPTION,
  MAX_TOKEN_THEMES,
  aliasOf,
  isThemeName,
  isTokenName,
  isTokenType,
  normalizeTokenName,
  normalizeTokenValue,
  renameThemeAttrs,
  resolveToken,
  usesToken,
  withTokenBlock,
  type DesignToken,
  type TokenEdit,
  type TokenResult,
  type TokenType,
} from '../shared/designTokens.ts'
import { emitCanvasEvent } from './events.ts'
import {
  CHAT_LOG_CAP,
  MAX_CHAT_TEXT_CHARS,
  chatPlanCardTitle,
  chatThreadId,
  cleanPlanReferences,
  isOpenPlan,
} from '../shared/chat.ts'
import type {
  Actor,
  Canvas,
  CanvasGuide,
  ActorKind,
  ActivityItem,
  AgentTask,
  CardScope,
  ChatMessage,
  ChatPlan,
  DesignDecision,
  ElementComment,
  Frame,
  FrameVersion,
  GuidelineDoc,
  MemoryProposal,
  MemoryReference,
  RepoCardKind,
  RepoCardPayload,
  DriftCardPayload,
  RepoScreenRef,
  ServerMessage,
  TaskFeedback,
} from '../shared/types.ts'

/**
 * Mutations shared by the REST API and the MCP tools. Every mutation
 * appends to the canvas activity log and broadcasts to the ws room.
 */

type Broadcast = (canvasId: string, msg: ServerMessage, excludeClientId?: string) => void
type AgentTouch = (
  canvasId: string,
  agentName: string,
  frameId?: string | null,
  status?: string | null,
  owner?: string,
) => void

/* lazy because the resident depends on this module; single-flight because of
   two import() calls made at once, a test that replaces the resident only
   reaches the first: the second runs the real one */
let resident: Promise<typeof import('./resident.ts')> | undefined
const loadResident = () => (resident ??= import('./resident.ts'))

/** This canvas has work for the resident agent. */
export function wakeAgent(canvasId: string) {
  loadResident()
    .then((r) => r.onFeedback(canvasId))
    .catch(() => {})
}

/** A card or an ask of this canvas stopped: the resident drops a turn nobody waits for. */
function tellCardStopped(canvasId: string) {
  loadResident()
    .then((r) => r.onCardStopped(canvasId))
    .catch(() => {})
}

let broadcast: Broadcast = () => {}
let agentTouch: AgentTouch = () => {}

export function wire(b: Broadcast, t: AgentTouch) {
  broadcast = b
  /* every sign of life also keeps a claimed card with its agent */
  agentTouch = (canvasId, agentName, ...rest) => {
    externalRuns.seen(canvasId, agentName)
    t(canvasId, agentName, ...rest)
  }
}

const activityLog = new Map<string, ActivityItem[]>() // canvasId -> items (newest first)

/** Fill the log maps from the database at boot. */
export function hydrateLogs(data: {
  tasks: Map<string, AgentTask[]>
  feedback: Map<string, TaskFeedback[]>
  comments: Map<string, ElementComment[]>
  chat?: Map<string, ChatMessage[]>
  activity: Map<string, ActivityItem[]>
  decisions: Map<string, DesignDecision[]>
  proposals: Map<string, MemoryProposal[]>
  reviews?: Map<string, Review[]>
}) {
  for (const [canvasId, list] of data.reviews ?? []) reviewLog.set(canvasId, list)
  for (const [canvasId, list] of data.tasks) taskLog.set(canvasId, list)
  for (const [canvasId, list] of data.feedback) feedbackLog.set(canvasId, list)
  for (const [canvasId, list] of data.comments) commentLog.set(canvasId, list)
  for (const [canvasId, list] of data.chat ?? []) {
    chatLog.set(canvasId, list)
    for (const m of list) chatById.set(m.id, m)
  }
  for (const [canvasId, list] of data.activity) activityLog.set(canvasId, list)
  for (const [canvasId, list] of data.decisions) decisionLog.set(canvasId, list)
  for (const [canvasId, list] of data.proposals) proposalLog.set(canvasId, list)
  failInterruptedWork()
}

/** A card or an ask whose run was running when the process stopped, and can
 *  start over: the runner resumes it once its lease runs out, or the outside
 *  agent that claimed it carries on (server/runner.ts, externalRuns.ts). */
function resumes(run: Run | undefined): boolean {
  return run?.state === 'running' && isResumable(run)
}

export interface InterruptedFeedbackWrite {
  canvasId: string
  id: string
  failedAt: number
  failureReason: string
}

let interruptedFeedbackWrites: InterruptedFeedbackWrite[] = []

export function takeInterruptedFeedbackWrites(): InterruptedFeedbackWrite[] {
  const writes = interruptedFeedbackWrites
  interruptedFeedbackWrites = []
  return writes
}

export interface InterruptedTaskWrite {
  canvasId: string
  id: string
  endedAt?: number
  failedAt?: number
  failureReason?: string
}

let interruptedTaskWrites: InterruptedTaskWrite[] = []

export function takeInterruptedTaskWrites(): InterruptedTaskWrite[] {
  const writes = interruptedTaskWrites
  interruptedTaskWrites = []
  return writes
}

/** Work that was mid-flight when the process last died (deploy, crash,
 *  dev restart) and that nothing will resume: at boot it becomes a visible,
 *  retryable failure instead of sitting "in progress" forever. A card or an
 *  ask with a resumable run waits for the runner instead. */
function failInterruptedWork() {
  const reason = 'Interrupted by a server restart. Retry when you are ready.'
  const now = Date.now()
  for (const [canvasId, list] of taskLog) {
    for (const t of list) {
      if (t.endedAt || t.failedAt || !t.agentName) continue
      if (t.queuedBy && (resumes(runForTask(t.id)) || cardWaits(t))) continue
      if (t.queuedBy) {
        /* a claimed card whose run died — retryable */
        t.failedAt = now
        t.failureReason = reason
        runLifecycle.interrupted({ taskId: t.id }, reason)
      } else {
        /* a live status row from the dead process — just close it out */
        t.endedAt = now
      }
      if (env.CANVAS_OWNER === 'rust') {
        interruptedTaskWrites.push({
          canvasId,
          id: t.id,
          ...(t.endedAt !== undefined ? { endedAt: t.endedAt } : {}),
          ...(t.failedAt !== undefined ? { failedAt: t.failedAt } : {}),
          ...(t.failureReason !== undefined ? { failureReason: t.failureReason } : {}),
        })
      } else {
        persist.saveTask(canvasId, t)
      }
    }
  }
  for (const [canvasId, list] of feedbackLog) {
    for (const f of list) {
      if (f.deliveredAt && !f.completedAt && !f.failedAt) {
        f.failedAt = now
        f.failureReason = reason
        if (env.CANVAS_OWNER === 'rust') {
          interruptedFeedbackWrites.push({ canvasId, id: f.id, failedAt: now, failureReason: reason })
        } else {
          persist.saveFeedback(f)
        }
      }
    }
  }
  for (const [, list] of commentLog) {
    for (const c of list) {
      if (c.claimedBy && !c.resolvedAt && !c.failedAt) {
        c.failedAt = now
        c.failureReason = reason
        persist.saveComment(c)
      }
    }
  }
  for (const [, list] of chatLog) {
    for (const m of list) {
      if (m.claimedBy && !m.answeredAt && !m.failedAt && !resumes(runForChat(m.id))) {
        m.failedAt = now
        m.failureReason = reason
        runLifecycle.interrupted({ chatMessageId: m.id }, reason)
        persist.saveChatMessage(m)
      }
    }
  }
}

export function getActivity(canvasId: string): ActivityItem[] {
  return activityLog.get(canvasId) ?? []
}

function logActivity(canvasId: string, actor: Actor, message: string, frameId?: string) {
  const item: ActivityItem = {
    id: nanoid(8),
    actorName: actor.name,
    actorKind: actor.kind,
    actorColor: actor.color,
    message,
    frameId,
    at: Date.now(),
    ...(actor.runId ? { runId: actor.runId } : {}),
  }
  const list = activityLog.get(canvasId) ?? []
  list.unshift(item)
  if (list.length > 100) list.length = 100
  activityLog.set(canvasId, list)
  if (env.CANVAS_OWNER === 'rust') {
    void logCanvasActivityInRust(canvasId, item).catch((error: unknown) => {
      console.error('[canvas] activity not saved in Rust:', error instanceof Error ? error.message : error)
    })
    return
  }
  persist.saveActivity(canvasId, item)
  broadcast(canvasId, { type: 'activity', item })
}

export function resolveActor(
  raw: { name?: string; kind?: string; clientId?: string; owner?: string } | undefined,
): Actor {
  const kind = raw?.kind === 'agent' ? 'agent' : raw?.kind === 'user' ? 'user' : 'agent'
  const name = raw?.name?.trim() || (kind === 'agent' ? 'AI Agent' : 'Anonymous')
  return { name, kind, color: colorFor(name), clientId: raw?.clientId, owner: raw?.owner }
}

function touch(canvasId: string, actor: Actor, frameId?: string | null) {
  if (actor.kind === 'agent') agentTouch(canvasId, actor.name, frameId, undefined, actor.owner)
}

/** Refresh an agent's presence without changing its frame or status. A model
 *  turn can stay silent longer than the presence TTL, and expiry fails the
 *  run's claimed cards as "disconnected" — resident runs beat this on a timer
 *  for as long as they are actually alive. */
export function heartbeatAgent(canvasId: string, actor: Actor) {
  touch(canvasId, actor)
}

/** The frame an agent works on, before its first write there; null at the
 *  start of its work, so the frame its last run ended on is let go. */
export function agentOnFrame(canvasId: string, actor: Actor, frameId: string | null) {
  touch(canvasId, actor, frameId)
}

/** Same agent identity = same name. (Owner-scoping deferred until MCP auth.) */
function sameAgent(t: { agentName: string }, actor: Actor): boolean {
  return t.agentName === actor.name
}

/* ------------------------------------------------------------------ */
/* Agent routing: a board card carries an ordered pipeline of roles and */
/* is only ever visible to the role at its current stage. Feedback and  */
/* element comments carry a target agent instead. Untargeted work stays */
/* open to anyone — that's what outside MCP agents pick up.             */
/* ------------------------------------------------------------------ */

/** The pipeline of a card, tolerating cards queued before pipelines existed. */
export function pipelineOf(task: AgentTask): string[] {
  return task.pipeline?.length ? task.pipeline : [DEFAULT_ROLE_ID]
}

/** The agent whose turn it is on this card. */
function stageAgent(task: AgentTask): string {
  const pipeline = pipelineOf(task)
  return roleName(pipeline[Math.min(task.stage ?? 0, pipeline.length - 1)])
}

/** The card waits for a resident agent: queued, taken by nobody, not paused,
 *  and not left for an outside agent (shared/cardRoute.ts). Everything that
 *  picks the resident's cards goes through here. */
function waitsForResident(card: AgentTask): boolean {
  return Boolean(card.queuedBy) && !card.agentName && !card.failedAt && !card.endedAt && !card.route
}

/** Distinct resident agents with work waiting, in the order work arrived. */
export function pendingWorkAgents(canvasId: string): string[] {
  const names: string[] = []
  const add = (name: string) => {
    if (!names.includes(name)) names.push(name)
  }
  /* oldest first so a queue is worked in the order humans filled it */
  for (const card of [...(taskLog.get(canvasId) ?? [])].reverse()) {
    if (waitsForResident(card)) add(stageAgent(card))
  }
  for (const f of [...(feedbackLog.get(canvasId) ?? [])].reverse()) {
    if (!f.deliveredAt && !f.failedAt) add(f.targetAgent ?? roleName(DEFAULT_ROLE_ID))
  }
  for (const c of [...(commentLog.get(canvasId) ?? [])].reverse()) {
    if (c.forAgent && !c.claimedBy && !c.failedAt && !c.resolvedAt) add(c.targetAgent ?? roleName(DEFAULT_ROLE_ID))
  }
  for (const m of [...(chatLog.get(canvasId) ?? [])].reverse()) {
    if (m.forAgent && !m.claimedBy && !m.failedAt && !m.answeredAt) add(m.targetAgent ?? roleName(DEFAULT_ROLE_ID))
  }
  return names
}

/** The review runs separate mode opened, waiting for a worker. */
const queuedReviews = () => allOpenRuns().filter((run) => isReviewRun(run) && run.state === 'queued')

/** A card, a chat ask or a review run of this canvas waits for the resident. An
 *  ask from before runs existed is left alone: nobody is waiting on it any more. */
export function hasQueuedWork(canvasId: string): boolean {
  return (
    (taskLog.get(canvasId) ?? []).some(waitsForResident) ||
    queuedReviews().some((run) => run.canvasId === canvasId) ||
    (chatLog.get(canvasId) ?? []).some((m) => m.forAgent && !m.claimedBy && runForChat(m.id)?.state === 'queued')
  )
}

/** The canvases to pick work up on after a restart. */
export function canvasesWithQueuedWork(): string[] {
  const reviewed = queuedReviews().map((run) => run.canvasId)
  return [...new Set([...taskLog.keys(), ...chatLog.keys(), ...reviewed])].filter(hasQueuedWork)
}

/** The oldest claimable item's requester and the connection it asked for. */
export interface NextWork {
  /** '' when the item predates per-user attribution */
  payer: string
  /** the card's pick; absent (and `key` '') for work on the Settings default */
  runner?: RunnerPick
  /** `payer` and the pick together: what one run claims, and what a sweep skips */
  key: string
  /** the oldest item is a chat ask: the run takes the chat's tool loop and
   *  claims only chat messages, never cards/comments/feedback */
  chat?: boolean
  /** the oldest item is an ask that draws, by id: the design loop works it
   *  alone, on its own thread */
  design?: string
}

export function workKey(payer: string, runner: RunnerPick | undefined): string {
  return `${payer}\n${runnerKey(runner)}`
}

/** Feedback runs on what the task it answers ran on, so a reply to a card
 *  sent to the Claude Plan stays on the Claude Plan. The pick is kept on the
 *  feedback itself; the task history is only asked for feedback left before
 *  that, while its task is still there. */
function feedbackRunner(f: TaskFeedback): RunnerPick | undefined {
  return f.runner ?? (taskLog.get(f.canvasId) ?? []).find((t) => t.id === f.taskId)?.runner
}

/**
 * Who pays for the next run, and on what: the account behind the OLDEST piece
 * of work this agent can claim, and the connection that work asked for. A run
 * bills exactly one person and calls one model, so the queue is worked one
 * requester and one connection at a time rather than sweeping several
 * people's work into a single model call on whichever account happened to
 * be found first.
 *
 * `payer` is '' when the oldest item predates per-user attribution (the
 * caller falls back to the canvas owner); the result is undefined when
 * nothing is claimable. `skip` holds work keys already found to have no
 * usable model this sweep, so one stalled requester never blocks everyone
 * behind them.
 */
export function nextWork(canvasId: string, agentName: string, skip?: ReadonlySet<string>): NextWork | undefined {
  return oldestWork(canvasId, agentName, (work) => !!skip?.has(work.key))
}

/** The oldest claimable work the predicate does not pass over. */
function oldestWork(canvasId: string, agentName: string, passOver: (work: NextWork) => boolean): NextWork | undefined {
  let oldest: { at: number; work: NextWork } | undefined
  const consider = (
    at: number,
    userId: string | undefined,
    runner: RunnerPick | undefined,
    ask: Pick<NextWork, 'chat' | 'design'> = {},
  ) => {
    const payer = userId ?? ''
    const key = workKey(payer, runner)
    if (passOver({ payer, key })) return
    if (!oldest || at < oldest.at) oldest = { at, work: { payer, ...(runner ? { runner } : {}), key, ...ask } }
  }
  for (const card of taskLog.get(canvasId) ?? []) {
    if (waitsForResident(card) && stageAgent(card) === agentName) {
      consider(card.startedAt, card.queuedByUserId, card.runner)
    }
  }
  for (const c of commentLog.get(canvasId) ?? []) {
    if (
      c.forAgent &&
      !c.claimedBy &&
      !c.failedAt &&
      !c.resolvedAt &&
      (c.targetAgent ?? roleName(DEFAULT_ROLE_ID)) === agentName
    ) {
      consider(c.at, c.fromUserId, undefined)
    }
  }
  for (const f of feedbackLog.get(canvasId) ?? []) {
    if (!f.deliveredAt && !f.failedAt && (!f.targetAgent || f.targetAgent === agentName)) {
      consider(f.at, f.fromUserId, feedbackRunner(f))
    }
  }
  for (const m of chatLog.get(canvasId) ?? []) {
    if (
      m.forAgent &&
      !m.claimedBy &&
      !m.failedAt &&
      !m.answeredAt &&
      (m.targetAgent ?? roleName(DEFAULT_ROLE_ID)) === agentName
    ) {
      consider(m.at, m.fromUserId, m.runner, m.design ? { design: m.id } : { chat: true })
    }
  }
  return oldest?.work
}

/** Who has comments or feedback waiting for this agent: '' for what predates
 *  per-user attribution. */
export function reviewers(canvasId: string, agentName: string): string[] {
  const waiting = [...openCommentsFor(canvasId, agentName), ...openFeedbackFor(canvasId, agentName)]
  return [...new Set(waiting.map(({ fromUserId }) => fromUserId ?? ''))]
}

/** A person's oldest comment or feedback waiting for this agent, with what a
 *  run for them on its connection would take: separate mode opens their review
 *  run before a worker picks it up. */
export function nextReview(
  canvasId: string,
  agentName: string,
  userId: string,
): (Pick<NextWork, 'payer' | 'runner'> & { comments: ElementComment[]; feedback: TaskFeedback[] }) | undefined {
  const comments = openCommentsFor(canvasId, agentName, userId)
  const feedback = openFeedbackFor(canvasId, agentName, userId)
  /* newest first, both of them */
  const comment = comments.at(-1)
  const reply = feedback.at(-1)
  const first = reply && (!comment || reply.at < comment.at) ? reply : comment
  if (!first) return undefined
  const runner = first === reply ? feedbackRunner(reply) : undefined
  return {
    payer: userId,
    ...(runner ? { runner } : {}),
    comments: openCommentsFor(canvasId, agentName, userId, runnerKey(runner)),
    feedback: openFeedbackFor(canvasId, agentName, userId, runnerKey(runner)),
  }
}

/** The requester behind the oldest work, for callers that bill but do not
 *  run; `skip` holds requesters (not work keys) who cannot pay. */
export function nextWorkPayer(canvasId: string, agentName: string, skip?: ReadonlySet<string>): string | undefined {
  return oldestWork(canvasId, agentName, (work) => !!skip?.has(work.payer))?.payer
}

/* ------------------------------------------------------------------ */
/* Agent tasks: every set_status becomes a task entry, so the client   */
/* can show a per-agent history of work (à la Cursor's agent panel),   */
/* not just the current status. A new status completes the previous.   */
/* ------------------------------------------------------------------ */

const taskLog = new Map<string, AgentTask[]>() // canvasId -> tasks (newest first)

export function getTasks(canvasId: string): AgentTask[] {
  return taskLog.get(canvasId) ?? []
}

/** Which canvas a task lives on — routes that take a bare task id resolve it
 *  here so the canvas access check can run before mutating. */
export function taskCanvasId(taskId: string): string | undefined {
  for (const [canvasId, list] of taskLog) if (list.some((t) => t.id === taskId)) return canvasId
  return undefined
}

/** Agent announces what it is working on right now (empty string clears it). */
export function setAgentStatus(canvasId: string, actor: Actor, status: string) {
  const clean = status.trim()
  agentTouch(canvasId, actor.name, undefined, clean || null, actor.owner)

  const list = taskLog.get(canvasId) ?? []
  /* board cards stay open until explicitly completed — a status change
     narrates work ON a card, it doesn't end it */
  const open = list.find((t) => sameAgent(t, actor) && !t.endedAt && !t.queuedBy)
  if (open?.status === clean) return // same status re-posted: nothing new
  const runStartedAt = open ? (open.runStartedAt ?? open.startedAt) : undefined
  if (open) {
    open.endedAt = Date.now()
    persist.saveTask(canvasId, open)
    broadcast(canvasId, { type: 'task', task: open })
  }
  if (clean) {
    const task: AgentTask = {
      id: nanoid(8),
      agentName: actor.name,
      owner: actor.owner,
      color: actor.color,
      status: clean,
      startedAt: Date.now(),
      ...(runStartedAt ? { runStartedAt } : {}),
    }
    list.unshift(task)
    taskLog.set(canvasId, trimTaskLog(list))
    persist.saveTask(canvasId, task)
    broadcast(canvasId, { type: 'task', task })
    logActivity(canvasId, actor, `is working on: ${clean}`)
  }
}

/* ------------------------------------------------------------------ */
/* Task feedback: humans reply to a task in the UI; the text is        */
/* delivered to the agent inside its NEXT MCP tool result (MCP is      */
/* pull-based — the result-nudge layer is our channel into the agent). */
/* ------------------------------------------------------------------ */

const feedbackLog = new Map<string, TaskFeedback[]>() // canvasId -> entries (newest first)

export function getFeedback(canvasId: string): TaskFeedback[] {
  return feedbackLog.get(canvasId) ?? []
}

/** Look a feedback entry up by id (it carries its canvasId) for access checks. */
export function findFeedback(feedbackId: string): TaskFeedback | undefined {
  for (const list of feedbackLog.values()) {
    const fb = list.find((f) => f.id === feedbackId)
    if (fb) return fb
  }
  return undefined
}

export function addTaskFeedback(
  taskId: string,
  from: string,
  text: string,
  fromUserId?: string,
): TaskFeedback | undefined {
  const clean = text.trim()
  if (!clean) return undefined
  for (const [canvasId, tasks] of taskLog) {
    const task = tasks.find((t) => t.id === taskId)
    if (!task) continue
    /* a reply goes back to the agent whose work it is about — unless that was
       an outside agent, in which case it stays open to whoever shows up */
    const target = roleByAgentName(task.agentName)?.name
    const fb: TaskFeedback = {
      id: nanoid(8),
      taskId,
      canvasId,
      agentName: task.agentName,
      ...(target ? { targetAgent: target } : {}),
      from,
      ...(fromUserId ? { fromUserId } : {}),
      ...(task.runner ? { runner: task.runner } : {}),
      text: clean,
      at: Date.now(),
    }
    const list = feedbackLog.get(canvasId) ?? []
    list.unshift(fb)
    if (list.length > 100) list.length = 100
    feedbackLog.set(canvasId, list)
    persist.saveFeedback(fb)
    broadcast(canvasId, { type: 'feedback', feedback: fb })
    /* resident Doop agent picks feedback up instantly (no-op without an API
       key) */
    wakeAgent(canvasId)
    logActivity(
      canvasId,
      resolveActor({ name: from, kind: 'user' }),
      `left feedback on ${task.agentName}’s task: “${clean}”`,
    )
    return fb
  }
  return undefined
}

/** The feedback takeFeedbackFor would claim, left unclaimed: what read-only
 *  tools mention without assigning anything. */
export function openFeedbackFor(canvasId: string, agentName: string, payer?: string, runner?: string): TaskFeedback[] {
  return (feedbackLog.get(canvasId) ?? []).filter(
    (f) =>
      !f.deliveredAt &&
      !f.failedAt &&
      (!f.targetAgent || f.targetAgent === agentName) &&
      (payer === undefined || (f.fromUserId ?? '') === payer) &&
      (runner === undefined || runnerKey(feedbackRunner(f)) === runner),
  )
}

/** Open feedback this agent may take: everything addressed to it, plus
 *  untargeted feedback — that part stays a canvas-level queue where the first
 *  identified agent call wins. `runner` (a `runnerKey`) narrows the claim to
 *  one connection, since a run calls one model. */
export function takeFeedbackFor(canvasId: string, agentName: string, payer?: string, runner?: string): TaskFeedback[] {
  const pending = openFeedbackFor(canvasId, agentName, payer, runner)
  for (const f of pending) {
    f.deliveredAt = Date.now()
    f.claimedBy = agentName
    persist.saveFeedback(f)
    broadcast(canvasId, { type: 'feedback', feedback: f }) // clients flip the entry to "picked up"
  }
  return pending
}

export function failTaskFeedback(feedbackId: string, reason: string): TaskFeedback | undefined {
  for (const [canvasId, list] of feedbackLog) {
    const feedback = list.find((f) => f.id === feedbackId)
    if (!feedback) continue
    feedback.failedAt = Date.now()
    feedback.failureReason = reason
    persist.saveFeedback(feedback)
    broadcast(canvasId, { type: 'feedback', feedback })
    return feedback
  }
  return undefined
}

export function completeTaskFeedback(feedbackId: string): TaskFeedback | undefined {
  for (const [canvasId, list] of feedbackLog) {
    const feedback = list.find((f) => f.id === feedbackId)
    if (!feedback) continue
    feedback.completedAt = Date.now()
    delete feedback.failedAt
    delete feedback.failureReason
    persist.saveFeedback(feedback)
    broadcast(canvasId, { type: 'feedback', feedback })
    /* addressed feedback is a settled design decision — capture it into Memory */
    captureDecision(canvasId, {
      text: feedback.text,
      source: 'feedback',
      from: feedback.from,
      agentName: feedback.claimedBy,
    })
    return feedback
  }
  return undefined
}

export function retryTaskFeedback(feedbackId: string, by: string): TaskFeedback | undefined {
  for (const [canvasId, list] of feedbackLog) {
    const feedback = list.find((f) => f.id === feedbackId)
    if (!feedback) continue
    if (!feedback.failedAt) return feedback
    delete feedback.deliveredAt
    delete feedback.claimedBy
    delete feedback.completedAt
    delete feedback.failedAt
    delete feedback.failureReason
    persist.saveFeedback(feedback)
    broadcast(canvasId, { type: 'feedback', feedback })
    logActivity(canvasId, resolveActor({ name: by, kind: 'user' }), 'retried agent feedback')
    wakeAgent(canvasId)
    return feedback
  }
  return undefined
}

/* ------------------------------------------------------------------ */
/* Comments: pinned to a specific element inside a frame, or to a      */
/* point on the canvas. Comments mentioning @Doop are routed to the    */
/* resident agent; the rest are notes for the humans in the room.      */
/* ------------------------------------------------------------------ */

const commentLog = new Map<string, ElementComment[]>() // canvasId -> entries (newest first)
const chatLog = new Map<string, ChatMessage[]>() // canvasId -> messages (newest first)
const chatById = new Map<string, ChatMessage>() // message id -> the row, across canvases

export function getComments(canvasId: string): ElementComment[] {
  return commentLog.get(canvasId) ?? []
}

/** Look a comment up by id (it carries its canvasId) for access checks. */
export function findComment(commentId: string): ElementComment | undefined {
  for (const list of commentLog.values()) {
    const c = list.find((x) => x.id === commentId)
    if (c) return c
  }
  return undefined
}

/** Where a new comment sits: on an element inside a frame (by its
 *  `data-doop-id`), on a frame as a whole at a design point, or at a world
 *  point on one page of the canvas. */
type CommentAnchor =
  | {
      frame: Frame
      elementId?: string
      snippet: string
      point?: { x: number; y: number }
      elementOrigin?: { x: number; y: number }
    }
  | { pageId: string; x: number; y: number; timeStart?: number; timeEnd?: number }

/** What a client knows about the element it is pointing at: the positional
 *  path the live document answered with, the id the element already wears if
 *  any, an excerpt, and the design point of the click. */
export interface FrameAnchorInput {
  selector?: unknown
  elementId?: unknown
  snippet?: unknown
  x?: unknown
  y?: unknown
  elementOrigin?: unknown
}

export const MAX_ELEMENT_SELECTOR_CHARS = 1_000

/* Stamps that are in a frame's HTML in memory but not yet known to be on
   disk, per frame: the write that carries them, while one is out. An id is
   handed out only once its frame write has landed, whichever request made
   it and whether or not that first write failed. */
const unsavedStamps = new Map<string, { ids: Set<string>; write?: Promise<void> }>()

/** Resolves true once `id` is in a stored copy of the frame: at once for an
 *  id that was never pending, else after the write that carries it (a write
 *  already out is waited for; one that failed is retried once by this
 *  caller). False when the frame is gone or the write fails. */
async function stampSaved(frameId: string, id: string): Promise<boolean> {
  let tried = false
  for (;;) {
    const pending = unsavedStamps.get(frameId)
    if (!pending?.ids.has(id)) return true
    if (pending.write) {
      await pending.write
      continue
    }
    const frame = store.getFrame(frameId)
    if (tried || !frame) return false
    tried = true
    /* the row is taken from the frame as it is now: every stamp so far goes in */
    const carried = new Set(pending.ids)
    const write: Promise<void> = persist
      .saveFrameNow(frame)
      .then(
        () => {
          /* deleted while the write was out: the write must not bring it back */
          if (!store.getFrame(frameId)) persist.deleteFrame(frame.canvasId, frameId)
          for (const stamp of carried) pending.ids.delete(stamp)
          if (!pending.ids.size && unsavedStamps.get(frameId) === pending) unsavedStamps.delete(frameId)
        },
        (err: unknown) => {
          console.error(`[comments] element id stamp on frame ${frameId} not written:`, err)
        },
      )
      .finally(() => {
        if (pending.write === write) pending.write = undefined
      })
    pending.write = write
  }
}

/** Land a batch of `data-doop-id` stamps on a frame: the annotated HTML goes
 *  in (sign-off stands, no design-history version), every fresh id is tracked
 *  until the write that carries it is on disk, and the room sees the frame
 *  once. Callers hand the ids out only after this returns, so a link is never
 *  ahead of its stamp. Undefined when the frame is gone or the write fails. */
export async function commitElementStamps(
  frame: Frame,
  html: string,
  ids: readonly string[],
  by: string,
  kind: ActorKind = 'user',
): Promise<Frame | undefined> {
  const next = store.updateFrame(frame.id, { html }, by, { annotation: true })
  if (!next) return undefined
  const pending = unsavedStamps.get(frame.id) ?? { ids: new Set<string>() }
  for (const id of ids) pending.ids.add(id)
  unsavedStamps.set(frame.id, pending)
  for (const id of ids) {
    /* the first stampSaved writes the frame carrying every pending id; the
       rest see their id already carried and return at once */
    if (!(await stampSaved(frame.id, id))) return undefined
  }
  /* deleted meanwhile: an update now would put it back on every screen */
  if (!store.getFrame(frame.id)) return undefined
  broadcast(next.canvasId, { type: 'frame:updated', frame: next, actor: resolveActor({ name: by, kind }) })
  return next
}

/** Make the element a positional selector names addressable by id: the id
 *  it already carries, or a fresh `data-doop-id` written into the frame's
 *  HTML as an annotation (sign-off stands, no design-history version, no
 *  activity line). Whatever names the id (a comment, a copied link) is
 *  written after this returns, so the frame carrying it is on disk first.
 *  Undefined when the frame is gone, is being streamed into, the selector
 *  does not resolve in the stored HTML, or the stamp cannot be written (it
 *  then stays in memory, unnamed, and goes to disk with a later save). */
export async function ensureElementId(
  frameId: string,
  selector: string,
  by: string,
  /** the live element's excerpt, when known: the stamp is refused if the
   *  saved element at that path is not the one the client saw */
  like?: string,
): Promise<{ id: string; frame: Frame } | undefined> {
  const frame = store.getFrame(frameId)
  if (!frame || isFrameStreaming(frameId)) return undefined
  const stamped = stampElementId(frame.html, selector.slice(0, MAX_ELEMENT_SELECTOR_CHARS), { like })
  if (!stamped) return undefined
  if (stamped.html === frame.html) {
    if (!(await stampSaved(frameId, stamped.id))) return undefined
    /* the frame may have been deleted while the write was awaited */
    const current = store.getFrame(frameId)
    return current ? { id: stamped.id, frame: current } : undefined
  }
  const next = await commitElementStamps(frame, stamped.html, [stamped.id], by)
  return next ? { id: stamped.id, frame: next } : undefined
}

/** An anchor inside a frame, as a client sent it. An element is kept by the
 *  id it carries, else stamped from the positional selector; when neither
 *  works (the element came from a script, or the frame is mid-stream) the
 *  comment lands on the frame at the point instead, so it is never lost. A
 *  client that sends no point (older apps) still gets a frame comment, one
 *  that is listed without a pin. */
async function frameAnchor(frame: Frame, input: FrameAnchorInput, by: string): Promise<CommentAnchor> {
  const point =
    Number.isFinite(input.x) && Number.isFinite(input.y) ? { x: Number(input.x), y: Number(input.y) } : undefined
  const origin = input.elementOrigin
  const elementOrigin =
    point &&
    origin &&
    typeof origin === 'object' &&
    'x' in origin &&
    'y' in origin &&
    Number.isFinite(origin.x) &&
    Number.isFinite(origin.y)
      ? { x: Number(origin.x), y: Number(origin.y) }
      : undefined
  const placement = { ...(point ? { point } : {}), ...(elementOrigin ? { elementOrigin } : {}) }
  const snippet = String(input.snippet ?? '').slice(0, 400)
  const selector = String(input.selector ?? '').trim()
  const onElement = selector !== '' && selector !== FRAME_COMMENT_SELECTOR
  if (
    isElementId(input.elementId) &&
    hasElementId(frame.html, input.elementId) &&
    (await stampSaved(frame.id, input.elementId))
  ) {
    return { frame, elementId: input.elementId, snippet, ...placement }
  }
  if (onElement) {
    const stamped = await ensureElementId(frame.id, selector, by, snippet || undefined)
    if (stamped) return { frame: stamped.frame, elementId: stamped.id, snippet, ...placement }
  }
  return { frame, snippet: '', ...(point ? { point } : {}) }
}

export async function addElementComment(
  frameId: string,
  input: FrameAnchorInput & { text: string; mentions?: ResolvedMentions },
  from: string,
  fromUserId?: string,
  kind: ActorKind = 'user',
): Promise<ElementComment | undefined> {
  const frame = store.getFrame(frameId)
  if (!frame || !input.text.trim()) return undefined
  const anchor = await frameAnchor(frame, input, from)
  /* a frame deleted while its element was being stamped takes no comment */
  if (!store.getFrame(frameId)) return undefined
  return postComment(frame.canvasId, anchor, input.text, from, fromUserId, kind, undefined, input.mentions)
}

/** The anchor as it is written onto a comment; what the anchor does not
 *  carry is absent, so a moved comment sheds its old frame, element or page. */
function anchorFields(
  anchor: CommentAnchor,
): Pick<
  ElementComment,
  'frameId' | 'elementId' | 'snippet' | 'pageId' | 'x' | 'y' | 'elementOrigin' | 'timeStart' | 'timeEnd'
> {
  if ('frame' in anchor) {
    return {
      frameId: anchor.frame.id,
      ...(anchor.elementId ? { elementId: anchor.elementId } : {}),
      snippet: anchor.snippet,
      ...anchor.point,
      ...(anchor.elementOrigin ? { elementOrigin: anchor.elementOrigin } : {}),
    }
  }
  return {
    snippet: '',
    pageId: anchor.pageId,
    x: anchor.x,
    y: anchor.y,
    ...(anchor.timeStart !== undefined ? { timeStart: anchor.timeStart } : {}),
    ...(anchor.timeEnd !== undefined ? { timeEnd: anchor.timeEnd } : {}),
  }
}

/** Comments anchored by a positional CSS path before element ids existed:
 *  stamp each element and keep the comment on it. Runs once after boot, frame
 *  by frame: every stamp for a frame is written and awaited before the
 *  comments naming those ids are, so a crash in between leaves selectors to
 *  retry, never a comment pointing at an id no frame carries. A path that no
 *  longer resolves spends its selector and leaves a lost anchor (frame and
 *  snippet, no pin): HTML only drifts further, so retrying it would not help.
 *  A malformed selector, a frame that will not parse or a failed write is
 *  logged and left for the next boot; one bad row never stops the others.
 *  The comments are in memory and displayed throughout; pins appear as the
 *  stamps land, with the frames broadcast to anyone already in the room. */
export async function backfillElementIds(
  legacy: Map<string, string>,
): Promise<{ stamped: number; lost: number; failed: number }> {
  const byFrame = new Map<string, Array<{ comment: ElementComment; selector: string }>>()
  for (const [commentId, selector] of legacy) {
    const comment = findComment(commentId)
    if (!comment?.frameId || !store.getFrame(comment.frameId)) continue
    const list = byFrame.get(comment.frameId) ?? []
    list.push({ comment, selector })
    byFrame.set(comment.frameId, list)
  }
  const counts = { stamped: 0, lost: 0, failed: 0 }
  for (const [frameId, rows] of byFrame) {
    const found: Array<{ comment: ElementComment; id: string }> = []
    const lost: ElementComment[] = []
    /* one frame's canvas at a time; the idle sweep gives it back afterwards */
    let html = (await store.loadFrame(frameId))?.html
    if (html === undefined) continue
    for (const { comment, selector } of rows) {
      try {
        const result = stampElementId(html, selector)
        if (result) {
          html = result.html
          found.push({ comment, id: result.id })
        } else lost.push(comment)
      } catch (err) {
        counts.failed++
        console.error(`[comments] element id backfill: comment ${comment.id} on frame ${frameId}:`, err)
      }
    }
    try {
      const frame = store.getFrame(frameId)
      if (frame && html !== frame.html) {
        const next = store.updateFrame(frameId, { html }, frame.updatedBy, { annotation: true })
        if (!next) continue
        await persist.saveFrameNow(next)
        broadcast(next.canvasId, {
          type: 'frame:updated',
          frame: next,
          actor: resolveActor({ name: next.updatedBy, kind: 'user' }),
        })
      }
      for (const { comment, id } of found) {
        if (reanchored(comment)) continue
        comment.elementId = id
        await persist.saveCommentNow(comment)
        broadcast(comment.canvasId, { type: 'comment', comment })
        counts.stamped++
      }
      for (const comment of lost) {
        if (reanchored(comment)) continue
        await persist.saveCommentNow(comment)
        counts.lost++
      }
    } catch (err) {
      counts.failed += found.length + lost.length
      console.error(`[comments] element id backfill: frame ${frameId} not written, left for the next boot:`, err)
    }
  }
  return counts
}

/* a thread moved while the backfill awaited a write: the move replaced the
   comment in the log and saved its new anchor (spending the selector), so
   the object the backfill holds is stale and writing it would undo the move */
function reanchored(comment: ElementComment): boolean {
  return findComment(comment.id) !== comment
}

/** Re-pin a thread where its root pin was dropped: on an element, on a
 *  frame as a whole or on the canvas, on any frame of the same canvas. The
 *  root and its replies move together, since replies inherit the anchor.
 *  Undefined when the comment, the frame or the page is not there. */
export async function moveComment(
  commentId: string,
  input: CommentAnchorInput,
  by: string,
): Promise<ElementComment | undefined> {
  const found = findComment(commentId)
  if (!found) return undefined
  const root = found.parentId ? findComment(found.parentId) : found
  if (!root) return undefined
  const canvas = store.getCanvas(root.canvasId)
  if (!canvas) return undefined
  let anchor: CommentAnchor
  if ('frameId' in input) {
    const frame = store.getFrame(input.frameId)
    if (!frame || frame.canvasId !== root.canvasId) return undefined
    anchor = await frameAnchor(frame, input, by)
    if (!store.getFrame(frame.id)) return undefined
  } else {
    if (!canvasPages(canvas).some((page) => page.id === input.pageId)) return undefined
    anchor = { pageId: input.pageId, x: input.x, y: input.y }
  }
  const fields = anchorFields(anchor)
  const list = commentLog.get(root.canvasId) ?? []
  let moved = root
  list.forEach((c, i) => {
    if (c.id !== root.id && c.parentId !== root.id) return
    const {
      frameId: _frameId,
      elementId: _elementId,
      elementOrigin: _elementOrigin,
      pageId: _pageId,
      x: _x,
      y: _y,
      ...rest
    } = c
    const next: ElementComment = { ...rest, ...fields }
    list[i] = next
    if (c.id === root.id) moved = next
    persist.saveComment(next)
    broadcast(root.canvasId, { type: 'comment', comment: next })
  })
  const frame = 'frame' in anchor ? anchor.frame : undefined
  logActivity(
    root.canvasId,
    resolveActor({ name: by, kind: 'user' }),
    frame ? `moved a comment to “${frame.name}”` : 'moved a comment onto the canvas',
    frame?.id,
  )
  return moved
}

/** A comment pinned to a point on the canvas (world coordinates on one of
 *  its pages) rather than to an element — a note about the layout, a gap
 *  between frames, or a spot where something should go. */
export function addCanvasComment(
  canvasId: string,
  input: {
    pageId: string
    x: number
    y: number
    text: string
    timeStart?: number
    timeEnd?: number
    mentions?: ResolvedMentions
  },
  from: string,
  fromUserId?: string,
): ElementComment | undefined {
  const canvas = store.getCanvas(canvasId)
  if (!canvas || !canvasPages(canvas).some((page) => page.id === input.pageId)) return undefined
  if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) return undefined
  /* a scene-time anchor is sane only as a range inside the composition */
  const comp = store.getComposition(canvasId, input.pageId)
  if (input.timeStart !== undefined || input.timeEnd !== undefined) {
    const { timeStart: s, timeEnd: e } = input
    if (
      typeof s !== 'number' ||
      typeof e !== 'number' ||
      !Number.isFinite(s) ||
      !Number.isFinite(e) ||
      !(s >= 0) ||
      !(e > s) ||
      !comp ||
      e > comp.duration
    )
      return undefined
  }
  return postComment(
    canvasId,
    {
      pageId: input.pageId,
      x: input.x,
      y: input.y,
      ...(input.timeStart !== undefined ? { timeStart: input.timeStart } : {}),
      ...(input.timeEnd !== undefined ? { timeEnd: input.timeEnd } : {}),
    },
    input.text,
    from,
    fromUserId,
    'user',
    undefined,
    input.mentions,
  )
}

/** Reply inside a thread: the reply inherits the root comment's anchor (its
 *  element, or its point on the canvas) so an @mention in it gives the agent
 *  the same anchor the conversation is about. */
export function replyToComment(
  commentId: string,
  text: string,
  from: string,
  fromUserId?: string,
  kind: ActorKind = 'user',
  mentions?: ResolvedMentions,
): ElementComment | undefined {
  const open = openThread(commentId)
  if (!open) return undefined
  const anchor = replyAnchor(open)
  if (!anchor) return undefined
  return postComment(open.root.canvasId, anchor, text, from, fromUserId, kind, open.root.id, mentions)
}

function replyAnchor({ root, frame }: { root: ElementComment; frame?: Frame }): CommentAnchor | undefined {
  if (frame) {
    const point = root.x !== undefined && root.y !== undefined ? { point: { x: root.x, y: root.y } } : {}
    return {
      frame,
      ...(root.elementId ? { elementId: root.elementId } : {}),
      snippet: root.snippet,
      ...point,
      ...(root.elementOrigin ? { elementOrigin: root.elementOrigin } : {}),
    }
  }
  return isCanvasComment(root) ? { pageId: root.pageId, x: root.x, y: root.y } : undefined
}

/** The root a reply to this comment would land under, with its frame when
 *  it is an element comment (a canvas comment has none), or undefined when
 *  the thread is resolved or its frame is gone — checked before any metering
 *  so a rejected reply never costs a resident task. */
export function openThread(commentId: string): { root: ElementComment; frame?: Frame } | undefined {
  const parent = findComment(commentId)
  if (!parent) return undefined
  const root = parent.parentId ? findComment(parent.parentId) : parent
  if (!root || root.resolvedAt) return undefined
  if (isCanvasComment(root)) return { root }
  const frame = root.frameId ? store.getFrame(root.frameId) : undefined
  if (!frame) return undefined
  return { root, frame }
}

function postComment(
  canvasId: string,
  anchor: CommentAnchor,
  text: string,
  from: string,
  fromUserId?: string,
  kind: ActorKind = 'user',
  parentId?: string,
  /** the people the text @mentions, read by the caller (server/canvasPeople.ts) */
  mentions?: ResolvedMentions,
): ElementComment | undefined {
  const clean = text.trim()
  if (!clean) return undefined
  /* @Diazo, @brand, @a11y… — whichever resident agent is mentioned picks it
     up; a person's name (`@Brand Smith`) is not an agent's */
  const mentioned = mentionedRole(mentions?.roleText ?? clean)
  const list = commentLog.get(canvasId) ?? []
  /* strictly increasing per canvas: thread order is reconstructed from `at`
     after a restart, so two messages must never share a timestamp */
  const at = Math.max(Date.now(), (list[0]?.at ?? 0) + 1)
  const frame = 'frame' in anchor ? anchor.frame : undefined
  /* a reply in a mark's thread belongs to its review, so it stays in memory as long as the review */
  const reviewId = parentId ? findComment(parentId)?.reviewId : undefined
  const comment: ElementComment = {
    id: nanoid(8),
    canvasId,
    ...anchorFields(anchor),
    from,
    ...(fromUserId ? { fromUserId } : {}),
    text: clean,
    at,
    ...(mentioned ? { forAgent: true, targetAgent: mentioned.name } : {}),
    ...(parentId ? { parentId } : {}),
    ...(reviewId ? { reviewId } : {}),
  }
  list.unshift(comment)
  trimCommentLog(list)
  commentLog.set(canvasId, list)
  persist.saveComment(comment)
  broadcast(canvasId, { type: 'comment', comment })
  const excerpt = clean.length > 80 ? clean.slice(0, 77) + '…' : clean
  const where = frame ? `in “${frame.name}”` : 'on the canvas'
  logActivity(
    canvasId,
    resolveActor({ name: from, kind }),
    parentId
      ? `replied to a comment ${where}: “${excerpt}”`
      : frame
        ? `commented on an element in “${frame.name}”: “${excerpt}”`
        : `commented on the canvas: “${excerpt}”`,
    frame?.id,
  )
  if (comment.forAgent) {
    /* @Doop mention: the resident agent picks it up instantly (no-op without
       an API key) */
    wakeAgent(canvasId)
  }
  emitCanvasEvent(canvasId, {
    type: parentId ? 'comment.replied' : 'comment.created',
    comment,
    frame,
    actorKind: kind,
    ...(mentions?.ids.length ? { mentions: mentions.ids } : {}),
  })
  return comment
}

/** The whole conversation a comment belongs to, oldest first. */
export function commentThread(comment: ElementComment): ElementComment[] {
  const rootId = comment.parentId ?? comment.id
  /* the log is newest-first; reverse before the (stable) sort so replies
     posted within the same millisecond keep their arrival order */
  return [...(commentLog.get(comment.canvasId) ?? [])]
    .reverse()
    .filter((c) => c.id === rootId || c.parentId === rootId)
    .sort((a, b) => a.at - b.at)
}

/** Open comments @mentioning this agent, newest first. A comment carries no
 *  pick, so it is claimed only by a run on the Settings default (`runner` ''
 *  or unset). */
function openCommentsFor(canvasId: string, agentName: string, payer?: string, runner?: string): ElementComment[] {
  if (runner) return []
  return (commentLog.get(canvasId) ?? []).filter(
    (c) =>
      c.forAgent &&
      !c.claimedBy &&
      !c.failedAt &&
      !c.resolvedAt &&
      (c.targetAgent ?? roleName(DEFAULT_ROLE_ID)) === agentName &&
      (payer === undefined || (c.fromUserId ?? '') === payer),
  )
}

/** The open comments (openCommentsFor), claimed by the agent. */
export function takeAgentCommentsFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
): ElementComment[] {
  const pending = openCommentsFor(canvasId, agentName, payer, runner)
  for (const c of pending) {
    c.claimedBy = agentName
    c.claimedAt = Date.now()
    persist.saveComment(c)
    broadcast(canvasId, { type: 'comment', comment: c }) // pins flip to "Diazo is on it"
  }
  return pending
}

export function failComment(commentId: string, reason: string): ElementComment | undefined {
  for (const [canvasId, list] of commentLog) {
    const comment = list.find((c) => c.id === commentId)
    if (!comment || comment.resolvedAt) continue
    comment.failedAt = Date.now()
    comment.failureReason = reason
    persist.saveComment(comment)
    broadcast(canvasId, { type: 'comment', comment })
    return comment
  }
  return undefined
}

export function retryComment(commentId: string, by: string): ElementComment | undefined {
  for (const [canvasId, list] of commentLog) {
    const comment = list.find((c) => c.id === commentId)
    if (!comment || comment.resolvedAt) continue
    if (!comment.failedAt) return comment
    delete comment.claimedBy
    delete comment.claimedAt
    delete comment.failedAt
    delete comment.failureReason
    persist.saveComment(comment)
    broadcast(canvasId, { type: 'comment', comment })
    logActivity(canvasId, resolveActor({ name: by, kind: 'user' }), 'retried a comment', comment.frameId)
    wakeAgent(canvasId)
    return comment
  }
  return undefined
}

/**
 * The agent answered a request with a question: the request is handed back
 * to the person as an ordinary open thread (no claim, no agent status), so
 * their answer — an @mention reply — queues fresh work with the whole
 * conversation, and nothing is resolved behind their back.
 */
export function handBackComment(commentId: string, by: string): ElementComment | undefined {
  for (const [canvasId, list] of commentLog) {
    const comment = list.find((c) => c.id === commentId)
    if (!comment || comment.resolvedAt) continue
    delete comment.claimedBy
    delete comment.claimedAt
    delete comment.failedAt
    delete comment.failureReason
    delete comment.forAgent
    delete comment.targetAgent
    persist.saveComment(comment)
    broadcast(canvasId, { type: 'comment', comment })
    logActivity(canvasId, resolveActor({ name: by, kind: 'agent' }), 'asked a question in a comment', comment.frameId)
    return comment
  }
  return undefined
}

/** Resolve a thread. `statusBy` is who a frame status move the review loop
 *  makes is attributed to (the person, and the agent working for them); by
 *  default the resolver by name. */
export function resolveComment(commentId: string, by: string, statusBy?: StatusBy): ElementComment | undefined {
  for (const [canvasId, list] of commentLog) {
    const c = list.find((x) => x.id === commentId)
    if (!c) continue
    if (c.resolvedAt) return c
    /* resolving the root closes its whole thread: an open reply under a
       resolved pin would be invisible yet still queued for an agent */
    const closing = c.parentId ? [c] : list.filter((x) => x.id === c.id || (x.parentId === c.id && !x.resolvedAt))
    for (const item of closing) {
      item.resolvedBy = by
      item.resolvedAt = Date.now()
      persist.saveComment(item)
      broadcast(canvasId, { type: 'comment', comment: item })
      /* a resolved @agent comment was an instruction that got carried out —
         capture it as a decision (plain human-to-human notes are not; nor
         is a mark with no note, whose words are its ink) */
      if (item.forAgent && item.text.trim()) {
        captureDecision(canvasId, {
          text: item.text,
          source: 'comment',
          frameId: item.frameId,
          from: item.from,
          agentName: item.claimedBy ?? (by !== item.from ? by : undefined),
        })
      }
    }
    emitCanvasEvent(canvasId, {
      type: 'comment.resolved',
      comment: c,
      frame: c.frameId ? store.getFrame(c.frameId) : undefined,
      by,
    })
    if (isMark(c)) {
      settleReview(c.reviewId)
      settleMarkedFrame(c, statusBy ?? { user: { id: '', name: by } })
    }
    return c
  }
  return undefined
}

/* ------------------------------------------------------------------ */
/* Review Ink (shared/reviewInk.ts): a mark is a root comment with ink, */
/* pinned to the canvas at its badge. Marks are drafts in their        */
/* author's review until it is sent; sending hands every mark to the   */
/* agents (forAgent) and get_review serves them.                       */
/* ------------------------------------------------------------------ */

const reviewLog = new Map<string, Review[]>() // canvasId -> reviews (newest first)

/** The newest comments stay in memory, plus every comment of a review not
 *  yet done: a long conversation must never push an open mark out. */
const COMMENT_WINDOW = 100

function trimCommentLog(list: ElementComment[]) {
  if (list.length <= COMMENT_WINDOW) return
  const kept = list.filter((c, i) => i < COMMENT_WINDOW || (c.reviewId && findReview(c.reviewId)?.status !== 'done'))
  list.splice(0, list.length, ...kept)
}

/** A comment row Rust committed (DIA-60-5): memory only, in the same
 *  newest-first window as postComment. The room message comes from Rust. */
export function rustCommentAdded(canvasId: string, comment: ElementComment): void {
  const list = commentLog.get(canvasId) ?? []
  if (list.some((c) => c.id === comment.id)) return
  list.unshift(comment)
  trimCommentLog(list)
  commentLog.set(canvasId, list)
}

/** Comments changed by the Rust owner (DIA-61): memory only, same window. */
export function rustCommentsUpdated(canvasId: string, comments: readonly ElementComment[]): void {
  const list = commentLog.get(canvasId)
  if (!list) return
  for (const comment of comments) {
    const index = list.findIndex((c) => c.id === comment.id)
    const current = list[index]
    if (current) list[index] = keepAgentState(current, comment)
  }
}

/** Until DIA-215, only Node knows what the agent did with a comment: a pin
 *  Rust moved keeps it, so finished work is not asked for again. */
function keepAgentState(current: ElementComment, next: ElementComment): ElementComment {
  if (isMark(next) || next.resolvedAt) return next
  const { forAgent, targetAgent, claimedBy, claimedAt, failedAt, failureReason, resolvedBy, resolvedAt } = current
  return { ...next, forAgent, targetAgent, claimedBy, claimedAt, failedAt, failureReason, resolvedBy, resolvedAt }
}

/** Comments the Rust owner committed (DIA-207): memory only, updating or
 *  adding each in the same newest-first window as postComment. */
export function rustCommentsUpserted(canvasId: string, comments: readonly ElementComment[]): void {
  if (!comments.length) return
  const list = commentLog.get(canvasId) ?? []
  for (const comment of comments) {
    const index = list.findIndex((c) => c.id === comment.id)
    if (index >= 0) list[index] = comment
    else list.push(comment)
  }
  list.sort((a, b) => b.at - a.at)
  trimCommentLog(list)
  commentLog.set(canvasId, list)
}

/** Draft marks dropped by the Rust owner (DIA-206): memory only. */
export function rustCommentsRemoved(canvasId: string, ids: readonly string[]): void {
  const list = commentLog.get(canvasId)
  if (!list?.length || !ids.length) return
  const gone = new Set(ids)
  commentLog.set(
    canvasId,
    list.filter((comment) => !gone.has(comment.id)),
  )
}

/** A review the Rust owner started or changed (DIA-206): memory only. */
export function rustReviewSaved(review: Review, created: boolean): void {
  const list = reviewLog.get(review.canvasId) ?? []
  const index = list.findIndex((item) => item.id === review.id)
  if (index >= 0) list[index] = review
  else if (created) list.unshift(review)
  else list.push(review)
  reviewLog.set(review.canvasId, list)
}

/** A review the Rust owner emptied and removed (DIA-206): memory only. */
export function rustReviewRemoved(canvasId: string, id: string): void {
  const list = reviewLog.get(canvasId)
  if (!list) return
  reviewLog.set(
    canvasId,
    list.filter((review) => review.id !== id),
  )
}

export function getReviews(canvasId: string): Review[] {
  return reviewLog.get(canvasId) ?? []
}

export function findReview(reviewId: string): Review | undefined {
  for (const list of reviewLog.values()) {
    const found = list.find((r) => r.id === reviewId)
    if (found) return found
  }
  return undefined
}

/** The marks of a review, in the order they were drawn. */
export function reviewMarks(review: Review): ElementComment[] {
  return getComments(review.canvasId)
    .filter((c) => isMark(c) && c.reviewId === review.id)
    .sort((a, b) => a.at - b.at)
}

/** The author's draft on that page, started on their first mark. */
function draftReview(canvasId: string, pageId: string, author: string, authorUserId?: string): Review {
  const list = reviewLog.get(canvasId) ?? []
  const open = list.find(
    (r) =>
      r.status === 'draft' &&
      r.pageId === pageId &&
      (authorUserId ? r.authorUserId === authorUserId : !r.authorUserId && r.authorName === author),
  )
  if (open) return open
  const review: Review = {
    id: nanoid(10),
    canvasId,
    pageId,
    status: 'draft',
    authorName: author,
    ...(authorUserId ? { authorUserId } : {}),
    createdAt: Date.now(),
  }
  list.unshift(review)
  reviewLog.set(canvasId, list)
  persist.saveReview(review)
  broadcast(canvasId, { type: 'review', review })
  return review
}

export interface MarkInput {
  pageId: string
  ink: MarkInk
  intent?: MarkIntent
  targets?: MarkTarget[]
  refs?: MarkRef[]
  note?: string
}

/** Where a mark's thread is pinned: its badge, at the top-left of its ink. */
function markPin(ink: MarkInk): { x: number; y: number } {
  return { x: Math.round(ink.bbox.x), y: Math.round(ink.bbox.y) }
}

/** A new draft mark in its author's review on the page. The ink is never
 *  written into a frame: the frame it was drawn over is `ink.frameId`. */
export function addMark(
  canvasId: string,
  input: MarkInput,
  from: string,
  fromUserId?: string,
): ElementComment | undefined {
  const canvas = store.getCanvas(canvasId)
  if (!canvas || !canvasPages(canvas).some((page) => page.id === input.pageId)) return undefined
  const review = draftReview(canvasId, input.pageId, from, fromUserId)
  const list = commentLog.get(canvasId) ?? []
  const at = Math.max(Date.now(), (list[0]?.at ?? 0) + 1)
  const mark: ElementComment = {
    id: nanoid(8),
    canvasId,
    snippet: '',
    pageId: input.pageId,
    ...markPin(input.ink),
    from,
    ...(fromUserId ? { fromUserId } : {}),
    text: (input.note ?? '').trim(),
    at,
    ink: input.ink,
    intent: input.intent ?? INTENT_OF_COLOR[input.ink.color],
    targets: input.targets ?? [],
    refs: input.refs ?? [],
    reviewId: review.id,
  }
  list.unshift(mark)
  trimCommentLog(list)
  commentLog.set(canvasId, list)
  persist.saveComment(mark)
  broadcast(canvasId, { type: 'comment', comment: mark })
  return mark
}

/** A mark may be edited while its review is a draft, by its author only. */
export function draftMark(markId: string): { mark: ElementComment; review: Review } | undefined {
  const mark = findComment(markId)
  if (!mark || !isMark(mark)) return undefined
  const review = findReview(mark.reviewId)
  return review?.status === 'draft' ? { mark, review } : undefined
}

/** Change a draft mark's note or intent. */
export function updateMark(markId: string, patch: { note?: string; intent?: MarkIntent }): ElementComment | undefined {
  const found = draftMark(markId)
  if (!found) return undefined
  const { mark } = found
  if (patch.note !== undefined) mark.text = patch.note.trim()
  if (patch.intent !== undefined) mark.intent = patch.intent
  persist.saveComment(mark)
  broadcast(mark.canvasId, { type: 'comment', comment: mark })
  return mark
}

/** Drop a draft mark (and any reply under it); a review left empty goes too. */
export function deleteMark(markId: string): boolean {
  const found = draftMark(markId)
  if (!found) return false
  const { mark, review } = found
  const list = commentLog.get(mark.canvasId) ?? []
  const gone = list.filter((c) => c.id === mark.id || c.parentId === mark.id)
  commentLog.set(
    mark.canvasId,
    list.filter((c) => !gone.includes(c)),
  )
  for (const c of gone) {
    persist.deleteComment(mark.canvasId, c.id)
    broadcast(mark.canvasId, { type: 'comment:deleted', id: c.id })
  }
  if (!reviewMarks(review).length) {
    reviewLog.set(
      review.canvasId,
      getReviews(review.canvasId).filter((r) => r.id !== review.id),
    )
    persist.deleteReview(review.canvasId, review.id)
  }
  return true
}

/** Hand a draft review to the agents: every mark becomes an open request
 *  (forAgent, for the default agent unless one is mentioned in its note)
 *  that MCP agents read with get_review. `wakeResident` starts the Diazo
 *  Agent on it now (the caller had a resident task to spend). Undefined when
 *  it is not a draft or holds no mark. */
export function sendReview(
  reviewId: string,
  by: string,
  {
    wakeResident = true,
    userId,
    mentions,
  }: {
    wakeResident?: boolean
    userId?: string
    /** the people each mark's note @mentions, by mark id (server/canvasPeople.ts) */
    mentions?: ReadonlyMap<string, ResolvedMentions>
  } = {},
): Review | undefined {
  const review = findReview(reviewId)
  if (!review || review.status !== 'draft') return undefined
  const marks = reviewMarks(review)
  if (!marks.length) return undefined
  review.status = 'sent'
  review.sentAt = Date.now()
  persist.saveReview(review)
  broadcast(review.canvasId, { type: 'review', review })
  for (const mark of marks) {
    const people = mentions?.get(mark.id)
    /* a person's name in the note (`@Brand Smith`) is not an agent's */
    const mentioned = mentionedRole(people?.roleText ?? mark.text)
    mark.forAgent = true
    if (mentioned) mark.targetAgent = mentioned.name
    persist.saveComment(mark)
    broadcast(review.canvasId, { type: 'comment', comment: mark })
    emitCanvasEvent(review.canvasId, {
      type: 'comment.created',
      comment: mark,
      frame: mark.ink?.frameId ? store.getFrame(mark.ink.frameId) : undefined,
      actorKind: 'user',
      ...(people?.ids.length ? { mentions: people.ids } : {}),
    })
  }
  emitCanvasEvent(review.canvasId, { type: 'review.sent', review, marks, by })
  logActivity(
    review.canvasId,
    resolveActor({ name: by, kind: 'user' }),
    `sent a review with ${marks.length} mark${marks.length === 1 ? '' : 's'}`,
  )
  requestChanges(review, marks, { user: { id: userId ?? review.authorUserId ?? '', name: by } })
  /* the resident agent picks the marks up like any @mention (no-op without a model) */
  if (wakeResident) wakeAgent(review.canvasId)
  return review
}

/** An agent takes a sent review's open marks: they read "on it" on the
 *  canvas and the Diazo Agent leaves them alone. Marks already claimed,
 *  failed or resolved stay as they are. Returns the marks it claimed. */
export function claimMarks(reviewId: string, agentName: string): ElementComment[] {
  const review = findReview(reviewId)
  if (!review || review.status !== 'sent') return []
  const open = reviewMarks(review).filter((m) => !m.claimedBy && !m.failedAt && !m.resolvedAt)
  for (const mark of open) {
    mark.claimedBy = agentName
    mark.claimedAt = Date.now()
    persist.saveComment(mark)
    broadcast(review.canvasId, { type: 'comment', comment: mark })
  }
  return open
}

/* The review loop (shared/frameStatuses.ts): a sent review puts every frame
   with a fix mark in Changes requested; resolving the last open mark on a
   frame puts it in Ready for review. Neither ever signs a frame off. */

/** The open marks of sent reviews drawn over a frame. */
export function openMarksOn(canvasId: string, frameId: string): MarkComment[] {
  return getComments(canvasId).filter(
    (c): c is MarkComment =>
      isMark(c) && c.ink.frameId === frameId && !c.resolvedAt && findReview(c.reviewId)?.status === 'sent',
  )
}

/** Sending a review asks for changes on every frame it has a fix mark on. */
function requestChanges(review: Review, marks: readonly ElementComment[], by: StatusBy) {
  const frameIds = new Set(
    marks.flatMap((m) => (isMark(m) && m.intent === 'fix' && m.ink.frameId ? [m.ink.frameId] : [])),
  )
  for (const frameId of frameIds) {
    const frame = store.getFrame(frameId)
    if (!frame || frame.canvasId !== review.canvasId) continue
    setFrameStatus(frame.id, changesRequestedStatus(frameStatusesFor(frame.canvasId)), by)
  }
}

/** Once the last open mark on a frame is resolved, a frame in a draft status
 *  (Changes requested, or Draft) is ready for another look. A frame in review
 *  stays; a signed-off frame stays too: resolving is not a sign-off, and an
 *  edit that fixed it has already reopened it. */
function settleMarkedFrame(mark: MarkComment, by: StatusBy) {
  if (findReview(mark.reviewId)?.status === 'draft') return
  const frame = mark.ink.frameId ? store.getFrame(mark.ink.frameId) : undefined
  if (!frame || frame.canvasId !== mark.canvasId) return
  if (openMarksOn(frame.canvasId, frame.id).length) return
  if (approvalCategory(frame.approval) !== 'draft') return
  setFrameStatus(frame.id, readyForReviewStatus(frameStatusesFor(frame.canvasId)), by)
}

/** A sent review is done once every mark is resolved. */
function settleReview(reviewId: string) {
  const review = findReview(reviewId)
  if (!review || review.status !== 'sent') return
  if (reviewMarks(review).some((m) => !m.resolvedAt)) return
  review.status = 'done'
  review.doneAt = Date.now()
  persist.saveReview(review)
  broadcast(review.canvasId, { type: 'review', review })
}

/** The review `get_review` reads by default: the newest sent one that still has an open mark. */
export function latestOpenReview(canvasId: string): Review | undefined {
  return getReviews(canvasId)
    .filter((r) => r.status === 'sent')
    .sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0))
    .find((r) => reviewMarks(r).some((m) => !m.resolvedAt))
}

/* ------------------------------------------------------------------ */
/* Canvas chat. The chat tab's log: human lines and the resident       */
/* agent's replies — plain answers, questions back, and plan cards. A  */
/* human message @mentioning an agent is an ask: it joins the resident */
/* queue like an @mention comment and is answered by a plan-only run.  */
/* ------------------------------------------------------------------ */

export function getChat(canvasId: string): ChatMessage[] {
  return chatLog.get(canvasId) ?? []
}

export function findChatMessage(id: string): ChatMessage | undefined {
  return chatById.get(id)
}

/** The thread's messages, oldest first — what a chat run reads back. Of a long
 *  conversation, the ones the log still has: its first line may have left. */
export function chatThread(canvasId: string, rootId: string): ChatMessage[] {
  return (chatLog.get(canvasId) ?? [])
    .filter((m) => chatThreadId(m) === rootId)
    .reverse()
    .sort((a, b) => a.at - b.at)
}

export interface ChatPostInput {
  from: string
  /** absent on the agent's own lines */
  fromUserId?: string
  text: string
  /** any message of the thread the reply belongs to; lands under its root */
  threadId?: string
  agent?: boolean
  plan?: ChatPlan
  /** the composer's model pick for an ask */
  runner?: RunnerPick
  /** an editor's line in the Chat tab: asks the default agent when no
   *  @mention names one, or answers a run waiting in the thread */
  askAgent?: boolean
  /** what the person pointed at, already checked (server/askContext.ts) */
  context?: AskContext
  /** what the line answers, when a person answered a run by name (answerRun) */
  answers?: { runs: readonly Run[]; option?: string }
}

/** The runs a person's line in a thread answers instead of asking anew: an
 *  editor's reply where the agent waits on one, unless it names another
 *  agent. Such a line opens no run and is not metered. */
export function runsAnsweredBy(input: Pick<ChatPostInput, 'text' | 'threadId' | 'askAgent' | 'agent'>): readonly Run[] {
  const ref = input.threadId ? chatById.get(input.threadId) : undefined
  if (!ref || input.agent || !input.askAgent) return []
  const agent = mentionedRole(input.text)?.name
  return runLifecycle.answerable(chatThread(ref.canvasId, chatThreadId(ref)), agent ? { agent } : {})
}

export interface RunAnswered {
  run: Run
  /** the line the answer is, in an ask's thread; a card has no thread */
  message?: ChatMessage
}

/** A person answers a run waiting on them: an ask in its thread, a card on
 *  its run. Undefined when it waits no longer: somebody else's answer came
 *  first. */
export function answerRun(
  runId: string,
  answer: { text: string; option?: string; context?: AskContext },
  by: { name: string; userId: string },
): RunAnswered | undefined {
  const run = getRun(runId)
  if (run?.state !== 'needs_input') return undefined
  const card = cardOfRun(run.canvasId, run)
  if (card) {
    unclaimCard(run.canvasId, card)
    const line = { from: by.name, text: answer.text.slice(0, MAX_CHAT_TEXT_CHARS), context: answer.context }
    runLifecycle.answered(run, line, answer.option)
    logActivity(run.canvasId, resolveActor({ name: by.name, kind: 'user' }), `answered on “${card.status}”`)
    wakeAgent(run.canvasId)
    return { run: getRun(runId) ?? run }
  }
  const asked = run.chatMessageId ? chatById.get(run.chatMessageId) : undefined
  if (!asked) return undefined
  const message = postChatMessage(run.canvasId, {
    from: by.name,
    fromUserId: by.userId,
    text: answer.text,
    threadId: asked.id,
    ...(answer.context ? { context: answer.context } : {}),
    answers: {
      runs: runLifecycle.answerable(chatThread(asked.canvasId, chatThreadId(asked)), { about: run }),
      ...(answer.option ? { option: answer.option } : {}),
    },
  })
  return message && { run: getRun(runId) ?? run, message }
}

/** One line into the log. Human text is scanned for an @mention — the agent
 *  it names picks the line up as an ask. Agent lines carry no mention (it
 *  does not command itself) and may carry a plan card. */
export function postChatMessage(canvasId: string, input: ChatPostInput): ChatMessage | undefined {
  const clean = input.text.trim().slice(0, MAX_CHAT_TEXT_CHARS)
  if (!clean || !store.getCanvas(canvasId)) return undefined
  let threadId: string | undefined
  if (input.threadId) {
    const ref = chatById.get(input.threadId)
    if (!ref || ref.canvasId !== canvasId) return undefined
    threadId = chatThreadId(ref)
  }
  const answers = input.answers ?? { runs: runsAnsweredBy(input) }
  const mentioned =
    input.agent || answers.runs.length
      ? undefined
      : (mentionedRole(clean) ?? (input.askAgent ? roleById(DEFAULT_ROLE_ID) : undefined))
  const list = chatLog.get(canvasId) ?? []
  /* strictly increasing per canvas: thread order is reconstructed from `at`
     after a restart, so two messages must never share a timestamp */
  const at = Math.max(Date.now(), (list[0]?.at ?? 0) + 1)
  const message: ChatMessage = {
    id: nanoid(8),
    canvasId,
    ...(threadId ? { threadId } : {}),
    from: input.from,
    ...(input.fromUserId ? { fromUserId: input.fromUserId } : {}),
    ...(input.agent ? { agent: true } : {}),
    text: clean,
    ...(input.context ? { context: input.context } : {}),
    ...(input.plan ? { plan: input.plan } : {}),
    ...(input.runner ? { runner: input.runner } : {}),
    at,
    ...(mentioned ? { forAgent: true, targetAgent: mentioned.name } : {}),
  }
  list.unshift(message)
  chatLog.set(canvasId, trimChatLog(list))
  chatById.set(message.id, message)
  persist.saveChatMessage(message)
  broadcast(canvasId, { type: 'chat', message })
  for (const run of answers.runs) {
    reopenAsk(run)
    runLifecycle.answered(run, message, answers.option)
  }
  if (message.forAgent) runLifecycle.chatAsked(message)
  if (message.forAgent || answers.runs.length) {
    /* the resident agent picks the ask up instantly (no-op without a key) */
    wakeAgent(canvasId)
  }
  return message
}

/** The newest lines, and past the cap every ask whose run is still open with
 *  the line that starts its thread: a question waits as long as it takes. */
function trimChatLog(list: ChatMessage[]): ChatMessage[] {
  if (list.length <= CHAT_LOG_CAP) return list
  const held = new Set<string>()
  for (const m of list) {
    const run = m.forAgent ? runForChat(m.id) : undefined
    if (run && !isWorkOver(run.state)) held.add(m.id).add(chatThreadId(m))
  }
  const kept = list.filter((m, i) => i < CHAT_LOG_CAP || held.has(m.id))
  for (const m of list.slice(CHAT_LOG_CAP)) if (!held.has(m.id)) chatById.delete(m.id)
  return kept
}

/** the last line each run was answered with: Rust sends a line again when it
 *  did not hear back, and a run is answered with it once */
const answeredWith = new Map<string, string>()
onRunForgotten((runId) => answeredWith.delete(runId))

/** A chat line and the ask lines reopened by it, committed by the Rust owner
 *  (DIA-208): Node's memory, runs and wake-up follow, without writing rows. */
export function rustChatCommitted(
  message: ChatMessage,
  reopened: readonly ChatMessage[],
  answerRunIds: readonly string[],
): void {
  const canvasId = message.canvasId
  const list = chatLog.get(canvasId) ?? []
  for (const m of [message, ...reopened]) {
    const index = list.findIndex((item) => item.id === m.id)
    if (index >= 0) list[index] = m
    else list.unshift(m)
    chatById.set(m.id, m)
  }
  list.sort((a, b) => b.at - a.at)
  if (list.length > CHAT_LOG_CAP) {
    for (const dropped of list.splice(CHAT_LOG_CAP)) chatById.delete(dropped.id)
  }
  chatLog.set(canvasId, list)
  for (const id of answerRunIds) {
    const run = getRun(id)
    if (!run || answeredWith.get(id) === message.id) continue
    answeredWith.set(id, message.id)
    runLifecycle.answered(run, message)
  }
  if (message.forAgent) runLifecycle.chatAsked(message)
  if (message.forAgent || answerRunIds.length) wakeAgent(canvasId)
}

/** A chat action committed by the Rust owner (DIA-209): Node's memory and
 *  run lifecycle follow, without writing a chat row. */
export interface RustChatAction {
  canvasId: string
  action: 'plan-edited' | 'plan-referenced' | 'plan-canceled' | 'plan-launched' | 'ask-retried' | 'ask-stopped'
  chatMessage: ChatMessage
  chatThread?: ChatMessage[]
  planMessage?: ChatMessage
  planThread?: ChatMessage[]
  by?: string
}

export function rustChatAction(event: RustChatAction): void {
  const { canvasId, action, chatMessage, by } = event
  const list = chatLog.get(canvasId) ?? []
  const messages = [
    ...(event.chatThread ?? []),
    ...(event.planThread ?? []),
    chatMessage,
    ...(event.planMessage ? [event.planMessage] : []),
  ]
  for (const message of messages) {
    const index = list.findIndex((item) => item.id === message.id)
    if (index >= 0) list[index] = message
    else list.unshift(message)
    chatById.set(message.id, message)
  }
  list.sort((a, b) => b.at - a.at)
  const kept = trimChatLog(list)
  chatLog.set(canvasId, kept)
  if (action === 'plan-canceled') {
    runLifecycle.planDecided(chatMessage, event.chatThread ?? [chatMessage], 'stopped', by ?? '')
    return
  }
  if (action === 'plan-launched') {
    runLifecycle.planDecided(chatMessage, event.chatThread ?? [chatMessage], 'done', by ?? '')
    return
  }
  if (action === 'ask-retried') {
    runLifecycle.chatRetried(chatMessage)
    wakeAgent(canvasId)
    return
  }
  if (action === 'ask-stopped') {
    runLifecycle.chatStopped(chatMessage, by ?? '')
    if (event.planMessage) {
      runLifecycle.planDecided(event.planMessage, event.planThread ?? [event.planMessage], 'stopped', by ?? '')
    }
    logActivity(
      canvasId,
      resolveActor({ name: by ?? '', kind: 'user' }),
      `stopped a chat ask: “${chatMessage.text.slice(0, 120)}”`,
    )
    tellCardStopped(canvasId)
  }
}

export interface RustTaskAction {
  canvasId: string
  action:
    | 'queued'
    | 'claimed'
    | 'handed-off'
    | 'done'
    | 'failed'
    | 'stopped'
    | 'retried'
    | 'route-changed'
    | 'waits'
    | 'status'
  tasks: AgentTask[]
  task?: AgentTask
  context?: { threadId?: string; pageId?: string; kind?: RunKind }
  by?: string
  actor?: Actor
  reason?: string
  status?: string
  created?: boolean
}

/** A task change committed by the Rust owner (DIA-209): Node's memory, runs
 *  and events follow, without writing a `tasks` row. */
export function rustTaskAction(event: RustTaskAction): void {
  const { canvasId, action, tasks, task, by, actor } = event
  let list = taskLog.get(canvasId) ?? []
  for (const changed of tasks) {
    const index = list.findIndex((item) => item.id === changed.id)
    if (index >= 0) list[index] = changed
    else list.unshift(changed)
  }
  list = trimTaskLog(list)
  taskLog.set(canvasId, list)
  if (action === 'queued') {
    for (const queued of tasks) {
      const run = runLifecycle.cardQueued(canvasId, queued, event.context ?? {})
      setRunRoute(run.id, queued.route)
      logActivity(
        canvasId,
        resolveActor({ name: queued.queuedBy, kind: 'user' }),
        queued.route
          ? `left a card for ${queued.route.agent ?? 'an outside agent'}: “${queued.status}”`
          : `queued a card for ${pipelineOf(queued).map(roleName).join(' → ')}: “${queued.status}”`,
      )
    }
    if (tasks.length) wakeAgent(canvasId)
    return
  }
  if (action === 'claimed') {
    for (const claimed of tasks) runLifecycle.cardClaimed(canvasId, claimed)
    return
  }
  if (action === 'handed-off') {
    if (!task) return
    runLifecycle.cardHandedOff(canvasId, task)
    const pipeline = pipelineOf(task)
    logActivity(
      canvasId,
      actor ?? resolveActor({ name: by ?? '', kind: 'agent' }),
      `handed “${task.status}” to ${roleName(pipeline[task.stage ?? 0])}`,
    )
    wakeAgent(canvasId)
    return
  }
  if (action === 'done') {
    if (!task) return
    runLifecycle.cardDone(canvasId, task)
    emitCanvasEvent(canvasId, { type: 'task.completed', task })
    return
  }
  if (action === 'failed') {
    if (!task) return
    const reason = event.reason ?? ''
    runLifecycle.cardFailed(canvasId, task, reason)
    emitCanvasEvent(canvasId, { type: 'task.failed', task, reason })
    tellCardStopped(canvasId)
    return
  }
  if (action === 'stopped') {
    if (!task) return
    const who = by ?? ''
    const reason = event.reason ?? task.failureReason ?? `Stopped by ${who}.`
    runLifecycle.cardStopped(canvasId, task, who)
    runLifecycle.cardFailed(canvasId, task, reason)
    emitCanvasEvent(canvasId, { type: 'task.failed', task, reason })
    logActivity(canvasId, resolveActor({ name: who, kind: 'user' }), `stopped a card: “${task.status}”`)
    tellCardStopped(canvasId)
    return
  }
  if (action === 'retried') {
    if (!task) return
    runLifecycle.cardRetried(canvasId, task, by ?? '')
    logActivity(canvasId, resolveActor({ name: by ?? '', kind: 'user' }), `retried a card: “${task.status}”`)
    wakeAgent(canvasId)
    return
  }
  if (action === 'route-changed') {
    if (!task) return
    const run = runLifecycle.cardRun(canvasId, task)
    setRunRoute(run.id, task.route)
    logActivity(
      canvasId,
      resolveActor({ name: by ?? '', kind: 'user' }),
      task.route
        ? `left “${task.status}” for ${task.route.agent ?? 'an outside agent'}`
        : `gave “${task.status}” back to ${stageAgent(task)}`,
    )
    if (!task.route) wakeAgent(canvasId)
    return
  }
  if (action === 'waits') {
    if (!task) return
    runLifecycle.cardWaits(canvasId, task)
    logActivity(canvasId, resolveActor({ name: by ?? '', kind: 'agent' }), `has a question about “${task.status}”`)
    return
  }
  if (action === 'status') {
    if (!actor) return
    const clean = (event.status ?? '').trim()
    agentTouch(canvasId, actor.name, undefined, clean || null, actor.owner)
    if (event.created && clean) logActivity(canvasId, actor, `is working on: ${clean}`)
  }
}

export interface RustFeedbackAction {
  canvasId: string
  action: 'added' | 'claimed' | 'failed' | 'completed' | 'retried'
  feedbacks: TaskFeedback[]
  feedback?: TaskFeedback
  by?: string
}

/** A feedback change committed by the Rust owner (DIA-209): Node's memory,
 *  decisions and activity follow, without writing a `feedback` row. */
export function rustFeedbackAction(event: RustFeedbackAction): void {
  const { canvasId, action, feedbacks } = event
  const list = feedbackLog.get(canvasId) ?? []
  for (const changed of feedbacks) {
    const index = list.findIndex((item) => item.id === changed.id)
    if (index >= 0) list[index] = changed
    else list.unshift(changed)
  }
  if (list.length > 100) list.length = 100
  feedbackLog.set(canvasId, list)
  const feedback = event.feedback ?? feedbacks[0]
  if (action === 'added') {
    if (!feedback) return
    logActivity(
      canvasId,
      resolveActor({ name: feedback.from, kind: 'user' }),
      `left feedback on ${feedback.agentName}’s task: “${feedback.text}”`,
    )
    wakeAgent(canvasId)
    return
  }
  if (action === 'completed') {
    if (!feedback) return
    captureDecision(canvasId, {
      text: feedback.text,
      source: 'feedback',
      from: feedback.from,
      agentName: feedback.claimedBy,
    })
    return
  }
  if (action === 'retried') {
    logActivity(canvasId, resolveActor({ name: event.by ?? '', kind: 'user' }), 'retried agent feedback')
    wakeAgent(canvasId)
  }
}

/** The ask of an answered run is open again, for the agent to carry on. */
function reopenAsk(run: Run) {
  const m = run.chatMessageId ? chatById.get(run.chatMessageId) : undefined
  if (!m) return
  delete m.answeredAt
  unclaimAsk(m)
}

/** The asks waiting for a word from this agent: the payer's, on the
 *  connection each was sent to. One that draws waits for the design loop
 *  instead (nextWork). */
export function waitingAsksFor(canvasId: string, agentName: string, payer?: string, runner?: string): ChatMessage[] {
  return (chatLog.get(canvasId) ?? []).filter(
    (m) =>
      m.forAgent &&
      !m.design &&
      (runner === undefined || runnerKey(m.runner) === runner) &&
      !m.claimedBy &&
      !m.failedAt &&
      !m.answeredAt &&
      (m.targetAgent ?? roleName(DEFAULT_ROLE_ID)) === agentName &&
      (payer === undefined || (m.fromUserId ?? '') === payer),
  )
}

/** The waiting asks (waitingAsksFor), claimed by the agent; `only` as for
 *  takeQueuedCardsFor. */
export function takeChatAsksFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
  only?: ReadonlySet<string>,
): ChatMessage[] {
  const pending = waitingAsksFor(canvasId, agentName, payer, runner).filter((m) => !only || only.has(m.id))
  for (const m of pending) claimAsk(m, agentName)
  return pending.reverse()
}

function claimAsk(m: ChatMessage, agentName: string) {
  m.claimedBy = agentName
  m.claimedAt = Date.now()
  persist.saveChatMessage(m)
  broadcast(m.canvasId, { type: 'chat', message: m })
  runLifecycle.chatClaimed(m)
}

function unclaimAsk(m: ChatMessage) {
  delete m.claimedBy
  delete m.claimedAt
  persist.saveChatMessage(m)
  broadcast(m.canvasId, { type: 'chat', message: m })
}

/* ---- an ask that draws (docs/runs.md) ---- */

/** The agent takes the ask on as design work: its run draws once the chat
 *  turn ends (handAskToDesign), and every time it starts over. */
export function planAskDesign(id: string, design: AskDesign): ChatMessage | undefined {
  const m = chatById.get(id)
  if (!m?.forAgent || m.answeredAt || m.failedAt) return undefined
  m.design = design
  persist.saveChatMessage(m)
  broadcast(m.canvasId, { type: 'chat', message: m })
  runLifecycle.askDraws(m, design.frameIds)
  return m
}

/** The chat turn is over: the ask waits for the design loop, on the same run. */
export function handAskToDesign(id: string): ChatMessage | undefined {
  const m = chatById.get(id)
  if (!m?.design || m.answeredAt || m.failedAt) return undefined
  unclaimAsk(m)
  runLifecycle.askHandedOff(m)
  return m
}

/** An ask waiting for the design loop, if it still does. */
export function waitingDesignAsk(id: string): ChatMessage | undefined {
  const m = chatById.get(id)
  return m?.forAgent && m.design && !m.claimedBy && !m.failedAt && !m.answeredAt ? m : undefined
}

/** The design loop takes the ask, unless it was stopped meanwhile. */
export function takeDesignAsk(id: string, agentName: string): ChatMessage | undefined {
  const m = waitingDesignAsk(id)
  if (m) claimAsk(m, agentName)
  return m
}

/** The run answered the ask — claimed work settled, open or not. */
export function answerChatAsk(id: string): ChatMessage | undefined {
  const m = chatById.get(id)
  if (!m || m.answeredAt || m.failedAt) return m
  m.answeredAt = Date.now()
  persist.saveChatMessage(m)
  broadcast(m.canvasId, { type: 'chat', message: m })
  if (m.forAgent) runLifecycle.chatAnswered(m)
  return m
}

/** The run ended its turn on a question or a plan: the ask has its answer for
 *  now, and its run waits for the person's. */
export function awaitChatAnswer(id: string): ChatMessage | undefined {
  const m = chatById.get(id)
  if (m?.forAgent && !m.answeredAt && !m.failedAt) runLifecycle.chatWaits(m)
  return answerChatAsk(id)
}

/** The run could not answer: the ask stays visibly failed. */
export function failChatAsk(id: string, reason: string): ChatMessage | undefined {
  const m = chatById.get(id)
  if (!m || m.answeredAt) return m
  m.failedAt = Date.now()
  m.failureReason = reason
  persist.saveChatMessage(m)
  broadcast(m.canvasId, { type: 'chat', message: m })
  if (m.forAgent) runLifecycle.chatFailed(m, reason)
  return m
}

/** A person stops an ask, in the queue, mid-run or waiting on an answer. Like
 *  a stopped card it pauses as a failure with who stopped it, so Retry asks
 *  again; its run is `stopped`, and a run answering it drops the model call it
 *  waits on. Stopping one that waits on its plan cancels the plan. */
export function stopChatAsk(id: string, by: string): ChatMessage | undefined {
  const m = chatById.get(id)
  const run = m?.forAgent ? runForChat(id) : undefined
  const waiting = run?.state === 'needs_input'
  if (!m?.forAgent || m.failedAt || (m.answeredAt && !waiting)) return undefined
  const ask = run && runLifecycle.openAskOf(run.id)
  delete m.answeredAt
  runLifecycle.chatStopped(m, by)
  failChatAsk(id, `Stopped by ${by}.`)
  if (waiting && ask?.type === 'plan' && ask.payload.messageId) cancelChatPlan(ask.payload.messageId, by)
  logActivity(m.canvasId, resolveActor({ name: by, kind: 'user' }), `stopped a chat ask: “${m.text.slice(0, 120)}”`)
  tellCardStopped(m.canvasId)
  return m
}

/** A failed ask the human wants another shot at: back to open, same as a
 *  comment retry. */
export function retryChatAsk(id: string): ChatMessage | undefined {
  const m = chatById.get(id)
  if (!m?.forAgent || m.answeredAt || !m.failedAt) return undefined
  delete m.failedAt
  delete m.failureReason
  unclaimAsk(m)
  runLifecycle.chatRetried(m)
  wakeAgent(m.canvasId)
  return m
}

/* ---- plan cards ---- */

/** Write a changed plan back (a human's edit): the plan is marked approved —
 *  a person has seen and shaped it — and stays launchable. */
export function editChatPlan(
  messageId: string,
  plan: Pick<ChatPlan, 'summary' | 'screens' | 'openQuestions'>,
): ChatMessage | undefined {
  const m = chatById.get(messageId)
  if (!m?.plan || !isOpenPlan(m.plan)) return undefined
  m.plan = { ...plan, status: 'approved' }
  persist.saveChatMessage(m)
  broadcast(m.canvasId, { type: 'chat', message: m })
  return m
}

/** Remove one approved reference from one screen of a plan — a human edit:
 *  the plan is marked approved and stays launchable, and the dropped
 *  reference never reaches the screen's card. */
export function removeChatPlanReference(
  messageId: string,
  screenIndex: number,
  libraryId: string,
): ChatMessage | undefined {
  const m = chatById.get(messageId)
  if (!m?.plan || !isOpenPlan(m.plan)) return undefined
  const screen = m.plan.screens[screenIndex]
  const refs = screen?.references
  if (!screen || !refs?.some((r) => r.libraryId === libraryId)) return undefined
  const remaining = refs.filter((r) => r.libraryId !== libraryId)
  m.plan = {
    ...m.plan,
    status: 'approved',
    screens: m.plan.screens.map((s, i) =>
      i === screenIndex ? { ...s, ...(remaining.length ? { references: remaining } : { references: undefined }) } : s,
    ),
  }
  persist.saveChatMessage(m)
  broadcast(m.canvasId, { type: 'chat', message: m })
  return m
}

/** A new plan supersedes every still-open plan in its thread. */
export function reviseChatPlans(canvasId: string, rootId: string, exceptId: string) {
  for (const m of chatThread(canvasId, rootId)) {
    if (m.id === exceptId || !isOpenPlan(m.plan)) continue
    m.plan = { ...m.plan, status: 'revised' }
    persist.saveChatMessage(m)
    broadcast(canvasId, { type: 'chat', message: m })
  }
}

/** Cancel an open plan: the card closes, and the run waiting on it ends
 *  `stopped`. */
export function cancelChatPlan(messageId: string, by: string): ChatMessage | undefined {
  const m = chatById.get(messageId)
  if (!m?.plan || !isOpenPlan(m.plan)) return undefined
  m.plan = { ...m.plan, status: 'canceled' }
  persist.saveChatMessage(m)
  broadcast(m.canvasId, { type: 'chat', message: m })
  runLifecycle.planDecided(m, chatThread(m.canvasId, chatThreadId(m)), 'stopped', by)
  return m
}

/** Go design: queue one board card per planned screen, verbatim from the
 *  plan, then mark it launched with the editor who pressed it. Confirmation
 *  queues cards only — no agent step runs here, the ordinary sweep does. */
export function launchChatPlan(
  message: ChatMessage,
  launcher: { name: string; userId: string },
): AgentTask[] | undefined {
  const plan = message.plan
  if (!plan || !isOpenPlan(plan)) return undefined
  const cards: AgentTask[] = []
  for (const screen of plan.screens) {
    const card = addQueuedCard(
      message.canvasId,
      chatPlanCardTitle(plan, screen),
      launcher.name,
      undefined,
      undefined,
      launcher.userId,
      undefined,
      message.runner,
      screen.references,
      { threadId: chatThreadId(message) },
    )
    if (card) cards.push(card)
  }
  if (!cards.length) return undefined
  message.plan = {
    ...plan,
    status: 'launched',
    taskIds: cards.map((c) => c.id),
    launchedBy: launcher.name,
    launchedByUserId: launcher.userId,
    launchedAt: Date.now(),
  }
  persist.saveChatMessage(message)
  broadcast(message.canvasId, { type: 'chat', message })
  runLifecycle.planDecided(message, chatThread(message.canvasId, chatThreadId(message)), 'done', launcher.name)
  return cards
}

/** Surface an agent's closing summary in the activity feed. */
export function agentSummary(canvasId: string, actor: Actor, text: string) {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return
  logActivity(canvasId, actor, `finished: “${clean.length > 220 ? clean.slice(0, 217) + '…' : clean}”`)
}

/** True if the agent has an explicitly announced (non-auto) task open. */
export function hasAnnouncedTask(canvasId: string, actor: Actor): boolean {
  return (taskLog.get(canvasId) ?? []).some((t) => sameAgent(t, actor) && !t.endedAt && !t.auto)
}

/** How many frames a task remembers — the Agents panel only ever jumps to the
 *  latest one; the rest are history for a sweeping multi-frame task. */
const TASK_FRAMES_CAP = 20

/** Note that the agent's open tasks touched a frame (most recent last), so a
 *  click on the task in the Agents panel can fly the camera there. A claimed
 *  card and a set_status task can be open side by side — both are the work. */
function trackTaskFrame(canvasId: string, actor: Actor, frameId: string, created = false) {
  touchAgentRun(canvasId, actor, frameId, created)
  for (const open of taskLog.get(canvasId) ?? []) {
    if (!sameAgent(open, actor) || open.endedAt) continue
    if (open.frameIds?.at(-1) === frameId) continue
    open.frameIds = [...(open.frameIds ?? []).filter((id) => id !== frameId), frameId].slice(-TASK_FRAMES_CAP)
    persist.saveTask(canvasId, open)
    broadcast(canvasId, { type: 'task', task: open })
  }
}

/** An outside agent's live run (server/externalRuns.ts) touched the frame. */
function touchAgentRun(canvasId: string, actor: Actor, frameId: string, created: boolean) {
  if (actor.kind !== 'agent') return
  const name = store.getFrame(frameId)?.name
  externalRuns.frameTouched(canvasId, actor.name, frameId, {
    ...(name ? { name } : {}),
    ...(created ? { created } : {}),
  })
}

/* Agents that never call set_status still get a task inferred from what
   they are visibly doing, so the Tasks panel is never silently empty. */
function autoTask(canvasId: string, actor: Actor, status: string, frameId: string, created = false) {
  const list = taskLog.get(canvasId) ?? []
  if (list.some((t) => sameAgent(t, actor) && !t.endedAt)) {
    trackTaskFrame(canvasId, actor, frameId, created) // any open task wins — it just gains the frame
    return
  }
  touchAgentRun(canvasId, actor, frameId, created)
  const task: AgentTask = {
    id: nanoid(8),
    agentName: actor.name,
    owner: actor.owner,
    color: actor.color,
    status,
    startedAt: Date.now(),
    auto: true,
    frameIds: [frameId],
  }
  list.unshift(task)
  taskLog.set(canvasId, trimTaskLog(list))
  persist.saveTask(canvasId, task)
  broadcast(canvasId, { type: 'task', task })
}

function endAutoTask(canvasId: string, actor: Actor) {
  const open = (taskLog.get(canvasId) ?? []).find((t) => sameAgent(t, actor) && !t.endedAt && t.auto)
  if (open) {
    open.endedAt = Date.now()
    persist.saveTask(canvasId, open)
    broadcast(canvasId, { type: 'task', task: open })
  }
}

/** Close an agent's open tasks, e.g. when its presence expires. A card an
 *  outside agent claimed goes back to the queue for anyone to take once it
 *  has been silent for CLAIM_IDLE_MS (externalRuns); until then it keeps it. */
export function endAgentTasks(canvasId: string, agentName: string) {
  const released = new Set(externalRuns.agentLeft(canvasId, agentName))
  /* a card it still holds (silent for less than CLAIM_IDLE_MS) stays its own */
  const held = externalRuns.claimOf(canvasId, agentName)?.taskId
  for (const t of taskLog.get(canvasId) ?? []) {
    if (t.agentName === agentName && !t.endedAt && t.id !== held) {
      if (t.queuedBy && released.has(t.id) && !t.failedAt) {
        releaseCard(canvasId, t, agentName)
        continue
      }
      if (t.queuedBy) {
        /* the agent left it with a question: the answer brings it back */
        if (cardWaits(t)) continue
        /* Interrupted cards pause for a human decision; never auto-retry. */
        if (t.failedAt) continue
        t.failedAt = Date.now()
        t.failureReason = `${agentName} disconnected before finishing. Retry when you are ready.`
        runLifecycle.cardFailed(canvasId, t, t.failureReason)
      } else {
        t.endedAt = Date.now()
      }
      persist.saveTask(canvasId, t)
      broadcast(canvasId, { type: 'task', task: t })
    }
  }
}

/* ------------------------------------------------------------------ */
/* Board cards: humans queue work; agents claim it. Same AgentTask     */
/* object — queuedBy set, agentName empty until claimed.               */
/* ------------------------------------------------------------------ */

/** A card's text is the whole prompt the agent gets — never shorten it for
 *  display here; the board clamps long headings visually. The cap only stops
 *  a pasted document from being stored, broadcast and prompted verbatim. */
export const MAX_CARD_CHARS = 4_000

const MAX_SELECTOR_CHARS = 1_000

/** The frame (and optional element) a prompt is scoped to — only a frame
 *  that lives on this canvas counts, and a selector rides along only with
 *  its frame. Anything else queues as an unscoped card. */
function normalizeScope(canvasId: string, scope: unknown): CardScope | undefined {
  if (!scope || typeof scope !== 'object') return undefined
  const { frameId, selector } = scope as Record<string, unknown>
  if (typeof frameId !== 'string' || store.getFrame(frameId)?.canvasId !== canvasId) return undefined
  const sel = typeof selector === 'string' ? selector.trim().slice(0, MAX_SELECTOR_CHARS) : ''
  return sel ? { frameId, selector: sel } : { frameId }
}

/** How a new card waits: who it is left for, and the account whose free task
 *  it holds until the resident starts it (server/cardRouting.ts). */
export interface CardWaiting {
  route?: CardRoute
  heldTask?: string
  /** the chat thread whose plan queues it (chatThreadId) */
  threadId?: string
}

export function addQueuedCard(
  canvasId: string,
  title: string,
  from: string,
  agents?: unknown,
  attachments?: unknown,
  fromUserId?: string,
  scope?: unknown,
  runner?: unknown,
  references?: unknown,
  waiting: CardWaiting = {},
): AgentTask | undefined {
  const clean = title.trim().slice(0, MAX_CARD_CHARS)
  if (!clean || !store.getCanvas(canvasId)) return undefined
  const pipeline = normalizePipeline(agents)
  const target = normalizeScope(canvasId, scope)
  const pick = parseRunnerPick(runner)
  /* the plan's approved library references, cleaned — the card carries
     them so the design run opens them as this screen's base */
  const libRefs = cleanPlanReferences(references)
  /* reference-image frame ids: only frames that actually live on this canvas */
  const refs = (Array.isArray(attachments) ? attachments : [])
    .filter((a): a is string => typeof a === 'string')
    .filter((id, i, arr) => arr.indexOf(id) === i && store.getFrame(id)?.canvasId === canvasId)
    .slice(0, MAX_ATTACHMENTS)
  const list = taskLog.get(canvasId) ?? []
  const duplicate = list.find(
    (t) =>
      t.queuedBy === from &&
      !t.endedAt &&
      t.status === clean &&
      pipelineOf(t).join(',') === pipeline.join(',') &&
      (t.attachments ?? []).join(',') === refs.join(',') &&
      JSON.stringify(t.scope ?? null) === JSON.stringify(target ?? null) &&
      JSON.stringify(t.references ?? null) === JSON.stringify(libRefs.length ? libRefs : null) &&
      runnerKey(t.runner) === runnerKey(pick) &&
      sameRoute(t.route, waiting.route),
  )
  if (duplicate) return duplicate
  const card: AgentTask = {
    id: nanoid(8),
    agentName: '',
    color: colorFor(from),
    status: clean,
    startedAt: Date.now(),
    queuedBy: from,
    ...(fromUserId ? { queuedByUserId: fromUserId } : {}),
    pipeline,
    stage: 0,
    ...(refs.length > 0 ? { attachments: refs } : {}),
    ...(libRefs.length ? { references: libRefs } : {}),
    ...(target ? { scope: target } : {}),
    ...(pick ? { runner: pick } : {}),
    ...(waiting.route ? { route: waiting.route } : {}),
    ...(waiting.heldTask ? { heldTask: waiting.heldTask } : {}),
  }
  list.unshift(card)
  taskLog.set(canvasId, trimTaskLog(list))
  persist.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  const run = runLifecycle.cardQueued(canvasId, card, {
    ...cardPage(canvasId, card),
    ...(waiting.threadId ? { threadId: waiting.threadId } : {}),
  })
  setRunRoute(run.id, card.route)
  logActivity(
    canvasId,
    resolveActor({ name: from, kind: 'user' }),
    card.route
      ? `left a card for ${routeName(card.route)}: “${clean}”`
      : `queued a card for ${pipeline.map(roleName).join(' → ')}: “${clean}”`,
  )
  /* the resident agents pick queued cards up instantly (no-op without a key) */
  wakeAgent(canvasId)
  return card
}

/** Who a routed card waits for, in words. */
const routeName = (route: CardRoute) => route.agent ?? 'an outside agent'

/** A board card, by id. */
export function boardCard(canvasId: string, cardId: string): AgentTask | undefined {
  return (taskLog.get(canvasId) ?? []).find((t) => t.id === cardId && t.queuedBy)
}

/** Why this card's route cannot change now, if it cannot. */
export function routeRefusal(canvasId: string, card: AgentTask): string | undefined {
  if (card.kind) return `This is a ${card.kind} card that only Diazo works.`
  if (runLifecycle.cardRun(canvasId, card).kind === 'duel')
    return 'A duel card runs on the model it compares: it cannot be left for another agent.'
  if (card.agentName && !card.endedAt && !card.failedAt) return `${card.agentName} already took this card.`
  if (card.endedAt || card.failedAt) return 'This card is not waiting for an agent.'
  return undefined
}

export type CardRouteChange =
  /** `released`: the account whose free task the card no longer holds */
  { card: AgentTask; changed: boolean; released?: string } | { error: string }

/**
 * Leave a waiting card for outside agents, or give it back to anyone. One
 * synchronous check-and-set, like claimCard and takeQueuedCardsFor: of a
 * route change and a claim that race, one wins and the other is told.
 */
export function setCardRoute(
  canvasId: string,
  card: AgentTask,
  choice: CardRouteChoice,
  by: string,
  heldTask?: string,
): CardRouteChange {
  const refusal = routeRefusal(canvasId, card)
  if (refusal) return { error: refusal }
  const route = choice.to === 'outside' ? choice : undefined
  if (sameRoute(card.route, route)) return { card, changed: false }
  const released = route ? card.heldTask : undefined
  delete card.route
  delete card.heldTask
  if (route) card.route = route
  else if (heldTask) card.heldTask = heldTask
  persist.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  setRunRoute(runLifecycle.cardRun(canvasId, card).id, route)
  logActivity(
    canvasId,
    resolveActor({ name: by, kind: 'user' }),
    route ? `left “${card.status}” for ${routeName(route)}` : `gave “${card.status}” back to ${stageAgent(card)}`,
  )
  if (!route) wakeAgent(canvasId)
  return { card, changed: true, ...(released ? { released } : {}) }
}

/** Publish a board card already committed by a durable integration job.
 *  `kind` is what its run is (an automation's step, a task from Slack). */
export function publishQueuedCard(canvasId: string, card: AgentTask, kind: RunKind = 'task'): void {
  const list = taskLog.get(canvasId) ?? []
  if (list.some((task) => task.id === card.id)) return
  taskLog.set(canvasId, trimTaskLog([card, ...list]))
  broadcast(canvasId, { type: 'task', task: card })
  runLifecycle.cardQueued(canvasId, card, { kind, ...cardPage(canvasId, card) })
}

/** The page a card's run is on: its scope frame's, when it has one. */
function cardPage(canvasId: string, card: AgentTask): { pageId?: string } {
  const canvas = store.getCanvas(canvasId)
  const frame = card.scope ? store.getFrame(card.scope.frameId) : undefined
  return canvas && frame ? { pageId: framePageId(canvas, frame) } : {}
}

const TASK_LOG_CAP = 100

/** Keep the task log at its cap without losing open work: the oldest FINISHED
 *  tasks go first, so a bulk import can never push a queued, claimed or
 *  failed card off the board, nor a run of statuses a card that waits for an
 *  answer. Open work past the cap is kept as well. */
export function trimTaskLog(list: AgentTask[]): AgentTask[] {
  if (list.length <= TASK_LOG_CAP) return list
  const isOpen = (t: AgentTask) => !t.endedAt
  let room = TASK_LOG_CAP - list.filter(isOpen).length
  const kept: AgentTask[] = []
  for (const t of list) {
    if (isOpen(t)) kept.push(t)
    else if (room > 0) {
      kept.push(t)
      room--
    }
  }
  list.length = 0
  list.push(...kept)
  return list
}

/** One repo import as board cards: the design-system extraction first (it
 *  becomes the guide the sketches follow), then one sketch card per selected
 *  screen. Structured cards — the resident runner dispatches them straight to
 *  the GitHub sketch runner (server/githubRecon.ts) instead of the chat agent.
 *  A screen already queued or in flight from the same connection is not
 *  queued twice. Returns the cards, oldest first. */
export interface RepoImportInput {
  connectionId: string
  repo: string
  screens: RepoScreenRef[]
  designSystem: boolean
}

/** What an import would queue, after removing screens already waiting or in
 *  flight from the same connection. Pure — the route checks this BEFORE
 *  spending the requester's allowance, so a no-op re-import costs nothing. */
export function planRepoCards(
  canvasId: string,
  input: RepoImportInput,
): { kind: RepoCardKind; title: string; payload: RepoCardPayload }[] {
  if (!store.getCanvas(canvasId)) return []
  const list = taskLog.get(canvasId) ?? []
  const open = list.filter(
    (t): t is AgentTask & { payload: RepoCardPayload } =>
      t.queuedBy !== undefined &&
      !t.endedAt &&
      t.payload != null &&
      'connectionId' in t.payload &&
      t.payload.connectionId === input.connectionId,
  )
  const importId = nanoid(8)
  const base = { connectionId: input.connectionId, repo: input.repo, importId }
  const wanted: { kind: RepoCardKind; title: string; payload: RepoCardPayload }[] = []
  if (input.designSystem && !open.some((t) => t.kind === 'design-system'))
    wanted.push({ kind: 'design-system', title: `Design system of ${input.repo}`, payload: base })
  for (const screen of input.screens) {
    const queued = open.some(
      (t) =>
        t.kind === 'sketch' &&
        t.payload?.screen?.sourcePath === screen.sourcePath &&
        t.payload.screen.kind === screen.kind,
    )
    if (!queued) wanted.push({ kind: 'sketch', title: screen.title, payload: { ...base, screen } })
  }
  return wanted
}

export function addRepoCards(canvasId: string, input: RepoImportInput, from: string, fromUserId: string): AgentTask[] {
  const wanted = planRepoCards(canvasId, input)
  if (!wanted.length) return []
  const list = taskLog.get(canvasId) ?? []
  const actor = resolveActor({ name: from, kind: 'user' })
  const cards: AgentTask[] = []
  /* startedAt orders the queue (oldest first); a shared timestamp would leave
     the order to Map iteration, so each card sits one tick after the last */
  const at = Date.now()
  wanted.forEach((w, i) => {
    const card: AgentTask = {
      id: nanoid(8),
      agentName: '',
      color: colorFor(from),
      status: w.title.slice(0, MAX_CARD_CHARS),
      startedAt: at + i,
      queuedBy: from,
      queuedByUserId: fromUserId,
      pipeline: [DEFAULT_ROLE_ID],
      stage: 0,
      kind: w.kind,
      payload: w.payload,
    }
    list.unshift(card)
    persist.saveTask(canvasId, card)
    broadcast(canvasId, { type: 'task', task: card })
    runLifecycle.cardQueued(canvasId, card)
    cards.push(card)
  })
  taskLog.set(canvasId, trimTaskLog(list))
  if (cards.length) {
    const sketches = cards.filter((c) => c.kind === 'sketch').length
    const what = [
      cards.some((c) => c.kind === 'design-system') ? 'the design system' : '',
      sketches ? `${sketches} ${sketches === 1 ? 'screen' : 'screens'}` : '',
    ]
      .filter(Boolean)
      .join(' and ')
    logActivity(canvasId, actor, `queued ${what} from ${input.repo} for ${roleName(DEFAULT_ROLE_ID)}`)
    wakeAgent(canvasId)
  }
  return cards
}

/** What the drift compare asks the resident to do (server/drift.ts): narrate
 *  the gaps between the designed frame and its shipped capture as comments. */
export function queueDriftCard(
  canvasId: string,
  input: { frameName: string } & DriftCardPayload,
  from: string,
  fromUserId: string,
): AgentTask {
  const list = taskLog.get(canvasId) ?? []
  /* an open drift card for the same pair already covers this ask */
  const open = list.find(
    (t) =>
      t.queuedBy &&
      !t.endedAt &&
      t.kind === 'drift' &&
      t.payload != null &&
      'frameId' in t.payload &&
      t.payload.frameId === input.frameId &&
      t.payload.url === input.url,
  )
  if (open) return open
  const { frameName, ...payload } = input
  const card: AgentTask = {
    id: nanoid(8),
    agentName: '',
    color: colorFor(from),
    status:
      `Drift review — “${frameName}” vs ${driftCardHost(input.url)}` +
      (input.score !== undefined ? ` (pixel drift ${input.score}%)` : '') +
      ': screenshot the two attached frames (the design first, its shipped capture second) and post every gap you see — spacing, color, typography, missing text — with post_drift_finding, one call per finding, each with a severity.',
    startedAt: Date.now(),
    queuedBy: from,
    queuedByUserId: fromUserId,
    pipeline: [DEFAULT_ROLE_ID],
    stage: 0,
    kind: 'drift',
    payload,
    attachments: [payload.frameId, payload.shippedFrameId].filter((id): id is string => !!id),
  }
  list.unshift(card)
  persist.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  runLifecycle.cardQueued(canvasId, card, { kind: 'review' })
  taskLog.set(canvasId, trimTaskLog(list))
  logActivity(canvasId, resolveActor({ name: from, kind: 'user' }), `queued a drift review of “${frameName}”`)
  wakeAgent(canvasId)
  return card
}

function driftCardHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url.slice(0, 60)
  }
}

/** Cards waiting on THIS agent's stage, not claimed yet. A card at another
 *  stage is invisible here — that is what keeps a pipeline in order.
 *  `runner` (a `runnerKey`) narrows them to cards sent to one connection;
 *  unset takes them all. */
export function waitingCardsFor(canvasId: string, agentName: string, payer?: string, runner?: string): AgentTask[] {
  return (taskLog.get(canvasId) ?? []).filter(
    (t) =>
      waitsForResident(t) &&
      stageAgent(t) === agentName &&
      (payer === undefined || (t.queuedByUserId ?? '') === payer) &&
      (runner === undefined || runnerKey(t.runner) === runner),
  )
}

/** The waiting cards (waitingCardsFor), claimed by the agent. `only` keeps
 *  the claim to the cards whose runs the runner leased (server/runner.ts). */
export function takeQueuedCardsFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
  only?: ReadonlySet<string>,
): AgentTask[] {
  const pending = waitingCardsFor(canvasId, agentName, payer, runner).filter((t) => !only || only.has(t.id))
  for (const c of pending) {
    c.agentName = agentName
    c.color = colorFor(agentName)
    c.claimedAt = Date.now()
    /* the free task it held is spent now that the resident starts it */
    delete c.heldTask
    persist.saveTask(canvasId, c)
    broadcast(canvasId, { type: 'task', task: c })
    runLifecycle.cardClaimed(canvasId, c)
  }
  return pending
}

/** An agent finished its stage: hand the card to the next agent in the
 *  pipeline, or complete it if that was the last one. */
export function advanceCard(canvasId: string, cardId: string, by: Actor): AgentTask | undefined {
  const card = (taskLog.get(canvasId) ?? []).find((t) => t.id === cardId && t.queuedBy)
  /* a card stopped while its run went on stays stopped */
  if (!card || card.endedAt || card.failedAt) return card
  const pipeline = pipelineOf(card)
  const next = (card.stage ?? 0) + 1
  if (next >= pipeline.length) return completeCard(canvasId, cardId)

  card.stage = next
  card.agentName = ''
  delete card.claimedAt
  delete card.failedAt
  delete card.failureReason
  persist.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  runLifecycle.cardHandedOff(canvasId, card)
  logActivity(canvasId, by, `handed “${card.status}” to ${roleName(pipeline[next])}`)
  wakeAgent(canvasId)
  return card
}

export function completeCard(canvasId: string, cardId: string): AgentTask | undefined {
  const card = (taskLog.get(canvasId) ?? []).find((t) => t.id === cardId && t.queuedBy)
  if (!card || card.endedAt) return card
  card.endedAt = Date.now()
  persist.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  runLifecycle.cardDone(canvasId, card)
  emitCanvasEvent(canvasId, { type: 'task.completed', task: card })
  return card
}

/** An unsuccessful card stays paused until a human explicitly retries it.
 *  Failing it again before that retry changes nothing — the first reason
 *  stands, and the failure is announced once. */
export function failCard(canvasId: string, cardId: string, reason: string): AgentTask | undefined {
  const card = (taskLog.get(canvasId) ?? []).find((t) => t.id === cardId && t.queuedBy)
  if (!card || card.endedAt || card.failedAt) return card
  card.failedAt = Date.now()
  card.failureReason = reason
  persist.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  runLifecycle.cardFailed(canvasId, card, reason)
  emitCanvasEvent(canvasId, { type: 'task.failed', task: card, reason })
  /* a run whose every card is now failed lets go of its model call at once */
  tellCardStopped(canvasId)
  return card
}

/** A person stops a card, waiting or mid-run. It pauses like any failed card,
 *  so Retry starts it over. */
export function stopCard(canvasId: string, cardId: string, by: string): AgentTask | undefined {
  const card = (taskLog.get(canvasId) ?? []).find((t) => t.id === cardId && t.queuedBy)
  if (!card || card.endedAt || card.failedAt) return card
  /* the run is stopped, not failed: failCard below leaves a stopped run be */
  runLifecycle.cardStopped(canvasId, card, by)
  failCard(canvasId, cardId, `Stopped by ${by}.`)
  logActivity(canvasId, resolveActor({ name: by, kind: 'user' }), `stopped a card: “${card.status}”`)
  return card
}

/** The card is with an agent that asked something and stopped: nobody works
 *  it until a person answers. */
export function cardWaits(card: AgentTask): boolean {
  return Boolean(card.queuedBy) && runForTask(card.id)?.state === 'needs_input'
}

/** What a waiting card's agent asked, in its words. */
export function cardQuestion(card: AgentTask): string | undefined {
  const run = cardWaits(card) ? runForTask(card.id) : undefined
  const ask = run && runLifecycle.openAskOf(run.id)
  return ask?.type === 'question' ? ask.payload.text : undefined
}

/** The canvas's tasks without the cards that wait on a person: what the
 *  dashboard and the phone show as agents at work. */
export function tasksAtWork(canvasId: string): AgentTask[] {
  return getTasks(canvasId).filter((task) => !cardWaits(task))
}

/** The agent's turn on a card ended on a question: the card waits for the
 *  answer, which queues it again (answerRun). */
export function awaitCardAnswer(canvasId: string, cardId: string, agentName: string): AgentTask | undefined {
  const card = (taskLog.get(canvasId) ?? []).find((t) => t.id === cardId && t.queuedBy)
  if (!card || card.endedAt || card.failedAt) return card
  runLifecycle.cardWaits(canvasId, card)
  logActivity(canvasId, resolveActor({ name: agentName, kind: 'agent' }), `has a question about “${card.status}”`)
  return card
}

/** The card is back in the queue, for its stage's agent or anyone who claims it. */
function unclaimCard(canvasId: string, card: AgentTask) {
  card.agentName = ''
  card.color = colorFor(card.queuedBy ?? '')
  delete card.claimedAt
  persist.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
}

export function retryCard(canvasId: string, cardId: string, by: string, heldTask?: string): AgentTask | undefined {
  const card = (taskLog.get(canvasId) ?? []).find((t) => t.id === cardId && t.queuedBy)
  if (!card || card.endedAt) return card
  if (!card.failedAt) return card
  card.agentName = ''
  delete card.claimedAt
  delete card.failedAt
  delete card.failureReason
  delete card.heldTask
  if (heldTask) card.heldTask = heldTask
  persist.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  runLifecycle.cardRetried(canvasId, card, by)
  logActivity(canvasId, resolveActor({ name: by, kind: 'user' }), `retried a card: “${card.status}”`)
  wakeAgent(canvasId)
  return card
}

/* ------------------------------------------------------------------ */
/* Outside agents and the board: an MCP agent with edit access lists    */
/* the queued cards, claims one (the resident then leaves it alone),   */
/* works it and finishes it. Its run is the card's own (docs/runs.md). */
/* ------------------------------------------------------------------ */

/** Prompt cards no agent has taken yet: those left for `agent` by name first,
 *  then oldest first. Structured cards (a repository import, a drift review)
 *  need the resident's own runner. */
export function queuedCards(canvasId: string, agent?: string): { card: AgentTask; run: Run }[] {
  const waiting = (taskLog.get(canvasId) ?? [])
    .filter((t) => t.queuedBy && !t.kind && !t.agentName && !t.failedAt && !t.endedAt)
    .reverse()
    .map((card) => ({ card, run: runLifecycle.cardRun(canvasId, card) }))
    .filter(({ run }) => run.state === 'queued')
  const mine = ({ card }: { card: AgentTask }) => routeNames(card.route, agent)
  return [...waiting.filter(mine), ...waiting.filter((entry) => !mine(entry))]
}

/** The card a run is, on this canvas. */
function cardOfRun(canvasId: string, run: Run | undefined): AgentTask | undefined {
  if (!run || run.canvasId !== canvasId || !run.taskId) return undefined
  return (taskLog.get(canvasId) ?? []).find((t) => t.id === run.taskId && t.queuedBy)
}

export type CardClaim = { card: AgentTask; run: Run } | { error: string }

/**
 * An outside agent takes a queued card. Atomic: the card must still wait for
 * an agent, and once it carries this agent's name the resident never picks
 * it. The run moves to running under the agent, with a claim event.
 */
export function claimCard(canvasId: string, runId: string, actor: Actor, ownerId?: string): CardClaim {
  const run = getRun(runId)
  const card = cardOfRun(canvasId, run)
  if (!run || !card)
    return { error: `no board card with run id ${runId} on this canvas. list_queued_cards shows them.` }
  if (card.agentName) return { error: `run ${runId} is already taken by ${card.agentName}.` }
  if (card.kind) return { error: `run ${runId} is a ${card.kind} card that only Diazo works. Leave it in the queue.` }
  if (card.endedAt || card.failedAt || run.state !== 'queued')
    return { error: `run ${runId} is not waiting for an agent (it is ${run.state}).` }
  if (!routeAllows(card.route, actor.name))
    return { error: `run ${runId} is left for ${card.route?.agent}: only that agent can claim it.` }
  const held = externalRuns.claimOf(canvasId, actor.name)
  if (held)
    return { error: `${actor.name} already holds run ${held.id} (“${held.title}”). Call finish_card for it first.` }

  card.agentName = actor.name
  card.color = actor.color
  card.claimedAt = Date.now()
  persist.saveTask(canvasId, card)
  broadcast(canvasId, { type: 'task', task: card })
  const owner = { ...(ownerId ? { userId: ownerId } : {}), name: actor.owner ?? '' }
  externalRuns.claim({ canvasId, agent: actor.name, owner }, run.id, card.id)
  /* it runs on its own model, at an effort Diazo does not know */
  setRunEffort(run.id, undefined)
  runLifecycle.cardClaimed(canvasId, card, { by: actor.name, reason: `Claimed by ${actor.name}` })
  logActivity(canvasId, actor, `claimed a card: “${card.status}”`)
  return { card, run: getRun(run.id) ?? run }
}

/**
 * The agent that claimed a card closes it. Done moves the card on the way
 * the resident does (the next stage of its pipeline, or complete), with the
 * summary as its answer; failed pauses it for a person's Retry.
 */
export function finishClaimedCard(
  canvasId: string,
  runId: string,
  actor: Actor,
  ownerId: string | undefined,
  outcome: 'done' | 'failed',
  summary: string,
): CardClaim {
  const run = getRun(runId)
  const card = cardOfRun(canvasId, run)
  if (!run || !card) return { error: `no board card with run id ${runId} on this canvas.` }
  const holder = externalRuns.holderOf(runId)
  if (!holder) {
    if (run.state === 'stopped') {
      externalRuns.dropNotes(canvasId, actor.name, runId)
      return { error: `run ${runId} was stopped: stop working on it. The work done so far stays as it is.` }
    }
    const who = run.state === 'queued' ? 'back in the queue' : `${run.state}${run.agent ? ` with ${run.agent}` : ''}`
    return { error: `run ${runId} is not held by ${actor.name}: it is ${who}.` }
  }
  if (holder.agent !== actor.name || (holder.ownerId && holder.ownerId !== ownerId))
    return { error: `run ${runId} is held by ${holder.agent}; only it can finish the card.` }
  const clean = summary.trim()
  if (outcome === 'done') {
    externalRuns.finishing(runId, clean)
    agentSummary(canvasId, actor, clean)
    advanceCard(canvasId, card.id, actor)
  } else {
    const reason = clean || `${actor.name} could not finish this card. Retry when you are ready.`
    externalRuns.finishing(runId, '')
    runLifecycle.cardError(canvasId, card, reason)
    failCard(canvasId, card.id, reason)
  }
  return { card, run: getRun(runId) ?? run }
}

/** A claimed card whose agent left goes back to the queue as a new attempt,
 *  for the resident or another agent to take. */
function releaseCard(canvasId: string, card: AgentTask, agentName: string) {
  unclaimCard(canvasId, card)
  runLifecycle.cardReleased(canvasId, card, `${agentName} left before finishing. Back in the queue.`)
  setRunEffort(runLifecycle.cardRun(canvasId, card).id, toRunEffort(card.runner?.effort))
  logActivity(
    canvasId,
    resolveActor({ name: agentName, kind: 'agent' }),
    `left before finishing “${card.status}”: it is back in the queue`,
  )
  wakeAgent(canvasId)
}

/**
 * The process running a card's or an ask's run stopped before it finished
 * (server/runner.ts): its work goes back to the queue as a new attempt, for
 * the resident to start over. False when there is nothing left to resume (the
 * card or ask settled, or the run is not one of theirs).
 */
export function resumeLostRun(runId: string, reason: string): boolean {
  const run = getRun(runId)
  if (!run || run.state !== 'running') return false
  if (run.taskId) {
    const card = (taskLog.get(run.canvasId) ?? []).find((t) => t.id === run.taskId && t.queuedBy)
    if (!card || card.endedAt || card.failedAt) return false
    if (runLifecycle.openAskOf(run.id)) {
      /* it had asked, and stopped before it could wait: it does not ask again */
      awaitCardAnswer(run.canvasId, card.id, card.agentName)
      return true
    }
    unclaimCard(run.canvasId, card)
    runLifecycle.cardResumed(run.canvasId, card, reason)
  } else if (run.chatMessageId) {
    const m = chatById.get(run.chatMessageId)
    if (!m?.forAgent || m.answeredAt || m.failedAt) return false
    if (runLifecycle.openAskOf(run.id)) {
      /* it had asked, and stopped before it could wait: asking again would
         put the same question in the thread twice */
      awaitChatAnswer(m.id)
      return true
    }
    unclaimAsk(m)
    runLifecycle.chatResumed(m, reason)
  } else return false
  wakeAgent(run.canvasId)
  return true
}

/** The card or the ask of a run ended, and the process died before the run was
 *  told: it ends the way they did. */
export function endLikeItsWork(runId: string) {
  const run = getRun(runId)
  if (run?.state !== 'running') return
  const card = cardOfRun(run.canvasId, run)
  if (card?.failedAt) runLifecycle.cardFailed(run.canvasId, card, card.failureReason ?? 'The run did not finish.')
  else if (card?.endedAt) runLifecycle.cardDone(run.canvasId, card)
  const ask = run.chatMessageId ? chatById.get(run.chatMessageId) : undefined
  if (ask?.failedAt) runLifecycle.chatFailed(ask, ask.failureReason ?? 'The run did not finish.')
  else if (ask?.answeredAt && runLifecycle.openAskOf(run.id)) runLifecycle.chatWaits(ask)
  else if (ask?.answeredAt) runLifecycle.chatAnswered(ask)
}

/** A run the runner gives up on (lost too often, or past its time): it fails
 *  with the reason, and so does the card or ask it belongs to. */
export function failLostRun(runId: string, reason: string) {
  const run = getRun(runId)
  if (!run || run.state !== 'running') return
  emitRunEvent(run.id, { type: 'error', payload: { reason, retryable: true } })
  if (run.taskId) failCard(run.canvasId, run.taskId, reason)
  else if (run.chatMessageId) {
    failChatAsk(run.chatMessageId, reason)
    tellCardStopped(run.canvasId)
  }
  /* a run with no card or ask behind it, or one they no longer track */
  if (getRun(run.id)?.state === 'running') moveRun(run.id, 'failed', { error: reason })
  tellCardStopped(run.canvasId)
}

/* ------------------------------------------------------------------ */
/* Design history: a frame's HTML history is kept per BURST of edits,  */
/* not per write — a stream's chunks, an agent's tweak right after its  */
/* redesign, a human typing in the Inspector are each one burst. What  */
/* gets snapshotted is the state a burst starts from (where the burst  */
/* before it ended), so an agent's one-shot replace or stream can never */
/* leave itself as the only copy of a design. A full replace always    */
/* opens a burst; a small tweak joins the open one when the same actor */
/* made it within BURST_IDLE_MS.                                        */
/* ------------------------------------------------------------------ */

interface Burst {
  actor: Actor
  /** when this actor last wrote the frame's HTML */
  lastAt: number
}

const bursts = new Map<string, Burst>() // frameId -> the burst open on it
const BURST_IDLE_MS = 2 * 60_000

type PriorState = Pick<Frame, 'id' | 'canvasId' | 'html' | 'width' | 'height' | 'updatedAt' | 'updatedBy'>

/** The store mutates frames in place, so what a write replaces has to be
 *  captured before the write. */
function priorState(f: Frame): PriorState {
  const { id, canvasId, html, width, height, updatedAt, updatedBy } = f
  return { id, canvasId, html, width, height, updatedAt, updatedBy }
}

/** What wrote the frame: a person or an agent working on it, or a component
 *  or font change that reached it from elsewhere (`derived`). */
interface HtmlChange {
  /** a small edit, which may join the open burst */
  tweak: boolean
  derived?: boolean
}

/** Record that `actor` has just replaced the frame's design (its HTML, or its
 *  size). A small tweak may join the open burst; anything else starts a new
 *  one and files the state it replaced as a version. So does a run's first
 *  write to the frame, whatever its size: that version is what a review puts
 *  back (server/runFrames.ts). Returns the version filed, if any. */
function noteHtmlChange(prior: PriorState, actor: Actor, { tweak, derived }: HtmlChange): string | undefined {
  const first = !derived && runFrames.needsBefore(actor.runId, prior.id)
  const open = bursts.get(prior.id)
  const written = store.getFrame(prior.id)
  /* the frame's own stamp, which no two writes share: a version's place in
     the history tells which writes came after it */
  const now = Math.max(Date.now(), written?.updatedAt ?? 0)
  const joins =
    tweak &&
    !first &&
    open !== undefined &&
    open.actor.name === actor.name &&
    open.actor.kind === actor.kind &&
    open.actor.runId === actor.runId &&
    now - open.lastAt < BURST_IDLE_MS
  const filed = joins || (!prior.html && !first) ? undefined : fileState(prior, actor, open, first)
  bursts.set(prior.id, { actor, lastAt: now })
  if (!derived && written) runFrames.noteWritten(actor.runId, written, filed)
  return filed
}

/** File the state `actor` replaces as a version; `always` files it even when
 *  the newest version holds the same one, since somebody names it. */
function fileState(prior: PriorState, actor: Actor, open: Burst | undefined, always: boolean): string {
  const id = nanoid(10)
  /* the open burst wrote this state; without one (first write since boot)
     the frame's own stamp is the best attribution there is, even though a
     move or rename since may have refreshed it */
  persist.saveFrameVersion(
    {
      id,
      frameId: prior.id,
      canvasId: prior.canvasId,
      html: prior.html,
      width: prior.width,
      height: prior.height,
      savedAt: open?.lastAt ?? prior.updatedAt,
      savedBy: open?.actor.name ?? prior.updatedBy,
      savedByKind: open?.actor.kind,
      htmlBytes: prior.html.length,
      ...(actor.runId ? { runId: actor.runId } : {}),
    },
    { always },
  )
  return id
}

/** A resize alone is no version of a person's own burst, but one that takes
 *  over from somebody else's design is: the size is part of what a run left. */
function resizeTakesOver(frameId: string, actor: Actor): boolean {
  const open = bursts.get(frameId)
  return runFrames.needsBefore(actor.runId, frameId) || (open !== undefined && open.actor.runId !== actor.runId)
}

/** An outside agent's write under a card it claimed names that card's run, as
 *  the resident's writes name their execution. */
function underClaim(canvasId: string, actor: Actor): Actor {
  if (actor.runId || actor.kind !== 'agent') return actor
  const runId = externalRuns.claimedRunOf(canvasId, actor)
  return runId ? { ...actor, runId } : actor
}

export type RestoredFrame = {
  frame: Frame
  /** the complete state the restore replaced — a client mid-reveal only
   *  holds a partial copy, so this is what its undo must put back */
  replaced: Pick<Frame, 'html' | 'width' | 'height'>
  /** the version `replaced` was filed as; absent when nothing changed */
  replacedVersionId?: string
}

/** Put a frame back to one of its recorded versions (HTML and size; the name
 *  and position stay). null = no such version on this frame. The state being
 *  replaced is filed as a version first, so a restore is itself reversible. */
export async function restoreFrameVersion(
  frameId: string,
  versionId: string,
  actor: Actor,
): Promise<RestoredFrame | null | undefined> {
  const version = await persist.getFrameVersion(frameId, versionId)
  if (!version) return null
  return applyFrameVersion(version, actor)
}

/** Put a frame back to a version already read. Nothing here waits, so a
 *  revert of several frames lands whole. */
export function applyFrameVersion(version: FrameVersion, by: Actor): RestoredFrame | undefined {
  const frameId = version.frameId
  const before = store.getFrame(frameId)
  if (!before) return undefined
  const actor = underClaim(before.canvasId, by)
  const replaced = { html: before.html, width: before.width, height: before.height }
  if (before.html === version.html && before.width === version.width && before.height === version.height)
    return { frame: before, replaced }
  /* whoever restores takes over: any live stream or playback ends */
  finishStream(frameId, false)
  finishReveal(frameId)
  const prior = priorState(before)
  const prepared = prepareWrite(before.canvasId, frameId, version.html, before.html, actor.name)
  const patch = { html: prepared.html, width: version.width, height: version.height }
  const frame = store.updateFrame(frameId, patch, actor.name)
  if (!frame) return undefined
  const replacedVersionId = noteHtmlChange(prior, actor, { tweak: false })
  broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
  if (prepared.changed.length) propagateComponents(frame.canvasId, prepared.changed, actor, frameId)
  logActivity(frame.canvasId, actor, `restored “${frame.name}” to an earlier version by ${version.savedBy}`, frame.id)
  touch(frame.canvasId, actor, frame.id)
  return { frame, replaced, ...(replacedVersionId ? { replacedVersionId } : {}) }
}

export interface RemovedByRevert {
  /** the frame as it was */
  frame: Frame
  /** what brings it back: its place, and the version holding its design */
  removed: runFrames.RemovedFrame
}

/** Remove a frame a run created, its history kept and its last state filed:
 *  bringBackFrame undoes it. */
export function removeCreatedFrame(frameId: string, actor: Actor): RemovedByRevert | undefined {
  const live = store.getFrame(frameId)
  if (!live) return undefined
  finishStream(frameId, false)
  const versionId = fileState(priorState(live), actor, bursts.get(frameId), true)
  const { name, pageId, x, y, width, height, z, rotation, hidden, locked } = live
  const frame = deleteFrame(frameId, actor, { keepHistory: true })
  if (!frame) return undefined
  return { frame, removed: { name, pageId, x, y, width, height, z, rotation, hidden, locked, versionId } }
}

/** Bring back a frame a revert removed, at one of its versions, with the id
 *  it had. Undefined when that version, its canvas or its page is gone. */
export async function bringBackFrame(
  frameId: string,
  versionId: string,
  removed: runFrames.RemovedFrame,
  actor: Actor,
): Promise<Frame | undefined> {
  const version = await persist.getFrameVersion(frameId, versionId)
  if (!version || store.getFrame(frameId)) return undefined
  const { name, pageId, x, y, z, rotation, hidden, locked } = removed
  return createFrame(
    version.canvasId,
    {
      name,
      pageId,
      x,
      y,
      z,
      rotation,
      hidden,
      locked,
      width: version.width,
      height: version.height,
      html: version.html,
    },
    actor,
    { reveal: false, id: frameId },
  )
}

/* ------------------------------------------------------------------ */
/* Live rendering of agent writes.                                     */
/*                                                                     */
/* Streams (append_frame_html): every chunk broadcasts the moment it   */
/* arrives — viewers track the agent's real progress with no artificial*/
/* pacing. Stream state only carries the "designing…" badge, the       */
/* escape latch, and a timeout for agents that never send done=true.   */
/*                                                                     */
/* One-shot writes (set_frame_html, agent create_frame with html) play */
/* back as a short typewriter reveal so a paste reads as designing     */
/* rather than blinking in — drained against a fixed deadline so       */
/* playback time never grows with document size.                       */
/* ------------------------------------------------------------------ */

interface StreamState {
  actor: Actor
  /** the opening chunk was HTML-escaped: decode every chunk of this stream */
  escaped: boolean
  lastActivity: number
}

const streams = new Map<string, StreamState>() // frameId -> state

interface RevealState {
  actor: Actor
  /** how many chars of the frame's html are currently revealed to viewers */
  shown: number
  /** when the playback should have fully drained */
  deadline: number
}

const reveals = new Map<string, RevealState>() // frameId -> state

const TICK_MS = 80
const REVEAL_MIN_MS = 2500 // even a tiny one-shot plays for a beat
const REVEAL_MAX_MS = 5000 // even a huge one-shot lands within 5s
const REVEAL_CHARS_PER_MS = 8
const STREAM_IDLE_MS = 30_000

function revealDuration(chars: number): number {
  return Math.min(REVEAL_MAX_MS, Math.max(REVEAL_MIN_MS, chars / REVEAL_CHARS_PER_MS))
}

/** Make partially-revealed HTML paint sensibly. */
export function healPartialHtml(html: string): string {
  // drop a trailing half-written tag: "<div cla"
  const lastOpen = html.lastIndexOf('<')
  if (lastOpen > html.lastIndexOf('>')) html = html.slice(0, lastOpen)
  const lower = html.toLowerCase()
  // drop an unclosed <script> entirely — never run half-written JS
  const scriptAt = lower.lastIndexOf('<script')
  if (scriptAt !== -1 && lower.indexOf('</script', scriptAt) === -1) html = html.slice(0, scriptAt)
  // close an unclosed <style> so everything after it renders
  const styleAt = html.toLowerCase().lastIndexOf('<style')
  if (styleAt !== -1 && html.toLowerCase().indexOf('</style', styleAt) === -1) html += '</style>'
  return html
}

function commonPrefixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a[i] === b[i]) i++
  return i
}

/** Where two documents diverge, and how much they share at the start plus
 *  the end. An edit in one spot (a find/replace, typing in one element)
 *  leaves nearly everything shared however early in the document it sits;
 *  only a rewrite scores low. */
function sharedSpan(a: string, b: string): { prefix: number; shared: number } {
  const prefix = commonPrefixLen(a, b)
  const room = Math.min(a.length, b.length) - prefix
  let suffix = 0
  while (suffix < room && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  return { prefix, shared: prefix + suffix }
}

/** The canvas's frames being streamed into, for a client that joins meanwhile. */
export function openStreams(canvasId: string): Record<string, Actor> {
  const open: Record<string, Actor> = {}
  for (const [frameId, { actor }] of [...reveals, ...streams])
    if (store.getFrame(frameId)?.canvasId === canvasId) open[frameId] = actor
  return open
}

function startReveal(frame: Frame, actor: Actor, shown: number) {
  reveals.set(frame.id, { actor, shown, deadline: Date.now() + revealDuration(frame.html.length - shown) })
  broadcast(frame.canvasId, { type: 'frame:streaming', frameId: frame.id, active: true, actor })
}

function finishReveal(frameId: string) {
  const r = reveals.get(frameId)
  if (!r) return
  reveals.delete(frameId)
  const frame = store.getFrame(frameId)
  if (!frame) return
  broadcast(frame.canvasId, { type: 'frame:streaming', frameId, active: false, actor: r.actor })
  endAutoTask(frame.canvasId, r.actor)
}

function finishStream(frameId: string, logDone: boolean) {
  const s = streams.get(frameId)
  if (!s) return
  streams.delete(frameId)
  const current = store.getFrame(frameId)
  if (!current) return
  /* a stream that ends without its done chunk (the agent went idle, or a
     replace cut it off) still gets the faces of the library fonts it uses;
     a finished one already has them, and this is then a no-op */
  let renamed = current.html
  for (const rename of pendingRenames.get(frameId) ?? []) renamed = applyRename(renamed, rename)
  pendingRenames.delete(frameId)
  const html = withLibraryFaces(current.canvasId, renamed)
  /* compare the HTML, not the objects: updateFrame edits the frame in place */
  const htmlChanged = html !== current.html
  const frame = htmlChanged ? store.updateFrame(frameId, { html }, s.actor.name)! : current
  /* the store keeps what arrived; viewers get it healed, like every chunk,
     so a script cut off mid-way never runs in their frames */
  if (htmlChanged)
    broadcast(frame.canvasId, {
      type: 'frame:updated',
      frame: { ...frame, html: healPartialHtml(frame.html) },
      actor: s.actor,
    })
  broadcast(frame.canvasId, { type: 'frame:streaming', frameId, active: false, actor: s.actor })
  if (logDone) logActivity(frame.canvasId, s.actor, `finished designing “${frame.name}”`, frameId)
  endAutoTask(frame.canvasId, s.actor)
}

setInterval(() => {
  const now = Date.now()
  for (const [frameId, r] of reveals) {
    const frame = store.getFrame(frameId)
    if (!frame) {
      reveals.delete(frameId)
      continue
    }
    const total = frame.html.length
    const remaining = total - r.shown

    if (remaining <= 0) {
      /* fully revealed: emit the exact html and close */
      broadcast(frame.canvasId, { type: 'frame:updated', frame, actor: r.actor })
      finishReveal(frameId)
      continue
    }

    /* drain the rest evenly so the playback lands exactly at the deadline */
    const ticksLeft = Math.max(1, Math.ceil((r.deadline - now) / TICK_MS))
    r.shown = Math.min(total, r.shown + Math.ceil(remaining / ticksLeft))
    const partial = r.shown >= total ? frame.html : healPartialHtml(frame.html.slice(0, r.shown))
    broadcast(frame.canvasId, { type: 'frame:updated', frame: { ...frame, html: partial }, actor: r.actor })
  }
  expireIdleStreams(now)
}, TICK_MS)

/** An agent that died mid-stream never sends the last chunk, so its work is settled here: a
 *  component change skipped while it streamed, the stylesheets, a main written in the stream. */
export function expireIdleStreams(now = Date.now()) {
  for (const [frameId, s] of streams) {
    if (now - s.lastActivity <= STREAM_IDLE_MS) continue
    const before = store.getFrame(frameId)
    const prepared = before ? prepareWrite(before.canvasId, frameId, before.html, before.html, s.actor.name) : undefined
    if (before && prepared && prepared.html !== before.html) {
      const prior = priorState(before)
      const frame = store.updateFrame(frameId, { html: prepared.html }, s.actor.name)!
      noteHtmlChange(prior, s.actor, { tweak: true })
      /* viewers get it healed, like every chunk, so a script cut off mid-way never runs */
      broadcast(frame.canvasId, {
        type: 'frame:updated',
        frame: { ...frame, html: healPartialHtml(frame.html) },
        actor: s.actor,
      })
    }
    finishStream(frameId, false)
    if (before && prepared?.changed.length) propagateComponents(before.canvasId, prepared.changed, s.actor, frameId)
  }
}

/** A deleted frame held a component's main: the component points at another
 *  frame carrying the marker if there is one, else at no main, so the catalog
 *  never hands out a frame that is gone. */
function releaseMains(canvasId: string, frameId: string, actor: Actor) {
  for (const def of store.getComponents(canvasId)) {
    if (def.mainFrameId !== frameId) continue
    const marker = `${COMPONENT_ATTR}="${def.id}"`
    const elsewhere = store.getCanvas(canvasId)?.frames.find((frame) => frame.html.includes(marker))
    const released = { ...def, mainFrameId: elsewhere?.id ?? null, updatedAt: Date.now(), updatedBy: actor.name }
    store.saveComponent(canvasId, released)
    broadcastComponent(canvasId, released, actor)
  }
}

/* ------------------------------------------------------------------ */
/* Components: every frame write passes through prepareFrameHtml, and  */
/* a main that changed reaches every frame that uses it.               */
/* ------------------------------------------------------------------ */

const componentIssues = new Map<string, ComponentIssue[]>()

/** What the last write to this frame had to say about its components; reading clears it. */
export function takeComponentIssues(frameId: string): ComponentIssue[] {
  const issues = componentIssues.get(frameId) ?? []
  componentIssues.delete(frameId)
  return issues
}

function prepareWrite(canvasId: string, frameId: string, html: string, priorHtml: string, by: string) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return { html, changed: [] as ComponentDef[] }
  const prepared = prepareFrameHtml(canvas, frameId, html, by, priorHtml)
  if (prepared.issues.length) componentIssues.set(frameId, prepared.issues)
  else componentIssues.delete(frameId)
  /* no new revision, so no propagation either: only "Go to main" needs to hear of it */
  for (const def of prepared.moved) broadcastComponent(canvasId, def, resolveActor({ name: by, kind: 'user' }))
  /* faces after the components: an expanded <doop-use> may name a library family */
  return { ...prepared, html: withLibraryFaces(canvasId, prepared.html) }
}

/** A component's own line in the activity feed. */
export function logComponent(canvasId: string, actor: Actor, line: string) {
  logActivity(canvasId, actor, line)
  touch(canvasId, actor)
}

export function broadcastComponent(canvasId: string, component: ComponentDef, actor: Actor) {
  broadcast(canvasId, { type: 'component', id: component.id, component, actor })
}

/** Write markup that only marks the frame up (ids, library markers):
 *  sign-off stands, no version is filed; viewers get the frame. */
export function annotateFrame(frameId: string, html: string, actor: Actor): Frame | undefined {
  const frame = store.updateFrame(frameId, { html }, actor.name, { annotation: true })
  if (frame) broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
  return frame
}

/** A library started, changed or stopped (server/libraries.ts). */
export function broadcastLibrary(canvasId: string, library: LibraryInfo | null, actor: Actor) {
  broadcast(canvasId, { type: 'library', library, actor })
}

export function broadcastComponentDeleted(canvasId: string, id: string, actor: Actor) {
  broadcast(canvasId, { type: 'component', id, component: null, actor })
}

export interface PropagationReport {
  components: string[]
  frames: { id: string; name: string; approvalLost: boolean }[]
}

/** A main changed: bring every frame using it up to date, and tell the room. Frames
 *  mid-stream catch up when their stream ends, since prepareFrameHtml upgrades instances. */
export function propagateComponents(
  canvasId: string,
  changed: ComponentDef[],
  actor: Actor,
  originFrameId?: string,
): PropagationReport {
  const report: PropagationReport = { components: [], frames: [] }
  const queue = [...changed]
  const seen = new Set<string>()
  const touched = new Map<string, PropagationReport['frames'][number]>()
  for (let def = queue.shift(); def; def = queue.shift()) {
    if (seen.has(def.id)) continue
    seen.add(def.id)
    report.components.push(def.name)
    broadcast(canvasId, { type: 'component', id: def.id, component: def, actor })
    const canvas = store.getCanvas(canvasId)
    if (!canvas) break
    for (const frame of [...canvas.frames]) {
      if (frame.id === originFrameId && !seen.has(`origin:${frame.id}`)) {
        seen.add(`origin:${frame.id}`)
        continue
      }
      /* a one-shot reveal is only playback of what is already stored, so it updates like any frame */
      if (streams.has(frame.id) || !referencesComponent(frame.html, def.id)) continue
      const prepared = prepareFrameHtml(canvas, frame.id, frame.html, actor.name, frame.html)
      queue.push(...prepared.changed)
      /* the ordinary write's font pass too: a main that took up a library family
         brings its face along to every frame it reaches */
      const html = withLibraryFaces(canvasId, prepared.html)
      if (html === frame.html) continue
      const prior = priorState(frame)
      const wasApproved = frame.approval?.status === 'ready_for_dev'
      const updated = store.updateFrame(frame.id, { html }, actor.name)
      if (!updated) continue
      noteHtmlChange(prior, actor, { tweak: true, derived: true })
      broadcast(canvasId, { type: 'frame:updated', frame: updated, actor })
      touched.set(frame.id, {
        id: frame.id,
        name: frame.name,
        approvalLost: wasApproved || !!touched.get(frame.id)?.approvalLost,
      })
    }
  }
  report.frames = [...touched.values()]
  if (report.frames.length) {
    const lost = report.frames.filter((frame) => frame.approvalLost).length
    const count = report.frames.length
    logActivity(
      canvasId,
      actor,
      `updated ${report.components.map((name) => `“${name}”`).join(', ')} in ${count} frame${count === 1 ? '' : 's'}${
        lost ? `; ${lost} approved frame${lost === 1 ? '' : 's'} now need${lost === 1 ? 's' : ''} review` : ''
      }`,
    )
    touch(canvasId, actor)
  }
  return report
}

/** A finished document with the @font-face rules for the canvas's library
 *  fonts it uses (shared/fonts.ts) and the stylesheet link for the hosted
 *  fonts it names (shared/webFonts.ts), so naming a family is all it takes. */
function withLibraryFaces(canvasId: string, html: string): string {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return html
  const library = fontsForCanvas(canvas)
  /* tokens first: a family named only through a font token is then in the
     document for the font scan to find */
  const withTokens = withTokenBlock(html, canvas.tokens ?? [], canvas.tokenThemes ?? [])
  return withWebFontLinks(withFontFaces(withTokens, library), library)
}

export function appendFrameHtml(
  frameId: string,
  chunk: string,
  by: Actor,
  opts: { start?: boolean; done?: boolean } = {},
): Frame | undefined {
  const before = store.getFrame(frameId)
  if (!before) return undefined
  const actor = underClaim(before.canvasId, by)

  const starting = opts.start || !streams.has(frameId)
  /* an agent that escapes its opening chunk escapes the whole stream, so latch
     the verdict there: a chunk mid-design can hold a legitimate `&lt;` (a code
     sample) and must never be sniffed on its own */
  const escaped = starting ? looksEscapedHtml(chunk) : (streams.get(frameId)?.escaped ?? false)
  const piece = escaped ? decodeEscapedHtml(chunk) : chunk
  const canvas = store.getCanvas(before.canvasId)
  const expanded = canvas ? prepareChunk(canvas, piece, opts.start ? '' : before.html) : piece
  /* the last chunk settles the whole document: a <doop-use> split across
     chunks, the component stylesheets, a main written in the stream, the
     faces of the library fonts it names */
  const joined = opts.start ? expanded : before.html + expanded
  const prepared = opts.done
    ? prepareWrite(before.canvasId, frameId, joined, before.html, actor.name)
    : { html: joined, changed: [] as ComponentDef[] }
  const html = prepared.html
  const prior = priorState(before)
  const frame = store.updateFrame(frameId, { html }, actor.name)!
  /* the opening chunk replaces the design; every later one extends this burst */
  noteHtmlChange(prior, actor, { tweak: !starting })

  if (starting) {
    finishReveal(frameId) /* a live stream overrides any one-shot playback in flight */
    streams.set(frameId, { actor, escaped, lastActivity: Date.now() })
    broadcast(frame.canvasId, { type: 'frame:streaming', frameId, active: true, actor })
    logActivity(frame.canvasId, actor, `is designing “${frame.name}” live…`, frameId)
    autoTask(frame.canvasId, actor, `Designing “${frame.name}”`, frameId)
  }
  const s = streams.get(frameId)!
  s.lastActivity = Date.now()
  s.escaped = escaped

  /* the chunk renders the moment it arrives — viewers see the agent's real progress */
  broadcast(frame.canvasId, {
    type: 'frame:updated',
    frame: opts.done ? frame : { ...frame, html: healPartialHtml(frame.html) },
    actor,
  })
  if (opts.done) {
    finishStream(frameId, true)
    if (prepared.changed.length) propagateComponents(frame.canvasId, prepared.changed, actor, frameId)
    emitCanvasEvent(frame.canvasId, { type: 'frame.updated', frame, actor })
  }

  touch(frame.canvasId, actor, frameId)
  return frame
}

/* ------------------------------------------------------------------ */

export function setCanvasPages(canvasId: string, pages: import('../shared/types.ts').CanvasPageInfo[], actor: Actor) {
  const saved = store.setPages(canvasId, pages)
  const next = saved?.pages ?? pages
  broadcast(canvasId, { type: 'canvas:pages', pages: next, actor })
  for (const guide of saved?.dropped ?? []) broadcast(canvasId, { type: 'guide', id: guide.id, guide: null, actor })
  /* a page that went away takes its timeline: peers drop it too */
  for (const comp of saved?.droppedCompositions ?? []) {
    broadcast(canvasId, { type: 'composition', pageId: comp.pageId, composition: null, actor })
  }
  return next
}

/* ---- Motion Studio: a page's timeline (shared/motion.ts) ---- */

/**
 * Create or replace a page's composition (validated upstream). Revision is
 * stamped here: a fresh timeline is 1, a replace bumps. Peers get the full
 * document — multiplayer timeline edits land like page list changes.
 */
export function setComposition(canvasId: string, body: CompositionBody, pageId: string, actor: Actor): Composition {
  const existing = store.getComposition(canvasId, pageId)
  const comp: Composition = {
    ...(existing ?? newComposition({ canvasId, pageId, body, updatedBy: actor.name, now: Date.now() })),
    duration: body.duration,
    fps: body.fps,
    width: body.width,
    height: body.height,
    posterTime: body.posterTime,
    tracks: body.tracks,
    direction: body.direction,
    motionBlur: body.motionBlur,
    revision: (existing?.revision ?? 0) + 1,
    updatedAt: Date.now(),
    updatedBy: actor.name,
  }
  if (comp.posterTime === undefined) delete comp.posterTime
  if (comp.direction === undefined) delete comp.direction
  if (comp.motionBlur === undefined) delete comp.motionBlur
  const saved = store.setComposition(canvasId, comp, { name: actor.name, kind: actor.kind, runId: actor.runId })
  broadcast(canvasId, { type: 'composition', pageId, composition: saved, actor })
  touch(canvasId, actor)
  return saved
}

/** Apply patch ops to a page's composition, atomically: one bad op fails the
 *  whole batch. Peers get the resulting document. */
export function patchComposition(
  canvasId: string,
  pageId: string,
  ops: readonly CompositionOp[],
  actor: Actor,
): { ok: true; composition: Composition } | { ok: false; error: string } {
  const existing = store.getComposition(canvasId, pageId)
  if (!existing) return { ok: false, error: 'the page has no composition — create one first' }
  const applied = applyCompositionOps(existing, ops)
  if (!applied.ok) return { ok: false, error: applied.error }
  const comp: Composition = {
    ...applied.value,
    revision: existing.revision + 1,
    updatedAt: Date.now(),
    updatedBy: actor.name,
  }
  const saved = store.setComposition(canvasId, comp, { name: actor.name, kind: actor.kind, runId: actor.runId })
  broadcast(canvasId, { type: 'composition', pageId, composition: saved, actor })
  touch(canvasId, actor)
  return { ok: true, composition: saved }
}

/** Remove a page's timeline; peers get `composition: null`. */
export function deleteComposition(canvasId: string, pageId: string, actor: Actor): boolean {
  const removed = store.deleteComposition(canvasId, pageId)
  if (!removed) return false
  broadcast(canvasId, { type: 'composition', pageId, composition: null, actor })
  touch(canvasId, actor)
  return true
}

/** Add one page at the end of the canvas, named `name`, with a fresh id; peers
 *  get the page list. Returns the new page and the whole list. */
export function createCanvasPage(canvasId: string, name: string, actor: Actor) {
  const canvas = store.canvases.get(canvasId)
  if (!canvas) return undefined
  const pages = canvasPages(canvas)
  if (pages.length >= maxPages(canvas)) throw new PageLimitError(maxPages(canvas))
  const page = { id: nanoid(10), name }
  return { page, pages: setCanvasPages(canvasId, [...pages, page], actor) }
}

/** Point a page's prototype flow at a frame (or clear it); peers get the page list. */
export function setFlowStart(canvasId: string, pageId: string, frameId: string | null, actor: Actor) {
  const pages = store.setFlowStart(canvasId, pageId, frameId)
  if (pages) broadcast(canvasId, { type: 'canvas:pages', pages, actor })
  return pages
}

/** Paint a page's canvas a colour of its own (or clear it); peers get the page list. */
export function setPageBackground(canvasId: string, pageId: string, background: string | null, actor: Actor) {
  const pages = store.setPageBackground(canvasId, pageId, background)
  if (pages) broadcast(canvasId, { type: 'canvas:pages', pages, actor })
  return pages
}

/** Add or move a ruler guide; peers see it at once. Guides are view
 *  furniture, not design content, so the canvas stays as recently edited
 *  as it was and no activity is logged. */
export function setGuide(canvasId: string, guide: CanvasGuide, actor: Actor) {
  const saved = store.setGuide(canvasId, guide)
  if (saved) broadcast(canvasId, { type: 'guide', id: saved.id, guide: saved, actor })
  return saved
}

export function deleteGuide(canvasId: string, guideId: string, actor: Actor) {
  if (store.deleteGuide(canvasId, guideId)) broadcast(canvasId, { type: 'guide', id: guideId, guide: null, actor })
}

/** Copy a page with its frames; peers get the page list and each new frame. */
export async function duplicatePage(canvasId: string, pageId: string, actor: Actor) {
  const copy = await store.duplicatePage(canvasId, pageId, actor.name)
  if (!copy) return undefined
  broadcast(canvasId, { type: 'canvas:pages', pages: copy.pages, actor })
  for (const guide of copy.guides) broadcast(canvasId, { type: 'guide', id: guide.id, guide, actor })
  for (const frame of copy.frames) {
    broadcast(canvasId, { type: 'frame:created', frame, actor })
    emitCanvasEvent(canvasId, { type: 'frame.created', frame, actor })
  }
  logActivity(canvasId, actor, `duplicated page “${copy.source.name}” as “${copy.page.name}”`)
  touch(canvasId, actor)
  return copy
}

export function createFrame(
  canvasId: string,
  input: {
    name: string
    pageId?: string
    x?: number
    y?: number
    width?: number
    height?: number
    html?: string
    demo?: boolean
    hidden?: boolean
    locked?: boolean
    z?: number
    rotation?: number
  },
  by: Actor,
  /** `reveal: false` shows an agent's frame at once: a placed image is not a
   *  design to watch being written, and is no task on the board. `id` is the
   *  one a frame brought back had (bringBackFrame). */
  { reveal = true, id }: { reveal?: boolean; id?: string } = {},
): Frame | undefined {
  const actor = underClaim(canvasId, by)
  if (input.html !== undefined) {
    /* no id yet: a main marker arriving in a new frame is a copy of that main */
    const prepared = prepareWrite(canvasId, '', repairEscapedHtml(input.html), '', actor.name)
    input = { ...input, html: prepared.html }
  }
  const frame = store.createFrame(canvasId, input, actor.name, id)
  if (!frame) return undefined
  const createIssues = takeComponentIssues('')
  if (createIssues.length) componentIssues.set(frame.id, createIssues)
  bursts.set(frame.id, { actor, lastAt: frame.createdAt })
  runFrames.noteCreated(actor.runId, frame)
  if (reveal && actor.kind === 'agent' && frame.html.length > 0) {
    /* agent one-shot creation still plays back as a reveal */
    broadcast(canvasId, { type: 'frame:created', frame: { ...frame, html: '' }, actor })
    startReveal(frame, actor, 0)
    autoTask(canvasId, actor, `Designing “${frame.name}”`, frame.id, true)
  } else {
    broadcast(canvasId, { type: 'frame:created', frame, actor })
  }
  logActivity(canvasId, actor, `created frame “${frame.name}”`, frame.id)
  touch(canvasId, actor, frame.id)
  emitCanvasEvent(canvasId, { type: 'frame.created', frame, actor })
  return frame
}

/** `replace` marks a deliberate whole-document write (set_frame_html): it
 *  always opens a history burst, even when the new document keeps most of
 *  the old one's wrapper — only the reveal-or-morph choice stays similarity
 *  based. Without it a write is judged by how much it changed. */
export function updateFrame(
  frameId: string,
  patch: Partial<
    Pick<Frame, 'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'html' | 'hidden' | 'locked' | 'z' | 'rotation'>
  >,
  by: Actor,
  opts: { replace?: boolean } = {},
): Frame | undefined {
  const before = store.getFrame(frameId)
  if (!before) return undefined
  const actor = underClaim(before.canvasId, by)
  let changedComponents: ComponentDef[] = []
  if (patch.html !== undefined) {
    const prepared = prepareWrite(before.canvasId, frameId, repairEscapedHtml(patch.html), before.html, actor.name)
    patch = { ...patch, html: prepared.html }
    changedComponents = prepared.changed
  }
  const prevName = before.name
  const prevPageId = before.pageId
  const prevHtml = before.html
  const prevHidden = !!before.hidden
  const prevLocked = !!before.locked
  const prior = priorState(before)
  const frame = store.updateFrame(frameId, patch, actor.name)
  if (!frame) return undefined

  const htmlChanged = patch.html !== undefined && patch.html !== prevHtml
  const { prefix, shared } = htmlChanged ? sharedSpan(prevHtml, frame.html) : { prefix: 0, shared: 0 }
  /* mostly-unchanged replace (small tweak): the client morphs the live DOM
     in place, so a reveal would only add churn — and the design history
     files one version per burst of tweaks, not one per keystroke */
  const smallTweak = htmlChanged && shared >= frame.html.length * 0.5 && shared >= prevHtml.length * 0.5
  const resized = prior.width !== frame.width || prior.height !== frame.height
  if (htmlChanged) noteHtmlChange(prior, actor, { tweak: smallTweak && !opts.replace })
  else if (resized && resizeTakesOver(frameId, actor)) noteHtmlChange(prior, actor, { tweak: false })
  if (htmlChanged && actor.kind === 'agent') {
    finishStream(frameId, false) /* a full replace ends an open append stream */
    const openReveal = reveals.get(frameId)
    if (openReveal) {
      /* new content mid-playback: rewind to the divergence and re-arm the deadline */
      openReveal.actor = actor
      openReveal.shown = Math.min(openReveal.shown, prefix)
      openReveal.deadline = Date.now() + revealDuration(frame.html.length - openReveal.shown)
      trackTaskFrame(frame.canvasId, actor, frameId)
    } else if (smallTweak) {
      broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
      logActivity(frame.canvasId, actor, `tweaked the design of “${frame.name}”`, frame.id)
      autoTask(frame.canvasId, actor, `Tweaking “${frame.name}”`, frameId)
    } else {
      startReveal(frame, actor, prefix)
      logActivity(frame.canvasId, actor, `updated the design of “${frame.name}”`, frame.id)
      autoTask(frame.canvasId, actor, `Redesigning “${frame.name}”`, frameId)
    }
  } else {
    if (htmlChanged) {
      /* a human takes over: cancel any live stream or playback */
      finishStream(frameId, false)
      finishReveal(frameId)
    }
    broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
    if (htmlChanged) {
      logActivity(frame.canvasId, actor, `updated the design of “${frame.name}”`, frame.id)
    } else if (patch.name !== undefined && patch.name !== prevName) {
      logActivity(frame.canvasId, actor, `renamed “${prevName}” to “${frame.name}”`, frame.id)
    } else if (patch.hidden !== undefined && !!patch.hidden !== prevHidden) {
      logActivity(frame.canvasId, actor, `${frame.hidden ? 'hid' : 'showed'} frame “${frame.name}”`, frame.id)
    }
  }
  /* a lock change is its own line, whatever else the same update carried */
  if (patch.locked !== undefined && !!patch.locked !== prevLocked) {
    logActivity(frame.canvasId, actor, `${frame.locked ? 'locked' : 'unlocked'} “${frame.name}”`, frame.id)
  }

  if (changedComponents.length) propagateComponents(frame.canvasId, changedComponents, actor, frameId)
  /* outbound hooks hear design, name, size and page changes; a drag or a restack is not one */
  const reshaped = (patch.name !== undefined && patch.name !== prevName) || resized || prevPageId !== frame.pageId
  if (htmlChanged || reshaped) emitCanvasEvent(frame.canvasId, { type: 'frame.updated', frame, actor })
  touch(frame.canvasId, actor, frame.id)
  return frame
}

/** Several frames' places in the stack at once (the Layers panel renumbering
 *  a page, or undoing that): every frame is checked before any is written,
 *  so the order changes whole or not at all. Undefined when a frame is
 *  gone or on another canvas. Not a design edit: no activity line. */
export function restackFrames(canvasId: string, writes: StackWrite[], actor: Actor): Frame[] | undefined {
  if (writes.some((w) => store.getFrame(w.id)?.canvasId !== canvasId)) return undefined
  const frames = writes.map((w) => store.updateFrame(w.id, { z: w.z }, actor.name)!)
  for (const frame of frames) broadcast(canvasId, { type: 'frame:updated', frame, actor })
  touch(canvasId, actor, frames[0]?.id)
  return frames
}

/** The statuses a frame's canvas offers: its workspace's, or the defaults. */
export function frameStatusesFor(canvasId: string): FrameStatus[] {
  return frameStatusesOf(store.getCanvas(canvasId)?.workspaceId)
}

/** A frame's status as agents read it (shared/frameStatuses.ts statusView),
 *  against its canvas's statuses; the defaults for a frame not on a canvas. */
export function frameStatusView(frame: { canvasId?: string; approval?: Frame['approval'] }): FrameStatusView {
  return statusView(frame.approval, frame.canvasId ? frameStatusesFor(frame.canvasId) : DEFAULT_FRAME_STATUSES)
}

/** A workspace changed its frame statuses: every canvas of it hears the list. */
export function broadcastFrameStatuses(workspaceId: string, canvasIds: Iterable<string>) {
  const statuses = frameStatusesOf(workspaceId)
  for (const canvasId of canvasIds) {
    if (store.getCanvas(canvasId)?.workspaceId === workspaceId)
      broadcast(canvasId, { type: 'frame-statuses', statuses })
  }
}

/** Who moves a frame to a status: the person, and the agent that does it
 *  for them when one does. */
export interface StatusBy {
  user: { id: string; name: string }
  agent?: Actor
}

/** Set a frame's status (shared/frameStatuses.ts). A status is a human call,
 *  separate from ordinary frame editing; entering a signed-off category
 *  (approved, done) is a sign-off of the version the person saw. An agent may
 *  set it for the person it works for: the status stays theirs (`approvedBy`),
 *  with the agent recorded as `approvedVia` and as the actor of the broadcast
 *  and activity line. The first draft status clears the record. */
export function setFrameStatus(frameId: string, status: FrameStatus, { user, agent }: StatusBy): Frame | undefined {
  const current = store.getFrame(frameId)
  if (!current) return undefined
  const statuses = frameStatusesFor(current.canvasId)
  const before = frameStatusOf(current.approval, statuses)
  if (before.id === status.id && !isReopened(current.approval)) return current
  const actor = agent ?? resolveActor({ name: user.name, kind: 'user' })
  const approval = statusRecord(status, statuses, {
    user,
    agentName: agent?.name,
    at: Math.max(Date.now(), current.updatedAt + 1),
    frameUpdatedAt: current.updatedAt,
  })
  const frame = store.updateFrame(frameId, { approval }, actor.name)!
  broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
  logActivity(
    frame.canvasId,
    actor,
    `moved “${frame.name}” to ${status.name}${agent ? ` for ${user.name}` : ''}`,
    frameId,
  )
  return frame
}

/** Sign a frame off (the workspace's first approved status) or move it back to
 *  its first draft status: the pre-statuses toggle. */
export function setFrameApproval(
  frameId: string,
  ready: boolean,
  user: { id: string; name: string },
  agent?: Actor,
): Frame | undefined {
  const current = store.getFrame(frameId)
  if (!current) return undefined
  if (ready && isApproved(current.approval)) return current
  const status = findFrameStatus(frameStatusesFor(current.canvasId), ready ? 'approved' : 'draft')!
  return setFrameStatus(frameId, status, { user, agent })
}

/** An agent's status request (MCP set_frame_approval): `status` names one the
 *  way findFrameStatus reads it (a name, an id, a category, or the legacy
 *  ready_for_dev / draft). */
export function agentSetFrameStatus(
  frameId: string,
  status: string,
  user: { id: string; name: string },
  agent: Actor,
): { ok: true; frame: Frame; status: FrameStatus } | { ok: false; error: string } {
  const current = store.getFrame(frameId)
  if (!current) return { ok: false, error: `no frame with id ${frameId}` }
  const statuses = frameStatusesFor(current.canvasId)
  const target = findFrameStatus(statuses, status)
  if (!target)
    return {
      ok: false,
      error: `no frame status “${status}” on this canvas; its statuses are ${statuses.map((s) => `“${s.name}” (${s.category})`).join(', ')}`,
    }
  if (isSignOff(target.category) && isFrameStreaming(frameId))
    return { ok: false, error: 'the design is still streaming — wait for it to finish before signing it off' }
  const frame = setFrameStatus(frameId, target, { user, agent })
  return frame ? { ok: true, frame, status: target } : { ok: false, error: `no frame with id ${frameId}` }
}

/** Record a lint pass and tell the room — a small dedicated message rather
 *  than frame:updated, since the design itself never moved. No activity
 *  line: lint is bookkeeping, not design work. */
export function setFrameLint(frameId: string, lint: Frame['lint'], actor: Actor): Frame | undefined {
  const frame = store.setFrameLint(frameId, lint)
  if (frame && lint) broadcast(frame.canvasId, { type: 'frame:lint', frameId, lint, actor })
  return frame
}

/** Record a frame-checks pass and tell the room (`frame:checks`), the same
 *  bookkeeping path as setFrameLint. */
export function setFrameChecks(frameId: string, checks: Frame['checks'], actor: Actor): Frame | undefined {
  const frame = store.setFrameChecks(frameId, checks)
  if (frame && checks) broadcast(frame.canvasId, { type: 'frame:checks', frameId, checks, actor })
  return frame
}

export function isFrameStreaming(frameId: string): boolean {
  return streams.has(frameId) || reveals.has(frameId)
}

/** Whether any frame on the canvas has a stream or playback open, which
 *  keeps the canvas's frame HTML in memory (store.evictIdle). */
export function isCanvasStreaming(canvasId: string): boolean {
  for (const frameId of [...streams.keys(), ...reveals.keys()]) {
    if (store.getFrame(frameId)?.canvasId === canvasId) return true
  }
  return false
}

/** `keepHistory` is a revert's removal: the frame's versions stay, and the
 *  caller records the decision (removeCreatedFrame). */
export function deleteFrame(
  frameId: string,
  by: Actor,
  { keepHistory = false }: { keepHistory?: boolean } = {},
): Frame | undefined {
  /* close any live stream or playback while the frame still exists,
     so their auto “Designing…” tasks end with it */
  finishStream(frameId, false)
  finishReveal(frameId)
  const frame = store.deleteFrame(frameId, { keepHistory })
  if (!frame) return undefined
  const actor = underClaim(frame.canvasId, by)
  unsavedStamps.delete(frameId)
  bursts.delete(frameId)
  thumbs.purge(frameId)
  broadcast(frame.canvasId, { type: 'frame:deleted', frameId, actor })
  releaseMains(frame.canvasId, frameId, actor)
  logActivity(frame.canvasId, actor, `deleted frame “${frame.name}”`, frame.id)
  touch(frame.canvasId, actor, null)
  if (!keepHistory) void runLifecycle.frameDeleted(frame, actor.name)
  return frame
}

function forgetCanvas(canvasId: string, c: Canvas) {
  for (const f of c.frames) {
    thumbs.purge(f.id)
    bursts.delete(f.id)
  }
  broadcast(canvasId, { type: 'canvas:deleted' })
  dropRenderJobs(canvasId)
  taskLog.delete(canvasId)
  feedbackLog.delete(canvasId)
  commentLog.delete(canvasId)
  reviewLog.delete(canvasId)
  activityLog.delete(canvasId)
  decisionLog.delete(canvasId)
  proposalLog.delete(canvasId)
}

/** Remove a canvas with everything attached to it; viewers are told to leave. */
export function deleteCanvas(canvasId: string): boolean {
  const c = store.deleteCanvas(canvasId)
  if (!c) return false
  forgetCanvas(canvasId, c)
  return true
}

/** Rust deleted the rows (canvas owner trial, DIA-60-7): memory, room and
 *  logs follow here, nothing is written. */
export function forgetRustDeletedCanvas(canvasId: string): boolean {
  const c = store.deleteCanvas(canvasId, false)
  if (!c) return false
  forgetCanvas(canvasId, c)
  return true
}

/** "Set as thumbnail": the frame Home and search preview the canvas by, or
 *  null to go back to the default (its most recently edited frame). Undefined
 *  when the canvas or the frame on it is gone. */
export function setCanvasThumbnail(canvasId: string, frameId: string | null, actor: Actor) {
  const canvas = store.setThumbnail(canvasId, frameId)
  if (!canvas) return undefined
  broadcast(canvasId, { type: 'canvas:thumbnail', frameId, actor })
  const frame = frameId ? store.getFrame(frameId) : undefined
  logActivity(
    canvasId,
    actor,
    frame ? `set “${frame.name}” as the canvas thumbnail` : 'reset the canvas thumbnail',
    frame?.id,
  )
  return canvas
}

export function renameCanvas(canvasId: string, name: string, actor: Actor) {
  /* the same name changes nothing, so nobody is told it did */
  const current = store.getCanvas(canvasId)
  if (current?.name === name) return current
  const canvas = store.renameCanvas(canvasId, name)
  if (!canvas) return undefined
  broadcast(canvasId, { type: 'canvas:renamed', name, actor })
  logActivity(canvasId, actor, `renamed the canvas to “${name}”`)
  return canvas
}

/** Rust renamed the canvas and its memory already has the new name: the
 *  room and the log follow (canvas owner trial, DIA-60-7). */
export function rustRenamedCanvas(canvasId: string, name: string, actor: Actor) {
  broadcast(canvasId, { type: 'canvas:renamed', name, actor })
  logActivity(canvasId, actor, `renamed the canvas to “${name}”`)
}

/** Rust set or reset the thumbnail (canvas owner trial, DIA-60-7). */
export function rustSetCanvasThumbnail(
  canvasId: string,
  frameId: string | null,
  frameName: string | undefined,
  actor: Actor,
) {
  broadcast(canvasId, { type: 'canvas:thumbnail', frameId, actor })
  logActivity(
    canvasId,
    actor,
    frameName ? `set “${frameName}” as the canvas thumbnail` : 'reset the canvas thumbnail',
    frameName ? (frameId ?? undefined) : undefined,
  )
}

/* ------------------------------------------------------------------ */
/* Design guidelines: named markdown docs on a canvas (brand rules,    */
/* style recipes). Written mostly for agents; humans read/edit them    */
/* in the Guidelines panel.                                            */
/* ------------------------------------------------------------------ */

export const MAX_GUIDELINE_CHARS = 24_000
export const MAX_GUIDELINE_DOCS = 20
export const GUIDELINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
export const MAX_GUIDELINE_TITLE_CHARS = 80

/** Display name of a design guide: the pretty title, else the prettified slug. */
export function guidelineTitle(doc: Pick<GuidelineDoc, 'name' | 'title'>): string {
  return doc.title ?? doc.name.replace(/-/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
}

/** First heading or non-empty line — the one-liner shown before an agent
 *  decides whether to fetch the full doc. */
export function guidelineSummary(doc: GuidelineDoc): string {
  for (const raw of doc.markdown.split('\n')) {
    const line = raw.replace(/^#+\s*/, '').trim()
    if (line) return line.length > 120 ? line.slice(0, 117) + '…' : line
  }
  return ''
}

/** Upsert (or, with empty markdown, delete) a design doc. Returns the doc,
 *  null for a deletion, undefined when the canvas is missing; throws on
 *  invalid input with a message meant for the caller's error channel. */
export function setGuideline(
  canvasId: string,
  name: string,
  markdown: string,
  actor: Actor,
  pos?: { x: number; y: number },
  title?: string,
): GuidelineDoc | null | undefined {
  const slug = name.trim().toLowerCase()
  if (!GUIDELINE_NAME_RE.test(slug))
    throw new Error(`invalid doc name “${name}” — use a lowercase slug like "feature-image" (a-z, 0-9, hyphens)`)
  const clean = markdown.replace(/\r\n/g, '\n').trim()
  if (clean.length > MAX_GUIDELINE_CHARS)
    throw new Error(`doc is ${clean.length} chars — the limit is ${MAX_GUIDELINE_CHARS}`)
  const cleanTitle =
    title === undefined ? undefined : title.replace(/\s+/g, ' ').trim().slice(0, MAX_GUIDELINE_TITLE_CHARS)

  if (!clean) {
    const existing = store.getGuidelines(canvasId).find((d) => d.name === slug)
    if (!store.deleteGuideline(canvasId, slug)) return store.getCanvas(canvasId) ? null : undefined
    persist.saveGuidelineVersion(canvasId, slug, '', actor.name, Date.now())
    broadcast(canvasId, { type: 'guidelines', name: slug, doc: null, actor })
    logActivity(canvasId, actor, `deleted the design guide “${existing ? guidelineTitle(existing) : slug}”`)
    touch(canvasId, actor)
    return null
  }

  const existing = store.getGuidelines(canvasId)
  if (!existing.some((d) => d.name === slug) && existing.length >= MAX_GUIDELINE_DOCS)
    throw new Error(`this canvas already has ${MAX_GUIDELINE_DOCS} design guides — delete one first`)
  const doc = store.setGuideline(canvasId, slug, clean, actor.name, pos, cleanTitle)
  if (!doc) return undefined
  persist.saveGuidelineVersion(canvasId, slug, clean, actor.name, doc.updatedAt)
  broadcast(canvasId, { type: 'guidelines', name: slug, doc, actor })
  logActivity(canvasId, actor, `updated the design guide “${guidelineTitle(doc)}”`)
  touch(canvasId, actor)
  return doc
}

/** Patch design-guide metadata (card position, display title) without touching
 *  the content: no version snapshot, position changes make no activity noise. */
export function patchGuideline(
  canvasId: string,
  name: string,
  patch: { x?: number; y?: number; title?: string },
  actor: Actor,
): boolean {
  const clean: { x?: number; y?: number; title?: string } = {}
  if (patch.x !== undefined || patch.y !== undefined) {
    if (!Number.isFinite(patch.x) || !Number.isFinite(patch.y)) return false
    clean.x = patch.x
    clean.y = patch.y
  }
  if (patch.title !== undefined)
    clean.title = patch.title.replace(/\s+/g, ' ').trim().slice(0, MAX_GUIDELINE_TITLE_CHARS)
  if (Object.keys(clean).length === 0) return false
  const doc = store.patchGuideline(canvasId, name.trim().toLowerCase(), clean)
  if (!doc) return false
  broadcast(canvasId, { type: 'guidelines', name: doc.name, doc, actor })
  if (clean.title !== undefined) logActivity(canvasId, actor, `renamed a design guide to “${guidelineTitle(doc)}”`)
  return true
}

/* ------------------------------------------------------------------ */
/* Canvas skills (shared/skills.ts): named know-how agents load on     */
/* demand. Same write gate as guidelines: they become instructions.    */
/* ------------------------------------------------------------------ */

/** Upsert a skill, or delete it with an empty body. Returns the skill, null
 *  for a deletion, undefined when the canvas is missing; throws with a
 *  message meant for the caller on invalid input. */
export function setSkill(
  canvasId: string,
  input: { name: string; description?: string; markdown: string },
  actor: Actor,
): CanvasSkill | null | undefined {
  const name = skillSlug(input.name)
  if (!SKILL_NAME_RE.test(name))
    throw new Error(`invalid skill name “${input.name}” — use a lowercase slug like "pricing-page"`)
  const markdown = input.markdown.replace(/\r\n/g, '\n').trim()
  const existing = store.getSkills(canvasId).find((s) => s.name === name)
  if (!markdown) {
    if (!store.deleteSkill(canvasId, name)) return store.getCanvas(canvasId) ? null : undefined
    broadcast(canvasId, { type: 'skill', name, skill: null, actor })
    logActivity(canvasId, actor, `deleted the skill /${name}`)
    touch(canvasId, actor)
    return null
  }
  if (markdown.length > MAX_SKILL_CHARS)
    throw new Error(`skill is ${markdown.length} chars — the limit is ${MAX_SKILL_CHARS}`)
  const description = (input.description ?? existing?.description ?? '').replace(/\s+/g, ' ').trim()
  if (!description) throw new Error('a skill needs a description: one line saying when to use it')
  if (description.length > MAX_SKILL_DESCRIPTION_CHARS)
    throw new Error(`the description is ${description.length} chars — the limit is ${MAX_SKILL_DESCRIPTION_CHARS}`)
  if (!existing && store.getSkills(canvasId).length >= MAX_SKILLS)
    throw new Error(`this canvas already has ${MAX_SKILLS} skills — delete one first`)
  const skill = store.setSkill(canvasId, { name, description, markdown }, actor.name)
  if (!skill) return undefined
  broadcast(canvasId, { type: 'skill', name, skill, actor })
  logActivity(canvasId, actor, `${existing ? 'updated' : 'added'} the skill /${name}`)
  touch(canvasId, actor)
  return skill
}

/** The `# Canvas skills` block an agent's prompt carries: the list it picks
 *  from, then the full text of the skills the ask names as `/name`. */
export function skillsBrief(canvasId: string, askText: string, canvas?: Canvas): string {
  const skills = canvas ? (canvas.skills ?? []) : store.getSkills(canvasId)
  if (!skills.length) return ''
  const invoked = invokedSkills(askText, skills)
  const list = skills.map((s) => `- ${s.name}: ${s.description}`).join('\n')
  const loaded = invoked
    .map((name) => skills.find((s) => s.name === name))
    .filter((s): s is CanvasSkill => !!s)
    .map((s) => `## /${s.name}\n\n${s.markdown}`)
    .join('\n\n')
  return (
    `# Canvas skills\nThis canvas keeps named know-how for its agents. When your task matches a skill's description, ` +
    `call get_skill with its name before you start and follow it.\n\n${list}` +
    (loaded ? `\n\nThe person asked for these skills, already loaded — follow them:\n\n${loaded}` : '')
  )
}

/* Per-process memory of which agents have read a canvas's design docs —
   worst case after a restart is one extra nudge, same trade-off as the
   task log's announce tracking. */
const guidelinesSeen = new Set<string>()

export function markGuidelinesSeen(canvasId: string, agentName: string) {
  guidelinesSeen.add(`${canvasId}:${agentName}`)
}

export function hasSeenGuidelines(canvasId: string, agentName: string): boolean {
  return guidelinesSeen.has(`${canvasId}:${agentName}`)
}

/* ------------------------------------------------------------------ */
/* Design tokens: a canvas's named design values (shared/designTokens) */
/* — CSS custom properties frames use as var(--name). A change rewrites */
/* the managed block in every frame that names the token.              */
/* ------------------------------------------------------------------ */

function tokenError(name: string, message: string): TokenResult {
  return { name, result: 'error', message }
}

/** Why a value cannot be written, or null when it can: the literal is one
 *  clean declaration, an alias names a token that exists (in the canvas or
 *  earlier in the same batch) and does not loop back. */
function valueProblem(
  tokens: readonly DesignToken[],
  name: string,
  value: string,
  themes: Record<string, string> = {},
): string | null {
  for (const candidate of [value, ...Object.values(themes)]) {
    const target = aliasOf(candidate)
    if (!target) continue
    if (target === name) return 'a token cannot alias itself'
    if (!tokens.some((t) => t.name === target)) return `aliases ${target}, which does not exist — create it first`
  }
  const probe: DesignToken[] = [
    ...tokens.filter((t) => t.name !== name),
    { name, type: 'color', value, themes, order: 0, updatedAt: 0, updatedBy: '' },
  ]
  /* a chain is followed per theme, each token under its value there */
  const every = new Set<string | undefined>([undefined])
  for (const token of probe) for (const theme of Object.keys(token.themes ?? {})) every.add(theme)
  for (const theme of every) {
    if (resolveToken(probe, name, theme) === null)
      return theme ? `aliasing would loop in ${theme}` : 'aliasing would loop'
  }
  return null
}

/** The theme values of an input, normalized: null when one is unusable or
 *  the theme name is not one, undefined when none were given. A null entry
 *  (an edit) removes that theme's value. */
function cleanThemes(
  value: unknown,
): { themes: Record<string, string>; removed: string[] } | undefined | { error: string } {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { error: 'themes must be an object' }
  const themes: Record<string, string> = {}
  const removed: string[] = []
  for (const [theme, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isThemeName(theme)) return { error: `invalid theme name “${theme}” — use a lowercase slug like "dark"` }
    if (raw === null) {
      removed.push(theme)
      continue
    }
    const text = normalizeTokenValue(raw)
    if (text === null) return { error: `invalid value for theme ${theme} — one CSS value, no semicolons or braces` }
    themes[theme] = text
  }
  return { themes, removed }
}

/** Declare any theme a token names that the canvas does not have yet. */
function declareThemes(canvasId: string, themes: Record<string, string>, by: string): string | null {
  const known = store.getTokenThemes(canvasId)
  const fresh = Object.keys(themes).filter((theme) => !known.includes(theme))
  if (!fresh.length) return null
  if (known.length + fresh.length > MAX_TOKEN_THEMES) return `a canvas has at most ${MAX_TOKEN_THEMES} token themes`
  store.setTokenThemes(canvasId, [...known, ...fresh], by)
  return null
}

function cleanDescription(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > MAX_TOKEN_DESCRIPTION ? null : text
}

/** Names of the tokens a frame uses, directly: what a token edit must restyle. */
export function tokenUsage(canvasId: string): Map<string, number> {
  const counts = new Map<string, number>()
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return counts
  for (const token of canvas.tokens ?? []) {
    counts.set(token.name, canvas.frames.filter((f) => usesToken(f.html, token.name)).length)
  }
  return counts
}

/** Rewrite every frame whose managed token block no longer matches the
 *  canvas's tokens (and, on a rename, the references to the old name). An
 *  annotation write: nothing a reviewer signed off on moved, so sign-off
 *  stands and no version is filed. Returns how many frames changed. */
type TokenRename = { kind: 'token' | 'theme'; from: string; to: string }

/** Renames a frame with an open append stream still has to take: applied
 *  when the stream closes, done chunk or idle. */
const pendingRenames = new Map<string, TokenRename[]>()

function applyRename(html: string, rename: TokenRename): string {
  return rename.kind === 'token'
    ? renameTokenRefs(html, rename.from, rename.to)
    : renameThemeAttrs(html, rename.from, rename.to)
}

function restyleTokenFrames(canvasId: string, actor: Actor, rename?: TokenRename): number {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return 0
  let changed = 0
  for (const frame of [...canvas.frames]) {
    /* an open append stream gets its block, and any rename, with its done chunk */
    if (streams.has(frame.id)) {
      if (rename) pendingRenames.set(frame.id, [...(pendingRenames.get(frame.id) ?? []), rename])
      continue
    }
    let html = frame.html
    if (rename) html = applyRename(html, rename)
    html = withLibraryFaces(canvasId, html)
    if (html === frame.html) continue
    const prevHtml = frame.html
    const updated = store.updateFrame(frame.id, { html }, actor.name, { annotation: true })
    if (!updated) continue
    /* the frame lives on — its stored previews are dropped, not the frame's
       right to have any (thumbs.invalidate, not purge) */
    thumbs.invalidate(frame.id)
    const openReveal = reveals.get(frame.id)
    if (openReveal) {
      /* mid-playback: rewind to where the documents diverge, as a rewrite does */
      openReveal.shown = Math.min(openReveal.shown, sharedSpan(prevHtml, updated.html).prefix)
      openReveal.deadline = Date.now() + revealDuration(updated.html.length - openReveal.shown)
    } else broadcast(canvasId, { type: 'frame:updated', frame: updated, actor })
    changed++
  }
  return changed
}

function renameTokenRefs(html: string, from: string, to: string): string {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return html.replace(new RegExp(`var\\(\\s*${escaped}(?=\\s*[,)])`, 'g'), `var(${to}`)
}

function tokenSummary(results: TokenResult[], verb: string): string {
  const names = results.filter((r) => r.result !== 'error').map((r) => r.name)
  if (!names.length) return ''
  return names.length <= 3
    ? `${verb} the design token${names.length > 1 ? 's' : ''} ${names.join(', ')}`
    : `${verb} ${names.length} design tokens`
}

/** Add tokens; one result per entry, errors in-band so a batch with one bad
 *  entry still lands the rest. Returns undefined when the canvas is missing. */
export function createTokens(canvasId: string, inputs: unknown[], actor: Actor): TokenResult[] | undefined {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return undefined
  const results: TokenResult[] = []
  const accepted: {
    name: string
    type: TokenType
    value: string
    themes?: Record<string, string>
    description?: string
  }[] = []
  const pending: DesignToken[] = [...(canvas.tokens ?? [])]
  for (const raw of inputs) {
    const input = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
    const name = normalizeTokenName(input.name)
    if (!isTokenName(name)) {
      results.push(tokenError(name || '?', `invalid name “${name}” — letters, digits, hyphens and underscores only`))
      continue
    }
    if (!isTokenType(input.type)) {
      results.push(tokenError(name, `unknown token type “${String(input.type)}”`))
      continue
    }
    const value = normalizeTokenValue(input.value)
    if (value === null) {
      results.push(tokenError(name, 'invalid value — one CSS value, no semicolons or braces'))
      continue
    }
    const description = cleanDescription(input.description)
    if (description === null) {
      results.push(tokenError(name, `description must be text under ${MAX_TOKEN_DESCRIPTION} characters`))
      continue
    }
    if (pending.some((t) => t.name === name)) {
      results.push(tokenError(name, 'a token with this name already exists — change it with set_tokens'))
      continue
    }
    if (pending.length >= MAX_TOKENS) {
      results.push(tokenError(name, `this canvas already has ${MAX_TOKENS} tokens`))
      continue
    }
    const cleaned = cleanThemes(input.themes)
    if (cleaned && 'error' in cleaned) {
      results.push(tokenError(name, cleaned.error))
      continue
    }
    const themes = cleaned?.themes ?? {}
    const problem = valueProblem(pending, name, value, themes)
    if (problem) {
      results.push(tokenError(name, problem))
      continue
    }
    const declared = declareThemes(canvasId, themes, actor.name)
    if (declared) {
      results.push(tokenError(name, declared))
      continue
    }
    const token: DesignToken = { name, type: input.type, value, order: pending.length + 1, updatedAt: 0, updatedBy: '' }
    pending.push(token)
    accepted.push({
      name,
      type: input.type,
      value,
      ...(Object.keys(themes).length ? { themes } : {}),
      ...(description ? { description } : {}),
    })
    results.push({ name, result: 'created' })
  }
  if (accepted.length) {
    store.setTokens(canvasId, accepted, actor.name)
    /* frames that already name the token (a recreate, an agent that wrote
       var() first) start resolving it now */
    const restyled = restyleTokenFrames(canvasId, actor)
    broadcast(canvasId, {
      type: 'tokens',
      tokens: store.getTokens(canvasId),
      themes: store.getTokenThemes(canvasId),
      actor,
    })
    const summary = tokenSummary(results, 'added')
    logActivity(
      canvasId,
      actor,
      restyled ? `${summary} (${restyled} frame${restyled === 1 ? '' : 's'} restyled)` : summary,
    )
    touch(canvasId, actor)
  }
  return results
}

/** Change, rename or delete tokens by name, in order; one result per entry.
 *  Every frame naming a changed token is restyled before this returns. */
export function setTokens(canvasId: string, edits: TokenEdit[], actor: Actor): TokenResult[] | undefined {
  if (!store.getCanvas(canvasId)) return undefined
  const results: TokenResult[] = []
  const renames: TokenRename[] = []
  let touched = 0
  for (const edit of edits) {
    const tokens = store.getTokens(canvasId)
    const name = normalizeTokenName(edit.name)
    const token = tokens.find((t) => t.name === name)
    if (!token) {
      results.push(tokenError(name || '?', `no token named “${name}”`))
      continue
    }
    if (edit.delete) {
      const dependant = tokens.find(
        (t) => aliasOf(t.value) === name || Object.values(t.themes ?? {}).some((v) => aliasOf(v) === name),
      )
      if (dependant) {
        results.push(tokenError(name, `${dependant.name} aliases it — change that token first`))
        continue
      }
      store.deleteToken(canvasId, name)
      results.push({ name, result: 'deleted' })
      touched++
      continue
    }
    const type = edit.type === undefined ? token.type : edit.type
    if (!isTokenType(type)) {
      results.push(tokenError(name, `unknown token type “${String(edit.type)}”`))
      continue
    }
    const value = edit.value === undefined ? token.value : normalizeTokenValue(edit.value)
    if (value === null) {
      results.push(tokenError(name, 'invalid value — one CSS value, no semicolons or braces'))
      continue
    }
    const description = cleanDescription(edit.description)
    if (description === null) {
      results.push(tokenError(name, `description must be text under ${MAX_TOKEN_DESCRIPTION} characters`))
      continue
    }
    const cleaned = cleanThemes(edit.themes)
    if (cleaned && 'error' in cleaned) {
      results.push(tokenError(name, cleaned.error))
      continue
    }
    const themes = { ...(token.themes ?? {}), ...(cleaned?.themes ?? {}) }
    for (const theme of cleaned?.removed ?? []) delete themes[theme]
    const problem = valueProblem(tokens, name, value, themes)
    if (problem) {
      results.push(tokenError(name, problem))
      continue
    }
    /* every check before any write: a refused edit changes nothing */
    let newName = name
    if (edit.newName !== undefined && normalizeTokenName(edit.newName) !== name) {
      newName = normalizeTokenName(edit.newName)
      if (!isTokenName(newName)) {
        results.push(tokenError(name, `invalid name “${newName}” — letters, digits, hyphens and underscores only`))
        continue
      }
      if (tokens.some((t) => t.name === newName)) {
        results.push(tokenError(name, `a token named ${newName} already exists`))
        continue
      }
    }
    const declared = declareThemes(canvasId, themes, actor.name)
    if (declared) {
      results.push(tokenError(name, declared))
      continue
    }
    if (newName !== name) {
      store.renameToken(canvasId, name, newName, actor.name)
      /* every var() reference to the old name in another token's values
         follows it, whole-value aliases and references inside expressions alike */
      const referencing = store
        .getTokens(canvasId)
        .filter((t) => [t.value, ...Object.values(t.themes ?? {})].some((v) => usesToken(v, name)))
        .map((t) => ({
          name: t.name,
          type: t.type,
          value: renameTokenRefs(t.value, name, newName),
          themes: Object.fromEntries(
            Object.entries(t.themes ?? {}).map(([theme, v]) => [theme, renameTokenRefs(v, name, newName)]),
          ),
          description: t.description,
        }))
      if (referencing.length) store.setTokens(canvasId, referencing, actor.name)
      renames.push({ kind: 'token', from: name, to: newName })
    }
    store.setTokens(
      canvasId,
      [
        {
          name: newName,
          type,
          value,
          themes,
          description: description === undefined ? token.description : description,
          ...(typeof edit.order === 'number' && Number.isFinite(edit.order) ? { order: edit.order } : {}),
        },
      ],
      actor.name,
    )
    results.push({ name: newName, result: 'updated' })
    touched++
  }
  if (touched) {
    let restyled = 0
    for (const rename of renames) restyled += restyleTokenFrames(canvasId, actor, rename)
    restyled += restyleTokenFrames(canvasId, actor)
    broadcast(canvasId, {
      type: 'tokens',
      tokens: store.getTokens(canvasId),
      themes: store.getTokenThemes(canvasId),
      actor,
    })
    const summary = tokenSummary(results, 'changed')
    logActivity(
      canvasId,
      actor,
      restyled ? `${summary} (${restyled} frame${restyled === 1 ? '' : 's'} restyled)` : summary,
    )
    touch(canvasId, actor)
  }
  return results
}

/** Replace the canvas's token themes (order included): a theme that leaves
 *  takes its values with it, and every frame is restyled. Throws on bad
 *  input with a message for the caller's error channel. */
export function setTokenThemes(
  canvasId: string,
  themes: unknown,
  actor: Actor,
  renames: unknown = [],
): string[] | undefined {
  if (!store.getCanvas(canvasId)) return undefined
  if (!Array.isArray(themes)) throw new Error('themes must be an array of names')
  if (!Array.isArray(renames)) throw new Error('renames must be an array of { from, to }')
  /* every check runs against a simulated list before anything is written,
     so a bad request changes nothing */
  const before = store.getTokenThemes(canvasId)
  let simulated = [...before]
  const moves: { from: string; to: string }[] = []
  for (const raw of renames) {
    const entry = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
    const from = typeof entry.from === 'string' ? entry.from.trim().toLowerCase() : ''
    const to = typeof entry.to === 'string' ? entry.to.trim().toLowerCase() : ''
    if (!isThemeName(to)) throw new Error(`invalid theme name “${String(entry.to)}” — use a lowercase slug like "dark"`)
    if (from === to) continue
    if (!simulated.includes(from)) throw new Error(`no theme named “${from}”`)
    if (simulated.includes(to)) throw new Error(`a theme named “${to}” already exists`)
    simulated = simulated.map((theme) => (theme === from ? to : theme))
    moves.push({ from, to })
  }
  const names: string[] = []
  for (const raw of themes) {
    const theme = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (!isThemeName(theme)) throw new Error(`invalid theme name “${String(raw)}” — use a lowercase slug like "dark"`)
    if (!names.includes(theme)) names.push(theme)
  }
  if (names.length > MAX_TOKEN_THEMES) throw new Error(`a canvas has at most ${MAX_TOKEN_THEMES} token themes`)
  const same = simulated.length === names.length && simulated.every((theme, i) => theme === names[i])
  if (same && !moves.length) return names

  let restyled = 0
  for (const move of moves) {
    store.renameTokenTheme(canvasId, move.from, move.to, actor.name)
    restyled += restyleTokenFrames(canvasId, actor, { kind: 'theme', ...move })
  }
  if (!same) store.setTokenThemes(canvasId, names, actor.name)
  restyled += restyleTokenFrames(canvasId, actor)
  broadcast(canvasId, { type: 'tokens', tokens: store.getTokens(canvasId), themes: names, actor })
  logActivity(
    canvasId,
    actor,
    `set the token themes to ${names.length ? names.join(', ') : 'none'}${restyled ? ` (${restyled} frame${restyled === 1 ? '' : 's'} restyled)` : ''}`,
  )
  touch(canvasId, actor)
  return names
}

/* ------------------------------------------------------------------ */
/* Design memory: pinned reference frames (exemplars), captured        */
/* decisions (addressed feedback), and distiller proposals (rule edits */
/* a human accepts into a guide or dismisses). The guides above are    */
/* the distilled layer; this is everything upstream of them.           */
/* ------------------------------------------------------------------ */

export const MAX_REFERENCES = 12

const decisionLog = new Map<string, DesignDecision[]>() // canvasId -> newest first
const proposalLog = new Map<string, MemoryProposal[]>() // canvasId -> newest first

export function getDecisions(canvasId: string): DesignDecision[] {
  return decisionLog.get(canvasId) ?? []
}

export function getProposals(canvasId: string): MemoryProposal[] {
  return proposalLog.get(canvasId) ?? []
}

/** Record a settled design decision and poke the distiller. Deterministic and
 *  silent in the activity feed — the client toasts "Saved to Memory" instead. */
function captureDecision(
  canvasId: string,
  input: { text: string; source: DesignDecision['source']; frameId?: string; from: string; agentName?: string },
): DesignDecision {
  const decision: DesignDecision = {
    id: nanoid(8),
    text: input.text,
    source: input.source,
    ...(input.frameId ? { frameId: input.frameId } : {}),
    from: input.from,
    ...(input.agentName ? { agentName: input.agentName } : {}),
    at: Date.now(),
  }
  const list = decisionLog.get(canvasId) ?? []
  list.unshift(decision)
  if (list.length > 100) list.length = 100
  decisionLog.set(canvasId, list)
  saveDecision(canvasId, decision, true)
  /* generalize the raw words into a preference, then maybe propose a rule
     (both no-ops without an API key). Dynamic import: distill depends on
     this module. */
  import('./distill.ts').then((d) => d.onDecision(canvasId, decision.id)).catch(() => {})
  return decision
}

function saveDecision(canvasId: string, decision: DesignDecision, announce: boolean): void {
  if (env.CANVAS_OWNER === 'rust') {
    void writeCanvasDecisionInRust(canvasId, decision, announce).catch((error: unknown) => {
      console.error('[canvas] decision not saved in Rust:', error instanceof Error ? error.message : error)
    })
    return
  }
  persist.saveDecision(canvasId, decision)
  if (announce) broadcast(canvasId, { type: 'decision', decision })
}

/** The summarizer generalized a decision — attach it and re-broadcast
 *  (clients upsert by id, so open panels and toasts update in place). */
export function setDecisionSummary(canvasId: string, id: string, summary: string) {
  const decision = getDecisions(canvasId).find((d) => d.id === id)
  if (!decision) return
  decision.summary = summary
  saveDecision(canvasId, decision, true)
}

/** A connected agent reports a design decision its human made in conversation
 *  (the save_decision MCP tool) — the only party that hears that channel is
 *  the agent, so it is the reporter. Throws on bad input; returns undefined
 *  when the canvas is missing, null when it was a duplicate re-report. */
export function recordChatDecision(canvasId: string, text: string, actor: Actor): DesignDecision | null | undefined {
  if (!store.getCanvas(canvasId)) return undefined
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) throw new Error('decision text is empty')
  if (clean.length > MAX_DECISION_CHARS)
    throw new Error(
      `decision is ${clean.length} chars — save one decision and its rationale per call, at most ${MAX_DECISION_CHARS} characters; split longer feedback into separate calls by topic`,
    )
  /* agents re-tell things; the same words land in Memory once */
  if (getDecisions(canvasId).some((d) => d.text === clean)) return null
  return captureDecision(canvasId, {
    text: clean,
    source: 'chat',
    from: actor.owner ?? actor.name,
    agentName: actor.name,
  })
}

/** A model duel was settled: the kept entry is the decision, in Memory like
 *  any other, pointing at the frame that won. */
export function recordDuelDecision(canvasId: string, text: string, frameId: string, actor: Actor): DesignDecision {
  return captureDecision(canvasId, {
    text: text.slice(0, MAX_DECISION_CHARS),
    source: 'duel',
    frameId,
    from: actor.name,
  })
}

/** Pin a frame to Memory as a style reference. Throws with a caller-facing
 *  message on limits; returns undefined when canvas/frame are missing. */
export function pinReference(canvasId: string, frameId: string, actor: Actor): MemoryReference | undefined {
  const frame = store.getFrame(frameId)
  if (!frame || frame.canvasId !== canvasId) return undefined
  const existing = store.getReferences(canvasId)
  if (existing.some((r) => r.frameId === frameId && r.html === frame.html)) {
    throw new Error('this frame is already pinned to Memory in its current state')
  }
  if (existing.length >= MAX_REFERENCES)
    throw new Error(`Memory already holds ${MAX_REFERENCES} references — unpin one first`)
  const ref = store.addReference(canvasId, frame, actor.name)
  if (!ref) return undefined
  broadcast(canvasId, { type: 'reference', id: ref.id, reference: ref, actor })
  logActivity(canvasId, actor, `pinned “${frame.name}” to Memory as a style reference`, frameId)
  return ref
}

export function unpinReference(canvasId: string, id: string, actor: Actor): boolean {
  const ref = store.deleteReference(canvasId, id)
  if (!ref) return false
  broadcast(canvasId, { type: 'reference', id, reference: null, actor })
  logActivity(canvasId, actor, `unpinned the reference “${ref.title}” from Memory`)
  return true
}

/** Decisions the distiller has not consumed yet. */
export function undistilledDecisions(canvasId: string): DesignDecision[] {
  return getDecisions(canvasId).filter((d) => !d.distilledAt)
}

/** Mark decisions consumed by a distiller run — even a run that produced no
 *  proposal, so the same set is never re-analyzed forever. */
export function markDecisionsDistilled(canvasId: string, ids: string[]) {
  const now = Date.now()
  for (const d of getDecisions(canvasId)) {
    if (ids.includes(d.id)) {
      d.distilledAt = now
      saveDecision(canvasId, d, false)
    }
  }
}

/** The distiller proposed a rule: store it pending and show it to the room. */
export function addProposal(
  canvasId: string,
  input: { guideName: string; guideTitle?: string; rule: string; rationale: string; basedOn: string[] },
): MemoryProposal {
  const proposal: MemoryProposal = {
    id: nanoid(8),
    guideName: input.guideName,
    ...(input.guideTitle ? { guideTitle: input.guideTitle } : {}),
    rule: input.rule,
    rationale: input.rationale,
    basedOn: input.basedOn,
    at: Date.now(),
    status: 'pending',
  }
  const list = proposalLog.get(canvasId) ?? []
  list.unshift(proposal)
  if (list.length > 100) list.length = 100
  proposalLog.set(canvasId, list)
  persist.saveProposal(canvasId, proposal)
  broadcast(canvasId, { type: 'proposal', proposal })
  return proposal
}

/** A human accepted (rule lands in the guide, versioned like any edit) or
 *  dismissed a proposal. */
export function resolveProposal(
  canvasId: string,
  proposalId: string,
  accept: boolean,
  actor: Actor,
): MemoryProposal | undefined {
  const proposal = getProposals(canvasId).find((p) => p.id === proposalId)
  if (!proposal || proposal.status !== 'pending') return proposal
  if (accept) {
    const guide = store.getGuidelines(canvasId).find((d) => d.name === proposal.guideName)
    const markdown = guide
      ? `${guide.markdown}\n\n${proposal.rule}`
      : `# ${proposal.guideTitle ?? guidelineTitle({ name: proposal.guideName })}\n\n${proposal.rule}`
    setGuideline(canvasId, proposal.guideName, markdown, actor, undefined, guide ? undefined : proposal.guideTitle)
  }
  proposal.status = accept ? 'accepted' : 'dismissed'
  proposal.resolvedBy = actor.name
  proposal.resolvedAt = Date.now()
  persist.saveProposal(canvasId, proposal)
  broadcast(canvasId, { type: 'proposal', proposal })
  if (accept) logActivity(canvasId, actor, `accepted a Memory rule into “${proposal.guideName}”`)
  return proposal
}

/** Speech room updates contain no credentials or engine diagnostics. */
export function speechProgress(canvasId: string, job: import('../shared/speech.ts').SpeechJob) {
  broadcast(canvasId, { type: 'speech:progress', job })
}
export function mediaTranscribed(
  canvasId: string,
  mediaId: string,
  transcript: import('../shared/motionMedia.ts').Transcript,
) {
  broadcast(canvasId, { type: 'media:transcribed', mediaId, transcript })
}
