import express from 'express'
import { eq, inArray } from 'drizzle-orm'
import { db } from './db/index.ts'
import * as t from './db/schema.ts'
import { loadCanvasForResync } from './db/persist.ts'
import { canvasChanged, readsVersions, versionsSecret } from './canvasVersions.ts'
import { rustIsInFront } from './rustFront.ts'
import { store } from './store.ts'
import {
  forgetRustDeletedCanvas,
  resolveActor,
  getComments,
  rustChatAction,
  rustCommentAdded,
  rustCommentsRemoved,
  rustCommentsUpdated,
  rustCommentsUpserted,
  rustRenamedCanvas,
  rustReviewRemoved,
  rustReviewSaved,
  rustFeedbackAction,
  rustTaskAction,
  rustSetCanvasThumbnail,
  wakeAgent,
} from './actions.ts'
import { emitCanvasEvent } from './events.ts'
import type { Review } from '../shared/reviewInk.ts'
import { emailShare } from './canvasShares.ts'
import { notifyUsers } from './userEvents.ts'
import { copyLibrary } from './libraries.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import { env } from './env.ts'
import type {
  Canvas,
  CanvasGuide,
  CanvasPageInfo,
  CommunityCategory,
  ElementComment,
  ChatMessage,
  Frame,
  GuidelineDoc,
  ServerMessage,
} from '../shared/types.ts'

/**
 * For the canvas lifecycle Rust owns under the trial setting
 * `DIAZO_TEST_CANVAS_OWNER=1` (DIA-60-7). Rust writes the canvas tables;
 * Node's memory and open rooms follow the events it sends, without writing a
 * canvas row. Deleting a canvas asks Node first for the rows it still owns.
 * The native Rust room (DIA-60-6) and the owner mode (DIA-60-8) take over.
 */

interface CanvasOwnerEvent {
  id?: string
  kind: string
  canvasId?: string
  canvas?: Canvas
  copiedFrom?: string | null
  name?: string
  updatedAt?: number
  actor?: { name?: string; clientId?: string } | import('../shared/types.ts').Actor
  linkAccess?: string
  frameId?: string | null
  frameName?: string | null
  userId?: string
  addedAt?: number
  inviter?: { name?: string; email?: string } | null
  workspaceId?: string | null
  ownerId?: string
  publishedAt?: number
  description?: string | null
  category?: string | null
  pages?: CanvasPageInfo[]
  guides?: CanvasGuide[]
  tokenThemes?: string[]
  tokens?: DesignToken[]
  doc?: GuidelineDoc | null
  comment?: ElementComment
  comments?: ElementComment[]
  thread?: ElementComment[]
  commentIds?: string[]
  action?: string
  actorKind?: string
  mentions?: string[]
  by?: string
  frame?: Frame
  wake?: boolean
  chatMessage?: ChatMessage
  tasks?: import('../shared/types.ts').AgentTask[]
  task?: import('../shared/types.ts').AgentTask
  feedbacks?: import('../shared/types.ts').TaskFeedback[]
  feedback?: import('../shared/types.ts').TaskFeedback
  context?: { threadId?: string; pageId?: string; kind?: import('../shared/runs.ts').RunKind }
  reason?: string
  status?: string
  chatThread?: ChatMessage[]
  planMessage?: ChatMessage
  planThread?: ChatMessage[]
  review?: Review
  reviewId?: string
  created?: boolean
}

interface Hooks {
  refreshRoomRoles(canvasId: string): void
}

function userActor(raw: CanvasOwnerEvent['actor']) {
  return resolveActor({ name: raw?.name, kind: 'user', clientId: raw?.clientId })
}

/* A resync loads members from Postgres before the member-added event behind
 * it runs. Remember those it brought in so that event still tells the person
 * once, without adding the member twice or notifying on replays. */
const pendingMemberNotices = new Map<string, Set<string>>()

