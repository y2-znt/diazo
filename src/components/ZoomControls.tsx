import { useState, type RefObject } from 'react'
import { useStore } from '../lib/store'
import { useIsMobile } from '../hooks/use-mobile'
import { ALT_KEY, MOD_KEY } from '../lib/keys'
import { parseZoomPercent } from '../lib/viewOptions'
import { cn } from '../lib/utils'
import { MenuHint } from './ui/menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'
import { ToolbarButton } from './ui/toolbar'
import { Input } from './ui/input'
import { useT } from '../lib/i18n'

/* The zoom level, quiet text in the bottom right corner of the open canvas.
   It is the trigger of a menu with a field to type a level, the steps in and
   out, the preset zooms, the fits and what the canvas draws over the
   frames. The Stage writes the percentage into `labelRef` straight
   from its viewport subscription, so pan/zoom never re-renders this. */
export function ZoomControls({
  labelRef,
  hidden,
  onZoomIn,
  onZoomOut,
  onZoomTo,
  onFit,
  onFitSelection,
}: {
  labelRef: RefObject<HTMLSpanElement | null>
  /** ⌘. has hidden the chrome: display:none, so the label ref stays mounted */
  hidden: boolean
  onZoomIn: () => void
  onZoomOut: () => void
  onZoomTo: (zoom: number) => void
  onFit: () => void
  onFitSelection: () => void
}) {
  const t = useT()
  const isMobile = useIsMobile()
  const hasSelection = useStore((s) => s.selectedIds.length > 0)
  const rulers = useStore((s) => s.rulers)
  const toggleRulers = useStore((s) => s.toggleRulers)
  const viewOptions = useStore((s) => s.viewOptions)
  const toggleViewOption = useStore((s) => s.toggleViewOption)
  const [open, setOpen] = useState(false)
  /* the typed level, seeded with the current one each time the menu opens */
  const [draft, setDraft] = useState('')
  function onOpenChange(next: boolean) {
    if (next) setDraft(`${Math.round(useStore.getState().viewport.zoom * 100)}%`)
    setOpen(next)
  }
  function applyDraft() {
    const zoom = parseZoomPercent(draft)
    if (zoom === null) return
    onZoomTo(zoom)
    setOpen(false)
  }
  /* phones have no room for shortcut hints, and no keyboard to use them */
  const hint = (keys: string) => !isMobile && <MenuHint>{keys}</MenuHint>

  return (
    <div
      data-zoom-controls=""
      className={cn(
        /* quiet text in the bottom right corner, level with the bar's middle:
           above the Motion timeline while it is open (--chrome-bottom), under
           the floating Inspector, which stops above the bar, and beside the
           docked one (--zoom-right), all set by the page. A phone has no room
           beside the bar, so there it sits 8px above the bar's right end, and
           the run cards leave it room (RunCardStack). */
        'absolute z-[35] transition-[right,bottom] duration-slow ease-abyss',
        isMobile
          ? 'right-3 bottom-[calc(60px+env(safe-area-inset-bottom))]'
          : 'right-[calc(var(--zoom-right,0px)+14px)] bottom-[calc(var(--chrome-bottom,0px)+24px)]',
        hidden && 'hidden',
      )}
    >
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>
          <ToolbarButton
            aria-label={t('canvas.zoomLevel')}
            /* the figure alone on the ground's own colour: the pill cannot be seen
               over the canvas and keeps the figure readable where a frame passes
               under it; the glass comes with the pointer */
            className="h-7 min-h-0 w-auto rounded-pill bg-ground/95 px-2.5 font-mono text-caption text-ink-3 tabular-nums hover:glass hover:text-ink focus-visible:glass sm:h-7 sm:w-auto sm:px-2.5 data-[state=open]:glass data-[state=open]:text-ink"
          >
            <span ref={labelRef}>100%</span>
          </ToolbarButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end" width="md">
          <div className="p-1.5">
            <Input
              variant="mono"
              inputSize="sm"
              aria-label={t('canvas.zoomLevel')}
              value={draft}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                /* the menu's own keys (typeahead, arrows) stay out of the
                   field; Esc still closes the menu */
                if (e.key !== 'Escape') e.stopPropagation()
                if (e.key === 'Enter') applyDraft()
              }}
            />
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onZoomIn}>
            {t('canvas.zoomIn')}
            {hint(`${MOD_KEY}+`)}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onZoomOut}>
            {t('canvas.zoomOut')}
            {hint(`${MOD_KEY}−`)}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onFit}>
            {t('canvas.zoomToFit')}
            {hint('⇧1')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!hasSelection} onSelect={onFitSelection}>
            {t('canvas.zoomToSelection')}
            {hint('⇧2')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onZoomTo(0.5)}>{t('canvas.zoomTo', { percent: 50 })}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onZoomTo(1)}>
            {t('canvas.zoomTo', { percent: 100 })}
            {hint(`${MOD_KEY}0`)}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onZoomTo(2)}>{t('canvas.zoomTo', { percent: 200 })}</DropdownMenuItem>
          {/* phones show no rulers, so there is nothing to toggle there */}
          {!isMobile && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={toggleRulers}>
                {rulers ? t('canvas.hideRulers') : t('canvas.showRulers')}
                {hint('⇧R')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => toggleViewOption('pixelGrid')}>
                {viewOptions.pixelGrid ? t('canvas.hidePixelGrid') : t('canvas.showPixelGrid')}
                {hint("⇧'")}
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => toggleViewOption('cursors')}>
            {viewOptions.cursors ? t('canvas.hideCursors') : t('canvas.showCursors')}
            {hint(`${MOD_KEY}${ALT_KEY}\\`)}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => toggleViewOption('comments')}>
            {viewOptions.comments ? t('canvas.hideComments') : t('canvas.showComments')}
            {hint('⇧C')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
