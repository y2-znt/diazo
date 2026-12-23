import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { formatTokens } from '../../../shared/agentRuns'
import type { ListedRun } from '../../../shared/runList'
import { isWorkOver, type Run } from '../../../shared/runs'
import { formatClock } from '../../lib/agentUi'
import { useClock } from '../../lib/clock'
import { effortLabel } from '../../lib/effortLabels'
import { useT } from '../../lib/i18n'
import { useFrameNames, useReader } from '../../lib/runFacts'
import { runLines } from '../../lib/runLines'
import { useRunList } from '../../lib/runList'
import { useRunStory } from '../../lib/runStory'
import {
  agentWords,
  frameWords,
  minuteWords,
  outcomeWords,
  placeWords,
  runCost,
  runLasted,
  runModel,
  runTitle,
  standingWords,
  toldBy,
  type Reader,
  type RunTold,
} from '../../lib/runWords'
import { cn } from '@/lib/utils'
import { Button } from '../ui/button'
import { Skeleton } from '../ui/skeleton'
import { RunActions } from './RunActions'
import { RunLines } from './RunLines'
import { RunStateMark, RunTile } from './RunMark'

/**
 * One run, in the place of the list: who did it and on what, what it took,
 * everything that happened, then what it leaves the person and what can be
 * done with it now. Live while the run is.
 */
export function RunDetail({ canvasId, runId }: { canvasId: string; runId: string }) {
  const t = useT()
  const story = useRunStory(runId)
  const { snapshot } = useRunList(canvasId)
  const reader = useReader()
  const listed = snapshot.runs.find((held) => held.id === runId)
  const run = story.run ?? listed
  const { events } = story
  const told = useMemo(() => run && toldBy(run, events), [run, events])
  const figures = useFigures(run, told, reader.canEdit)
  /* an outside agent says no more than how long it took: that needs no box */
  const timed = figures.length === 1 && figures[0]?.what === 'duration'

  return (
    <section
      aria-label={t('runs.detail', { title: run ? runTitle(run, t) : runId })}
      data-run-detail={run?.state ?? ''}
      /* until then the sheet keeps the list's height (AskSheet) */
      data-run-read={story.read || story.failed || story.gone ? '' : undefined}
      className="flex min-h-0 flex-1 flex-col"
    >
      {run && told ? (
        <>
          <RunHead run={run} told={told} reader={reader} place={listed} timed={timed} />
          {!timed && <RunFigures figures={figures} />}
          <RunStory run={run} story={story} />
          <RunActions run={run} events={events} runs={snapshot.runs} canEdit={reader.canEdit} />
        </>
      ) : story.failed || story.gone ? (
        <p role="alert" className="m-0 flex items-center gap-1 px-5 py-4 text-body text-ink-2">
          {t(story.gone ? 'runs.detailGone' : 'runs.detailFailed')}
          {!story.gone && (
            <Button variant="bare" size="inline" className="text-body text-action-ink" onClick={story.retry}>
              {t('runs.tryAgain')}
            </Button>
          )}
        </p>
      ) : (
        <div aria-hidden className="flex flex-col gap-3.5 px-5 py-4">
          <Skeleton className="h-9 w-3/5" />
          <Skeleton className="h-14 w-full rounded-field" />
        </div>
      )}
    </section>
  )
}

