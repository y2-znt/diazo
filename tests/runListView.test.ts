// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { filterOf, type ListedRun, type RunListPage, type RunListQuery } from '../shared/runList.ts'
import type { RunState } from '../shared/runs.ts'
import { canShow, groupRuns, RunList, runsIn, type RunsShown } from '../src/lib/runList.ts'

/* The data of the list of runs (src/lib/runList.ts) against a small server: pages by
   cursor, counts, places in line, and the room's rows arriving meanwhile. */

const row = (id: string, state: RunState, createdAt: number, extra: Partial<ListedRun> = {}): ListedRun => ({
  id,
  canvasId: 'c',
  kind: 'task',
  agent: 'Diazo',
  owner: { name: 'Ann' },
  state,
  title: id,
  frameIds: [],
  attempt: 1,
  tokensIn: 0,
  tokensOut: 0,
  createdAt,
  ...extra,
})

/** What `GET /api/canvases/:id/run-list` answers from these rows. */
class Server {
  rows: ListedRun[] = []
  asked: RunListQuery[] = []
  down = false
  /** set to hold every answer until it is called */
  gate: Promise<void> | undefined

  read = async (_canvasId: string, query: RunListQuery): Promise<RunListPage> => {
    this.asked.push(query)
    const answer = this.answer(query)
    await this.gate
    if (this.down) throw new Error('down')
    return answer
  }

  private answer({ filter, agent, limit = 50, cursor, since }: RunListQuery): RunListPage {
    const mine = this.rows.filter((run) => !agent || run.agent === agent).sort((a, b) => b.createdAt - a.createdAt)
    const all = mine.filter((run) => !filter || filterOf(run.state) === filter)
    const from = cursor ? all.findIndex((run) => run.id === cursor) + 1 : 0
    const runs = all.slice(from, from + limit)
    const count = (f: string) => mine.filter((run) => filterOf(run.state) === f).length
    return {
      runs,
      counts: { needs_me: count('needs_me'), working: count('working'), settled: count('settled') },
      ...(from + limit < all.length ? { nextCursor: runs.at(-1)!.id } : {}),
      ...(since === undefined ? {} : { totals: { runs: mine.length, tokensIn: 0, tokensOut: 0 } }),
    } as RunListPage
  }
}

let server: Server
let list: RunList
const flush = () => vi.advanceTimersByTimeAsync(0)
const ids = (view: RunsShown = {}) => runsIn(list.getSnapshot(), view).map((run) => run.id)
const settled = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => row(`d${from + i}`, 'done', 10_000 - from - i))

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  server = new Server()
  list = new RunList('c', server.read)
})
afterEach(() => {
  list.stop()
  vi.useRealTimers()
})

describe('pages', () => {
  it('reads older runs when asked, and stops at the end', async () => {
    server.rows = settled(120)
    list.start()
    await flush()
    expect(ids()).toHaveLength(50)
    expect(list.getSnapshot().today).toBe(120)
    list.more()
    list.more()
    await flush()
    expect(ids()).toHaveLength(100)
    list.more()
    await flush()
    expect(ids()).toHaveLength(120)
    expect(list.getSnapshot().paging['|']!.cursor).toBeUndefined()
    expect(server.asked).toHaveLength(3)
  })

  it('shows no holes in one filter when another was read further back', async () => {
    server.rows = Array.from({ length: 160 }, (_, i) => row(`r${i}`, i % 2 ? 'done' : 'failed', 10_000 - i))
    list.start()
    await flush()
    list.show({ agent: 'Diazo' })
    await flush()
    list.more()
    await flush()
    /* the agent's view reached r99; the whole list still ends where its own page did */
    expect(ids({ agent: 'Diazo' })).toHaveLength(100)
    expect(ids()).toEqual(server.rows.slice(0, 50).map((run) => run.id))
  })

  it('waits for a page before it draws the rows the room sent first', async () => {
    server.rows = [...settled(3), row('asked', 'needs_input', 5)]
    const drawn = (view: RunsShown = {}) => canShow(list.getSnapshot(), view)
    list.hear([server.rows[3]!])
    expect(drawn()).toBe(false)
    list.start()
    await flush()
    expect(drawn()).toBe(true)
    /* a filter is drawn from the whole list until its own page comes */
    expect(drawn({ filter: 'needs_me' })).toBe(true)
  })

  it('draws what the room sent when no page can be read', async () => {
    server.down = true
    list.hear([row('asked', 'needs_input', 5)])
    list.start()
    await flush()
    expect(canShow(list.getSnapshot(), {})).toBe(true)
    expect(ids()).toEqual(['asked'])
  })

  it('reads the open runs an old page would hide, whatever their age', async () => {
    server.rows = [...settled(60), row('old question', 'needs_input', 1), row('old work', 'running', 2)]
    list.start()
    await flush()
    const { needs, working } = groupRuns(runsIn(list.getSnapshot(), {}))
    expect(needs.map((run) => run.id)).toEqual(['old question'])
    expect(working.map((run) => run.id)).toEqual(['old work'])
    expect(ids()).toHaveLength(52)
  })

  it('says a first page failed, and reads it again when asked', async () => {
    server.rows = settled(2)
    server.down = true
    list.start()
    await flush()
    expect(list.getSnapshot().paging['|']).toMatchObject({ read: false, failed: true })
    server.down = false
    list.more()
    await flush()
    expect(ids()).toHaveLength(2)
    expect(list.getSnapshot().paging['|']).toMatchObject({ read: true, failed: false })
  })
})

