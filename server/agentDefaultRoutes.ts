/**
 * Which connection comments, @mentions and automations run on:
 * `PUT /api/agent-runners/default`. Rust writes it when it stands in front
 * (ADR 0019), and asks the Settings view of Node, which holds the accounts.
 */
import { Router } from 'express'
import { setStoredDefault } from './agentDefaults.ts'
import { viewWithDefault } from './agentRunners.ts'
import { readsVersions } from './canvasVersions.ts'
import { wake } from './localAgent.ts'
import { rustAway } from './rustOwned.ts'
import { isRunnerProvider } from '../shared/agentRunner.ts'

export const agentDefaultRouter = Router()

agentDefaultRouter.put('/', async (req, res) => {
  if (rustAway()) return void res.status(503).json({ error: 'the server is not available, try again' })
  const provider: unknown = req.body?.provider
  if (!isRunnerProvider(provider)) return void res.status(400).json({ error: 'unknown connection' })
  try {
    const userId = req.user!.id
    const view = await viewWithDefault(userId, provider)
    if (!view) return void res.status(400).json({ error: 'connect and switch that on first' })
    await setStoredDefault(userId, provider)
    res.json(view)
    wake(userId)
  } catch {
    res.status(500).json({ error: 'could not change the default' })
  }
})

/** For the Rust server, under `/internal/users`. */
export const agentDefaultInternalRouter = Router()

/* the view as it will be once `provider` is the default; 409 when that
   connection is missing or switched off */
agentDefaultInternalRouter.get('/:user/default/:provider', (req, res, next) => {
  const { user, provider } = req.params
  if (!readsVersions(req.get('x-diazo-secret')) || !isRunnerProvider(provider)) return void res.status(404).end()
  viewWithDefault(user, provider)
    .then((view) => (view ? res.json(view) : res.status(409).end()))
    .catch(next)
})
