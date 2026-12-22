import { useEffect, useState } from 'react'
import type { LibraryListEntry, LibrarySearchHit, LibrarySearchResult } from '../../../shared/library'
import { api } from '../../lib/api'
import { focusOfItem, isInsertable } from '../../lib/findLibrary'
import { insertLibraryItem, insertTarget, type InsertTarget } from '../../lib/findInsert'
import { useInsertedBox } from '../../lib/insertedBox'
import { navigate } from '../../lib/navigate'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { FailureLine } from '../FailureLine'
import { PanelBody } from '../ui/panel'
import { Pressable } from '../ui/pressable'
import { SearchField } from '../ui/search-field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Skeleton } from '../ui/skeleton'
import { ToggleChipGroup, ToggleChipItem } from '../ui/toggle-chip'
import { useFindDrag } from '../FindDrag'
import { ItemThumb } from './ItemThumb'

/** The library the panel shows, per browser. */
export const PANEL_STORAGE_KEY = 'doop:library-panel'

function readPick(): string | null {
  try {
    return localStorage.getItem(PANEL_STORAGE_KEY)
  } catch {
    return null
  }
}

function savePick(id: string) {
  try {
    localStorage.setItem(PANEL_STORAGE_KEY, id)
  } catch {
    /* private mode: the pick lasts the session */
  }
}

/**
 * The Layers panel's Library tab: pull from a library without leaving the
 * canvas. A library, a search, the top categories, and a two-column grid of
 * images (no iframe). Click inserts into the selected frame, a drag drops
 * between elements, ⇧ click opens the item.
 */
