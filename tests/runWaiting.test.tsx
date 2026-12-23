// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ROOM_REVIEWS_MAX,
  type Run,
  type RunEvent,
  type RunEventBody,
  type RunFrame,
  type RunState,
} from '../shared/runs'
import type { Canvas, ChatMessage } from '../shared/types'

/* What the editor offers a run that waits on a person (docs/runs.md): the
   answers to its question, the frames it left with Keep and Revert, on its
   page and in the conversation. */

const calls = vi.hoisted(() => ({
  answerRun: vi.fn(),
  decideRunFrames: vi.fn(),
  getRunFrames: vi.fn(),
  getRun: vi.fn(),
  listRunPage: vi.fn(),
  stopRun: vi.fn(() => Promise.resolve({})),
  stopChatAsk: vi.fn(() => Promise.resolve({})),
  retryChatAsk: vi.fn(() => Promise.resolve({})),
  agentRunners: vi.fn(() => Promise.resolve({ runners: [] })),
  agentModels: vi.fn(() => Promise.resolve({ models: [] })),
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/components/TeamAllowance', () => ({
  isResidentLimit: () => false,
  useAllowance: () => ({ allowance: null, refresh: () => {} }),
  meterText: () => null,
}))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'ann' } } }) } }))
vi.mock('../src/lib/localRepo', () => ({
  useLocalRepo: (select: (s: { status: Record<string, never> }) => unknown) => select({ status: {} }),
  refreshLocalRepo: vi.fn(() => Promise.resolve({ link: null, online: false, sameDevice: false })),
}))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return { ...actual, api: calls }
})

const { ApiError } = await import('../src/lib/api')
const { useStore } = await import('../src/lib/store')
const { receiveRuns } = await import('../src/lib/runSync')
const { AskPanel } = await import('../src/components/ask/AskPanel')
const { RunDetail } = await import('../src/components/runs/RunDetail')
const { TooltipProvider } = await import('../src/components/ui/tooltip')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  vi.clearAllMocks()
  calls.listRunPage.mockResolvedValue({ runs: [], counts: { needs_me: 0, working: 0, settled: 0 } })
  calls.getRun.mockImplementation((id: string) =>
    Promise.resolve({ run: useStore.getState().runs.find((r) => r.id === id), events: [] }),
  )
  open('edit')
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function open(role: 'edit' | 'view') {
  const canvas = { id: 'c', role, pages: [{ id: 'p', name: 'Page' }], frames: [] } as unknown as Canvas
  useStore.setState({ canvas, runs: [], runEvents: {}, runEventsFloor: {}, chat: [], tasks: [], notice: null })
}

function run(state: RunState, extra: Partial<Run> = {}): Run {
  return {
    id: 'run_1',
    canvasId: 'c',
    kind: 'task',
    agent: 'Diazo',
    owner: { name: 'Ann' },
    state,
    title: 'Design a pricing page',
    taskId: 'card_1',
    frameIds: [],
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
    createdAt: 1,
    startedAt: 1,
    ...extra,
  }
}

const events = (bodies: RunEventBody[], runId = 'run_1') =>
  bodies.map((body, i) => ({ ...body, runId, seq: i + 1, at: i }) as RunEvent)

const QUESTION = {
  id: 'q1',
  text: 'Which plan leads?',
  options: ['Monthly', 'Yearly'],
  suggested: 'Yearly',
  why: 'It sets the order.',
}
const asked = (payload: Partial<typeof QUESTION> & { id: string; text: string } = QUESTION) =>
  events([
    { type: 'text', payload: { delta: `I read the brief.\n\n${payload.text}` } },
    { type: 'question', payload },
  ])

const frame = (frameId: string, extra: Partial<RunFrame> = {}): RunFrame => ({
  frameId,
  name: frameId,
  change: 'changed',
  decision: 'pending',
  exists: true,
  editedSince: false,
  ...extra,
})

const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('button')]
const button = (text: string) => buttons().find((el) => el.textContent?.trim() === text)
const labelled = (label: string) => buttons().find((el) => el.getAttribute('aria-label') === label)
const option = (text: string) => container.querySelector<HTMLButtonElement>(`[data-run-option="${text}"]`)
const press = (el: HTMLElement | null | undefined) => act(async () => el!.click())
const show = (node: React.ReactNode) => act(async () => root.render(node))
const asks = () => container.querySelector('[data-run-asks]')

