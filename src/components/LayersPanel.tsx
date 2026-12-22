import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { Frame } from '../../shared/types'
import type { ComponentDef } from '../../shared/components'
import { canEditOpenCanvas, pickedSelectors, useStore } from '../lib/store'
import { currentPageCanvas, usePageCanvas } from '../lib/pages'
import { PagesFoot } from './PagesPanel'
import { getIdentity } from '../lib/identity'
import { presenceColor } from '../lib/presence'
import { deleteFramesTracked } from '../lib/history'
import { api } from '../lib/api'
import { renameComponent } from '../lib/components'
import {
  ancestorsOf,
  buildLayerTree,
  filterLayers,
  holdsChildren,
  type DropPlace,
  type DropTarget,
  type LayerNode,
} from '../lib/layers'
import {
  deleteLayers,
  renameFrame,
  renameLayer,
  dropLayer,
  setFrameHidden,
  setFramesLocked,
  setLayerHidden,
  setLayerLocked,
  detachLayer,
  isStackLocked,
  isLayerLocked,
  restackFrame,
  stackRoom,
  shiftFrame,
  shiftLayer,
  standaloneSelector,
  takesLayers,
  transferLayer,
} from '../lib/layerEdits'
import { cn } from '@/lib/utils'
import { LayerKindIcon } from './LayerKindIcon'
import { ComponentsPanel } from './ComponentsPanel'
import { LibraryPanel } from './library/LibraryPanel'
import { useHasLibraries } from '../lib/findLibrary'
import { FrameContextMenu } from './FrameContextMenu'
import { FrameStatusMark } from './FrameApproval'
import { Panel, PanelBody, PanelClose, PanelHeader, type PanelResize, type PanelSurface } from './ui/panel'
import { TokensSection } from './TokensPanel'
import { Button } from './ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'
import { Input } from './ui/input'
import { Kbd } from './ui/kbd'
import { MenuKeys } from './MainMenu'
import { Tooltip } from './ui/tooltip'
import { ContextMenu, ContextMenuTrigger } from './ui/context-menu'
import { ElementContextMenu } from './ElementContextMenu'
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CollapseAllIcon,
  EyeClosedIcon,
  EyeIcon,
  FrameIcon,
  LayersIcon,
  ComponentIcon,
  BracesIcon,
  LibraryIcon,
  LockIcon,
  LockOpenIcon,
  PlusIcon,
  SearchIcon,
} from './ui/icons'
import { t as translate, useT, type PlainMessageKey } from '@/lib/i18n'
import { chordHint } from '../lib/actions/chords'
import { isTypingTarget } from '../lib/keys'

/* the tree indents 16px per level; frame rows sit at depth 0 */
const INDENT = 16
/* where a top-level row's caret starts */
const ROW_START = 10

/* how many of a frame's own rows come into view with it when it is selected */
const PEEK_ROWS = 6

/** The panel's faces: the header's word names the open one, its menu holds all. */
type View = 'layers' | 'components' | 'tokens' | 'library'
const VIEWS: readonly { value: View; label: PlainMessageKey; Icon: typeof LayersIcon }[] = [
  { value: 'layers', label: 'panels.layersTitle', Icon: LayersIcon },
  { value: 'components', label: 'panels.layersViewComponents', Icon: ComponentIcon },
  { value: 'tokens', label: 'panels.layersViewVariables', Icon: BracesIcon },
  { value: 'library', label: 'panels.layersViewLibraries', Icon: LibraryIcon },
]

function rowKey(frameId: string, selector: string) {
  return `${frameId}|${selector}`
}

/* one parse per frame html, shared between the search filter and the rows —
   keyed by id and checked against the html, so a drag (a new frame object,
   same html) never re-parses */
const treeCache = new Map<string, { html: string; tree: LayerNode[] }>()
function frameTree(frame: Frame): LayerNode[] {
  const hit = treeCache.get(frame.id)
  if (hit && hit.html === frame.html) return hit.tree
  const tree = buildLayerTree(frame.html)
  treeCache.set(frame.id, { html: frame.html, tree })
  return tree
}

/** One visible line of the tree. The list is flat so the arrow keys can walk
 *  it, and every element row knows its parent for ← — and whether something
 *  above it is hidden, since a hidden box takes its contents with it. */
type VisibleRow =
  | { kind: 'frame'; key: string; frame: Frame; open: boolean; empty: boolean }
  | {
      kind: 'node'
      key: string
      frame: Frame
      node: LayerNode
      depth: number
      open: boolean
      parentKey: string
      /** the frame or an ancestor element is hidden */
      dim: boolean
      /** the one layer of a standalone element: a shape on the canvas with
       *  no frame around it, listed at the root as Figma lists one */
      standalone?: boolean
    }
type NodeVisibleRow = Extract<VisibleRow, { kind: 'node' }>

/** A row at the top level of the tree: a frame, or a standalone element. */
function isRoot(row: VisibleRow): boolean {
  return row.kind === 'frame' || !!row.standalone
}

/** Where a dragged layer would land: next to or into a row, or at the
 *  root — out of every frame, as a standalone element on the canvas. A
 *  `root` drop on a row is the line above that top-level row: in front of
 *  it on the canvas, since the list runs front to back as Figma's does. */
type Drop = { key: string; place: DropPlace | 'root' }
/* the key of the root drop shown under the last row */
const ROOT_KEY = ''

/* a press has to travel this far before it is a drag rather than a click */
const DRAG_THRESHOLD = 4
/* the band at a row's top and bottom that means "next to", not "into" */
const EDGE_BAND = 0.3

function holds(node: LayerNode, selector: string): boolean {
  return node.children.some((c) => c.selector === selector || holds(c, selector))
}

/** Where a drop over `row` lands — a line above or below it, or into it.
 *  Only boxes that can hold children take an "into" drop (an <input> is a
 *  box with nothing in it, but nothing can go in it); an open box's lower
 *  part reads as "into" so the line under it always means "first child"
 *  rather than the ambiguous "after the subtree". A frame row is the top of
 *  its body. */
