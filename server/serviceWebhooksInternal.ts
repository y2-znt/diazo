import express from 'express'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { readsVersions } from './canvasVersions.ts'
import { db } from './db/index.ts'
import { linearInstallations } from './db/schema.ts'
import { disconnectAgent as disconnectLinearAgent, receiveSession, sessionEvent, wakeLinear } from './linear/jobs.ts'
import { disconnectTeam, receiveRequest, wakeSlack } from './slack/jobs.ts'

const slackInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('uninstall'), teamId: z.string().min(1) }),
  z.object({
    kind: z.literal('mention'),
    id: z.string().min(1),
    teamId: z.string().min(1),
    channelId: z.string().min(1),
    threadTs: z.string().min(1),
    requesterId: z.string().min(1),
    text: z.string().max(100_000),
  }),
  z.object({
    kind: z.literal('command'),
    id: z.string().min(1),
    teamId: z.string().min(1),
    channelId: z.string().min(1),
    requesterId: z.string().min(1),
    text: z.string().max(100_000),
    responseUrl: z.string().max(2000).optional(),
  }),
])

const linearInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('revoke'), organizationId: z.string().min(1) }),
  z.object({ kind: z.literal('session'), event: z.unknown() }),
])

/**
 * Calls Rust makes after checking a Slack or Linear webhook signature
 * (`crates/diazo-server/src/service_webhooks.rs`): Node keeps the durable
 * inbox rows and the workers that read them.
 */
export function serviceWebhooksInternalRouter() {
  const router = express.Router()
  router.use(express.json({ limit: '1mb' }))
  router.use((req, res, next) => {
    if (!readsVersions(req.get('x-diazo-secret'))) return void res.status(404).end()
    next()
  })

  router.post('/slack', async (req, res, next) => {
    try {
      const input = slackInput.parse(req.body)
      if (input.kind === 'uninstall') {
        await disconnectTeam(input.teamId)
      } else if (input.kind === 'command') {
        await receiveRequest({
          id: input.id,
          teamId: input.teamId,
          channelId: input.channelId,
          requesterId: input.requesterId,
          text: input.text,
          responseUrl: input.responseUrl,
        })
      } else {
        await receiveRequest({
          id: input.id,
          teamId: input.teamId,
          channelId: input.channelId,
          threadTs: input.threadTs,
          requesterId: input.requesterId,
          text: input.text,
        })
      }
      wakeSlack()
      res.status(204).end()
    } catch (error) {
      next(error)
    }
  })

  router.post('/linear', async (req, res, next) => {
    try {
      const input = linearInput.parse(req.body)
      if (input.kind === 'revoke') {
        const [installation] = await db
          .select()
          .from(linearInstallations)
          .where(eq(linearInstallations.organizationId, input.organizationId))
        if (installation) await disconnectLinearAgent(installation.userId)
      } else {
        await receiveSession(sessionEvent.parse(input.event))
      }
      wakeLinear()
      res.status(204).end()
    } catch (error) {
      next(error)
    }
  })

  return router
}
