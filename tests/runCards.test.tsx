// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Run, RunEvent, RunState } from '../shared/runs'
import type { Canvas, Presence } from '../shared/types'
import { aPlan, told } from './askRows'

/* The cards above the bar (docs/design/abyss.md, Run cards): which runs have
   one, in what order, for how long, and what each lets a person do. */

const calls = vi.hoisted(() => ({
  listRunPage: vi.fn(),
  stopRun: vi.fn(() => Promise.resolve({})),
  retryCard: vi.fn(() => Promise.resolve({})),
  retryChatAsk: vi.fn(() => Promise.resolve({})),
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'ann' } } }) } }))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return { ...actual, api: { ...actual.api, ...calls } }
})

const { ApiError } = await import('../src/lib/api')
const { useStore } = await import('../src/lib/store')
const { RunCards, CARD_LEAVES_MS, CARD_STAYS_MS } = await import('../src/lib/runCards')
const { RunCardStack } = await import('../src/components/editor/RunCardStack')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOW = 1_000_000

const run = (id: string, state: RunState, createdAt = 1, extra: Partial<Run> = {}): Run => ({
  id,
  canvasId: 'c',
  kind: 'task',
  agent: 'Diazo',
  owner: { name: 'Ann' },
  state,
  title: `Title of ${id}`,
  taskId: `card_${id}`,
  frameIds: [],
  attempt: 1,
  tokensIn: 0,
  tokensOut: 0,
  createdAt,
  startedAt: createdAt,
  ...extra,
})
/** The run of an ask, which has a conversation. */
const ask = (id: string, state: RunState, extra: Partial<Run> = {}) =>
  run(id, state, 1, { kind: 'chat', taskId: undefined, chatMessageId: id, ...extra })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  vi.clearAllMocks()
  calls.listRunPage.mockResolvedValue({ runs: [], counts: { needs_me: 0, working: 0, settled: 0 } })
})
afterEach(() => vi.useRealTimers())

