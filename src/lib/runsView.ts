import { create } from 'zustand'
import type { RunsShown } from './runList'
import { useStore } from './store'

/* Where a person is in a canvas's runs: the filters they set, the run they
   opened, how far down they had scrolled. It outlives the panel, so a run
   opened and closed again leaves the list as it was. */

export interface RunsPlace extends RunsShown {
  /** the run on screen, in the list's place */
  runId?: string
}

const NOWHERE: RunsPlace = {}

const useRunsView = create<{ places: Readonly<Record<string, RunsPlace>> }>(() => ({ places: {} }))

export const useRunsPlace = (canvasId: string): RunsPlace => useRunsView((s) => s.places[canvasId] ?? NOWHERE)

function move(canvasId: string, change: Partial<RunsPlace>) {
  useRunsView.setState((s) => ({
    places: { ...s.places, [canvasId]: { ...(s.places[canvasId] ?? NOWHERE), ...change } },
  }))
}

export const narrowRuns = (canvasId: string, shown: RunsShown) => move(canvasId, shown)
export const openRun = (canvasId: string, runId: string) => move(canvasId, { runId })
export const closeRun = (canvasId: string) => move(canvasId, { runId: undefined })

/** Ask on the list of runs, whichever one was open. */
export function showRuns(canvasId: string) {
  closeRun(canvasId)
  useStore.getState().setAskView('runs')
}

const scrolled = new Map<string, number>()
export const runsScroll = {
  of: (canvasId: string) => scrolled.get(canvasId) ?? 0,
  keep: (canvasId: string, top: number) => void scrolled.set(canvasId, top),
}
