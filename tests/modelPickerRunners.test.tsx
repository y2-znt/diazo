// @vitest-environment happy-dom
import { act, type ComponentProps, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRunners, RunnerPick } from '../shared/agentRunner.ts'
import type { FavoriteView } from '../shared/modelPreferences.ts'
const mocks = vi.hoisted(() => ({
  runners: vi.fn(),
  models: vi.fn(),
  saveLastPick: vi.fn(),
  saveFavoriteModels: vi.fn(),
  startDuel: vi.fn(),
  capture: vi.fn(),
  navigate: vi.fn(),
}))
vi.mock('../src/lib/api', () => ({
  api: {
    agentRunners: mocks.runners,
    agentModels: mocks.models,
    saveLastPick: mocks.saveLastPick,
    saveFavoriteModels: mocks.saveFavoriteModels,
    startDuel: mocks.startDuel,
  },
  errorMessage: (_err: unknown, fallback: string) => fallback,
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: mocks.capture } }))
vi.mock('../src/App', () => ({ navigate: mocks.navigate }))
import { ModelPicker } from '../src/components/ModelPicker'
import { BrandMark } from '../src/components/ui/brand-mark'
import { ServerIcon } from '../src/components/ui/icons'
import { currentRunnerPick, useRunnerPick } from '../src/lib/runnerPick'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ALL = ['low', 'medium', 'high', 'max'] as const
const opusStar: FavoriteView = {
  provider: 'claude-local',
  model: 'opus',
  name: 'Opus',
  connection: 'Claude',
  available: true,
}
const goneStar: FavoriteView = {
  provider: 'deepseek-key',
  model: 'deepseek-flash',
  name: 'DeepSeek Flash',
  connection: 'DeepSeek',
  available: false,
}
const both: AgentRunners = {
  runners: [
    {
      provider: 'claude-local',
      name: 'Claude',
      online: true,
      model: 'sonnet',
      models: [
        { id: 'opus', name: 'Opus', blurb: 'the big one', notches: [...ALL] },
        { id: 'sonnet', name: 'Sonnet', blurb: 'the everyday one', notches: [...ALL] },
      ],
    },
    {
      provider: 'chatgpt',
      name: 'ChatGPT',
      email: 'alice@example.com',
      model: 'gpt-5.6-terra',
      models: [
        { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', blurb: 'the workhorse', notches: ['low', 'medium', 'high'] },
        { id: 'gpt-old', name: 'GPT Old', blurb: '', notches: [] },
        { id: 'gpt-pro', name: 'GPT Pro', blurb: '', notches: ['high'] },
      ],
    },
  ],
  default: 'claude-local',
  favorites: [],
}

/* a long list, two versions of every line */
const LINES = ['Astra', 'Sol', 'Terra', 'Luna', 'Argon', 'Neon', 'Carbon', 'Helium', 'Krypton', 'Xenon']
const FRONT = LINES.slice(0, 8).map((line) => `${line} 2`)
const long: AgentRunners = {
  runners: [
    {
      provider: 'openrouter-key',
      name: 'OpenRouter',
      model: 'astra-2',
      models: LINES.flatMap((line) =>
        [1, 2].map((version) => ({
          id: `${line.toLowerCase()}-${version}`,
          name: `${line} ${version}`,
          blurb: '',
          notches: [...ALL],
        })),
      ),
    },
  ],
  default: 'openrouter-key',
  favorites: [],
}

let root: Root
let container: HTMLDivElement
const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)))
const chip = () => container.querySelector<HTMLButtonElement>('[data-model-chip]')!
const menu = () => document.querySelector<HTMLElement>('[data-model-menu]')
const list = () => document.querySelector<HTMLElement>('[data-model-list]')
const click = async (el: HTMLElement | null | undefined) => {
  expect(el).toBeTruthy()
  await act(async () => el!.click())
  await settle()
}
const group = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="group"]')].find(
    (el) => document.getElementById(el.getAttribute('aria-labelledby') ?? '')?.textContent === label,
  )