function dropOver(row: VisibleRow, fraction: number): DropPlace {
  if (row.kind === 'frame') return 'inside'
  if (row.node.kind !== 'box' || !holdsChildren(row.node.tag)) return fraction < 0.5 ? 'before' : 'after'
  if (fraction < EDGE_BAND) return 'before'
  if (!row.open && fraction > 1 - EDGE_BAND) return 'after'
  return 'inside'
}

function targetOf(row: VisibleRow, place: DropPlace): DropTarget {
  return { selector: row.kind === 'frame' ? 'body' : row.node.selector, place }
}

/** The tree's lines. `frames` is the page's paint order, back to front; the
 *  list runs the other way, so the frame in front is at the top. */
function visibleRows(frames: Frame[], query: string, expanded: Set<string>): VisibleRow[] {
  const rows: VisibleRow[] = []
  for (const frame of [...frames].reverse()) {
    const tree = query ? filterLayers(frameTree(frame), query) : null
    if (query && !frame.name.toLowerCase().includes(query) && tree?.length === 0) continue
    const walk = (list: LayerNode[], depth: number, parentKey: string, dim: boolean) => {
      for (const node of list) {
        const key = rowKey(frame.id, node.selector)
        const nodeOpen = node.children.length > 0 && (!!query || expanded.has(key))
        rows.push({ kind: 'node', key, frame, node, depth, open: nodeOpen, parentKey, dim })
        if (nodeOpen) walk(node.children, depth + 1, key, dim || node.hidden)
      }
    }
    /* a standalone element is its one layer, at the root */
    const standalone = standaloneSelector(frame)
    const shape = standalone ? (tree ?? frameTree(frame)).find((n) => n.selector === standalone) : undefined
    if (standalone && shape) {
      const key = rowKey(frame.id, shape.selector)
      const open = shape.children.length > 0 && (!!query || expanded.has(key))
      rows.push({
        kind: 'node',
        key,
        frame,
        node: shape,
        depth: 0,
        open,
        parentKey: '',
        dim: !!frame.hidden,
        standalone: true,
      })
      if (open) walk(shape.children, 1, key, !!frame.hidden || shape.hidden)
      continue
    }
    const open = !!query || expanded.has(frame.id)
    const nodes = open ? (tree ?? frameTree(frame)) : []
    rows.push({ kind: 'frame', key: frame.id, frame, open, empty: open && nodes.length === 0 })
    walk(nodes, 1, frame.id, !!frame.hidden)
  }
  return rows
}

/** `expanded` with the selected frame open, down to its design when one box
 *  holds all of it, and every row above the selected element. */
function withSelection(
  expanded: Set<string>,
  frames: Frame[],
  frameId: string | null,
  element: { frameId: string; selector: string } | null,
): Set<string> {
  const next = new Set(expanded)
  const selected = frameId && frames.find((f) => f.id === frameId)
  if (selected) {
    next.add(selected.id)
    const [only, ...more] = frameTree(selected)
    if (only && !more.length && !standaloneSelector(selected)) next.add(rowKey(selected.id, only.selector))
  }
  if (!element) return next
  next.add(element.frameId)
  const frame = frames.find((f) => f.id === element.frameId)
  for (const node of (frame && ancestorsOf(frameTree(frame), element.selector)) ?? [])
    next.add(rowKey(element.frameId, node.selector))
  return next
}

/** The Layers rail: every frame on the canvas, opening into the element tree
 *  of its HTML. Selection runs both ways — a row selects the element in the
 *  frame, a click in the frame highlights its row. */
