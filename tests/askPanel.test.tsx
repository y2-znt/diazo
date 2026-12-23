// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatThreadId } from '../shared/chat'
import type { Run, RunEventBody, RunFrame, RunState } from '../shared/runs'
import type { Canvas, ChatMessage } from '../shared/types'
import { aCanvas, aFrame, aPlan, aRun, asked, eventsOf, moved, said, told } from './askRows'

/* The Ask panel: one conversation and the one field under it. What an ask led
   to (its steps, its words, a question, a plan, frames to keep or revert) is
   told and settled in the thread. */

const calls = vi.hoisted(() => ({
  launchChatPlan: vi.fn(() => Promise.resolve({})),
  cancelChatPlan: vi.fn(() => Promise.resolve({})),
  editChatPlan: vi.fn(() => Promise.resolve({})),
  removeChatPlanReference: vi.fn(() => Promise.resolve({})),
  sendChat: vi.fn(),
  retryChatAsk: vi.fn(() => Promise.resolve({})),
  stopChatAsk: vi.fn(() => Promise.resolve({})),
  retryCard: vi.fn(() => Promise.resolve({})),
  stopRun: vi.fn(() => Promise.resolve({})),
  answerRun: vi.fn(),
  getRun: vi.fn(),
  getRunFrames: vi.fn(),
  decideRunFrames: vi.fn(),
  /* the field's model picker lists the connections an ask can run on */
  agentRunners: vi.fn(() => Promise.resolve({ runners: [] })),
  agentModels: vi.fn(() => Promise.resolve({ models: [] })),
  /* the runs, which open on the duels still to settle */
  listRunPage: vi.fn(() =>
    Promise.resolve({ runs: [], counts: { needs_me: 0, working: 0, settled: 0 }, totals: { runs: 0 } }),
  ),
  listDuels: vi.fn(() => Promise.resolve([])),
}))

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'ann' } } }) } }))
vi.mock('../src/components/TeamAllowance', () => ({
  isResidentLimit: () => false,
  useAllowance: () => ({ allowance: null, refresh: () => {} }),
  meterText: () => null,
}))
vi.mock('../src/lib/localRepo', () => ({
  useLocalRepo: (select: (s: { status: Record<string, never> }) => unknown) => select({ status: {} }),
  refreshLocalRepo: vi.fn(() => Promise.resolve({ link: null, online: false, sameDevice: false })),
}))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return { ...actual, api: calls }
})

const { AskPanel } = await import('../src/components/ask/AskPanel')
const { useAskField } = await import('../src/lib/askField')
const { useStore } = await import('../src/lib/store')
const { TooltipProvider } = await import('../src/components/ui/tooltip')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
const onClose = vi.fn()

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  vi.clearAllMocks()
  /* as the server does: a reply may point at any line of its thread */
  calls.sendChat.mockImplementation((_canvas: string, { text, threadId }: { text: string; threadId?: string }) => {
    const ref = useStore.getState().chat.find(({ id }) => id === threadId)
    return Promise.resolve(asked('sent', text, Date.now(), ref ? { threadId: chatThreadId(ref) } : {}))
  })
  calls.getRun.mockImplementation((id: string) =>
    Promise.resolve({ run: useStore.getState().runs.find((run) => run.id === id), events: [] }),
  )
  calls.getRunFrames.mockResolvedValue({ frames: [] })
  useAskField.setState({ canvasId: null, threadId: undefined, picks: [], attachments: [], dismissed: null })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

interface Shown {
  canvas?: Canvas | null
  /** the log, oldest line first */
  chat?: ChatMessage[]
  runs?: Run[]
  /** what each run went through */
  events?: Record<string, RunEventBody[]>
  /** the conversation on screen; the panel picks one without */
  thread?: string
}

async function open({ canvas = aCanvas(), chat = [], runs = [], events = {}, thread }: Shown = {}) {
  useStore.setState({
    canvas,
    chat: [...chat].reverse(),
    runs,
    runEvents: Object.fromEntries(Object.entries(events).map(([id, bodies]) => [id, eventsOf(bodies, id)])),
    runEventsFloor: {},
    tasks: [],
    comments: [],
    activity: [],
    askView: 'ask',
    composerDrafts: {},
    composerSend: null,
    composerFocusAt: 0,
    selectedId: null,
    selectedIds: [],
    selectedElement: null,
    activePageId: 'p',
    flyTo: null,
    notice: null,
  })
  if (thread) useAskField.setState({ canvasId: 'c', threadId: thread })
  await act(async () =>
    root.render(
      <TooltipProvider>
        <AskPanel canvasId="c" onClose={onClose} />
      </TooltipProvider>,
    ),
  )
}

