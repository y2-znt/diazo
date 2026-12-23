// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { filterOf, type ListedRun, type RunListQuery } from '../shared/runList'
import type { Run, RunEvent, RunEventBody, RunState } from '../shared/runs'
import type { DuelView } from '../shared/duel'
import { aCanvas, aFrame, eventsOf } from './askRows'

/* The runs in Ask as a person uses them: narrow the list, open one, act on it,
   come back to where they were (src/components/ask/AskRuns.tsx). */

const calls = vi.hoisted(() => ({
  listRunPage: vi.fn(),
  getRun: vi.fn(),
  getRunFrames: vi.fn(() => Promise.resolve({ frames: [] })),
  stopRun: vi.fn(() => Promise.resolve({})),
  retryCard: vi.fn(() => Promise.resolve({})),
  setCardRoute: vi.fn(),
  listDuels: vi.fn((): Promise<unknown[]> => Promise.resolve([])),
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'ben' } } }) } }))
vi.mock('../src/lib/workspaceName', () => ({ useWorkspaceName: () => 'Studio Demo' }))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return { ...actual, api: { ...actual.api, ...calls } }
})

const { ApiError } = await import('../src/lib/api')
const { openRun } = await import('../src/lib/runsView')
const { useStore } = await import('../src/lib/store')
const { AskRuns } = await import('../src/components/ask/AskRuns')
const { TooltipProvider } = await import('../src/components/ui/tooltip')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let rows: ListedRun[]
/* a list is kept per canvas for as long as the page lives: each case has its own */
let canvasId = 'c0'
let cases = 0
const onAsk = vi.fn()

const NOW = new Date(2026, 11, 21, 15).getTime()
const row = (id: string, state: RunState, minutesAgo: number, extra: Partial<ListedRun> = {}): ListedRun => ({
  id,
  canvasId,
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
  createdAt: NOW - minutesAgo * 60_000,
  startedAt: NOW - minutesAgo * 60_000,
  ...(filterOf(state) === 'settled' ? { endedAt: NOW - minutesAgo * 60_000 + 48_000 } : {}),
  ...extra,
})

const OPENED: RunEventBody = { type: 'state', payload: { from: null, to: 'queued' } }

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(NOW)
  vi.clearAllMocks()
  calls.listRunPage.mockImplementation((_id: string, { filter, agent }: RunListQuery) => {
    const mine = rows.filter((run) => !agent || run.agent === agent)
    const count = (f: string) => mine.filter((run) => filterOf(run.state) === f).length
    return Promise.resolve({
      runs: mine.filter((run) => !filter || filterOf(run.state) === filter).sort((a, b) => b.createdAt - a.createdAt),
      counts: { needs_me: count('needs_me'), working: count('working'), settled: count('settled') },
      totals: { runs: 3, costUsd: 9.99 },
    })
  })
  calls.getRun.mockImplementation((id: string) =>
    Promise.resolve({ run: rows.find((run) => run.id === id), events: eventsOf([OPENED], id) }),
  )
  open('edit')
  rows = [
    row('ask', 'needs_input', 4),
    row('works', 'running', 1, { agent: 'Codex', costUsd: 0.05 }),
    row('waits', 'queued', 0, { startedAt: undefined, queuePosition: 1 }),
    row('kept', 'done', 60, { costUsd: 0.38, tokensIn: 41_200, tokensOut: 6800, effort: 'high', model: 'x/model' }),
    row('broke', 'failed', 60 * 26, { agent: 'Codex', error: 'lost its session' }),
  ]
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

/** A canvas nobody has listed yet, as this person sees it. */
function open(role: 'edit' | 'view', frames = [aFrame('f1', { name: 'Pricing' }), aFrame('f2', { name: 'Hero' })]) {
  canvasId = `c${++cases}`
  useStore.setState({
    canvas: aCanvas(role, { id: canvasId, frames }),
    runs: [],
    runHeard: null,
    runEvents: {},
    runEventsFloor: {},
    tasks: [],
    notice: null,
    flyTo: null,
    hoveredLayer: null,
    selectedId: null,
    selectedIds: [],
  })
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)]
const listed = () => all('[data-run-row]').map((el) => el.dataset.runRow)
const groups = () => all('[data-run-group]').map((el) => el.getAttribute('aria-label'))
const press = (el: HTMLElement | null | undefined) => act(async () => el!.click())
const key = (el: Element | null, name: string) =>
  act(async () => {
    el!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
  })
const show = () =>
  act(async () =>
    root.render(
      <TooltipProvider>
        <AskRuns canvasId={canvasId} onClose={() => {}} onAsk={onAsk} />
      </TooltipProvider>,
    ),
  )
