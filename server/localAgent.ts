import { CLAUDE_CATALOG_MAX, CLAUDE_EFFORTS, CLAUDE_MODEL_ALIASES, isClaudeModel } from '../shared/localAgent.ts'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { localAgentRuns, type LocalAgentKind } from './localAgentRuns.ts'
import { tokenUsageListSchema } from '../shared/usage.ts'
import { getLocalAgentPreference, saveLocalAgentPreference } from './localAgentPreferences.ts'
import { store } from './store.ts'
import { canEditCanvas } from './access.ts'
import { isBanned } from './auth.ts'
import { onFeedback } from './resident.ts'
import { serveRunTools } from './runMcp.ts'
import { getAcpPreference, saveAcpPreference } from './acpAgentPreferences.ts'
import { ACP_CATALOG_MAX, isAcpAgent, isAcpEffort, isAcpModel, type AcpAgent } from '../shared/acpAgent.ts'
import { readsVersions } from './canvasVersions.ts'
import { rustAway } from './rustOwned.ts'

export const localAgentRouter = Router()
/* an exact claude-* id or a short name (the shell checks the shape again
   before it becomes a CLI argument), and the CLI's effort levels or none */
const preferenceSchema = z.object({
  enabled: z.boolean(),
  model: z.string().max(120).refine(isClaudeModel, 'Invalid model'),
  effort: z.enum(CLAUDE_EFFORTS).optional(),
})
const deviceSchema = z.object({ deviceId: z.string().uuid() })
/* what that desktop's Claude Code lists, as `claudeCatalog` reads it; sent when
   it changed or when the server's answer asked for it (`wantsCatalog`) */
const claudeCatalogSchema = z
  .array(
    z.object({
      id: z.string().max(120).refine(isClaudeModel),
      name: z.string().min(1).max(200),
      blurb: z.string().max(200).optional(),
      aliases: z.array(z.enum(CLAUDE_MODEL_ALIASES)).max(CLAUDE_MODEL_ALIASES.length).optional(),
      older: z.boolean().optional(),
      efforts: z.array(z.enum(CLAUDE_EFFORTS)).max(CLAUDE_EFFORTS.length).optional(),
    }),
  )
  .max(CLAUDE_CATALOG_MAX)

/* Rust owns the preferences (ADR 0019); the runs and the polls stay here.
   An unknown agent is still a 404. */
function notWhileRustIsAway(req: Request, res: Response, next: NextFunction) {
  const { agent } = req.params
  if ((agent === undefined || isAcpAgent(agent)) && rustAway())
    return void res.status(503).json({ error: 'the server is not available, try again' })
  next()
}

localAgentRouter.get('/', notWhileRustIsAway, (req, res, next) => {
  getLocalAgentPreference(req.user!.id)
    .then((preference) => res.json({ ...preference, online: localAgentRuns.online(req.user!.id) }))
    .catch(next)
})

localAgentRouter.put('/', notWhileRustIsAway, (req, res, next) => {
  const parsed = preferenceSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid local agent preference' })
    return
  }
  const userId = req.user!.id
  void (async () => {
    if (!parsed.data.enabled) await localAgentRuns.cancel(userId)
    await saveLocalAgentPreference(userId, parsed.data)
    res.json(await getLocalAgentPreference(userId))
    wake(userId)
  })().catch(next)
})

/** Re-run the resident on every canvas this person can edit: a connection
 *  that just came on can make their queued work runnable. */
export function wake(userId: string) {
  for (const canvas of store.canvases.values()) if (canEditCanvas(userId, canvas)) onFeedback(canvas.id)
}

// POST: polling claims a run and is prohibited in read-only impersonation sessions.
localAgentRouter.post('/poll', (req, res, next) => {
  const parsed = deviceSchema.extend({ catalog: claudeCatalogSchema.optional() }).safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid device' })
    return
  }
  void (async () => {
    const userId = req.user!.id
    const preference = await getLocalAgentPreference(userId)
    if (!preference.enabled) {
      res.json({ job: null, enabled: false })
      return
    }
    const { deviceId, catalog } = parsed.data
    const wasOnline = localAgentRuns.online(userId)
    const job = localAgentRuns.poll(userId, deviceId, Date.now(), 'claude', catalog)
    res.json({ job, enabled: true, wantsCatalog: localAgentRuns.wantsCatalog(userId, deviceId) })
    if (!wasOnline) wake(userId)
  })().catch(next)
})

localAgentRouter.post('/finish/:id', (req, res, next) => {
  const parsed = deviceSchema
    .extend({ success: z.boolean(), text: z.string().max(100_000), usage: tokenUsageListSchema.optional() })
    .safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid result' })
    return
  }
  localAgentRuns
    .finish(req.params.id!, req.user!.id, parsed.data.deviceId, parsed.data)
    .then((ok) => res.status(ok ? 200 : 409).json({ ok }))
    .catch(next)
})

localAgentRouter.post('/stop', (req, res, next) => {
  localAgentRuns
    .cancel(req.user!.id)
    .then(() => res.json({ ok: true }))
    .catch(next)
})