describe('which runs have a card', () => {
  const order = (cards: InstanceType<typeof RunCards>) => cards.getSnapshot().map((card) => card.run.id)
  const gone = CARD_STAYS_MS + CARD_LEAVES_MS

  it('puts first what waits on a person, then what just ended, the work and the queue', () => {
    const cards = new RunCards('c')
    cards.hear(
      [
        run('q2', 'queued', 9),
        run('q1', 'queued', 8),
        run('w', 'running', 7),
        run('r1', 'needs_review', 5),
        run('r2', 'needs_review', 6),
        run('a2', 'needs_input', 4),
        run('a1', 'needs_input', 3),
        run('will fail', 'running', 2),
        run('will end', 'running', 1),
      ],
      { all: true },
    )
    cards.hear([run('will end', 'done', 1, { endedAt: 20 }), run('will fail', 'failed', 2, { endedAt: 10 })])
    expect(order(cards)).toEqual(['a1', 'a2', 'r2', 'r1', 'will fail', 'will end', 'w', 'q1', 'q2'])
  })

  it('hides no work behind failures nobody put away: the last one stays on top, the others go last', () => {
    const cards = new RunCards('c')
    cards.hear([run('f1', 'running', 1), run('f2', 'running', 2), run('w', 'running', 3), run('q', 'queued', 4)])
    cards.hear([run('f1', 'failed', 1, { endedAt: 5 })])
    expect(order(cards)).toEqual(['f1', 'f2', 'w', 'q'])
    cards.hear([run('f2', 'failed', 2, { endedAt: 6 })])
    expect(order(cards)).toEqual(['f2', 'w', 'q', 'f1'])
  })

  it('never brings back what had ended before the page opened, nor another canvas’s work', () => {
    const cards = new RunCards('c')
    cards.hear([run('d', 'done'), run('f', 'failed'), run('s', 'stopped')], { all: true })
    cards.hear([run('elsewhere', 'running', 1, { canvasId: 'other' })])
    expect(order(cards)).toEqual([])
  })

  it('lets a done and a stopped one go after 8 s, and keeps a failed one', () => {
    const cards = new RunCards('c')
    cards.hear([run('d', 'running'), run('s', 'running'), run('f', 'running')])
    cards.hear([run('d', 'done'), run('s', 'stopped'), run('f', 'failed')])
    vi.advanceTimersByTime(CARD_STAYS_MS - 1)
    expect(order(cards)).toHaveLength(3)
    vi.advanceTimersByTime(1)
    expect(cards.getSnapshot().filter((card) => card.leaving)).toHaveLength(2)
    vi.advanceTimersByTime(CARD_LEAVES_MS)
    expect(order(cards)).toEqual(['f'])
    vi.advanceTimersByTime(3_600_000)
    expect(order(cards)).toEqual(['f'])
    cards.dismiss('f')
    vi.advanceTimersByTime(CARD_LEAVES_MS)
    expect(order(cards)).toEqual([])
  })

  it('stops the clock while somebody looks at them, or nobody at the page', () => {
    const cards = new RunCards('c')
    cards.hear([run('d', 'running')])
    cards.hear([run('d', 'done')])
    vi.advanceTimersByTime(5000)
    cards.hold('pointer', true)
    cards.hold('page', true)
    vi.advanceTimersByTime(60_000)
    cards.hold('pointer', false)
    vi.advanceTimersByTime(60_000)
    expect(order(cards)).toEqual(['d'])
    cards.hold('page', false)
    vi.advanceTimersByTime(2999)
    expect(cards.getSnapshot()[0]!.leaving).toBe(false)
    vi.advanceTimersByTime(1 + CARD_LEAVES_MS)
    expect(order(cards)).toEqual([])
  })

  it('turns a failed card back into work on a retry, and forgets a run the room no longer lists', () => {
    const cards = new RunCards('c')
    cards.hear([run('a', 'running'), run('b', 'running')], { all: true })
    cards.hear([run('a', 'failed')])
    const again = run('a', 'queued', 1, { attempt: 2 })
    cards.hear([again])
    expect(cards.getSnapshot().map((card) => card.run.state)).toEqual(['running', 'queued'])
    vi.advanceTimersByTime(gone)
    cards.hear([again], { all: true })
    expect(order(cards)).toEqual(['a'])
  })

  it('puts a review away until its run moves, and its end then goes unsaid', () => {
    const cards = new RunCards('c')
    const away = (id: string) => {
      cards.dismiss(id)
      vi.advanceTimersByTime(CARD_LEAVES_MS)
    }
    cards.hear([run('a', 'needs_review'), run('b', 'needs_review')])
    away('a')
    away('b')
    cards.hear([run('a', 'needs_review', 1, { tokensOut: 5 })])
    expect(order(cards)).toEqual([])
    cards.hear([run('a', 'running'), run('b', 'done')])
    expect(order(cards)).toEqual(['a'])
  })

  it('moves no card under a pointer about to press', () => {
    const cards = new RunCards('c')
    cards.hear([run('r', 'needs_review'), run('w', 'running')])
    cards.hold('pointer', true)
    /* somebody else decided on it, and another agent asks */
    cards.hear([run('r', 'done'), run('asks', 'needs_input')])
    expect(order(cards)).toEqual(['r', 'w', 'asks'])
    cards.hold('pointer', false)
    expect(order(cards)).toEqual(['asks', 'r', 'w'])
  })
})

let container: HTMLDivElement
let root: Root
const onShowAll = vi.fn()
const onOpenThread = vi.fn()
const onOpenRun = vi.fn()
const show = (props: { hidden?: boolean; folded?: boolean } = {}) =>
  act(async () => root.render(<RunCardStack canvasId="c" {...{ onShowAll, onOpenThread, onOpenRun }} {...props} />))
const hear = (row: Run) => act(async () => useStore.getState().upsertRun(row))
const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms))
const card = (state: RunState) => container.querySelector<HTMLElement>(`[data-run-card="${state}"]`)
const title = (state: RunState) => card(state)!.querySelector('[data-run-card-title]')!.textContent
const meta = (state: RunState) => card(state)!.querySelector('[data-run-card-meta]')!.getAttribute('title')
const action = (state: RunState) => card(state)!.querySelector<HTMLButtonElement>('[data-run-card-action]')
const dismiss = (state: RunState) => card(state)!.querySelector<HTMLButtonElement>('[data-run-dismiss]')
const listed = () => [...container.querySelectorAll('[data-run-card]')].map((el) => el.getAttribute('data-run-id'))
const press = (el: HTMLElement | null | undefined) => act(async () => el!.click())

