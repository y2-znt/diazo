import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react'
import type { ListedRun } from '../../../shared/runList'
import { useClock } from '../../lib/clock'
import { useT, type PlainMessageKey } from '../../lib/i18n'
import { canShow, groupRuns, runsIn, useRunList, viewKey, type RunsShown } from '../../lib/runList'
import { useFrameNames, useReader, useRunsTold } from '../../lib/runFacts'
import { narrowRuns, runsScroll, useRunsPlace } from '../../lib/runsView'
import { dayWords, type Reader } from '../../lib/runWords'
import { useStore } from '../../lib/store'
import { useWorkspaceName } from '../../lib/workspaceName'
import { cn } from '@/lib/utils'
import { DuelCards } from '../DuelCards'
import { Button } from '../ui/button'
import { Skeleton } from '../ui/skeleton'
import { RunRow } from './RunRow'
import { RunsFilters } from './RunsFilters'

/** Every piece of agent work on the canvas, whoever asked for it and from
 *  wherever: what waits for a person, what works, then the rest by day. */
export function RunsList({
  ref,
  canvasId,
  away,
  onOpen,
}: {
  ref?: Ref<HTMLElement>
  canvasId: string
  /** a run is open over it: it keeps its place and takes no input */
  away: boolean
  onOpen: (runId: string) => void
}) {
  const t = useT()
  const { filter, agent } = useRunsPlace(canvasId)
  const { list, snapshot } = useRunList(canvasId)
  const reader = useReader()
  const shown = useMemo<RunsShown>(
    () => ({ ...(filter ? { filter } : {}), ...(agent ? { agent } : {}) }),
    [filter, agent],
  )
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => list.show(shown), [list, shown])
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = runsScroll.of(canvasId)
  }, [canvasId])
  /* a row's hover outlines its frame on the canvas; leaving the list lets go */
  useEffect(() => () => useStore.getState().setHoveredLayer(null), [away])

  const paging = snapshot.paging[viewKey(shown)]
  const runs = useMemo(() => (canShow(snapshot, shown) ? runsIn(snapshot, shown) : []), [snapshot, shown])
  /* a canvas no agent worked on has nothing to filter or to count */
  const none = !runs.length && !filter && !agent && !!paging?.read && !paging.cursor
  const show = (next: RunsShown) => {
    narrowRuns(canvasId, next)
    runsScroll.keep(canvasId, 0)
    if (scroller.current) scroller.current.scrollTop = 0
  }

  return (
    <section
      ref={ref}
      aria-label={t('runs.list')}
      inert={away}
      className={cn('flex min-h-0 flex-1 flex-col', away && 'invisible absolute inset-0')}
    >
      {!none && (
        <RunsFilters
          shown={shown}
          counts={snapshot.counts[agent ?? '']}
          failed={!!paging?.failed}
          runs={snapshot.runs}
          canEdit={reader.canEdit}
          onShow={show}
        />
      )}
      <div
        ref={scroller}
        data-runs-scroll=""
        onScroll={(e) => runsScroll.keep(canvasId, e.currentTarget.scrollTop)}
        onKeyDown={moveBetweenRows}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-2 pb-2"
      >
        {reader.canEdit && <DuelCards canvasId={canvasId} />}
        <RunGroups runs={runs} reader={reader} onOpen={onOpen} />
        <RunsEnd
          key={paging?.cursor ?? ''}
          rows={runs.length}
          read={!!paging?.read}
          older={!!paging?.cursor}
          failed={!!paging?.failed}
          loading={!!paging?.loading}
          shown={shown}
          canEdit={reader.canEdit}
          onMore={() => list.more()}
        />
      </div>
      {!none && <RunsFoot today={snapshot.today} waiting={!paging?.read && !paging?.failed} />}
    </section>
  )
}

/** Up, Down, Home and End walk the rows; the canvas behind must not hear them. */
function moveBetweenRows(e: KeyboardEvent<HTMLDivElement>) {
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key) || e.altKey || e.metaKey || e.ctrlKey) return
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-run-row]')]
  const at = rows.findIndex((row) => row === document.activeElement)
  if (at < 0) return
  e.preventDefault()
  e.stopPropagation()
  const to = { ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: rows.length - 1 }[e.key] ?? at
  rows[Math.max(0, Math.min(rows.length - 1, to))]?.focus()
}

