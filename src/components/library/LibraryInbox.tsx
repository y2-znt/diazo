import { useCallback, useEffect, useState } from 'react'
import type { ItemSuggestion, LibraryItemSummary, RuleFinding } from '../../../shared/library'
import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { FailureLine } from '../FailureLine'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { EmptyState } from '../ui/empty-state'
import { SelectionBar, SelectionBarAction } from '../ui/selection-bar'
import { Skeleton } from '../ui/skeleton'
import { ItemThumb } from './ItemThumb'

type InboxItem = LibraryItemSummary & { findings: RuleFinding[]; suggested?: ItemSuggestion }

/**
 * What the rules flagged, in one place: drafts and items with findings,
 * each with why. Accept, Hide or re-run the rules on a selection; a
 * duplicate shows both images and "Keep this one" hides the other.
 */
export function LibraryInbox({ libraryId, onChanged }: { libraryId: string; onChanged?: () => void }) {
  const t = useT()
  const [items, setItems] = useState<InboxItem[] | null>(null)
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  /* the list did not load, or a change to it did not save */
  const [failed, setFailed] = useState<'load' | 'save' | null>(null)

  const load = useCallback(() => {
    api
      .libraryInbox(libraryId)
      .then((r) => {
        setItems(r.items)
        setFailed(null)
      })
      .catch(() => setFailed('load'))
  }, [libraryId])
  useEffect(load, [load])

  /** One change at a time: the list follows once the server took it. */
  async function change(request: () => Promise<unknown>, after: () => void) {
    setBusy(true)
    setFailed(null)
    try {
      await request()
      after()
    } catch {
      setFailed('save')
    } finally {
      setBusy(false)
    }
  }

  function setStatus(ids: string[], status: 'active' | 'hidden') {
    return change(
      () => api.setLibraryItemsStatus(libraryId, ids, status),
      () => {
        setItems((list) => (list ?? []).filter((i) => !ids.includes(i.id)))
        setPicked(new Set())
        onChanged?.()
      },
    )
  }

  function settle(id: string, accept: boolean) {
    return change(
      () => api.settleLibrarySuggestion(libraryId, id, accept),
      () => {
        setItems((list) =>
          (list ?? []).flatMap((i) => {
            if (i.id !== id) return [i]
            const rest = { ...i, suggested: undefined }
            return i.status === 'draft' || i.findings.length ? [rest] : []
          }),
        )
        onChanged?.()
      },
    )
  }

  function pick(id: string, on: boolean) {
    setPicked((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  if (failed === 'load') return <FailureLine onRetry={load}>{t('library.inboxFailed')}</FailureLine>
  if (!items) {
    return (
      <div className="flex flex-col gap-2" aria-label={t('library.loading')} aria-busy>
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} index={i} className="h-22 rounded-card" />
        ))}
      </div>
    )
  }
  if (!items.length) {
    return <EmptyState title={t('library.inboxEmpty')} description={t('library.inboxEmptyBody')} />
  }
  const byId = new Map(items.map((i) => [i.id, i]))
  return (
    <div className="flex flex-col gap-2" data-testid="library-inbox">
      <SelectionBar
        className="flex-wrap gap-y-1 pb-1"
        count={picked.size}
        total={items.length}
        actions={
          <>
            <SelectionBarAction disabled={busy || !picked.size} onClick={() => void setStatus([...picked], 'active')}>
              {t('library.accept')}
            </SelectionBarAction>
            <SelectionBarAction disabled={busy || !picked.size} onClick={() => void setStatus([...picked], 'hidden')}>
              {t('library.hide')}
            </SelectionBarAction>
            <SelectionBarAction disabled={busy} onClick={() => void change(() => api.reindexLibrary(libraryId), load)}>
              {t('library.rerunRules')}
            </SelectionBarAction>
          </>
        }
      />
      {failed === 'save' && <FailureLine className="px-0.5 pb-1">{t('library.changeFailed')}</FailureLine>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {items.map((item) => {
          const duplicateOf = item.findings.find((f) => f.kind === 'duplicate')?.itemId
          const other = duplicateOf ? byId.get(duplicateOf) : undefined
          return (
            <li
              key={item.id}
              data-inbox-item={item.id}
              className="flex flex-wrap items-start gap-x-3 gap-y-2.5 rounded-card bg-fill p-3"
            >
              {/* the picture picks the item, as its square does */}
              <label className="relative flex flex-none cursor-pointer items-start gap-3">
                <Checkbox
                  aria-label={item.id}
                  checked={picked.has(item.id)}
                  onChange={(e) => pick(item.id, e.target.checked)}
                />
                <InboxThumb item={item} />
              </label>
              <div className="flex min-w-0 flex-1 basis-40 flex-col gap-1">
                <span className="truncate text-body font-medium text-ink" title={item.label}>
                  {item.label || item.id}
                </span>
                <span className="flex min-w-0 items-center gap-1.5">
                  {item.status === 'draft' && (
                    <Badge tone="outline" className="flex-none">
                      {t('library.status_draft')}
                    </Badge>
                  )}
                  <span className="truncate font-mono text-caption text-ink-3" title={item.id}>
                    {item.id}
                  </span>
                </span>
                {item.findings.map((f, i) => (
                  <span key={i} className="break-words text-caption text-ink-2">
                    {f.message}
                  </span>
                ))}
                {item.suggested && (
                  <Suggestion
                    id={item.id}
                    suggested={item.suggested}
                    busy={busy}
                    onSettle={(accept) => void settle(item.id, accept)}
                  />
                )}
              </div>
              {duplicateOf && (
                <div className="flex flex-none items-center gap-3 max-sm:w-full max-sm:pl-8">
                  {other && <InboxThumb item={other} />}
                  <Button size="sm" disabled={busy} onClick={() => void setStatus([duplicateOf], 'hidden')}>
                    {t('library.keepThisOne')}
                  </Button>
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function InboxThumb({ item }: { item: LibraryItemSummary }) {
  return (
    <span className="block aspect-4/3 h-16 flex-none overflow-hidden rounded-row bg-fill-2 shadow-ring">
      <ItemThumb item={item} />
    </span>
  )
}

/** The description and tags a model wrote for a thin item, to take or leave. */
function Suggestion({
  id,
  suggested,
  busy,
  onSettle,
}: {
  id: string
  suggested: ItemSuggestion
  busy: boolean
  onSettle: (accept: boolean) => void
}) {
  const t = useT()
  return (
    <div className="mt-1.5 flex max-w-[62em] flex-col items-start gap-1.5" data-inbox-suggestion={id}>
      <Badge tone="agent">{t('library.suggestedLabel')}</Badge>
      {suggested.description && (
        <span className="max-w-full break-words text-body text-ink">{suggested.description}</span>
      )}
      {suggested.tags?.length ? (
        <span className="max-w-full break-words text-caption text-ink-2">{suggested.tags.join(', ')}</span>
      ) : null}
      <span className="mt-1 flex flex-wrap gap-1.5">
        <Button size="sm" disabled={busy} onClick={() => onSettle(true)}>
          {t('library.acceptSuggestion')}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => onSettle(false)}>
          {t('library.dismissSuggestion')}
        </Button>
      </span>
    </div>
  )
}
