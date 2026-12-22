import { useEffect, useState, type ReactNode } from 'react'
import type { AgentTask } from '../../../shared/types'
import { approvalCategory } from '../../../shared/frameStatuses'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { api } from '../../lib/api'
import { taskFrameId } from '../../lib/taskFrame'
import { timeAgo } from '../../lib/time'
import { formatClock, reportLimit } from '../../lib/agentUi'
import { useT } from '../../lib/i18n'
import { cn } from '@/lib/utils'
import { cardsWaiting } from '../../lib/runs'
import { frameNote } from '../../lib/frameRuns'
import { JellyGlyph } from '../abyss/JellyGlyph'
import { Button } from '../ui/button'
import { Pressable } from '../ui/pressable'
import { IconButton } from '../ui/icon-button'
import { AlertIcon, CheckIcon, ClockIcon, StopIcon, XIcon } from '../ui/icons'

/* The agent's work, stacked 12px above the bar (Abyss rule 3): a 48px glass
   card per task that needs a look, two at most, then "n more", which opens
   the whole list in Ask. A card is one line of title and one of meta, its
   state on a small tile, and one quiet action: working (the jelly, step x of
   y, the time, Stop), waiting on an answer (Answer), ready for review
   (Review), done (dismiss), or failed (Retry). Done cards leave on their own
   after a while; a failed one stays until it is dismissed. While the
   properties are open the selection has the floor: the stack folds into one
   28px line, the most pressing task and how many more. */

/** cards shown before "n more" */
const SHOWN = 2
/** a finished task keeps its card this long */
const DONE_FOR_MS = 2 * 60_000
/** a task whose frame waits for review keeps its card this long */
const REVIEW_FOR_MS = 60 * 60_000
/** a failure keeps its card this long, unless dismissed */
const FAILED_FOR_MS = 60 * 60_000

export type TaskCardKind = 'working' | 'question' | 'review' | 'done' | 'failed'

export interface TaskCard {
  task: AgentTask
  kind: TaskCardKind
  frameId?: string
  frameName?: string
  /** its run waits on the person: Ask holds what to answer or decide */
  waits?: boolean
}

type State = ReturnType<typeof useStore.getState>

/** The cards the stack would show, most pressing first: a question, then
 *  working, then ready for review, then failed, then done; one card per frame
 *  for the finished. */
export function taskCards(s: State, now: number, dismissed: ReadonlySet<string> = new Set()): TaskCard[] {
  const frames = s.canvas?.frames ?? []
  const cards: TaskCard[] = []
  const seenFrames = new Set<string>()
  const waiting = cardsWaiting(s.runs)
  /* the store keeps the newest task first */
  for (const task of s.tasks) {
    if (!task.agentName || dismissed.has(task.id)) continue
    const frameId = taskFrameId(task, s)
    const frame = frameId ? frames.find((f) => f.id === frameId) : undefined
    const base = { task, frameId, frameName: frame?.name }
    const run = waiting.get(task.id)
    if (run?.state === 'needs_input') {
      cards.push({ ...base, kind: 'question', waits: true })
      continue
    }
    if (!task.endedAt && !task.failedAt) {
      cards.push({ ...base, kind: 'working' })
      continue
    }
    if (frameId && seenFrames.has(frameId)) continue
    if (frameId) seenFrames.add(frameId)
    if (task.failedAt) {
      if (now - task.failedAt < FAILED_FOR_MS) cards.push({ ...base, kind: 'failed' })
      continue
    }
    const ended = task.endedAt ?? now
    if (run && now - ended < REVIEW_FOR_MS) cards.push({ ...base, kind: 'review', waits: true })
    else if (frame && approvalCategory(frame.approval) === 'review' && now - ended < REVIEW_FOR_MS)
      cards.push({ ...base, kind: 'review' })
    else if (now - ended < DONE_FOR_MS) cards.push({ ...base, kind: 'done' })
  }
  const rank: Record<TaskCardKind, number> = { question: 0, working: 1, review: 2, failed: 3, done: 4 }
  return cards.sort((a, b) => rank[a.kind] - rank[b.kind])
}

/** A clock for the cards: ticks every second while something runs, else every 15. */
function useNow(fast: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), fast ? 1000 : 15_000)
    return () => window.clearInterval(timer)
  }, [fast])
  return now
}

function goToFrame(frameId: string | undefined) {
  if (!frameId) return
  const s = useStore.getState()
  s.select(frameId)
  s.requestFlyTo(frameId)
}

/** What a card's state looks like when no agent is at work: its colour's tint
 *  under a dot (something waits on you) or a glyph (it is over). */