function open(role: 'edit' | 'view' = 'edit') {
  const frame = (id: string, name: string) => ({ id, name, x: 0, y: 0, width: 10, height: 10 })
  useStore.setState({
    canvas: {
      id: 'c',
      role,
      pages: [{ id: 'p', name: 'Page' }],
      frames: [frame('f1', 'Pricing'), frame('f2', 'Hero')],
    } as unknown as Canvas,
    runs: [],
    runHeard: null,
    runEvents: {},
    runEventsFloor: {},
    chat: [],
    presences: {},
    streams: {},
    pendingFrames: {},
    selectedIds: [],
    notice: null,
    limitWall: false,
  })
}
const agentAt = (name: string, extra: Partial<Presence>): Record<string, Presence> => ({
  [name]: { clientId: name, name, color: '#000', kind: 'agent', ...extra },
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  open()
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('a card', () => {
  it('says each state in its words, with its one action', async () => {
    await show()
    const at = NOW - 42_000
    const progress = { index: 2, total: 3, label: 'Pricing table' }
    const bar = () => container.querySelector<HTMLElement>('[data-run-progress]')
    await hear(run('w', 'running', at))
    expect(meta('running')).toBe('Diazo · working · 0:42')
    expect(bar()).toBeNull()
    await hear(run('w', 'running', at, { progress }))
    expect(title('running')).toBe('Title of w')
    expect(meta('running')).toBe('Diazo · step 2 of 3 · 0:42')
    expect(action('running')!.textContent).toBe('Stop')
    expect(bar()!.style.transform).toBe(`scaleX(${2 / 3})`)

    /* it keeps its steps while it waits, but is on none */
    await hear(run('w', 'needs_input', at, { progress }))
    expect(meta('needs_input')).toBe('Diazo · asked just now')
    expect(bar()).toBeNull()
    expect(action('needs_input')!.textContent).toBe('Answer')

    await hear(run('w', 'needs_review', at, { endedAt: NOW - 120_000, agent: 'Claude Code' }))
    expect(meta('needs_review')).toBe('Claude Code · 2m ago')
    expect(card('needs_review')!.querySelector('.sr-only')!.textContent).toContain('Ready for review')
    expect(action('needs_review')!.textContent).toBe('Review')

    await hear(run('w', 'done', at, { endedAt: at + 72_000, outcome: 'kept' }))
    expect(meta('done')).toBe('Diazo · kept · 1:12')
    expect(action('done')).toBeNull()
    expect(dismiss('done')).not.toBeNull()

    await hear(run('w', 'running', at))
    await hear(run('w', 'failed', at, { endedAt: at + 182_000, error: 'lost its session', agent: 'Codex' }))
    expect(meta('failed')).toBe('Codex · lost its session · 3:02')
    expect(action('failed')!.textContent).toBe('Retry')
    /* the server's sentences: the line names the agent once, and has no room for advice */
    const error = 'Diazo hit a snag before finishing. Retry when you are ready.'
    await hear(run('w', 'failed', at, { endedAt: at + 182_000, error }))
    expect(meta('failed')).toBe('Diazo · hit a snag · 3:02')
    await press(dismiss('failed'))
    await wait(CARD_LEAVES_MS)
    expect(card('failed')).toBeNull()
  })

  it('says a queued run’s place, which the runs list knows, or whom it waits for', async () => {
    const waits = run('q', 'queued', 1, { startedAt: undefined })
    calls.listRunPage.mockResolvedValue({
      runs: [{ ...waits, queuePosition: 1 }],
      counts: { needs_me: 0, working: 1, settled: 0 },
    })
    await show()
    await hear(waits)
    expect(meta('queued')).toBe('Diazo · next in line')
    expect(action('queued')!.textContent).toBe('Cancel')
    await press(action('queued'))
    expect(calls.stopRun).toHaveBeenCalledWith('q')
    await hear({ ...waits, route: { to: 'outside', agent: 'Claude Code' } })
    expect(meta('queued')).toBe('waits for Claude Code')
  })

  it('says what an outside agent is on while it works, then what the run is', async () => {
    await show()
    const own = (state: RunState) => run('x', state, 1, { kind: 'external', taskId: undefined, agent: 'Claude Code' })
    act(() => useStore.setState({ presences: agentAt('Claude Code', { status: 'Rewriting the headline' }) }))
    await hear(own('running'))
    expect(title('running')).toBe('Rewriting the headline')
    await hear(own('done'))
    expect(title('done')).toBe('Title of x')
  })

  it('names who stopped it when the room said so, and Open shows what it did', async () => {
    await show()
    await hear(run('s', 'running'))
    const stop = { runId: 's', seq: 1, at: 5, type: 'state', payload: { from: 'running', to: 'stopped', by: 'Alex' } }
    act(() => useStore.setState({ runEvents: { s: [stop as RunEvent] } }))
    await hear(run('s', 'stopped', 1, { endedAt: 20_001 }))
    expect(meta('stopped')).toBe('Diazo · stopped by Alex · 0:20')
    await press(action('stopped'))
    expect(onOpenRun).toHaveBeenCalledWith('s')
  })

  it('opens a question in its conversation, or on its run when it has none', async () => {
    await show()
    await hear(run('card', 'needs_input'))
    await press(action('needs_input'))
    expect(onOpenRun).toHaveBeenCalledWith('card')
    expect(onOpenThread).not.toHaveBeenCalled()
    act(() => useStore.setState({ runs: [] }))
    await hear(ask('m1', 'needs_input'))
    await press(action('needs_input'))
    expect(onOpenThread).toHaveBeenCalledWith('m1')
  })

  it('knows a plan from a question, on a page that has just opened too', async () => {
    const line = told('a1', 'Three screens', 2, { plan: aPlan() })
    act(() => useStore.setState({ chat: [line], runs: [ask('q1', 'needs_input', { startedAt: NOW - 60_000 })] }))
    await show()
    expect(meta('needs_input')).toBe('Diazo · proposed a plan · 1m ago')
    expect(action('needs_input')!.textContent).toBe('Review')
    expect(card('needs_input')!.querySelector('.sr-only')!.textContent).toContain('Needs your approval')
  })

  it('flies to its last frame, to the one its agent is on before that, or opens its run', async () => {
    const selected = () => useStore.getState().selectedIds
    const go = () => press(card('running')!.querySelector('button'))
    await show()
    await hear(run('w', 'running'))
    await go()
    expect(onOpenRun).toHaveBeenCalledWith('w')
    act(() => useStore.setState({ presences: agentAt('Diazo', { activeFrameId: 'f2' }) }))
    await go()
    expect(selected()).toEqual(['f2'])
    await hear(run('w', 'running', 1, { frameIds: ['f2', 'f1', 'deleted'] }))
    await go()
    expect(selected()).toEqual(['f1'])
    expect(onOpenRun).toHaveBeenCalledTimes(1)
  })

  it('stops one agent with a double click, not the next one too', async () => {
    const secondClick = (el: HTMLElement | null) =>
      act(async () => void el!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })))
    await show()
    await hear(run('one', 'running'))
    await hear(run('two', 'running', 2))
    await press(action('running'))
    expect(calls.stopRun.mock.calls).toEqual([['one']])
    await hear(run('one', 'stopped'))
    await secondClick(action('running'))
    expect(calls.stopRun).toHaveBeenCalledTimes(1)
    await hear(run('two', 'failed', 2))
    await secondClick(action('failed'))
    expect(calls.retryCard).not.toHaveBeenCalled()
    await press(action('failed'))
    expect(calls.retryCard).toHaveBeenCalledWith('c', 'card_two')
  })

  it('says in words why a Stop or a Retry failed', async () => {
    const notice = () => useStore.getState().notice
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await show()
    await hear(run('w', 'running'))
    calls.stopRun.mockRejectedValueOnce(new ApiError(409, JSON.stringify({ error: 'This run already ended' })))
    await press(action('running'))
    expect(notice()?.text).toBe('This run already ended')
    /* the free tier has its own wall */
    act(() => useStore.setState({ notice: null }))
    await hear(run('w', 'failed'))
    calls.retryCard.mockRejectedValueOnce(new ApiError(403, JSON.stringify({ error: 'resident_limit' })))
    await press(action('failed'))
    expect(notice()).toBeNull()
    expect(useStore.getState().limitWall).toBe(true)
  })

  it('gives a viewer no button that would be refused, and the way to Runs', async () => {
    open('view')
    await show()
    await hear(run('a', 'running'))
    await hear(run('b', 'needs_review', 2, { endedAt: NOW - 60_000 }))
    await hear(run('d', 'queued'))
    expect(listed()).toEqual(['b', 'a'])
    expect(meta('needs_review')).toBe('Diazo · ready for review · 1m ago')
    expect(container.querySelector('[data-run-card-action]')).toBeNull()
    await press(container.querySelector<HTMLElement>('[data-runs-more]'))
    expect(onShowAll).toHaveBeenCalled()
  })
})

