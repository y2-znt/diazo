// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types'
import { aCanvas, aFrame, aRun, asked, told } from './askRows'

/**
 * The one field of Ask: Enter sends, ⇧Enter breaks the line, and a ⌘/ focus
 * request from the page lands the keyboard in it. What is selected attaches
 * itself, `@` and `/` open its two lists, images come by the paperclip, by
 * paste and by drop. Nothing is lost by a send that fails.
 */

const mocks = vi.hoisted(() => ({
  sendChat: vi.fn(),
  agentAllowance: vi.fn(),
  uploadImageFrames: vi.fn(),
}))
vi.mock('../src/lib/api', () => ({
  api: {
    sendChat: mocks.sendChat,
    agentAllowance: mocks.agentAllowance,
    /* the field's model picker lists the connections an ask can run on */
    agentRunners: () => Promise.resolve({ runners: [] }),
  },
  ApiError: class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly body: Record<string, unknown>,
    ) {
      super(`${status}`)
    }
  },
  errorMessage: (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback),
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'alice' } } }) } }))
vi.mock('../src/lib/frameClipboard', () => ({ uploadImageFrames: mocks.uploadImageFrames }))
vi.mock('../src/lib/localRepo', () => ({
  useLocalRepo: (select: (s: { status: Record<string, never> }) => unknown) => select({ status: {} }),
  refreshLocalRepo: () => Promise.resolve({ link: null, online: false, sameDevice: false }),
}))
vi.mock('../src/components/CommentsPanel', () => ({ CommentsPanel: () => null }))
vi.mock('../src/components/MemoryPanel', () => ({ MemoryPanel: () => null }))
vi.mock('../src/components/UsagePanel', () => ({ UsagePanel: () => null }))
vi.mock('../src/components/DuelDialog', () => ({ DuelDialog: () => <div data-duel-dialog="" /> }))

const { ApiError } = await import('../src/lib/api')
const { useAskField } = await import('../src/lib/askField')
const { useRunnerPick } = await import('../src/lib/runnerPick')
const { useStore } = await import('../src/lib/store')
const { flushComposerDrafts, setComposerDraftOwner } = await import('../src/lib/composerDrafts')
const { AskPanel } = await import('../src/components/ask/AskPanel')
const { TooltipProvider } = await import('../src/components/ui/tooltip')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root | null = null
const onConnect = vi.fn()

async function render(canvasId = 'c1') {
  container = document.createElement('div')
  document.body.append(container)
  const created = createRoot(container)
  root = created
  await act(async () =>
    created.render(
      <TooltipProvider>
        <AskPanel canvasId={canvasId} onClose={() => {}} onConnect={onConnect} />
      </TooltipProvider>,
    ),
  )
}

async function unmount() {
  const stale = root
  root = null
  if (stale) await act(async () => stale.unmount())
  container.remove()
}

function field(): HTMLTextAreaElement {
  const el = container.querySelector<HTMLTextAreaElement>('[data-ask-field] textarea')
  if (!el) throw new Error('field not rendered')
  return el
}

/** Types over what is there, the caret after it. */
async function type(text: string) {
  const el = field()
  await act(async () => {
    el.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text)
    el.setSelectionRange(text.length, text.length)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  await act(async () => void field().dispatchEvent(event))
  return event
}

const click = (el: HTMLElement | null | undefined) => act(async () => el!.click())
const labelled = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.getAttribute('aria-label') === label)
const chips = () => [...container.querySelectorAll('[data-ask-field] [data-ask-chip]')].map((el) => el.textContent)
const options = () => [...container.querySelectorAll<HTMLElement>('[data-ask-menu] [role="option"]')]
const option = (name: string) => options().find((el) => el.textContent?.includes(name))
const sendButton = () => container.querySelector<HTMLButtonElement>('[data-composer-send]')!
/** What the last send carried. */
const sent = () => mocks.sendChat.mock.calls.at(-1)?.[1] as Record<string, unknown> | undefined

