/**
 * The canvas's runs as Ask lists them: pages, counts and places in line from
 * `GET /api/canvases/:id/run-list`, each row kept current by the room
 * (docs/runs.md, The runs list).
 *
 * The room sends a run on every change, but not the counts nor who is next in
 * line. Those come from the first page, read again after a change: once for a
 * burst of them, never once per event.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { filterOf, type ListedRun, type RunFilter, type RunListPage, type RunListQuery } from '../../shared/runList'
import { isOpen, type Run } from '../../shared/runs'
import { api } from './api'
import { runsWaiting } from './runs'
import { useStore } from './store'

/** What the list is narrowed to; nothing for every run of every agent. */
export interface RunsShown {
  filter?: RunFilter
  agent?: string
}

export type RunCounts = Record<RunFilter, number>

interface Paging {
  /** its first page has been read */
  read: boolean
  /** set when older runs follow */
  cursor?: string
  /** the oldest run read so far, while older ones follow */
  last?: Run
  loading: boolean
  failed: boolean
}

export interface RunListSnapshot {
  /** every run known, newest first; `runsIn` keeps the ones a view shows */
  runs: readonly ListedRun[]
  paging: Readonly<Record<string, Paging>>
  /** by agent, the empty string for all of them */
  counts: Readonly<Record<string, RunCounts>>
  /** runs opened today, on the whole canvas */
  today?: number
}

const PAGE = 50
/** the most a page holds (server/runList.ts, RUN_LIST_MAX) */
const OPEN_PAGE = 200
/** a burst of changes is one read, this long after its first */
const SETTLE_MS = 300
/** and reads are at least this far apart */
const APART_MS = 1500
/** a place in line moves with other canvases' work, which this room does not hear of */
const QUEUE_MS = 20_000

const UNREAD: Paging = { read: false, loading: false, failed: false }
const EMPTY: RunListSnapshot = { runs: [], paging: {}, counts: {} }

export const viewKey = ({ filter, agent }: RunsShown) => `${filter ?? ''}|${agent ?? ''}`

export const shows = ({ filter, agent }: RunsShown, run: Run) =>
  (!filter || filterOf(run.state) === filter) && (!agent || run.agent === agent)

/** Newest first, a tie settled by id as the server does. */
const newestFirst = (a: Run, b: Run) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)

/** The runs a view shows. Another view may have read further back: those
 *  older runs wait for this one's own pages, which would otherwise show a
 *  list with holes in it. Open runs stand above the days, whatever their age. */
export function runsIn({ runs, paging }: RunListSnapshot, view: RunsShown): ListedRun[] {
  const last = paging[viewKey(view)]?.last
  return runs.filter((run) => shows(view, run) && (!last || isOpen(run.state) || newestFirst(run, last) <= 0))
}

/** The view can be drawn: a page of it, or of a wider one, has been read. The
 *  room's own rows come sooner but are not all of them, and the page would
 *  push others in between. When it cannot be read they are all there is. */
export function canShow({ paging }: RunListSnapshot, view: RunsShown): boolean {
  return [view, { agent: view.agent }, {}].some((wider) => {
    const page = paging[viewKey(wider)]
    return !!page && (page.read || page.failed)
  })
}

export interface RunGroups {
  needs: ListedRun[]
  working: ListedRun[]
  /** settled runs by the day they were asked for, the latest day first */
  days: { day: number; runs: ListedRun[] }[]
}

/** The list as it reads: what waits for a person (questions and plans, the
 *  oldest on top, then the newest reviews), what works (running, then the
 *  queue with the next in line first), then the rest by day. */
export function groupRuns(runs: readonly ListedRun[]): RunGroups {
  const under = (state: Run['state']) => runs.filter((run) => run.state === state)
  const days: RunGroups['days'] = []
  for (const run of runs) {
    if (isOpen(run.state)) continue
    const day = new Date(run.createdAt).setHours(0, 0, 0, 0)
    const last = days.at(-1)
    if (last?.day === day) last.runs.push(run)
    else days.push({ day, runs: [run] })
  }
  return {
    needs: runsWaiting(runs),
    working: [...under('running'), ...under('queued').reverse()],
    days,
  }
}

/** What a change must differ in for the counts or the places to have moved. */
const standing = (run: Run) =>
  `${run.state}|${run.agent}|${run.attempt}|${run.route?.to ?? ''}|${run.route?.agent ?? ''}`

function startOfToday(): number {
  return new Date().setHours(0, 0, 0, 0)
}

