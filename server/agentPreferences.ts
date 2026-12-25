/**
 * Each person's own model menu (shared/modelPreferences.ts): their favourites
 * and their last pick, one row per person, and the menu that puts the
 * favourites on top of the connections they can run on now.
 */
import express from 'express'
import { eq } from 'drizzle-orm'
import { db } from './db/index.ts'
import { agentPreferences } from './db/schema.ts'
import { runnerMenu } from './agentRunners.ts'
import {
  knownModelName,
  modelOption,
  RUNNER_NAMES,
  type AgentRunner,
  type AgentRunners,
  type RunnerProvider,
} from '../shared/agentRunner.ts'
import { isCustomProviderKind } from '../shared/customProvider.ts'
import { rustAway } from './rustOwned.ts'
import {
  favoriteKey,
  parseFavorites,
  parseLastPick,
  readFavorites,
  type FavoriteModel,
  type FavoriteView,
  type LastPick,
  type ModelPreferences,
} from '../shared/modelPreferences.ts'

export async function readPreferences(userId: string): Promise<ModelPreferences> {
  const [row] = await db.select().from(agentPreferences).where(eq(agentPreferences.userId, userId))
  const lastPick = parseLastPick(row?.lastPick)
  return { favorites: readFavorites(row?.favorites), ...(lastPick ? { lastPick } : {}) }
}

/* each write sets its own column alone: starring a model in one window and
   picking one in another must not undo each other */
async function save(userId: string, change: { favorites: FavoriteModel[] } | { lastPick: LastPick }): Promise<void> {
  const updatedAt = Date.now()
  await db
    .insert(agentPreferences)
    .values({ userId, updatedAt, ...change })
    .onConflictDoUpdate({ target: agentPreferences.userId, set: { ...change, updatedAt } })
}

function connectionName(provider: RunnerProvider): string {
  /* a custom provider's own name went with it */
  return isCustomProviderKind(provider) ? 'Custom provider' : RUNNER_NAMES[provider]
}

/** A saved model as its connection lists it now: a short name saved before
 *  exact ids (`haiku`) is the model it stands for. */
function asListed<T extends FavoriteModel>(saved: T, runners: readonly AgentRunner[]): T {
  const runner = runners.find((candidate) => candidate.provider === saved.provider)
  const model = runner && modelOption(runner.models, saved.model)?.id
  return model ? { ...saved, model } : saved
}

/**
 * Everything the model menu shows, in one read: the favourites, each marked
 * available or not, then the connections with their models and the effort
 * notches each model accepts, and the last pick. Preferences that cannot be
 * read are left out rather than shown as an empty list, which a client would
 * then save over the real one.
 */
export async function modelMenu(userId: string): Promise<AgentRunners> {
  const [menu, preferences] = await Promise.all([
    runnerMenu(userId),
    readPreferences(userId).catch((err: unknown) => {
      console.error('[doop-agent] could not read the model preferences', err)
      return undefined
    }),
  ])
  const { offers, ...runners } = menu
  if (!preferences) return runners
  /* starred by its short name and by its id, a model is one favourite */
  const starred = new Map(
    preferences.favorites.map((favorite) => asListed(favorite, runners.runners)).map((f) => [favoriteKey(f), f]),
  )
  const favorites = [...starred.values()].map((favorite): FavoriteView => {
    const { provider, model } = favorite
    const runner = runners.runners.find((candidate) => candidate.provider === provider)
    return {
      ...favorite,
      name: runner?.models.find((option) => option.id === model)?.name ?? knownModelName(provider, model),
      connection: runner?.name ?? connectionName(provider),
      available: offers(provider, model),
    }
  })
  const { lastPick } = preferences
  return { ...runners, favorites, ...(lastPick ? { lastPick: asListed(lastPick, runners.runners) } : {}) }
}

/** `/api/agent-preferences`: the signed-in person's own, never anyone else's. */
export const agentPreferencesRouter = express.Router()

agentPreferencesRouter.use((req, res, next) => {
  if (rustAway()) return void res.status(503).json({ error: 'the server is not available, try again' })
  next()
})

agentPreferencesRouter.get('/', async (req, res) => {
  try {
    res.json(await readPreferences(req.user!.id))
  } catch {
    res.status(500).json({ error: 'preferences unavailable' })
  }
})

/* the whole list, in order: starring, unstarring and moving are one call */
agentPreferencesRouter.put('/favorites', async (req, res) => {
  const parsed = parseFavorites(req.body?.favorites)
  if ('error' in parsed) return res.status(400).json(parsed)
  try {
    await save(req.user!.id, { favorites: parsed.favorites })
    res.json(await readPreferences(req.user!.id))
  } catch {
    res.status(500).json({ error: 'could not save the favourites' })
  }
})

agentPreferencesRouter.put('/last-pick', async (req, res) => {
  const lastPick = parseLastPick(req.body?.pick)
  if (!lastPick) return res.status(400).json({ error: 'a pick names a connection and a model' })
  try {
    await save(req.user!.id, { lastPick })
    res.json(await readPreferences(req.user!.id))
  } catch {
    res.status(500).json({ error: 'could not save the pick' })
  }
})
