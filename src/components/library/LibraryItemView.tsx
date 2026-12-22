import { useEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { SHARED_EXPAND } from '../../lib/sharedExpand'
import type { LibraryItemDetail, LibraryItemPatch, LibraryItemSummary } from '../../../shared/library'
import { api } from '../../lib/api'
import { navigate } from '../../lib/navigate'
import { useT } from '../../lib/i18n'
import { FailureLine } from '../FailureLine'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { EmptyState } from '../ui/empty-state'
import { Pressable } from '../ui/pressable'
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet'
import { Skeleton } from '../ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs'
import { FlowingMeta } from '../FlowingMeta'
import { ItemDetails, ItemFindings } from './ItemDetails'
import { copyItemId, MAX_LIVE_VARIANTS, VariantCard } from './VariantCard'

const VARIANT_GRID = 'grid grid-cols-[repeat(auto-fill,minmax(min(240px,100%),1fr))] gap-3'

/** Which of `ids` may show a live preview: the first twelve in view (all
 *  in view when the browser cannot tell). */
function useLiveVariants(ids: string[], root: React.RefObject<HTMLElement | null>): Set<string> {
  const [inView, setInView] = useState<Set<string> | null>(null)
  useEffect(() => {
    const el = root.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const seen = new Set<string>()
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.variantId
        if (!id) continue
        if (entry.isIntersecting) seen.add(id)
        else seen.delete(id)
      }
      setInView(new Set(seen))
    })
    for (const card of el.querySelectorAll('[data-variant-id]')) io.observe(card)
    return () => io.disconnect()
  }, [ids, root])
  const candidates = inView ? ids.filter((id) => inView.has(id)) : ids
  return new Set(candidates.slice(0, MAX_LIVE_VARIANTS))
}

/**
 * One item with every variant side by side: its head (id, label, kind,
 * status, source and licence, category), the variants as live previews (at
 * most twelve), its details (editable by curators) and its findings.
 */