const text = () => container.textContent!
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('button')]
const button = (label: string) => buttons().find((el) => el.textContent?.trim() === label)
const labelled = (label: string) => buttons().find((el) => el.getAttribute('aria-label') === label)
const find = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)]
const press = (el: HTMLElement | null | undefined) => act(async () => el!.click())
/** the second click of a double click, on what has taken the place of the first */
const pressAgain = (el: HTMLElement | null | undefined) =>
  act(async () => el!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })))
const field = () => find<HTMLTextAreaElement>('textarea[aria-label="Ask the agent"]')
const state = () => find('[data-ask-state]')?.textContent

function type(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
  act(() => {
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function send(words: string) {
  type(field()!, words)
  await press(find('[data-composer-send]'))
}

const frame = (frameId: string, extra: Partial<RunFrame> = {}): RunFrame => ({
  frameId,
  name: frameId,
  change: 'changed',
  decision: 'pending',
  exists: true,
  editedSince: false,
  ...extra,
})

/* ---- the conversation ---- */

const ASK = asked('q1', 'A pricing page?', 1)

describe('the conversation', () => {
  it('has one field, and a line goes to the conversation on screen', async () => {
    await open({ chat: [ASK, told('m1', 'Which tiers?', 2)], thread: 'q1' })
    expect(container.querySelectorAll('textarea')).toHaveLength(1)
    await send('Three tiers please')
    expect(calls.sendChat).toHaveBeenCalledWith('c', { text: 'Three tiers please', threadId: 'm1' })
    expect(useAskField.getState().threadId).toBe('q1')
  })

  /* the server keeps the last 200 lines of a canvas, fewer after a restart */
  it('goes on once its first line has left the log', async () => {
    await open({ chat: [told('m9', 'The page is ready.', 9, { threadId: 'gone' })], thread: 'gone' })
    await send('Make it darker')
    expect(calls.sendChat).toHaveBeenCalledWith('c', { text: 'Make it darker', threadId: 'm9' })
    expect(useAskField.getState().threadId).toBe('gone')
    expect(text()).toContain('The page is ready.')
    expect(text()).toContain('Make it darker')
  })

  it('is left with New thread, and the next line starts one', async () => {
    await open({ chat: [ASK], thread: 'q1' })
    await press(button('New thread'))
    expect(find('[data-ask-start]')).not.toBeNull()
    expect(button('New thread')).toBeUndefined()
    await send('Something new')
    expect(calls.sendChat).toHaveBeenCalledWith('c', { text: 'Something new' })
    /* and the panel is on it, before the room tells it */
    expect(find('[data-ask-thread="sent"]')?.textContent).toContain('Something new')
  })

  it('names somebody else’s line and when it was said, not your own', async () => {
    const chat = [ASK, said('r1', 'Keep it short', 2, { threadId: 'q1', from: 'Ben', fromUserId: 'ben' })]
    await open({ chat, thread: 'q1' })
    const [mine, theirs] = all('[data-ask-turn="person"]')
    expect(mine!.textContent).toBe('YouA pricing page?')
    expect(mine!.querySelector('.sr-only')?.textContent).toBe('You')
    expect(theirs!.textContent).toMatch(/^Ben.+Keep it short$/)
  })

  it('shows what a line pointed at, each a way there', async () => {
    const context = {
      element: { frameId: 'f1', selector: 'body > h1', label: 'Pay yearly' },
      frames: [
        { id: 'f1', name: 'Hero' },
        { id: 'gone', name: 'Old hero' },
      ],
    }
    const canvas = aCanvas('edit', { frames: [aFrame('f1', { name: 'Hero' })] })
    await open({ canvas, chat: [{ ...ASK, context }], thread: 'q1' })
    const chips = all('[data-ask-turn="person"] [data-ask-chip]')
    expect(chips.map((chip) => [chip.textContent, chip.tagName])).toEqual([
      ['Pay yearly', 'BUTTON'],
      ['Hero', 'BUTTON'],
      /* off the canvas: a name, no way there */
      ['Old hero', 'SPAN'],
    ])
    await press(chips[0])
    expect(useStore.getState().selectedElement).toEqual({ frameId: 'f1', selector: 'body > h1' })
    expect(useStore.getState().flyTo).toMatchObject({ frameId: 'f1' })
  })

  it('puts the panel away with its chevron', async () => {
    await open()
    await press(labelled('Close Ask'))
    expect(onClose).toHaveBeenCalled()
  })
})

describe('the conversation it opens on', () => {
  const now = Date.now()

  it('is the last one spoken in, with the rest behind New thread', async () => {
    const chat = [asked('q0', 'Older', now - 9_000), asked('q1', 'The last one', now - 1_000)]
    await open({ chat })
    expect(find('[data-ask-thread="q1"]')).not.toBeNull()
    await press(button('New thread'))
    expect(all('[data-ask-recent]').map((el) => el.dataset.askRecent)).toEqual(['q1', 'q0'])
    await press(find('[data-ask-recent="q0"]'))
    expect(find('[data-ask-thread="q0"]')?.textContent).toContain('Older')
  })

  it('is a new one when all was said and settled long ago', async () => {
    await open({ chat: [ASK], runs: [aRun('done')] })
    expect(find('[data-ask-start]')).not.toBeNull()
  })

  it('waits for the canvas and its log to be here', async () => {
    await open({ canvas: null })
    expect(useAskField.getState().threadId).toBeUndefined()
    await act(async () => useStore.setState({ canvas: aCanvas(), chat: [asked('q1', 'Still going', now)] }))
    expect(find('[data-ask-thread="q1"]')).not.toBeNull()
  })

  it('says where the work of a recent one stands', async () => {
    const chat = [ASK, asked('q2', 'The footer', 2), said('q3', 'Lunch?', 3)]
    const runs = [
      aRun('needs_review', { id: 'r1', frameIds: ['f'] }),
      aRun('running', { id: 'r2', chatMessageId: 'q2', startedAt: now }),
    ]
    await open({ chat, runs })
    await press(button('New thread'))
    const states = all('[data-ask-recent]').map((el) => [
      el.dataset.askRecent,
      el.querySelector<HTMLElement>('[data-ask-state]')?.dataset.askState,
    ])
    expect(states).toEqual([
      ['q3', undefined],
      ['q2', 'running'],
      ['q1', 'needs_review'],
    ])
  })
})

describe('a conversation nobody has started', () => {
  const suggestion = (words: string) => all('[data-ask-start] button').find((el) => el.textContent?.includes(words))

  it('welcomes an editor with suggestions tied to the canvas', async () => {
    /* a shape drawn on the canvas is no design to review */
    const shape = aFrame('f0', { name: 'Box', html: '<body data-doop-canvas-element="rectangle"></body>' })
    const canvas = aCanvas('edit', {
      frames: [shape, aFrame('f1', { name: 'Checkout' })],
      skills: [{ name: 'brand', description: 'Our brand rules' }] as Canvas['skills'],
    } as Partial<Canvas>)
    await open({ canvas })
    expect(text()).toContain('What should change?')
    expect(suggestion('Design a pricing page')).toBeTruthy()
    expect(suggestion('Review “Checkout” for accessibility')).toBeTruthy()
    expect(suggestion('Use the /brand skill')).toBeTruthy()
  })

  it('sends a suggestion to the agent, and leaves what was being written', async () => {
    await open()
    type(field()!, 'half a thought')
    await press(suggestion('Design a pricing page'))
    expect(calls.sendChat).toHaveBeenCalledWith('c', {
      text: 'Design a pricing page: three tiers, a feature comparison and a short FAQ.',
    })
    expect(field()!.value).toBe('half a thought')
  })

  it('sends it once, however often it is pressed', async () => {
    calls.sendChat.mockImplementationOnce(() => new Promise(() => {}))
    await open()
    await press(suggestion('Design a pricing page'))
    await press(suggestion('Design a pricing page'))
    expect(calls.sendChat).toHaveBeenCalledTimes(1)
  })

  it('puts a skill in the field instead of sending it', async () => {
    await open({
      canvas: aCanvas('edit', { skills: [{ name: 'brand', description: 'x' }] as Canvas['skills'] } as Partial<Canvas>),
    })
    await press(suggestion('Use the /brand skill'))
    expect(field()!.value).toBe('/brand ')
    expect(calls.sendChat).not.toHaveBeenCalled()
  })

  it('tells a viewer what will be here, without suggestions nor a field', async () => {
    await open({ canvas: aCanvas('view') })
    expect(text()).toContain('Nothing asked yet')
    expect(suggestion('Design a pricing page')).toBeUndefined()
    expect(find('textarea')).toBeNull()
  })

  it('gives way to the conversation', async () => {
    await open({ chat: [ASK], thread: 'q1' })
    expect(find('[data-ask-start]')).toBeNull()
  })
})

it('scrolled up, Jump to latest appears, says when lines arrived, and brings the thread down', async () => {
  const chat = [ASK, told('m1', 'Which tiers?', 2)]
  await open({ chat, thread: 'q1' })
  const list = find('[data-ask-thread]')!.parentElement!
  Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => 1000 })
  Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => 200 })
  let top = 800
  Object.defineProperty(list, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => (top = Math.min(value, 800)),
  })
  const scrollTo = (to: number) =>
    act(() => {
      list.scrollTop = to
      list.dispatchEvent(new Event('scroll'))
    })
  const jump = () => find('[data-ask-latest]')
  scrollTo(800)
  expect(jump()).toBeNull()

  scrollTo(100)
  expect(jump()?.textContent).toBe('Jump to latest')

  /* a new line while the reader is up the thread: the thread stays put */
  act(() => useStore.setState({ chat: [told('m2', 'Done.', 4), ...[...chat].reverse()] }))
  expect(list.scrollTop).toBe(100)
  expect(jump()?.textContent).toBe('New messages')

  await press(jump())
  expect(list.scrollTop).toBe(800)
  expect(jump()).toBeNull()

  /* a line of their own brings them back down by itself */
  scrollTo(100)
  act(() => useStore.setState({ chat: [said('r1', 'Three', 5, { threadId: 'q1' }), ...useStore.getState().chat] }))
  expect(list.scrollTop).toBe(800)
})