/* a row's own name, without the line under it */
const nameOf = (row: Element) => row.querySelector('[data-cell="main"] [title]')?.textContent ?? ''
const rowsIn = (el: HTMLElement | null | undefined) => [...(el?.querySelectorAll<HTMLElement>('[data-picked]') ?? [])]
const names = (el: HTMLElement | null | undefined) => rowsIn(el).map(nameOf)
const rowIn = (el: HTMLElement | null | undefined, name: string) => rowsIn(el).find((row) => nameOf(row) === name)
const main = (row: HTMLElement | undefined) => row?.querySelector<HTMLElement>('[data-cell="main"]')
const star = (row: HTMLElement | undefined) => row?.querySelector<HTMLElement>('[data-cell="star"]')
const provider = (id: string) => menu()?.querySelector<HTMLElement>(`[data-provider="${id}"] [data-cell="main"]`)
const slider = () => menu()!.querySelector<HTMLInputElement>('input[type="range"]')!
const fold = () => list()!.querySelector<HTMLElement>('[aria-expanded]')!
const search = () => document.querySelector<HTMLInputElement>('input[aria-label="Search models"]')
const setValue = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
const key = (name: string, el: Element = document.activeElement!) =>
  act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
const slideTo = async (index: number) => {
  await setValue(slider(), String(index))
  await act(async () => {
    slider().dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }))
  })
  await settle()
}
const render = async (
  answer: AgentRunners = both,
  stored: RunnerPick | null = null,
  props: ComponentProps<typeof ModelPicker> = {},
) => {
  if (stored) useRunnerPick.setState({ stored })
  mocks.runners.mockResolvedValue(stored ? { ...answer, lastPick: stored } : answer)
  await act(async () => root.render(<ModelPicker {...props} />))
  await settle()
}
/* a pointer that comes over an element, or leaves it */
const pointer = (type: 'pointerover' | 'pointerout', el: HTMLElement | null | undefined, pointerType = 'mouse') =>
  act(async () => void el!.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType })))
const wait = (ms: number) => act(async () => new Promise<void>((resolve) => setTimeout(resolve, ms)))

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  useRunnerPick.setState({ stored: null, runners: null, failed: false, problem: null })
  mocks.models.mockResolvedValue({ models: [], live: false })
  mocks.saveLastPick.mockResolvedValue({})
  mocks.saveFavoriteModels.mockResolvedValue({})
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('the chip', () => {
  it('reads the model and the effort as one, Medium for a person who never chose', async () => {
    await render()
    expect(chip().textContent).toBe('Sonnet · Medium')
    expect(chip().getAttribute('aria-label')).toBe('Model: Sonnet, effort: Medium')
    expect(container.querySelectorAll('button')).toHaveLength(1)
    expect(currentRunnerPick()).toEqual({ provider: 'claude-local', model: 'sonnet', effort: 'medium' })
  })

  it('leaves the effort out for a model with no control, and sends none', async () => {
    await render(both, { provider: 'chatgpt', model: 'gpt-old', effort: 'high' })
    expect(chip().textContent).toBe('GPT Old')
    expect(currentRunnerPick()).toEqual({ provider: 'chatgpt', model: 'gpt-old' })
  })

  it('falls back to the default when the stored connection is gone', async () => {
    await render(
      { ...both, runners: [both.runners[0]!] },
      { provider: 'chatgpt', model: 'gpt-5.6-terra', effort: 'high' },
    )
    expect(chip().textContent).toBe('Sonnet · High')
  })

  it('says so with nothing connected, and links to Settings', async () => {
    await render({ runners: [], favorites: [] })
    expect(chip().textContent).toBe('Diazo Agent')
    expect(currentRunnerPick()).toBeUndefined()
    await click(chip())
    expect(menu()!.textContent).toContain('Nothing connected yet')
    expect(menu()!.querySelector('input[type="range"]')).toBeNull()
    await click([...menu()!.querySelectorAll('button')].find((b) => b.textContent === 'Connect a model…'))
    expect(mocks.navigate).toHaveBeenCalledWith('/settings?pane=agent')
  })

  it('offers another try when the connections could not be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.runners.mockRejectedValueOnce(new Error('down'))
    await act(async () => root.render(<ModelPicker />))
    await settle()
    await click(chip())
    expect(menu()!.textContent).toContain('Could not load your models.')
    mocks.runners.mockResolvedValue(both)
    await click([...menu()!.querySelectorAll('button')].find((b) => b.textContent === 'Try again'))
    expect(chip().textContent).toBe('Sonnet · Medium')
    expect(group('Providers')).toBeTruthy()
  })
})

