import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react'
import type { ListedRun } from '../../../shared/runList'
import type { Run, RunState } from '../../../shared/runs'
import { isFirstClick } from '../../lib/agentUi'
import { threadOfRun } from '../../lib/runThread'
import { useClock } from '../../lib/clock'
import { frameNote } from '../../lib/frameRuns'
import { goToFrame } from '../../lib/goTo'
import { useT, type Translate } from '../../lib/i18n'
import { actionProblem, retryRun, stopRun } from '../../lib/runActions'
import { CARDS_SHOWN, RunCards, type RunCard } from '../../lib/runCards'
import { useFrameNames, useReader, useRunsTold } from '../../lib/runFacts'
import { useRunList } from '../../lib/runList'
import {
  cardTime,
  cardWords,
  framesLeft,
  isRetryable,
  isStoppable,
  runAgent,
  runTitle,
  stateWords,
  stepOn,
  type FrameNames,
  type Reader,
  type RunTold,
} from '../../lib/runWords'
import { useStore } from '../../lib/store'
import { cn } from '@/lib/utils'
import { JellyGlyph } from '../abyss/JellyGlyph'
import { Button } from '../ui/button'
import { IconButton } from '../ui/icon-button'
import { AlertIcon, CheckIcon, ClockIcon, StopIcon, XIcon } from '../ui/icons'
import { Pressable } from '../ui/pressable'

/* The agents' runs, stacked 12px above the bar (Abyss rule 3): a 48px glass
   card for each, two at most, then "n more", which opens Runs in Ask. A card is
   one line of title and one of meta, its state on a small tile, and one quiet
   action. Which runs have one, in what order and for how long is in
   src/lib/runCards.ts. While the properties are open the selection has the
   floor: the stack folds into one 28px line, the most pressing run and how many
   more. */

export interface RunCardStackProps {
  canvasId: string
  /** Ask is open, or somebody marks up: the cards keep their count unseen */
  hidden?: boolean
  /** one line instead of the cards, while the properties are open */
  folded?: boolean
  /** opens Ask on the runs */
  onShowAll: () => void
  /** opens Ask on a conversation */
  onOpenThread: (threadId: string) => void
  /** opens Ask on one run */
  onOpenRun: (runId: string) => void
}

export function RunCardStack({ canvasId, hidden = false, ...props }: RunCardStackProps) {
  const [stack] = useState(() => new RunCards(canvasId))
  const cards = useSyncExternalStore(stack.subscribe, stack.getSnapshot)
  useLayoutEffect(() => {
    stack.hear(useStore.getState().runs)
    const unhear = useStore.subscribe((s, before) => {
      if (s.runHeard && s.runHeard !== before.runHeard) stack.hear([s.runHeard])
      /* `init` replaces the rows: what it no longer lists is not open */
      if (s.runs !== before.runs) stack.hear(s.runs, { all: true })
    })
    const seen = () => stack.hold('page', document.hidden)
    seen()
    document.addEventListener('visibilitychange', seen)
    return () => {
      unhear()
      document.removeEventListener('visibilitychange', seen)
      stack.hold('page', true)
    }
  }, [stack])
  if (hidden || !cards.length) return null
  return <Cards canvasId={canvasId} stack={stack} cards={cards} {...props} />
}

/** The cards wait while the pointer or the keyboard is on them. A card that
 *  goes takes no leave of either, so both are read from where they are now. */
function useLookedAt(stack: RunCards, ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const within = (e: Event) => e.target instanceof Node && !!ref.current?.contains(e.target)
    /* a finger is gone once it has tapped */
    const over = (e: PointerEvent) => stack.hold('pointer', e.pointerType !== 'touch' && within(e))
    /* a press leaves the focus where it was made: only the keyboard's counts */
    const focus = (e: FocusEvent) =>
      stack.hold('keyboard', within(e) && e.target instanceof Element && e.target.matches(':focus-visible'))
    document.addEventListener('pointerover', over)
    document.addEventListener('focusin', focus)
    return () => {
      document.removeEventListener('pointerover', over)
      document.removeEventListener('focusin', focus)
      stack.hold('pointer', false)
      stack.hold('keyboard', false)
    }
  }, [stack, ref])
  useEffect(() => {
    if (!ref.current?.contains(document.activeElement)) stack.hold('keyboard', false)
  })
}