function takePendingMemberNotice(canvasId: string, userId: string): boolean {
  const pending = pendingMemberNotices.get(canvasId)
  if (!pending?.delete(userId)) return false
  if (!pending.size) pendingMemberNotices.delete(canvasId)
  return true
}

function forgetPendingMemberNotice(canvasId: string, userId?: string): void {
  if (userId === undefined) {
    pendingMemberNotices.delete(canvasId)
    return
  }
  const pending = pendingMemberNotices.get(canvasId)
  if (!pending?.delete(userId)) return
  if (!pending.size) pendingMemberNotices.delete(canvasId)
}

/** As on Node's own copy (libraries.ts, wireLibraries): a failure is logged,
 *  never answered, or Rust would send the event again forever. */
function startLibraryCopy(from: string, to: string): void {
  copyLibrary(from, to).catch((error: unknown) => console.error('[libraries] copying a library failed', to, error))
}

/** Comments committed by the Rust owner (DIA-207): Node's memory, wake-up
 *  and the canvas events its email and webhook listeners follow. */
export async function applyCommentAction(event: CanvasOwnerEvent): Promise<void> {
  const id = event.canvasId ?? ''
  if (!id) return
  const thread = Array.isArray(event.thread) ? event.thread : []
  const changed = Array.isArray(event.comments) ? event.comments : []
  const comment = event.comment
  /* Node still holds the agent's claims and endings (DIA-215): a thread Rust
     read adds what is missing here, and never replaces what is known */
  const known = new Set(getComments(id).map((item) => item.id))
  const replaces = event.action === 'retried' || event.action === 'resolved'
  const missing = [...(comment ? [comment] : []), ...thread].filter((item) => !known.has(item.id))
  rustCommentsUpserted(id, [...missing, ...(comment && replaces ? [comment] : []), ...changed])
  if (event.action === 'retried') {
    if (event.wake === true) wakeAgent(id)
    return
  }
  if (!store.getCanvas(id)) {
    const loaded = await loadCanvasForResync(id)
    if (loaded) store.adoptCanvas(loaded)
  }
  if (!comment) return
  const frame = event.frame
  const actorKind = event.actorKind === 'agent' ? 'agent' : 'user'
  const mentions = Array.isArray(event.mentions)
    ? event.mentions.filter((userId): userId is string => typeof userId === 'string' && userId.length > 0)
    : []
  if (event.action === 'created' || event.action === 'replied') {
    if (comment.forAgent) wakeAgent(id)
    emitCanvasEvent(id, {
      type: event.action === 'created' ? 'comment.created' : 'comment.replied',
      comment,
      frame,
      actorKind,
      ...(mentions.length ? { mentions } : {}),
    })
    return
  }
  if (event.action === 'resolved') {
    emitCanvasEvent(id, {
      type: 'comment.resolved',
      comment,
      frame,
      by: typeof event.by === 'string' && event.by ? event.by : (comment.resolvedBy ?? ''),
    })
  }
}

