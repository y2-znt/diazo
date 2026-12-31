import express from 'express'
import type { Canvas } from '../shared/types.ts'
import { mentionedRole } from '../shared/agents.ts'
import * as allowance from './allowance.ts'
import { resolveCommentMentions } from './canvasPeople.ts'
import { readsVersions } from './canvasVersions.ts'
import { loadCanvasForResync } from './db/persist.ts'

/**
 * The calls the Rust comment owner makes to Node while Node keeps mentions,
 * the resident task meter, notifications and wake-up (DIA-207).
 */

function canvasFromFacts(raw: unknown): Canvas | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const facts = raw as Record<string, unknown>
  if (typeof facts.id !== 'string' || !facts.id) return undefined
  const memberIds = Array.isArray(facts.memberIds)
    ? facts.memberIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
  return {
    id: facts.id,
    name: typeof facts.name === 'string' ? facts.name : '',
    ...(typeof facts.ownerId === 'string' && facts.ownerId ? { ownerId: facts.ownerId } : {}),
    ...(memberIds.length ? { memberIds } : {}),
    ...(typeof facts.workspaceId === 'string' && facts.workspaceId ? { workspaceId: facts.workspaceId } : {}),
    createdAt: 0,
    updatedAt: 0,
    frames: [],
  }
}

export function commentInternalRouter() {
  const router = express.Router()
  router.use(express.json({ limit: '4mb' }))
  router.use((req, res, next) => {
    if (!readsVersions(req.get('x-diazo-secret'))) return void res.status(404).end()
    next()
  })

  router.post('/prepare', async (req, res, next) => {
    try {
      const body = req.body as {
        canvasId?: unknown
        canvas?: unknown
        text?: unknown
        authorIds?: unknown
        picked?: unknown
      }
      let canvas = canvasFromFacts(body.canvas)
      if (!canvas && typeof body.canvasId === 'string' && body.canvasId) {
        canvas = await loadCanvasForResync(body.canvasId)
      }
      const text = typeof body.text === 'string' ? body.text : ''
      const authorIds = Array.isArray(body.authorIds)
        ? body.authorIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : []
      const mentions = canvas
        ? await resolveCommentMentions(canvas, text, { authorIds, picked: body.picked })
        : { ids: [], roleText: text }
      const role = mentionedRole(mentions.roleText)
      res.json({
        ids: mentions.ids,
        roleText: mentions.roleText,
        mentionedName: role?.name ?? null,
      })
    } catch (error) {
      next(error)
    }
  })

  router.post('/consume', async (req, res, next) => {
    try {
      const userId = String((req.body as { userId?: unknown }).userId ?? '')
      const gate = await allowance.consumeResidentTask(userId)
      res.json({
        ok: gate.ok,
        used: gate.used,
        limit: gate.limit,
        metered: gate.ok && !gate.byoModel,
      })
    } catch (error) {
      next(error)
    }
  })

  router.post('/refund', async (req, res, next) => {
    try {
      const userId = String((req.body as { userId?: unknown }).userId ?? '')
      if (userId) await allowance.giveBackResidentTask(userId)
      res.status(204).end()
    } catch (error) {
      next(error)
    }
  })

  return router
}