function Cards({
  canvasId,
  stack,
  cards,
  folded = false,
  onShowAll,
  onOpenThread,
  onOpenRun,
}: Omit<RunCardStackProps, 'hidden'> & { stack: RunCards; cards: readonly RunCard[] }) {
  const t = useT()
  const ref = useRef<HTMLElement>(null)
  useLookedAt(stack, ref)
  const names = useFrameNames()
  const told = useRunsTold()
  const reader = useReader()
  const staying = cards.filter((card) => !card.leaving)
  if (folded)
    return staying[0] ? (
      <FoldedCards
        run={staying[0].run}
        more={staying.length - 1}
        told={told[staying[0].run.id]}
        names={names}
        reader={reader}
        onShowAll={onShowAll}
      />
    ) : null
  const shown = cards.slice(0, CARDS_SHOWN)
  const more = cards.length - shown.length
  const open = (run: Run) => {
    const thread = threadOfRun(run)
    if (thread) onOpenThread(thread)
    else onOpenRun(run.id)
  }
  return (
    <section
      ref={ref}
      aria-label={t('runs.cards')}
      data-run-cards=""
      /* on a phone the stack keeps to the left and leaves the zoom pill its
         corner above the bar's right end */
      className="pointer-events-none isolate mb-1 flex w-[min(340px,calc(100vw-16px))] flex-col max-sm:w-[min(340px,calc(100vw-88px))] max-sm:self-start"
    >
      {more > 0 && (
        <Pressable
          layout="inline"
          focus="ring"
          data-runs-more=""
          title={t('runs.moreTitle')}
          onClick={onShowAll}
          className="glass press pointer-events-auto h-6 gap-1.5 self-center rounded-pill px-2.5 font-mono text-caption text-ink-2 hover:over-fill-2 hover:text-ink"
        >
          <ClockIcon className="size-3" />
          {t('runs.more', { count: more })}
        </Pressable>
      )}
      {shown.map(({ run, leaving }) => {
        const props = { run, leaving, names, reader, told: told[run.id], onDismiss: stack.dismiss, onOpen: open }
        return run.state === 'queued' ? (
          <QueuedCard key={run.id} canvasId={canvasId} {...props} />
        ) : (
          <RunCardView key={run.id} {...props} />
        )
      })}
    </section>
  )
}

/** The frame a card flies to: the last one its run touched that is still
 *  there, or the one its agent is on before it touched any. */
function useCardFrame(run: Run, names: FrameNames): string | undefined {
  return useStore((s) => {
    const last = framesLeft(run, names).at(-1)
    if (last || run.state !== 'running') return last
    const agent = Object.values(s.presences).find((one) => one.kind === 'agent' && one.name === run.agent)
    if (agent?.activeFrameId && names.has(agent.activeFrameId)) return agent.activeFrameId
    return Object.entries(s.streams).find(([id, one]) => one.name === run.agent && names.has(id))?.[0]
  })
}

/** What was asked for. An outside agent on work of its own says what it is on,
 *  line after line: the newest one, while it is at it. */
function useCardTitle(run: Run, t: Translate): string {
  const says = useStore((s) =>
    run.kind === 'external' && run.state === 'running'
      ? Object.values(s.presences).find((one) => one.kind === 'agent' && one.name === run.agent)?.status
      : undefined,
  )
  return says?.trim() || runTitle(run, t)
}

const HALO = 'size-[9px] rounded-pill bg-current shadow-[0_0_0_4px_color-mix(in_srgb,currentColor_18%,transparent)]'

/** A run's state when no agent is at work: its colour's tint under a dot (it
 *  waits on somebody) or a glyph (it is over). */
const TILES: Record<Exclude<RunState, 'running'>, { tint: string; mark: ReactNode }> = {
  queued: {
    tint: 'bg-fill',
    mark: <span className="size-2.5 rounded-pill shadow-[inset_0_0_0_1.5px_var(--ink-3)]" />,
  },
  needs_input: { tint: 'bg-warn/14 text-warn', mark: <span className={HALO} /> },
  needs_review: { tint: 'bg-signal/14 text-signal', mark: <span className={HALO} /> },
  done: { tint: 'bg-keep/12 text-keep', mark: <CheckIcon className="size-4" /> },
  failed: { tint: 'bg-danger/12 text-danger', mark: <AlertIcon className="size-4" /> },
  stopped: { tint: 'bg-fill', mark: <span className="size-2 bg-ink-3" style={{ borderRadius: 2 }} /> },
}