describe('the stack', () => {
  it('shows two, then "n more", which opens the runs', async () => {
    await show()
    for (const id of ['a', 'b', 'd', 'e']) await hear(run(id, 'running', 2))
    expect(listed()).toHaveLength(2)
    const more = container.querySelector<HTMLElement>('[data-runs-more]')!
    expect(more.textContent).toBe('2 more')
    await press(more)
    expect(onShowAll).toHaveBeenCalled()
  })

  it('keeps its count behind Ask: a done card does not come back once its time is over', async () => {
    await show()
    await hear(run('d', 'running'))
    await show({ hidden: true })
    expect(container.querySelector('[data-run-cards]')).toBeNull()
    await hear(run('d', 'done'))
    await hear(run('f', 'running'))
    await hear(run('f', 'failed'))
    await wait(CARD_STAYS_MS)
    await wait(CARD_LEAVES_MS)
    await show()
    expect(listed()).toEqual(['f'])
  })

  describe('lets a done card go', () => {
    const over = (el: Element, pointerType = 'mouse') =>
      act(async () => void el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType })))
    const cards = () => container.querySelector('[data-run-cards]')!
    const ends = async (id: string) => {
      await hear(run(id, 'running'))
      await hear(run(id, 'done'))
      await wait(CARD_STAYS_MS)
      await wait(CARD_LEAVES_MS)
    }

    it('after Ask opened from the stack, under the pointer and the focus', async () => {
      await show()
      await hear(run('q', 'needs_input'))
      await over(cards())
      act(() => action('needs_input')!.focus())
      /* the section goes, and no leave and no blur come with it */
      await show({ hidden: true })
      await show()
      await ends('d')
      expect(card('done')).toBeNull()
    })

    it('after the button that had the focus went with its state', async () => {
      await show()
      await hear(run('w', 'running'))
      act(() => action('running')!.focus())
      await hear(run('w', 'done'))
      expect(document.activeElement).toBe(document.body)
      await wait(CARD_STAYS_MS)
      await wait(CARD_LEAVES_MS)
      expect(card('done')).toBeNull()
    })

    it('after a tap, which leaves no pointer behind', async () => {
      await show()
      await hear(run('w', 'running'))
      await over(cards(), 'touch')
      await ends('d')
      expect(card('done')).toBeNull()
    })

    it('but not while the pointer or the keyboard is on the stack', async () => {
      await show()
      await hear(run('w', 'running'))
      await over(cards())
      await ends('d')
      expect(card('done')).not.toBeNull()
      await over(document.body)
      act(() => action('running')!.focus())
      await wait(80_000)
      expect(card('done')).not.toBeNull()
      act(() => action('running')!.blur())
      await over(document.body)
      await hear(run('w', 'running', 1, { tokensOut: 1 }))
      await wait(CARD_STAYS_MS)
      await wait(CARD_LEAVES_MS)
      expect(card('done')).toBeNull()
    })
  })
})