const PLENTY = { used: 0, limit: 5, connected: false, byoModel: false, onOwnAccount: false }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.agentAllowance.mockResolvedValue(PLENTY)
  mocks.sendChat.mockImplementation((canvasId: string, { text }: { text: string }) =>
    Promise.resolve(asked('sent', text, Date.now(), { canvasId, fromUserId: 'alice' })),
  )
  mocks.uploadImageFrames.mockImplementation((canvasId: string, files: File[]) =>
    Promise.resolve(files.map((file) => aFrame(`ref-${file.name}`, { canvasId, name: file.name }))),
  )
  let previews = 0
  URL.createObjectURL = vi.fn(() => `blob:${++previews}`)
  URL.revokeObjectURL = vi.fn()
  /* a write still inside its debounce window from the last test lands now,
     then the wipe takes it with the parked drafts */
  flushComposerDrafts()
  localStorage.clear()
  setComposerDraftOwner('alice')
  useAskField.setState({
    canvasId: null,
    threadId: undefined,
    picks: [],
    attachments: [],
    dismissed: null,
    attachError: null,
  })
  useRunnerPick.setState({ stored: null, runners: null })
  /* the last test's send may still be waiting for a frame: another canvas ends that */
  useStore.setState({ canvas: aCanvas('edit', { id: 'elsewhere' }) })
  useStore.setState({
    canvas: aCanvas('edit', { id: 'c1' }),
    chat: [],
    runs: [],
    runEvents: {},
    tasks: [],
    askView: 'ask',
    composerFocusAt: 0,
    composerDrafts: {},
    composerSend: null,
    limitWall: false,
    flyTo: null,
    activePageId: null,
  })
  useStore.getState().select(null)
})

afterEach(async () => {
  if (root) await unmount()
})

const showView = (view: 'ask' | 'activity') => act(async () => useStore.getState().setAskView(view))
const frameOn = (canvasId: string, id: string) => aFrame(id, { canvasId })

