import { CAPTURE_PREFIX, pasteWebCapture } from '../lib/webCapture'
import { DialogFamilyProvider, DialogFamilyTabs } from '../components/DialogFamily'
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { canEditOpenCanvas, roleOf, useStore, type AskView } from '../lib/store'
import { MOD_KEY, isControlTarget, isTypingTarget } from '../lib/keys'
import { enterSelection, exitSelection, selectSibling } from '../lib/selectionKeys'
import { dispatchActionKey, setActionHost, type ActionHost } from '../lib/actions/registry'
import { presentStartFrame } from '../lib/present'
import { canHideUi, hideUiHinted } from '../lib/hideUi'
import { connect, disconnect, sendWs } from '../lib/ws'
import {
  api,
  ApiError,
  type DiscoveredSite,
  type GithubConnectionInfo,
  type InstallationRepo,
  type RepoManifest,
  type RepoScreen,
  type SyncKeyInfo,
  errorMessage,
} from '../lib/api'
import { navigate } from '../App'
import { DiazoMark } from '../components/Logo'
import { EditorTopBar } from '../components/editor/EditorTopBar'
import { EditorBar } from '../components/editor/EditorBar'
import { RunCardStack } from '../components/editor/RunCardStack'
import { AskSheet } from '../components/editor/AskSheet'
import { ReviewDraftChip } from '../components/editor/ReviewBar'
import { ensureTab, openExternal } from '../lib/desktop'
import { Stage } from '../components/Stage'
import { COMPONENT_DRAG_TYPE, dropComponent } from '../lib/components'
import { Inspector } from '../components/Inspector'
import { PagePanel } from '../components/PagePanel'
import { ElementPanel } from '../components/ElementPanel'
import { AskPanel } from '../components/ask/AskPanel'
import { ConnectModal } from '../components/ConnectModal'
import { LimitWall, isResidentLimit } from '../components/TeamAllowance'
import { LayersPanel } from '../components/LayersPanel'
import { Onboarding } from '../components/Onboarding'
import { AccessBanner } from '../components/AccessBanner'
import { ShareModal } from '../components/ShareModal'
import { ExportModal } from '../components/ExportModal'
import { AppIcon } from '../components/ui/brand-mark'
import { pageFrames } from '../../shared/pages'
import { colorFor, type Frame } from '../../shared/types'
import type { DriftComparison } from '../../shared/drift'
import { DriftModal } from '../components/DriftModal'
import { ImportStepFooter, ImportStepHeader, SourcePicker } from '../components/ImportSources'
import { importSources } from '../components/importSourceList'
import { LiveFrameSection } from '../components/LiveFrameSection'
import { BuiltHookSection } from '../components/BuiltHookSection'
import { PresentMode } from '../components/PresentMode'
import { CommandPalette } from '../components/CommandPalette'
import { ShortcutsSheet } from '../components/ShortcutsSheet'
import { ConvertToLibraryModal } from '../components/library/ConvertToLibraryModal'
import { FindBar } from '../components/FindBar'
import { InsertedBlockBox } from '../components/InsertedBlockBox'
import { pickInsertedBlock } from '../lib/insertedBox'
import { LinkDialog } from '../components/LinkDialog'
import { FrameHistoryModal } from '../components/FrameHistoryModal'
import { getIdentity, setName } from '../lib/identity'
import {
  dropFiles,
  hasFrameClip,
  hasIncoming,
  pasteFrameCentered,
  pasteFilesCentered,
  splitIncoming,
  svgMarkupOf,
} from '../lib/frameClipboard'
import { clearHistory } from '../lib/history'
import { openAskThread } from '../lib/askField'
import { openRun, showRuns } from '../lib/runsView'
import { deleteSelection, nudgeSelection } from '../lib/layerEdits'
import { copySelection, cutSelection, hasElementClip, pasteLayer } from '../lib/elementClipboard'
import { isCanvasClipboard } from '../lib/canvasClipboard'
import { authClient } from '../lib/auth'
import { avatarUrl } from '../../shared/avatar'
import { openSupportChat, posthog } from '../lib/posthog'
import { useIsMobile } from '../hooks/use-mobile'
import { cn } from '@/lib/utils'
import { Button } from '../components/ui/button'
import { Sheet, SheetContent, SheetTitle } from '../components/ui/sheet'
import { PageStateScreen } from '../components/ui/page'
import { BrainIcon, CopyIcon, GithubIcon, XIcon } from '../components/ui/icons'
import { SelectionBar, SelectionBarAction } from '../components/ui/selection-bar'
import { Input } from '../components/ui/input'
import { Field } from '../components/ui/field'
import { MOTION_TIMELINE_H, MotionTimeline } from '../components/motion/MotionTimeline'
import { FailureLine } from '../components/FailureLine'
import { Checkbox, CheckboxCard } from '../components/ui/checkbox'
import { Toast, ToastAction, ToastSpinner, ToastStack } from '../components/ui/toast'
import { Note } from '../components/ui/note'
import { Pressable } from '../components/ui/pressable'
import { Textarea } from '../components/ui/textarea'
import { Modal, ModalActions, ModalLede, ModalTitle } from '../components/ui/modal'
import { createCenteredFrame } from '../lib/framePlacement'
import { RULER_PX } from '../components/Rulers'
import { NO_CANVAS, onViewCommand, syncViewMenu } from '../lib/viewMenu'
import { LAYERS_MIN, fitPanelWidths } from '../lib/panelWidths'
import { loadCanvasFonts } from '../lib/customFonts'
import { t as translate, useT } from '../lib/i18n'
import { NO_INSETS, type StageInsets } from '../lib/viewFit'
import { usePanelLayout } from '../lib/panelLayout'

/* The Abyss shell's geometry, in px from the window's edges (docs/design/abyss.md).
   The canvas takes the whole window; over it float two glass islands at the
   top (the canvas and its page on the left, presence and Share on the right),
   the bar at the bottom centre (with the agents' run cards or the Ask sheet just
   above it), and two summoned panels: Layers on the left when someone opens
   it, the Inspector on the right while a frame is selected. --chrome-left /
   --chrome-right mark where the open canvas begins and ends, for the find
   bar and toasts. With rulers on, the chrome layer starts RULER_PX further in
   on the top and left. Docked (Settings → Appearance → Canvas panels), the
   same two panels are columns flush with the window's edges under a solid
   top line, and the stage fills the gap between them. */
const EDGE = 12
const ARROW_NUDGE: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
}
const LAYERS_W = 252
const INSPECTOR_W = 288
/* the top line on desktop: two 40px islands 12px from the top; panels hang
   8px under them */
const TOP_H = 52
const PANEL_TOP = 60
/* the docked top line is a flat strip */
const DOCKED_TOP_H = 56
/* the bar: 44px tall, 16px off the bottom; what floats above it starts 12px higher */
const BAR_BOTTOM = 16
const BAR_H = 44
const ABOVE_BAR = BAR_BOTTOM + BAR_H + 12
/* the narrowest stage docked panels squeeze it to, while their minimums allow */
const DOCKED_STAGE_MIN = 320
const AGENTS_W = 360
/* the Motion timeline sits this far above the canvas area's bottom edge */
const TIMELINE_GAP = 12
const PANEL_WIDTH_KEY = 'doop:canvas-panel-widths'

function readPanelWidths(): { layers: number; agents: number } {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PANEL_WIDTH_KEY) ?? 'null')
    if (saved && typeof saved === 'object' && 'layers' in saved && 'agents' in saved) {
      return {
        layers: typeof saved.layers === 'number' && Number.isFinite(saved.layers) ? saved.layers : LAYERS_W,
        agents: typeof saved.agents === 'number' && Number.isFinite(saved.agents) ? saved.agents : AGENTS_W,
      }
    }
  } catch {
    /* Unavailable or invalid storage must not prevent opening a canvas. */
  }
  return { layers: LAYERS_W, agents: AGENTS_W }
}

/** Where the open canvas begins and ends left and right: past Layers when it
 *  is summoned, before the Inspector while it shows. */
function chromeLayout({
  layersOpen,
  propertiesShown,
  layersWidth,
  docked,
}: {
  layersOpen: boolean
  propertiesShown: boolean
  layersWidth: number
  docked: boolean
}) {
  if (docked) return { left: layersOpen ? layersWidth : 0, right: propertiesShown ? INSPECTOR_W : 0 }
  return {
    left: layersOpen ? EDGE + layersWidth + EDGE : EDGE,
    right: propertiesShown ? EDGE + INSPECTOR_W + EDGE : EDGE,
  }
}

const STARTER_HTML = `<!doctype html>
<html>
<head>
<style>
  * { margin: 0; box-sizing: border-box; }
  body {
    font-family: system-ui, sans-serif;
    height: 100vh;
    display: grid;
    place-items: center;
    background: #fafafa;
    color: #999;
  }
</style>
</head>
<body>
  <p>Design me — edit the HTML, or ask an agent.</p>
</body>
</html>`

/* A panel in a phone's sheet: one height whatever it holds, the canvas still showing over it. */
const PHONE_SHEET = 'h-[min(78svh,680px)] max-h-[calc(100svh-56px)] gap-0 p-0'

/* Small captions the import flow repeats under its fields. */
const importNoteCls = 'mt-2.5 text-[11.5px] leading-[1.4] text-ink-faint'

