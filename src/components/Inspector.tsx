import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { Frame } from '../../shared/types'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { api, errorMessage } from '../lib/api'
import { beginFrameSave } from '../lib/frameSaves'
import { copyFramePng, downloadFrameHtml } from '../lib/frameExport'
import { useExportSettings } from '../lib/exportSettings'
import { fitExportScale, formatExportScale } from '../../shared/exportScale'
import { deleteFrameTracked, recordUpdate, trackSave } from '../lib/history'
import { setFramesLocked, standaloneSelector } from '../lib/layerEdits'
import { FrameHistoryModal } from './FrameHistoryModal'
import { FrameApprovalControl } from './FrameApproval'
import { CodeLinkSection } from './CodeLinkSection'
import { FrameCodeModal } from './FrameCodeModal'
import { FrameExportModal } from './FrameExportModal'
import { FrameQuality } from './FrameQuality'
import { FrameRootStyle } from './FrameRootStyle'
import { InspectorGroup, InspectorNumber } from './InspectorGroup'
import { cn } from '@/lib/utils'
import { Panel, PanelBody, PanelClose, PanelHeader, type PanelSurface } from './ui/panel'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'
import {
  BookOpenIcon,
  ClockIcon,
  CodeIcon,
  CopyIcon,
  EditIcon,
  FrameIcon,
  ImageIcon,
  LockIcon,
  MoreHorizontalIcon,
  ReloadIcon,
  SaveIcon,
  TrashIcon,
  WebIcon,
  XIcon,
} from './ui/icons'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Textarea } from './ui/textarea'
import { PropertyScrubContext } from './ui/property-field'
import { ToggleChipGroup, ToggleChipItem } from './ui/toggle-chip'
import { Tooltip } from './ui/tooltip'
import { normalizeRotation } from '../../shared/frameRotation'
import { MIN_FRAME_SIZE } from '../lib/frameResize'
import { getLocale, t as translate, useT, type PlainMessageKey } from '../lib/i18n'
import { timeShort } from '../lib/time'

const HTML_OPEN_KEY = 'doop:inspector-html'

/* the three widths the frame checks measure at, named after the device */
const DEVICES: readonly { width: number; label: PlainMessageKey }[] = [
  { width: 1440, label: 'inspector.deviceDesktop' },
  { width: 768, label: 'inspector.deviceTablet' },
  { width: 375, label: 'inspector.devicePhone' },
]

type BoxKey = 'x' | 'y' | 'width' | 'height' | 'rotation'
type FrameBox = Pick<Frame, BoxKey>
const BOX_KEYS: readonly BoxKey[] = ['x', 'y', 'width', 'height', 'rotation']

function boxOf(frame: Frame): FrameBox {
  return { x: frame.x, y: frame.y, width: frame.width, height: frame.height, rotation: frame.rotation ?? 0 }
}