/* ---- where an ask stands ---- */

describe('the state beside the agent’s name', () => {
  const STATES: [RunState, string, string][] = [
    ['queued', 'queued', 'queued'],
    ['running', 'working', 'working'],
    ['needs_input', 'needs your answer', 'needs an answer'],
    ['needs_review', 'ready for review', 'ready for review'],
    ['done', 'done', 'done'],
    ['failed', 'failed', 'failed'],
    ['stopped', 'stopped', 'stopped'],
  ]

  it.each(STATES)('%s: “%s” for an editor, “%s” for a reader', async (now, editor, reader) => {
    const runs = [aRun(now, { frameIds: ['f'] })]
    await open({ chat: [ASK], runs, thread: 'q1' })
    expect(find('[data-ask-state] [role="status"]')?.textContent).toBe(editor)
    expect(find('[data-ask-state]')?.dataset.askState).toBe(now)
    await act(async () => useStore.setState({ canvas: aCanvas('view') }))
    expect(find('[data-ask-state] [role="status"]')?.textContent).toBe(reader)
  })

  it('moves on as the room tells it, without a reload', async () => {
    await open({ chat: [ASK], thread: 'q1' })
    expect(state()).toBe('queued')
    const startedAt = Date.now()
    const tell = (to: RunState, extra: Partial<Run> = {}) =>
      act(async () => useStore.getState().upsertRun(aRun(to, { startedAt, ...extra })))
    await tell('running')
    expect(state()).toBe('working · 0:00')
    await tell('needs_input')
    expect(state()).toBe('needs your answer')
    await tell('needs_review', { frameIds: ['f'], endedAt: startedAt + 41_000 })
    expect(state()).toBe('ready for review · 0:41')
  })

  it('shows the jellyfish only while the agent works', async () => {
    await open({ chat: [ASK], runs: [aRun('running')], thread: 'q1' })
    expect(find('[data-slot="jelly-glyph"]')).not.toBeNull()
    await act(async () => useStore.getState().upsertRun(aRun('needs_input')))
    expect(find('[data-slot="jelly-glyph"]')).toBeNull()
  })

  it('says who stopped it, and tries it again', async () => {
    const stopped = { ...ASK, failedAt: 5 }
    const events = { run_1: [moved('running'), moved('stopped', 'running', 'Ben')] }
    await open({ chat: [stopped], runs: [aRun('stopped', { endedAt: 5 })], events, thread: 'q1' })
    expect(state()).toContain('stopped by Ben')
    await press(find('[data-ask-retry]'))
    expect(calls.retryChatAsk).toHaveBeenCalledWith('q1')
  })

  it('says how a review ended', async () => {
    const run = aRun('done', { frameIds: ['f'], outcome: 'mixed', endedAt: 1 })
    await open({ chat: [ASK], runs: [run], thread: 'q1' })
    expect(state()).toBe('done · 0:00 · some changes reverted')
  })
})