export function LayersPanel({
  onAddFrame,
  surface = 'floating',
  onClose,
  resize,
  style,
}: {
  onAddFrame: () => void
  /** carries the panel's top and bottom: the page keeps it clear of the top
   *  line and the bar */
  style?: CSSProperties
  /* 'inline' when the panel is filling a mobile Sheet rather than floating */
  surface?: PanelSurface
  /** inline only: the sheet's close, in the collapse control's place */
  onClose?: () => void
  resize?: PanelResize
}) {
  /* a row's pointerleave never fires if the panel goes away under it */
  useEffect(() => () => useStore.getState().setHoveredLayer(null), [])
  /* which of the panel's faces shows; in the store, so a command can open the
     panel straight onto one. The last library gone, its face is the tree again */
  const hasLibraries = useHasLibraries()
  const wanted = useStore((s) => s.layersTab)
  const tab: View = wanted === 'library' && !hasLibraries ? 'layers' : wanted
  const setTab = useStore((s) => s.setLayersTab)
  /* view and comment links browse the tree; nothing in it moves or changes */
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const pageCanvas = usePageCanvas()
  const frames = useMemo(() => pageCanvas?.frames ?? [], [pageCanvas])
  const selectedId = useStore((s) => s.selectedId)
  const selectedElement = useStore((s) => s.selectedElement)
  /* every row of a multi-element pick is highlighted; a string key keeps
     the selection identity-stable between store updates */
  const pickedKeys = useStore((s) =>
    s.selectedElement
      ? pickedSelectors(s)
          .map((selector) => rowKey(s.selectedElement!.frameId, selector))
          .join('\n')
      : '',
  )
  const pickedRows = useMemo(() => new Set(pickedKeys.split('\n')), [pickedKeys])
  const setLayersOpen = useStore((s) => s.setLayersOpen)
  const t = useT()
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const searchField = useRef<HTMLInputElement>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  /* a panel opened on a selection opens on it: the frame, and every row above
     the picked element */
  const [expanded, setExpanded] = useState<Set<string>>(() =>
    withSelection(new Set(), frames, selectedId, selectedElement),
  )
  /* the row being dragged and where it would land; the pointer handlers are
     bound to the window for the length of the press, so they read the rows
     through a ref rather than a stale closure */
  const [drag, setDrag] = useState<VisibleRow | null>(null)
  const [drop, setDrop] = useState<Drop | null>(null)
  const rowsRef = useRef<VisibleRow[]>([])
  const didDrag = useRef(false)

  /* the selected frame opens on its own, and a selection made inside a frame
     opens every row above it — derived from the selection during render, not
     in an effect, so the tree is right on the first paint */
  const [seenFrame, setSeenFrame] = useState(selectedId)
  if (seenFrame !== selectedId) {
    setSeenFrame(selectedId)
    if (selectedId) setExpanded((prev) => withSelection(prev, frames, selectedId, null))
  }
  const [seenElement, setSeenElement] = useState(selectedElement)
  if (seenElement !== selectedElement) {
    setSeenElement(selectedElement)
    if (selectedElement) setExpanded((prev) => withSelection(prev, frames, null, selectedElement))
  }

  /* ⌥L (Collapse layers) folds every row */
  const collapseAt = useStore((s) => s.layersCollapseAt)
  const [seenCollapse, setSeenCollapse] = useState(collapseAt)
  if (seenCollapse !== collapseAt) {
    setSeenCollapse(collapseAt)
    setExpanded(new Set())
  }

  function setOpen(key: string, open: boolean) {
    setExpanded((prev) => {
      if (prev.has(key) === open) return prev
      const next = new Set(prev)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const q = query.trim().toLowerCase()
  const rows = useMemo(() => visibleRows(frames, q, expanded), [frames, q, expanded])
  useEffect(() => {
    rowsRef.current = rows
  }, [rows])
  const currentKey = selectedElement ? rowKey(selectedElement.frameId, selectedElement.selector) : selectedId

  /* a selected frame comes into view with the first of its layers, wherever it
     sits in the list; a picked element brings its own row (Row) */
  useEffect(() => {
    if (!selectedId || useStore.getState().selectedElement) return
    const list = rowsRef.current
    const first = list.findIndex((r) => r.frame.id === selectedId)
    if (first < 0) return
    let last = first
    while (last - first < PEEK_ROWS && list[last + 1]?.frame.id === selectedId) last++
    for (const row of [list[last], list[first]])
      treeRef.current?.querySelector(`[data-row-key="${CSS.escape(row!.key)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [selectedId])

  function openSearch() {
    setSearching(true)
    searchField.current?.focus()
  }
  /* a filter nobody can see would leave rows missing: closing clears it */
  function closeSearch() {
    setSearching(false)
    setQuery('')
  }
  function show(next: View) {
    if (next !== 'layers') closeSearch()
    setTab(next)
  }

  /* "/" searches the panel it is typed in; the canvas's own "/" asks the agent.
     A menu or a popover of the panel is not in it: its keys are its own */
  function onPanelKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || tab !== 'layers') return
    if (isTypingTarget(e.target) || !e.currentTarget.contains(e.target as Node)) return
    e.preventDefault()
    e.stopPropagation()
    openSearch()
  }

  /* a layer row opens the element properties panel; a frame row closes it
     and leaves the frame's own inspector to the frame-name click */
  function activate(row: VisibleRow, toggle = false) {
    const s = useStore.getState()
    /* ⇧/⌘-click adds a layer to the frame's picked set, or drops it */
    if (toggle && row.kind === 'node' && s.selectedElement?.frameId === row.frame.id) {
      s.toggleElement({ frameId: row.frame.id, selector: row.node.selector })
      return
    }
    s.select(row.frame.id)
    /* a plain click narrows a multi-element pick to this row, as on the canvas */
    s.pickElement(row.kind === 'node' ? { frameId: row.frame.id, selector: row.node.selector } : null, true)
  }

  /* the root drop just past `root`: the line above the next top-level row,
     or the list's tail */
  function rootDropAfter(root: VisibleRow): Drop {
    const roots = rowsRef.current.filter(isRoot)
    const next = roots[roots.indexOf(root) + 1]
    return { key: next?.key ?? ROOT_KEY, place: 'root' }
  }

  /* where a dragged frame, or a standalone element, would go among the
     top-level rows: above the row under the pointer, or below it (above
     the next one) from its lower half or anywhere inside an open frame.
     A spot that leaves it where it is draws no line. */
  function restackAt(dragged: VisibleRow, row: VisibleRow | undefined, fraction: number): Drop | null {
    const roots = rowsRef.current.filter(isRoot)
    const own = roots.find((r) => r.frame.id === dragged.frame.id)
    const root = row && roots.find((r) => r.frame.id === row.frame.id)
    const drop: Drop = !root
      ? { key: ROOT_KEY, place: 'root' }
      : row === root && fraction < 0.5
        ? { key: root.key, place: 'root' }
        : rootDropAfter(root)
    /* the line just above or just below its own row */
    if (own && (drop.key === own.key || drop.key === rootDropAfter(own).key)) return null
    return drop
  }

  /* the drop under the pointer: a row that is neither the element itself
     nor inside it. A row of another frame takes the element too, unless that
     frame is locked or a standalone drawing still holding its shape
     (transferLayer refuses those, so the line must not promise them); a
     standalone whose shape was dragged out stays behind empty and takes a
     layer back. A frame row only changes places with the rows around it. */
  function dropAt(dragged: VisibleRow, x: number, y: number): Drop | null {
    const under = document.elementFromPoint(x, y)
    /* the line round the open frame counts as the top edge of the row under it */
    const el = under?.closest<HTMLElement>('[data-row-key], [data-row-divider]')
    const key = el?.dataset.rowKey ?? el?.dataset.rowDivider
    const row = el ? rowsRef.current.find((r) => r.key === key) : undefined
    const inList = !!under?.closest('[data-slot="panel-body"]')
    const fraction = el?.dataset.rowKey ? (y - el.getBoundingClientRect().top) / el.getBoundingClientRect().height : 0
    if (dragged.kind === 'frame') return row || inList ? restackAt(dragged, row, fraction) : null
    /* the list's empty tail is the root: out of every frame, onto the canvas, at the back */
    if (!row || !el) {
      if (!inList) return null
      return dragged.standalone ? restackAt(dragged, undefined, 0) : { key: ROOT_KEY, place: 'root' }
    }
    if (row.key === dragged.key) return null
    const standalone = row.kind === 'node' && !!row.standalone
    if (dragged.standalone) {
      /* a standalone element changes places with the top-level rows, or
         goes into a frame from the middle of its row or one of its layers */
      if (standalone || row.frame.id === dragged.frame.id) return restackAt(dragged, row, fraction)
      if (row.kind === 'frame' && fraction < EDGE_BAND) return restackAt(dragged, row, 0)
      if (row.kind === 'frame' && !row.open && fraction > 1 - EDGE_BAND) return restackAt(dragged, row, 1)
    } else if ((row.kind === 'frame' || standalone) && fraction < EDGE_BAND)
      /* the band above a top-level row means "beside it, at the root"; the
         layer's own frame counts, since nothing else lies in front of the
         first frame in the list */
      return { key: row.key, place: 'root' }
    /* a standalone element is one shape, not a box for others */
    if (standalone) return null
    if (row.frame.id !== dragged.frame.id && !takesLayers(row.frame, frameTree(row.frame).length > 0)) return null
    if (row.kind === 'node' && row.frame.id === dragged.frame.id && holds(dragged.node, row.node.selector)) return null
    return { key: row.key, place: dropOver(row, fraction) }
  }

  /* the index in `list` (back to front) a root drop puts a frame at: just
     in front of the row it is drawn above, or behind the last listed row
     for the tail */
  function stackSlot(target: Drop, list: Frame[]): number {
    const roots = rowsRef.current.filter(isRoot)
    const index = (row: VisibleRow | undefined) => (row ? list.findIndex((f) => f.id === row.frame.id) : -1)
    if (target.key === ROOT_KEY) return Math.max(0, index(roots[roots.length - 1]))
    return index(roots.find((r) => r.key === target.key)) + 1
  }

  /* a press on a layer row turns into a drag once it travels; the row is
     dropped where the pointer lets go, and the click that follows a drag is
     swallowed so the drop does not double as a select. The target is read
     again at release (the list may have scrolled under a still pointer),
     dropLayer and transferLayer check the frames against the store (a
     collaborator may have edited one during the drag), and a cancelled
     gesture drops nothing. A drop on another frame's row carries the
     element over into that frame. */
  function onRowPointerDown(e: ReactPointerEvent<HTMLDivElement>, row: VisibleRow) {
    if (e.button !== 0 || readOnly) return
    /* a locked frame or shape keeps its place in the stack */
    if (isRoot(row) && isStackLocked(row.frame)) return
    const start = { x: e.clientX, y: e.clientY }
    const body = e.currentTarget.closest<HTMLElement>('[data-slot="panel-body"]')
    let active = false
    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      setDrag(null)
      setDrop(null)
    }
    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_THRESHOLD) return
        active = true
        didDrag.current = true
        setDrag(row)
      }
      if (body) {
        const rect = body.getBoundingClientRect()
        if (ev.clientY < rect.top + 24) body.scrollBy(0, -8)
        else if (ev.clientY > rect.bottom - 24) body.scrollBy(0, 8)
      }
      setDrop(dropAt(row, ev.clientX, ev.clientY))
    }
    const onUp = (ev: PointerEvent) => {
      const wasActive = active
      finish()
      if (!wasActive) return
      const target = dropAt(row, ev.clientX, ev.clientY)
      const over = target && rowsRef.current.find((r) => r.key === target.key)
      if (!target) return
      if (target.place === 'root') {
        /* a frame or a standalone element changes places; an element
           comes out of its frame onto the canvas, at that place */
        const stacked = currentPageCanvas()?.frames ?? []
        if (isRoot(row)) {
          const others = stacked.filter((f) => f.id !== row.frame.id)
          restackFrame(stacked, row.frame.id, stackSlot(target, others))
        } else if (row.kind === 'node') {
          const slot = stackSlot(target, stacked)
          void stackRoom(stacked, slot).then((room) => {
            if (room) return detachLayer(row.frame, row.node.selector, room)
          })
        }
        return
      }
      if (!over || row.kind !== 'node') return
      if (over.frame.id === row.frame.id) dropLayer(row.frame, row.node.selector, targetOf(over, target.place))
      else transferLayer(row.frame, row.node.selector, over.frame, targetOf(over, target.place))
    }
    const onCancel = () => finish()
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  /* ↑↓ walk the visible rows, ⌥↑↓ move the selected layer among its
     siblings, ←→ close and open rows, ⌫ deletes what is selected, ↵ flies to
     the frame — the panel is a tree, so it drives like one */
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).tagName === 'INPUT') return
    const index = rows.findIndex((r) => r.key === currentKey)
    const row = index >= 0 ? rows[index] : undefined
    const step = (dir: 1 | -1) => {
      const next = rows[index < 0 ? (dir === 1 ? 0 : rows.length - 1) : index + dir]
      if (next) activate(next)
    }
    const shift = (dir: 1 | -1) => {
      if (!row || readOnly) return
      /* a top-level row moves through the stack; the list runs front to back */
      if (isRoot(row)) shiftFrame(frames, row.frame.id, dir)
      else if (row.kind === 'node') shiftLayer(row.frame, row.node.selector, dir)
    }
    switch (e.key) {
      case 'ArrowDown':
        if (e.altKey) shift(1)
        else step(1)
        break
      case 'ArrowUp':
        if (e.altKey) shift(-1)
        else step(-1)
        break
      case 'ArrowRight':
        if (row && !row.open) setOpen(row.key, true)
        else step(1)
        break
      case 'ArrowLeft':
        if (row?.open) setOpen(row.key, false)
        else if (row?.kind === 'node') {
          const parent = rows.find((r) => r.key === row.parentKey)
          if (parent) activate(parent)
        }
        break
      case 'Enter':
        if (row) useStore.getState().requestFlyTo(row.frame.id)
        break
      case 'Backspace':
      case 'Delete':
        /* a held key repeats: once the element is gone the frame row would
           be next, so only the first press deletes */
        if (e.repeat || readOnly) break
        /* a locked frame stays; deleteLayers refuses a locked element itself
           and takes a standalone element's shell frame along with its layer */
        if (row?.kind === 'frame') {
          if (!row.frame.locked) deleteFramesTracked([row.frame])
        } else if (row) deleteLayers(row.frame, pickedSelectors(useStore.getState()))
        break
      default:
        return
    }
    e.preventDefault()
    /* the canvas page listens for ⌫ on window and deletes the selected
       frame — keys the tree handled must not reach it */
    e.stopPropagation()
  }

  const { label: viewLabel } = VIEWS.find((view) => view.value === tab)!
  /* the first row of the frame after the selected one: the line above it closes
     the open frame, as the one above the frame itself opens it */
  const roots = rows.filter(isRoot)
  const at = selectedId ? roots.findIndex((r) => r.frame.id === selectedId) : -1
  const dividers = new Set(at < 0 ? [] : [at > 0 ? roots[at]!.key : null, roots[at + 1]?.key ?? null])
  return (
    <Panel
      surface={surface}
      resize={resize}
      data-layers-panel=""
      className={cn(
        /* summoned (Abyss): glass over the canvas, in from the left */
        surface === 'floating' && 'top-16 bottom-24 left-3 w-[264px] animate-enter rounded-[18px]',
        surface === 'docked' && 'left-0 w-[264px] border-r',
      )}
      style={style}
      onKeyDown={onPanelKeyDown}
    >
      <PanelHeader className="h-10 gap-1 border-b-0 pr-4 pl-2 font-medium max-md:h-12">
        <span className="flex min-w-0 flex-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-layers-view={tab}
                aria-label={t('panels.layersViewMenu', { view: t(viewLabel) })}
                className="group/view -ml-1.5 flex h-[26px] min-w-0 items-center gap-1 rounded-tag px-1.5 text-body text-ink outline-none hover:bg-fill focus-visible:outline-2 focus-visible:outline-signal data-[state=open]:bg-fill max-md:h-10"
              >
                <span className="truncate">{t(viewLabel)}</span>
                <ChevronDownIcon className="size-3 flex-none text-ink-3 opacity-0 group-hover/view:opacity-100 group-focus-visible/view:opacity-100 group-data-[state=open]/view:opacity-100 max-md:opacity-100" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              width="md"
              align="start"
              /* the canvas listens on window: a letter that finds a row is not a
                 tool, and Esc closes the menu without dropping the selection */
              onKeyDown={(e) => e.stopPropagation()}
              onEscapeKeyDown={(e) => e.stopPropagation()}
            >
              <DropdownMenuRadioGroup value={tab} onValueChange={(next) => show(next as View)}>
                {VIEWS.filter(({ value }) => value !== 'library' || hasLibraries).map(({ value, label, Icon }) => (
                  <DropdownMenuRadioItem key={value} value={value}>
                    <Icon className="size-4 text-ink-3" />
                    {t(label)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              {tab === 'layers' && (
                <>
                  <DropdownMenuSeparator />
                  {!readOnly && (
                    <DropdownMenuItem onSelect={onAddFrame}>
                      <PlusIcon className="size-4 text-ink-3" />
                      {t('panels.layersNewFrame')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onSelect={() => setExpanded(new Set())}>
                    <CollapseAllIcon className="size-4 text-ink-3" />
                    <span className="flex-1">{t('panels.layersCollapseAll')}</span>
                    <MenuKeys>{chordHint({ code: 'KeyL', alt: true })}</MenuKeys>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
        {tab === 'layers' && (
          <Tooltip label={t('panels.layersSearch')} side="bottom">
            <Button
              variant="bare"
              size="icon-sm"
              className="rounded-pill text-ink-3 max-md:size-10"
              aria-label={t('panels.layersSearch')}
              aria-expanded={searching}
              onClick={() => (searching ? closeSearch() : openSearch())}
            >
              <SearchIcon className="size-3.5" />
            </Button>
          </Tooltip>
        )}
        {surface === 'inline' ? (
          <PanelClose label={t('common.close')} onClick={onClose} />
        ) : (
          <Tooltip label={t('panels.layersCollapsePanel')} side="bottom" align="end">
            <Button
              variant="bare"
              size="icon-sm"
              className="-mx-[5px] rounded-tag"
              aria-label={t('panels.layersCollapsePanel')}
              onClick={() => setLayersOpen(false)}
            >
              <Kbd>L</Kbd>
            </Button>
          </Tooltip>
        )}
      </PanelHeader>
      {tab === 'components' && <ComponentsPanel />}
      {tab === 'library' && <LibraryPanel />}
      {tab === 'tokens' && (
        <PanelBody className="flex flex-col pb-2">
          <TokensSection />
        </PanelBody>
      )}
      {tab === 'layers' && (
        <>
          {searching && (
            <div className="flex-none px-2 pb-2">
              <label className="flex h-[30px] items-center gap-2 rounded-control bg-fill px-2.5 text-ink-3 focus-within:shadow-field-focus max-md:h-10">
                <SearchIcon className="size-3.5 flex-none" />
                <Input
                  ref={searchField}
                  autoFocus
                  variant="bare"
                  inputSize="auto"
                  className="h-full text-body placeholder:text-ink-3 md:text-body"
                  aria-label={t('panels.layersSearch')}
                  placeholder={t('panels.layersSearch')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Escape' && e.key !== 'ArrowDown') return
                    e.preventDefault()
                    e.stopPropagation()
                    if (e.key === 'Escape') closeSearch()
                    treeRef.current?.focus()
                  }}
                />
              </label>
            </div>
          )}
          <PanelBody
            ref={treeRef}
            className={cn('px-2 outline-none', drag && 'cursor-grabbing')}
            role="tree"
            aria-label={t('panels.layersTitle')}
            tabIndex={0}
            onKeyDown={onKeyDown}
            onClickCapture={(e) => {
              if (!didDrag.current) return
              didDrag.current = false
              e.stopPropagation()
            }}
          >
            {frames.length === 0 && (
              <div className="px-3 py-6 text-center text-label text-ink-3">{t('panels.layersEmpty')}</div>
            )}
            {frames.length > 0 && rows.length === 0 && (
              <div className="px-3 py-6 text-center text-label text-ink-3">
                {t('panels.layersNoMatch', { query: query.trim() })}
              </div>
            )}
            {rows.map((row) => (
              <Fragment key={row.key}>
                {dividers.has(row.key) && (
                  <div aria-hidden data-row-divider={row.key} className="flex h-4 items-center px-1.5">
                    <span className="h-px flex-1 bg-line-soft" />
                  </div>
                )}
                {row.kind === 'frame' ? (
                  <FrameRow
                    row={row}
                    selected={row.frame.id === selectedId && !selectedElement}
                    current={row.frame.id === selectedId}
                    quiet={at >= 0 && row.frame.id !== selectedId}
                    dragging={drag?.key === row.key}
                    drop={drop?.key === row.key ? drop.place : undefined}
                    onToggle={() => setOpen(row.key, !row.open)}
                    onActivate={() => activate(row)}
                    onPointerDown={(e) => onRowPointerDown(e, row)}
                  />
                ) : (
                  <NodeRow
                    row={row}
                    selected={pickedRows.has(row.key)}
                    quiet={at >= 0 && row.frame.id !== selectedId}
                    dragging={drag?.key === row.key}
                    drop={drop?.key === row.key ? drop.place : undefined}
                    onToggle={() => setOpen(row.key, !row.open)}
                    onActivate={(toggle) => activate(row, toggle)}
                    onPointerDown={(e) => onRowPointerDown(e, row)}
                  />
                )}
              </Fragment>
            ))}
            {drop?.key === ROOT_KEY && (
              <div aria-hidden className="pointer-events-none mx-1.5 h-0.5 rounded-full bg-brand" />
            )}
          </PanelBody>
          <PagesFoot inSheet={surface === 'inline'} />
        </>
      )}
    </Panel>
  )
}

/** The editor owns its keys and pointer gestures while a name is being typed. */
function ItemNameInput({
  name,
  onCommit,
  onDone,
}: {
  name: string
  onCommit: (value: string) => void
  onDone: () => void
}) {
  const t = useT()
  const finished = useRef(false)
  function finish(input: HTMLInputElement, save: boolean) {
    if (finished.current) return
    finished.current = true
    if (save && input.value.trim() !== name) onCommit(input.value)
    onDone()
  }
  return (
    <Input
      autoFocus
      aria-label={t('panels.layersName')}
      variant="bare"
      inputSize="auto"
      className="h-5 w-full rounded-[5px] bg-fill px-1 text-ink shadow-field-focus md:text-body"
      defaultValue={name}
      onFocus={(e) => e.target.select()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onBlur={(e) => finish(e.currentTarget, true)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return
        e.preventDefault()
        const tree = e.currentTarget.closest<HTMLElement>('[role="tree"]')
        finish(e.currentTarget, e.key === 'Enter')
        tree?.focus()
      }}
    />
  )
}

/* A standalone main's row shows its frame's name; the server renames that
   frame with the component only while the two names agree, so otherwise the
   frame takes the saved name here. A component rename has no undo, so this
   companion write records none either. */
async function renameMain(def: ComponentDef, frame: Frame, standalone: boolean, value: string) {
  const saved = await renameComponent(def, value)
  const current = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
  if (!saved || !standalone || !current || current.name === saved) return
  useStore.getState().patchFrameLocal(current.id, { name: saved })
  try {
    await api.updateFrame(current.id, { name: saved })
  } catch (error) {
    const s = useStore.getState()
    if (s.canvas?.frames.find((f) => f.id === current.id)?.name === saved)
      s.patchFrameLocal(current.id, { name: current.name })
    s.pushNotice(
      error instanceof Error && error.message
        ? error.message
        : translate('panels.layersRenameFailed', { name: current.name }),
    )
  }
}

function useItemRename(name: string, allowed: boolean, onCommit: (value: string) => void) {
  const [renaming, setRenaming] = useState(false)
  return {
    label:
      renaming && allowed ? <ItemNameInput name={name} onCommit={onCommit} onDone={() => setRenaming(false)} /> : name,
    startRename: () => {
      if (allowed) setRenaming(true)
    },
  }
}

function FrameRow({
  row,
  selected,
  current,
  quiet,
  dragging,
  drop,
  onToggle,
  onActivate,
  onPointerDown,
}: {
  row: Extract<VisibleRow, { kind: 'frame' }>
  selected: boolean
  /** the frame is selected, whether or not an element inside it is */
  current: boolean
  /** another frame is selected: this one steps back */
  quiet: boolean
  dragging: boolean
  drop?: Drop['place']
  onToggle: () => void
  onActivate: () => void
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void
}) {
  const { frame } = row
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const { label, startRename } = useItemRename(frame.name, !readOnly && !frame.locked, (value) =>
    renameFrame(frame.id, value),
  )
  const stream = useStore((s) => s.streams[frame.id])
  const presences = useStore((s) => s.presences)
  const me = getIdentity().clientId
  const here = Object.values(presences).filter((p) => p.activeFrameId === frame.id && p.clientId !== me)
  /* an agent in the frame turns its dot to life; a person is a dot of their own */
  const agent = stream?.name ?? here.find((p) => p.kind === 'agent')?.name
  const editors = here.filter((p) => p.kind !== 'agent' && p.name !== stream?.name)
  /* Paste from this menu lands mid-stage rather than under the rail */
  const pasteAt = useRef({ x: 0, y: 0 })
  const t = useT()
  return (
    <>
      <ContextMenu>
        {/* every item in the frame menu is an edit */}
        <ContextMenuTrigger asChild disabled={readOnly}>
          <Row
            data-row-key={row.key}
            depth={0}
            /* an open, empty frame shows the drop as the line its first
               layer would sit on, under the caption, not as a box */
            drop={row.empty && drop === 'inside' ? undefined : drop}
            caret={<Caret open={row.open} present />}
            onCaret={onToggle}
            icon={<FrameIcon className="size-[15px]" />}
            label={label}
            title={frame.name}
            className={cn(current && 'text-ink', quiet && 'text-ink-3', dragging && 'opacity-40')}
            selected={selected}
            hidden={!!frame.hidden}
            dimmed={!!frame.hidden}
            onToggleHidden={readOnly ? undefined : () => setFrameHidden(frame, !frame.hidden)}
            locked={!!frame.locked}
            onToggleLocked={readOnly ? undefined : () => setFramesLocked([frame], !frame.locked)}
            onClick={onActivate}
            onDoubleClick={startRename}
            onContextMenu={() => {
              pasteAt.current = { x: window.innerWidth / 2, y: window.innerHeight / 2 }
              if (!useStore.getState().selectedIds.includes(frame.id)) onActivate()
            }}
            onPointerDown={onPointerDown}
            trailing={
              <>
                <FrameStatusMark frame={frame} agent={agent} />
                {/* who else is in the frame right now: a colour dot each, no
                    names — the presence pill in the bar says who is who */}
                {editors.map((p) => (
                  <span
                    key={p.clientId}
                    title={p.name}
                    className="size-2 flex-none rounded-full"
                    style={{ background: presenceColor(p) }}
                  />
                ))}
              </>
            }
          />
        </ContextMenuTrigger>
        <FrameContextMenu frame={frame} at={pasteAt} onRename={startRename} />
      </ContextMenu>
      {/* the caption stands in for the frame's body, so a layer dragged
          onto it lands in the frame as a drop on the frame row would; the
          drop is drawn as one line between the row and the caption, at the
          indent the layer will take */}
      {row.empty && (
        <div data-row-key={row.key} className="relative rounded-[8px] py-1 pl-[46px] text-caption text-ink-3">
          {drop === 'inside' && (
            <span
              aria-hidden
              className="pointer-events-none absolute -top-px right-1 z-[1] h-0.5 rounded-full bg-brand"
              style={{ left: ROW_START + INDENT }}
            />
          )}
          {t('panels.layersEmptyFrame')}
        </div>
      )}
    </>
  )
}

function NodeRow({
  row,
  selected,
  quiet,
  dragging,
  drop,
  onToggle,
  onActivate,
  onPointerDown,
}: {
  row: NodeVisibleRow
  selected: boolean
  /** another frame is selected: this one's layers step back with it */
  quiet: boolean
  dragging: boolean
  drop?: Drop['place']
  onToggle: () => void
  onActivate: (toggle: boolean) => void
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void
}) {
  const { frame, node } = row
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const hasChildren = node.children.length > 0
  const component = useStore((s) =>
    node.componentId ? s.canvas?.components?.find((def) => def.id === node.componentId) : undefined,
  )
  const componentName = component?.name
  /* a standalone element is its frame: its name, eye, lock and menu all
     belong to the frame */
  const standalone = !!row.standalone
  /* a component's rows are named after it: the main's row renames the
     component, an instance's is not renamed on its own */
  const { label, startRename } = useItemRename(
    standalone ? frame.name : (componentName ?? node.label),
    !readOnly && !frame.locked && !node.locked && (!component || node.component === 'main'),
    (value) => {
      if (component) {
        void renameMain(component, frame, standalone, value)
        return
      }
      if (standalone) renameFrame(frame.id, value)
      else renameLayer(frame.id, node.selector, value)
    },
  )
  const pasteAt = useRef({ x: 0, y: 0 })
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild disabled={readOnly}>
        <Row
          data-row-key={row.key}
          depth={row.depth}
          drop={drop}
          caret={<Caret open={row.open} present={hasChildren} />}
          onCaret={hasChildren ? onToggle : undefined}
          icon={
            node.component ? (
              <ComponentIcon
                width={14}
                height={14}
                className={node.component === 'main' ? 'text-brand' : 'text-brand opacity-70'}
              />
            ) : (
              <LayerKindIcon kind={node.kind} />
            )
          }
          label={label}
          detail={standalone || componentName ? undefined : node.detail}
          selected={selected}
          /* a standalone element is hidden by its frame or by its own
             attribute (⌘⇧H sets the latter): the row shows either, and its
             eye clears both or hides the frame */
          hidden={standalone ? !!frame.hidden || node.hidden : node.hidden}
          dimmed={row.dim || node.hidden}
          onToggleHidden={
            readOnly
              ? undefined
              : standalone
                ? () => {
                    if (frame.hidden || node.hidden) {
                      if (node.hidden) setLayerHidden(frame, node.selector, false)
                      if (frame.hidden) setFrameHidden(frame, false)
                    } else setFrameHidden(frame, true)
                  }
                : () => setLayerHidden(frame, node.selector, !node.hidden)
          }
          /* a standalone element is locked by its frame or by its own
             attribute (⌘⇧L sets the latter): the row shows either, and its
             lock clears both or locks the frame */
          locked={standalone ? !!frame.locked || node.locked : node.locked}
          onToggleLocked={
            readOnly
              ? undefined
              : standalone
                ? () => {
                    if (frame.locked || node.locked) {
                      if (node.locked) setLayerLocked(frame, node.selector, false)
                      if (frame.locked) setFramesLocked([frame], false)
                    } else setFramesLocked([frame], true)
                  }
                : () => setLayerLocked(frame, node.selector, !node.locked)
          }
          title={standalone ? frame.name : (componentName ?? node.label)}
          className={cn(quiet && 'text-ink-3', dragging && 'opacity-40')}
          onClick={(e) => onActivate(e.shiftKey || e.metaKey || e.ctrlKey)}
          onDoubleClick={() => {
            if (!isLayerLocked(frame, node.selector)) startRename()
          }}
          onContextMenu={() => {
            pasteAt.current = { x: window.innerWidth / 2, y: window.innerHeight / 2 }
            onActivate(false)
          }}
          onPointerDown={onPointerDown}
          /* the row under the pointer is outlined on the canvas too, as a
             hover over the frame itself would */
          onPointerEnter={() => useStore.getState().setHoveredLayer({ frameId: frame.id, selector: node.selector })}
          onPointerLeave={() => {
            const s = useStore.getState()
            if (s.hoveredLayer?.frameId === frame.id && s.hoveredLayer.selector === node.selector)
              s.setHoveredLayer(null)
          }}
        />
      </ContextMenuTrigger>
      {standalone ? (
        <FrameContextMenu frame={frame} at={pasteAt} onRename={startRename} />
      ) : (
        <ElementContextMenu frame={frame} selector={node.selector} onRename={startRename} />
      )}
    </ContextMenu>
  )
}

/* Radix's context-menu trigger (asChild) hands its own handlers and data
   attributes down through these props, so everything unknown is spread onto
   the div and our handlers compose with, rather than replace, its own. */
type RowProps = Omit<HTMLAttributes<HTMLDivElement>, 'onClick'> & {
  depth: number
  caret: ReactNode
  onCaret?: () => void
  icon: ReactNode
  label: ReactNode
  detail?: string
  selected: boolean
  /** where a dragged layer would land on this row; `root` is a line above
   *  it at the root, out of every frame */
  drop?: Drop['place']
  trailing?: ReactNode
  /** switched off by its own eye: the crossed eye stays, hover or not */
  hidden?: boolean
  /** quiet, its icon faded: this row, or something above it, is hidden */
  dimmed?: boolean
  /** the eye at the row's right end; it shows on hover, and stays while hidden */
  onToggleHidden?: () => void
  /** locked by its own lock: the solid lock stays, hover or not */
  locked?: boolean
  /** the lock next to the eye; it shows on hover, and stays while locked */
  onToggleLocked?: () => void
  onClick: (e: ReactMouseEvent<HTMLDivElement>) => void
}

function Row({
  depth,
  caret,
  onCaret,
  icon,
  label,
  detail,
  selected,
  drop,
  className,
  trailing,
  hidden,
  dimmed,
  onToggleHidden,
  locked,
  onToggleLocked,
  onClick,
  ...rest
}: RowProps) {
  const ref = useRef<HTMLDivElement>(null)
  const t = useT()
  /* a selection made in the frame may sit far down the tree — bring it into view */
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  return (
    <div
      {...rest}
      ref={ref}
      role="treeitem"
      aria-selected={selected}
      className={cn(
        /* 2px between two rows, which still belong to the upper one: a drop
           dragged across them never lands on the list behind */
        "group relative mb-0.5 flex h-[30px] cursor-default select-none items-center gap-2 whitespace-nowrap rounded-[8px] pr-2 text-body text-ink-2 after:absolute after:inset-x-0 after:top-full after:h-0.5 after:content-[''] hover:bg-fill max-md:h-10",
        /* room under the floating eye and lock, the strip's whole width, so
           neither the name nor a trailing badge runs beneath them */
        (onToggleHidden || onToggleLocked) &&
          (hidden || locked ? 'pr-[56px]' : 'focus-within:pr-[56px] hover:pr-[56px]'),
        drop === 'inside' && 'shadow-[inset_0_0_0_1.5px_var(--brand)]',
        className,
        selected && 'bg-signal-wash text-ink hover:bg-signal-wash',
      )}
      style={{ ...rest.style, paddingLeft: ROW_START + depth * INDENT }}
      onClick={onClick}
    >
      {(drop === 'before' || drop === 'after' || drop === 'root') && (
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute right-1 z-[1] h-0.5 rounded-full bg-brand',
            drop === 'after' ? '-bottom-px' : '-top-px',
          )}
          style={{ left: drop === 'root' ? ROW_START : ROW_START + depth * INDENT }}
        />
      )}
      <span
        data-icon
        className={cn('grid size-3 flex-none place-items-center opacity-70', onCaret && 'cursor-pointer')}
        onDoubleClick={(e) => e.stopPropagation()}
        onClick={(e) => {
          if (!onCaret) return
          e.stopPropagation()
          onCaret()
        }}
      >
        {caret}
      </span>
      <span
        data-icon
        className={cn('grid size-[15px] flex-none place-items-center opacity-80', dimmed && 'opacity-50')}
      >
        {icon}
      </span>
      {/* a hidden layer's name goes quiet, never faint: it still has to be read */}
      <span
        className={cn(
          'min-w-0 flex-1 overflow-hidden text-ellipsis',
          dimmed && (selected ? 'text-ink-2' : 'text-ink-3'),
        )}
      >
        {label}
      </span>
      {/* the class or id that names the element, as a quiet right-hand tag */}
      {detail && (
        <span className="min-w-0 max-w-[45%] flex-none truncate text-caption text-ink-3 group-hover:hidden">
          {detail.replace(/^\./, '')}
        </span>
      )}
      {trailing && <span className="flex flex-none items-center gap-1">{trailing}</span>}
      {(onToggleHidden || onToggleLocked) && (
        /* the eye and lock float over the row's right end, outside the flex
           flow, so showing or hiding them never moves anything: the row keeps
           its layout and an open tooltip keeps its anchor while it closes.
           They toggle visibility rather than display, for the same reason;
           a hidden or locked row keeps its mark showing. */
        <span
          className={cn(
            /* 56px: 8 + 20 + 2 + 20 + 6, the row's reserved padding above */
            'absolute top-0 right-0 flex h-full flex-none items-center gap-0.5 rounded-r-[8px] pr-1.5 pl-2',
            !hidden && !locked && 'invisible group-focus-within:visible group-hover:visible',
          )}
        >
          {onToggleHidden && (
            <RowToggle
              label={hidden ? t('panels.layersShow') : t('panels.layersHide')}
              on={!!hidden}
              selected={selected}
              onToggle={onToggleHidden}
              icon={hidden ? <EyeClosedIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
            />
          )}
          {onToggleLocked && (
            <RowToggle
              label={locked ? t('panels.layersUnlock') : t('panels.layersLock')}
              on={!!locked}
              selected={selected}
              onToggle={onToggleLocked}
              icon={locked ? <LockIcon className="size-3" /> : <LockOpenIcon className="size-3" />}
            />
          )}
        </span>
      )}
    </div>
  )
}

/** A row-end control (the eye, the lock): faint on hover, solid while on.
 *  It is its own control: no select, no drag, no fly-to — and ↵/space on it
 *  must press the button, not reach the tree, whose ↵ handler would cancel
 *  the press and fly to the frame. */
function RowToggle({
  label,
  on,
  selected,
  icon,
  onToggle,
}: {
  label: string
  on: boolean
  selected: boolean
  icon: ReactNode
  onToggle: () => void
}) {
  /* no tooltip: the icon says it, and a bubble on every row-end hover is noise */
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={on}
      className={cn(
        'grid size-5 flex-none place-items-center rounded-[5px] text-ink-faint opacity-0 hover:bg-ink/10 hover:text-ink focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100',
        on && 'opacity-100',
        selected && 'text-ink-soft',
      )}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
      }}
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
    >
      {icon}
    </button>
  )
}

function Caret({ open, present }: { open: boolean; present: boolean }) {
  if (!present) return null
  return open ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />
}
