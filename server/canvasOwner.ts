import express from 'express'
import { eq, inArray } from 'drizzle-orm'
import { db } from './db/index.ts'
import * as t from './db/schema.ts'
import { canvasChanged, readsVersions } from './canvasVersions.ts'
import { store } from './store.ts'
import { forgetRustDeletedCanvas, resolveActor, rustRenamedCanvas, rustSetCanvasThumbnail } from './actions.ts'
import { emailShare } from './canvasShares.ts'
import { notifyUsers } from './userEvents.ts'
import type { Canvas, CommunityCategory } from '../shared/types.ts'

/**
 * For the canvas lifecycle Rust owns under the trial setting
 * `DIAZO_TEST_CANVAS_OWNER=1` (DIA-60-7). Rust writes the canvas tables;
 * Node's memory and open rooms follow the events it sends, without writing a
 * canvas row. Deleting a canvas asks Node first for the rows it still owns.
 * The native Rust room (DIA-60-6) and the owner mode (DIA-60-8) take over.
 */

interface CanvasOwnerEvent {
  kind: string
  canvasId?: string
  canvas?: Canvas
  name?: string
  updatedAt?: number
  actor?: { name?: string; clientId?: string }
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
}

interface Hooks {
  refreshRoomRoles(canvasId: string): void
}

function userActor(raw: CanvasOwnerEvent['actor']) {
  return resolveActor({ name: raw?.name, kind: 'user', clientId: raw?.clientId })
}

function applyCanvasOwnerEvent(event: CanvasOwnerEvent, hooks: Hooks): void {
  switch (event.kind) {
    case 'upsert': {
      if (!event.canvas) return
      store.adoptCanvas(event.canvas)
      canvasChanged(event.canvas.id)
      return
    }
    case 'renamed': {
      const id = event.canvasId ?? ''
      const name = String(event.name ?? '')
      const fields = typeof event.updatedAt === 'number' ? { name, updatedAt: event.updatedAt } : { name }
      if (!store.applyCanvasFields(id, fields)) return
      canvasChanged(id)
      rustRenamedCanvas(id, name, userActor(event.actor))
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
      if (!canvas) return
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
      if (!store.getCanvas(id)) return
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
      canvasChanged(id)
      forgetRustDeletedCanvas(id)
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
    await tx.delete(t.tasks).where(eq(t.tasks.canvasId, canvasId))
    await tx.delete(t.feedback).where(eq(t.feedback.canvasId, canvasId))
    await tx.delete(t.reviews).where(eq(t.reviews.canvasId, canvasId))
    await tx.delete(t.activity).where(eq(t.activity.canvasId, canvasId))
    await tx.delete(t.canvasSkills).where(eq(t.canvasSkills.canvasId, canvasId))
    await tx.delete(t.memoryReferences).where(eq(t.memoryReferences.canvasId, canvasId))
    await tx.delete(t.compositions).where(eq(t.compositions.canvasId, canvasId))
    await tx.delete(t.compositionVersions).where(eq(t.compositionVersions.canvasId, canvasId))
    await tx.delete(t.renderJobs).where(eq(t.renderJobs.canvasId, canvasId))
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
    await tx.delete(t.automationRuns).where(eq(t.automationRuns.canvasId, canvasId))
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

export function canvasOwnerInternalRouter(hooks: Hooks) {
  const router = express.Router()
  router.use(express.json({ limit: '32mb' }))
  router.use((req, res, next) => {
    if (!readsVersions(req.get('x-diazo-secret'))) return void res.status(404).end()
    next()
  })
  router.post('/events', (req, res, next) => {
    try {
      applyCanvasOwnerEvent(req.body as CanvasOwnerEvent, hooks)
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