export function CanvasPage({
  canvasId,
  guest = false,
  onSignUp,
  onSignIn,
}: {
  canvasId: string
  /** a signed-out visitor on a link-shared canvas: view only, no account
   *  chrome, and a banner asking them to sign up (AccessBanner) */
  guest?: boolean
  onSignUp?: () => void
  onSignIn?: () => void
}) {
  const t = useT()
  const canvas = useStore((s) => s.canvas)
  const connected = useStore((s) => s.connected)
  const presences = useStore((s) => s.presences)
  const selectedId = useStore((s) => s.selectedId)
  const select = useStore((s) => s.select)
  /* a view or comment share link: the canvas opens read-only — no imports,
     no property panels, no edit shortcuts. The server refuses those writes
     regardless; this keeps the UI from offering them. */
  const role = useStore(roleOf)
  /* a guest is read-only from the first paint; anyone else until their role
     arrives with the canvas (roleOf reads a missing canvas as edit) */
  const readOnly = useStore((s) => guest || !canEditOpenCanvas(s))
  const editorReady = useStore((s) => !guest && s.canvas?.id === canvasId && canEditOpenCanvas(s))
  const isMobile = useIsMobile()
  const [panelWidths, setPanelWidths] = useState(readPanelWidths)
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const updateWidth = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', updateWidth)
    return () => window.removeEventListener('resize', updateWidth)
  }, [])
  useEffect(() => {
    try {
      localStorage.setItem(PANEL_WIDTH_KEY, JSON.stringify(panelWidths))
    } catch {
      /* Resizing still works when preferences cannot be saved. */
    }
  }, [panelWidths])
  /* Ask: the composer sheet over the bar (the old right-hand panel, now
     summoned). Closed on arrival: the canvas comes first. A guest has none —
     the team's conversation is not sent to them. */
  const [askOpen, setAskOpen] = useState(false)
  /* Talk: the draft as it was when dictation began, so the transcript
     replaces only what was heard */
  const dictationBase = useRef('')
  /* the Ask sheet, which the camera's flights keep clear of */
  const askSheet = useRef<HTMLDivElement>(null)
  /* ?connect=1 (the "connect your agent" email) lands on the Connect AI
     modal; the flag comes off the URL once the page is up so a reload or a
     copied link does not reopen it */
  const [showConnect, setShowConnect] = useState(() => new URLSearchParams(location.search).get('connect') === '1')
  useEffect(() => {
    const url = new URL(location.href)
    if (url.searchParams.get('connect') !== '1') return
    url.searchParams.delete('connect')
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])
  /* ?frame=<id>&drift=<comparison> (the Built page's "Open compare" link)
     opens that frame's drift compare on the recorded comparison, once the
     frame is on the canvas; the flag then comes off the URL */
  const [driftLink] = useState(() => {
    const params = new URLSearchParams(location.search)
    const id = params.get('drift')
    const frameId = params.get('frame')
    return id && frameId ? { id, frameId } : null
  })
  const [linkedDrift, setLinkedDrift] = useState<{ frame: Frame; comparison: DriftComparison } | null>(null)
  const driftLinkReady = useStore((s) => !!driftLink && !!s.canvas?.frames.some((f) => f.id === driftLink.frameId))
  useEffect(() => {
    if (!driftLink || !driftLinkReady) return
    const url = new URL(location.href)
    url.searchParams.delete('drift')
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
    let live = true
    api
      .listDrift(driftLink.frameId)
      .then((list) => {
        const comparison = list.find((c) => c.id === driftLink.id)
        const frame = useStore.getState().canvas?.frames.find((f) => f.id === driftLink.frameId)
        if (live && comparison && frame) setLinkedDrift({ frame, comparison })
      })
      .catch(console.error)
    return () => {
      live = false
    }
  }, [driftLink, driftLinkReady])
  /* ?inserted=<element id>&ref=<item> (the gallery's "Use"): once the block
     is on the canvas it is picked and its box opens; the flags then go */
  const [insertedLink] = useState(() => {
    const params = new URLSearchParams(location.search)
    const elementId = params.get('inserted')
    const frameId = params.get('frame')
    return elementId && frameId ? { elementId, frameId, ref: params.get('ref') ?? elementId } : null
  })
  const insertedReady = useStore(
    (s) =>
      !!insertedLink &&
      !!s.canvas?.frames.some(
        (f) => f.id === insertedLink.frameId && f.html.includes(`data-doop-id="${insertedLink.elementId}"`),
      ),
  )
  useEffect(() => {
    if (!insertedLink || !insertedReady) return
    const url = new URL(location.href)
    url.searchParams.delete('inserted')
    url.searchParams.delete('ref')
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
    pickInsertedBlock(insertedLink)
  }, [insertedLink, insertedReady])
  const [showShare, setShowShare] = useState(false)
  /* the frame the player was launched on, while presenting */
  const [presenting, setPresenting] = useState<string | null>(null)
  /* ⌘. acts only over the canvas view, outside PresentMode */
  const hideUiActive = canHideUi({ view: 'canvas', presenting: !!presenting })
  const activePageId = useStore((s) => s.activePageId)
  const [motionOpen, setMotionOpen] = useState(false)
  const activePageName = useStore((s) => s.canvas?.pages?.find((page) => page.id === s.activePageId)?.name ?? '')
  /* Play starts on the selected frame, or on the page's flow start */
  const playFrom = useMemo(
    () => presentStartFrame(canvas, selectedId, activePageId),
    [selectedId, canvas, activePageId],
  )
  /* returning from a GitHub App install: the setup redirect appends a signed
     pass — pull it off the URL and open the import modal on the repo picker */
  const [ghInstallPass, setGhInstallPass] = useState<string | null>(() => {
    const pass = new URLSearchParams(location.search).get('ghInstall')
    if (pass) history.replaceState(null, '', location.pathname)
    return pass
  })
  /* a failed install round-trip also lands here, with the reason to show */
  const [ghInstallError] = useState<string | null>(() => {
    const err = new URLSearchParams(location.search).get('ghError')
    if (err) history.replaceState(null, '', location.pathname)
    return err
  })
  /* ?import=<source> (Home's Import picker, on the canvas it just made) opens
     the import modal on that source's screen (`1` for the picker itself); the
     flag comes off the URL once the page is up, the same way ?connect=1 does —
     stripping it in the initializer loses it to the remount that follows the
     canvas load */
  const [importRequested] = useState(() => new URLSearchParams(location.search).get('import'))
  useEffect(() => {
    const url = new URL(location.href)
    if (!url.searchParams.has('import')) return
    url.searchParams.delete('import')
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])
  const [convertingLibrary, setConvertingLibrary] = useState(false)
  const [showImport, setShowImport] = useState(!!ghInstallPass || !!ghInstallError || !!importRequested)
  const [exporting, setExporting] = useState<{ frames: Frame[]; selected: string[] } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  /* the action registry's surfaces: ⌘K, the shortcuts sheet, the find bar,
     the link dialog and a frame's version history */
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [find, setFind] = useState<'find' | 'replace' | null>(null)
  const [findStep, setFindStep] = useState<{ dir: 1 | -1; at: number } | null>(null)
  const [linkOpen, setLinkOpen] = useState(false)
  const [historyFrame, setHistoryFrame] = useState<Frame | null>(null)
  const placeImageRef = useRef<HTMLInputElement>(null)
  const storeNotice = useStore((s) => s.notice)
  const updateReady = useStore((s) => s.updateReady)
  const limitWall = useStore((s) => s.limitWall)
  const canvasNotFound = useStore((s) => s.canvasNotFound)
  const canvasForbidden = useStore((s) => s.canvasForbidden)

  /* keep the desktop shell's tab label in step with the live canvas name.
     The store's canvas briefly lags a navigation (the previous page's data
     until this one's ws init lands), so only sync when it's really ours —
     otherwise closing a tab re-adds it from its own stale state. */
  useEffect(() => {
    if (canvas?.id === canvasId) ensureTab(canvas.id, canvas.name)
  }, [canvas, canvasId])

  useEffect(() => {
    connect(canvasId, guest)
    return () => {
      disconnect()
      useStore.getState().setCanvas(null)
      useStore.getState().setPresences([])
      useStore.getState().setCanvasNotFound(false)
      useStore.getState().setCanvasForbidden(false)
      select(null)
      useStore.getState().setTool('select')
      clearHistory()
    }
  }, [canvasId, guest, select])

  /* the font library, again when the canvas moves between workspaces (its
     library is the workspace's) and on return to the tab, so a font
     uploaded in Settings in another tab shows up without a reload */
  const loadedCanvasId = canvas?.id === canvasId ? canvasId : null
  const fontScope = canvas?.workspaceId ?? null
  useEffect(() => {
    /* a guest's frames carry their faces already; the library is for the Design panel */
    if (!loadedCanvasId || guest) return
    loadCanvasFonts(loadedCanvasId)
    const refresh = () => {
      if (document.visibilityState === 'visible') loadCanvasFonts(loadedCanvasId)
    }
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [loadedCanvasId, fontScope, guest])

  /* broadcast which frame I'm focused on */
  useEffect(() => {
    sendWs({ type: 'editing', frameId: selectedId })
  }, [selectedId])

  /* the canvas's keyboard: every chord in the action registry (the ⌘K
     palette's commands), then the keys with rules of their own — ⌫, the
     selection walk on ↩ and Tab, the arrow nudge and Esc */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const typing = isTypingTarget(e.target)
      if (dispatchActionKey(e, typing)) return
      if (typing) return
      /* a picked element (from the canvas or the layers tree) is what ⌫
         removes — the frame it lives in only goes when nothing inside it is
         selected. Auto-repeat is ignored: a held key must not take the
         element and then, on the next repeat, the frame under it. The key is
         always claimed, deleted something or not: an unhandled Backspace is
         "back" to some engines (WebKitGTK, the Linux desktop app), and a
         canvas must never leave the page for it. */
      const canEdit = canEditOpenCanvas(useStore.getState())
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        if (canEdit && !e.repeat) deleteSelection()
      }
      /* the same for a held ⌘X: cancelling its repeats stops their cut events */
      if (e.repeat && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'x') {
        e.preventDefault()
        return
      }
      /* Figma's walk of the selection: ↩ into it, ⇧↩ out to the parent, Tab
         and ⇧Tab along the siblings. Only the bare keys, and only when no
         control (a button, a menu, the Layers tree) has the keyboard — there
         ↩ presses and Tab moves focus, as they must. An unhandled key is left
         alone, so Tab still walks the chrome when nothing is selected. */
      const bare = !e.metaKey && !e.ctrlKey && !e.altKey
      if (bare && !presenting && (e.key === 'Enter' || e.key === 'Tab') && !isControlTarget(e.target)) {
        const moved =
          e.key === 'Enter' ? (e.shiftKey ? exitSelection() : enterSelection()) : selectSibling(e.shiftKey ? -1 : 1)
        if (moved) {
          e.preventDefault()
          return
        }
      }
      const nudge = ARROW_NUDGE[e.key]
      if (canEdit && nudge && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const step = e.shiftKey ? 10 : 1
        if (nudgeSelection(nudge[0] * step, nudge[1] * step)) e.preventDefault()
        return
      }
      if (e.key === 'Escape') {
        select(null)
        useStore.getState().setFollowing(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [canvasId, presenting]) // eslint-disable-line react-hooks/exhaustive-deps

  /* Native copy/cut/paste events let us write the selection's token and read
     clipboard images without asking for clipboard-read permission. */
  useEffect(() => {
    /* the event's clipboard when the canvas owns it, not a field or a text selection */
    const canvasClipboard = (e: ClipboardEvent) =>
      isTypingTarget(e.target) || window.getSelection()?.toString() ? null : e.clipboardData
    function onCopy(e: ClipboardEvent) {
      const data = canvasClipboard(e)
      if (data && copySelection(data)) e.preventDefault()
    }
    function onCut(e: ClipboardEvent) {
      const data = canvasClipboard(e)
      if (data && cutSelection(data)) e.preventDefault()
    }
    function onPaste(e: ClipboardEvent) {
      if (isTypingTarget(e.target)) return
      /* every paste lands a frame or a layer */
      if (!canEditOpenCanvas(useStore.getState())) return
      const captureText = e.clipboardData?.getData('text/plain') ?? ''
      if (captureText.startsWith(CAPTURE_PREFIX)) {
        e.preventDefault()
        void pasteWebCapture(canvasId, captureText).catch((error: Error) => {
          setToast(error.message)
          window.setTimeout(() => setToast(null), 4000)
        })
        return
      }
      /* bitmaps land as pictures, SVGs as editable shapes and PDFs as pages, in one row */
      const incoming = splitIncoming([...(e.clipboardData?.files ?? [])], svgMarkupOf(e.clipboardData))
      if (hasIncoming(incoming)) {
        e.preventDefault()
        pasteFilesCentered(canvasId, incoming).catch((err: Error) => {
          setToast(translate('canvas.pasteImageFailed', { error: err.message }))
          window.setTimeout(() => setToast(null), 4000)
        })
      } else if (isCanvasClipboard(e.clipboardData) && hasElementClip()) {
        e.preventDefault()
        const state = useStore.getState()
        const picked = state.selectedElement
        const frame = state.canvas?.frames.find((f) => f.id === (picked?.frameId ?? state.selectedId))
        if (frame) pasteLayer(frame, picked?.selector ?? null)
      } else if (isCanvasClipboard(e.clipboardData) && hasFrameClip()) {
        e.preventDefault()
        pasteFrameCentered(canvasId)
      }
    }
    window.addEventListener('copy', onCopy)
    window.addEventListener('cut', onCut)
    window.addEventListener('paste', onPaste)
    return () => {
      window.removeEventListener('copy', onCopy)
      window.removeEventListener('cut', onCut)
      window.removeEventListener('paste', onPaste)
    }
  }, [canvasId])

  /* Image, SVG and PDF files dragged in from the desktop land as frames
     centered on the drop point. Every file drag is claimed, so a drop the
     canvas cannot take (a viewer, a spreadsheet) is refused instead of the browser opening the file in
     place of the canvas; a drop the composer already took is left to it.
     While a file is over the page every frame keeps its shield up, or a
     frame being edited would swallow the drop in its iframe. Enter and leave
     fire for every element crossed, so a count tells when the drag is gone. */
  useEffect(() => {
    /* files from outside, or a component card from the Components panel; both
       need the frames' shields up so the drop reaches the window */
    const carriesComponent = (e: DragEvent) => e.dataTransfer?.types.includes(COMPONENT_DRAG_TYPE) ?? false
    const carriesFiles = (e: DragEvent) => (e.dataTransfer?.types.includes('Files') ?? false) || carriesComponent(e)
    let depth = 0
    const setDragging = useStore.getState().setFileDragging
    function onDragEnter(e: DragEvent) {
      if (!carriesFiles(e)) return
      depth += 1
      setDragging(true)
    }
    function onDragLeave(e: DragEvent) {
      if (!carriesFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (!depth) setDragging(false)
    }
    function endDrag() {
      depth = 0
      setDragging(false)
    }
    function onDragOver(e: DragEvent) {
      if (!carriesFiles(e) || e.defaultPrevented) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = canEditOpenCanvas(useStore.getState()) ? 'copy' : 'none'
    }
    function onDrop(e: DragEvent) {
      endDrag()
      if (!carriesFiles(e) || e.defaultPrevented) return
      e.preventDefault()
      if (!canEditOpenCanvas(useStore.getState())) return
      const componentId = e.dataTransfer?.getData(COMPONENT_DRAG_TYPE)
      if (componentId) {
        void dropComponent(componentId, { x: e.clientX, y: e.clientY })
        return
      }
      const incoming = splitIncoming([...(e.dataTransfer?.files ?? [])])
      if (!hasIncoming(incoming)) return
      dropFiles(canvasId, incoming, { x: e.clientX, y: e.clientY }).catch((err: Error) => {
        setToast(translate('canvas.dropImageFailed', { error: err.message }))
        window.setTimeout(() => setToast(null), 4000)
      })
    }
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', endDrag)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', endDrag)
      endDrag()
    }
  }, [canvasId])

  function showToast(msg: string) {
    setToast(msg)
    window.setTimeout(() => setToast(null), 2000)
  }

  /* ⌘. and View > Show/Hide UI: the first hide in a browser says how to undo it */
  function toggleHideUi() {
    useStore.getState().toggleUiHidden()
    if (useStore.getState().uiHidden && !hideUiHinted()) showToast(translate('canvas.uiHidden', { key: MOD_KEY }))
  }

  /* Export lists the page's frames, with the canvas selection pre-checked */
  function openExport() {
    const s = useStore.getState()
    if (!s.canvas) return
    const frames = s.activePageId ? pageFrames(s.canvas, s.activePageId) : s.canvas.frames
    setExporting({ frames, selected: s.selectedIds.filter((id) => frames.some((f) => f.id === id)) })
  }

  /* the agent's composer: ⌘/ (and / outside a field) opens Ask on its
     conversation and puts the keyboard in the field. Asking for it ends
     ⌘. hide-UI — a field under `hidden` cannot take focus. */
  function openAgent() {
    const state = useStore.getState()
    /* the composer is an editor's: readers (and guests) have none */
    if (guest || !state.canvas || !canEditOpenCanvas(state)) return
    setAskOpen(true)
    if (state.uiHidden) state.toggleUiHidden()
    state.setAskView('ask')
    state.requestComposerFocus()
  }

  /* Ask on one of its views: the runs, the activity, memory, comments */
  function openAskView(view: AskView) {
    if (guest) return
    const state = useStore.getState()
    if (state.uiHidden) state.toggleUiHidden()
    if (view === 'runs') showRuns(canvasId)
    else state.setAskView(view)
    setAskOpen(true)
  }

  /* Ask on one conversation, or on one run: what a run's card opens */
  function openThread(threadId: string) {
    openAskThread(canvasId, threadId)
    openAskView('ask')
  }
  function openOneRun(runId: string) {
    openAskView('runs')
    openRun(canvasId, runId)
  }

  /* Talk heard something: the first words of a session open Ask on the
     composer, and each update rewrites what this session added to the draft */
  function dictate(text: string, start: boolean) {
    const state = useStore.getState()
    if (start) {
      dictationBase.current = (state.composerDrafts[canvasId] ?? '').trim()
      openAgent()
    }
    const base = dictationBase.current
    state.setComposerDraft(canvasId, base ? `${base} ${text}` : text)
  }

  function copyText(text: string, done: string) {
    navigator.clipboard
      .writeText(text)
      .then(() => showToast(done))
      .catch(() => showToast(translate('canvas.copyFailed')))
  }

  /* lend the action registry what only this page holds, fresh every render */
  useEffect(() => {
    const host: ActionHost = {
      canvasId,
      guest,
      presenting: !!presenting,
      hideUiActive,
      agentsOpen: askOpen,
      openPalette: () => setPaletteOpen(true),
      openAgent,
      openShortcuts: () => setShortcutsOpen(true),
      goToFiles: () => navigate('/'),
      openDocs: () => {
        /* the desktop shell drops window.open, so it hands the page to the system browser */
        if (!openExternal(`${location.origin}/docs`)) window.open('/docs', '_blank', 'noopener,noreferrer')
      },
      contactSupport: () => void openSupportChat(),
      openFind: (mode) => setFind((open) => (open === 'replace' ? open : mode)),
      findStep: (dir) => {
        setFind((open) => open ?? 'find')
        setFindStep({ dir, at: Date.now() })
      },
      openExport,
      openImport: () => setShowImport(true),
      openVersionHistory: () => {
        const s = useStore.getState()
        setHistoryFrame(s.canvas?.frames.find((f) => f.id === s.selectedId) ?? null)
      },
      openLink: () => setLinkOpen(true),
      placeImage: () => placeImageRef.current?.click(),
      newCanvas: () => {
        api
          .createCanvas('Untitled canvas', useStore.getState().canvas?.workspaceId)
          .then((made) => navigate(`/c/${made.id}`))
          .catch((err: Error) => showToast(err.message))
      },
      openConvertLibrary: () => setConvertingLibrary(true),
      duplicateCanvas: () => {
        api
          .duplicateCanvas(canvasId)
          .then((made) => navigate(`/c/${made.id}`))
          .catch((err: Error) => showToast(err.message))
      },
      present: () => {
        const state = useStore.getState()
        const from = presentStartFrame(state.canvas, state.selectedId, state.activePageId)
        if (from) setPresenting(from)
      },
      toggleHideUi,
      toggleAgents: () => setAskOpen((open) => !open),
    }
    setActionHost(host)
  })
  useEffect(() => () => setActionHost(null), [])

  /* a pending Memory suggestion gets its own toast beside the side panel;
     clicking it opens Memory in Ask, ✕ mutes it for this session */
  const pendingProposal = useStore((s) => s.proposals.find((p) => p.status === 'pending'))
  const askView = useStore((s) => s.askView)
  const [mutedProposal, setMutedProposal] = useState<string | null>(null)

  /* a decision landing in Memory is invisible work — surface it as its own
     memory toast in the same top-right stack. Only decisions captured after
     this page loaded count, so the ws-init batch stays silent. The summarizer
     re-broadcasts the decision with a generalized summary a moment later; the
     upsert re-fires this effect and the toast text swaps in place. */
  const latestDecision = useStore((s) => s.decisions[0])
  const [decisionToast, setDecisionToast] = useState<string | null>(null)
  const loadedAt = useRef(0)
  const decisionToastTimer = useRef<number | null>(null)
  useEffect(() => {
    if (!loadedAt.current) loadedAt.current = Date.now()
    if (latestDecision && latestDecision.at > loadedAt.current) {
      const line = latestDecision.summary ?? latestDecision.text
      setDecisionToast(line.length > 64 ? line.slice(0, 61) + '…' : line)
      if (decisionToastTimer.current) window.clearTimeout(decisionToastTimer.current)
      decisionToastTimer.current = window.setTimeout(() => setDecisionToast(null), 6000)
    }
  }, [latestDecision])

  async function addFrame() {
    if (readOnly) return
    const n = (canvas?.frames.length ?? 0) + 1
    const frame = await createCenteredFrame(canvasId, `Frame ${n}`, STARTER_HTML)
    select(frame.id)
  }

  const me = getIdentity()
  /* the face's photo comes from the account, not the room: our own presence
     is never in the roster */
  const { data: session } = authClient.useSession()
  const others = useMemo(
    () => Object.values(presences).filter((p) => p.clientId !== me.clientId),
    [presences, me.clientId],
  )

  const selectedFrame = canvas?.frames.find((f) => f.id === selectedId) ?? null
  /* Abyss: the Inspector is contextual — it shows on the right while one frame
     is selected (on a phone, as before, only once its name opens it) */
  const inspectorOpen = useStore((s) => s.inspectorOpen)
  const singleSelection = useStore((s) => s.selectedIds.length <= 1)
  /* a right-click that selected the frame keeps the Inspector out until the
     context menu closes — it would slide in right under the open menu */
  const deferPanel = useStore((s) => !!s.ctxMenu?.deferPanel)
  const layersOpen = useStore((s) => s.layersOpen)
  /* ⌘. — the canvas view with nothing over it; the board and PresentMode keep their chrome */
  const uiHidden = useStore((s) => s.uiHidden) && hideUiActive
  /* the element panel takes the frame inspector's spot while an element is
     picked; it follows the element selection until it is closed */
  const selectedElement = useStore((s) => s.selectedElement)
  const elementPanelOpen = useStore((s) => s.elementPanelOpen)
  const panelElement = elementPanelOpen && selectedElement?.frameId === selectedFrame?.id ? selectedElement : null
  /* docked panels: the stage sits between the columns, under a solid top line */
  const docked = usePanelLayout() === 'docked' && !isMobile
  /* the Ask sheet and the run cards share the room above the bar; review
     mode keeps it for its own line */
  const askShown = askOpen && !guest && !isMobile
  /* Ask has the floor while it is open: what is selected goes in its field,
     and the floating properties are back when it closes. Docked, they are a
     column of the window and stay. */
  const propertiesOut = readOnly || deferPanel || (askShown && !docked)
  /* with nothing selected the slot is the page's own settings, once opened
     from "…", until closed */
  const pagePanelOpen = useStore((s) => s.pagePanelOpen)
  const pageShown = !propertiesOut && !selectedFrame && pagePanelOpen
  const inspectorShown = !propertiesOut && !!selectedFrame && (!!panelElement || singleSelection)
  /* the frame Inspector, the element panel or the Page panel, whichever has the slot */
  const propertiesShown = inspectorShown || pageShown
  /* ⇧R docks the rulers on the canvas's top and left edges; the floating
     chrome steps in past them (the same test Stage draws them by) */
  const rulers = useStore((s) => s.rulers)
  const chromeHidden = useStore((s) => s.uiHidden)
  const rulersShown = rulers && !chromeHidden && !isMobile
  const panelSurface = docked ? 'docked' : 'floating'
  /* docked, the rulers sit on the stage's own edges inside the columns, so
     nothing steps in past them */
  const rulerInset = rulersShown && !docked ? RULER_PX : 0
  const hasSelection = useStore((s) => s.selectedIds.length > 0)
  const tool = useStore((s) => s.tool)

  const panels = fitPanelWidths({
    saved: panelWidths,
    viewport: viewportWidth,
    /* what the open canvas keeps beside Layers: the Inspector and the gaps,
       and docked, a usable stage */
    reserved:
      chromeLayout({ layersOpen, propertiesShown, layersWidth: 0, docked }).left +
      chromeLayout({ layersOpen, propertiesShown, layersWidth: 0, docked }).right +
      rulerInset +
      (docked ? DOCKED_STAGE_MIN : 240),
    layersOpen,
    agentsOpen: false,
  })
  const layersWidth = panels.layers
  const chrome = chromeLayout({ layersOpen, propertiesShown, layersWidth, docked })
  const topH = isMobile ? 56 : docked ? DOCKED_TOP_H : TOP_H

  /* the desktop shell's View menu: its toggles act here, and it mirrors
     their state; leaving the canvas disables its canvas items */
  useEffect(
    () =>
      onViewCommand((command) => {
        const s = useStore.getState()
        if (command === 'rulers') s.toggleRulers()
        else if (command === 'ui' && hideUiActive) toggleHideUi()
        else if (command === 'layers') s.setLayersOpen(!s.layersOpen)
        else if (command === 'agents') setAskOpen((open) => !open)
      }),
    [hideUiActive], // eslint-disable-line react-hooks/exhaustive-deps
  )
  useEffect(() => {
    syncViewMenu({
      canvas: true,
      rulers,
      ui: !uiHidden,
      uiToggle: hideUiActive,
      layers: layersOpen,
      agents: askOpen,
      selection: hasSelection,
    })
  }, [rulers, uiHidden, hideUiActive, layersOpen, askOpen, hasSelection])
  useEffect(() => () => syncViewMenu(NO_CANVAS), [])
  const timelineShown = motionOpen && !!activePageId && !readOnly && !isMobile
  /* what the Motion timeline takes off the bottom of the canvas area: the
     bar, the zoom label, the toasts and the stage's fit area sit above it */
  const chromeBottom = timelineShown && !uiHidden ? MOTION_TIMELINE_H + TIMELINE_GAP : 0
  const chromeVars = {
    '--chrome-bottom': `${chromeBottom}px`,
    '--chrome-top': `${topH + rulerInset}px`,
    '--chrome-left': `${chrome.left}px`,
    '--chrome-right': `${chrome.right}px`,
    /* the zoom keeps its corner under a floating Inspector, and steps aside
       for a docked one, which goes down to the window's edge */
    '--zoom-right': docked ? `${chrome.right}px` : '0px',
  } as CSSProperties
  /* what the top line, the bar and the summoned panels cover of the stage,
     which spans the whole window; phones open their panels as sheets */
  const stageInsets: StageInsets =
    isMobile || uiHidden
      ? NO_INSETS
      : docked
        ? { ...NO_INSETS, bottom: chromeBottom + ABOVE_BAR }
        : {
            top: TOP_H + rulerInset,
            right: chrome.right,
            bottom: chromeBottom + ABOVE_BAR,
            left: chrome.left + rulerInset,
          }
  /* toasts and the update card are mounted outside this page's layers
     (ToastStack, UpdateCard in main.tsx): they float above the zoom label at
     the bottom right, clear of the Inspector */
  const floatRight = isMobile ? 8 : 24
  const floatBottom = chromeBottom + ABOVE_BAR - 12
  useEffect(() => {
    if (isMobile || uiHidden) return
    const root = document.documentElement.style
    root.setProperty('--float-right', `${floatRight}px`)
    root.setProperty('--float-bottom', `${floatBottom}px`)
    return () => {
      root.removeProperty('--float-right')
      root.removeProperty('--float-bottom')
    }
  }, [isMobile, uiHidden, floatRight, floatBottom])
  /* docked, the stage is the gap between the top line and the columns; ⌘.
     gives it the whole window back */
  const stageBounds: StageInsets | undefined =
    docked && !uiHidden ? { top: DOCKED_TOP_H, right: chrome.right, bottom: 0, left: chrome.left } : undefined
  const meFace = {
    name: me.name,
    image: avatarUrl(session?.user.image),
    /* the account's colour, as on every other page and as the others see it */
    color: session ? colorFor(session.user.id) : 'var(--brand)',
  }

  function openConnect() {
    posthog.capture('agent_connection_opened')
    setShowConnect(true)
  }

  /* the canvas is there but not for this account: say so, with the way
     back, rather than bouncing to Home without a word */
  if (canvasForbidden) {
    return (
      <PageStateScreen
        title={t('canvas.noAccessTitle')}
        description={t('canvas.noAccessBody')}
        action={
          <Button variant="clear" size="lg" onClick={() => navigate('/')}>
            {t('canvas.backToCanvases')}
          </Button>
        }
      />
    )
  }
  /* the id in the URL isn't a canvas — a typo, a stale link, or one someone
     just deleted. Say so plainly rather than opening a canvas shell that
     can't load anything and never will. */
  if (canvasNotFound) {
    return (
      <PageStateScreen
        title={t('canvas.notFoundTitle')}
        description={t('canvas.notFoundBody', { id: canvasId })}
        action={
          <Button variant="clear" size="lg" onClick={() => navigate('/')}>
            {t('canvas.backToCanvases')}
          </Button>
        }
      />
    )
  }

  return (
    /* --app-inset is 0 normally; the impersonation shell raises it so this
       fixed layer starts below the banner instead of under it */
    <div className="fixed inset-x-0 bottom-0 top-[var(--app-inset,0px)] bg-canvas">
      {/* The top line over the canvas. ⌘. hides the chrome (this line, the
          bar, the panels) with display:none rather than unmounting it, so
          what it holds — a composer draft, the expanded layers, a scroll
          position — is exactly as it was when ⌘. brings it back. With rulers
          on, the top ruler takes the window's top edge and the line sits
          below it. */}
      <EditorTopBar
        guest={guest}
        readOnly={readOnly}
        role={role}
        connected={connected}
        docked={docked}
        hidden={uiHidden}
        me={meFace}
        others={others}
        playFrom={playFrom}
        playFromFrame={!!selectedId}
        onRenameSelf={() => setRenaming(true)}
        onPlay={() => setPresenting(playFrom)}
        onShare={() => setShowShare(true)}
        style={rulerInset ? { top: rulerInset, left: rulerInset } : undefined}
      />

      {/* the canvas runs under the transparent top line to the window's top
          edge; the floating chrome gets its own layer, so every offset below
          is measured from the window */}
      <div className="absolute inset-0 overflow-hidden" style={chromeVars}>
        {find && !presenting && !uiHidden && <FindBar mode={find} step={findStep} onClose={() => setFind(null)} />}
        {!presenting && !uiHidden && <InsertedBlockBox />}
        <Stage
          onAddFrame={addFrame}
          insets={stageInsets}
          bounds={stageBounds}
          {...(askShown && !uiHidden ? { cover: askSheet } : {})}
        />
        {/* the canvas steps back under Ask, still live */}
        {askShown && !uiHidden && (
          <div
            aria-hidden
            data-ask-veil=""
            className="pointer-events-none absolute inset-0 animate-[fade-in_var(--dur-base)_var(--ease-out)_both] bg-(--veil)"
          />
        )}
        <div
          data-chrome-layer=""
          className={cn('pointer-events-none absolute inset-0', uiHidden && 'hidden')}
          /* moving this layer past the rulers moves every panel with it */
          style={rulerInset ? { top: rulerInset, left: rulerInset } : undefined}
        >
          {/* Memory's suggestions and decisions, top right under the line */}
          <div
            className="pointer-events-none absolute right-[var(--chrome-right)] z-30 flex flex-col items-end gap-2 transition-[right] duration-slow ease-abyss [&>*]:pointer-events-auto max-md:right-2 max-md:left-2"
            style={{ top: topH + 8 }}
          >
            {pendingProposal && mutedProposal !== pendingProposal.id && !(askOpen && askView === 'memory') && (
              <div className="glass flex items-center rounded-pill">
                <Button
                  variant="bare"
                  className="h-8 pr-1 pl-3 text-label font-medium text-ink hover:bg-transparent hover:text-ink"
                  onClick={() => openAskView('memory')}
                >
                  <DiazoMark size={12} /> {t('canvas.memorySuggestionReview')}
                </Button>
                <Button
                  variant="bare"
                  size="icon-sm"
                  className="mr-1 size-6 rounded-pill text-ink-faint"
                  title={t('canvas.hideForNow')}
                  aria-label={t('canvas.hideForNow')}
                  onClick={() => setMutedProposal(pendingProposal.id)}
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            )}
            {decisionToast && (
              <Pressable
                focus="ring"
                className="glass press flex w-auto max-w-full items-start gap-2.5 rounded-card px-3.5 py-2.5 hover:over-fill-2 sm:max-w-[320px]"
                title={t('canvas.openMemory')}
                onClick={() => {
                  openAskView('memory')
                  setDecisionToast(null)
                }}
              >
                <BrainIcon className="mt-0.5 size-4 flex-none text-ink-2" />
                <span className="min-w-0">
                  <b className="block text-body font-medium text-ink">{t('canvas.savedToMemory')}</b>
                  <span className="mt-px line-clamp-2 text-label text-ink-2">{decisionToast}</span>
                </span>
              </Pressable>
            )}
          </div>
          {timelineShown && activePageId && (
            <MotionTimeline
              canvasId={canvasId}
              pageId={activePageId}
              pageName={activePageName}
              onClose={() => setMotionOpen(false)}
              onToast={showToast}
              style={{ left: chrome.left, right: chrome.right, bottom: TIMELINE_GAP }}
            />
          )}
          {!readOnly && <Onboarding canvasId={canvasId} />}
          {!isMobile && layersOpen && (
            <LayersPanel
              onAddFrame={addFrame}
              surface={panelSurface}
              style={docked ? { top: DOCKED_TOP_H } : { top: PANEL_TOP, bottom: chromeBottom + ABOVE_BAR }}
              resize={{
                label: t('canvas.resizeLayers'),
                edge: 'right',
                width: layersWidth,
                min: LAYERS_MIN,
                max: panels.layersMax,
                onResize: (layers) => setPanelWidths((widths) => ({ ...widths, layers })),
              }}
            />
          )}
          {!isMobile && inspectorShown && selectedFrame && panelElement && (
            <ElementPanel
              /* keyed by frame, not element: picking the next element swaps
                 the values in place instead of remounting the panel blank */
              key={selectedFrame.id}
              frame={selectedFrame}
              selector={panelElement.selector}
              surface={panelSurface}
              className="w-[288px]"
              style={
                docked
                  ? { right: 0, top: DOCKED_TOP_H }
                  : { right: EDGE, top: PANEL_TOP, bottom: chromeBottom + ABOVE_BAR }
              }
            />
          )}
          {!isMobile && inspectorShown && selectedFrame && !panelElement && (
            <Inspector
              frame={selectedFrame}
              surface={panelSurface}
              className="w-[288px]"
              style={
                docked
                  ? { right: 0, top: DOCKED_TOP_H }
                  : { right: EDGE, top: PANEL_TOP, maxHeight: `calc(100% - ${PANEL_TOP + chromeBottom + ABOVE_BAR}px)` }
              }
            />
          )}
          {!isMobile && pageShown && (
            <PagePanel
              surface={panelSurface}
              className="w-[288px]"
              style={
                docked
                  ? { right: 0, top: DOCKED_TOP_H }
                  : { right: EDGE, top: PANEL_TOP, bottom: chromeBottom + ABOVE_BAR }
              }
            />
          )}
          {/* the bar, and what rises from it: the agents' run cards, a review
              draft's chip, the note of a canvas one can only look at, or the
              Ask sheet */}
          <div
            data-bar-dock=""
            className="pointer-events-none absolute left-1/2 z-40 flex -translate-x-1/2 flex-col items-center gap-2 max-md:bottom-[calc(8px+env(safe-area-inset-bottom))]"
            style={isMobile ? undefined : { bottom: chromeBottom + BAR_BOTTOM }}
          >
            {askShown && (
              <AskSheet
                ref={askSheet}
                canvasId={canvasId}
                onClose={() => setAskOpen(false)}
                {...(readOnly ? {} : { onConnect: openConnect })}
              />
            )}
            {!askShown && <ReviewDraftChip />}
            {!guest && (
              <RunCardStack
                key={canvasId}
                canvasId={canvasId}
                hidden={askOpen || tool === 'mark'}
                folded={!isMobile && propertiesShown}
                onShowAll={() => openAskView('runs')}
                onOpenThread={openThread}
                onOpenRun={openOneRun}
              />
            )}
            {/* put away for the sheet, not unmounted: once dismissed it stays so */}
            <AccessBanner
              guest={guest}
              onSignUp={onSignUp}
              onSignIn={onSignIn}
              className={askShown ? 'hidden' : undefined}
            />
            <EditorBar
              canvasId={canvasId}
              guest={guest}
              askOpen={askOpen}
              onToggleAsk={() => {
                if (askOpen) return setAskOpen(false)
                if (canEditOpenCanvas(useStore.getState())) openAgent()
                else openAskView('comments')
              }}
              onDictate={dictate}
              menu={{
                onConnectAi: readOnly ? undefined : openConnect,
                onPresent: isMobile && playFrom ? () => setPresenting(playFrom) : undefined,
                motionOpen,
                onToggleMotion: guest || readOnly || isMobile ? undefined : () => setMotionOpen((open) => !open),
                onPageSettings:
                  readOnly || isMobile
                    ? undefined
                    : () => {
                        const s = useStore.getState()
                        s.select(null)
                        s.setPagePanelOpen(true)
                      },
                onOpenView: openAskView,
                onCopy: copyText,
              }}
            />
          </div>
        </div>
      </div>

      {isMobile && (
        <>
          <Sheet open={layersOpen && !uiHidden} onOpenChange={(open) => useStore.getState().setLayersOpen(open)}>
            <SheetContent
              side="bottom"
              showCloseButton={false}
              /* the first focusable is the panel's close button, whose
                 tooltip would pop on the sheet's auto-focus; the finger is
                 the focus on a phone anyway */
              onOpenAutoFocus={(e) => e.preventDefault()}
              className={PHONE_SHEET}
            >
              <SheetTitle className="sr-only">{t('canvas.layers')}</SheetTitle>
              <LayersPanel
                onAddFrame={addFrame}
                surface="inline"
                onClose={() => useStore.getState().setLayersOpen(false)}
              />
            </SheetContent>
          </Sheet>
          {/* ⌘. closes the sheets (and their backdrops) for the moment only:
              the open state they read from is untouched, so they are back
              as they were when ⌘. restores the chrome */}
          <Sheet
            open={!readOnly && !!selectedFrame && inspectorOpen && !deferPanel && !uiHidden}
            onOpenChange={(open) => {
              if (!open) select(null)
            }}
          >
            <SheetContent side="bottom" showCloseButton={false} className={PHONE_SHEET}>
              <SheetTitle className="sr-only">{t('canvas.frameInspector')}</SheetTitle>
              {selectedFrame && <Inspector frame={selectedFrame} surface="inline" />}
            </SheetContent>
          </Sheet>
          <Sheet open={askOpen && !guest && !uiHidden} onOpenChange={setAskOpen}>
            <SheetContent side="bottom" showCloseButton={false} className={PHONE_SHEET}>
              <SheetTitle className="sr-only">{t('editor.askHeading')}</SheetTitle>
              <AskPanel
                canvasId={canvasId}
                onClose={() => setAskOpen(false)}
                {...(readOnly ? {} : { onConnect: openConnect })}
              />
            </SheetContent>
          </Sheet>
        </>
      )}

      {renaming && <RenameSelfModal current={me.name} onClose={() => setRenaming(false)} />}
      {/* ?connect=1 and ?import=1 can ask for these on any link; only an editor gets them */}
      {showConnect && editorReady && <ConnectModal canvasId={canvasId} onClose={() => setShowConnect(false)} />}
      {presenting && <PresentMode frameId={presenting} onClose={() => setPresenting(null)} />}
      {paletteOpen && (
        <CommandPalette
          onClose={() => setPaletteOpen(false)}
          onAsk={
            guest || readOnly
              ? null
              : (prompt) => {
                  useStore.getState().setComposerDraft(canvasId, prompt)
                  openAgent()
                }
          }
        />
      )}
      {shortcutsOpen && <ShortcutsSheet onClose={() => setShortcutsOpen(false)} />}
      {linkOpen && <LinkDialog onClose={() => setLinkOpen(false)} />}
      {historyFrame && <FrameHistoryModal frame={historyFrame} onClose={() => setHistoryFrame(null)} />}
      {linkedDrift && (
        <DriftModal frame={linkedDrift.frame} initial={linkedDrift.comparison} onClose={() => setLinkedDrift(null)} />
      )}
      <Input
        ref={placeImageRef}
        type="file"
        accept="image/*,.svg,.pdf,application/pdf"
        multiple
        hidden
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ''
          const incoming = splitIncoming(files)
          if (!hasIncoming(incoming)) return
          pasteFilesCentered(canvasId, incoming).catch((err: Error) =>
            showToast(translate('canvas.pasteImageFailed', { error: err.message })),
          )
        }}
      />
      <DialogFamilyProvider
        value={{
          available: guest ? [] : readOnly ? ['share', 'export'] : ['share', 'export', 'import'],
          switchTo: (next) => {
            setShowShare(next === 'share')
            setShowImport(next === 'import')
            if (next === 'export') openExport()
            else setExporting(null)
          },
        }}
      >
        {showShare && canvas && (
          <ShareModal
            key={canvas.id}
            canvas={canvas}
            onChange={(patch) => {
              const current = useStore.getState().canvas
              if (current?.id === canvasId) useStore.getState().setCanvas({ ...current, ...patch })
            }}
            onClose={() => setShowShare(false)}
            onCopied={() => {
              setShowShare(false)
              showToast(t('canvas.linkCopied'))
            }}
          />
        )}
        {limitWall && (
          <LimitWall
            canvasId={canvasId}
            onClose={() => useStore.getState().setLimitWall(false)}
            onOpenConnect={() => {
              useStore.getState().setLimitWall(false)
              posthog.capture('agent_connection_opened')
              setShowConnect(true)
            }}
          />
        )}
        {exporting && (
          <ExportModal
            frames={exporting.frames}
            initialSelection={exporting.selected}
            onClose={() => setExporting(null)}
          />
        )}
        {showImport && editorReady && (
          <ImportModal
            canvasId={canvasId}
            installPass={ghInstallPass}
            installError={ghInstallError}
            initialSource={importRequested && importRequested !== '1' ? importRequested : null}
            onClose={() => {
              setShowImport(false)
              setGhInstallPass(null)
            }}
            onDone={(frameIds, failedCount) => {
              setShowImport(false)
              select(frameIds[0] ?? null)
              const imported = t('canvas.itemsImported', { count: frameIds.length })
              showToast(failedCount ? t('canvas.importedWithFailures', { imported, failed: failedCount }) : imported)
            }}
            onQueued={(cardCount) => {
              setShowImport(false)
              setGhInstallPass(null)
              showToast(t('canvas.cardsQueued', { count: cardCount }))
            }}
          />
        )}
      </DialogFamilyProvider>
      {convertingLibrary && (
        <ConvertToLibraryModal
          canvasId={canvasId}
          onClose={() => setConvertingLibrary(false)}
          onConverted={() => showToast(translate('library.converted'))}
        />
      )}
      {/* every message at once, stacked: the newest in front. Out of the page's
          layers, so a phone's sheet does not cover it */}
      {createPortal(
        <ToastStack>
          {storeNotice && (
            <Toast key="notice" tone={storeNotice.busy ? 'agent' : undefined}>
              {storeNotice.busy && <ToastSpinner />}
              {storeNotice.text}
            </Toast>
          )}
          {toast && <Toast key="toast">{toast}</Toast>}
          {updateReady && (
            <Toast key="update">
              {t('canvas.appUpdated')}
              <ToastAction onClick={() => location.reload()}>{t('canvas.reload')}</ToastAction>
            </Toast>
          )}
        </ToastStack>,
        document.body,
      )}
    </div>
  )
}