describe('the Ask field', () => {
  it('is there with its Send, which sends nothing while nothing is typed', async () => {
    await render()
    expect(sendButton().textContent).toBe('Send')
    await click(sendButton())
    expect(mocks.sendChat).not.toHaveBeenCalled()
    /* it shows where to type instead */
    expect(document.activeElement).toBe(field())
  })

  it('sends on Enter and keeps a ⇧Enter draft', async () => {
    await render()
    await type('a hero for the pricing page')
    await press('Enter', { shiftKey: true })
    expect(mocks.sendChat).not.toHaveBeenCalled()
    expect(field().value).toBe('a hero for the pricing page')

    await press('Enter')
    /* nothing selected, nothing connected: the words, on the default model */
    expect(mocks.sendChat).toHaveBeenCalledWith('c1', { text: 'a hero for the pricing page' })
    expect(field().value).toBe('')
  })

  it('leaves the Enter that ends a composition to the keyboard', async () => {
    await render()
    await type('ペー')
    await press('Enter', { isComposing: true })
    expect(mocks.sendChat).not.toHaveBeenCalled()
  })

  it('sends a line once, however often Enter is pressed', async () => {
    let arrive!: () => void
    mocks.sendChat.mockImplementationOnce(
      () => new Promise((resolve) => (arrive = () => resolve(asked('sent', 'a hero', 1, { canvasId: 'c1' })))),
    )
    await render()
    await type('a hero')
    await press('Enter')
    expect(sendButton().textContent).toBe('Sending…')
    await press('Enter')
    await act(async () => arrive())
    expect(mocks.sendChat).toHaveBeenCalledTimes(1)
  })

  it('keeps what is typed while a line is on its way', async () => {
    const pricing = aFrame('f2', { canvasId: 'c1', name: 'Pricing' })
    useStore.setState({ canvas: aCanvas('edit', { id: 'c1', frames: [pricing] }) })
    let arrive!: () => void
    mocks.sendChat.mockImplementationOnce(
      () => new Promise((resolve) => (arrive = () => resolve(asked('sent', 'a hero', 1, { canvasId: 'c1' })))),
    )
    await render()
    await type('a hero')
    await press('Enter')
    await type('a hero and a')
    await type('a hero and a @pri')
    await press('Enter')
    expect(chips()).toEqual(['Pricing'])
    await act(async () => arrive())
    expect(field().value).toBe('and a ')
    expect(chips()).toEqual(['Pricing'])
    expect(mocks.sendChat).toHaveBeenCalledTimes(1)
  })

  it('takes the keyboard on a focus request', async () => {
    await render()
    expect(document.activeElement).not.toBe(field())
    await act(async () => useStore.getState().requestComposerFocus())
    expect(document.activeElement).toBe(field())
  })

  it('is not in the other views', async () => {
    useStore.setState({ askView: 'activity' })
    await render()
    expect(container.querySelector('textarea')).toBeNull()
  })

  it('keeps the draft across a change of view, per canvas', async () => {
    await render()
    await type('half a thought')
    await showView('activity')
    expect(container.querySelector('textarea')).toBeNull()
    await showView('ask')
    expect(field().value).toBe('half a thought')
    expect(useStore.getState().composerDrafts).toEqual({ c1: 'half a thought' })
  })

  it('still reports a send that failed while another view was open', async () => {
    let fail!: (err: Error) => void
    mocks.sendChat.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    await render()
    await type('a footer')
    await press('Enter')

    await showView('activity')
    await act(async () => fail(new Error('the line dropped')))
    await showView('ask')
    expect(container.textContent).toContain('the line dropped')
    expect(field().value).toBe('a footer') // the draft is there for a retry

    /* touching the draft takes the failure down */
    await type('a footer, retried')
    expect(container.textContent).not.toContain('the line dropped')
  })

  it('carries the model picked in it', async () => {
    const runner = { provider: 'chatgpt', name: 'ChatGPT', models: [{ id: 'gpt-5', name: 'GPT-5', blurb: '' }] }
    await render()
    useRunnerPick.setState({
      runners: { runners: [runner] } as never,
      stored: { provider: 'chatgpt', model: 'gpt-5' },
    })
    await type('a hero')
    await press('Enter')
    expect(sent()).toMatchObject({ runner: { provider: 'chatgpt', model: 'gpt-5' } })
  })
})

describe('the camera after a send', () => {
  it('flies to the first new frame', async () => {
    const there = frameOn('c1', 'there')
    useStore.setState({ canvas: aCanvas('edit', { id: 'c1', frames: [there] }) })
    await render()
    await type('a hero')
    await press('Enter')
    useStore.setState({ canvas: null }) // a reconnect, not a navigation
    useStore.setState({ canvas: aCanvas('edit', { id: 'c1', frames: [there] }) })
    expect(useStore.getState().flyTo).toBeNull()
    useStore.setState({ canvas: aCanvas('edit', { id: 'c1', frames: [there, frameOn('c1', 'delivered')] }) })
    expect(useStore.getState().flyTo).toMatchObject({ frameId: 'delivered' })
  })

  it('flies on this canvas only', async () => {
    await render()
    await type('a hero')
    await press('Enter')
    expect(useStore.getState().flyTo).toBeNull()

    /* another canvas opened before the agent delivered: its frames are not
       deliverables, and the watch is over */
    useStore.setState({ canvas: null })
    useStore.setState({ canvas: aCanvas('edit', { id: 'c2', frames: [frameOn('c2', 'elsewhere')] }) })
    expect(useStore.getState().flyTo).toBeNull()
    useStore.setState({ canvas: aCanvas('edit', { id: 'c1', frames: [frameOn('c1', 'late')] }) })
    expect(useStore.getState().flyTo).toBeNull()
  })
})

