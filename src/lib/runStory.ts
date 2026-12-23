/**
 * One run from its first event to now, for its detail: the pages of
 * `GET /api/runs/:id` from the start, then what the room tells. The store
 * keeps only the newest runs and a bounded tail of each one's events; this
 * holds the whole of the one that is open.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { firstGap, mergeRunEvents, type Run, type RunEvent, type RunPage } from '../../shared/runs'
import { ApiError, api } from './api'
import { useStore } from './store'

export interface RunStorySnapshot {
  run?: Run
  /** in order from the first; whole once `read` */
  events: readonly RunEvent[]
  read: boolean
  failed: boolean
  /** the server no longer has it, or this person may not see it */
  gone: boolean
}

type ReadRun = (runId: string, after: number) => Promise<RunPage>

/** The last seq held with nothing missing before it. */
function wholeUpTo(events: readonly RunEvent[]): number {
  return (firstGap(events) ?? (events.at(-1)?.seq ?? 0) + 1) - 1
}

/** Most live events follow the last one held; anything else is a real merge. */
function add(held: readonly RunEvent[], more: readonly RunEvent[]): readonly RunEvent[] {
  const next = held.length
  if (more.every((event, i) => event.seq === next + i + 1) && (held.at(-1)?.seq ?? 0) === next)
    return more.length ? [...held, ...more] : held
  return mergeRunEvents(held, more)
}

export class RunStory {
  private snapshot: RunStorySnapshot = { events: [], read: false, failed: false, gone: false }
  private readonly listeners = new Set<() => void>()
  private reading = false
  private again = false
  /** rows heard from the room: a page asked for before one is older news */
  private heard = 0

  constructor(
    readonly runId: string,
    private readonly fetchPage: ReadRun = api.getRun,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  getSnapshot = () => this.snapshot

  /** Read what follows the events held, page after page. */
  async catchUp(): Promise<void> {
    if (this.reading) {
      this.again = true
      return
    }
    this.reading = true
    this.publish({ failed: false })
    try {
      do {
        this.again = false
        for (let after: number | undefined = wholeUpTo(this.snapshot.events); after !== undefined;) {
          const heard = this.heard
          const page: RunPage = await this.fetchPage(this.runId, after)
          this.publish({
            events: add(this.snapshot.events, page.events),
            gone: false,
            ...(heard === this.heard ? { run: page.run } : {}),
          })
          after = page.nextAfter
        }
      } while (this.again)
      this.publish({ read: true })
    } catch (err) {
      const gone = err instanceof ApiError && (err.status === 404 || err.status === 403)
      if (!gone) console.error('[runs] could not read the run', this.runId, err)
      this.publish({ failed: !gone, gone })
    }
    this.reading = false
  }

  /** The row as the room last sent it. */
  hearRun(run: Run | null | undefined) {
    if (run?.id !== this.runId || run === this.snapshot.run) return
    this.heard++
    this.publish({ run })
  }

  /** Live events, or the store's copy of them: only what is new is kept. */
  hearEvents(events: readonly RunEvent[] | undefined) {
    if (!events?.length) return
    const last = this.snapshot.events.at(-1)?.seq ?? 0
    const news = events.at(-1)!.seq > last ? events.filter((event) => event.seq > last) : []
    if (!news.length) return
    this.publish({ events: add(this.snapshot.events, news) })
    if (firstGap(this.snapshot.events) !== undefined) void this.catchUp()
  }

  private publish(change: Partial<RunStorySnapshot>) {
    this.snapshot = { ...this.snapshot, ...change }
    for (const listener of this.listeners) listener()
  }
}

/** The run's whole story, live while the caller is mounted. */
export function useRunStory(runId: string): RunStorySnapshot & { retry: () => void } {
  const [story] = useState(() => new RunStory(runId))
  const snapshot = useSyncExternalStore(story.subscribe, story.getSnapshot)
  useEffect(() => {
    const held = useStore.getState()
    story.hearRun(held.runs.find((run) => run.id === runId))
    /* the room may hold it from the first event: shown at once, then checked */
    if (held.runEvents[runId]?.[0]?.seq === 1) story.hearEvents(held.runEvents[runId])
    void story.catchUp()
    return useStore.subscribe((s, before) => {
      if (s.runs !== before.runs) story.hearRun(s.runs.find((run) => run.id === runId))
      if (s.runHeard !== before.runHeard) story.hearRun(s.runHeard)
      if (s.runEvents !== before.runEvents) story.hearEvents(s.runEvents[runId])
      /* what happened while the room was away came with no event */
      if (s.connected && !before.connected) void story.catchUp()
    })
  }, [story, runId])
  return useMemo(() => ({ ...snapshot, retry: () => void story.catchUp() }), [snapshot, story])
}