export function LibraryItemView({
  libraryId,
  itemId,
  curator,
  onClose,
  renderUse,
}: {
  libraryId: string
  itemId: string
  curator: boolean
  /** a Sheet over the gallery when set; a page otherwise */
  onClose?: () => void
  /** the "Use" control for an item, when the view can insert; `quiet` on a
   *  variant's card, where the item's own control stays the one primary */
  renderUse?: (item: LibraryItemSummary, quiet?: boolean) => ReactNode
}) {
  const t = useT()
  const [detail, setDetail] = useState<LibraryItemDetail | null>(null)
  const [missing, setMissing] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const [promoteFailed, setPromoteFailed] = useState(false)
  const grid = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let stale = false
    api
      .libraryItem(libraryId, itemId)
      .then((d) => {
        if (!stale) setDetail(d)
      })
      .catch(() => {
        if (!stale) setMissing(true)
      })
    return () => {
      stale = true
    }
  }, [libraryId, itemId])

  const variants = detail?.variants ?? []
  const live = useLiveVariants(
    variants.map((v) => v.id),
    grid,
  )

  async function save(patch: LibraryItemPatch) {
    const next = await api.setLibraryItemMeta(libraryId, itemId, patch)
    if (next) setDetail(next)
  }

  function promote(id: string) {
    setPromoteFailed(false)
    void api
      .promoteLibraryItem(libraryId, id)
      .then(() => setCopied(null))
      .then(() => api.libraryItem(libraryId, itemId).then(setDetail))
      .catch(() => setPromoteFailed(true))
  }

  const item = detail?.item
  const body = !item ? (
    missing ? (
      <>
        <SheetTitleOrHeading sheet={!!onClose} className="sr-only">
          {t('library.itemNotFound')}
        </SheetTitleOrHeading>
        <EmptyState className="mt-10" title={t('library.itemNotFound')} description={t('library.notFoundBody')} />
      </>
    ) : (
      <div className="flex flex-col gap-4" aria-busy>
        <SheetTitleOrHeading sheet={!!onClose} className="sr-only">
          {t('library.loading')}
        </SheetTitleOrHeading>
        <Skeleton className="h-16 w-60 max-w-full" />
        <div className={VARIANT_GRID}>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} index={i} shape="tile" aspect="4/3" />
          ))}
        </div>
      </div>
    )
  ) : (
    <div className="flex min-h-0 flex-col gap-4">
      <header className="flex flex-col gap-1.5">
        <SheetTitleOrHeading sheet={!!onClose} className="pr-10 break-words">
          {item.label}
        </SheetTitleOrHeading>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Pressable
            className="max-w-full min-w-0 truncate rounded-tag font-mono text-caption text-ink-3 hover:text-ink"
            aria-label={t('library.copyId')}
            title={item.id}
            onClick={() => copyItemId(item.id, setCopied)}
          >
            {item.id}
          </Pressable>
          {copied && (
            <span role="status" className="max-w-full truncate text-caption text-ok">
              {t('library.copiedId', { id: copied })}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {item.kind && <Badge>{item.kind}</Badge>}
          {item.status !== 'active' && <Badge tone="outline">{t(`library.status_${item.status}`)}</Badge>}
          <FlowingMeta>
            {item.category.split('/').join(' › ')}
            {item.sourceUrl && (
              <a
                className="rounded-tag underline-offset-2 hover:text-ink hover:underline"
                href={item.sourceUrl}
                target="_blank"
                rel="noreferrer"
              >
                {new URL(item.sourceUrl).host}
              </a>
            )}
            {item.license}
          </FlowingMeta>
        </div>
        <div className="mt-1 flex flex-wrap gap-2">
          {renderUse?.(item)}
          <Button size="sm" onClick={() => navigate(`/c/${libraryId}?frame=${item.frameId}`)}>
            {t('library.openInCanvas')}
          </Button>
          {curator && item.mode !== 'component' && (
            <Button size="sm" onClick={() => promote(item.id)}>
              {t('library.promote')}
            </Button>
          )}
        </div>
        {promoteFailed && <FailureLine>{t('library.changeFailed')}</FailureLine>}
      </header>
      <Tabs defaultValue="variants" className="min-h-0">
        <TabsList>
          <TabsTrigger value="variants">{t('library.tabVariants', { count: variants.length })}</TabsTrigger>
          <TabsTrigger value="details">{t('library.tabDetails')}</TabsTrigger>
          <TabsTrigger value="findings">{t('library.tabFindings')}</TabsTrigger>
          <TabsTrigger value="used">{t('library.tabUsed')}</TabsTrigger>
        </TabsList>
        <TabsContent value="variants" forceMount className="mt-3 data-[state=inactive]:hidden">
          <div ref={grid} className={VARIANT_GRID} style={{ viewTransitionName: SHARED_EXPAND }}>
            {(variants.length ? variants : [item]).map((v) => (
              <VariantCard
                key={v.id}
                item={v}
                live={live.has(v.id)}
                scriptedNote={t('library.staticOnceInserted')}
                onCopied={setCopied}
                actions={renderUse?.(v, true)}
              />
            ))}
          </div>
        </TabsContent>
        <TabsContent value="details" className="mt-3">
          <ItemDetails key={item.id} item={item} curator={curator} onSave={save} />
        </TabsContent>
        <TabsContent value="findings" className="mt-3">
          <ItemFindings item={item} />
        </TabsContent>
        <TabsContent value="used" className="mt-3 text-body text-ink-2">
          {t('library.usedCount', { count: item.useCount })}
        </TabsContent>
      </Tabs>
    </div>
  )

  if (!onClose) return <div data-testid="library-item-view">{body}</div>
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        className="w-[min(960px,100vw)] overflow-y-auto p-4 max-sm:rounded-none sm:max-w-none sm:p-5"
      >
        <div data-testid="library-item-view">{body}</div>
      </SheetContent>
    </Sheet>
  )
}

function SheetTitleOrHeading({
  sheet,
  className,
  children,
}: {
  sheet: boolean
  className?: string
  children: ReactNode
}) {
  if (sheet) return <SheetTitle className={className}>{children}</SheetTitle>
  return <h2 className={cn('m-0 text-heading font-medium text-ink', className)}>{children}</h2>
}