type ReadPage = (canvasId: string, query: RunListQuery) => Promise<RunListPage>

export class RunList {
  private snapshot = EMPTY
  private readonly rows = new Map<string, ListedRun>()
  /** when the room last changed a row, on `clock`: a page asked for before it is older news */
  private readonly heardAt = new Map<string, number>()
  private clock = 0
  private readonly listeners = new Set<() => void>()
  private view: RunsShown = {}
  private timer: ReturnType<typeof setTimeout> | undefined
  private queueTimer: ReturnType<typeof setInterval> | undefined
  private lastRead = 0
  private refreshing = false
  private stale = false
  private active = false

  constructor(
    readonly canvasId: string,
    private readonly read: ReadPage = api.listRunPage,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  getSnapshot = () => this.snapshot

  /** The list is on screen: what it holds is shown at once and read again. */
  start() {
    this.active = true
    void this.refresh()
    this.queueTimer = setInterval(() => {
      const waiting = this.snapshot.runs.some((run) => run.queuePosition !== undefined)
      if (waiting && !document.hidden) this.schedule()
    }, QUEUE_MS)
  }

  stop() {
    this.active = false
    clearTimeout(this.timer)
    clearInterval(this.queueTimer)
    this.timer = undefined
  }

  /** Narrow the list. A view seen for the first time reads its first page; one
   *  come back to is shown as it was, and read again behind it. */
  show(view: RunsShown) {
    this.view = view
    const { read, loading } = this.pagingOf(view)
    if (loading) return
    if (read) this.schedule()
    else void this.page(view)
  }

  /** The next older page of the view on screen, or the page that failed. */
  more() {
    const { cursor, loading } = this.pagingOf(this.view)
    if (!loading) void this.page(this.view, cursor)
  }

  /** The room's rows: each replaces the one held, whatever page it came from. */
  hear(runs: readonly Run[]) {
    let moved = false
    let changed = false
    for (const run of runs) {
      if (run.canvasId !== this.canvasId) continue
      const held = this.rows.get(run.id)
      if (held && sameRun(held, run)) continue
      const steady = !!held && standing(held) === standing(run)
      /* the place holds while the run waits where it did */
      const place = steady ? held.queuePosition : undefined
      this.rows.set(run.id, place === undefined ? run : { ...run, queuePosition: place })
      this.heardAt.set(run.id, ++this.clock)
      changed = true
      moved ||= !steady
    }
    if (changed) this.publish({})
    if (moved) this.schedule()
  }

  /** Read the first page again: the counts, the places, what was missed. */
  async refresh(): Promise<void> {
    if (this.refreshing) {
      this.stale = true
      return
    }
    this.refreshing = true
    this.lastRead = Date.now()
    clearTimeout(this.timer)
    this.timer = undefined
    const view = this.view
    await Promise.all([this.page(view), ...(view.agent ? [this.countEveryone()] : [])])
    this.refreshing = false
    if (this.stale) this.schedule()
  }

  private schedule() {
    if (!this.active) return
    if (this.refreshing) {
      this.stale = true
      return
    }
    this.stale = false
    this.timer ??= setTimeout(
      () => {
        this.timer = undefined
        void this.refresh()
      },
      Math.max(SETTLE_MS, this.lastRead + APART_MS - Date.now()),
    )
  }

  /** A run moved since the last read began: the first page is read again soon.
   *  Its counts would be older news, and the open runs come with that read. */
  private get readComing(): boolean {
    return this.stale || this.timer !== undefined
  }

  private pagingOf(view: RunsShown): Paging {
    return this.snapshot.paging[viewKey(view)] ?? UNREAD
  }

  private setPaging(view: RunsShown, change: Partial<Paging>) {
    this.publish({ paging: { ...this.snapshot.paging, [viewKey(view)]: { ...this.pagingOf(view), ...change } } })
  }

  private publish(change: Partial<RunListSnapshot>) {
    this.snapshot = { ...this.snapshot, ...change, runs: [...this.rows.values()].sort(newestFirst) }
    for (const listener of this.listeners) listener()
  }

  private async page(view: RunsShown, cursor?: string): Promise<void> {
    const askedAt = this.clock
    this.setPaging(view, { loading: true, failed: false })
    try {
      const page = await this.read(this.canvasId, {
        ...view,
        limit: PAGE,
        ...(cursor ? { cursor } : { since: startOfToday() }),
      })
      this.receive(view, page, askedAt, cursor)
      if (!cursor && !this.readComing) await this.readOpen(view.agent, page.counts)
    } catch (err) {
      console.error('[runs] could not read the runs', err)
      this.setPaging(view, { loading: false, failed: true })
    }
  }

  private receive(view: RunsShown, page: RunListPage, askedAt: number, cursor?: string) {
    const listed = new Set(page.runs.map((run) => run.id))
    if (!cursor) this.forget(view, listed, page.nextCursor ? page.runs.at(-1) : undefined, askedAt)
    this.keep(page.runs, askedAt)
    /* a first page read again leaves the reader where they had scrolled to */
    const reached = cursor || !this.pagingOf(view).read
    const end = { cursor: page.nextCursor, last: page.nextCursor ? page.runs.at(-1) : undefined }
    this.publish({
      counts: { ...this.snapshot.counts, [view.agent ?? '']: page.counts },
      ...(page.totals ? { today: page.totals.runs } : {}),
    })
    this.setPaging(view, { read: true, loading: false, ...(reached ? end : {}) })
  }

  private keep(runs: readonly ListedRun[], askedAt: number) {
    for (const run of runs) {
      if ((this.heardAt.get(run.id) ?? 0) <= askedAt) this.rows.set(run.id, run)
    }
  }

  /** Runs held where the page should have them and does not: gone, or no
   *  longer in the state this browser last heard. */
  private forget(view: RunsShown, listed: ReadonlySet<string>, last: Run | undefined, askedAt: number) {
    for (const [id, run] of this.rows) {
      const covered = shows(view, run) && (!last || newestFirst(run, last) < 0)
      if (covered && !listed.has(id) && (this.heardAt.get(id) ?? 0) <= askedAt) this.rows.delete(id)
    }
  }

  /** Runs that wait or work stand above the days, however old they are: when
   *  the counts say there are others than the ones held, they are read. */
  private async readOpen(agent: string | undefined, counts: RunCounts) {
    const others = (['needs_me', 'working'] as const).filter(
      (filter) =>
        this.snapshot.runs.filter((run) => shows({ filter, agent }, run)).length !==
        Math.min(counts[filter], OPEN_PAGE),
    )
    await Promise.all(
      others.map(async (filter) => {
        const askedAt = this.clock
        const page = await this.read(this.canvasId, { filter, agent, limit: OPEN_PAGE })
        const last = page.nextCursor ? page.runs.at(-1) : undefined
        this.forget({ filter, agent }, new Set(page.runs.map((run) => run.id)), last, askedAt)
        this.keep(page.runs, askedAt)
        this.publish({})
      }),
    )
  }

  /** Every agent's runs are counted too, whichever one is shown. */
  private async countEveryone() {
    try {
      const { counts } = await this.read(this.canvasId, { limit: 1 })
      this.publish({ counts: { ...this.snapshot.counts, '': counts } })
    } catch (err) {
      console.error('[runs] could not count the runs', err)
    }
  }
}

/** Same row, whatever place in line the held one was given. */
function sameRun(held: ListedRun, run: Run): boolean {
  if (held === run) return true
  const { queuePosition: _place, ...row } = held
  return JSON.stringify(row) === JSON.stringify(run)
}

/* one list per canvas, so a list left and come back to is still there */
const lists = new Map<string, { list: RunList; users: number; unhear: () => void }>()

function listOf(canvasId: string) {
  let entry = lists.get(canvasId)
  if (!entry) {
    entry = { list: new RunList(canvasId), users: 0, unhear: () => {} }
    lists.set(canvasId, entry)
  }
  return entry
}

function join(canvasId: string): () => void {
  const entry = listOf(canvasId)
  entry.users++
  if (entry.users === 1) {
    const { list } = entry
    list.hear(useStore.getState().runs)
    entry.unhear = useStore.subscribe((s, before) => {
      if (s.runs !== before.runs) list.hear(s.runs)
      if (s.runHeard && s.runHeard !== before.runHeard) list.hear([s.runHeard])
      /* what happened while the room was away came with no event */
      if (s.connected && !before.connected) void list.refresh()
    })
    list.start()
  }
  return () => {
    entry.users--
    if (entry.users > 0) return
    entry.list.stop()
    entry.unhear()
  }
}

/** The canvas's run list, live while a component that asked for it is mounted. */
export function useRunList(canvasId: string): { list: RunList; snapshot: RunListSnapshot } {
  const { list } = listOf(canvasId)
  const snapshot = useSyncExternalStore(list.subscribe, list.getSnapshot)
  useEffect(() => join(canvasId), [canvasId])
  return { list, snapshot }
}
