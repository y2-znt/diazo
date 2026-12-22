import { useState, useSyncExternalStore, type RefObject } from 'react'
import { CAMERA_SETTLE_MS } from '../lib/layoutZoom'
import type { NoteCamera } from '../lib/noteColumns'
import { useStore } from '../lib/store'

/* the canvas page writes what its panels cover on the stage's parent */
const CHROME = '[style*="--chrome-left"]'

/** What the notes' layout needs to know of the camera, read once it rests:
 *  while it pans or zooms every note keeps its place, and a pointer move costs
 *  one timer whatever the number of frames and notes. */
class NoteCameraSource {
  private snapshot: NoteCamera
  private listeners = new Set<() => void>()
  private unwatch: (() => void) | null = null

  constructor(private stage: RefObject<HTMLElement | null>) {
    const { x, zoom } = useStore.getState().viewport
    this.snapshot = { x, zoom, left: 0, right: window.innerWidth }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    this.unwatch ??= this.watch()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size > 0) return
      this.unwatch?.()
      this.unwatch = null
    }
  }

  getSnapshot = (): NoteCamera => this.snapshot

  private watch() {
    let timer = 0
    const stopStore = useStore.subscribe((s, prev) => {
      if (s.viewport === prev.viewport && s.uiHidden === prev.uiHidden) return
      window.clearTimeout(timer)
      timer = window.setTimeout(this.read, CAMERA_SETTLE_MS)
    })
    const stage = this.stage.current
    const chrome = stage?.closest(CHROME)
    const resize = new ResizeObserver(this.read)
    if (stage) resize.observe(stage)
    /* a panel opened, closed or resized */
    const panels = new MutationObserver(this.read)
    if (chrome) panels.observe(chrome, { attributes: true, attributeFilter: ['style'] })
    this.read()
    return () => {
      stopStore()
      window.clearTimeout(timer)
      resize.disconnect()
      panels.disconnect()
    }
  }

  private read = () => {
    const stage = this.stage.current
    if (!stage) return
    const { viewport, uiHidden } = useStore.getState()
    const chrome = uiHidden ? null : stage.closest<HTMLElement>(CHROME)
    const covered = (side: 'left' | 'right') =>
      parseFloat(chrome?.style.getPropertyValue(`--chrome-${side}`) ?? '') || 0
    const width = stage.clientWidth
    const next = {
      x: viewport.x,
      zoom: viewport.zoom,
      /* docked, the stage already starts where the panels end */
      left: Math.max(0, covered('left') - stage.offsetLeft),
      right: Math.min(width, (chrome?.clientWidth ?? width) - covered('right') - stage.offsetLeft),
    }
    const last = this.snapshot
    if (next.x === last.x && next.zoom === last.zoom && next.left === last.left && next.right === last.right) return
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }
}

/** The camera at rest and the open part of the stage it looks through. */
export function useNoteCamera(stage: RefObject<HTMLElement | null>): NoteCamera {
  const [source] = useState(() => new NoteCameraSource(stage))
  return useSyncExternalStore(source.subscribe, source.getSnapshot)
}