describe('favourites', () => {
  it('says how to add one while there is none, under the model in use', async () => {
    await render()
    await click(chip())
    expect(names(group('Favourites'))).toEqual(['Sonnet'])
    expect(star(rowIn(group('Favourites'), 'Sonnet'))!.getAttribute('aria-pressed')).toBe('false')
    expect(group('Favourites')!.textContent).toContain('Star a model to keep it here.')
  })

  it('picks in one click and saves the pick for the person', async () => {
    await render({ ...both, favorites: [opusStar] })
    await click(chip())
    await click(main(rowIn(group('Favourites'), 'Opus')))
    expect(menu()).toBeNull()
    expect(chip().textContent).toBe('Opus · Medium')
    expect(mocks.saveLastPick).toHaveBeenCalledWith({ provider: 'claude-local', model: 'opus' })
    expect(mocks.capture).toHaveBeenCalledWith('agent_runner_picked', {
      provider: 'claude-local',
      model: 'opus',
      via: 'composer',
    })
  })

  it('keeps an unavailable one, says why, removes it and never picks it', async () => {
    await render({ ...both, favorites: [goneStar, opusStar] })
    await click(chip())
    const row = rowIn(group('Favourites'), 'DeepSeek Flash')
    expect(row!.textContent).toContain('DeepSeek is not connected')
    expect(main(row)!.getAttribute('aria-disabled')).toBe('true')
    await click(main(row))
    expect(menu()).toBeTruthy()
    expect(mocks.saveLastPick).not.toHaveBeenCalled()
    act(() => star(row)!.focus())
    await click(star(row))
    /* the model in use leads, starred or not */
    expect(names(group('Favourites'))).toEqual(['Sonnet', 'Opus'])
    expect(mocks.saveFavoriteModels).toHaveBeenCalledWith([{ provider: 'claude-local', model: 'opus' }])
    /* the keyboard stays in the list, on the star that took its place */
    expect(document.activeElement).toBe(star(rowIn(group('Favourites'), 'Opus')))
  })

  it('stars from a provider’s list, and goes back when the save fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await render()
    await click(chip())
    await click(provider('claude-local'))
    expect(star(rowIn(list(), 'Opus'))!.getAttribute('aria-label')).toBe('Favourite: Opus')
    await click(star(rowIn(list(), 'Opus')))
    expect(star(rowIn(list(), 'Opus'))!.getAttribute('aria-pressed')).toBe('true')
    expect(names(group('Favourites'))).toEqual(['Sonnet', 'Opus'])
    /* that star was saved: it is in what the server answers when asked again */
    mocks.runners.mockResolvedValue({ ...both, favorites: [opusStar] })
    mocks.saveFavoriteModels.mockRejectedValueOnce(new Error('offline'))
    await click(star(rowIn(list(), 'Sonnet')))
    expect(names(group('Favourites'))).toEqual(['Sonnet', 'Opus'])
    expect(star(rowIn(list(), 'Sonnet'))!.getAttribute('aria-pressed')).toBe('false')
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('Could not save your favourites')
  })

  it('does not pass an unread list for an empty one, and offers no star to lose it with', async () => {
    const { favorites: _favorites, ...unread } = both
    await render(unread)
    await click(chip())
    expect(group('Favourites')!.textContent).toContain('Could not read your favourites.')
    await click(provider('claude-local'))
    expect(star(rowIn(list(), 'Opus'))).toBeNull()
  })
})

