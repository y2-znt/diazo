import { useRef, useState } from 'react'
import type { Frame } from '../../shared/types'
import { copyElementLink } from '../lib/elementLink'
import { copyElementPng, type ElementTarget } from '../lib/frameExport'
import { useExportSettings } from '../lib/exportSettings'
import { copyPicked, hasElementClip, pasteLayer } from '../lib/elementClipboard'
import { cutWith, writeCanvasClipboard } from '../lib/canvasClipboard'
import { hasFrameClip, pasteFrameCentered } from '../lib/frameClipboard'
import { deleteLayer, duplicateLayer, setLayerHidden, setLayerLocked, shiftLayer } from '../lib/layerEdits'
import { buildLayerTree, elementHtml, findLayer, isElementHidden, isElementLocked, layerName } from '../lib/layers'
import { MOD_KEY } from '../lib/keys'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { useT } from '../lib/i18n'
import { changeInstance, componentContextOf, goToMain, promptMakeComponent } from '../lib/components'
import { ContextMenuContent, ContextMenuSeparator } from './ui/context-menu'
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ClipboardIcon,
  CodeIcon,
  ComponentIcon,
  CopyIcon,
  EditIcon,
  EyeClosedIcon,
  EyeIcon,
  HotspotIcon,
  ImageIcon,
  ImagesIcon,
  LinkIcon,
  LockIcon,
  LockOpenIcon,
  PlusIcon,
  ScissorsIcon,
  TargetIcon,
  TrashIcon,
  UndoStepIcon,
  UnlinkIcon,
} from './ui/icons'
import { ContextMenuRow } from './ContextMenuRow'
import { FrameExportModal } from './FrameExportModal'

/** What the live document said about a right-clicked element; a Layers row
 *  has none, its selector comes from the saved HTML itself. */
export interface LiveHit {
  snippet: string
  elementId?: string
}

/** The element as an export names it: by the Layers panel's name for it. */
function exportTarget(frame: Frame, selector: string): ElementTarget {
  const node = findLayer(buildLayerTree(frame.html), selector)
  return { selector, name: node ? layerName(node) : 'element' }
}

/** Shared by a layer row and the element under a canvas right-click. */
type ElementMenuProps = { frame: Frame; selector: string | null; hit?: LiveHit; onRename?: () => void }

/** The items also ask for the export dialog, which outlives the menu. */
type ElementItemsProps = ElementMenuProps & { onExport: (target: ElementTarget) => void }

export function ElementContextMenu({ frame, selector, hit, onRename }: ElementMenuProps) {
  const renameRequested = useRef(false)
  const [exporting, setExporting] = useState<ElementTarget | null>(null)
  return (
    <>
      <ContextMenuContent
        onCloseAutoFocus={(event) => {
          // The export dialog owns focus once the menu closes.
          if (exporting) return event.preventDefault()
          if (!renameRequested.current) return
          event.preventDefault()
          renameRequested.current = false
          onRename?.()
        }}
      >
        <ElementMenuItems
          frame={frame}
          selector={selector}
          hit={hit}
          onExport={setExporting}
          onRename={
            onRename
              ? () => {
                  renameRequested.current = true
                }
              : undefined
          }
        />
      </ContextMenuContent>
      {exporting && <FrameExportModal frame={frame} element={exporting} onClose={() => setExporting(null)} />}
    </>
  )
}

/** Radix mounts these children only while the menu is open. Closed layer
 *  rows must not parse their frame HTML just to render a dormant menu. */