async function applyCanvasOwnerEvent(event: CanvasOwnerEvent, hooks: Hooks): Promise<void> {
  switch (event.kind) {
    case 'upsert': {
      if (!event.canvas) return
      store.adoptCanvas(event.canvas)
      canvasChanged(event.canvas.id)
      if (event.copiedFrom) startLibraryCopy(event.copiedFrom, event.canvas.id)
      return
    }
    case 'renamed': {
      const id = event.canvasId ?? ''
      const name = String(event.name ?? '')
      const current = store.getCanvas(id)
      if (!current) return
      const renamed = current.name !== name
      const fields = typeof event.updatedAt === 'number' ? { name, updatedAt: event.updatedAt } : { name }
      if (!store.applyCanvasFields(id, fields)) return
      canvasChanged(id)
      if (renamed) rustRenamedCanvas(id, name, userActor(event.actor))
      return
    }
    case 'link-access': {
      const id = event.canvasId ?? ''
      if (!store.applyCanvasFields(id, { linkAccess: String(event.linkAccess ?? 'none') })) return
      canvasChanged(id)
      hooks.refreshRoomRoles(id)
      return
    }
    case 'thumbnail': {
      const id = event.canvasId ?? ''
      const frameId = typeof event.frameId === 'string' ? event.frameId : null
      if (!store.applyCanvasFields(id, { thumbnailFrameId: frameId })) return
      canvasChanged(id)
      rustSetCanvasThumbnail(
        id,
        frameId,
        typeof event.frameName === 'string' ? event.frameName : undefined,
        userActor(event.actor),
      )
      return
    }
    case 'member-added': {
      const id = event.canvasId ?? ''
      const userId = event.userId ?? ''
      const canvas = store.getCanvas(id)
      if (!canvas || !userId) return
      if (canvas.ownerId === userId) return
      const pending = takePendingMemberNotice(id, userId)
      if (canvas.memberIds?.includes(userId) && !pending) return
      store.addMemberInMemory(id, userId)
      canvasChanged(id)
      hooks.refreshRoomRoles(id)
      notifyUsers([userId], { type: 'canvases' })
      if (event.inviter?.name && event.inviter.email)
        void emailShare({ name: event.inviter.name, email: event.inviter.email }, userId, canvas)
      return
    }
    case 'member-removed': {
      const id = event.canvasId ?? ''
      const userId = event.userId ?? ''
      forgetPendingMemberNotice(id, userId)
      const canvas = store.getCanvas(id)
      if (!canvas?.memberIds?.includes(userId)) return
      store.removeMemberInMemory(id, userId)
      canvasChanged(id)
      hooks.refreshRoomRoles(id)
      notifyUsers([userId], { type: 'canvases' })
      return
    }
    case 'workspace': {
      const id = event.canvasId ?? ''
      if (!store.applyCanvasFields(id, { workspaceId: event.workspaceId ?? null })) return
      canvasChanged(id)
      hooks.refreshRoomRoles(id)
      return
    }
    case 'claim': {
      const id = event.canvasId ?? ''
      if (!store.applyCanvasFields(id, { ownerId: event.ownerId })) return
      canvasChanged(id)
      hooks.refreshRoomRoles(id)
      return
    }
    case 'publish': {
      const id = event.canvasId ?? ''
      const updated = store.applyCanvasFields(id, {
        publishedAt: event.publishedAt,
        description: event.description ?? null,
        category: (event.category ?? null) as CommunityCategory | null,
      })
      if (!updated) return
      canvasChanged(id)
      return
    }
    case 'unpublish': {
      const id = event.canvasId ?? ''
      if (!store.applyCanvasFields(id, { publishedAt: null, description: null, category: null })) return
      canvasChanged(id)
      return
    }
    case 'deleted': {
      const id = event.canvasId ?? ''
      forgetPendingMemberNotice(id)
      canvasChanged(id)
      forgetRustDeletedCanvas(id)
      return
    }
    case 'design': {
      const id = event.canvasId ?? ''
      if (!id) return
      const fields: Parameters<typeof store.applyCanvasFields>[1] = {}
      if (event.updatedAt !== undefined) fields.updatedAt = event.updatedAt
      if (event.pages !== undefined) fields.pages = event.pages
      if (event.guides !== undefined) fields.guides = event.guides
      if (event.tokenThemes !== undefined) fields.tokenThemes = event.tokenThemes
      if (event.tokens !== undefined) fields.tokens = event.tokens
      if (!store.applyCanvasFields(id, fields)) return
      canvasChanged(id)
      return
    }
    case 'guideline': {
      const id = event.canvasId ?? ''
      const name = typeof event.name === 'string' ? event.name : ''
      if (!id || !name) return
      const doc = event.doc && typeof event.doc === 'object' ? (event.doc as GuidelineDoc) : null
      const updatedAt = typeof event.updatedAt === 'number' ? event.updatedAt : undefined
      if (!store.applyGuideline(id, name, doc, updatedAt)) return
      canvasChanged(id)
      return
    }
    case 'annotation': {
      const id = event.canvasId
      if (!id) return
      if (event.frameId) {
        const [row] = await db.select().from(t.frames).where(eq(t.frames.id, event.frameId))
        if (row && row.canvasId === id) {
          store.applyAnnotation({
            ...row,
            pageId: row.pageId ?? undefined,
            demo: row.demo ?? undefined,
            hidden: row.hidden ?? undefined,
            locked: row.locked ?? undefined,
            z: row.z ?? undefined,
            rotation: row.rotation ?? undefined,
            lint: row.lint ?? undefined,
            checks: row.checks ?? undefined,
          })
          canvasChanged(id)
        }
      }
      if (event.comment) rustCommentAdded(id, event.comment)
      return
    }
    case 'comments-updated': {
      const id = event.canvasId ?? ''
      if (!id || !Array.isArray(event.comments)) return
      rustCommentsUpdated(id, event.comments)
      return
    }
    case 'comments-removed': {
      const id = event.canvasId ?? ''
      if (!id || !Array.isArray(event.commentIds)) return
      rustCommentsRemoved(id, event.commentIds)
      return
    }
    case 'comment-action':
      await applyCommentAction(event)
      return
    case 'task-action': {
      const id = event.canvasId ?? ''
      if (!id || !event.action || !Array.isArray(event.tasks)) return
      rustTaskAction({
        canvasId: id,
        action: event.action as Parameters<typeof rustTaskAction>[0]['action'],
        tasks: event.tasks,
        ...(event.task ? { task: event.task } : {}),
        ...(event.context ? { context: event.context } : {}),
        ...(typeof event.by === 'string' ? { by: event.by } : {}),
        ...(event.actor && 'kind' in event.actor ? { actor: event.actor as import('../shared/types.ts').Actor } : {}),
        ...(typeof event.reason === 'string' ? { reason: event.reason } : {}),
        ...(typeof event.status === 'string' ? { status: event.status } : {}),
        ...(typeof event.created === 'boolean' ? { created: event.created } : {}),
      })
      return
    }
    case 'feedback-action': {
      const id = event.canvasId ?? ''
      if (!id || !event.action || !Array.isArray(event.feedbacks)) return
      rustFeedbackAction({
        canvasId: id,
        action: event.action as Parameters<typeof rustFeedbackAction>[0]['action'],
        feedbacks: event.feedbacks,
        ...(event.feedback ? { feedback: event.feedback } : {}),
        ...(typeof event.by === 'string' ? { by: event.by } : {}),
      })
      return
    }
    case 'chat-action': {
      const id = event.canvasId ?? ''
      if (!id || !event.chatMessage || !event.action) return
      rustChatAction({
        canvasId: id,
        action: event.action as Parameters<typeof rustChatAction>[0]['action'],
        chatMessage: event.chatMessage,
        ...(event.chatThread ? { chatThread: event.chatThread } : {}),
        ...(event.planMessage ? { planMessage: event.planMessage } : {}),
        ...(event.planThread ? { planThread: event.planThread } : {}),
        ...(typeof event.by === 'string' ? { by: event.by } : {}),
      })
      return
    }
    case 'review-changed': {
      const id = event.canvasId ?? event.review?.canvasId ?? ''
      if (!id || !event.review) return
      rustReviewSaved(event.review, event.created === true)
      return
    }
    case 'review-removed': {
      const id = event.canvasId ?? ''
      if (!id || typeof event.reviewId !== 'string') return
      rustReviewRemoved(id, event.reviewId)
      return
    }
    case 'resync': {
      const id = event.canvasId ?? ''
      if (!id) return
      const known = new Set(store.getCanvas(id)?.memberIds ?? [])
      const canvas = await loadCanvasForResync(id)
      if (canvas) {
        store.adoptCanvas(canvas)
        canvasChanged(id)
        if (event.copiedFrom) startLibraryCopy(event.copiedFrom, id)
        const loaded = new Set(canvas.memberIds ?? [])
        const pending = new Set([...(pendingMemberNotices.get(id) ?? [])].filter((userId) => loaded.has(userId)))
        for (const userId of loaded) if (!known.has(userId)) pending.add(userId)
        if (pending.size) pendingMemberNotices.set(id, pending)
        else pendingMemberNotices.delete(id)
      } else {
        forgetPendingMemberNotice(id)
        forgetRustDeletedCanvas(id)
      }
      hooks.refreshRoomRoles(id)
      return
    }
    default:
      throw new Error(`unknown canvas owner event: ${String(event.kind)}`)
  }
}

