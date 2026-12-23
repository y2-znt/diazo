import type { CSSProperties } from 'react'
import { nanoid } from 'nanoid'
import type { Presence } from '../../../shared/types'
import { canvasPages } from '../../../shared/pages'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { api } from '../../lib/api'
import { PRESENT_SHORTCUT_HINT } from '../../lib/keys'
import { savePages } from '../../lib/pageEdits'
import { useT } from '../../lib/i18n'
import { cn } from '@/lib/utils'
import { MainMenu } from '../MainMenu'
import { DiazoMark } from '../Logo'
import { TopBarTitle } from '../TopBar'
import { PeerAvatars, PresenceFace } from '../PeerAvatars'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Tooltip } from '../ui/tooltip'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { ChevronDownIcon, LayersIcon, PlayIcon, PlusIcon } from '../ui/icons'
import { ShortcutLabel } from './EditorBar'

/** A 32px round icon button inside a top island: the glyph at 16px. */
const lineButton =
  'press size-8 rounded-pill p-0 text-ink-2 hover:bg-well hover:text-ink aria-pressed:bg-well aria-pressed:text-ink [&_svg]:size-4'

/** A top island: 40px of glass with the bar's round ends, 4px round its 32px
 *  controls. Docked, the islands are flat inside the solid strip. */
const island = 'pointer-events-auto flex h-10 min-w-0 items-center gap-0.5 rounded-pill p-1'

/**
 * The editor's top line (Abyss): two glass islands over the canvas, 12px in
 * from the top and the sides, so no chrome sits on a frame. The left one
 * holds the Diazo mark (the main menu: home, Settings, every command, help
 * and the shortcuts), the canvas name (click to rename), "/ page" and the
 * Layers toggle; the right one who is here (the agents too), Play and Share.
 * The gap between them is canvas: it pans and selects. A phone keeps the
 * mark, the name and Share; Layers and Present move into "…".
 */
export function EditorTopBar({
  guest,
  readOnly,
  role,
  connected,
  docked,
  hidden,
  me,
  others,
  playFrom,
  playFromFrame,
  onRenameSelf,
  onPlay,
  onShare,
  style,
}: {
  guest: boolean
  readOnly: boolean
  role: string
  connected: boolean
  docked: boolean
  hidden: boolean
  me: { name: string; image?: string; color: string }
  others: Presence[]
  /** the frame Play starts on, if any */
  playFrom: string | null
  /** Play starts on the selected frame rather than the flow's start */
  playFromFrame: boolean
  onRenameSelf: () => void
  onPlay: () => void
  onShare: () => void
  style?: CSSProperties
}) {
  const t = useT()
  const layersOpen = useStore((s) => s.layersOpen)
  const setLayersOpen = useStore((s) => s.setLayersOpen)
  return (
    <header
      data-editor-top=""
      className={cn(
        'pointer-events-none absolute inset-x-0 top-0 z-40 flex items-start justify-between gap-3 p-3 max-md:gap-2 max-md:p-2',
        docked && 'h-14 items-center border-b border-line-soft bg-surface py-0 max-md:py-0',
        hidden && 'hidden',
      )}
      style={style}
    >
      <div data-top-island="left" className={cn(island, !docked && 'glass')}>
        <MainMenu
          guest={guest}
          trigger={
            <Button
              variant="bare"
              className="press size-8 flex-none p-0 text-ink hover:bg-well data-[state=open]:bg-well"
              aria-label={t('actions.mainMenu')}
              title={t('actions.mainMenu')}
            >
              <DiazoMark size={18} tone="color" className="block" />
            </Button>
          }
        />
        <CanvasName readOnly={readOnly} />
        <span aria-hidden className="flex-none px-0.5 text-body text-ink-2 max-sm:hidden">
          /
        </span>
        <PagePicker />
        <Tooltip label={<ShortcutLabel label={t('editor.layersToggle')} keys="L" />} side="bottom">
          <Button
            variant="bare"
            data-layers-toggle=""
            aria-label={t('editor.layersToggle')}
            aria-pressed={layersOpen}
            className={cn(lineButton, 'flex-none max-sm:hidden')}
            onClick={() => setLayersOpen(!layersOpen)}
          >
            <LayersIcon />
          </Button>
        </Tooltip>
        {readOnly && (
          <Badge tone="outline" className="mx-1 flex-none" title={t('canvas.readOnlyBadgeTitle')}>
            {role === 'comment' ? t('canvas.canComment') : t('canvas.viewOnly')}
          </Badge>
        )}
        {!connected && (
          <span role="status" className="mx-1.5 flex-none text-meta text-danger">
            {t('canvas.reconnecting').replace(/^—\s*/, '')}
          </span>
        )}
      </div>
      {/* a guest has neither Share nor a face: on a phone, nothing would be left in it */}
      <div
        data-top-island="right"
        className={cn(island, 'flex-none gap-1', guest && 'max-sm:hidden', !docked && 'glass')}
      >
        <span
          data-presence=""
          className="flex items-center px-1 max-sm:hidden"
          title={others.map((p) => p.name).join(', ') || t('canvas.justYou')}
        >
          {!guest && (
            <Button
              variant="bare"
              className="relative z-[1] size-auto rounded-pill p-0 hover:bg-transparent"
              title={t('canvas.youAre', { name: me.name })}
              aria-label={t('canvas.changeDisplayName')}
              onClick={onRenameSelf}
            >
              <PresenceFace name={me.name} image={me.image} color={me.color} kind="user" size={24} />
            </Button>
          )}
          {others.length > 0 && (
            <span className={cn('flex items-center', !guest && '-ml-[3px]')}>
              <PeerAvatars others={others} />
            </span>
          )}
        </span>
        <Tooltip
          label={
            playFrom
              ? `${playFromFrame ? t('canvas.presentFromFrame') : t('canvas.presentPrototype')} · ${PRESENT_SHORTCUT_HINT}`
              : t('canvas.addFrameToPresent')
          }
          side="bottom"
          align="end"
        >
          <span className="inline-flex max-sm:hidden">
            <Button
              variant="bare"
              aria-label={t('canvas.presentPrototypeLabel')}
              disabled={!playFrom}
              className={lineButton}
              onClick={onPlay}
            >
              <PlayIcon />
            </Button>
          </span>
        </Tooltip>
        {!guest && (
          <Button variant="primary" className="press px-3.5" onClick={onShare}>
            {t('canvas.share')}
          </Button>
        )}
      </div>
    </header>
  )
}