describe('providers', () => {
  it('shows each one with its logo and its own name, wherever the menu names it', async () => {
    /* the shapes of a drawing: what tells one logo from another */
    const shapes = (svg: Element | null | undefined) =>
      [...(svg?.querySelectorAll('*') ?? [])].map((shape) => shape.getAttribute('d') ?? shape.tagName)
    const drawn = (mark: ReactElement) => {
      const box = document.createElement('div')
      box.innerHTML = renderToStaticMarkup(mark)
      return shapes(box.querySelector('svg'))
    }
    const logo = (el: Element | null | undefined) => shapes(el?.querySelector('svg'))
    const claude = drawn(<BrandMark brand="claude" />)
    const gateway: AgentRunners['runners'][number] = {
      provider: 'custom:gateway1',
      name: 'My Gateway',
      model: 'house',
      models: [{ id: 'house', name: 'House', blurb: '' }],
    }
    await render({ ...both, runners: [...both.runners, gateway], favorites: [opusStar] })
    await click(chip())
    expect(logo(provider('claude-local'))).toEqual(claude)
    expect(logo(provider('chatgpt'))).toEqual(drawn(<BrandMark brand="openai" />))
    expect(logo(provider('custom:gateway1'))).toEqual(drawn(<ServerIcon />))
    expect(main(rowIn(group('Favourites'), 'Opus'))!.textContent).toBe('OpusClaude')
    expect(logo(main(rowIn(group('Favourites'), 'Opus')))).toEqual(claude)
    await click(provider('claude-local'))
    expect(logo(list())).toEqual(claude)
  })

  it('shows each connection with its count, one that is offline in words', async () => {
    await render({ ...both, runners: [{ ...both.runners[0]!, online: false }, both.runners[1]!] })
    await click(chip())
    expect(provider('chatgpt')!.textContent).toBe('ChatGPT3')
    expect(provider('chatgpt')!.getAttribute('aria-label')).toBe('ChatGPT, 3 models')
    expect(provider('claude-local')!.textContent).toBe('ClaudeNot running')
    expect(provider('claude-local')!.getAttribute('aria-label')).toBe('Claude, 2 models. Desktop app not running')
    expect(menu()!.textContent).not.toContain('alice@example.com')
    /* its models can be picked all the same: the ask waits for the app */
    await click(provider('claude-local'))
    expect(list()!.textContent).toContain('Desktop app not running')
    await click(main(rowIn(list(), 'Opus')))
    expect(chip().textContent).toBe('Opus · Medium')
  })

  it('opens its models beside the menu, the pick marked, and picks one', async () => {
    await render()
    await click(chip())
    await click(provider('claude-local'))
    expect(names(list())).toEqual(['Opus', 'Sonnet'])
    /* what it is for in two words, its provider's own in the tooltip */
    expect(rowIn(list(), 'Opus')!.textContent).toBe('Opuscomplex work')
    expect(rowIn(list(), 'Opus')!.querySelector('[title^="Opus"]')!.getAttribute('title')).toBe('Opus. the big one')
    expect(main(rowIn(list(), 'Sonnet'))!.getAttribute('aria-pressed')).toBe('true')
    await click(main(rowIn(list(), 'Opus')))
    expect(menu()).toBeNull()
    expect(list()).toBeNull()
    expect(chip().textContent).toBe('Opus · Medium')
  })

  it('says why a desktop’s models are not its own list, and what brings it', async () => {
    const plan = both.runners[0]!
    for (const [unlisted, words] of [
      ['away', 'Open Diazo on your computer to see its models.'],
      ['oldApp', 'Update the Diazo app on your computer to see each model by name and version.'],
      ['noAnswer', 'It did not say which models it has. Refresh it in Settings.'],
      [undefined, undefined],
    ] as const) {
      await render({ ...both, runners: [{ ...plan, ...(unlisted ? { unlisted } : {}) }] })
      await click(chip())
      await click(provider('claude-local'))
      const notes = [...list()!.querySelectorAll('p')].map((p) => p.textContent)
      expect(notes).toEqual([...(words ? [words] : []), 'Star a model to keep it in Favourites.'])
      act(() => root.unmount())
      root = createRoot(container)
      useRunnerPick.setState({ stored: null, runners: null })
    }
  })

  it('shows a pick saved under a short name as the model it is', async () => {
    const plan = {
      ...both.runners[0]!,
      model: 'claude-sonnet-5-6',
      models: [
        { id: 'claude-opus-5-6', name: 'Opus 5.6', blurb: '', aliases: ['opus'], recommended: true, notches: [...ALL] },
        { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6', blurb: '', aliases: ['sonnet'], notches: [...ALL] },
      ],
    }
    await render({ ...both, runners: [plan] }, { provider: 'claude-local', model: 'opus' })
    expect(chip().textContent).toBe('Opus 5.6 · Medium')
    expect(currentRunnerPick()).toEqual({ provider: 'claude-local', model: 'claude-opus-5-6', effort: 'medium' })
    await click(chip())
    await click(provider('claude-local'))
    expect(names(list())).toEqual(['Opus 5.6'])
    expect(main(rowIn(list(), 'Opus 5.6'))!.getAttribute('aria-pressed')).toBe('true')
  })

  it('opens on the newest of its first eight lines, the rest folded in place', async () => {
    await render(long)
    await click(chip())
    await click(provider('openrouter-key'))
    expect(names(list())).toEqual(FRONT)
    expect(fold().textContent).toBe('More models (12)')
    expect(fold().getAttribute('aria-expanded')).toBe('false')
    await click(fold())
    expect(fold().getAttribute('aria-expanded')).toBe('true')
    expect(names(list())).toHaveLength(20)
  })

  it('leads the list with a pick from further down', async () => {
    await render(long, { provider: 'openrouter-key', model: 'neon-1', effort: 'low' })
    await click(chip())
    await click(provider('openrouter-key'))
    expect(names(list())).toEqual(['Neon 1', ...FRONT])
    expect(main(rowIn(list(), 'Neon 1'))!.getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement).toBe(main(rowIn(list(), 'Neon 1')))
  })

  it('searches a long list, the fold included, and Enter takes the first match', async () => {
    await render(long)
    await click(chip())
    await click(provider('openrouter-key'))
    act(() => search()!.focus())
    await key('Enter')
    expect(mocks.saveLastPick).not.toHaveBeenCalled()
    await setValue(search()!, 'xenon')
    expect(names(list())).toEqual(['Xenon 1', 'Xenon 2'])
    await setValue(search()!, 'zzz')
    expect(list()!.textContent).toContain('No model matches “zzz”.')
    await setValue(search()!, 'xenon 2')
    await key('Enter')
    expect(chip().textContent).toBe('Xenon 2 · Medium')
  })

  it('starts on the pick, goes up to the search and round to the last line', async () => {
    await render(long)
    await click(chip())
    await click(provider('openrouter-key'))
    expect(document.activeElement).toBe(main(rowIn(list(), 'Astra 2')))
    await key('ArrowUp')
    expect(document.activeElement).toBe(search())
    await key('ArrowUp')
    expect(document.activeElement).toBe(fold())
    await key('ArrowDown')
    expect(document.activeElement).toBe(search())
  })

  it('opens another connection for a mouse that rests on it, not for one passing by nor for a finger', async () => {
    await render()
    await click(chip())
    await pointer('pointerover', provider('claude-local'))
    await pointer('pointerout', provider('claude-local'))
    await pointer('pointerover', provider('chatgpt'), 'touch')
    await wait(150)
    expect(list()).toBeNull()
    await pointer('pointerover', provider('claude-local'))
    await wait(150)
    expect(names(list())).toEqual(['Opus', 'Sonnet'])
    /* the way to these models crosses the other lines: they wait longer */
    await pointer('pointerover', provider('chatgpt'))
    await wait(150)
    expect(names(list())).toEqual(['Opus', 'Sonnet'])
    await wait(200)
    expect(names(list())).toEqual(['GPT-5.6 Terra', 'GPT Old', 'GPT Pro'])
    /* the keyboard goes along */
    expect(document.activeElement).toBe(main(rowIn(list(), 'GPT-5.6 Terra')))
  })

  it('has no search on a short list', async () => {
    await render()
    await click(chip())
    await click(provider('claude-local'))
    expect(search()).toBeNull()
  })

  it('lists a pick the catalog does not know without writing it into the catalog', async () => {
    await render(both, { provider: 'claude-local', model: 'claude-opus-4-1' })
    await click(chip())
    await click(provider('claude-local'))
    expect(rowsIn(list())[0]!.dataset.picked).toBe('true')
    expect(useRunnerPick.getState().runners?.runners[0]?.models.map((m) => m.id)).toEqual(['opus', 'sonnet'])
  })
})

describe('effort', () => {
  it('offers the notches the model takes, names one and says what it changes', async () => {
    await render()
    await click(chip())
    expect(slider().max).toBe('3')
    expect(slider().getAttribute('aria-valuetext')).toBe('Medium')
    expect(menu()!.textContent).toContain('Faster')
    expect(menu()!.textContent).toContain('Smarter')
    await slideTo(3)
    expect(slider().getAttribute('aria-valuetext')).toBe('Max')
    expect(menu()!.textContent).toContain('All the thinking it can do. Costs the most.')
    expect(menu()).toBeTruthy()
    expect(chip().textContent).toBe('Sonnet · Max')
    expect(currentRunnerPick()).toEqual({ provider: 'claude-local', model: 'sonnet', effort: 'max' })
    expect(mocks.saveLastPick).toHaveBeenLastCalledWith({ provider: 'claude-local', model: 'sonnet', effort: 'max' })
  })

  it('shows the notch a model really runs at, and gives the person’s own back on the next', async () => {
    await render(both, { provider: 'claude-local', model: 'sonnet', effort: 'max' })
    await click(chip())
    await click(provider('chatgpt'))
    await click(main(rowIn(list(), 'GPT-5.6 Terra')))
    expect(chip().textContent).toBe('GPT-5.6 Terra · High')
    expect(currentRunnerPick()).toMatchObject({ model: 'gpt-5.6-terra', effort: 'high' })
    await click(chip())
    expect(slider().max).toBe('2')
    await click(provider('claude-local'))
    await click(main(rowIn(list(), 'Opus')))
    expect(chip().textContent).toBe('Opus · Max')
  })

  it('gives way to a line that says why when there is nothing to choose', async () => {
    await render(both, { provider: 'chatgpt', model: 'gpt-old' })
    await click(chip())
    expect(slider()).toBeNull()
    expect(menu()!.textContent).toContain('GPT Old has no effort control.')
    await click(provider('chatgpt'))
    await click(main(rowIn(list(), 'GPT Pro')))
    await click(chip())
    expect(slider()).toBeNull()
    expect(menu()!.textContent).toContain('GPT Pro always runs at High.')
  })

  it('goes back to the saved effort when a save fails, and says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await render(both, { provider: 'claude-local', model: 'sonnet', effort: 'low' })
    mocks.saveLastPick.mockRejectedValueOnce(new Error('offline'))
    await click(chip())
    await slideTo(2)
    expect(chip().textContent).toBe('Sonnet · Low')
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('Could not save your pick')
  })
})