/** The state on its 32px tile; the folded line draws it small, without the tint. */
function CardTile({ run, small = false }: { run: Run; small?: boolean }) {
  const t = useT()
  if (run.state === 'running')
    return (
      <JellyGlyph
        size={small ? 20 : 32}
        label={t('runs.cardAtWork', { agent: runAgent(run) ?? t('runs.outsideAgent') })}
        className={cn('shadow-none', small ? 'bg-transparent' : 'bg-fill')}
      />
    )
  const { tint, mark } = TILES[run.state]
  return (
    <span
      aria-hidden
      className={cn(
        'grid flex-none place-items-center',
        tint,
        small ? 'size-5 bg-transparent' : 'size-8 rounded-control',
      )}
    >
      {mark}
    </span>
  )
}

/** The one line the stack is while the properties are open. */
function FoldedCards({
  run,
  more,
  told,
  names,
  reader,
  onShowAll,
}: {
  run: Run
  more: number
  told: RunTold | undefined
  names: FrameNames
  reader: Reader
  onShowAll: () => void
}) {
  const t = useT()
  const title = useCardTitle(run, t)
  const frameId = useCardFrame(run, names)
  /* there is no second line to name the agent: while it draws a frame, the
     title says who draws what */
  const draws = useStore((s) => {
    const note = run.state === 'running' && frameId ? frameNote(s, frameId) : undefined
    return note?.kind === 'drafting' && note.agent === run.agent
  })
  return (
    <Pressable
      layout="inline"
      focus="ring"
      data-runs-folded={run.state}
      title={t('runs.moreTitle')}
      onClick={onShowAll}
      className="glass press pointer-events-auto mb-1 h-7 max-w-[340px] animate-enter gap-2 rounded-pill pr-3 pl-1.5 text-body text-ink-2 hover:over-fill-2"
    >
      <CardTile run={run} small />
      {run.state !== 'running' && <span className="sr-only">{stateWords(run, told, reader, t)}</span>}
      <span className="min-w-0 truncate text-ink">
        {draws ? t('runs.cardDrafting', { agent: run.agent, frame: names.get(frameId!)! }) : title}
      </span>
      {more > 0 && <span className="flex-none tabular-nums">{t('runs.more', { count: more })}</span>}
    </Pressable>
  )
}

interface CardProps {
  run: ListedRun
  leaving: boolean
  names: FrameNames
  reader: Reader
  told: RunTold | undefined
  onDismiss: (runId: string) => void
  /** opens Ask where the run is told: its conversation, else the run itself */
  onOpen: (run: Run) => void
}

/** A place in line comes from the runs list, which is read only while a card
 *  on screen waits in it. */
function QueuedCard({ canvasId, ...props }: CardProps & { canvasId: string }) {
  const { snapshot } = useRunList(canvasId)
  const place = snapshot.runs.find((run) => run.id === props.run.id)?.queuePosition
  return <RunCardView {...props} run={place === undefined ? props.run : { ...props.run, queuePosition: place }} />
}

/** What a card's one action looks like: quiet, or on a fill when it is what
 *  the run waits for. */
const QUIET = 'text-ink-2 hover:bg-fill-2 hover:text-ink'
const WANTED = 'bg-fill-2 text-action-ink hover:bg-fill-3 hover:text-action-ink'

