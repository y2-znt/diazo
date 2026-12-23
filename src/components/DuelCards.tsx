import { useEffect, useState } from 'react'
import type { DuelEntryResult, DuelView } from '../../shared/duel'
import { api, errorMessage } from '../lib/api'
import { useStore } from '../lib/store'
import { effortLabel } from '../lib/effortLabels'
import { useT, type PlainMessageKey } from '../lib/i18n'
import { formatClock } from '../lib/agentUi'
import { runCost } from '../lib/runWords'
import { cn } from '@/lib/utils'
import { FramePreview } from './FramePreview'
import { RunStateMark } from './runs/RunMark'
import { Button } from './ui/button'

const STATUS = {
  queued: 'duel.statusQueued',
  running: 'duel.statusRunning',
  failed: 'duel.statusFailed',
} as const satisfies Record<Exclude<DuelEntryResult['status'], 'done'>, PlainMessageKey>

/** The open model duels of this canvas, one comparison card each: every
 *  entry's render, cost, time and lint score side by side, and the button
 *  that keeps one. Re-read whenever a card on the board settles. */
export function DuelCards({ canvasId }: { canvasId: string }) {
  const t = useT()
  const settled = useStore((s) => s.tasks.filter((task) => task.endedAt || task.failedAt).length)
  const [duels, setDuels] = useState<DuelView[]>([])

  useEffect(() => {
    let live = true
    api
      .listDuels(canvasId)
      /* anything but a list (an older server, a stub) shows no duels rather
       * than throwing in render and taking the canvas page down with it */
      .then((list) => live && setDuels(Array.isArray(list) ? list : []))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [canvasId, settled])

  const open = duels.filter((d) => !d.pickedFrameId)
  if (open.length === 0) return null
  return (
    <section aria-label={t('duel.cardsTitle')} data-duels="" className="flex flex-none flex-col">
      <h3 aria-hidden className="m-0 flex h-8 flex-none items-center px-3 text-meta font-normal text-ink-3">
        {t('duel.cardsTitle')}
      </h3>
      {open.map((duel) => (
        <DuelCard
          key={duel.id}
          canvasId={canvasId}
          duel={duel}
          onPicked={(next) => setDuels((list) => list.map((d) => (d.id === next.id ? next : d)))}
        />
      ))}
    </section>
  )
}

function DuelCard({
  canvasId,
  duel,
  onPicked,
}: {
  canvasId: string
  duel: DuelView
  onPicked: (duel: DuelView) => void
}) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const allSettled = duel.results.every((r) => r.status === 'done' || r.status === 'failed')

  async function keep(entry: DuelEntryResult) {
    setBusy(true)
    try {
      onPicked(await api.pickDuel(canvasId, duel.id, entry.frameId))
      useStore.getState().pushNotice(t('duel.kept', { label: entry.label }))
    } catch (err) {
      useStore.getState().pushNotice(errorMessage(err, t('duel.pickFailed')))
      setBusy(false)
    }
  }

  return (
    <div className="mx-3 mb-2 flex flex-col gap-2.5 rounded-field bg-fill p-3">
      <p title={duel.brief} className="m-0 line-clamp-2 text-body break-words text-ink">
        {duel.brief}
      </p>
      <div className={cn('grid grid-cols-2 gap-3', duel.results.length > 2 && '@min-[460px]:grid-cols-3')}>
        {duel.results.map((entry) => (
          <div key={entry.frameId} className="flex min-w-0 flex-col items-start">
            <div className="mb-1.5 aspect-video w-full overflow-hidden rounded-row bg-fill-2">
              <FramePreview frameId={entry.exists ? entry.frameId : null} empty={null} />
            </div>
            <span title={entry.label} className="max-w-full truncate text-meta font-medium text-ink">
              {entry.label}
            </span>
            {/* one that has not run yet has no figures, and keeps their line */}
            <span className="min-h-4 max-w-full text-caption break-words text-ink-2 tabular-nums">
              {[
                entry.costUsd !== undefined && runCost(entry.costUsd),
                entry.durationMs !== undefined && formatClock(entry.durationMs),
                entry.runner.effort && effortLabel(entry.runner.effort, undefined, t),
                entry.lintScore !== undefined && t('duel.lint', { score: entry.lintScore }),
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {entry.status === 'done' ? (
              <Button
                size="sm"
                className="mt-1.5 max-w-full"
                disabled={busy || !allSettled || !entry.exists}
                onClick={() => void keep(entry)}
              >
                {t('duel.keep')}
              </Button>
            ) : (
              <span className="mt-1.5 flex h-7 max-w-full items-center gap-1 text-meta text-ink-2">
                <RunStateMark state={entry.status} />
                <span className={cn('truncate', entry.status === 'running' && 'text-life-ink')}>
                  {t(STATUS[entry.status])}
                </span>
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