describe('the draft', () => {
  it('is parked and restored after a reload', async () => {
    await render()
    await type('half a thought')
    flushComposerDrafts()
    expect(localStorage.getItem('doop:composer-draft:alice:c1')).toContain('half a thought')

    /* a reload forgets memory but keeps storage; the next mount restores */
    await act(async () => useStore.setState({ composerDrafts: {} }))
    await showView('activity')
    await showView('ask')
    expect(field().value).toBe('half a thought')
  })

  it('is no longer parked once the line is sent', async () => {
    await render()
    await type('a hero')
    flushComposerDrafts()
    await press('Enter')
    expect(field().value).toBe('')
    expect(localStorage.getItem('doop:composer-draft:alice:c1')).toBeNull()
  })

  it('is each canvas’s own across reloads', async () => {
    await render('c1')
    await type('first canvas')
    flushComposerDrafts()
    await unmount()

    /* canvas two after a reload: fresh memory, its own empty field */
    useStore.setState({ composerDrafts: {} })
    await render('c2')
    expect(field().value).toBe('')
    await type('second canvas')
    flushComposerDrafts()
    await unmount()

    /* back on canvas one after another reload: its draft is still there */
    useStore.setState({ composerDrafts: {} })
    await render('c1')
    expect(field().value).toBe('first canvas')
    expect(localStorage.getItem('doop:composer-draft:alice:c2')).toContain('second canvas')
  })

  it('in memory wins over an older parked one', async () => {
    localStorage.setItem('doop:composer-draft:alice:c1', JSON.stringify({ text: 'parked earlier', at: Date.now() }))
    useStore.setState({ composerDrafts: { c1: 'typed this session' } })
    await render()
    expect(field().value).toBe('typed this session')
  })

  it('is never shown to another account', async () => {
    await render()
    await type('alice was writing this')
    flushComposerDrafts()
    await unmount()

    /* bob signs in on the same browser: fresh memory, alice's text gone */
    setComposerDraftOwner('bob')
    useStore.setState({ composerDrafts: {} })
    await render()
    expect(field().value).toBe('')
    expect(localStorage.getItem('doop:composer-draft:alice:c1')).toBeNull()
  })

  it('can be handed off before the field is there', async () => {
    /* Home's prompt flow: the brief rides to the fresh canvas as its draft */
    useStore.getState().setComposerDraft('c1', 'a pricing page, three drafts')
    await render()
    expect(field().value).toBe('a pricing page, three drafts')
  })
})

/* ---- what it points at ---- */

const HERO = aFrame('f1', {
  canvasId: 'c1',
  name: 'Hero',
  html: '<body><main><h1>Pay yearly</h1></main></body>',
})
const PRICING = aFrame('f2', { canvasId: 'c1', name: 'Pricing' })
const TITLE = 'body:nth-of-type(1) > main:nth-of-type(1) > h1:nth-of-type(1)'
const pages = [
  { id: 'p', name: 'Page 1' },
  { id: 'p2', name: 'Checkout flow' },
]
const show = (extra: Partial<Canvas> = {}, role: 'edit' | 'comment' = 'edit') =>
  useStore.setState({ canvas: aCanvas(role, { id: 'c1', frames: [HERO, PRICING], pages, ...extra }) })
const select = (id: string | null) => act(async () => useStore.getState().select(id))