/** One card, whatever its state. */
export function RunCardView({ run, leaving, names, reader, told, onDismiss, onOpen }: CardProps) {
  const t = useT()
  const title = useCardTitle(run, t)
  const frameId = useCardFrame(run, names)
  const words = useClock((now) => cardWords(run, told, reader, now, t))
  const time = useClock((now) => cardTime(run, told, now, t))
  const [busy, setBusy] = useState(false)
  const { state } = run
  const on = stepOn(run)

  const act = (work: (run: Run) => Promise<unknown>) => (e: React.MouseEvent) => {
    /* the second click of a double one may land on the next card */
    if (!isFirstClick(e)) return
    setBusy(true)
    void work(run)
      .catch((err: unknown) => {
        const problem = actionProblem(err, t)
        if (problem) useStore.getState().pushNotice(problem)
      })
      .finally(() => setBusy(false))
  }
  const action = (words: string, onClick: (e: React.MouseEvent) => void, look = QUIET, icon?: ReactNode) => (
    <Button
      variant="bare"
      size="sm"
      data-run-card-action=""
      disabled={busy}
      onClick={onClick}
      className={cn('press h-7 flex-none gap-1.5 rounded-pill px-2.5 text-body max-sm:px-2', look)}
    >
      {icon}
      {words}
    </Button>
  )
  const actions: Record<RunState, ReactNode> = {
    queued: isStoppable(run) && action(t('runs.cancel'), act(stopRun)),
    running: isStoppable(run) && action(t('runs.stop'), act(stopRun), QUIET, <StopIcon size={12} />),
    needs_input: action(t(told?.plan ? 'runs.cardReview' : 'runs.cardAnswer'), () => onOpen(run), WANTED),
    needs_review: action(
      t('runs.cardReview'),
      () => {
        goToFrame(frameId)
        onOpen(run)
      },
      WANTED,
    ),
    done: null,
    failed: isRetryable(run) && action(t('runs.retry'), act(retryRun)),
    stopped: action(t('runs.cardOpen'), () => onOpen(run)),
  }

  return (
    <div
      data-run-card={state}
      data-run-id={run.id}
      data-leaving={leaving || undefined}
      inert={leaving}
      /* one that leaves fades where it is, and what stands above comes down over it */
      className="group/card relative pt-2 transition-[margin-top] duration-normal ease-abyss data-[leaving]:-z-1 data-[leaving]:-mt-14"
    >
      <div className="glass pointer-events-auto relative flex h-12 animate-enter items-center gap-1 overflow-hidden rounded-card pr-2.5 pl-1.5 group-data-[leaving]/card:animate-exit">
        <Pressable
          layout="inline"
          focus="ring"
          /* it flies to its frame; one with none opens its run */
          title={frameId ? t('runs.goTo', { frame: names.get(frameId)! }) : undefined}
          onClick={() => (frameId ? goToFrame(frameId) : onOpen(run))}
          className="h-9 min-w-0 flex-1 cursor-pointer gap-3 rounded-control pr-1 pl-0.5 text-left max-sm:gap-2"
        >
          <CardTile run={run} />
          <span className="flex min-w-0 flex-1 flex-col">
            <b data-run-card-title="" className="truncate text-body font-medium text-ink" title={title}>
              {title}
            </b>
            {/* one line: with no room for both the time goes under it, unseen */}
            <span
              data-run-card-meta=""
              className="flex h-[1lh] flex-wrap overflow-hidden font-mono text-caption text-ink-3 tabular-nums"
              title={time ? `${words} · ${time}` : words}
            >
              <span className="max-w-full truncate">
                {state !== 'running' && <span className="sr-only">{stateWords(run, told, reader, t)} · </span>}
                {words}
              </span>
              {time && <span className="whitespace-pre">{` · ${time}`}</span>}
            </span>
          </span>
        </Pressable>
        {(reader.canEdit || state === 'stopped') && actions[state]}
        {state === 'done' && (
          <IconButton
            shape="round"
            data-run-dismiss=""
            aria-label={t('runs.dismiss')}
            className="size-7 flex-none"
            onClick={() => onDismiss(run.id)}
          >
            <XIcon className="size-3.5" />
          </IconButton>
        )}
        {on && (
          <span
            aria-hidden
            data-run-progress=""
            className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-[linear-gradient(90deg,transparent,var(--life))] transition-transform duration-slow ease-abyss"
            style={{ transform: `scaleX(${on.index / on.total})` }}
          />
        )}
      </div>
      {(state === 'failed' || state === 'needs_review') && (
        /* the two that stay until somebody acts can be put away, from the
           corner so that nothing moves; a finger has no hover to call it */
        <IconButton
          variant="frosted"
          shape="round"
          data-run-dismiss=""
          aria-label={t('runs.dismiss')}
          className="pointer-events-auto absolute top-0.5 -right-1.25 size-5 text-ink-2 opacity-0 group-hover/card:opacity-100 group-data-[leaving]/card:hidden before:absolute before:-top-2 before:-right-2 before:bottom-0 before:left-0 hover:text-ink focus-visible:opacity-100 pointer-coarse:opacity-100"
          onClick={() => onDismiss(run.id)}
        >
          <XIcon className="size-3" />
        </IconButton>
      )}
    </div>
  )
}