/* ---- the ACP agents (Devin, Grok): the same relay, one connection per
   agent. The desktop reports what its CLI lists while it polls. */

function acpAgentParam(req: Request, res: Response): AcpAgent | undefined {
  const agent = req.params.agent
  if (isAcpAgent(agent)) return agent
  res.status(404).json({ error: 'Unknown local agent' })
  return undefined
}

const catalogSchema = z
  .array(
    z.object({
      id: z.string().max(80).refine(isAcpModel),
      name: z.string().max(120),
      family: z.string().max(120).optional(),
      default: z.boolean().optional(),
    }),
  )
  .max(ACP_CATALOG_MAX)

localAgentRouter.get('/acp/:agent', notWhileRustIsAway, (req, res, next) => {
  const agent = acpAgentParam(req, res)
  if (!agent) return
  const userId = req.user!.id
  getAcpPreference(userId, agent)
    .then((preference) => res.json({ ...preference, online: localAgentRuns.online(userId, Date.now(), agent) }))
    .catch(next)
})

localAgentRouter.put('/acp/:agent', notWhileRustIsAway, (req, res, next) => {
  const agent = acpAgentParam(req, res)
  if (!agent) return
  const parsed = z
    .object({
      enabled: z.boolean(),
      model: z.string().max(80).refine(isAcpModel, 'Invalid model'),
      effort: z
        .string()
        .refine((effort) => isAcpEffort(agent, effort), 'Invalid effort')
        .optional(),
    })
    .safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid local agent preference' })
    return
  }
  const userId = req.user!.id
  void (async () => {
    if (!parsed.data.enabled) await localAgentRuns.cancel(userId, agent)
    const { enabled, model, effort } = parsed.data
    await saveAcpPreference(userId, agent, { enabled, model, ...(isAcpEffort(agent, effort) ? { effort } : {}) })
    res.json(await getAcpPreference(userId, agent))
    wake(userId)
  })().catch(next)
})

localAgentRouter.post('/acp/:agent/poll', (req, res, next) => {
  const agent = acpAgentParam(req, res)
  if (!agent) return
  const parsed = deviceSchema.extend({ catalog: catalogSchema.optional() }).safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid device' })
    return
  }
  void (async () => {
    const userId = req.user!.id
    const preference = await getAcpPreference(userId, agent)
    if (!preference.enabled) {
      res.json({ job: null, enabled: false })
      return
    }
    const { deviceId, catalog } = parsed.data
    const now = Date.now()
    const wasOnline = localAgentRuns.online(userId, now, agent)
    const job = localAgentRuns.poll(userId, deviceId, now, agent, catalog)
    res.json({ job, enabled: true, wantsCatalog: localAgentRuns.wantsCatalog(userId, deviceId, agent) })
    if (!wasOnline && localAgentRuns.online(userId, now, agent)) wake(userId)
  })().catch(next)
})

localAgentRouter.post('/acp/:agent/stop', (req, res, next) => {
  const agent = acpAgentParam(req, res)
  if (!agent) return
  localAgentRuns
    .cancel(req.user!.id, agent)
    .then(() => res.json({ ok: true }))
    .catch(next)
})

/** For the Rust server, which writes the preferences: what it needs of the runs
 *  and the desktops this process holds. Under `/internal/users`. */
export const localAgentInternalRouter = Router()

localAgentInternalRouter.use((req, res, next) => {
  if (!readsVersions(req.get('x-diazo-secret'))) return void res.status(404).end()
  next()
})

localAgentInternalRouter.get('/:user/local-agents/:agent', (req, res) => {
  const { user, agent } = req.params
  if (!isLocalAgentKind(agent)) return void res.status(404).end()
  res.json({ online: localAgentRuns.online(user, Date.now(), agent) })
})

localAgentInternalRouter.post('/:user/local-agents/:agent/stop', (req, res, next) => {
  const { user, agent } = req.params
  if (!isLocalAgentKind(agent)) return void res.status(404).end()
  localAgentRuns
    .cancel(user, agent)
    .then(() => res.status(204).end())
    .catch(next)
})

localAgentInternalRouter.post('/:user/wake', (req, res) => {
  wake(req.params.user)
  res.status(204).end()
})

const isLocalAgentKind = (agent: string): agent is LocalAgentKind => agent === 'claude' || isAcpAgent(agent)

/** An unguessable, short-lived run token grants only this canvas's resident tools.
 * Recheck membership and bans on every request, independently of browser cookies. */
export async function handleLocalAgentMcp(req: Request, res: Response) {
  const token = req.headers.authorization?.replace(/^Bearer /, '') ?? ''
  const id = req.params.id ?? ''
  const run = localAgentRuns.authorized(id, token)
  const canvas = run && (await store.load(run.request.canvasId))
  if (!run || !canvas || !canEditCanvas(run.userId, canvas) || (await isBanned(run.userId))) {
    res.status(403).json({ error: 'Local run unavailable' })
    return
  }
  await serveRunTools(req, res, run.request.tools, async ({ name, input }) => ({
    result: await localAgentRuns.execute(id, token, name, input),
  }))
}