/** Every row Node still owns for a canvas, emptied in one transaction before
 *  Rust deletes its own tables and the canvases row last (DIA-60-7). Leaves
 *  the tables Rust owns: canvases, frames, frame_versions, asset_refs,
 *  comments, guidelines, guideline_versions, design_tokens, components,
 *  canvas_members and scene_media. Idempotent. */
export async function purgeCanvasNodeRows(canvasId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(t.chatMessages).where(eq(t.chatMessages.canvasId, canvasId))
    if (env.CANVAS_OWNER !== 'rust' && !env.DIAZO_TEST_CANVAS_OWNER) {
      await tx.delete(t.tasks).where(eq(t.tasks.canvasId, canvasId))
    }
    if (env.CANVAS_OWNER !== 'rust' && !env.DIAZO_TEST_CANVAS_OWNER) {
      await tx.delete(t.feedback).where(eq(t.feedback.canvasId, canvasId))
    }
    await tx.delete(t.activity).where(eq(t.activity.canvasId, canvasId))
    if (env.CANVAS_OWNER !== 'rust') {
      await tx.delete(t.canvasSkills).where(eq(t.canvasSkills.canvasId, canvasId))
      await tx.delete(t.memoryReferences).where(eq(t.memoryReferences.canvasId, canvasId))
      await tx.delete(t.compositions).where(eq(t.compositions.canvasId, canvasId))
      await tx.delete(t.compositionVersions).where(eq(t.compositionVersions.canvasId, canvasId))
      await tx.delete(t.renderJobs).where(eq(t.renderJobs.canvasId, canvasId))
    }
    await tx.delete(t.decisions).where(eq(t.decisions.canvasId, canvasId))
    await tx.delete(t.memoryProposals).where(eq(t.memoryProposals.canvasId, canvasId))
    await tx.delete(t.agentRuns).where(eq(t.agentRuns.canvasId, canvasId))
    const runs = tx.select({ id: t.runs.id }).from(t.runs).where(eq(t.runs.canvasId, canvasId))
    await tx.delete(t.runEvents).where(inArray(t.runEvents.runId, runs))
    await tx.delete(t.runs).where(eq(t.runs.canvasId, canvasId))
    await tx.delete(t.runFrames).where(eq(t.runFrames.canvasId, canvasId))
    await tx.delete(t.modelDuels).where(eq(t.modelDuels.canvasId, canvasId))
    await tx.delete(t.frameDevTasks).where(eq(t.frameDevTasks.canvasId, canvasId))
    await tx.delete(t.githubConnections).where(eq(t.githubConnections.canvasId, canvasId))
    await tx.delete(t.builtHooks).where(eq(t.builtHooks.canvasId, canvasId))
    const keys = tx.select({ id: t.syncKeys.id }).from(t.syncKeys).where(eq(t.syncKeys.canvasId, canvasId))
    await tx.delete(t.syncLinks).where(inArray(t.syncLinks.keyId, keys))
    await tx.delete(t.syncEdges).where(inArray(t.syncEdges.keyId, keys))
    await tx.delete(t.syncKeys).where(eq(t.syncKeys.canvasId, canvasId))
    await tx.delete(t.libraryItems).where(eq(t.libraryItems.canvasId, canvasId))
    await tx.delete(t.libraryItemMeta).where(eq(t.libraryItemMeta.canvasId, canvasId))
    await tx.delete(t.libraries).where(eq(t.libraries.canvasId, canvasId))
    /* canvas-scoped rows Node's own delete route does not reach */
    await tx.delete(t.liveActivities).where(eq(t.liveActivities.canvasId, canvasId))
    await tx.delete(t.repoLinks).where(eq(t.repoLinks.canvasId, canvasId))
    await tx.delete(t.webhooks).where(eq(t.webhooks.canvasId, canvasId))
    await tx.delete(t.linearSessions).where(eq(t.linearSessions.canvasId, canvasId))
    await tx.delete(t.slackSessions).where(eq(t.slackSessions.canvasId, canvasId))
    await tx.delete(t.agentFeedback).where(eq(t.agentFeedback.canvasId, canvasId))
    await tx.delete(t.driftComparisons).where(eq(t.driftComparisons.canvasId, canvasId))
    await tx.delete(t.codeLinks).where(eq(t.codeLinks.canvasId, canvasId))
    await tx.delete(t.blenderOps).where(eq(t.blenderOps.canvasId, canvasId))
    await tx.delete(t.speechJobs).where(eq(t.speechJobs.canvasId, canvasId))
  })
}