describe('the selection', () => {
  beforeEach(() => show())

  it('attaches itself and goes with the ask', async () => {
    await render()
    expect(chips()).toEqual([])
    await select('f1')
    expect(chips()).toEqual(['Hero'])
    await type('make it bolder')
    await press('Enter')
    expect(mocks.sendChat).toHaveBeenCalledWith('c1', { text: 'make it bolder', context: { frames: ['f1'] } })
  })

  it('is the element once one is selected', async () => {
    await render()
    await select('f1')
    await act(async () => useStore.getState().setSelectedElement({ frameId: 'f1', selector: TITLE }))
    expect(chips()).toEqual(['Pay yearly'])
    await type('make it bolder')
    await press('Enter')
    expect(sent()).toEqual({ text: 'make it bolder', context: { element: { frameId: 'f1', selector: TITLE } } })
  })

  it('can be taken off before sending, and comes back with the next one', async () => {
    await render()
    await select('f1')
    await click(labelled('Remove Hero'))
    expect(chips()).toEqual([])
    await type('something new')
    await press('Enter')
    expect(sent()).toEqual({ text: 'something new' })

    await select('f2')
    expect(chips()).toEqual(['Pricing'])
    /* Escape does it from the keyboard */
    await press('Escape')
    expect(chips()).toEqual([])
  })

  it('says how many it takes when there are more than one ask carries', async () => {
    const many = Array.from({ length: 14 }, (_, i) => aFrame(`m${i}`, { canvasId: 'c1' }))
    show({ frames: many })
    await render()
    await act(async () => useStore.setState({ selectedIds: many.slice(0, 3).map(({ id }) => id) }))
    expect(chips()).toEqual(['3 frames'])
    await act(async () => useStore.setState({ selectedIds: many.map(({ id }) => id) }))
    expect(chips()).toEqual(['12 of 14 frames'])
  })
})

describe('typing @', () => {
  const far = aFrame('far', { canvasId: 'c1', name: 'Far', pageId: 'p2' })
  const box = aFrame('box', { canvasId: 'c1', name: 'Box', html: '<body data-doop-canvas-element="rectangle"></body>' })
  beforeEach(() => show({ frames: [HERO, box, PRICING, far] }))

  it('lists the designs of this page, then the pages', async () => {
    await render()
    await type('Match @')
    expect(container.querySelector('[data-ask-menu="point"]')).not.toBeNull()
    expect(options().map((el) => el.textContent)).toEqual(['Hero', 'Pricing', 'Page 1', 'Checkout flow'])
  })

  it('points at the one picked, by the keyboard alone', async () => {
    await render()
    await type('Match @pri')
    expect(options().map((el) => el.textContent)).toEqual(['Pricing'])
    expect(field().getAttribute('aria-activedescendant')).toBe(options()[0]!.id)
    await press('Enter')
    /* the pick took the Enter: nothing went out */
    expect(mocks.sendChat).not.toHaveBeenCalled()
    expect(field().value).toBe('Match ')
    expect(chips()).toEqual(['Pricing'])

    /* it is not offered twice */
    await type('Match @')
    expect(options().map((el) => el.textContent)).not.toContain('Pricing')
    await press('ArrowDown')
    await press('ArrowDown')
    expect(options().find((el) => el.getAttribute('aria-selected') === 'true')?.textContent).toBe('Checkout flow')
    await press('Tab')
    expect(chips()).toEqual(['Pricing', 'Checkout flow'])

    await type('Match these')
    await press('Enter')
    expect(sent()).toEqual({ text: 'Match these', context: { frames: ['f2'], pages: ['p2'] } })
    /* they went with that line */
    expect(chips()).toEqual([])
  })

  it('shows a frame once when it is named and selected', async () => {
    await render()
    await select('f1')
    await type('@her')
    await press('Enter')
    expect(chips()).toEqual(['Hero'])
    await click(labelled('Remove Hero'))
    /* the name is off: the selection is what is left */
    expect(chips()).toEqual(['Hero'])
  })

  it('closes on Escape, and only the list', async () => {
    await render()
    await select('f1')
    await type('Match @pri')
    const escape = await press('Escape')
    expect(escape.defaultPrevented).toBe(true)
    expect(options()).toEqual([])
    expect(field().value).toBe('Match @pri')
    expect(chips()).toEqual(['Hero'])
    /* it stays closed while the same name goes on */
    await type('Match @pric')
    expect(options()).toEqual([])
    await type('Match @her')
    expect(options()).toHaveLength(1)
  })
})

