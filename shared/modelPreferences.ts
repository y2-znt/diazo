/**
 * A person's own model menu: the models they starred, in their order, and
 * what they picked last. It follows them from one browser to the next
 * (server/agentPreferences.ts); nobody else reads or changes it.
 */
import { isRunnerProvider, parseRunnerPick, type RunnerPick, type RunnerProvider } from './agentRunner.ts'
import { toRunEffort, type RunEffort } from './runs.ts'

/** One starred model: the connection it runs on and its id there. */
export interface FavoriteModel {
  provider: RunnerProvider
  model: string
}

/** A favourite as the menu shows it. One whose connection is gone or off, or
 *  whose model the connection lost, stays in the list with `available` false
 *  until its person removes it. */
export interface FavoriteView extends FavoriteModel {
  name: string
  /** the connection's name: "Claude", "ChatGPT"… */
  connection: string
  available: boolean
}

/** A pick as it is kept between sessions, its effort one of the notches. */
export interface LastPick extends RunnerPick {
  model: string
  effort?: RunEffort
}

export interface ModelPreferences {
  favorites: FavoriteModel[]
  lastPick?: LastPick
}

export const MAX_FAVORITES = 30
const MAX_MODEL_ID = 120

export const favoriteKey = ({ provider, model }: FavoriteModel) => `${provider}|${model}`

function parseFavorite(value: unknown): FavoriteModel | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { provider, model } = value as Record<string, unknown>
  const id = typeof model === 'string' ? model.trim() : ''
  if (!isRunnerProvider(provider) || !id || id.length > MAX_MODEL_ID) return undefined
  return { provider, model: id }
}

/** The list a request sent, each model once, in order; an error in words when
 *  an entry is not one or there are too many. */
export function parseFavorites(value: unknown): { favorites: FavoriteModel[] } | { error: string } {
  if (!Array.isArray(value)) return { error: 'favorites must be a list' }
  const byKey = new Map<string, FavoriteModel>()
  for (const entry of value) {
    const favorite = parseFavorite(entry)
    if (!favorite) return { error: 'each favourite names a connection and a model' }
    if (!byKey.has(favoriteKey(favorite))) byKey.set(favoriteKey(favorite), favorite)
  }
  if (byKey.size > MAX_FAVORITES) return { error: `at most ${MAX_FAVORITES} favourites` }
  return { favorites: [...byKey.values()] }
}

/** A stored list, whatever became of its entries' providers since. */
export function readFavorites(value: unknown): FavoriteModel[] {
  return Array.isArray(value) ? value.flatMap((entry) => parseFavorite(entry) ?? []) : []
}

/** The pick to keep; undefined when it names no connection or no model. An
 *  effort is kept as its notch, one nobody knows is left out. */
export function parseLastPick(value: unknown): LastPick | undefined {
  const pick = parseRunnerPick(value)
  if (!pick?.model) return undefined
  const effort = toRunEffort(pick.effort)
  return { provider: pick.provider, model: pick.model, ...(effort ? { effort } : {}) }
}