/* Events are applied one at a time, and a retried event id is ignored: Rust
 * gives every event an id before it sends it (DIA-60-7). */
const SEEN_EVENT_LIMIT = 4096
const seenEvents = new Map<string, true>()

function rememberEvent(id: string): void {
  seenEvents.set(id, true)
  if (seenEvents.size <= SEEN_EVENT_LIMIT) return
  const oldest = seenEvents.keys().next().value
  if (oldest !== undefined) seenEvents.delete(oldest)
}

let canvasOwnerSerial: Promise<void> = Promise.resolve()

function inCanvasOwnerOrder(work: () => Promise<void>): Promise<void> {
  const next = canvasOwnerSerial.then(work, work)
  canvasOwnerSerial = next.then(
    () => {},
    () => {},
  )
  return next
}

export function canvasOwnerInternalRouter(hooks: Hooks) {
  const router = express.Router()
  router.use(express.json({ limit: '32mb' }))
  router.use((req, res, next) => {
    if (!readsVersions(req.get('x-diazo-secret'))) return void res.status(404).end()
    next()
  })
  router.post('/events', async (req, res, next) => {
    try {
      const event = req.body as CanvasOwnerEvent
      await inCanvasOwnerOrder(async () => {
        if (typeof event.id === 'string' && event.id) {
          if (seenEvents.has(event.id)) return
        }
        await applyCanvasOwnerEvent(event, hooks)
        if (typeof event.id === 'string' && event.id) rememberEvent(event.id)
      })
      res.status(204).end()
    } catch (err) {
      next(err)
    }
  })
  router.post('/canvases/:id/purge', async (req, res, next) => {
    try {
      await purgeCanvasNodeRows(req.params.id)
      res.status(204).end()
    } catch (err) {
      next(err)
    }
  })
  return router
}

