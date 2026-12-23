/**
 * The model menu's state: the person's connections, the models they starred
 * and what they picked last (shared/modelPreferences.ts). The pick and the
 * favourites are the person's, kept by the server and the same in every
 * browser; the pick is independent of the Settings default that comments and
 * automations run on, and is resolved against what is connected whenever it is
 * shown or sent, so a connection that was dropped falls back to the default.
 *
 * `doop:agent-runner` in localStorage is where the pick lived before. It is
 * sent up once when the server has none, then kept as this browser's copy
 * (`synced`), for the moment before the server has answered.
 */
import { useEffect } from 'react'
import { create } from 'zustand'
import { api } from './api'
import { latestSave } from './latestSave'
import { useStore } from './store'
import {
  parseRunnerPick,
  resolveRunnerPick,
  type AgentRunner,
  type AgentRunners,
  type RunnerPick,
} from '../../shared/agentRunner'
import {
  favoriteKey,
  MAX_FAVORITES,
  parseLastPick,
  type FavoriteView,
  type LastPick,
} from '../../shared/modelPreferences'

export const RUNNER_PICK_KEY = 'doop:agent-runner'

/** What the menu has to say about a save that did not go through. */
export type PickProblem = 'pick' | 'favorites' | 'favoritesFull'

interface RunnerPickState {
  /** the person's pick as they made it, before it meets what is connected */
  stored: RunnerPick | null
  /** null until the server has answered */
  runners: AgentRunners | null
  /** the connections could not be read; `loadRunners` asks again */
  failed: boolean
  problem: PickProblem | null
  setPick: (pick: RunnerPick) => void
  toggleFavorite: (favorite: FavoriteView) => void
}

function storage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function readStoredPick(from: Pick<Storage, 'getItem'> | undefined): RunnerPick | null {
  return readCopy(from)?.pick ?? null
}

/** This browser's copy of the pick; `synced` once the server has had it. */
function readCopy(from: Pick<Storage, 'getItem'> | undefined): { pick: RunnerPick; synced: boolean } | undefined {
  try {
    const raw: unknown = JSON.parse(from?.getItem(RUNNER_PICK_KEY) ?? 'null')
    const pick = parseRunnerPick(raw)
    return pick && { pick, synced: (raw as { synced?: unknown }).synced === true }
  } catch {
    return undefined
  }
}

function writeCopy(pick: RunnerPick | null) {
  try {
    if (pick) storage()?.setItem(RUNNER_PICK_KEY, JSON.stringify({ ...pick, synced: true }))
    else storage()?.removeItem(RUNNER_PICK_KEY)
  } catch {
    /* private mode: the server still has it */
  }
}

const pickSaves = latestSave<RunnerPick | null>({
  save: async (pick) => {
    const lastPick = parseLastPick(pick)
    if (!lastPick) throw new Error('a pick names a connection and a model')
    await api.saveLastPick(lastPick)
    writeCopy(lastPick)
  },
  read: async () => (await api.modelPreferences()).lastPick ?? undefined,
  show: (stored) => useRunnerPick.setState({ stored }),
  failed: (err) => {
    console.error('[models] could not save the pick', err)
    useRunnerPick.setState({ problem: 'pick' })
  },
})

const favoriteSaves = latestSave<FavoriteView[]>({
  save: (favorites) => api.saveFavoriteModels(favorites.map(({ provider, model }) => ({ provider, model }))),
  read: async () => (await api.agentRunners()).favorites,
  show: (favorites) => useRunnerPick.setState(({ runners }) => (runners ? { runners: { ...runners, favorites } } : {})),
  failed: (err) => {
    console.error('[models] could not save the favourites', err)
    useRunnerPick.setState({ problem: 'favorites' })
  },
})

export const useRunnerPick = create<RunnerPickState>((set, get) => ({
  stored: readStoredPick(storage()),
  runners: null,
  failed: false,
  problem: null,
  setPick: (pick) => {
    set({ problem: null })
    pickSaves.push(pick)
  },
  toggleFavorite: (favorite) => {
    const favorites = get().runners?.favorites
    /* a list that could not be read is not an empty one: nothing to save over */
    if (!favorites) return
    const key = favoriteKey(favorite)
    const kept = favorites.filter((other) => favoriteKey(other) !== key)
    const adding = kept.length === favorites.length
    if (adding && kept.length >= MAX_FAVORITES) return set({ problem: 'favoritesFull' })
    set({ problem: null })
    favoriteSaves.push(adding ? [...kept, favorite] : kept)
  },
}))

/** The old browser-only pick, as the server keeps one: an entry that named no
 *  model meant its connection's own. */
function toKeep(pick: RunnerPick, runners: readonly AgentRunner[]): LastPick | undefined {
  const model = pick.model ?? runners.find((runner) => runner.provider === pick.provider)?.model
  return parseLastPick({ ...pick, model })
}

/** The server's answer meets what this browser shows: the server's pick wins,
 *  unless a newer change is still on its way there. */
function receive(answer: AgentRunners) {
  /* an answer without the list (an older server, a stubbed route) is nothing
     connected, never a crash in the composer */
  const runners = Array.isArray(answer?.runners) ? answer.runners : []
  const { favorites, lastPick } = answer ?? {}
  const shown = useRunnerPick.getState().runners?.favorites
  const savingFavorites = favoriteSaves.busy()
  useRunnerPick.setState({
    failed: false,
    runners: { ...answer, runners, ...(savingFavorites && shown ? { favorites: shown } : {}) },
  })
  if (favorites && !savingFavorites) favoriteSaves.confirm(favorites)
  /* preferences the server could not read: whether it has a pick is unknown,
     so this browser's copy is shown and nothing is sent */
  if (pickSaves.busy()) return
  if (!favorites) return pickSaves.confirm(useRunnerPick.getState().stored)
  if (lastPick) {
    pickSaves.confirm(lastPick)
    writeCopy(lastPick)
    useRunnerPick.setState({ stored: lastPick })
    return
  }
  const copy = readCopy(storage())
  const old = copy && !copy.synced ? toKeep(copy.pick, runners) : undefined
  if (old) {
    /* until the server has it, a failed save falls back to this copy */
    pickSaves.confirm(copy!.pick)
    pickSaves.push(old)
    return
  }
  /* a synced copy the server does not know is another person's, or one that
     was erased: it is not this person's pick */
  if (copy?.synced) {
    writeCopy(null)
    useRunnerPick.setState({ stored: null })
  }
  pickSaves.confirm(useRunnerPick.getState().stored)
}

/** Asks the server for the menu; an answer to an older ask is dropped. */
let asked = 0
export async function loadRunners(): Promise<void> {
  const mine = ++asked
  try {
    const answer = await api.agentRunners()
    if (mine === asked) receive(answer)
  } catch (err) {
    console.error('[models] could not read the connections', err)
    if (mine === asked) useRunnerPick.setState({ failed: true })
  }
}

/** The menu's data, read again whenever a mount or a connection change
 *  (`allowanceVersion`) makes it stale. */
export function useAgentRunners(): AgentRunners | null {
  const version = useStore((s) => s.allowanceVersion)
  const runners = useRunnerPick((s) => s.runners)
  useEffect(() => {
    void loadRunners()
  }, [version])
  return runners
}

/** The pick a card should carry right now, or nothing when the person has no
 *  connection of their own (the card runs on the server tier). Before the
 *  server has answered it is this browser's copy, which is what the chip shows. */
export function currentRunnerPick(): RunnerPick | undefined {
  const { runners, stored } = useRunnerPick.getState()
  return runners ? resolveRunnerPick(runners, stored)?.pick : (stored ?? undefined)
}