describe('what the room tells', () => {
  it('moves the row at once, and reads the counts once for a burst', async () => {
    server.rows = [row('a', 'queued', 5, { queuePosition: 1 })]
    list.start()
    await flush()
    const before = server.asked.length
    for (const state of ['running', 'needs_input', 'running'] as const) {
      list.hear([row('a', state, 5)])
      expect(list.getSnapshot().runs[0]!.state).toBe(state)
    }
    for (let i = 0; i < 40; i++) list.hear([row('a', 'running', 5, { tokensIn: i })])
    server.rows = [row('a', 'running', 5, { tokensIn: 39 })]
    await vi.advanceTimersByTimeAsync(5000)
    expect(server.asked.length - before).toBe(1)
    expect(list.getSnapshot().counts['']).toEqual({ needs_me: 0, working: 1, settled: 0 })
  })

  it('reads nothing for a change that moves neither a count nor a place', async () => {
    server.rows = [row('a', 'running', 5)]
    list.start()
    await flush()
    const before = server.asked.length
    for (let i = 1; i < 200; i++) list.hear([row('a', 'running', 5, { tokensIn: i, frameIds: [`f${i}`] })])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(server.asked).toHaveLength(before)
  })

  it('reads the old open runs though a run at work reached its next step meanwhile', async () => {
    server.rows = [row('w', 'running', 20_000), ...settled(60), row('old question', 'needs_input', 1)]
    let open = () => {}
    server.gate = new Promise((resolve) => (open = resolve))
    list.hear([server.rows[0]!])
    list.start()
    list.hear([row('w', 'running', 20_000, { progress: { index: 2, total: 5, label: 'Pricing table' } })])
    open()
    await flush()
    expect(ids({ filter: 'needs_me' })).toEqual(['old question'])
  })

  it('leaves the old open runs to the read a change has coming', async () => {
    server.rows = [row('w', 'running', 20_000), ...settled(60), row('old question', 'needs_input', 1)]
    let open = () => {}
    server.gate = new Promise((resolve) => (open = resolve))
    list.hear([server.rows[0]!])
    list.start()
    server.rows[0] = row('w', 'needs_review', 20_000)
    list.hear([server.rows[0]!])
    open()
    await flush()
    expect(server.asked).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(ids({ filter: 'needs_me' })).toEqual(['w', 'old question'])
  })

  it('keeps what it heard over a page asked for before', async () => {
    server.rows = [row('a', 'running', 5)]
    let open = () => {}
    server.gate = new Promise((resolve) => (open = resolve))
    list.start()
    list.hear([row('a', 'done', 5, { endedAt: 9 })])
    list.hear([row('b', 'running', 6)])
    open()
    await flush()
    expect(list.getSnapshot().runs.map((run) => [run.id, run.state])).toEqual([
      ['b', 'running'],
      ['a', 'done'],
    ])
  })

  it('drops a run the server no longer lists, and ignores another canvas’s', async () => {
    server.rows = [row('a', 'done', 5), row('b', 'done', 4)]
    list.start()
    await flush()
    list.hear([row('elsewhere', 'running', 9, { canvasId: 'other' })])
    server.rows = [row('a', 'done', 5)]
    await list.refresh()
    expect(ids()).toEqual(['a'])
  })

  it('keeps the reader’s place when the first page is read again', async () => {
    server.rows = settled(120)
    list.start()
    await flush()
    list.more()
    await flush()
    list.hear([row('new', 'running', 20_000)])
    server.rows.push(row('new', 'running', 20_000))
    await vi.advanceTimersByTimeAsync(3000)
    expect(ids()).toHaveLength(101)
    list.more()
    await flush()
    expect(ids()).toHaveLength(121)
  })

  it('reads the places again now and then while a run waits in line, not otherwise', async () => {
    server.rows = [row('a', 'queued', 5, { queuePosition: 3 })]
    list.start()
    await flush()
    const before = server.asked.length
    server.rows = [row('a', 'queued', 5, { queuePosition: 1 })]
    await vi.advanceTimersByTimeAsync(25_000)
    expect(list.getSnapshot().runs[0]!.queuePosition).toBe(1)
    expect(server.asked.length - before).toBe(1)
    list.hear([row('a', 'done', 5)])
    server.rows = [row('a', 'done', 5)]
    await vi.advanceTimersByTimeAsync(5000)
    const after = server.asked.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(server.asked).toHaveLength(after)
  })
})

describe('groups', () => {
  it('puts the questions first, the oldest on top, then the newest reviews', () => {
    const rows = [
      row('new review', 'needs_review', 4),
      row('new question', 'needs_input', 3),
      row('old review', 'needs_review', 2),
      row('old question', 'needs_input', 1),
    ]
    expect(groupRuns(rows).needs.map((run) => run.id)).toEqual([
      'old question',
      'new question',
      'new review',
      'old review',
    ])
  })

  it('puts the running before the queue, the next in line first, then the days', () => {
    const today = new Date(2026, 11, 21, 15).getTime()
    const yesterday = new Date(2026, 11, 20, 23).getTime()
    const rows = [
      row('q2', 'queued', today + 3),
      row('q1', 'queued', today + 2),
      row('w', 'running', today + 1),
      row('d', 'done', today),
      row('f', 'failed', yesterday),
    ]
    const { working, days } = groupRuns(rows)
    expect(working.map((run) => run.id)).toEqual(['w', 'q1', 'q2'])
    expect(days.map((day) => day.runs.map((run) => run.id))).toEqual([['d'], ['f']])
  })
})
