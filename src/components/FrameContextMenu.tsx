import { useRef, useState, type MutableRefObject } from 'react'
import type { Frame } from '../../shared/types'
import { api, errorMessage } from '../lib/api'
import { copyFrames, duplicateFrames, hasFrameClip, pasteFrameAtScreen } from '../lib/frameClipboard'
import { cutWith, writeCanvasClipboard } from '../lib/canvasClipboard'
import { copyFramePng } from '../lib/frameExport'
import { deleteFramesTracked } from '../lib/history'
import { isStackLocked, setFramesHidden, setFramesLocked } from '../lib/layerEdits'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { setFramesApproval } from '../lib/frameApproval'
import { isApproved } from '../../shared/frameStatuses'
import { useFrameSaves } from '../lib/frameSaves'
import { liveFrameUrl } from '../../shared/liveFrame'
import { canRenderLiveFrame, hasLiveSnapshot, reloadLiveFrame, snapshotLiveFrame } from '../lib/liveFrame'
import { openExternal } from '../lib/desktop'
import { MOD_KEY } from '../lib/keys'
import { t as translate, useT } from '../lib/i18n'
import { ContextMenuContent, ContextMenuSeparator } from './ui/context-menu'
import {
  BlendIcon,
  CheckIcon,
  CircleIcon,
  ClipboardIcon,
  ClockIcon,
  CopyIcon,
  EditIcon,
  EyeClosedIcon,
  EyeIcon,
  FrameIcon,
  ImageIcon,
  ImagePlusIcon,
  ImagesIcon,
  LibraryIcon,
  LinkIcon,
  LockIcon,
  LockOpenIcon,
  NewWindowIcon,
  PlusIcon,
  ReloadIcon,
  ScissorsIcon,
  TrashIcon,
  WebIcon,
} from './ui/icons'
import { ContextMenuRow } from './ContextMenuRow'
import { AddToLibraryModal } from './library/AddToLibraryModal'
import { DriftModal } from './DriftModal'
import { FrameExportModal } from './FrameExportModal'
import { FrameHistoryModal } from './FrameHistoryModal'

/** "Set as thumbnail" (or back to the default): shown at once, put back if the save fails. */
async function setThumbnail(frame: Frame, picked: boolean) {
  const s = useStore.getState()
  const before = s.canvas?.thumbnailFrameId ?? null
  const next = picked ? frame.id : null
  s.setThumbnailLocal(next)
  try {
    await api.setCanvasThumbnail(frame.canvasId, next)
  } catch (err) {
    if ((useStore.getState().canvas?.thumbnailFrameId ?? null) === next) useStore.getState().setThumbnailLocal(before)
    s.pushNotice(errorMessage(err, translate('stage.thumbnailFailed')))
  }
}

async function copyImageUrl(frame: Frame) {
  const notify = useStore.getState().pushNotice
  try {
    await navigator.clipboard.writeText(`${location.origin}/i/${frame.id}.png?scale=2`)
    notify(translate('stage.imageUrlCopied'))
  } catch (err) {
    notify(errorMessage(err, translate('stage.copyImageUrlFailed')))
  }
}

/** Right-click menu for a frame. FrameView owns the trigger, and passes the
 *  point the right-click happened at — Paste lands there. */
