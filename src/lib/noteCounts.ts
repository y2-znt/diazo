import { create } from 'zustand'
import { canvasPages } from '../../shared/pages'
import { isMark, type MarkIntent } from '../../shared/reviewInk'
import type { ElementComment } from '../../shared/types'
import { useStore } from './store'

/** How many open marks of each kind a frame carries. */
export type NoteCounts = Readonly<Partial<Record<MarkIntent, number>>>

const NONE: ReadonlyMap<string, NoteCounts> = new Map()

/** The open marks of a page, counted by frame and by kind. */
export function countNotes(comments: readonly ElementComment[], pageId: string): Map<string, NoteCounts> {
  const byFrame = new Map<string, Partial<Record<MarkIntent, number>>>()
  for (const c of comments) {
    if (!isMark(c) || c.resolvedAt || c.pageId !== pageId || !c.ink.frameId) continue
    const counts = byFrame.get(c.ink.frameId) ?? {}
    counts[c.intent] = (counts[c.intent] ?? 0) + 1
    byFrame.set(c.ink.frameId, counts)
  }
  return byFrame
}

/* Counted once for the whole page, not by each frame: the app's store changes
   on every pointer move, and a frame hears only of a new count. */
const useCounts = create<{ byFrame: ReadonlyMap<string, NoteCounts> }>(() => ({ byFrame: NONE }))

function recount(s: ReturnType<typeof useStore.getState>) {
  const pageId = s.canvas ? (s.activePageId ?? canvasPages(s.canvas)[0]!.id) : null
  const byFrame = s.tool === 'mark' && pageId ? countNotes(s.comments, pageId) : NONE
  if (byFrame.size > 0 || useCounts.getState().byFrame.size > 0) useCounts.setState({ byFrame })
}

useStore.subscribe((s, prev) => {
  if (
    s.tool !== prev.tool ||
    s.comments !== prev.comments ||
    s.activePageId !== prev.activePageId ||
    s.canvas?.id !== prev.canvas?.id
  )
    recount(s)
})

/** A frame's open marks by kind in review mode; undefined for none, and outside it. */
export function useNoteCounts(frameId: string): NoteCounts | undefined {
  return useCounts((s) => s.byFrame.get(frameId))
}