/* ---- Agent runs through the Rust owner (DIA-60-9) ---- */

export const OWNER_UNAVAILABLE = 'the server is not available, try again'
const OWNER_ANSWER_TIMEOUT_MS = 20_000

export class CanvasOwnerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'CanvasOwnerError'
  }
}

export const ownerUnavailable = (error: unknown): boolean =>
  error instanceof CanvasOwnerError && (error.status === 0 || error.status === 503)

export function canvasOwnerRust(): boolean {
  return env.CANVAS_OWNER === 'rust'
}

let ownerDownAt = 0

function noteOwnerDown(): void {
  ownerDownAt = Date.now()
}

/** Rust did not answer a call moments ago: the worker settles its run in
 *  memory instead of waiting on one more timeout. */
export function ownerRecentlyUnavailable(ms = 5_000): boolean {
  return ownerDownAt > 0 && Date.now() - ownerDownAt < ms
}

export async function askOwner<T>(method: string, path: string, body?: unknown): Promise<T> {
  const secret = versionsSecret()
  if (!secret || !rustIsInFront()) {
    noteOwnerDown()
    throw new CanvasOwnerError(0, OWNER_UNAVAILABLE)
  }
  const headers: Record<string, string> = { 'x-diazo-secret': secret }
  if (body !== undefined) headers['content-type'] = 'application/json'
  let answer: Response
  try {
    answer = await fetch(`http://127.0.0.1:${env.PORT}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(OWNER_ANSWER_TIMEOUT_MS),
    })
  } catch {
    noteOwnerDown()
    throw new CanvasOwnerError(0, OWNER_UNAVAILABLE)
  }
  ownerDownAt = 0
  const text = await answer.text()
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = undefined
  }
  if (!answer.ok) {
    if (answer.status === 503) noteOwnerDown()
    const said = parsed && typeof parsed === 'object' && 'error' in parsed ? (parsed as { error: unknown }).error : ''
    const message =
      typeof said === 'string' && said
        ? said
        : answer.status === 503
          ? OWNER_UNAVAILABLE
          : `Rust answered ${answer.status}`
    throw new CanvasOwnerError(answer.status, message)
  }
  return parsed as T
}

/** The whole canvas as the Rust owner serves it, for a run's context. */
export function readOwnerCanvas(canvasId: string): Promise<Canvas> {
  return askOwner<Canvas>('GET', `/internal/canvas-agent/read/${encodeURIComponent(canvasId)}`)
}

/** The comment window of a Rust-owned canvas, as the owner serves it. */
export function readOwnerComments(canvasId: string): Promise<ElementComment[]> {
  return askOwner<ElementComment[]>('GET', `/internal/test/canvases/${encodeURIComponent(canvasId)}/comments`)
}

/** A canvas edit by an agent, queued and committed by the canvas owner. */
export function editOwnerCanvas(
  canvasId: string,
  agent: { name: string; runId: string },
  op: string,
  payload: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return askOwner<Record<string, unknown>>('POST', '/internal/canvas-agent/edit', {
    canvasId,
    agent,
    op,
    ...payload,
  })
}

/** Rust answers now; reads only, so a late delivery leaves nothing behind. */
export async function probeOwner(): Promise<void> {
  await askOwner<unknown>('GET', '/internal/canvas-owner/health')
}

/** Keep an open canvas in the owner's memory while a run works on it. */
export async function holdCanvasInOwner(canvasId: string, add: boolean): Promise<void> {
  await askOwner<unknown>(add ? 'POST' : 'DELETE', `/internal/canvas-owner/${encodeURIComponent(canvasId)}/hold`)
}

const roomTails = new Map<string, Promise<void>>()
const roomPending = new Map<string, number>()
const ROOM_PENDING_MAX = 512

/** Send a live room message Node's own loop produced (runs) to the native
 *  room in Rust. Messages for one canvas stay in order; the next one waits
 *  for the one before it, and a failure is only logged. A stuck owner cannot
 *  grow the queue past ROOM_PENDING_MAX; the missed updates stay readable on
 *  the run itself. */
export function emitOwnerRoomMessage(canvasId: string, msg: ServerMessage): void {
  if (!versionsSecret() || !rustIsInFront()) return
  const pending = roomPending.get(canvasId) ?? 0
  if (pending >= ROOM_PENDING_MAX) return
  roomPending.set(canvasId, pending + 1)
  const previous = roomTails.get(canvasId) ?? Promise.resolve()
  const next = previous
    .then(() => askOwner<void>('POST', `/internal/rooms/${encodeURIComponent(canvasId)}/emit`, msg))
    .catch((error: unknown) => {
      if (!ownerUnavailable(error)) console.error('[rooms] a live message was not sent:', error)
    })
    .finally(() => {
      const left = (roomPending.get(canvasId) ?? 1) - 1
      if (left > 0) roomPending.set(canvasId, left)
      else roomPending.delete(canvasId)
    })
  roomTails.set(canvasId, next)
  void next.finally(() => {
    if (roomTails.get(canvasId) === next) roomTails.delete(canvasId)
  })
}
