import express from 'express'
import type { Step } from '../shared/automations.ts'
import {
  automationApprovalSources,
  automationFrameCanvases,
  automationSourcesCurrent,
  dispatchAutomationAgent,
  executeAutomationAction,
  executeAutomationPull,
  failAutomationCards,
} from './automations.ts'
import { readsVersions } from './canvasVersions.ts'

/** Side effects the Rust automation engine asks Node to run: the resident
 *  task meter and board cards, Meta pulls, Slack/Linear actions, the canvas
 *  frames it holds in memory, and failing a card when a run stops. */
export function automationsInternalRouter() {
  const router = express.Router()
  router.use(express.json({ limit: '4mb' }))
  router.use((req, res, next) => {
    if (!readsVersions(req.get('x-diazo-secret'))) return void res.status(404).end()
    next()
  })

  router.post('/agent-task', async (req, res, next) => {
    try {
      res.json(await dispatchAutomationAgent(req.body))
    } catch (error) {
      next(error)
    }
  })

  router.post('/pull', async (req, res, next) => {
    try {
      const body = req.body as { ownerId: string; name: string; step: Extract<Step, { type: 'pull' }> }
      res.json(await executeAutomationPull(body.ownerId, body.name, body.step))
    } catch (error) {
      next(error)
    }
  })

  router.post('/action', async (req, res, next) => {
    try {
      const body = req.body as { ownerId: string; step: Extract<Step, { type: 'slack' | 'linear' }>; context: string }
      res.json(await executeAutomationAction(body.ownerId, body.step, body.context))
    } catch (error) {
      next(error)
    }
  })

  router.post('/sources-current', (req, res) => {
    const body = req.body as { sources?: Parameters<typeof automationSourcesCurrent>[0] }
    res.json({ current: automationSourcesCurrent(body.sources ?? []) })
  })

  router.post('/approval-sources', (req, res) => {
    res.json(
      automationApprovalSources(
        req.body as { ownerId: string; canvasId: string; since: number; approvedOnly: boolean },
      ),
    )
  })

  router.post('/frame-canvases', (req, res) => {
    const body = req.body as { ids?: string[] }
    res.json({ canvasIds: automationFrameCanvases(Array.isArray(body.ids) ? body.ids : []) })
  })

  router.post('/fail-cards', (req, res) => {
    const body = req.body as { cards?: { canvasId: string; taskId: string; reason: string }[] }
    failAutomationCards(Array.isArray(body.cards) ? body.cards : [])
    res.status(204).end()
  })

  return router
}