describe('an ask at work', () => {
  const step = (stepId: string, summary: string): RunEventBody => ({
    type: 'step_start',
    payload: { stepId, tool: 'edit_frame_html', summary },
  })

  it('shows its steps and the words as they come, and can be stopped', async () => {
    const events = {
      run_1: [
        moved('running'),
        { type: 'steps', payload: { steps: ['Read the hero', 'Tighten it'], current: 1 } },
        { type: 'text', payload: { delta: 'The hero is ' } },
      ] satisfies RunEventBody[],
    }
    await open({ chat: [ASK], runs: [aRun('running')], events, thread: 'q1' })
    expect(all('[data-ask-step]').map((el) => [el.dataset.askStep, el.textContent])).toEqual([
      ['live', 'Read the hero'],
      ['todo', 'Tighten it'],
    ])
    expect(find('[data-ask-words]')?.textContent).toBe('The hero is')
    act(() =>
      useStore
        .getState()
        .addRunEvents('run_1', [{ runId: 'run_1', seq: 4, at: 4, type: 'text', payload: { delta: 'loose.' } }]),
    )
    expect(find('[data-ask-words]')?.textContent).toBe('The hero is loose.')

    await press(find('[data-ask-stop]'))
    expect(calls.stopChatAsk).toHaveBeenCalledWith('q1')
  })

  it('is read, not stopped nor tried again, by a viewer', async () => {
    await open({ canvas: aCanvas('view'), chat: [ASK], runs: [aRun('running')], thread: 'q1' })
    expect(find('[data-ask-stop]')).toBeNull()
    await act(async () => {
      useStore.setState({ chat: [{ ...ASK, failedAt: 2, failureReason: 'No key' }] })
      useStore.getState().upsertRun(aRun('failed', { error: 'No key', endedAt: 2 }))
    })
    expect(find('[data-ask-failure]')?.textContent).toBe('No key')
    expect(find('[data-ask-retry]')).toBeNull()
  })

  it('folds its steps once it is over before the reader came, and shows them on demand', async () => {
    const events = { run_1: [moved('running'), step('s1', 'Read Hero'), moved('done', 'running')] }
    const chat = [{ ...ASK, answeredAt: 3 }, told('m1', 'It is fine as it is.', 3)]
    await open({ chat, runs: [aRun('done', { endedAt: 3 })], events, thread: 'q1' })
    expect(find('[data-ask-steps]')).toBeNull()
    await press(find('[data-ask-steps-toggle]'))
    expect(find('[data-ask-steps]')?.textContent).toContain('Read Hero')
  })

  it('leaves them out when it ends in front of the reader', async () => {
    const events = { run_1: [moved('running'), step('s1', 'Read Hero')] }
    await open({ chat: [ASK], runs: [aRun('running')], events, thread: 'q1' })
    await act(async () => useStore.getState().upsertChat(told('m1', 'It is fine as it is.', 3)))
    await act(async () => useStore.getState().upsertRun(aRun('done', { endedAt: 3 })))
    expect(find('[data-ask-turn="agent"]')?.textContent).toContain('It is fine as it is.')
    expect(find('[data-ask-steps]')).not.toBeNull()
  })

  it('answers two asks sent in a row in one turn, stopped and tried again together', async () => {
    const chat = [asked('q1', 'The hero', 1), asked('r1', 'And the footer', 2, { threadId: 'q1' })]
    const runs = [aRun('running'), aRun('running', { id: 'run_2', chatMessageId: 'r1' })]
    await open({ chat, runs, thread: 'q1' })
    expect(all('[data-ask-turn="agent"]')).toHaveLength(1)
    await press(find('[data-ask-stop]'))
    expect(calls.stopChatAsk.mock.calls).toEqual([['q1'], ['r1']])

    await act(async () =>
      useStore.setState({
        chat: chat.map((line) => ({ ...line, failedAt: 5 })).reverse(),
        runs: runs.map((run) => ({ ...run, state: 'stopped' as const, endedAt: 5 })),
      }),
    )
    expect(all('[data-ask-turn="agent"]')).toHaveLength(1)
    await press(find('[data-ask-retry]'))
    expect(calls.retryChatAsk.mock.calls).toEqual([['q1'], ['r1']])
  })

  it('takes a double click on Stop for a stop, not for a stop and a retry', async () => {
    await open({ chat: [ASK], runs: [aRun('running')], thread: 'q1' })
    await pressAgain(find('[data-ask-stop]'))
    expect(calls.stopChatAsk).not.toHaveBeenCalled()
    await act(async () => {
      useStore.setState({ chat: [{ ...ASK, failedAt: 5 }] })
      useStore.getState().upsertRun(aRun('stopped', { endedAt: 5 }))
    })
    await pressAgain(find('[data-ask-retry]'))
    expect(calls.retryChatAsk).not.toHaveBeenCalled()
  })

  it('gives its reason once when it failed, with a Retry', async () => {
    const reason = 'Model refused the key'
    const failed = { ...ASK, failedAt: 2, failureReason: reason }
    /* a drawing that failed says it in the thread too */
    const chat = [failed, told('m1', reason, 2)]
    await open({ chat, runs: [aRun('failed', { error: reason, endedAt: 2 })], thread: 'q1' })
    expect(text().split(reason)).toHaveLength(2)
    expect(find('[data-ask-failure]')?.textContent).toBe(reason)
    await press(button('Retry'))
    expect(calls.retryChatAsk).toHaveBeenCalledWith('q1')
  })
})

