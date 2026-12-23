import type { AskElement } from '../../shared/askContext'
import { framePageId } from '../../shared/pages'
import { useStore } from './store'
import { runViewCommand } from './viewMenu'

/** Select a frame and bring it into view, on its page. Nothing happens for
 *  one that is off the canvas. */
export function goToFrame(frameId: string | undefined) {
  const s = useStore.getState()
  if (!frameId || !s.canvas?.frames.some((frame) => frame.id === frameId)) return
  s.select(frameId)
  s.requestFlyTo(frameId)
}

/** Selects frames and brings them into view together. Frames of several pages
 *  show the last one's page. */
export function goToFrames(frameIds: readonly string[]) {
  const s = useStore.getState()
  const { canvas } = s
  const frames = canvas?.frames.filter((frame) => frameIds.includes(frame.id)) ?? []
  const last = frames.find((frame) => frame.id === frameIds.at(-1)) ?? frames.at(-1)
  if (!canvas || !last) return
  const page = framePageId(canvas, last)
  const together = frames.filter((frame) => framePageId(canvas, frame) === page)
  if (together.length < 2) return goToFrame(last.id)
  s.selectMany([...together.filter((frame) => frame.id !== last.id), last].map((frame) => frame.id))
  /* a page just switched to fits itself first */
  requestAnimationFrame(() => requestAnimationFrame(() => runViewCommand('zoom-selection')))
}

/** The same, with one of its elements outlined. */
export function goToElement({ frameId, selector }: Pick<AskElement, 'frameId' | 'selector'>) {
  goToFrame(frameId)
  useStore.getState().setSelectedElement({ frameId, selector })
}