/* The one line the cards fold into while the properties are open: it has no
   second line to name the agent, so its title says who draws what. */
describe('the folded line', () => {
  async function line(presences: Record<string, Presence>, agent = 'Diazo', others = 0) {
    const row = run('w', 'running', 1, { agent, title: 'Adding the yearly toggle', frameIds: ['f2', 'f1'] })
    const more = Array.from({ length: others }, (_, i) => run(`o${i}`, 'queued', 2 + i))
    act(() => useStore.setState({ runs: [row, ...more], presences }))
    await show({ folded: true })
    return container.querySelector('[data-runs-folded]')?.textContent
  }

  it('names the agent and the frame it draws', async () => {
    expect(await line(agentAt('Diazo', { activeFrameId: 'f1' }))).toBe('Diazo is drafting Pricing')
  })

  it('counts the runs behind it, and opens them all', async () => {
    expect(await line(agentAt('Diazo', { activeFrameId: 'f1' }), 'Diazo', 2)).toBe('Diazo is drafting Pricing2 more')
    await press(container.querySelector<HTMLElement>('[data-runs-folded]'))
    expect(onShowAll).toHaveBeenCalled()
  })

  it('keeps the run’s own words while its agent is on another frame', async () => {
    expect(await line(agentAt('Diazo', { activeFrameId: 'f2' }))).toBe('Adding the yearly toggle')
  })

  it('keeps the run’s own words for another agent’s work on the frame', async () => {
    expect(await line(agentAt('Diazo', { activeFrameId: 'f1' }), 'Claude Code')).toBe('Adding the yearly toggle')
  })

  it('says in words what a mark says to the eye', async () => {
    act(() => useStore.setState({ runs: [run('q', 'needs_input')] }))
    await show({ folded: true })
    expect(container.querySelector('[data-runs-folded] .sr-only')!.textContent).toBe('Needs your answer')
  })
})
