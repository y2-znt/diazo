import express from 'express'
import { cleanupDeletedAutomation, runAutomation } from './automations.ts'
import { beginCanvasWork, holdCanvasWork } from './canvasDrain.ts'
import { readsVersions } from './canvasVersions.ts'
import { writesSealed } from './db/writeLog.ts'

/** Calls the Rust automation owner makes to Node: fire a claimed scheduled
 *  workflow through the durable run engine, and clean up after a delete. */
export function automationsInternalRouter() {
  const router = express.Router()
  router.use((req, res, next) => {
    if (!readsVersions(req.get('x-diazo-secret'))) return void res.status(404).end()
    next()
  })

  router.post('/:id/run', (req, res, next) => {
    try {
      if (writesSealed()) return void res.status(409).end()
      const release = beginCanvasWork()
      if (!release) return void res.status(409).end()
      const releaseRun = holdCanvasWork()
      void runAutomation(req.params.id, { scheduled: true })
        .catch((error) => console.error('[automations] run failed', req.params.id, error))
        .finally(releaseRun)
      release()
      res.status(202).end()
    } catch (error) {
      next(error)
    }
  })

  router.post('/:id/cleanup', async (req, res, next) => {
    try {
      await cleanupDeletedAutomation(req.params.id)
      res.status(204).end()
    } catch (error) {
      next(error)
    }
  })

  return router
}