export function Inspector({
  frame,
  surface = 'floating',
  className,
  style,
}: {
  frame: Frame
  /* 'inline' when the inspector is filling a mobile Sheet */
  surface?: PanelSurface
  className?: string
  style?: CSSProperties
}) {
  const t = useT()
  const select = useStore((s) => s.select)
  const canEdit = useStore(canEditOpenCanvas)
  /* a component's main frame maps the component; any other frame maps itself */
  const mainOf = useStore((s) => s.canvas?.components?.find((c) => c.mainFrameId === frame.id))
  /* the raw HTML editor is a power tool — collapsed by default so the panel
     reads as frame properties, not a code dump; the choice sticks */
  const [showHtml, setShowHtml] = useState(() => localStorage.getItem(HTML_OPEN_KEY) === '1')
  const [draft, setDraft] = useState(frame.html)
  const [saveState, setSaveState] = useState<'idle' | 'dirty' | 'saved'>('idle')
  const exportSettings = useExportSettings()
  /* what the frame actually renders at: a huge frame caps a large pick */
  const exportScale = fitExportScale(frame, exportSettings.scale)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [codeOpen, setCodeOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  /* the frame whose rotation the menu asked for: its field stays through zero */
  const [rotationFor, setRotationFor] = useState<string | null>(null)
  const rotationRow = useRef<HTMLDivElement>(null)
  /* what the closing menu hands the focus to: the field it was asked to show */
  const focusNext = useRef<'rotation' | 'html' | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const queuedSave = useRef<{ timer: number; finish: () => void } | null>(null)
  const frameId = useRef(frame.id)
  /* the frame as it was when a scrub began: the drag previews in the store
     and this is what one undo step and one save are measured against */
  const scrubStart = useRef<{ id: string; box: FrameBox; key: BoxKey | null; value: number | undefined } | null>(null)

  /* switching frames resets the draft; otherwise pull in remote html
     updates unless the user is typing */
  useEffect(() => {
    const switched = frameId.current !== frame.id
    frameId.current = frame.id
    const typing = document.activeElement === textareaRef.current
    if (switched || (!typing && frame.html !== draft)) {
      setDraft(frame.html)
      setSaveState('idle')
    }
  }, [frame.id, frame.html, draft])

  function onHtmlChange(value: string) {
    setDraft(value)
    setSaveState('dirty')
    if (queuedSave.current) {
      window.clearTimeout(queuedSave.current.timer)
      queuedSave.current.finish()
    }
    const finish = beginFrameSave(frame.id)
    const timer = window.setTimeout(async () => {
      if (queuedSave.current?.timer === timer) queuedSave.current = null
      const before = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)?.html
      if (before !== undefined) recordUpdate(frame.id, { html: before }, { html: value })
      try {
        await api.updateFrame(frame.id, { html: value })
        setSaveState('saved')
        window.setTimeout(() => setSaveState((s) => (s === 'saved' ? 'idle' : s)), 1500)
      } catch (err) {
        setSaveState('dirty')
        useStore.getState().pushNotice(errorMessage(err, translate('inspector.saveFailed')))
      } finally {
        finish()
      }
    }, 700)
    queuedSave.current = { timer, finish }
  }

  /* the menu that asked has closed by now, so the answer is a notice */
  async function copyText(text: string, copied: string, failed: string) {
    const notify = useStore.getState().pushNotice
    try {
      await navigator.clipboard.writeText(text)
      notify(copied)
    } catch (caught) {
      console.error(caught)
      notify(failed)
    }
  }

  /* the choice to show the raw HTML editor sticks across frames and visits */
  function toggleHtml(next: boolean) {
    setShowHtml(next)
    if (next) focusNext.current = 'html'
    localStorage.setItem(HTML_OPEN_KEY, next ? '1' : '0')
  }

  function commitMeta(patch: Partial<Frame>) {
    recordUpdate(frame.id, frame, patch)
    useStore.getState().patchFrameLocal(frame.id, patch)
    const save = api.updateFrame(frame.id, patch)
    trackSave(save)
    save.catch(console.error)
  }

  /* a typed value commits at once; a scrubbed one only previews, and the
     gesture's end commits the whole drag. Only the scrubbed field belongs to
     the gesture: a teammate's move of the same frame meanwhile is theirs, and
     another field committed mid-drag (Tab out of a typed X) is its own edit */
  function editBox(patch: Partial<FrameBox>) {
    const scrub = scrubStart.current
    const key = BOX_KEYS.find((k) => k in patch)
    if (!key) return
    if (scrub) scrub.key ??= key
    if (scrub?.key === key) {
      scrub.value = patch[key]
      useStore.getState().patchFrameLocal(scrub.id, { [key]: patch[key] })
    } else commitMeta(patch)
  }
  const boxScrub = {
    onStart: () => {
      scrubStart.current = { id: frame.id, box: boxOf(frame), key: null, value: undefined }
    },
    onEnd: (cancel: boolean) => {
      const scrub = scrubStart.current
      scrubStart.current = null
      if (!scrub?.key) return
      const { id, key } = scrub
      const from = scrub.box[key]
      const store = useStore.getState()
      if (cancel) {
        store.patchFrameLocal(id, { [key]: from })
        return
      }
      /* the gesture's own latest value, not the store's: a save or broadcast
         landing mid-drag (another field's commit, a teammate) puts the
         server's frame in the store, and that still carries the old size */
      const to = scrub.value
      if (to === undefined || to === from) return
      /* a frame a teammate deleted mid-drag has nothing to commit to */
      if (!store.canvas?.frames.some((f) => f.id === id)) return
      store.patchFrameLocal(id, { [key]: to })
      recordUpdate(id, { [key]: from }, { [key]: to }, true)
      const save = api.updateFrame(id, { [key]: to })
      trackSave(save)
      save.catch(console.error)
    },
  }

  const device = DEVICES.find(({ width }) => width === frame.width)
  const rotated = !!frame.rotation || rotationFor === frame.id

  return (
    <Panel
      surface={surface}
      className={cn(
        /* as tall as its content; the page sets how far down it may go */
        surface === 'floating' &&
          'top-2.5 max-h-[calc(100%-24px)] w-[288px] rounded-[18px] transition-[right] duration-150',
        surface === 'docked' && 'w-[288px] border-l',
        'max-md:overflow-y-auto max-md:overscroll-contain',
        className,
      )}
      style={style}
    >
      <PanelHeader className="h-auto border-b-0 pt-3.5 pr-4 pb-0 pl-2">
        <span className="flex min-w-0 flex-1 items-center gap-1">
          <FrameIcon className="mr-0.5 size-[15px] flex-none text-ink-3" />
          <NameInput key={frame.id} value={frame.name} onCommit={(v) => v.trim() && commitMeta({ name: v.trim() })} />
        </span>
        <span className="flex flex-none items-center gap-0.5">
          <DropdownMenu>
            <Tooltip label={t('inspector.moreActions')} side="bottom" align="end">
              <DropdownMenuTrigger asChild>
                <Button
                  variant="bare"
                  size="icon-sm"
                  className="rounded-pill max-md:size-10"
                  aria-label={t('inspector.moreActions')}
                >
                  <MoreHorizontalIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent
              width="md"
              /* the canvas listens on window: a letter that finds a row, or ⌫,
                 must not reach it */
              onKeyDown={(e) => e.stopPropagation()}
              onEscapeKeyDown={(e) => e.stopPropagation()}
              onCloseAutoFocus={(e) => {
                const next = focusNext.current
                if (!next) return
                focusNext.current = null
                e.preventDefault()
                if (next === 'html') {
                  textareaRef.current?.focus()
                  return
                }
                const field = rotationRow.current?.querySelector('input')
                field?.focus()
                field?.select()
              }}
            >
              {canEdit && (
                <DropdownMenuItem title={t('inspector.frameCodeActionTitle')} onSelect={() => setCodeOpen(true)}>
                  <CodeIcon />
                  {t('inspector.frameCodeAction')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => setExportOpen(true)}>
                <SaveIcon />
                {t('inspector.exportImage')}
              </DropdownMenuItem>
              <DropdownMenuItem
                title={t('inspector.copyPngTitle', { scale: formatExportScale(exportScale) })}
                onSelect={() => void copyFramePng(frame, exportSettings.scale)}
              >
                <ImageIcon />
                {t('inspector.copyPng')}
              </DropdownMenuItem>
              <DropdownMenuItem
                title={t('inspector.copyImageUrlTitle')}
                onSelect={() =>
                  void copyText(
                    `${location.origin}/i/${frame.id}.png?scale=${exportScale}`,
                    t('inspector.imageUrlCopied'),
                    t('inspector.copyImageUrlFailed'),
                  )
                }
              >
                <WebIcon />
                {t('inspector.copyImageUrl')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem indicator="end" checked={showHtml} onCheckedChange={toggleHtml}>
                <EditIcon />
                <span className="flex-1">{t('inspector.editHtml')}</span>
              </DropdownMenuCheckboxItem>
              <DropdownMenuItem
                onSelect={() => void copyText(draft, t('inspector.htmlCopied'), t('inspector.copyHtmlFailed'))}
              >
                <CopyIcon />
                {t('inspector.copyHtml')}
              </DropdownMenuItem>
              <DropdownMenuItem title={t('inspector.exportHtmlTitle')} onSelect={() => downloadFrameHtml(frame, draft)}>
                <SaveIcon />
                {t('inspector.exportHtml')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  setRotationFor(frame.id)
                  focusNext.current = 'rotation'
                }}
              >
                <ReloadIcon />
                {t('inspector.rotate')}
              </DropdownMenuItem>
              <DropdownMenuItem
                title={t('inspector.pinReferenceTitle')}
                onSelect={() => api.pinReference(frame.canvasId, frame.id).catch(console.error)}
              >
                <BookOpenIcon />
                {t('inspector.pinReference')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setHistoryOpen(true)}>
                <ClockIcon />
                {t('inspector.history')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                tone="danger"
                disabled={!!frame.locked}
                title={frame.locked ? t('inspector.unlockToDelete') : undefined}
                onSelect={() => deleteFrameTracked(frame)}
              >
                <TrashIcon />
                {t('common.delete')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <PanelClose className="size-[26px] rounded-pill max-md:size-10" onClick={() => select(null)} />
        </span>
      </PanelHeader>
      <div className="flex flex-none items-center justify-between gap-1.5 px-4 pt-3 pb-3">
        <FrameApprovalControl key={frame.id} frame={frame} hasUnsavedChanges={saveState === 'dirty'} />
        <span
          className="flex min-w-0 flex-1 justify-end whitespace-pre font-mono text-micro text-ink-3"
          title={t('inspector.lastEditBy', {
            name: `${frame.updatedBy} · ${new Date(frame.updatedAt).toLocaleString(getLocale())}`,
          })}
          data-frame-touched=""
        >
          {saveState === 'dirty' ? (
            t('inspector.saving')
          ) : saveState === 'saved' ? (
            t('inspector.saved')
          ) : (
            <>
              {/* a long name gives way, never the time */}
              <span className="min-w-0 truncate">{firstName(frame.updatedBy)}</span>
              <span className="flex-none">{` · ${timeShort(frame.updatedAt)}`}</span>
            </>
          )}
        </span>
      </div>
      {frame.locked && (
        <div className="flex flex-none items-center justify-between gap-2 border-t border-line-soft bg-fill py-1.5 pr-3 pl-4">
          <span className="flex min-w-0 items-center gap-1.5 text-label text-ink-2" title={t('inspector.lockedTitle')}>
            <LockIcon className="size-3 flex-none" />
            {t('inspector.locked')}
          </span>
          <Button size="sm" onClick={() => setFramesLocked([frame], false)}>
            {t('inspector.unlock')}
          </Button>
        </div>
      )}
      <PanelBody>
        <PropertyScrubContext.Provider value={boxScrub}>
          <InspectorGroup title={t('inspector.sectionFrame')}>
            <div className="grid grid-cols-2 gap-2">
              <InspectorNumber
                label={t('inspector.width')}
                name="W"
                min={MIN_FRAME_SIZE}
                value={frame.width}
                onCommit={(width) => editBox({ width })}
              />
              <InspectorNumber
                label={t('inspector.height')}
                name="H"
                min={MIN_FRAME_SIZE}
                value={frame.height}
                onCommit={(height) => editBox({ height })}
              />
              <InspectorNumber
                label={t('inspector.xPosition')}
                name="X"
                min={-Infinity}
                value={frame.x}
                onCommit={(x) => editBox({ x })}
              />
              <InspectorNumber
                label={t('inspector.yPosition')}
                name="Y"
                min={-Infinity}
                value={frame.y}
                onCommit={(y) => editBox({ y })}
              />
              {rotated && (
                <div ref={rotationRow} className="col-span-2 flex">
                  <InspectorNumber
                    label={t('inspector.rotation')}
                    name={t('inspector.rotation')}
                    unit="°"
                    min={-Infinity}
                    value={frame.rotation ?? 0}
                    onCommit={(rotation) => editBox({ rotation: normalizeRotation(rotation) ?? 0 })}
                  />
                </div>
              )}
            </div>
            <ToggleChipGroup
              aria-label={t('inspector.deviceWidth')}
              className="mt-2.5 gap-1.5"
              value={device ? String(device.width) : ''}
              onValueChange={(width) => commitMeta({ width: Number(width) })}
            >
              {DEVICES.map(({ width, label }) => (
                <ToggleChipItem
                  key={width}
                  value={String(width)}
                  size="sm"
                  className="h-6 px-[9px] py-0 font-normal max-md:h-10"
                  title={`${width}`}
                >
                  {t(label)}
                </ToggleChipItem>
              ))}
            </ToggleChipGroup>
          </InspectorGroup>
        </PropertyScrubContext.Provider>
        {!frame.htmlDeferred && !standaloneSelector(frame) && <FrameRootStyle frame={frame} canEdit={canEdit} />}
        <InspectorGroup title={t('inspector.codeLinkTitle')}>
          <CodeLinkSection
            key={mainOf ? `component:${mainOf.id}` : `frame:${frame.id}`}
            canvasId={frame.canvasId}
            canEdit={canEdit}
            inSheet={surface === 'inline'}
            target={mainOf ? { kind: 'component', id: mainOf.id, name: mainOf.name } : { kind: 'frame', id: frame.id }}
          />
        </InspectorGroup>
        <FrameQuality frame={frame} canRun={canEdit} />
        {showHtml && (
          <InspectorGroup
            title={t('inspector.tabHtml')}
            action={
              <Button
                variant="bare"
                size="icon-sm"
                className="-mr-1.5 rounded-pill"
                aria-label={t('inspector.hideHtmlEditor')}
                title={t('inspector.hideHtmlEditor')}
                onClick={() => toggleHtml(false)}
              >
                <XIcon className="size-3.5" />
              </Button>
            }
          >
            <Textarea
              ref={textareaRef}
              variant="code"
              className="h-[320px] rounded-control max-md:h-[240px]"
              value={draft}
              spellCheck={false}
              placeholder="<!doctype html>…"
              onChange={(e) => onHtmlChange(e.target.value)}
            />
          </InspectorGroup>
        )}
      </PanelBody>
      {codeOpen && <FrameCodeModal frameId={frame.id} onClose={() => setCodeOpen(false)} />}
      {exportOpen && <FrameExportModal frame={frame} onClose={() => setExportOpen(false)} />}
      {historyOpen && <FrameHistoryModal frame={frame} onClose={() => setHistoryOpen(false)} />}
    </Panel>
  )
}

/** A person's or an agent's first name, all the line beside the status has
 *  room for; the whole name is in its title. */
function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name
}

/** The frame's name, edited in place in the panel header. */
function NameInput({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const t = useT()
  const [draft, setDraft] = useState(value)
  /* a committed or remote value replaces whatever was being typed */
  const [seen, setSeen] = useState(value)
  if (seen !== value) {
    setSeen(value)
    setDraft(value)
  }
  return (
    <Input
      variant="bare"
      inputSize="auto"
      aria-label={t('inspector.frameName')}
      className="h-[26px] min-w-0 flex-1 truncate rounded-tag px-1 text-lead font-medium hover:bg-fill focus:bg-fill focus:shadow-field-focus md:text-lead max-md:min-h-10"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onCommit(draft)}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
    />
  )
}