export function LibraryPanel() {
  const t = useT()
  const canEdit = useStore((s) => canEditOpenCanvas(s))
  const [libraries, setLibraries] = useState<LibraryListEntry[] | null>(null)
  const [picked, setPicked] = useState<string | null>(readPick)
  const [q, setQ] = useState('')
  const [category, setCategory] = useState('')
  const [result, setResult] = useState<LibrarySearchResult | null>(null)
  /* what did not load: the list of libraries, or the items of this one */
  const [failed, setFailed] = useState<'libraries' | 'items' | null>(null)
  const [attempt, setAttempt] = useState(0)
  const drag = useFindDrag()

  useEffect(() => {
    api
      .listLibraries()
      .then((r) => {
        setLibraries(r.libraries)
        setFailed((now) => (now === 'libraries' ? null : now))
      })
      .catch(() => setFailed('libraries'))
  }, [attempt])

  const libraryId = picked && libraries?.some((l) => l.id === picked) ? picked : (libraries?.[0]?.id ?? null)

  useEffect(() => {
    if (!libraryId) return
    let stale = false
    const timer = window.setTimeout(() => {
      api
        .libraryItems(libraryId, { q, ...(category ? { category: [category] } : {}), limit: 40 })
        .then((r) => {
          if (stale) return
          setResult(r)
          setFailed(null)
        })
        .catch(() => {
          if (stale) return
          setResult(null)
          setFailed('items')
        })
    }, 150)
    return () => {
      stale = true
      window.clearTimeout(timer)
    }
  }, [libraryId, q, category, attempt])

  async function insert(hit: LibrarySearchHit, target: InsertTarget) {
    const notice = useStore.getState().pushNotice
    const done = await insertLibraryItem({
      sourceFrameId: hit.item.frameId,
      focus: focusOfItem(hit.item),
      ref: hit.item.id,
      target,
      libraryId: hit.libraryId,
      rev: hit.item.rev,
    }).catch(() => null)
    if (!done) return notice(t('actions.findInsertFailed', { ref: hit.item.id }))
    notice(t('actions.findInserted', { ref: done.ref, frame: target.frame.name }))
    useInsertedBox.getState().open(done)
  }

  function open(hit: LibrarySearchHit) {
    const s = useStore.getState()
    const params = new URLSearchParams()
    if (s.canvas?.id) params.set('from', s.canvas.id)
    if (s.selectedId) params.set('frame', s.selectedId)
    navigate(`/l/${hit.libraryId}/i/${encodeURIComponent(hit.item.id)}?${params}`)
  }

  const retry = () => setAttempt((n) => n + 1)
  if (failed === 'libraries') {
    return (
      <PanelBody className="px-3.5 py-2" data-testid="library-panel">
        <FailureLine onRetry={retry}>{t('library.listFailed')}</FailureLine>
      </PanelBody>
    )
  }
  if (libraries && !libraries.length) {
    return (
      <PanelBody className="px-2">
        <p className="m-0 px-3 py-6 text-center text-label text-ink-3">{t('library.noLibrary')}</p>
      </PanelBody>
    )
  }
  const narrowed = !!q.trim() || !!category
  return (
    <PanelBody className="flex flex-col gap-2 px-2 pb-3 [&>*]:flex-none" data-testid="library-panel">
      <Select
        value={libraryId ?? ''}
        onValueChange={(id) => {
          setPicked(id)
          savePick(id)
          setCategory('')
          setResult(null)
        }}
      >
        <SelectTrigger size="sm" className="w-full max-md:h-10" aria-label={t('library.panelLibrary')}>
          <SelectValue placeholder={t('library.panelLibrary')} />
        </SelectTrigger>
        <SelectContent>
          {(libraries ?? []).map((l) => (
            <SelectItem key={l.id} value={l.id}>
              {l.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <SearchField
        className="max-md:h-10"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={t('library.searchPlaceholder')}
        aria-label={t('library.searchPlaceholder')}
      />
      {(result?.facets.category.length ?? 0) > 1 && (
        <ToggleChipGroup
          className="gap-1"
          aria-label={t('library.categories')}
          value={category || 'all'}
          onValueChange={(next) => setCategory(next === 'all' ? '' : next)}
        >
          <ToggleChipItem size="sm" value="all">
            {t('library.allCategories')}
          </ToggleChipItem>
          {result!.facets.category.slice(0, 8).map((c) => (
            <ToggleChipItem key={c.value} size="sm" value={c.value} title={c.label} className="max-w-full">
              <span className="truncate">{c.label}</span>
            </ToggleChipItem>
          ))}
        </ToggleChipGroup>
      )}
      {failed === 'items' && (
        <FailureLine className="px-1.5 py-1" onRetry={retry}>
          {t('library.itemsFailed')}
        </FailureLine>
      )}
      {result && !result.hits.length && (
        <p className="m-0 px-3 py-6 text-center text-label text-ink-3">
          {narrowed ? t('library.panelNoMatch') : t('library.galleryEmptyTitle')}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2" aria-busy={(!result && !failed) || undefined}>
        {!result && !failed && [0, 1, 2, 3].map((i) => <Skeleton key={i} index={i} className="h-28 rounded-row" />)}
        {(result?.hits ?? []).map((hit) => (
          <Pressable
            key={hit.item.id}
            data-item-id={hit.item.id}
            title={hit.item.id}
            className="flex min-w-0 flex-col overflow-hidden rounded-row bg-fill text-left shadow-ring transition-colors duration-fast hover:bg-fill-2 hover:duration-instant"
            onPointerDown={(e) => {
              if (!canEdit || !isInsertable(hit.item)) return
              drag.start(e, hit.item.id, hit.item.frameId, (target) => void insert(hit, target))
            }}
            onClick={(e) => {
              if (drag.swallowClick()) return
              if (e.shiftKey) return open(hit)
              const target =
                canEdit && isInsertable(hit.item) ? insertTarget(useStore.getState(), hit.item.frameId) : null
              if (target) void insert(hit, target)
              else open(hit)
            }}
          >
            <span className="block aspect-[4/3] overflow-hidden">
              <ItemThumb item={hit.item} />
            </span>
            <span className="truncate border-t border-line-soft px-2 py-1.5 text-caption text-ink-2">
              {hit.item.label || hit.item.id}
            </span>
          </Pressable>
        ))}
      </div>
      {drag.overlay}
    </PanelBody>
  )
}