const TILES: Record<Exclude<TaskCardKind, 'working'>, { tint: string; mark: ReactNode }> = {
  question: {
    tint: 'bg-warn/14',
    mark: (
      <span className="size-[9px] rounded-pill bg-warn shadow-[0_0_0_4px_color-mix(in_srgb,var(--warn)_18%,transparent)]" />
    ),
  },
  review: {
    tint: 'bg-signal/14',
    mark: (
      <span className="size-[9px] rounded-pill bg-signal shadow-[0_0_0_4px_color-mix(in_srgb,var(--signal)_18%,transparent),0_0_14px_var(--signal)]" />
    ),
  },
  done: { tint: 'bg-ok/12 text-ok', mark: <CheckIcon className="size-4" /> },
  failed: { tint: 'bg-danger/12 text-danger', mark: <AlertIcon className="size-4" /> },
}

/** A card's state on its 32px tile; the folded line draws it small, without the tint. */
function CardTile({ card, small = false }: { card: TaskCard; small?: boolean }) {
  const t = useT()
  if (card.kind === 'working')
    return (
      <JellyGlyph
        size={small ? 20 : 32}
        label={t('editor.taskWorking', { name: card.task.agentName })}
        className={cn('shadow-none', small ? 'bg-transparent' : 'bg-fill')}
      />
    )
  const { tint, mark } = TILES[card.kind]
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

/** A card's first line: what the agent is on, or what came out of it. */
function cardTitle({ task, kind, frameName }: TaskCard, t: ReturnType<typeof useT>): string {
  if (kind === 'review') return t('editor.taskReady', { frame: frameName ?? task.status })
  if (kind === 'failed') return task.failureReason ?? task.status
  return task.status
}

/** The folded line has no second line to name the agent: while it draws a
 *  frame, the title says who draws what. */
function foldedTitle(s: State, card: TaskCard, t: ReturnType<typeof useT>): string {
  const { kind, task, frameId, frameName } = card
  const note = kind === 'working' && frameId ? frameNote(s, frameId) : undefined
  if (frameName && note?.kind === 'drafting' && note.agent === task.agentName)
    return t('editor.taskDrafting', { name: note.agent, frame: frameName })
  return cardTitle(card, t)
}

export function AgentTaskStack({
  onShowAll,
  folded = false,
  className,
}: {
  onShowAll: () => void
  /** one line instead of the cards, while the properties are open */
  folded?: boolean
  className?: string
}) {
  const t = useT()
  /* the store slices the cards read (tasks, frames, where agents are)
     re-render the stack; the cards are cheap to derive on each one */
  const tasks = useStore((s) => s.tasks)
  const canvas = useStore((s) => s.canvas)
  const presences = useStore((s) => s.presences)
  const streams = useStore((s) => s.streams)
  const runs = useStore((s) => s.runs)
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set())
  const running = tasks.some((task) => task.agentName && !task.endedAt && !task.failedAt)
  const now = useNow(running)
  const state = { ...useStore.getState(), tasks, canvas, presences, streams, runs }
  const cards = taskCards(state, now, dismissed)
  if (!cards.length) return null
  const first = cards[0]!
  if (folded)
    return (
      <Pressable
        layout="inline"
        focus="ring"
        data-tasks-folded={first.kind}
        title={t('editor.taskMoreTitle')}
        onClick={onShowAll}
        className={cn(
          'glass press pointer-events-auto mb-1 h-7 max-w-[340px] animate-enter gap-2 rounded-pill pr-3 pl-1.5 text-body text-ink-2 hover:over-fill-2',
          className,
        )}
      >
        <CardTile card={first} small />
        <span className="min-w-0 truncate text-ink">{foldedTitle(state, first, t)}</span>
        {cards.length > 1 && (
          <span className="flex-none tabular-nums">{t('editor.taskMore', { count: cards.length - 1 })}</span>
        )}
      </Pressable>
    )
  const shown = cards.slice(0, SHOWN)
  const more = cards.length - shown.length
  const dismiss = (id: string) => setDismissed((prev) => new Set(prev).add(id))
  return (
    <section
      aria-label={t('editor.tasksLabel')}
      data-agent-tasks=""
      className={cn(
        /* on a phone the stack keeps to the left and leaves the zoom pill
           its corner above the bar's right end */
        'pointer-events-none mb-1 flex w-[min(340px,calc(100vw-16px))] flex-col gap-2 max-sm:w-[min(340px,calc(100vw-88px))] max-sm:self-start',
        className,
      )}
    >
      {more > 0 && (
        <Pressable
          layout="inline"
          focus="ring"
          data-tasks-more=""
          title={t('editor.taskMoreTitle')}
          onClick={onShowAll}
          className="glass press pointer-events-auto h-6 gap-1.5 self-center rounded-pill px-2.5 font-mono text-caption text-ink-2 hover:over-fill-2 hover:text-ink"
        >
          <ClockIcon className="size-3" />
          {t('editor.taskMore', { count: more })}
        </Pressable>
      )}
      {shown.map((card) => (
        <TaskCardView
          key={card.task.id}
          card={card}
          now={now}
          onDismiss={() => dismiss(card.task.id)}
          onOpen={onShowAll}
        />
      ))}
    </section>
  )
}