function type(value: string) {
  const field = container.querySelector<HTMLInputElement>('[data-run-answer]')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

/** The run in the store as the room would have sent it. */
function hold(row: Run, list: RunEvent[] = []) {
  useStore.setState({ runs: [row], runEvents: { [row.id]: list } })
}

/** Its page, in Ask's runs. */
const showRun = (row: Run, list: RunEvent[] = []) => {
  hold(row, list)
  return show(<RunDetail canvasId="c" runId={row.id} />)
}

describe('a question', () => {
  it('says its words once, with its options and why, and answers with the one pressed', async () => {
    const waiting = run('needs_input')
    calls.answerRun.mockResolvedValue({ run: { ...waiting, state: 'queued' } })
    await showRun(waiting, asked())
    expect(asks()!.textContent!.split('Which plan leads?')).toHaveLength(2)
    expect(asks()!.textContent).toContain('It sets the order.')
    /* the timeline tells that it was asked, not the agent's words around it again */
    const told = [...container.querySelectorAll('[data-run-line]')].map((el) => el.textContent)
    expect(told.map((words) => words!.replace(/^[\d:]+/, ''))).toEqual([
      'I read the brief.',
      'Asked “Which plan leads?”',
    ])
    expect(option('Yearly')?.textContent).toContain('suggested')
    expect(option('Monthly')?.textContent).toBe('Monthly')

    await press(option('Monthly'))
    expect(calls.answerRun).toHaveBeenCalledWith('run_1', { option: 'Monthly' })
    /* it is at work again: nothing waits */
    expect(asks()).toBeNull()
  })

  it('takes an answer in words when it has no options', async () => {
    const waiting = run('needs_input')
    calls.answerRun.mockResolvedValue({ run: { ...waiting, state: 'queued' } })
    await showRun(waiting, asked({ id: 'q1', text: 'What should I build?' }))
    expect(container.querySelector('[data-run-option]')).toBeNull()
    expect(button('Answer')!.disabled).toBe(true)
    act(() => type('  A pricing page  '))
    await press(button('Answer'))
    expect(calls.answerRun).toHaveBeenCalledWith('run_1', { text: 'A pricing page' })
  })

  it('tells a late answer that the run went on, and reads where it stands', async () => {
    calls.answerRun.mockRejectedValue(
      new ApiError(409, JSON.stringify({ error: 'run is not waiting', run: run('running') })),
    )
    await showRun(run('needs_input'), asked())
    calls.getRun.mockClear()
    await press(option('Yearly'))
    expect(useStore.getState().notice?.text).toBe('This no longer waits for an answer.')
    expect(calls.getRun).toHaveBeenCalled()
  })

  it('can be stopped instead of answered', async () => {
    await showRun(run('needs_input'), asked())
    await press(button('Stop'))
    expect(calls.stopRun).toHaveBeenCalledWith('run_1')
  })

  it('is read, not answered, by a viewer', async () => {
    open('view')
    await showRun(run('needs_input'), asked())
    expect(asks()!.textContent).toContain('Which plan leads?')
    expect(option('Yearly')?.disabled).toBe(true)
    expect(container.querySelector('[data-run-answer]')).toBeNull()
    expect(button('Stop')).toBeUndefined()
  })
})

describe('a review', () => {
  const left = run('needs_review', { frameIds: ['Hero', 'Pricing'] })
  const both = [frame('Hero'), frame('Pricing', { change: 'created' })]

  it('keeps or reverts each frame', async () => {
    calls.getRunFrames.mockResolvedValue({ run: left, frames: both })
    await showRun(left)
    expect(container.querySelectorAll('[data-run-frame="pending"]')).toHaveLength(2)

    const decided = [frame('Hero', { decision: 'kept', decidedBy: 'Ann' }), both[1]!]
    calls.decideRunFrames.mockResolvedValue({ run: left, frames: decided, restored: [], deleted: [] })
    await press(labelled('Keep Hero'))
    expect(calls.decideRunFrames).toHaveBeenLastCalledWith('run_1', { decision: 'keep', frameId: 'Hero', force: false })
    expect(container.querySelectorAll('[data-run-frame="kept"]')).toHaveLength(1)
    expect(labelled('Keep Hero')).toBeUndefined()
    /* one left: the foot decides on it, not on them all */
    expect(container.querySelector('[data-run-keep]')!.textContent).toBe('Keep')
    expect(container.querySelector('[data-run-keep-all]')).toBeNull()

    await press(labelled('Revert Pricing'))
    expect(calls.decideRunFrames).toHaveBeenLastCalledWith('run_1', {
      decision: 'revert',
      frameId: 'Pricing',
      force: false,
    })
  })

  it('decides on all of them at once', async () => {
    calls.getRunFrames.mockResolvedValue({ run: left, frames: both })
    const settled = run('done', { frameIds: left.frameIds, outcome: 'kept' })
    const kept = both.map((one) => ({ ...one, decision: 'kept' as const }))
    calls.decideRunFrames.mockImplementation(() => {
      calls.getRunFrames.mockResolvedValue({ run: settled, frames: kept })
      return Promise.resolve({ run: settled, frames: kept, restored: [], deleted: [] })
    })
    await showRun(left)
    expect(button('Revert all')).toBeDefined()
    await press(button('Keep all'))
    expect(calls.decideRunFrames).toHaveBeenCalledWith('run_1', { decision: 'keep', force: false })
    expect(container.querySelector('[data-run-standing]')!.textContent).toBe('Done · kept')
    expect(container.querySelector('[data-run-decides]')).toBeNull()
    expect(container.querySelector('[data-run-keep]')).toBeNull()
  })

  it('asks before it throws away edits made since', async () => {
    calls.getRunFrames.mockResolvedValue({ run: left, frames: both })
    calls.decideRunFrames.mockRejectedValueOnce(
      new ApiError(409, JSON.stringify({ conflicts: [{ frameId: 'Hero', name: 'Hero' }] })),
    )
    calls.decideRunFrames.mockResolvedValueOnce({ run: left, frames: both, restored: [], deleted: [] })
    await showRun(left)
    await press(labelled('Revert Hero'))
    expect(document.body.textContent).toContain('Hero changed after the agent finished.')
    await press(button('Revert anyway'))
    expect(calls.decideRunFrames).toHaveBeenLastCalledWith('run_1', {
      decision: 'revert',
      frameId: 'Hero',
      force: true,
    })
  })

  it('offers a stopped run only the way back', async () => {
    const stopped = run('stopped', { frameIds: left.frameIds, endedAt: 2 })
    calls.getRunFrames.mockResolvedValue({ run: stopped, frames: both })
    calls.decideRunFrames.mockResolvedValue({ run: stopped, frames: both, restored: [], deleted: [] })
    await showRun(stopped)
    expect(labelled('Keep Hero')).toBeUndefined()
    expect(container.querySelector('[data-run-keep]')).toBeNull()
    await press(labelled('Revert Hero'))
    expect(calls.decideRunFrames).toHaveBeenCalledWith('run_1', { decision: 'revert', frameId: 'Hero', force: false })
  })

  it('is read, not decided, by a viewer', async () => {
    open('view')
    calls.getRunFrames.mockResolvedValue({ run: left, frames: both })
    await showRun(left)
    expect(container.querySelectorAll('[data-run-frame="pending"]')).toHaveLength(2)
    expect(labelled('Keep Hero')).toBeUndefined()
    expect(container.querySelector('[data-run-keep], [data-run-revert]')).toBeNull()
  })
})

describe('where they are found', () => {
  it('keeps an answered ask in its conversation until its frames are decided on', async () => {
    const ask: ChatMessage = {
      id: 'm1',
      canvasId: 'c',
      from: 'Ann',
      text: 'Tighten the hero',
      at: 1,
      forAgent: true,
      answeredAt: 2,
    }
    const left = run('needs_review', { kind: 'chat', taskId: undefined, chatMessageId: 'm1', frameIds: ['Hero'] })
    hold(left)
    useStore.setState({ chat: [ask] })
    calls.getRunFrames.mockResolvedValue({ run: left, frames: [frame('Hero')] })
    await show(
      <TooltipProvider>
        <AskPanel canvasId="c" onClose={() => {}} />
      </TooltipProvider>,
    )
    /* and Ask opens on it, however long ago it was asked */
    expect(container.querySelector('[data-ask-thread="m1"] [data-run-frame="pending"]')).not.toBeNull()
  })

  it('reads the reviews a full room left out', async () => {
    const row = (n: number) => run('needs_review', { id: `r${n}`, taskId: `t${n}`, createdAt: n })
    const inRoom = Array.from({ length: ROOM_REVIEWS_MAX }, (_, n) => row(n + 2))
    calls.listRunPage.mockResolvedValue({ runs: [...inRoom, row(1)] })
    receiveRuns('c', inRoom)
    await vi.waitFor(() => expect(useStore.getState().runs.map((r) => r.id)).toContain('r1'))
    calls.listRunPage.mockClear()
    receiveRuns('c', inRoom.slice(1))
    expect(calls.listRunPage).not.toHaveBeenCalled()
  })
})