function RunHead({
  run,
  told,
  reader,
  place,
  timed,
}: {
  run: Run
  told: RunTold
  reader: Reader
  place: ListedRun | undefined
  /** its line ends on how long it took */
  timed: boolean
}) {
  const t = useT()
  const names = useFrameNames()
  const when = useClock((now) => {
    const time = minuteWords(run.startedAt ?? run.createdAt, now)
    const began = t(run.startedAt === undefined ? 'runs.opened' : 'runs.started', { time })
    /* the time stays with its word when the line wraps */
    return (timed ? `${began} · ${lastedWords(run, told, now)}` : began).replaceAll(' ', '\u00a0')
  })
  const title = runTitle(run, t)
  const about = [agentWords(run, reader, t), frameWords(run, names, t), when].filter(Boolean).join(' · ')
  /* its place in line is only in the list */
  const then =
    run.state === 'queued'
      ? placeWords({ ...run, ...(place?.queuePosition ? { queuePosition: place.queuePosition } : {}) }, t)
      : outcomeWords(run, t)
  const standing = [standingWords(run, told, reader, t), then].filter(Boolean).join(' · ')
  return (
    <header className="grid flex-none grid-cols-[auto_minmax(0,1fr)_fit-content(46%)] items-start gap-x-3 px-5 pt-4 pb-3.5 @max-[460px]:grid-cols-[auto_minmax(0,1fr)]">
      <span className="mt-1">
        <RunTile run={run} />
      </span>
      <div className="flex min-w-0 flex-col">
        <h3 title={title} className="m-0 line-clamp-2 text-body font-medium break-words text-ink">
          {title}
        </h3>
        <p
          title={about}
          data-run-about=""
          className="m-0 line-clamp-1 text-meta break-words text-ink-3 tabular-nums @max-[460px]:line-clamp-2"
        >
          {about}
        </p>
      </div>
      {/* a narrow panel has it on a line of its own, under the names */}
      <p
        role="status"
        className="m-0 mt-1.5 flex min-w-0 items-center gap-1 text-meta text-ink-2 @max-[460px]:col-start-2 @max-[460px]:mt-0.5"
      >
        <RunStateMark state={run.state} />
        <span
          data-run-standing=""
          title={standing}
          className={cn(
            'truncate tabular-nums',
            run.state === 'running' && 'text-life-ink',
            run.state === 'needs_input' && 'text-caution-ink',
          )}
        >
          {standing}
        </span>
      </p>
      {/* its line in the timeline may be a thousand events down */}
      {run.state === 'failed' && run.error && (
        <p
          data-run-why=""
          title={run.error}
          className="col-span-full col-start-2 m-0 line-clamp-3 pt-1 text-meta break-words text-danger"
        >
          {run.error}
        </p>
      )}
    </header>
  )
}

function lastedWords(run: Run, told: RunTold | undefined, now: number): string {
  const ms = runLasted(run, told, now)
  return ms === undefined ? '' : formatClock(ms)
}

interface Figure {
  what: 'model' | 'duration' | 'tokens' | 'cost' | 'effort'
  value: string
}

/** What the run took. A figure nobody gave is not there. */
function useFigures(run: Run | undefined, told: RunTold | undefined, canEdit: boolean): readonly Figure[] {
  const t = useT()
  const lasted = useClock((now) => (run ? lastedWords(run, told, now) : ''))
  if (!run) return []
  const { tokensIn, tokensOut, costUsd, effort } = run
  const figures: Figure[] = [
    { what: 'model', value: runModel(run) ?? '' },
    { what: 'duration', value: lasted },
    {
      what: 'tokens',
      value:
        tokensIn || tokensOut
          ? t('runs.tokensValue', { in: formatTokens(tokensIn), out: formatTokens(tokensOut) })
          : '',
    },
    { what: 'cost', value: canEdit && costUsd !== undefined ? runCost(costUsd) : '' },
    { what: 'effort', value: effort ? effortLabel(effort, undefined, t) : '' },
  ]
  return figures.filter(({ value }) => value)
}