function ImportModal({
  canvasId,
  installPass,
  installError,
  initialSource = null,
  onClose,
  onDone,
  onQueued,
}: {
  canvasId: string
  installPass: string | null
  installError: string | null
  /** open straight on this source's screen (Home's picker already chose) */
  initialSource?: string | null
  onClose: () => void
  onDone: (frameIds: string[], failedCount: number) => void
  /** a repo import queues cards on the board instead of landing frames */
  onQueued: (cardCount: number) => void
}) {
  /* which source's screen is open — null is the picker; landing back from
     GitHub's install flow jumps straight to that screen */
  const t = useT()
  const [source, setSource] = useState<string | null>(installPass || installError ? 'github' : initialSource)
  const [url, setUrl] = useState('')
  const [wholeSite, setWholeSite] = useState(false)
  const [discovery, setDiscovery] = useState<DiscoveredSite | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<'discovering' | 'importing' | null>(null)
  const [error, setError] = useState<string | null>(null)
  /* a connected repo's screen manifest under review — the modal's third view */
  const [repoReview, setRepoReview] = useState<{ connection: GithubConnectionInfo; manifest: RepoManifest } | null>(
    null,
  )
  const [repoSelected, setRepoSelected] = useState<Set<string>>(new Set())
  const [extractSystem, setExtractSystem] = useState(true)
  const [showPages, setShowPages] = useState(false)

  function normalizedUrl() {
    const clean = url.trim()
    return /^https?:\/\//i.test(clean) ? clean : `https://${clean}`
  }

  async function runSinglePage() {
    if (!url.trim() || busy) return
    setBusy('importing')
    setError(null)
    try {
      const frame = await api.importPage(canvasId, normalizedUrl())
      posthog.capture('page_imported')
      onDone([frame.id], 0)
    } catch (e) {
      setError(errorMessage(e, t('canvas.errImportFailed')))
      setBusy(null)
    }
  }

  async function discover() {
    if (!url.trim() || busy) return
    setBusy('discovering')
    setError(null)
    try {
      const found = await api.discoverSitePages(canvasId, normalizedUrl())
      setDiscovery(found)
      setSelected(new Set(found.pages.map((page) => page.url)))
      posthog.capture('site_pages_discovered', { page_count: found.pages.length, truncated: found.truncated })
      setBusy(null)
    } catch (e) {
      setError(errorMessage(e, t('canvas.errDiscoveryFailed')))
      setBusy(null)
    }
  }

  async function importSelected() {
    if (!discovery || !selected.size || busy) return
    setBusy('importing')
    setError(null)
    const urls = discovery.pages.filter((page) => selected.has(page.url)).map((page) => page.url)
    try {
      const result = await api.importSitePages(canvasId, urls)
      if (!result.frames.length) {
        const reason = result.failures[0]?.error
        setError(reason ? t('canvas.errNoPagesReason', { reason }) : t('canvas.errNoPages'))
        setBusy(null)
        return
      }
      posthog.capture('website_imported', {
        requested_count: urls.length,
        imported_count: result.frames.length,
        failed_count: result.failures.length,
      })
      onDone(
        result.frames.map((frame) => frame.id),
        result.failures.length,
      )
    } catch (e) {
      setError(errorMessage(e, t('canvas.errWebsiteImportFailed')))
      setBusy(null)
    }
  }

  function togglePage(pageUrl: string) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(pageUrl)) next.delete(pageUrl)
      else next.add(pageUrl)
      return next
    })
  }

  /* screens can share a route across kinds (a page and its committed dist
     HTML) — key rows by kind + route */
  const screenKey = (s: RepoScreen) => `${s.kind}|${s.route}`

  function openRepoReview(connection: GithubConnectionInfo, manifest: RepoManifest) {
    setRepoReview({ connection, manifest })
    /* the design system is the default import; components and pages are
       one click away, never silently pre-committed */
    setRepoSelected(new Set())
    setShowPages(false)
    setError(null)
  }

  function toggleScreen(key: string) {
    setRepoSelected((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  async function importRepoScreens() {
    if (!repoReview || busy || (!repoSelected.size && !extractSystem)) return
    setBusy('importing')
    setError(null)
    const screens = repoReview.manifest.screens.filter((s) => repoSelected.has(screenKey(s)))
    try {
      const result = await api.importGithubScreens(canvasId, repoReview.connection.id, screens, extractSystem)
      if (!result.cards.length) {
        setError(result.rejected.length ? t('canvas.errScreensGone') : t('canvas.errAlreadyOnBoard'))
        setBusy(null)
        return
      }
      posthog.capture('github_screens_imported', {
        requested_count: screens.length,
        queued_count: result.cards.length,
        rejected_count: result.rejected.length,
      })
      onQueued(result.cards.length)
    } catch (e) {
      if (isResidentLimit(e)) {
        useStore.getState().setLimitWall(true)
        onClose()
        return
      }
      setError(errorMessage(e, t('canvas.errRepoImportFailed')))
      setBusy(null)
    }
  }

  const selectedCount = selected.size
  const laneLabel: Record<RepoScreen['source'], string> = {
    static: t('canvas.laneStatic'),
    placeholder: t('canvas.lanePlaceholder'),
  }
  const kindLabel = (s: RepoScreen) =>
    s.kind === 'component'
      ? t('canvas.kindComponent')
      : s.kind === 'story'
        ? t('canvas.kindStory')
        : laneLabel[s.source]
  const KIND_ORDER: Record<RepoScreen['kind'], number> = { component: 0, story: 1, static: 2, page: 3 }
  const allScreens = repoReview?.manifest.screens ?? []
  const pageCount = allScreens.filter((s) => s.kind === 'page').length
  const visibleScreens = allScreens
    .filter((s) => showPages || s.kind !== 'page')
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  /* the import button names what goes: "Import design system + 3 components" */
  const repoCount = repoSelected.size
  const pickedOnlyComponents =
    repoCount === 1 ||
    visibleScreens
      .filter((s) => repoSelected.has(screenKey(s)))
      .every((s) => s.kind === 'component' || s.kind === 'story')
  const repoImportItems = [
    extractSystem ? t('canvas.repoPieceSystem') : '',
    repoCount
      ? pickedOnlyComponents
        ? t('canvas.repoPieceComponents', { count: repoCount })
        : t('canvas.repoPieceScreens', { count: repoCount })
      : '',
  ]
    .filter(Boolean)
    .join(' + ')

  const picking = !repoReview && !discovery && source === null
  return (
    <Modal
      /* the source list reads best narrow; every screen after it takes the review width */
      size={picking ? 'lg' : 'xl'}
      className={picking ? undefined : 'sm:max-w-[820px]'}
      onClose={() => !busy && onClose()}
    >
      <>
        {repoReview ? (
          <>
            <ModalTitle context={`${repoReview.connection.repo}@${repoReview.connection.branch}`}>
              {t('canvas.repoTitle')}
            </ModalTitle>
            <ModalLede>
              {repoReview.manifest.framework
                ? `${t('canvas.repoFramework', { framework: repoReview.manifest.framework })} `
                : ''}
              {t('canvas.repoLede')}
            </ModalLede>
            <CheckboxCard
              checked={extractSystem}
              disabled={!!busy}
              onChange={setExtractSystem}
              title={t('canvas.extractTitle')}
              description={t('canvas.extractDescription')}
            />
            <SelectionBar
              className="mt-4"
              count={repoSelected.size}
              total={visibleScreens.length}
              actions={
                <>
                  <SelectionBarAction
                    disabled={!!busy}
                    onClick={() => setRepoSelected(new Set(visibleScreens.map(screenKey)))}
                  >
                    {t('canvas.selectAll')}
                  </SelectionBarAction>
                  <SelectionBarAction disabled={!!busy} onClick={() => setRepoSelected(new Set())}>
                    {t('canvas.clear')}
                  </SelectionBarAction>
                </>
              }
            />
            <div
              className={cn(
                'max-h-[calc(100dvh-390px)] overflow-y-auto rounded-card bg-fill transition-opacity sm:max-h-[min(350px,calc(100vh-390px))]',
                busy && 'opacity-[0.58]',
              )}
              role="group"
              aria-label={t('canvas.screensToImport')}
            >
              {visibleScreens.map((screen, index) => (
                <label
                  className="relative grid min-h-[58px] cursor-pointer grid-cols-[20px_24px_minmax(0,1fr)_auto] items-center gap-2.5 border-b border-line-soft px-3 py-[9px] last:border-b-0 hover:bg-fill-2"
                  key={screenKey(screen)}
                >
                  <Checkbox
                    checked={repoSelected.has(screenKey(screen))}
                    disabled={!!busy}
                    onChange={() => toggleScreen(screenKey(screen))}
                  />
                  <span className="font-mono text-[9.5px] text-ink-faint">{String(index + 1).padStart(2, '0')}</span>
                  <span className="min-w-0">
                    <b className="block overflow-hidden whitespace-nowrap text-ellipsis text-[12.5px] text-ink">
                      {screen.title}
                    </b>
                    <span className="mt-[3px] block overflow-hidden whitespace-nowrap text-ellipsis font-mono text-[10px] text-ink-faint">
                      {screen.route}
                    </span>
                  </span>
                  <span
                    className={cn(
                      'rounded-full px-2 py-[3px] text-micro font-medium',
                      screen.source === 'placeholder' ? 'bg-paper-deep text-ink-2' : 'bg-accent-ink/10 text-accent-ink',
                    )}
                  >
                    {kindLabel(screen)}
                  </span>
                </label>
              ))}
            </div>
            {pageCount > 0 && (
              <Button
                variant="bare"
                size="inline"
                className="mt-2 self-start text-ink-faint"
                disabled={!!busy}
                onClick={() => setShowPages((v) => !v)}
              >
                {showPages ? t('canvas.hidePages') : t('canvas.showPages', { count: pageCount })}
              </Button>
            )}
            {repoReview.manifest.truncated && <p className={importNoteCls}>{t('canvas.repoTruncated')}</p>}
            {busy === 'importing' && (
              <p className={cn(importNoteCls, 'text-accent-ink')}>{t('canvas.repoImporting')}</p>
            )}
            {error && <FailureLine className="mt-2.5">{error}</FailureLine>}
            <ModalActions className="justify-between">
              <Button
                variant="ghost"
                disabled={!!busy}
                onClick={() => {
                  setRepoReview(null)
                  setError(null)
                }}
              >
                {t('common.back')}
              </Button>
              <Button
                variant="action"
                disabled={!!busy || (!repoSelected.size && !extractSystem)}
                onClick={importRepoScreens}
              >
                {busy === 'importing'
                  ? t('canvas.importing')
                  : repoImportItems && t('canvas.repoImport', { items: repoImportItems })}
              </Button>
            </ModalActions>
          </>
        ) : !discovery ? (
          <>
            {source === null ? (
              <>
                <SourcePicker onPick={setSource} sources={importSources()}>
                  <DialogFamilyTabs active="import" />
                </SourcePicker>
              </>
            ) : source === 'website' ? (
              <>
                <ImportStepHeader
                  icon={<AppIcon brand="website" size={40} />}
                  title={t('canvas.websiteTitle')}
                  lede={t('canvas.websiteLede')}
                />
                <Field className="mt-[22px]" label={t('canvas.websiteUrl')} labelVariant="form" htmlFor="import-url">
                  <Input
                    id="import-url"
                    variant="well"
                    inputSize="lg"
                    className="font-mono"
                    autoFocus
                    placeholder="https://example.com"
                    value={url}
                    disabled={!!busy}
                    onChange={(e) => {
                      setUrl(e.target.value)
                      setError(null)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        if (wholeSite) void discover()
                        else void runSinglePage()
                      }
                    }}
                  />
                </Field>
                <CheckboxCard
                  checked={wholeSite}
                  disabled={!!busy}
                  onChange={(next) => {
                    setWholeSite(next)
                    setError(null)
                  }}
                  title={t('canvas.wholeSiteTitle')}
                  description={t('canvas.wholeSiteDescription')}
                />
                {error && <FailureLine className="mt-2.5">{error}</FailureLine>}
                <ImportStepFooter note={t('canvas.websiteNote')} onBack={() => setSource(null)} backDisabled={!!busy}>
                  <Button
                    variant="action"
                    disabled={!!busy || !url.trim()}
                    onClick={wholeSite ? discover : runSinglePage}
                  >
                    {busy === 'discovering'
                      ? t('canvas.findingPages')
                      : busy === 'importing'
                        ? t('canvas.importing')
                        : wholeSite
                          ? t('canvas.discoverPages')
                          : t('canvas.importPage')}
                  </Button>
                </ImportStepFooter>
              </>
            ) : source === 'liveapp' ? (
              <SyncKeysSection canvasId={canvasId} onBack={() => setSource(null)} />
            ) : source === 'live' ? (
              <LiveFrameSection
                canvasId={canvasId}
                onBack={() => setSource(null)}
                onCreated={(frame) => onDone([frame.id], 0)}
              />
            ) : source === 'built' ? (
              <BuiltHookSection canvasId={canvasId} onBack={() => setSource(null)} />
            ) : source === 'github' ? (
              <GithubSection
                canvasId={canvasId}
                installPass={installPass}
                installError={installError}
                onReview={openRepoReview}
                onBack={() => setSource(null)}
              />
            ) : null}
          </>
        ) : (
          <>
            <ModalTitle context={new URL(discovery.siteUrl).hostname}>{t('canvas.choosePages')}</ModalTitle>
            <ModalLede>{t('canvas.pagesFound', { count: discovery.pages.length })}</ModalLede>
            <SelectionBar
              className="mt-5"
              count={selectedCount}
              total={discovery.pages.length}
              actions={
                <>
                  <SelectionBarAction
                    disabled={!!busy}
                    onClick={() => setSelected(new Set(discovery.pages.map((p) => p.url)))}
                  >
                    {t('canvas.selectAll')}
                  </SelectionBarAction>
                  <SelectionBarAction disabled={!!busy} onClick={() => setSelected(new Set())}>
                    {t('canvas.clear')}
                  </SelectionBarAction>
                </>
              }
            />
            <div
              className={cn(
                'max-h-[calc(100dvh-390px)] overflow-y-auto rounded-card bg-fill transition-opacity sm:max-h-[min(350px,calc(100vh-390px))]',
                busy && 'opacity-[0.58]',
              )}
              role="group"
              aria-label={t('canvas.pagesToImport')}
            >
              {discovery.pages.map((page, index) => {
                const pageUrl = new URL(page.url)
                let pathname = pageUrl.pathname
                try {
                  pathname = decodeURIComponent(pathname)
                } catch {
                  /* Keep the encoded path when a site contains a malformed escape. */
                }
                const path = pathname + pageUrl.search
                return (
                  <label
                    className="relative grid min-h-[58px] cursor-pointer grid-cols-[20px_24px_minmax(0,1fr)] items-center gap-2.5 border-b border-line-soft px-3 py-[9px] last:border-b-0 hover:bg-fill-2"
                    key={page.url}
                  >
                    <Checkbox
                      checked={selected.has(page.url)}
                      disabled={!!busy}
                      onChange={() => togglePage(page.url)}
                    />
                    <span className="font-mono text-[9.5px] text-ink-faint">{String(index + 1).padStart(2, '0')}</span>
                    <span className="min-w-0">
                      <b className="block overflow-hidden whitespace-nowrap text-ellipsis text-[12.5px] text-ink">
                        {page.title}
                      </b>
                      <span className="mt-[3px] block overflow-hidden whitespace-nowrap text-ellipsis font-mono text-[10px] text-ink-faint">
                        {path || '/'}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
            {discovery.truncated && <p className={importNoteCls}>{t('canvas.pagesTruncated')}</p>}
            {busy === 'importing' && (
              <p className={cn(importNoteCls, 'text-accent-ink')}>
                {t('canvas.capturingPages', { count: selectedCount })}
              </p>
            )}
            {error && <FailureLine className="mt-2.5">{error}</FailureLine>}
            <ModalActions className="justify-between">
              <Button
                variant="ghost"
                disabled={!!busy}
                onClick={() => {
                  setDiscovery(null)
                  setError(null)
                }}
              >
                {t('common.back')}
              </Button>
              <Button variant="action" disabled={!!busy || !selectedCount} onClick={importSelected}>
                {busy === 'importing'
                  ? t('canvas.importingCount', { count: selectedCount })
                  : t('canvas.importPages', { count: selectedCount })}
              </Button>
            </ModalActions>
          </>
        )}
      </>
    </Modal>
  )
}

/** Your display name, the identity on your cursor and in the feed. It lives on
 *  the account, so saving it updates the account and rejoins the canvas. */
function RenameSelfModal({ current, onClose }: { current: string; onClose: () => void }) {
  const t = useT()
  const [draft, setDraft] = useState(current)
  const [busy, setBusy] = useState(false)
  const clean = draft.trim()

  function save() {
    if (!clean || clean === current || busy) return onClose()
    setBusy(true)
    authClient.updateUser({ name: clean }).then(
      () => {
        setName(clean)
        location.reload()
      },
      (err: unknown) => {
        console.error(err)
        setBusy(false)
      },
    )
  }

  return (
    <Modal size="sm" onClose={onClose}>
      <>
        <ModalTitle>{t('canvas.displayNameTitle')}</ModalTitle>
        <ModalLede>{t('canvas.displayNameLede')}</ModalLede>
        <Field className="mt-5" label={t('canvas.name')} labelVariant="form" htmlFor="display-name">
          <Input
            id="display-name"
            autoFocus
            value={draft}
            maxLength={60}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && save()}
          />
        </Field>
        <ModalActions>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="action" disabled={busy || !clean || clean === current} onClick={save}>
            {busy ? t('canvas.saving') : t('canvas.saveName')}
          </Button>
        </ModalActions>
      </>
    </Modal>
  )
}

/* Design sync: mint write-only snippet keys so an app pushes its live screens
   onto this canvas — the import path for products behind SSO/VPN where the
   server-side importer can't go. */

function SyncKeysSection({ canvasId, onBack }: { canvasId: string; onBack: () => void }) {
  const t = useT()
  const [keys, setKeys] = useState<SyncKeyInfo[] | null>(null)
  const [name, setAppName] = useState('')
  const [busy, setBusy] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  /* keys are owner/member-only (durable access) — link-edit visitors get a
     403 and shouldn't see the section at all */
  const [forbidden, setForbidden] = useState(false)

  useEffect(() => {
    api
      .listSyncKeys(canvasId)
      .then(setKeys)
      .catch((e) => {
        if (e instanceof ApiError && e.status === 403) setForbidden(true)
        setKeys([])
      })
  }, [canvasId])

  /* key in the src query string — the one attribute tag managers never strip */
  const snippetFor = (secret: string) =>
    `<script async src="${location.origin}/doop-sync.js?key=${secret}"></` + `script>`

  async function create() {
    if (busy || !name.trim()) return
    setBusy(true)
    try {
      const key = await api.createSyncKey(canvasId, name.trim())
      setKeys((k) => [key, ...(k ?? [])])
      setAppName('')
      posthog.capture('sync_key_created')
    } catch (e) {
      console.error(e)
    }
    setBusy(false)
  }

  function revoke(keyId: string) {
    api.deleteSyncKey(canvasId, keyId).catch(console.error)
    setKeys((k) => k?.filter((x) => x.id !== keyId) ?? null)
  }

  async function copySnippet(key: SyncKeyInfo) {
    await navigator.clipboard.writeText(snippetFor(key.secret))
    setCopiedId(key.id)
    setTimeout(() => setCopiedId(null), 1500)
  }

  if (forbidden) {
    return (
      <>
        <ImportStepHeader
          icon={<AppIcon brand="live-app" size={40} />}
          title={t('canvas.syncTitle')}
          lede={t('canvas.syncForbidden')}
        />
        <ImportStepFooter onBack={onBack} />
      </>
    )
  }
  return (
    <>
      <ImportStepHeader
        icon={<AppIcon brand="live-app" size={40} />}
        title={t('canvas.syncTitle')}
        lede={t('canvas.syncLede')}
      />
      {(keys ?? []).map((k) => (
        <div key={k.id} className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-[13px]">
            <b className="font-semibold">{k.name}</b>
            <Note className="mr-auto">
              {k.frames
                ? t('canvas.screens', { count: k.frames })
                : k.lastUsedAt
                  ? t('canvas.synced')
                  : t('canvas.neverSynced')}
            </Note>
            <Button
              variant="bare"
              size="icon-sm"
              className="-mr-1.5 hover:bg-accent-ink/10 hover:text-accent-ink"
              title={t('canvas.revokeKey')}
              aria-label={t('canvas.revokeKey')}
              onClick={() => revoke(k.id)}
            >
              <XIcon size={14} />
            </Button>
          </div>
          <div className="relative">
            <Textarea
              className="resize-none border-line-soft bg-ink/[0.04] py-2 pl-2.5 pr-[84px] font-mono text-[11px] leading-normal text-ink-faint focus:border-line focus:text-ink focus:ring-0 md:text-[11px] [word-break:break-all]"
              readOnly
              rows={4}
              value={snippetFor(k.secret)}
              onFocus={(e) => e.target.select()}
            />
            <Button
              size="sm"
              className="absolute top-3 right-3.5 gap-1.5 px-2.5 text-xs"
              onClick={() => copySnippet(k)}
            >
              {copiedId === k.id ? (
                t('canvas.copiedBang')
              ) : (
                <>
                  <CopyIcon className="size-3.5" />
                  {t('common.copy')}
                </>
              )}
            </Button>
          </div>
        </div>
      ))}
      <div className="mt-4 flex flex-col items-stretch gap-2 sm:flex-row">
        <Field className="flex-1" label={t('canvas.appName')} labelVariant="form" htmlFor="sync-app-name">
          <Input
            id="sync-app-name"
            variant="well"
            inputSize="lg"
            placeholder={t('canvas.appNamePlaceholder')}
            value={name}
            disabled={busy}
            onChange={(e) => setAppName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && create()}
          />
        </Field>
        <Button
          variant="action"
          className="justify-center rounded-field self-end sm:h-12"
          disabled={busy || !name.trim()}
          onClick={create}
        >
          {t('canvas.createKey')}
        </Button>
      </div>
      <ol className="mt-3 flex flex-col divide-y divide-line-soft rounded-[10px] border border-line">
        {[
          [t('canvas.syncStep1Title'), t('canvas.syncStep1Detail')],
          [t('canvas.syncStep2Title'), t('canvas.syncStep2Detail')],
          [t('canvas.syncStep3Title'), t('canvas.syncStep3Detail')],
        ].map(([title, detail], i) => (
          <li key={title} className="flex gap-3.5 px-3.5 py-3">
            <span className="font-mono text-[11px] leading-[1.6] text-ink-faint">0{i + 1}</span>
            <span className="min-w-0">
              <b className="block text-[13.5px] font-semibold tracking-[-0.012em]">{title}</b>
              <span className="text-[12.5px] leading-[1.45] text-ink-soft">{detail}</span>
            </span>
          </li>
        ))}
      </ol>
      <ImportStepFooter note={t('canvas.syncNote')} onBack={onBack} />
    </>
  )
}

/* GitHub as an import source: one click installs the doop GitHub App on the
   repos you pick and you land back here on a repo picker — no tokens to
   copy. Pasting a fine-grained PAT stays as the fallback when the app isn't
   configured (self-hosters) or someone prefers it. Credentials stay on the
   server either way — this section only ever sees connection metadata.
   Same durable-access rule as sync keys. */
function GithubSection({
  canvasId,
  installPass,
  installError,
  onReview,
  onBack,
}: {
  canvasId: string
  installPass: string | null
  installError: string | null
  onReview: (connection: GithubConnectionInfo, manifest: RepoManifest) => void
  onBack: () => void
}) {
  const t = useT()
  const [connections, setConnections] = useState<GithubConnectionInfo[] | null>(null)
  const [appEnabled, setAppEnabled] = useState(false)
  const [showTokenForm, setShowTokenForm] = useState(false)
  const [pickerRepos, setPickerRepos] = useState<InstallationRepo[] | null>(null)
  const [repo, setRepo] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState<'connecting' | string | null>(null)
  const [error, setError] = useState<string | null>(installError)
  const [forbidden, setForbidden] = useState(false)

  useEffect(() => {
    api
      .listGithubConnections(canvasId)
      .then(setConnections)
      .catch((e) => {
        if (e instanceof ApiError && e.status === 403) setForbidden(true)
        setConnections([])
      })
    api
      .githubAppInfo()
      .then((info) => setAppEnabled(info.enabled))
      .catch(() => setAppEnabled(false))
  }, [canvasId])

  /* back from GitHub: swap the pass for the repo list */
  useEffect(() => {
    if (!installPass) return
    api
      .listInstallationRepos(canvasId, installPass)
      .then(setPickerRepos)
      .catch((e) => failed(e, translate('canvas.errListRepos')))
  }, [canvasId, installPass])

  function failed(caught: unknown, fallback: string) {
    setError(errorMessage(caught, fallback))
    setBusy(null)
  }

  async function startInstall() {
    if (busy) return
    setBusy('connecting')
    setError(null)
    try {
      const { url } = await api.startGithubInstall(canvasId)
      posthog.capture('github_app_install_started')
      location.href = url
    } catch (e) {
      failed(e, t('canvas.errStartInstall'))
    }
  }

  async function connectInstalledRepo(fullName: string) {
    if (busy || !installPass) return
    setBusy('connecting')
    setError(null)
    try {
      const conn = await api.connectGithub(canvasId, { repo: fullName, pass: installPass })
      setConnections((c) => [conn, ...(c ?? [])])
      setBusy(null)
      posthog.capture('github_repo_connected', { via: 'app' })
    } catch (e) {
      failed(e, t('canvas.errConnectRepo'))
    }
  }

  async function connectRepo() {
    if (busy || !repo.trim() || !token.trim()) return
    setBusy('connecting')
    setError(null)
    try {
      const conn = await api.connectGithub(canvasId, {
        repo: repo.trim(),
        token: token.trim(),
      })
      setConnections((c) => [conn, ...(c ?? [])])
      setRepo('')
      setToken('')
      setBusy(null)
      posthog.capture('github_repo_connected', { via: 'token' })
    } catch (e) {
      failed(e, t('canvas.errConnectRepo'))
    }
  }

  async function analyze(conn: GithubConnectionInfo) {
    if (busy) return
    setBusy(conn.id)
    setError(null)
    try {
      const manifest = await api.analyzeGithub(canvasId, conn.id)
      posthog.capture('github_screens_found', {
        screen_count: manifest.screens.length,
        framework: manifest.framework,
      })
      setBusy(null)
      onReview(conn, manifest)
    } catch (e) {
      failed(e, t('canvas.errAnalysis'))
    }
  }

  function disconnect(connId: string) {
    api.deleteGithubConnection(canvasId, connId).catch(console.error)
    setConnections((c) => c?.filter((x) => x.id !== connId) ?? null)
  }

  /* the picker offers what this canvas has not connected yet */
  const unconnectedRepos = pickerRepos?.filter(
    (r) => !connections?.some((conn) => conn.repo.toLowerCase() === r.fullName.toLowerCase()),
  )

  if (forbidden) {
    return (
      <>
        <ImportStepHeader
          icon={<AppIcon brand="github" size={40} />}
          title={t('canvas.githubTitle')}
          lede={t('canvas.githubForbidden')}
        />
        <ImportStepFooter onBack={onBack} />
      </>
    )
  }
  return (
    <>
      <ImportStepHeader
        icon={<AppIcon brand="github" size={40} />}
        title={t('canvas.githubTitle')}
        lede={t('canvas.githubLede')}
      />
      <div className="mt-[22px] flex flex-col gap-2.5">
        {(connections ?? []).map((conn) => (
          <div key={conn.id} className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2 text-[13px]">
              <b className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-semibold">
                {conn.repo}
                <span className="font-normal text-ink-faint">@{conn.branch}</span>
              </b>
              <Note className="mr-auto shrink-0">
                {conn.frames ? t('canvas.screens', { count: conn.frames }) : t('canvas.nothingImported')}
              </Note>
              <Button size="sm" className="px-2.5 text-xs" disabled={!!busy} onClick={() => analyze(conn)}>
                {busy === conn.id ? t('canvas.analyzing') : t('canvas.analyze')}
              </Button>
              <Button
                variant="bare"
                size="icon-sm"
                className="-mr-1.5 hover:bg-accent-ink/10 hover:text-accent-ink"
                title={t('canvas.disconnectRepo')}
                aria-label={t('canvas.disconnectRepo')}
                onClick={() => disconnect(conn.id)}
              >
                <XIcon size={14} />
              </Button>
            </div>
          </div>
        ))}
        {unconnectedRepos && (
          <div className="flex flex-col gap-1.5 rounded-card bg-fill p-2.5">
            <b className="text-[12px] text-ink-soft">{t('canvas.pickRepo')}</b>
            {unconnectedRepos.map((r) => (
              <div key={r.fullName} className="flex items-center gap-2 text-[13px]">
                <GithubIcon width={13} height={13} className="shrink-0 text-ink-faint" />
                <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[12px]">
                  {r.fullName}
                  {r.private && <span className="ml-1.5 text-[10px] text-ink-faint">{t('canvas.private')}</span>}
                </span>
                <Button
                  size="sm"
                  className="px-2.5 text-xs"
                  disabled={!!busy}
                  onClick={() => connectInstalledRepo(r.fullName)}
                >
                  {busy === 'connecting' ? t('canvas.connecting') : t('canvas.connect')}
                </Button>
              </div>
            ))}
            {!unconnectedRepos.length && <Note>{t('canvas.allConnected')}</Note>}
            <div className="flex items-center gap-3 pt-1">
              <Button variant="bare" size="inline" className="text-ink-faint" asChild>
                <a href={`/api/canvases/${canvasId}/github/app/install`} target="_blank" rel="noreferrer">
                  {t('canvas.addRepos')}
                </a>
              </Button>
              {/* asks GitHub again rather than re-reading the pass: an
                  installation made in the other tab is only in a new one */}
              <Button variant="bare" size="inline" className="text-ink-faint" disabled={!!busy} onClick={startInstall}>
                {t('canvas.refreshRepos')}
              </Button>
            </div>
          </div>
        )}
        {appEnabled && !pickerRepos && (
          <Button variant="action" className="justify-center self-start" disabled={!!busy} onClick={startInstall}>
            {busy === 'connecting' ? t('canvas.openingGithub') : t('canvas.connectGithub')}
          </Button>
        )}
        {appEnabled && !showTokenForm && (
          <Button
            variant="bare"
            size="inline"
            className="self-start text-ink-faint"
            onClick={() => setShowTokenForm(true)}
          >
            {t('canvas.pasteToken')}
          </Button>
        )}
        {(!appEnabled || showTokenForm) && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-col items-stretch gap-2 sm:flex-row">
              <Input
                variant="well"
                className="flex-1 font-mono text-[12px]"
                placeholder={t('canvas.repoPlaceholder')}
                value={repo}
                disabled={!!busy}
                onChange={(e) => {
                  setRepo(e.target.value)
                  setError(null)
                }}
              />
              <Input
                variant="well"
                className="flex-1 font-mono text-[12px]"
                type="password"
                placeholder={t('canvas.tokenPlaceholder')}
                value={token}
                disabled={!!busy}
                onChange={(e) => {
                  setToken(e.target.value)
                  setError(null)
                }}
                onKeyDown={(e) => e.key === 'Enter' && connectRepo()}
              />
            </div>
            <Button
              variant="action"
              className="justify-center self-start"
              disabled={!!busy || !repo.trim() || !token.trim()}
              onClick={connectRepo}
            >
              {busy === 'connecting' ? t('canvas.connecting') : t('canvas.connect')}
            </Button>
          </div>
        )}
        {error && <FailureLine className="mt-2.5">{error}</FailureLine>}
      </div>
      <ImportStepFooter
        note={appEnabled ? t('canvas.githubNoteApp') : t('canvas.githubNoteToken')}
        onBack={onBack}
        backDisabled={!!busy}
      />
    </>
  )
}
