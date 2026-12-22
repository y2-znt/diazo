import { useEffect, useState } from 'react'
import type { LibraryDetail, LibraryListEntry } from '../../../shared/library'
import { rulesOrDefault } from '../../../shared/libraryRules'
import { api } from '../../lib/api'
import { navigate } from '../../lib/navigate'
import { useT } from '../../lib/i18n'
import { FailureLine } from '../FailureLine'
import { ConfirmDialog } from '../ui/alert-dialog'
import { Button } from '../ui/button'
import { CardHeader, CardRow, CardTitle, SettingsCard } from '../ui/card'
import { Input } from '../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Switch } from '../ui/switch'
import { LibraryRulesForm } from './LibraryRulesForm'

type SettingsRow = 'description' | 'transfer' | 'describe' | 'reindex' | 'stop'

/**
 * A library's settings, for whoever manages it: its description, its kinds,
 * its rules (with their effect previewed), the categories of another
 * library, a reindex, and "Stop being a library".
 */
export function LibrarySettings({ detail, onChanged }: { detail: LibraryDetail; onChanged?: () => void }) {
  const t = useT()
  const [description, setDescription] = useState(detail.library.description)
  const [savedDescription, setSavedDescription] = useState(detail.library.description)
  const [confirming, setConfirming] = useState(false)
  const [others, setOthers] = useState<LibraryListEntry[]>([])
  const [from, setFrom] = useState('')
  /* what each row's last action gave, said on that row */
  const [notice, setNotice] = useState<{ row: SettingsRow; text: string; failed?: boolean } | null>(null)
  /* the counts of a dry run, waiting for a yes */
  const [transferring, setTransferring] = useState<{ matched: number; changes: number } | null>(null)
  const [describe, setDescribe] = useState(!!detail.library.describeItems)

  useEffect(() => {
    api
      .listLibraries()
      .then((r) => setOthers(r.libraries.filter((l) => l.id !== detail.id)))
      .catch(() => {})
  }, [detail.id])

  const failed = (row: SettingsRow) => () => setNotice({ row, text: t('library.changeFailed'), failed: true })

  async function askTransfer() {
    if (!from) return
    setNotice(null)
    await api
      .transferLibraryCategories(detail.id, from, true)
      .then((dry) => setTransferring({ matched: dry.matched, changes: dry.changes }))
      .catch(failed('transfer'))
  }

  async function transfer() {
    await api
      .transferLibraryCategories(detail.id, from)
      .then((done) => {
        const counts = { changes: done.changes, onlyFrom: done.onlyFromCount, onlyTo: done.onlyToCount }
        setNotice({ row: 'transfer', text: t('library.transferDone', counts) })
        onChanged?.()
      })
      .catch(failed('transfer'))
  }

  async function saveDescription() {
    if (description === savedDescription) return
    setNotice(null)
    await api
      .updateLibrary(detail.id, { description })
      .then(() => {
        setSavedDescription(description)
        onChanged?.()
      })
      .catch(failed('description'))
  }

  const said = (row: SettingsRow) =>
    notice?.row !== row ? null : notice.failed ? (
      <FailureLine className="w-full">{notice.text}</FailureLine>
    ) : (
      <span role="status" className="w-full text-caption text-ink-2">
        {notice.text}
      </span>
    )

  return (
    <div className="flex flex-col" data-testid="library-settings">
      {/* as wide as the rules under it, which keep a column for their effect */}
      <SettingsCard className="first:mt-0 sm:first:mt-0 lg:w-[calc(100%-272px)]">
        <CardHeader>
          <CardTitle>{t('library.settingsTitle')}</CardTitle>
        </CardHeader>
        <CardRow
          label={t('library.description')}
          controlWidth="lg"
          control={
            <Input
              variant="well"
              aria-label={t('library.description')}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              onBlur={() => void saveDescription()}
            />
          }
        >
          {said('description')}
        </CardRow>
        <CardRow label={t('library.kinds')}>
          <span className="min-w-0 break-words text-body text-ink">
            {detail.taxonomy.kinds.map((k) => `${k.label} (${k.id})`).join(', ') || '—'}
          </span>
        </CardRow>
        <CardRow
          label={t('library.transferLabel')}
          control={
            <Select value={from} onValueChange={setFrom}>
              <SelectTrigger className="w-full" aria-label={t('library.transferLabel')}>
                <SelectValue placeholder={t('library.transferPlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {others.map((l) => (
                  <SelectItem key={l.id} value={l.id}>
                    {l.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
          action={
            <Button size="sm" disabled={!from} onClick={() => void askTransfer()}>
              {t('library.transferAction')}
            </Button>
          }
        >
          {said('transfer')}
        </CardRow>
        <CardRow label={t('library.describeLabel')}>
          <div className="flex w-full items-start gap-3">
            <Switch
              aria-label={t('library.describeLabel')}
              checked={describe}
              onCheckedChange={(on) => {
                setDescribe(on)
                setNotice(null)
                void api
                  .updateLibrary(detail.id, { describeItems: on })
                  .then(() => onChanged?.())
                  .catch(() => {
                    setDescribe(!on)
                    failed('describe')()
                  })
              }}
            />
            <span className="max-w-[62em] text-caption text-ink-2">{t('library.describeCost')}</span>
          </div>
          {said('describe')}
        </CardRow>
        <CardRow
          label={t('library.reindexLabel')}
          action={
            <Button
              size="sm"
              onClick={() =>
                void api
                  .reindexLibrary(detail.id)
                  .then(() => setNotice({ row: 'reindex', text: t('library.reindexing') }))
                  .catch(failed('reindex'))
              }
            >
              {t('library.reindex')}
            </Button>
          }
        >
          {said('reindex')}
        </CardRow>
        <CardRow
          label={t('library.stopLabel')}
          action={
            <Button size="sm" onClick={() => setConfirming(true)}>
              {t('library.stop')}
            </Button>
          }
        >
          {said('stop')}
        </CardRow>
      </SettingsCard>
      <LibraryRulesForm libraryId={detail.id} rules={rulesOrDefault(detail.rules)} onSaved={() => onChanged?.()} />
      <ConfirmDialog
        open={!!transferring}
        onOpenChange={(open) => !open && setTransferring(null)}
        title={t('library.transferTitle')}
        description={transferring ? t('library.transferConfirm', transferring) : null}
        confirmLabel={t('library.transferAction')}
        onConfirm={() => void transfer()}
      />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('library.stopTitle')}
        description={t('library.stopDescription')}
        confirmLabel={t('library.stop')}
        destructive
        onConfirm={() =>
          void api
            .deleteLibrary(detail.id)
            .then(() => navigate('/libraries'))
            .catch(failed('stop'))
        }
      />
    </div>
  )
}