function RunFigures({ figures }: { figures: readonly Figure[] }) {
  const t = useT()
  if (!figures.length) return null
  return (
    <dl
      data-run-figures=""
      className={cn(
        'mx-5 mt-0 mb-3 flex flex-none flex-wrap gap-x-5 gap-y-2 rounded-field bg-fill px-3 py-2.5',
        /* five do not fit a narrow panel: two lines, in columns */
        figures.length > 4 && '@max-[460px]:grid @max-[460px]:grid-cols-3',
      )}
    >
      {figures.map(({ what, value }) => (
        /* they share the room left, so five or two fill the box alike */
        <div key={what} className="flex max-w-full min-w-0 flex-auto flex-col gap-0.5">
          <dt className="text-meta text-ink-3">{t(`runs.${what}`)}</dt>
          <dd title={value} className="m-0 truncate text-body text-ink tabular-nums">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** Close enough to the end to follow what comes next. */
const NEAR_END = 32

function RunStory({ run, story }: { run: Run; story: ReturnType<typeof useRunStory> }) {
  const t = useT()
  const names = useFrameNames()
  const lines = useMemo(() => runLines(story.events, run, t), [story.events, run, t])
  const scroller = useRef<HTMLDivElement>(null)
  /* a run at work is read from its last line, a finished one from its first */
  const working = !isWorkOver(run.state)
  const [startsAtEnd] = useState(working)
  const following = useRef(startsAtEnd)
  const [away, setAway] = useState(false)

  const toEnd = () => {
    const box = scroller.current
    if (box) box.scrollTop = box.scrollHeight
  }
  useLayoutEffect(() => {
    if (following.current) toEnd()
  }, [lines])
  /* a line that folds, or is measured once in sight, moves the end */
  useEffect(() => {
    const box = scroller.current
    if (!box?.firstElementChild || typeof ResizeObserver === 'undefined') return
    const grown = new ResizeObserver(() => {
      if (following.current) toEnd()
    })
    grown.observe(box.firstElementChild)
    grown.observe(box)
    return () => grown.disconnect()
  }, [])

  return (
    <>
      <div className="flex h-7 flex-none items-center gap-2 px-5 text-meta text-ink-3 tabular-nums">
        <h4 className="m-0 font-normal">
          {t('runs.timeline')}
          {story.read && lines.length > 0 && ` · ${t('runs.events', { count: lines.length })}`}
        </h4>
        {away && working && (
          <Button
            variant="bare"
            size="inline"
            className="ml-auto text-meta font-normal text-ink-2 hover:text-ink"
            onClick={() => {
              following.current = true
              setAway(false)
              toEnd()
            }}
          >
            {t('runs.latest')}
          </Button>
        )}
      </div>
      <div
        ref={scroller}
        data-run-story=""
        tabIndex={0}
        role="region"
        aria-label={t('runs.timeline')}
        onScroll={(e) => {
          const { scrollHeight, scrollTop, clientHeight } = e.currentTarget
          following.current = scrollHeight - scrollTop - clientHeight < NEAR_END
          setAway(!following.current)
        }}
        onKeyDown={(e) => {
          /* the arrows scroll the timeline, not the selected frame */
          if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') e.stopPropagation()
        }}
        /* three lines stay in sight whatever stands under them */
        style={{ minHeight: Math.min(Math.max(lines.length, 1), 3) * 32 }}
        className="flex-1 overflow-y-auto overscroll-contain px-5 pb-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-signal"
      >
        <div>
          <RunLines lines={lines} names={names} canvasId={run.canvasId} writing={run.state === 'running'} />
          {story.failed ? (
            <p role="alert" className="m-0 flex items-center gap-1 py-1.5 text-body text-ink-2">
              {t('runs.timelineFailed')}
              <Button variant="bare" size="inline" className="text-body text-action-ink" onClick={story.retry}>
                {t('runs.tryAgain')}
              </Button>
            </p>
          ) : !story.read ? (
            <div role="status" className="flex flex-col">
              <span className="sr-only">{t('runs.timelineLoading')}</span>
              {Array.from({ length: lines.length ? 1 : 4 }, (_, i) => (
                <span key={i} aria-hidden className="flex h-8 items-center gap-2.5">
                  <Skeleton index={i} className="h-3 w-14" />
                  <Skeleton index={i} className="size-4" />
                  <Skeleton index={i} className="h-3 w-2/5" />
                </span>
              ))}
            </div>
          ) : (
            !lines.length && (
              <p className="m-0 py-1.5 text-body text-ink-3">
                {t(working ? 'runs.timelineEmpty' : 'runs.timelineNone')}
              </p>
            )
          )}
        </div>
      </div>
    </>
  )
}