const again = async (role: 'edit' | 'view') => {
  act(() => root.unmount())
  root = createRoot(container)
  open(role)
  rows = rows.map((run) => ({ ...run, canvasId }))
}
const hear = (run: Run) => act(async () => useStore.getState().upsertRun(run))
const happens = (id: string, bodies: RunEventBody[]) =>
  act(async () => useStore.getState().addRunEvents(id, eventsOf([OPENED, ...bodies], id) as RunEvent[]))
const detail = async (id: string) => {
  await show()
  await press($(`[data-run-row="${id}"]`))
}
const figures = () => all('[data-run-figures] > div').map((el) => [...el.children].map((part) => part.textContent))
/** its non-breaking spaces read as plain ones */
const about = () => $('[data-run-about]')!.textContent!.replaceAll('\u00a0', ' ')

describe('the list', () => {
  it('groups what needs a person, what works, then the days, with the server’s counts', async () => {
    await show()
    expect(groups()).toEqual(['Needs you', 'Working', 'Earlier today', 'Yesterday'])
    expect(listed()).toEqual(['ask', 'works', 'waits', 'kept', 'broke'])
    expect(all('[data-run-count]').map((el) => el.textContent)).toEqual(['5', '1', '2', '2'])
    expect($('[data-run-row="waits"]')!.textContent).toContain('next in line')
    expect($('[data-run-row="broke"]')!.textContent).toContain('lost its session')
    expect($('[data-runs-foot]')!.textContent).toBe('3 runs today·Studio Demo')
  })

  it('never shows what a run cost', async () => {
    await show()
    expect(container.textContent).not.toMatch(/\$|cost/i)
  })

  it('asks nothing of a reader', async () => {
    await again('view')
    await show()
    expect(groups()[0]).toBe('Needs someone')
    expect($('[data-run-filter="needs_me"]')!.textContent).toContain('Needs someone')
    expect($('[data-run-row="ask"]')!.textContent).toContain('Needs an answer')
  })

  it('narrows to a filter, and says so when it holds nothing', async () => {
    await show()
    await press($('[data-run-filter="working"]'))
    expect(listed()).toEqual(['works', 'waits'])
    rows = rows.filter((run) => run.state !== 'needs_input')
    await press($('[data-run-filter="needs_me"]'))
    await vi.waitFor(() => expect($('[data-runs-empty]')?.textContent).toBe('Nothing needs you.'))
  })

  it('narrows to one agent', async () => {
    await show()
    await key($('[data-run-agent]'), 'Enter')
    const codex = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
      (el) => el.textContent === 'Codex',
    )
    await press(codex)
    expect(listed()).toEqual(['works', 'broke'])
    expect(all('[data-run-count]').map((el) => el.textContent)).toEqual(['2', '0', '1', '1'])
  })

  it('moves a run as the room tells, without a reload', async () => {
    rows = [row('a', 'queued', 0, { startedAt: undefined, queuePosition: 1 })]
    await show()
    const where = []
    for (const state of ['running', 'needs_review', 'done'] as const) {
      rows = [row('a', state, 0)]
      await hear(rows[0]!)
      expect($('[data-run-row="a"]')!.dataset.runState).toBe(state)
      where.push(groups()[0])
    }
    expect(where).toEqual(['Working', 'Needs you', 'Earlier today'])
  })

  it('walks its rows with the arrows, which the canvas does not hear', async () => {
    await show()
    const canvas = vi.fn()
    window.addEventListener('keydown', canvas)
    await act(async () => $('[data-run-row="ask"]')!.focus())
    await key(document.activeElement, 'ArrowDown')
    expect(document.activeElement).toBe($('[data-run-row="works"]'))
    await key(document.activeElement, 'End')
    expect(document.activeElement).toBe($('[data-run-row="broke"]'))
    expect(canvas).not.toHaveBeenCalled()
    window.removeEventListener('keydown', canvas)
    /* Tab leaves the list from the row it is on, one stop for them all */
    expect(all('[data-run-row][tabindex="0"]').map((el) => el.dataset.runRow)).toEqual(['broke'])
  })

  it('outlines a row’s frame under the pointer, and lets go of it', async () => {
    rows = [row('a', 'done', 1, { frameIds: ['gone', 'f1'] })]
    await show()
    const over = (type: string) =>
      act(async () => void $('[data-run-row="a"]')!.dispatchEvent(new PointerEvent(type, { bubbles: true })))
    await over('pointerover')
    expect(useStore.getState().hoveredLayer?.frameId).toBe('f1')
    await press($('[data-run-row="a"]'))
    expect(useStore.getState().hoveredLayer).toBeNull()
  })

  it('teaches with nothing to list, and has nothing to filter then', async () => {
    rows = []
    await show()
    expect($('[data-runs-empty]')!.textContent).toContain('No runs yet')
    expect($('[data-run-filter]')).toBeNull()
    await hear(row('a', 'running', 0))
    expect(listed()).toEqual(['a'])
    expect($('[data-run-filter]')).not.toBeNull()
  })

  it('offers to try again when it could not be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    calls.listRunPage.mockRejectedValueOnce(new Error('down'))
    await show()
    expect($('[data-runs-failed]')).not.toBeNull()
    rows = [row('a', 'done', 1)]
    await press($('[data-runs-failed] button'))
    expect(listed()).toEqual(['a'])
  })

  it('opens on the model duels still to settle, for who can settle them', async () => {
    const entry = { provider: 'x', model: 'm', runner: { effort: 'high' }, exists: true, status: 'done' }
    const duel = {
      id: 'd',
      brief: 'A calmer pricing page',
      results: [
        { ...entry, label: 'Opus', frameId: 'f1', costUsd: 0.38, durationMs: 151_000 },
        { ...entry, label: 'Astra', frameId: 'f2', status: 'running' },
      ],
    } as unknown as DuelView
    calls.listDuels.mockResolvedValue([duel])
    await show()
    expect($('[data-duels]')!.textContent).toContain('$0.38 · 2:31 · High')
    expect($('[data-duels] button')!.hasAttribute('disabled')).toBe(true)
    await again('view')
    await show()
    expect($('[data-duels]')).toBeNull()
    calls.listDuels.mockResolvedValue([])
  })

  it('goes back to the conversation', async () => {
    await show()
    await press($('[data-ask-back]'))
    expect(onAsk).toHaveBeenCalledOnce()
  })
})