/* ---- what it leaves to the person ---- */

describe('a question', () => {
  const question: RunEventBody = {
    type: 'question',
    payload: { id: 'x', text: 'Which plan leads?', options: ['Monthly', 'Yearly'], suggested: 'Yearly' },
  }
  const waiting = {
    chat: [ASK, told('m1', 'Which plan leads?', 2)],
    runs: [aRun('needs_input')],
    events: { run_1: [moved('running'), question, moved('needs_input', 'running')] },
    thread: 'q1',
  }

  it('is said once, and answered with one of its options', async () => {
    calls.answerRun.mockResolvedValue({ run: aRun('queued') })
    await open(waiting)
    expect(text().split('Which plan leads?')).toHaveLength(2)
    expect(find('[data-run-option="Yearly"]')?.textContent).toBe('Yearlysuggested')
    await press(find('[data-run-option="Monthly"]'))
    expect(calls.answerRun).toHaveBeenCalledWith('run_1', { option: 'Monthly' })
    expect(state()).toBe('queued')
  })

  it('is answered in words by the one field', async () => {
    await open(waiting)
    expect(find('[data-run-answer]')).toBeNull()
    expect(field()!.placeholder).toBe('Answer, or type / for actions')
    await send('Neither')
    expect(calls.sendChat).toHaveBeenCalledWith('c', { text: 'Neither', threadId: 'm1' })
  })

  it('is read, not answered, by a viewer', async () => {
    await open({ ...waiting, canvas: aCanvas('view') })
    expect(text()).toContain('Which plan leads?')
    expect(find<HTMLButtonElement>('[data-run-option="Yearly"]')!.disabled).toBe(true)
  })
})