describe('the keyboard', () => {
  it('walks every row with ↑ and ↓, the slider among them, and keeps the canvas out of it', async () => {
    const outside = vi.fn()
    window.addEventListener('keydown', outside)
    await render({ ...both, favorites: [opusStar] }, { provider: 'claude-local', model: 'opus' })
    await click(chip())
    expect(document.activeElement).toBe(main(rowIn(group('Favourites'), 'Opus')))
    await key('ArrowDown')
    expect(document.activeElement).toBe(provider('claude-local'))
    await key('ArrowDown')
    await key('ArrowDown')
    expect(document.activeElement).toBe(slider())
    await key('ArrowUp')
    expect(document.activeElement).toBe(provider('chatgpt'))
    expect(outside).not.toHaveBeenCalled()
    window.removeEventListener('keydown', outside)
  })

  it('opens a provider with →, reaches a star with ←, and leaves with ← again', async () => {
    await render()
    await click(chip())
    act(() => provider('claude-local')!.focus())
    await key('ArrowRight')
    expect(document.activeElement).toBe(main(rowIn(list(), 'Sonnet')))
    await key('ArrowUp')
    expect(document.activeElement).toBe(main(rowIn(list(), 'Opus')))
    await key('ArrowLeft')
    expect(document.activeElement).toBe(star(rowIn(list(), 'Opus')))
    await key('ArrowLeft')
    expect(list()).toBeNull()
    /* the panel hands the focus back a timer or two after it went */
    await vi.waitFor(() => expect(document.activeElement).toBe(provider('claude-local')))
    expect(menu()).toBeTruthy()
  })

  it('sends what is typed on a row back to the search', async () => {
    await render(long)
    await click(chip())
    await click(provider('openrouter-key'))
    expect(document.activeElement).toBe(main(rowIn(list(), 'Astra 2')))
    await key('1')
    expect(search()!.value).toBe('1')
    expect(document.activeElement).toBe(search())
    expect(names(list())).toHaveLength(10)
  })
})

describe('compare two models', () => {
  const compare = () =>
    [...menu()!.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Compare two models'))

  it('is there where a duel can be drawn, and leaves the menu for it', async () => {
    const onCompare = vi.fn()
    await render(both, null, { onCompare })
    await click(chip())
    await click(compare())
    expect(onCompare).toHaveBeenCalledOnce()
    expect(menu()).toBeNull()
  })

  it('is not there without a canvas', async () => {
    await render()
    await click(chip())
    expect(compare()).toBeUndefined()
  })
})