describe('one run', () => {
  it('opens in the list’s place and gives the filter and the focus back', async () => {
    await show()
    await press($('[data-run-filter="settled"]'))
    await press($('[data-run-row="broke"]'))
    expect($('[data-run-detail]')!.dataset.runDetail).toBe('failed')
    expect($('[data-run-id]')!.textContent).toBe('broke')
    expect(document.activeElement).toBe($('[data-run-back]'))
    await key($('[data-run-back]'), 'Escape')
    expect($('[data-run-detail]')).toBeNull()
    expect(document.activeElement).toBe($('[data-run-row="broke"]'))
    expect($('[data-run-filter="settled"]')!.dataset.state).toBe('on')
    expect(listed()).toEqual(['kept', 'broke'])
  })

  it('says what it took: the cost to an editor only', async () => {
    await detail('kept')
    expect(figures()).toEqual([
      ['Model', 'x/model'],
      ['Duration', '0:48'],
      ['Tokens', '41k in · 6.8k out'],
      ['Cost', '$0.38'],
      ['Effort', 'High'],
    ])
    await again('view')
    await detail('kept')
    expect(figures().map(([what]) => what)).toEqual(['Model', 'Duration', 'Tokens', 'Effort'])
    expect($('[data-run-detail]')!.textContent).not.toContain('$')
  })

  it('leaves out what an outside agent did not say; how long it took ends the line of its names', async () => {
    await detail('broke')
    expect($('[data-run-figures]')).toBeNull()
    expect(about()).toMatch(/^Codex for Ann · started .*13:00 · 0:48$/)
  })

  it('says at the top why it failed, and that no step was kept', async () => {
    calls.getRun.mockImplementation((id: string) =>
      Promise.resolve({ run: rows.find((run) => run.id === id), events: [] }),
    )
    await detail('broke')
    expect($('[data-run-why]')!.textContent).toBe('lost its session')
    expect($('[data-run-story]')!.textContent).toBe('No steps were recorded for this run.')
  })

  it('offers what its state allows, and a reader nothing', async () => {
    const offered = async (id: string) => {
      await press($('[data-run-back]'))
      await press($(`[data-run-row="${id}"]`))
      return ['stop', 'retry', 'route'].filter((name) => $(`[data-run-${name}]`))
    }
    await detail('kept')
    expect(await offered('works')).toEqual(['stop'])
    expect($('[data-run-stop]')!.textContent).toBe('Stop')
    expect(await offered('waits')).toEqual(['stop', 'route'])
    expect($('[data-run-stop]')!.textContent).toBe('Cancel')
    expect(await offered('broke')).toEqual(['retry'])
    await press($('[data-run-retry]'))
    expect(calls.retryCard).toHaveBeenCalledWith(canvasId, 'card_broke')

    await again('view')
    await detail('kept')
    expect(await offered('works')).toEqual([])
    expect(await offered('waits')).toEqual([])
    expect(await offered('broke')).toEqual([])
  })

  it('takes a double click on Stop for one stop, not for a retry after it', async () => {
    await detail('works')
    await press($('[data-run-stop]'))
    expect(calls.stopRun).toHaveBeenCalledExactlyOnceWith('works')
    await hear({ ...rows[1]!, state: 'stopped', endedAt: NOW })
    await act(
      async () => void $('[data-run-retry]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })),
    )
    expect(calls.retryCard).not.toHaveBeenCalled()
  })

  it('leaves a waiting card for an outside agent, and says who took it when it is too late', async () => {
    await detail('waits')
    const choose = async (words: string) => {
      await key($('[data-run-route]'), 'Enter')
      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
      await press(items.find((el) => el.textContent!.includes(words)))
    }
    calls.setCardRoute.mockResolvedValueOnce({})
    await choose('Only Codex')
    expect(calls.setCardRoute).toHaveBeenCalledWith(canvasId, 'card_waits', { to: 'outside', agent: 'Codex' })
    calls.setCardRoute.mockRejectedValueOnce(
      new ApiError(409, JSON.stringify({ error: 'Claude Code already took this card' })),
    )
    await choose('Any outside agent')
    expect($('[data-run-problem]')!.textContent).toBe('Claude Code already took this card')
  })

  it('follows the run while it is open', async () => {
    await detail('works')
    await happens('works', [
      { type: 'step_start', payload: { stepId: 's', tool: 'edit_frame_html', summary: 'Edit Pricing' } },
    ])
    expect($('[data-run-story]')!.textContent).toContain('Edit Pricing')
    expect($('[data-run-story] [data-run-mark="running"]')).not.toBeNull()
    await hear({ ...rows[1]!, state: 'done', endedAt: NOW })
    expect($('[data-run-detail]')!.dataset.runDetail).toBe('done')
    expect($('[data-run-stop]')).toBeNull()
  })

  it('leads to the frame a line is about, and to all it touched', async () => {
    rows = [row('a', 'running', 1, { frameIds: ['f1'] })]
    await detail('a')
    await happens('a', [
      { type: 'step_start', payload: { stepId: 's', tool: 'get_frame', summary: 'Read Pricing', frameId: 'f1' } },
      { type: 'step_end', payload: { stepId: 's', tool: 'get_frame', ok: true } },
      {
        type: 'step_start',
        payload: { stepId: 'u', tool: 'edit_frame_html', summary: 'Set the tiers', frameId: 'f2' },
      },
      { type: 'step_end', payload: { stepId: 'u', tool: 'edit_frame_html', ok: true } },
      { type: 'step_start', payload: { stepId: 'v', tool: 'edit_frame_html', summary: 'Edit Old', frameId: 'gone' } },
      { type: 'frame_touched', payload: { frameId: 'gone', name: 'Old' } },
    ])
    const [read, wrote, lost] = all('[data-run-line]').slice(1)
    /* the name the words end on is the way there; other words get it beside them */
    expect(read!.querySelector('button')!.textContent).toBe('Pricing')
    await press(read!.querySelector('button'))
    expect(useStore.getState().selectedId).toBe('f1')
    expect(wrote!.textContent).toMatch(/Set the tiersHero$/)
    await press(wrote!.querySelector('button'))
    expect(useStore.getState().selectedId).toBe('f2')
    expect(lost!.querySelector('button')).toBeNull()
    await press($('[data-run-open]'))
    expect(useStore.getState().selectedId).toBe('f1')
  })

  it('says which of its own steps the agent is on, on its row and once open', async () => {
    const steps = ['Header', 'Pricing table', 'Check on a phone']
    const on = (index: number) =>
      hear({ ...rows[1]!, progress: { index, total: steps.length, label: steps[index - 1]! } })
    await show()
    expect(container.textContent).not.toMatch(/\d of \d/)
    await on(1)
    expect($('[data-run-row="works"]')!.textContent).toContain('Working · 1 of 3')
    await detail('works')
    await on(2)
    expect($('[data-run-standing]')!.textContent).toBe('Working · 2 of 3')
    await happens('works', [{ type: 'steps', payload: { steps, current: 2 } }])
    expect($('[data-run-line="step"]')!.textContent).toContain('Step 2 of 3: Pricing table')
  })

  it('says when the run is gone', async () => {
    calls.getRun.mockRejectedValue(new ApiError(404, '{"error":"not found"}'))
    await show()
    act(() => openRun(canvasId, 'nowhere'))
    await vi.waitFor(() =>
      expect($('[data-run-detail] [role="alert"]')?.textContent).toBe('This run is no longer here.'),
    )
  })
})