function RunGroups({
  runs: listed,
  reader,
  onOpen,
}: {
  runs: readonly ListedRun[]
  reader: Reader
  onOpen: (runId: string) => void
}) {
  const t = useT()
  const names = useFrameNames()
  const told = useRunsTold()
  const [stop, setStop] = useState<string>()
  const { needs, working, days } = useMemo(() => groupRuns(listed), [listed])
  /* the headings turn at midnight, not every second */
  const today = Number(useClock((now) => String(new Date(now).setHours(0, 0, 0, 0))))

  const groups = [
    { key: 'needs', label: t(reader.canEdit ? 'runs.groupNeeds' : 'runs.groupNeedsAny'), runs: needs },
    { key: 'working', label: t('runs.groupWorking'), runs: working },
    ...days.map(({ day, runs }) => ({ key: String(day), label: dayWords(day, today, t), runs })),
  ].filter((group) => group.runs.length > 0)
  const all = groups.flatMap((group) => group.runs)
  const tabStop = all.some((run) => run.id === stop) ? stop : all[0]?.id

  return groups.map(({ key, label, runs }) => (
    <div
      key={key}
      role="group"
      aria-label={label}
      data-run-group={key}
      onFocus={(e) => setStop((e.target as HTMLElement).dataset.runRow ?? stop)}
      className="flex flex-none flex-col"
    >
      <h3 aria-hidden className="m-0 flex h-8 flex-none items-center px-3 text-meta font-normal text-ink-3">
        {label}
      </h3>
      {runs.map((run) => (
        <RunRow
          key={run.id}
          run={run}
          names={names}
          told={told[run.id]}
          reader={reader}
          tabbable={run.id === tabStop}
          onOpen={onOpen}
        />
      ))}
    </div>
  ))
}

const EMPTY = {
  needs_me: 'runs.emptyNeeds',
  working: 'runs.emptyWorking',
  settled: 'runs.emptyDone',
} as const satisfies Record<string, PlainMessageKey>

/** What stands after the last row: the older runs on their way, why they are
 *  not coming, or that there is nothing to list. */
function RunsEnd({
  rows,
  read,
  older,
  failed,
  loading,
  shown,
  canEdit,
  onMore,
}: {
  rows: number
  read: boolean
  older: boolean
  failed: boolean
  loading: boolean
  shown: RunsShown
  canEdit: boolean
  onMore: () => void
}) {
  const t = useT()
  const sentinel = useRef<HTMLDivElement>(null)
  const waiting = older && !failed && !loading
  useEffect(() => {
    const end = sentinel.current
    if (!waiting || !end || typeof IntersectionObserver === 'undefined') return
    const near = new IntersectionObserver(([entry]) => entry?.isIntersecting && onMore(), {
      root: end.closest('[data-runs-scroll]'),
      rootMargin: '480px',
    })
    near.observe(end)
    return () => near.disconnect()
  })

  if (failed && (!read || older))
    return (
      <div
        role="alert"
        data-runs-failed=""
        className="flex flex-none items-center gap-1 px-3 py-2 text-body text-ink-2"
      >
        {t(rows ? 'runs.olderFailed' : 'runs.loadFailed')}
        <Button variant="bare" size="inline" className="text-body text-action-ink" onClick={onMore}>
          {t('runs.tryAgain')}
        </Button>
      </div>
    )
  if (!read || older)
    return (
      <div ref={sentinel} role="status" data-runs-loading="" className="flex flex-none flex-col">
        <span className="sr-only">{t(rows ? 'runs.olderLoading' : 'runs.loading')}</span>
        {!rows && <span aria-hidden className="h-8" />}
        {Array.from({ length: rows ? 1 : 5 }, (_, i) => (
          <RowSkeleton key={i} index={i} />
        ))}
      </div>
    )
  if (rows) return null
  if (shown.filter || shown.agent)
    return (
      <p data-runs-empty="" className="m-0 px-3 py-3 text-body text-ink-3">
        {shown.agent
          ? t('runs.emptyAgent', { agent: shown.agent })
          : t(shown.filter === 'needs_me' && !canEdit ? 'runs.emptyNeedsAny' : EMPTY[shown.filter!])}
      </p>
    )
  return (
    <div key="empty" data-runs-empty="" className="m-auto flex max-w-72 flex-col gap-1.5 px-4 py-6 text-center">
      <h3 className="m-0 text-body font-medium text-ink">{t('runs.emptyTitle')}</h3>
      <p className="m-0 text-body text-balance text-ink-3">{t('runs.emptyBody')}</p>
    </div>
  )
}

/** A row's own footprint, so the runs land where the wait was. */
function RowSkeleton({ index }: { index: number }) {
  return (
    <span aria-hidden className="flex h-12 flex-none items-center gap-3 px-3">
      <Skeleton index={index} className="size-7 flex-none rounded-row" />
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Skeleton index={index} className="h-3 w-3/5" />
        <Skeleton index={index} className="h-2.5 w-2/5" />
      </span>
      <Skeleton index={index} className="h-3 w-20 flex-none" />
    </span>
  )
}

/** The workspace waits for the count, which would push it aside. */
function RunsFoot({ today, waiting }: { today: number | undefined; waiting: boolean }) {
  const t = useT()
  const name = useWorkspaceName()
  const workspace = today === undefined && waiting ? undefined : name
  return (
    <p
      data-runs-foot=""
      className="m-0 flex h-9 flex-none items-center gap-1 border-t border-line-soft px-5 text-meta text-ink-3 tabular-nums"
    >
      {today !== undefined && <span className="flex-none">{t('runs.today', { count: today })}</span>}
      {today !== undefined && workspace && <span aria-hidden>·</span>}
      <span title={workspace} className="min-w-0 truncate">
        {workspace}
      </span>
    </p>
  )
}