export function FrameContextMenu({
  frame,
  at,
  onRename,
}: {
  frame: Frame
  at: MutableRefObject<{ x: number; y: number }>
  onRename?: () => void
}) {
  const t = useT()
  const renameRequested = useRef(false)
  /* the frames Export… acts on: this one, or the selection it belongs to */
  const [exportFrames, setExportFrames] = useState<Frame[] | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [driftOpen, setDriftOpen] = useState(false)
  const [addingToLibrary, setAddingToLibrary] = useState<string[] | null>(null)
  const [savingApproval, setSavingApproval] = useState(false)
  /* a right-click inside a multi-selection acts on the whole group */
  const selectedIds = useStore((s) => s.selectedIds)
  /* a view or comment link keeps the items that only read the frame */
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const isThumbnail = useStore((s) => s.canvas?.thumbnailFrameId === frame.id)
  const groupIds = selectedIds.includes(frame.id) ? selectedIds : [frame.id]
  const groupSize = groupIds.length
  const pendingSave = useFrameSaves((s) => groupIds.some((id) => !!s.pending[id]))
  const streaming = useStore((s) => groupIds.some((id) => !!s.streams[id]))
  /* Hide/Show reads as one item: the group shows when every frame in it is hidden */
  const allHidden = useStore((s) => {
    const ids = s.selectedIds.includes(frame.id) ? s.selectedIds : [frame.id]
    return (s.canvas?.frames ?? []).filter((f) => ids.includes(f.id)).every((f) => !!f.hidden)
  })
  function groupFrames(): Frame[] {
    const s = useStore.getState()
    const ids = s.selectedIds.includes(frame.id) ? s.selectedIds : [frame.id]
    return s.canvas?.frames.filter((f) => ids.includes(f.id)) ?? [frame]
  }
  /* Lock reads as one state for the group: it unlocks only once every frame
     in it is locked, otherwise it locks the rest (as ⌘⇧L does) */
  const allLocked = useStore((s) => {
    const ids = s.selectedIds.includes(frame.id) ? s.selectedIds : [frame.id]
    const group = s.canvas?.frames.filter((f) => ids.includes(f.id)) ?? [frame]
    return group.every((f) => f.locked)
  })
  function deleteFrames(frames: Frame[]) {
    /* locked frames stay, as they do on ⌫; the lock is read now, not when the menu opened */
    const ids = new Set(frames.map((f) => f.id))
    deleteFramesTracked(useStore.getState().canvas?.frames.filter((f) => ids.has(f.id) && !f.locked) ?? [])
  }
  const allReady = useStore((s) => {
    const ids = s.selectedIds.includes(frame.id) ? s.selectedIds : [frame.id]
    const group = s.canvas?.frames.filter((f) => ids.includes(f.id)) ?? [frame]
    return group.every((f) => isApproved(f.approval))
  })
  async function changeApproval() {
    setSavingApproval(true)
    try {
      await setFramesApproval(groupFrames(), allReady ? 'draft' : 'ready_for_dev')
    } finally {
      setSavingApproval(false)
    }
  }
  const liveUrl = liveFrameUrl(frame.html)
  const [snapshotBusy, setSnapshotBusy] = useState(false)
  async function snapshotLive() {
    setSnapshotBusy(true)
    const notify = useStore.getState().pushNotice
    try {
      const snap = await snapshotLiveFrame(frame)
      notify(t('stage.liveSnapshotDone', { name: snap.name }))
    } catch (err) {
      notify(errorMessage(err, t('stage.liveSnapshotFailed')))
    } finally {
      setSnapshotBusy(false)
    }
  }
  const many = groupSize > 1
  /* why a row cannot run; false when it can */
  const locked = allLocked && t(many ? 'stage.menuFramesLocked' : 'stage.menuFrameLocked')
  const noRename = frame.locked ? t('stage.menuFrameLocked') : isStackLocked(frame) && t('stage.menuElementLocked')
  const noSignOff =
    (savingApproval && t('stage.menuStatusSaving')) ||
    (!allReady && ((streaming && t('stage.menuStillDrawing')) || (pendingSave && t('stage.menuChangesSaving'))))
  const noLive = !canRenderLiveFrame() && t('stage.menuLiveDesktopOnly')
  return (
    <>
      <ContextMenuContent
        onCloseAutoFocus={(event) => {
          // Mount the editor after the menu releases focus, so it stays focused.
          if (renameRequested.current) {
            event.preventDefault()
            renameRequested.current = false
            onRename?.()
          }
          // The export dialog owns focus once the menu closes.
          if (exportFrames || historyOpen || addingToLibrary) event.preventDefault()
        }}
      >
        <ContextMenuRow
          icon={<CopyIcon />}
          label={many ? t('stage.copyFrames', { count: groupSize }) : t('common.copy')}
          keys={`${MOD_KEY}C`}
          onSelect={() => {
            const frames = groupFrames()
            if (frames.length) writeCanvasClipboard(() => copyFrames(frames))
          }}
        />
        {!readOnly && (
          <>
            <ContextMenuRow
              icon={<ScissorsIcon />}
              label={many ? t('stage.cutFrames', { count: groupSize }) : t('common.cut')}
              keys={`${MOD_KEY}X`}
              blocked={locked}
              onSelect={() => {
                const frames = groupFrames()
                if (frames.length)
                  cutWith(
                    () => copyFrames(frames),
                    () => deleteFrames(frames),
                  )
              }}
            />
            <ContextMenuRow
              icon={<ClipboardIcon />}
              label={t('stage.paste')}
              keys={`${MOD_KEY}V`}
              blocked={!hasFrameClip() && t('stage.menuNoFrameToPaste')}
              onSelect={() => pasteFrameAtScreen(frame.canvasId, at.current.x, at.current.y)}
            />
            {onRename && (
              <ContextMenuRow
                icon={<EditIcon />}
                label={t('panels.layersRename')}
                blocked={noRename}
                onSelect={() => (renameRequested.current = true)}
              />
            )}
            <ContextMenuRow
              icon={<PlusIcon />}
              label={many ? t('stage.duplicateFrames', { count: groupSize }) : t('stage.duplicate')}
              keys={`${MOD_KEY}D`}
              onSelect={() => duplicateFrames(groupFrames())}
            />
            <ContextMenuRow
              icon={allHidden ? <EyeIcon /> : <EyeClosedIcon />}
              label={
                many
                  ? t(allHidden ? 'stage.showFrames' : 'stage.hideFrames', { count: groupSize })
                  : t(allHidden ? 'stage.show' : 'stage.hide')
              }
              keys={`${MOD_KEY}⇧H`}
              onSelect={() => setFramesHidden(groupFrames(), !allHidden)}
            />
            <ContextMenuSeparator />
            <ContextMenuRow
              icon={<LibraryIcon />}
              label={t('library.addToLibrary')}
              onSelect={() => setAddingToLibrary(groupFrames().map((f) => f.id))}
            />
            {!many && (
              <ContextMenuRow
                icon={<ImagePlusIcon />}
                label={isThumbnail ? t('stage.removeThumbnail') : t('stage.setAsThumbnail')}
                onSelect={() => void setThumbnail(frame, !isThumbnail)}
              />
            )}
            <ContextMenuRow
              icon={allReady ? <CircleIcon /> : <CheckIcon />}
              label={
                many
                  ? t(allReady ? 'stage.moveFramesToDraft' : 'stage.markFramesReady', { count: groupSize })
                  : t(allReady ? 'stage.moveToDraft' : 'stage.markReadyForDev')
              }
              blocked={noSignOff}
              onSelect={() => void changeApproval()}
            />
          </>
        )}
        <ContextMenuSeparator />
        <ContextMenuRow
          icon={<LinkIcon />}
          label={t('stage.copyLink')}
          onSelect={() => navigator.clipboard.writeText(`${location.origin}/c/${frame.canvasId}?frame=${frame.id}`)}
        />
        <ContextMenuRow icon={<WebIcon />} label={t('stage.copyImageUrl')} onSelect={() => void copyImageUrl(frame)} />
        <ContextMenuRow icon={<ImageIcon />} label={t('stage.copyAsPng')} onSelect={() => void copyFramePng(frame)} />
        <ContextMenuRow
          icon={<ImagesIcon />}
          label={t('stage.exportEllipsis')}
          onSelect={() => setExportFrames(groupFrames())}
        />
        {liveUrl && (
          <>
            <ContextMenuSeparator />
            <ContextMenuRow
              icon={<ReloadIcon />}
              label={t('stage.liveReload')}
              blocked={noLive}
              onSelect={() => reloadLiveFrame(frame.id)}
            />
            {hasLiveSnapshot() && (
              <ContextMenuRow
                icon={<FrameIcon />}
                label={snapshotBusy ? t('stage.liveSnapshotting') : t('stage.liveSnapshot')}
                blocked={noLive || (snapshotBusy && t('stage.menuSnapshotting'))}
                onSelect={() => void snapshotLive()}
              />
            )}
            <ContextMenuRow
              icon={<NewWindowIcon />}
              label={t('stage.liveOpenBrowser')}
              onSelect={() => (openExternal(liveUrl) ? undefined : window.open(liveUrl, '_blank'))}
            />
          </>
        )}
        <ContextMenuSeparator />
        <ContextMenuRow icon={<ClockIcon />} label={t('stage.versionHistory')} onSelect={() => setHistoryOpen(true)} />
        {!readOnly && (
          <>
            <ContextMenuRow
              icon={<BlendIcon />}
              label={t('stage.compareWithUrl')}
              onSelect={() => setDriftOpen(true)}
            />
            <ContextMenuRow
              icon={allLocked ? <LockOpenIcon /> : <LockIcon />}
              label={
                many
                  ? t(allLocked ? 'stage.unlockFrames' : 'stage.lockFrames', { count: groupSize })
                  : t(allLocked ? 'stage.unlock' : 'stage.lock')
              }
              keys={`${MOD_KEY}⇧L`}
              onSelect={() => setFramesLocked(groupFrames(), !allLocked)}
            />
            <ContextMenuSeparator />
            <ContextMenuRow
              icon={<TrashIcon />}
              label={many ? t('stage.deleteFrames', { count: groupSize }) : t('stage.deleteFrame')}
              keys="⌫"
              tone="danger"
              blocked={locked}
              onSelect={() => deleteFrames(groupFrames())}
            />
          </>
        )}
      </ContextMenuContent>
      {exportFrames && (
        <FrameExportModal frame={frame} groupFrames={exportFrames} onClose={() => setExportFrames(null)} />
      )}
      {historyOpen && <FrameHistoryModal frame={frame} onClose={() => setHistoryOpen(false)} />}
      {driftOpen && <DriftModal frame={frame} onClose={() => setDriftOpen(false)} />}
      {addingToLibrary && (
        <AddToLibraryModal
          frameIds={addingToLibrary}
          onClose={() => setAddingToLibrary(null)}
          onAdded={(count) => useStore.getState().pushNotice(t('library.added', { count }))}
        />
      )}
    </>
  )
}