/* The canvas title doubles as its rename field. */
function CanvasName({ readOnly }: { readOnly: boolean }) {
  const canvas = useStore((s) => s.canvas)
  return (
    <TopBarTitle
      editor
      readOnly={readOnly}
      loading={!canvas}
      value={canvas?.name ?? ''}
      onCommit={(name) => {
        if (!canvas) return
        api.renameCanvas(canvas.id, name).catch(console.error)
        useStore.getState().renameCanvasLocal(name)
      }}
    />
  )
}

/** "/ Website ˅": the open page, and a menu of the canvas's pages with "Add
 *  page" at its foot. A long name ends in an ellipsis and shows whole in a
 *  tooltip. Someone who cannot edit a canvas of one page has nothing to pick:
 *  they read the name alone. */
function PagePicker() {
  const pages = useStore((s) => s.canvas?.pages ?? [])
  const activePageId = useStore((s) => s.activePageId)
  const setActivePage = useStore((s) => s.setActivePage)
  const canEdit = useStore(canEditOpenCanvas)
  const t = useT()
  const active = pages.find((page) => page.id === activePageId)
  const name = active?.name ?? ''
  function addPage() {
    const { canvas, pushNotice } = useStore.getState()
    if (!canvas) return
    const id = nanoid(10)
    const current = canvasPages(canvas)
    savePages(canvas, [...current, { id, name: `Page ${current.length + 1}` }], id).catch(() =>
      pushNotice(t('panels.pagesSaveFailed')),
    )
  }
  if (pages.length < 2 && !canEdit)
    return (
      <span title={name} className="min-w-0 max-w-[200px] truncate px-1.5 text-body text-ink-2 max-sm:hidden">
        {name}
      </span>
    )
  return (
    <DropdownMenu>
      <Tooltip label={name} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="bare"
            data-page-picker=""
            className="min-w-0 max-w-[200px] gap-1 px-1.5 font-normal text-ink-2 hover:bg-well hover:text-ink max-sm:hidden"
            aria-label={t('canvas.pagePickerAria', { page: name })}
          >
            <span className="min-w-0 truncate">{name}</span>
            <ChevronDownIcon className="size-3 flex-none" />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent width="md" align="start">
        <DropdownMenuRadioGroup value={activePageId ?? ''} onValueChange={setActivePage}>
          {pages.map((page) => (
            <DropdownMenuRadioItem key={page.id} value={page.id}>
              <span className="min-w-0 flex-1 truncate">{page.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {canEdit && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={addPage}>
              <PlusIcon size="rail" /> {t('panels.pagesAdd')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
