import { useState } from 'react'
import type { LibraryItemDetail, LibraryItemPatch } from '../../../shared/library'
import { useT } from '../../lib/i18n'
import { FailureLine } from '../FailureLine'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Field } from '../ui/field'
import { Input } from '../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Textarea } from '../ui/textarea'

type Item = LibraryItemDetail['item']

/** The item's description, tags, category and status: read for anyone,
 *  edited in place by someone who may curate. */
export function ItemDetails({
  item,
  curator,
  onSave,
}: {
  item: Item
  curator: boolean
  onSave: (patch: LibraryItemPatch) => Promise<void>
}) {
  const t = useT()
  const [draft, setDraft] = useState({
    description: item.description,
    tags: item.tags.join(', '),
    category: item.category,
    status: item.status === 'draft' ? 'draft' : item.status,
  })
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<'saved' | 'failed' | null>(null)
  const edit = (patch: Partial<typeof draft>) => {
    setOutcome(null)
    setDraft((d) => ({ ...d, ...patch }))
  }
  if (!curator) {
    return (
      <dl className="m-0 grid max-w-[640px] grid-cols-[96px_minmax(0,1fr)] gap-x-4 gap-y-3 text-body [&_dd]:m-0 [&_dd]:break-words">
        <dt className="text-ink-3">{t('library.description')}</dt>
        <dd className="text-ink">{item.description || '—'}</dd>
        <dt className="text-ink-3">{t('library.tags')}</dt>
        <dd className="flex min-w-0 flex-wrap gap-1 text-ink">
          {item.tags.length
            ? item.tags.map((tag) => (
                <Badge key={tag} className="max-w-full">
                  <span className="truncate">{tag}</span>
                </Badge>
              ))
            : '—'}
        </dd>
        <dt className="text-ink-3">{t('library.category')}</dt>
        <dd className="text-ink">{item.category.split('/').join(' › ')}</dd>
      </dl>
    )
  }
  async function save() {
    setBusy(true)
    setOutcome(null)
    try {
      await onSave({
        description: draft.description,
        category: draft.category,
        tags: draft.tags
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
        ...(draft.status !== 'draft' ? { status: draft.status as 'active' | 'deprecated' | 'hidden' } : {}),
      })
      setOutcome('saved')
    } catch {
      setOutcome('failed')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex max-w-[560px] flex-col gap-4" data-testid="item-details-form">
      <Field label={t('library.description')} labelVariant="form" htmlFor="item-description">
        <Textarea
          id="item-description"
          variant="well"
          rows={4}
          value={draft.description}
          onChange={(e) => edit({ description: e.target.value })}
        />
      </Field>
      <Field label={t('library.tags')} labelVariant="form" htmlFor="item-tags">
        <Input
          id="item-tags"
          variant="well"
          aria-label={t('library.tags')}
          value={draft.tags}
          onChange={(e) => edit({ tags: e.target.value })}
        />
      </Field>
      <Field label={t('library.category')} labelVariant="form" htmlFor="item-category">
        <Input
          id="item-category"
          variant="well"
          value={draft.category}
          onChange={(e) => edit({ category: e.target.value })}
        />
      </Field>
      <Field label={t('library.status')} labelVariant="form">
        <Select value={draft.status} onValueChange={(status) => edit({ status: status as Item['status'] })}>
          <SelectTrigger className="w-full sm:w-48" aria-label={t('library.status')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {item.status === 'draft' && <SelectItem value="draft">{t('library.status_draft')}</SelectItem>}
            <SelectItem value="active">{t('library.status_active')}</SelectItem>
            <SelectItem value="deprecated">{t('library.status_deprecated')}</SelectItem>
            <SelectItem value="hidden">{t('library.status_hidden')}</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={busy} onClick={() => void save()}>
          {t('library.save')}
        </Button>
        {outcome === 'saved' && (
          <span role="status" className="text-caption text-ok">
            {t('library.itemSaved')}
          </span>
        )}
        {outcome === 'failed' && <FailureLine>{t('library.changeFailed')}</FailureLine>}
      </div>
    </div>
  )
}

/** Why the item is what it is: the rules' findings, in words. */
export function ItemFindings({ item }: { item: Item }) {
  const t = useT()
  if (!item.findings.length) return <p className="m-0 text-body text-ink-2">{t('library.noFindings')}</p>
  return (
    <ul className="m-0 flex max-w-[640px] list-none flex-col p-0 text-body text-ink">
      {item.findings.map((f, i) => (
        <li
          key={i}
          className="flex flex-wrap items-start gap-x-2.5 gap-y-1 border-t border-line-soft py-2.5 first:border-t-0"
        >
          <Badge tone="caution" className="flex-none">
            {t(`library.finding_${f.kind}`)}
          </Badge>
          <span className="min-w-0 flex-1 basis-48 break-words">{f.message}</span>
        </li>
      ))}
    </ul>
  )
}
