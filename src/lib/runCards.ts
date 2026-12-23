/**
 * Which runs have a card above the bar, in what order and for how long
 * (docs/design/abyss.md, Run cards). A run that is open has one. One that ends
 * while this page watches keeps it: a failure until somebody puts it away, a
 * finished or a stopped run for a moment. What had ended before the page
 * opened never comes back as a card.
 */
import { isOpen, type Run, type RunState } from '../../shared/runs'
import { runsWaiting } from './runs'

/** Cards shown before "n more". */
export const CARDS_SHOWN = 2
/** How long a finished or a stopped run keeps its card. */
export const CARD_STAYS_MS = 8_000
/** How long a card takes to leave: it fades, and what stood above it comes down (--dur-base). */
export const CARD_LEAVES_MS = 200

export interface RunCard {
  run: Run
  leaving: boolean
}

/** Why the cards stand still: the pointer or the keyboard is on them, or
 *  nobody is looking at the page. */
export type CardHold = 'pointer' | 'keyboard' | 'page'

interface Ended {
  run: Run
  /** what is left of its time, counted from `since` while the clock runs */
  left: number
  since: number
  timer?: ReturnType<typeof setTimeout>
}

const goesAlone = (state: RunState) => state === 'done' || state === 'stopped'

/** The most pressing first: what waits on a person (questions, the oldest on
 *  top, the newest reviews, the last failure), what has just ended, what works,
 *  the queue. Older failures close the stack: nobody put them away, and they
 *  hide no work. */
function inOrder(open: readonly Run[], ended: readonly Run[]): Run[] {
  const under = (state: RunState) => open.filter((run) => run.state === state).sort((a, b) => a.createdAt - b.createdAt)
  const latest = [...ended].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
  const failed = latest.filter((run) => !goesAlone(run.state))
  return [
    ...runsWaiting(open),
    ...failed.slice(0, 1),
    ...latest.filter((run) => goesAlone(run.state)),
    ...under('running'),
    ...under('queued'),
    ...failed.slice(1),
  ]
}

export class RunCards {
  private readonly open = new Map<string, Run>()
  private readonly ended = new Map<string, Ended>()
  /** open runs somebody put away, until they move */
  private readonly away = new Set<string>()
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly held = new Set<CardHold>()
  private readonly listeners = new Set<() => void>()
  private cards: readonly RunCard[] = []

  constructor(readonly canvasId: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  getSnapshot = () => this.cards

  /** Rows as they are now. `all`: a run missing from them is no longer open. */
  hear(runs: readonly Run[], { all = false } = {}) {
    let changed = false
    if (all) {
      const ids = new Set(runs.map((run) => run.id))
      for (const id of [...this.open.keys()]) if (!ids.has(id)) changed = this.forget(id) || changed
    }
    for (const run of runs) if (run.canvasId === this.canvasId) changed = this.place(run) || changed
    if (changed) this.publish()
  }

  /** Fade a card out. A run still open has one again once it moves. */
  dismiss = (runId: string) => {
    if (this.leaving.has(runId)) return
    this.leaving.set(
      runId,
      setTimeout(() => {
        if (this.open.has(runId)) this.away.add(runId)
        this.forget(runId, this.open.has(runId))
        this.publish()
      }, CARD_LEAVES_MS),
    )
    this.publish()
  }

  /** Stop the clock of the cards that go on their own, or let it run on. */
  hold(why: CardHold, on: boolean) {
    if (this.held.has(why) === on) return
    if (on) this.held.add(why)
    else this.held.delete(why)
    for (const card of this.ended.values()) {
      if (this.held.size) this.pause(card)
      else this.count(card)
    }
    /* what the pointer held in place takes its own again */
    if (why === 'pointer' && !on) this.publish()
  }

  private place(run: Run): boolean {
    const before = this.open.get(run.id)
    if (before === run) return false
    if (isOpen(run.state)) {
      /* asked for again, or moved since it was put away: it is news */
      if (before?.state !== run.state) this.forget(run.id)
      this.open.set(run.id, run)
      return true
    }
    const ended = this.ended.get(run.id)
    if (ended) {
      /* its cost or its outcome, written after it ended */
      ended.run = run
      return true
    }
    if (!before) return false
    const seen = !this.away.has(run.id)
    this.forget(run.id)
    if (!seen) return false
    const card: Ended = { run, left: CARD_STAYS_MS, since: Date.now() }
    this.ended.set(run.id, card)
    this.count(card)
    return true
  }

  /** Drop everything held about a run, but the run itself if it `stays`. */
  private forget(runId: string, stays = false): boolean {
    clearTimeout(this.leaving.get(runId))
    clearTimeout(this.ended.get(runId)?.timer)
    this.leaving.delete(runId)
    const had = this.ended.delete(runId)
    if (stays) return had
    this.away.delete(runId)
    return this.open.delete(runId) || had
  }

  private count(card: Ended) {
    if (!goesAlone(card.run.state) || card.timer !== undefined || this.held.size) return
    card.since = Date.now()
    card.timer = setTimeout(() => this.dismiss(card.run.id), card.left)
  }

  private pause(card: Ended) {
    if (card.timer === undefined) return
    clearTimeout(card.timer)
    card.timer = undefined
    card.left = Math.max(0, card.left - (Date.now() - card.since))
  }

  private publish() {
    const open = [...this.open.values()].filter((run) => !this.away.has(run.id))
    const next = inOrder(
      open,
      [...this.ended.values()].map(({ run }) => run),
    )
    /* nothing trades places under a pointer about to press: Stop is one press */
    if (this.held.has('pointer')) {
      const place = new Map(this.cards.map(({ run }, i) => [run.id, i]))
      const at = (run: Run) => place.get(run.id) ?? this.cards.length
      next.sort((a, b) => at(a) - at(b))
    }
    this.cards = next.map((run) => ({ run, leaving: this.leaving.has(run.id) }))
    for (const listener of this.listeners) listener()
  }
}