describe('the frames it left', () => {
  const left = aRun('needs_review', { frameIds: ['Hero', 'Pricing'], endedAt: 2 })
  const both = [frame('Hero'), frame('Pricing', { change: 'created' })]
  const shown = {
    chat: [{ ...ASK, answeredAt: 2 }, told('m1', 'Both are ready.', 2)],
    runs: [left],
    events: { run_1: [moved('running'), moved('needs_review', 'running')] },
    thread: 'q1',
  }
  const kept = (n: number) => all(`[data-run-frame="${n ? 'kept' : 'pending'}"]`)

  beforeEach(() => calls.getRunFrames.mockResolvedValue({ run: left, frames: both }))

  it('are kept or reverted one by one, in the conversation', async () => {
    await open(shown)
    expect(kept(0)).toHaveLength(2)
    calls.decideRunFrames.mockResolvedValue({
      run: left,
      frames: [frame('Hero', { decision: 'kept' }), both[1]],
      restored: [],
      deleted: [],
    })
    await press(labelled('Keep Hero'))
    expect(calls.decideRunFrames).toHaveBeenCalledWith('run_1', { decision: 'keep', frameId: 'Hero', force: false })
    expect(kept(1)).toHaveLength(1)
    await press(labelled('Revert Pricing'))
    expect(calls.decideRunFrames).toHaveBeenLastCalledWith('run_1', {
      decision: 'revert',
      frameId: 'Pricing',
      force: false,
    })
  })

  it('are settled all at once', async () => {
    await open(shown)
    calls.decideRunFrames.mockResolvedValue({
      run: { ...left, state: 'done', outcome: 'kept' },
      frames: both.map((one) => ({ ...one, decision: 'kept' })),
      restored: [],
      deleted: [],
    })
    await press(find('[data-run-keep-all]'))
    expect(calls.decideRunFrames).toHaveBeenCalledWith('run_1', { decision: 'keep', force: false })
    expect(state()).toContain('done')
  })

  it('say it when one changed since, and ask before losing that', async () => {
    const { ApiError } = await import('../src/lib/api')
    calls.getRunFrames.mockResolvedValue({ run: left, frames: [frame('Hero', { editedSince: true }), both[1]] })
    await open(shown)
    expect(find('[data-run-frame="pending"]')?.textContent).toContain('edited since')
    calls.decideRunFrames.mockRejectedValueOnce(
      new ApiError(409, JSON.stringify({ conflicts: [{ frameId: 'Hero', name: 'Hero' }] })),
    )
    await press(labelled('Revert Hero'))
    expect(document.body.textContent).toContain('Hero changed after the agent finished.')
    calls.decideRunFrames.mockResolvedValueOnce({ run: left, frames: both, restored: [], deleted: [] })
    await press(button('Revert anyway'))
    expect(calls.decideRunFrames).toHaveBeenLastCalledWith('run_1', {
      decision: 'revert',
      frameId: 'Hero',
      force: true,
    })
  })

  it('are read, not decided, by a viewer', async () => {
    await open({ ...shown, canvas: aCanvas('view') })
    expect(kept(0)).toHaveLength(2)
    expect(labelled('Keep Hero')).toBeUndefined()
    expect(find('[data-run-keep-all]')).toBeNull()
  })
})

/* ---- a plan ---- */