function ElementMenuItems({ frame, selector, hit, onRename, onExport }: ElementItemsProps) {
  const hidden = selector ? isElementHidden(frame.html, selector) : null
  const exists = hidden !== null
  const ownLock = selector ? isElementLocked(frame.html, selector, true) : false
  const locked = !!frame.locked || (selector ? isElementLocked(frame.html, selector) : false)
  const t = useT()
  const component = selector
    ? componentContextOf(frame.html, selector, useStore.getState().canvas?.components ?? [])
    : null
  const { scale } = useExportSettings()
  /* a copied standalone shape is a frame on the clipboard: its paste lands
     a second element on the canvas, as ⌘V does, not a layer in this frame */
  const frameClip = hasFrameClip()
  const canEdit = useStore(canEditOpenCanvas)
  /* why a row cannot run, most telling reason first; false when it can */
  const frameLocked = !!frame.locked && t('stage.menuFrameLocked')
  const elementLocked = frameLocked || (locked && t('stage.menuElementLocked'))
  const missing = !exists && t('stage.menuNoElement')
  const noPaste =
    !frameClip && (elementLocked || (!hasElementClip() ? t('stage.menuNothingToPaste') : !!selector && missing))
  return (
    <>
      <ContextMenuRow
        icon={<CopyIcon />}
        label={t('common.copy')}
        keys={`${MOD_KEY}C`}
        blocked={missing}
        onSelect={() => {
          if (selector) writeCanvasClipboard(() => copyPicked(frame, [selector]))
        }}
      />
      <ContextMenuRow
        icon={<ScissorsIcon />}
        label={t('common.cut')}
        keys={`${MOD_KEY}X`}
        blocked={(!canEdit && t('canvas.readOnlyViewBanner')) || missing || elementLocked}
        onSelect={() => {
          if (!selector) return
          /* the clipboard answers later; a frame edited meanwhile is not saved over */
          const live = () => useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
          cutWith(
            () => live()?.html === frame.html && copyPicked(frame, [selector]),
            () => deleteLayer(frame, selector),
          )
        }}
      />
      <ContextMenuRow
        icon={<ClipboardIcon />}
        label={t('stage.paste')}
        keys={`${MOD_KEY}V`}
        blocked={noPaste}
        onSelect={() => {
          if (frameClip) pasteFrameCentered(frame.canvasId)
          else pasteLayer(frame, selector)
        }}
      />
      {selector && exists && (
        <>
          {onRename && (
            <ContextMenuRow
              icon={<EditIcon />}
              label={t('panels.layersRename')}
              blocked={elementLocked}
              onSelect={onRename}
            />
          )}
          <ContextMenuRow
            icon={<PlusIcon />}
            label={t('stage.duplicate')}
            keys={`${MOD_KEY}D`}
            blocked={elementLocked}
            onSelect={() => duplicateLayer(frame, selector)}
          />
          <ContextMenuRow
            icon={hidden ? <EyeIcon /> : <EyeClosedIcon />}
            label={hidden ? t('stage.show') : t('stage.hide')}
            keys={`${MOD_KEY}⇧H`}
            blocked={frameLocked}
            onSelect={() => setLayerHidden(frame, selector, !hidden)}
          />
          <ContextMenuSeparator />
          {!component && (
            <ContextMenuRow
              icon={<ComponentIcon />}
              label={t('components.create')}
              keys={`${MOD_KEY}⌥K`}
              blocked={elementLocked}
              onSelect={() => promptMakeComponent(frame, selector)}
            />
          )}
          {component && (
            <ContextMenuRow
              icon={<TargetIcon />}
              label={t('components.goToMainComponent')}
              onSelect={() => goToMain(component.def)}
            />
          )}
          {component?.kind === 'instance' && (
            <>
              {component.part && component.overriddenParts.includes(component.part) && (
                <ContextMenuRow
                  icon={<UndoStepIcon />}
                  label={t('components.resetElement')}
                  blocked={elementLocked}
                  onSelect={() =>
                    void changeInstance(frame, { instanceId: component.instanceId, reset: [component.part!] })
                  }
                />
              )}
              <ContextMenuRow
                icon={<UndoStepIcon />}
                label={t('components.resetOverrides')}
                blocked={elementLocked}
                onSelect={() => void changeInstance(frame, { instanceId: component.instanceId, reset: true })}
              />
              <ContextMenuRow
                icon={<UnlinkIcon />}
                label={t('components.detachInstance')}
                blocked={elementLocked}
                onSelect={() => void changeInstance(frame, { instanceId: component.instanceId, detach: true })}
              />
            </>
          )}
          <ContextMenuSeparator />
          <ContextMenuRow
            icon={<CodeIcon />}
            label={t('stage.copyHtml')}
            onSelect={() => {
              const html = elementHtml(frame.html, selector)
              if (html) navigator.clipboard.writeText(html).catch(console.error)
            }}
          />
          <ContextMenuRow
            icon={<HotspotIcon />}
            label={t('stage.copySelector')}
            onSelect={() => navigator.clipboard.writeText(selector).catch(console.error)}
          />
          <ContextMenuRow
            icon={<LinkIcon />}
            label={t('stage.copyLinkToElement')}
            onSelect={() => void copyElementLink(frame, { selector, ...hit })}
          />
          <ContextMenuRow
            icon={<ImageIcon />}
            label={t('stage.copyAsPng')}
            onSelect={() => void copyElementPng(frame, exportTarget(frame, selector), scale)}
          />
          <ContextMenuRow
            icon={<ImagesIcon />}
            label={t('stage.exportEllipsis')}
            onSelect={() => onExport(exportTarget(frame, selector))}
          />
          <ContextMenuSeparator />
          <ContextMenuRow
            icon={<ChevronUpIcon />}
            label={t('stage.moveUp')}
            keys="⌥↑"
            blocked={elementLocked}
            onSelect={() => shiftLayer(frame, selector, -1)}
          />
          <ContextMenuRow
            icon={<ChevronDownIcon />}
            label={t('stage.moveDown')}
            keys="⌥↓"
            blocked={elementLocked}
            onSelect={() => shiftLayer(frame, selector, 1)}
          />
          <ContextMenuRow
            icon={ownLock ? <LockOpenIcon /> : <LockIcon />}
            label={ownLock ? t('stage.unlock') : t('stage.lock')}
            keys={`${MOD_KEY}⇧L`}
            blocked={frameLocked}
            onSelect={() => setLayerLocked(frame, selector, !ownLock)}
          />
          <ContextMenuSeparator />
          <ContextMenuRow
            icon={<TrashIcon />}
            label={t('stage.deleteElement')}
            keys="⌫"
            tone="danger"
            blocked={elementLocked}
            onSelect={() => deleteLayer(frame, selector)}
          />
        </>
      )}
    </>
  )
}