describe('typing /', () => {
  const skills = [{ name: 'pricing-page', description: 'When asked for a pricing page' }] as Canvas['skills']

  it('lists the skills, then what the field can start', async () => {
    show({ skills } as Partial<Canvas>)
    await render()
    await type('/')
    expect(options().map((el) => el.textContent)).toEqual([
      '/pricing-pageWhen asked for a pricing page',
      'Attach images',
      'Compare models on this brief',
      'Connect AI',
    ])
  })

  it('writes the skill picked, for the rest of the ask', async () => {
    show({ skills } as Partial<Canvas>)
    await render()
    await type('/pri')
    await press('Enter')
    expect(field().value).toBe('/pricing-page ')
    expect(options()).toEqual([])
    expect(mocks.sendChat).not.toHaveBeenCalled()
  })

  it('starts a duel on the brief, connects an AI, leaves the conversation', async () => {
    useStore.setState({ chat: [asked('q1', 'A pricing page?', Date.now(), { canvasId: 'c1' })] })
    await render()
    expect(useAskField.getState().threadId).toBe('q1')
    await type('Tiers /new')
    await click(option('New thread'))
    expect(useAskField.getState().threadId).toBeNull()
    expect(field().value).toBe('Tiers ')

    await type('Tiers /conn')
    await press('Enter')
    expect(onConnect).toHaveBeenCalled()

    await type('Tiers /comp')
    await press('Enter')
    expect(container.querySelector('[data-duel-dialog]')).not.toBeNull()
  })
})

/* ---- images ---- */

describe('images', () => {
  const image = (name: string, size = 10) => {
    const file = new File(['x'], name, { type: 'image/png' })
    Object.defineProperty(file, 'size', { value: size })
    return file
  }
  const pick = (...files: File[]) =>
    act(async () => {
      const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
      Object.defineProperty(input, 'files', { configurable: true, value: files })
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
  /** Whether the panel took it. */
  const hand = async (type: 'paste' | 'dragover' | 'drop', key: string, files: File[], target: Element) => {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, key, { value: { files, types: ['Files'], dropEffect: 'none' } })
    await act(async () => void target.dispatchEvent(event))
    return event.defaultPrevented
  }

  it('come by the paperclip, by paste and by drop, and go with the ask', async () => {
    await render()
    await pick(image('a.png'))
    await hand('paste', 'clipboardData', [image('b.png')], field())
    const panel = container.firstElementChild!
    await hand('dragover', 'dataTransfer', [image('c.png')], panel)
    expect(container.textContent).toContain('Drop images to attach them')
    await hand('drop', 'dataTransfer', [image('c.png')], panel)
    expect(container.textContent).not.toContain('Drop images to attach them')
    expect(chips()).toEqual(['a.png', 'b.png', 'c.png'])

    await click(labelled('Remove b.png'))
    await type('like these')
    await press('Enter')
    expect(sent()).toEqual({ text: 'like these', context: { attachments: ['ref-a.png', 'ref-c.png'] } })
    expect(chips()).toEqual([])
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3)
  })

  it('are an editor’s: from anyone else the panel takes none', async () => {
    show({}, 'comment')
    await render()
    const panel = container.firstElementChild!
    expect(await hand('paste', 'clipboardData', [image('a.png')], field())).toBe(false)
    expect(await hand('dragover', 'dataTransfer', [image('b.png')], panel)).toBe(false)
    expect(await hand('drop', 'dataTransfer', [image('b.png')], panel)).toBe(false)
    expect(chips()).toEqual([])
  })

  it('stop at four, and at 5 MB each', async () => {
    await render()
    await pick(image('big.png', 6 * 1024 * 1024))
    expect(chips()).toEqual([])
    expect(container.textContent).toContain('“big.png” is over 5 MB')
    await pick(...['a', 'b', 'c', 'd', 'e'].map((name) => image(`${name}.png`)))
    expect(chips()).toHaveLength(4)
    expect(container.textContent).toContain('Up to 4 images at a time')
  })

  it('stay on the field when the send fails, and are not uploaded twice', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    mocks.sendChat.mockRejectedValueOnce(new Error('the line dropped'))
    await render()
    await pick(image('a.png'))
    await type('like this')
    await press('Enter')
    expect(field().value).toBe('like this')
    expect(chips()).toEqual(['a.png'])
    expect(container.textContent).toContain('the line dropped')

    await press('Enter')
    expect(sent()).toEqual({ text: 'like this', context: { attachments: ['ref-a.png'] } })
    expect(mocks.uploadImageFrames.mock.calls.map(([, files]) => (files as File[]).length)).toEqual([1, 0])
  })
})