describe('a design plan', () => {
  const planned = (plan = {}) => told('m1', 'Here is what I would build.', 2, { plan: aPlan(plan) })
  const shown = (plan = {}) => ({ chat: [ASK, planned(plan)], thread: 'q1' })

  it('shows its screens, its open question and what an editor can do', async () => {
    await open({ ...shown(), runs: [aRun('needs_input')] })
    expect(text()).toContain('A landing page and a pricing sheet.')
    /* the line it came with is that same summary, told once */
    expect(text()).not.toContain('Here is what I would build.')
    expect(text()).toContain('Landing')
    expect(text()).toContain('1280 × 800')
    expect(text()).toContain('Which brand font?')
    expect(find('[data-ask-plan]')?.textContent).toContain('proposed')
    expect(state()).toBe('needs your approval')
    for (const name of ['Go design', 'Edit', 'Revise', 'Cancel']) expect(button(name)).toBeTruthy()
    /* it is dropped with Cancel, there is no work to stop */
    expect(find('[data-ask-stop]')).toBeNull()
  })

  it('launches on Go design', async () => {
    await open(shown())
    await press(button('Go design'))
    expect(calls.launchChatPlan).toHaveBeenCalledWith('m1')
  })

  it('is dropped on Cancel', async () => {
    await open(shown())
    await press(button('Cancel'))
    expect(calls.cancelChatPlan).toHaveBeenCalledWith('m1')
  })

  it('is revised in words, by the one field', async () => {
    await open({ ...shown(), runs: [aRun('needs_input')] })
    expect(field()!.placeholder).toBe('Change the plan, or type / for actions')
    await press(button('Revise'))
    expect(document.activeElement).toBe(field())
  })

  it('is edited by hand', async () => {
    await open(shown())
    await press(button('Edit'))
    type(find<HTMLTextAreaElement>('textarea[aria-label="Plan summary"]')!, 'One page only.')
    type(find<HTMLInputElement>('input[aria-label="Screen name"]')!, 'Home')
    await press(button('Save plan'))
    expect(calls.editChatPlan).toHaveBeenCalledWith('m1', {
      summary: 'One page only.',
      screens: [{ ...aPlan().screens[0], name: 'Home' }, aPlan().screens[1]],
      openQuestions: ['Which brand font?'],
    })
    expect(find('textarea[aria-label="Plan summary"]')).toBeNull()
  })

  it('drops one of its library references', async () => {
    const reference = { libraryId: 'l1', canvasId: 'kit', frameId: 'k1', label: 'Card', why: 'The tiers' }
    const screens = [{ ...aPlan().screens[0]!, references: [reference] }]
    await open(shown({ screens }))
    await press(labelled('Remove this reference from the plan'))
    expect(calls.removeChatPlanReference).toHaveBeenCalledWith('m1', 0, 'l1')
  })

  it('is read by a viewer, without a way to act', async () => {
    await open({ ...shown(), canvas: aCanvas('view'), runs: [aRun('needs_input')] })
    expect(text()).toContain('A landing page and a pricing sheet.')
    expect(state()).toBe('needs an approval')
    for (const name of ['Go design', 'Edit', 'Revise', 'Cancel']) expect(button(name)).toBeUndefined()
    expect(find('textarea')).toBeNull()
  })

  it('folds into its first line once a newer one replaced it', async () => {
    await open(shown({ status: 'revised' }))
    expect(find('[data-ask-plan]')?.textContent).toBe('Design plansuperseded')
    await press(labelled('Show all'))
    expect(text()).toContain('A landing page and a pricing sheet.')
    expect(button('Go design')).toBeUndefined()
  })
})