function TaskCardView({
  card,
  now,
  onDismiss,
  onOpen,
}: {
  card: TaskCard
  now: number
  onDismiss: () => void
  /** opens Ask, where what the card waits on is answered or decided */
  onOpen: () => void
}) {
  const t = useT()
  const canvasId = useStore((s) => s.canvas?.id)
  const canEdit = useStore(canEditOpenCanvas)
  const { task, kind, frameId } = card
  const owned = !!task.queuedBy && !!canvasId && canEdit
  const steps = task.pipeline && task.pipeline.length > 1 ? task.pipeline.length : 0
  const step = Math.min(steps, (task.stage ?? 0) + 1)
  const start = task.runStartedAt ?? task.startedAt

  const title = cardTitle(card, t)
  const meta: string[] = [task.agentName]
  if (kind === 'working') {
    if (steps) meta.push(t('editor.taskStep', { step, total: steps }))
    meta.push(formatClock(now - start))
  } else {
    const at = task.failedAt ?? task.endedAt
    if (at) meta.push(timeAgo(at))
  }

  /* one quiet action per card: Stop, Review or Retry; a finished card that
     has none can be dismissed, a failed one too while the pointer is on it */
  let action: ReactNode = null
  const quiet = 'press h-7 flex-none gap-1.5 rounded-pill px-2.5 text-body hover:bg-fill-2'
  if (kind === 'working') {
    if (owned)
      action = (
        <Button
          variant="bare"
          size="sm"
          className={cn(quiet, 'text-ink-2 hover:text-ink')}
          onClick={(e) => {
            e.stopPropagation()
            api.stopCard(canvasId, task.id).catch(console.error)
          }}
        >
          <StopIcon size={12} />
          {t('editor.taskStop')}
        </Button>
      )
  } else if (kind === 'question') {
    if (owned)
      action = (
        <Button
          variant="bare"
          size="sm"
          className={cn(quiet, 'bg-fill-2 text-action-ink hover:bg-fill-3 hover:text-action-ink')}
          onClick={(e) => {
            e.stopPropagation()
            onOpen()
          }}
        >
          {t('editor.taskAnswer')}
        </Button>
      )
  } else if (kind === 'review') {
    action = (
      <Button
        variant="bare"
        size="sm"
        className={cn(quiet, 'bg-fill-2 text-action-ink hover:bg-fill-3 hover:text-action-ink')}
        onClick={(e) => {
          e.stopPropagation()
          goToFrame(frameId)
          if (card.waits) onOpen()
        }}
      >
        {t('editor.taskReview')}
      </Button>
    )
  } else if (kind === 'failed' && owned) {
    action = (
      <Button
        variant="bare"
        size="sm"
        className={cn(quiet, 'text-ink-2 hover:text-ink')}
        onClick={(e) => {
          e.stopPropagation()
          api.retryCard(canvasId, task.id).catch(reportLimit)
        }}
      >
        {t('editor.taskRetry')}
      </Button>
    )
  }
  const dismissable = kind === 'done' || kind === 'failed'

  return (
    <div
      data-task-card={kind}
      className="group/card glass pointer-events-auto relative flex h-12 animate-enter items-center gap-1 overflow-hidden rounded-card pr-2.5 pl-1.5"
    >
      <Pressable
        layout="inline"
        focus="ring"
        disabled={!frameId}
        onClick={() => goToFrame(frameId)}
        className="h-9 min-w-0 flex-1 cursor-pointer gap-3 rounded-control pr-1 pl-0.5 text-left disabled:cursor-default"
      >
        <CardTile card={card} />
        <span className="flex min-w-0 flex-1 flex-col">
          <b data-task-title="" className="truncate text-body font-medium text-ink" title={title}>
            {title}
          </b>
          <span data-task-meta="" className="truncate font-mono text-caption text-ink-3 tabular-nums">
            {kind === 'done'
              ? `${t('editor.taskDone')} · `
              : kind === 'failed'
                ? `${t('editor.taskFailed')} · `
                : kind === 'question'
                  ? `${t('panels.runNeedsInput')} · `
                  : ''}
            {meta.join(' · ')}
          </span>
        </span>
      </Pressable>
      {action}
      {dismissable && (
        <IconButton
          size="sm"
          shape="round"
          aria-label={t('editor.taskDismiss')}
          className={cn(
            'size-7 flex-none',
            action && 'opacity-0 group-hover/card:opacity-100 group-focus-within/card:opacity-100',
          )}
          onClick={onDismiss}
        >
          <XIcon />
        </IconButton>
      )}
      {kind === 'working' && steps > 0 && (
        <span
          aria-hidden
          className="absolute bottom-0 left-0 h-0.5 bg-[linear-gradient(90deg,transparent,var(--life))] transition-[width] duration-slow ease-abyss"
          style={{ width: `${Math.round((step / steps) * 100)}%` }}
        />
      )}
    </div>
  )
}