it('takes what is no longer on the canvas off the field, and keeps the words', async () => {
  show()
  mocks.sendChat.mockRejectedValueOnce(new ApiError(400, { missing: ['f2'] } as never))
  await render()
  for (const name of ['her', 'pri']) {
    await type(`Match @${name}`)
    await press('Enter')
  }
  await type('Match these')
  await press('Enter')
  expect(container.textContent).toContain('What you pointed at is no longer on the canvas.')
  expect(chips()).toEqual(['Hero'])
  expect(field().value).toBe('Match these')
  await press('Enter')
  expect(sent()).toEqual({ text: 'Match these', context: { frames: ['f1'] } })
})

/* ---- who pays, who may ---- */

describe('without a free task left', () => {
  const NONE = { ...PLENTY, used: 5 }
  beforeEach(() => mocks.agentAllowance.mockResolvedValue(NONE))
  const walled = () => useStore.getState().limitWall

  it('an ask meets the wall instead of a failure, and keeps its words', async () => {
    await render()
    await type('a hero')
    await press('Enter')
    expect(walled()).toBe(true)
    expect(mocks.sendChat).not.toHaveBeenCalled()
    expect(field().value).toBe('a hero')
  })

  it('meets it too when only the server knew', async () => {
    mocks.agentAllowance.mockResolvedValue(PLENTY)
    mocks.sendChat.mockRejectedValueOnce(new ApiError(403, { error: 'resident_limit' } as never))
    await render()
    await type('a hero')
    await press('Enter')
    expect(walled()).toBe(true)
    expect(field().value).toBe('a hero')
    /* the wall says it: no failure under it */
    expect(useStore.getState().composerSend).toBeNull()
  })

  it('goes out once an account was connected meanwhile', async () => {
    await render()
    mocks.agentAllowance.mockResolvedValue({ ...NONE, byoModel: true })
    await type('a hero')
    await press('Enter')
    expect(mocks.sendChat).toHaveBeenCalled()
  })

  it('an answer to what the agent asked costs none', async () => {
    useStore.setState({
      chat: [told('m1', 'Which plan?', 2, { canvasId: 'c1' }), asked('q1', 'Pricing', 1, { canvasId: 'c1' })],
      runs: [aRun('needs_input', { canvasId: 'c1' })],
    })
    await render()
    await type('The yearly one')
    await press('Enter')
    expect(walled()).toBe(false)
    expect(sent()).toEqual({ text: 'The yearly one', threadId: 'm1' })
  })

  it('a commenter writes to the room, which runs nothing', async () => {
    show({ skills: [{ name: 'brand', description: 'Our rules' }] } as Partial<Canvas>, 'comment')
    await render()
    expect(field().getAttribute('aria-label')).toBe('Message the room')
    expect(labelled('Attach images')).toBeUndefined()
    await type('/')
    expect(options().map((el) => el.textContent)).toEqual(['Connect AI'])
    await type('Looks right to me')
    await press('Enter')
    expect(walled()).toBe(false)
    expect(mocks.sendChat).toHaveBeenCalledWith('c1', { text: 'Looks right to me' })
  })
})