describe('a plan that was launched', () => {
  const card = (taskId: string, cardState: RunState, extra: Partial<Run> = {}): Run =>
    ({
      ...aRun(cardState, { id: `run_${taskId}`, kind: 'task', taskId, threadId: 'q1', ...extra }),
      chatMessageId: undefined,
    }) as unknown as Run
  const chat = [
    { ...ASK, answeredAt: 2 },
    told('m1', 'Here is what I would build.', 2, {
      plan: aPlan({ status: 'launched', taskIds: ['t1', 't2'], launchedBy: 'Bryan', launchedAt: 3 }),
    }),
  ]
  const canvas = aCanvas('edit', { frames: [aFrame('f1', { name: 'Landing' }), aFrame('f2', { name: 'Pricing' })] })
  /* cards drawn in one go: each run lists every frame of it */
  const frameIds = ['f1', 'f2']
  const left = [
    frame('f1', { name: 'Landing', change: 'created' }),
    frame('f2', { name: 'Pricing', change: 'created' }),
  ]
  const lines = () => all('[data-ask-plan] li').map((el) => el.textContent)

  it('says who launched it and closes the actions', async () => {
    await open({ canvas, chat, thread: 'q1' })
    expect(find('[data-ask-plan]')?.textContent).toContain('launched by Bryan')
    expect(button('Go design')).toBeUndefined()
    /* what each screen would hold is history by now */
    expect(text()).not.toContain('three tiers')
  })

  it('tells where each screen stands, one line each', async () => {
    const runs = [card('t1', 'running', { startedAt: Date.now() }), card('t2', 'queued')]
    await open({ canvas, chat, runs, thread: 'q1' })
    expect(all('[data-ask-plan] [data-ask-state]').map((el) => el.dataset.askState)).toEqual(['running', 'queued'])
    const stop = all('[data-ask-plan] button').find((el) => el.textContent === 'Stop')
    await pressAgain(stop)
    expect(calls.stopRun).not.toHaveBeenCalled()
    await press(stop)
    expect(calls.stopRun).toHaveBeenCalledWith('run_t1')
  })

  it('is reviewed on those lines, the lot once under the last', async () => {
    calls.getRunFrames.mockResolvedValue({ frames: left })
    const runs = [card('t1', 'needs_review', { frameIds }), card('t2', 'needs_review', { frameIds })]
    await open({ canvas, chat, runs, thread: 'q1' })
    /* each frame under the screen named after it, not under both */
    expect(all('[data-run-frame="pending"]')).toHaveLength(2)
    expect(all('[data-run-keep-all]')).toHaveLength(1)
    expect(lines()[1]).toContain('Keep all')

    calls.decideRunFrames.mockResolvedValue({ run: runs[0], frames: left, restored: [], deleted: [] })
    await press(labelled('Keep Landing'))
    expect(calls.decideRunFrames).toHaveBeenCalledWith('run_t1', { decision: 'keep', frameId: 'f1', force: false })
  })

  it('calls a screen done once its own frame is decided', async () => {
    calls.getRunFrames.mockResolvedValue({ frames: [{ ...left[0], decision: 'kept' }, left[1]] })
    const runs = [card('t1', 'needs_review', { frameIds }), card('t2', 'needs_review', { frameIds })]
    await open({ canvas, chat, runs, thread: 'q1' })
    expect(all('[data-ask-plan] [data-ask-state]').map((el) => el.dataset.askState)).toEqual(['done', 'needs_review'])
    expect(lines()[0]).toContain('Kept')
  })

  it('answers a card’s question, and retries one that failed, on its line', async () => {
    const runs = [card('t1', 'needs_input'), card('t2', 'failed', { error: 'No key' })]
    const events = {
      run_t1: [
        moved('running'),
        { type: 'question', payload: { id: 'x', text: 'Which photo?', options: ['Sea', 'City'] } },
      ] satisfies RunEventBody[],
    }
    calls.answerRun.mockResolvedValue({ run: card('t1', 'queued') })
    await open({ canvas, chat, runs, events, thread: 'q1' })
    expect(lines()[1]).toContain('No key')
    await pressAgain(button('Retry'))
    expect(calls.retryCard).not.toHaveBeenCalled()
    await press(button('Retry'))
    expect(calls.retryCard).toHaveBeenCalledWith('c', 't2')
    await press(find('[data-run-option="Sea"]'))
    expect(calls.answerRun).toHaveBeenCalledWith('run_t1', { option: 'Sea' })
  })
})

/* ---- the other views ---- */

describe('the other views', () => {
  const heading = () => find('[data-ask-heading]')?.textContent

  it.each([
    ['runs', 'Runs'],
    ['comments', 'Comments'],
    ['activity', 'Agent activity'],
  ] as const)('%s has its own head and its way back', async (view, title) => {
    await open({ chat: [ASK], thread: 'q1' })
    await act(async () => useStore.getState().setAskView(view))
    expect(heading()).toBe(title)
    expect(find('[data-ask-field]')).toBeNull()
    await press(button('Back to Ask'))
    expect(heading()).toBe('Ask')
    expect(find('[data-ask-thread="q1"]')).not.toBeNull()
  })

  it('leads to the runs from its head, which says when one waits on a person', async () => {
    const runs = () => find('[data-ask-runs]')
    await open({ chat: [ASK], runs: [aRun('running')], thread: 'q1' })
    expect(runs()!.querySelector('[role="img"]')).toBeNull()
    await act(async () => useStore.getState().upsertRun(aRun('needs_review')))
    expect(runs()!.querySelector('[role="img"]')!.getAttribute('aria-label')).toBe('A run needs you')
    await press(runs())
    expect(heading()).toBe('Runs')
    expect(document.activeElement).toBe(button('Back to Ask'))
  })

  it('gives a reader the runs, the comments and the conversation, nothing else', async () => {
    await open({ canvas: aCanvas('view'), chat: [ASK], runs: [aRun('needs_input')], thread: 'q1' })
    /* the agents' own views are an editor's */
    await act(async () => useStore.getState().setAskView('memory'))
    expect(heading()).toBe('Comments')
    await press(button('Conversation'))
    expect(find('[data-ask-thread="q1"]')).not.toBeNull()
    expect(find('[data-ask-runs] [role="img"]')!.getAttribute('aria-label')).toBe('A run needs someone')
    await press(find('[data-ask-runs]'))
    expect(heading()).toBe('Runs')
    await press(button('Conversation'))
    expect(heading()).toBe('Ask')
  })
})
