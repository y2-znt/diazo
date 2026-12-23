// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRunners } from '../shared/agentRunner.ts'
import { claudeCatalog, claudeMenu } from '../shared/localAgent.ts'
import { CLAUDE_CODE_LISTED } from './claudeCodeList.ts'
const mocks = vi.hoisted(() => ({ runners: vi.fn(), startDuel: vi.fn(), models: vi.fn() }))
vi.mock('../src/lib/api', () => ({
  api: { agentRunners: mocks.runners, startDuel: mocks.startDuel, agentModels: mocks.models, saveLastPick: vi.fn() },
  errorMessage: (_err: unknown, fallback: string) => fallback,
}))
vi.mock('../src/App', () => ({ navigate: vi.fn() }))
import { DuelDialog, duelChoices, duelGroups, duelRepeats } from '../src/components/DuelDialog'
import { useRunnerPick } from '../src/lib/runnerPick'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* the Plan as the server lists it: what Claude Code said it runs, its current
   models flagged */
const PLAN_MODELS = claudeMenu(claudeCatalog(CLAUDE_CODE_LISTED))
const plan = {
  provider: 'claude-local' as const,
  name: 'Claude',
  online: true,
  model: 'claude-sonnet-5-6',
  models: PLAN_MODELS,
}
const chatgpt = {
  provider: 'chatgpt' as const,
  name: 'ChatGPT',
  email: 'alice@example.com',
  model: 'gpt-5.6-terra',
  effort: 'medium',
  models: [
    { id: 'gpt-6-astra', name: 'GPT-6 Astra', blurb: 'The flagship', recommended: true },
    { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', blurb: '' },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', blurb: '', recommended: true },
  ],
}
const claudeKey = {
  provider: 'anthropic-key' as const,
  name: 'Claude API',
  model: 'claude-sonnet-5',
  models: [
    { id: 'claude-sonnet-5', name: 'Sonnet 5', blurb: '' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', blurb: '' },
  ],
}
/* a connection this build has no tile for, whose model has no effort control:
   grouped and picked all the same */
const gateway = {
  provider: 'custom:gw1' as const,
  name: 'My Gateway',
  model: 'gw-large',
  models: [{ id: 'gw-large', name: 'GW Large', blurb: '' }],
}
const runners: AgentRunners = { runners: [plan, chatgpt, claudeKey, gateway], default: 'chatgpt', favorites: [] }

let root: Root
let container: HTMLDivElement
const settle = () => act(async () => {})

beforeEach(() => {
  vi.resetAllMocks()
  useRunnerPick.setState({ stored: null, runners: null })
  mocks.runners.mockResolvedValue(runners)
  mocks.startDuel.mockResolvedValue({})
  mocks.models.mockResolvedValue({ models: [], live: false })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const dialog = () => document.querySelector('[role="dialog"]')!
const slot = (n: number) => dialog().querySelector<HTMLButtonElement>(`button[data-slot-index="${n}"]`)!
/* the slot card leads with its caption ("Model 1"); the pick is what follows */
const slotPick = (n: number) => slot(n).textContent?.replace(/^Model \d/, '') ?? ''
const menu = () => document.querySelector<HTMLElement>('[data-model-panel]')
const click = async (el: HTMLElement | null | undefined) => {
  expect(el).toBeTruthy()
  await act(async () => {
    el!.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const button = (label: string) =>
  [...menu()!.querySelectorAll<HTMLElement>('button')].find((el) => el.textContent === label)
const providers = () => [...menu()!.querySelectorAll<HTMLElement>('[data-provider]')].map((el) => el.textContent)
/* opens the slot's menu, the connection in its place, then the model */
const pick = async (n: number, connection: string, model: string) => {
  await click(slot(n))
  await click(menu()!.querySelector<HTMLElement>(`[data-provider="${connection}"] button`))
  const fold = menu()!.querySelector<HTMLElement>('[aria-expanded="false"]')
  if (fold) await click(fold)
  await click(
    [...menu()!.querySelectorAll<HTMLElement>('[data-picked] [data-cell="main"]')].find(
      (el) => el.querySelector('[title]')?.textContent === model,
    ),
  )
}
const slider = () => dialog().querySelector<HTMLInputElement>('input[type="range"]')!
const setEffort = (index: number) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider(), String(index))
    slider().dispatchEvent(new Event('input', { bubbles: true }))
    slider().dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }))
  })
const startButton = () =>
  [...dialog().querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.startsWith('Start'))!
const render = async (brief = 'A pricing hero', handlers: { onClose?: () => void; onStarted?: () => void } = {}) => {
  await act(async () =>
    root.render(
      <DuelDialog
        canvasId="c1"
        brief={brief}
        onClose={handlers.onClose ?? (() => {})}
        onStarted={handlers.onStarted ?? (() => {})}
      />,
    ),
  )
  await settle()
}

describe('duelGroups', () => {
  it('groups the models by connection and offers every model Claude Code lists', () => {
    const groups = duelGroups(runners)
    expect(groups.map((g) => g.runner.name)).toEqual(['Claude', 'ChatGPT', 'Claude API', 'My Gateway'])
    const planIds = groups[0]!.choices.map((c) => c.model.id)
    expect(planIds).toEqual(PLAN_MODELS.map((m) => m.id))
    expect(planIds).toEqual(
      expect.arrayContaining(['claude-fable-5-2', 'claude-opus-5-5', 'claude-haiku-4-5-20251001']),
    )
    expect(groups[0]!.choices[0]).toMatchObject({ label: 'Claude · Opus 5.6' })
    /* "Claude Code default" is whatever the CLI is set to, not a contestant */
    const unset = { ...plan, model: 'default' }
    expect(duelChoices({ runners: [unset] }).some((c) => c.model.id === 'default')).toBe(false)
  })

  it('keeps a configured model the menu does not list as a choice', () => {
    const pinned = { ...plan, model: 'claude-opus-5-20260901' }
    expect(duelChoices({ runners: [pinned] }).map((c) => c.model.id)).toContain('claude-opus-5-20260901')
    /* under the name the app gives it, not its id */
    const retired = { ...chatgpt, models: chatgpt.models.filter((m) => m.id !== chatgpt.model) }
    expect(duelChoices({ runners: [retired] }).at(-1)).toMatchObject({ label: 'ChatGPT · GPT-5.6 Terra' })
  })

  it('has nothing to offer with no connections, and never throws on a missing list', () => {
    expect(duelGroups(null)).toEqual([])
    expect(duelChoices({ runners: [] })).toEqual([])
  })

  it('finds the slots that repeat an earlier one, whatever effort they name', () => {
    const opus = { provider: 'claude-local' as const, model: 'opus' }
    expect(duelRepeats([opus, undefined, { ...opus, effort: 'max' }])).toEqual(new Map([[2, 0]]))
    /* the same model on another connection is another contestant */
    expect(duelRepeats([opus, { ...opus, provider: 'anthropic-key' }, undefined]).size).toBe(0)
  })
})

describe('the duel dialog', () => {
  it('is the brief with three model slots in its foot, and nothing else', async () => {
    await render()
    expect([1, 2, 3].map((n) => slot(n).textContent)).toEqual(['Model 1', 'Model 2', 'Model 3'])
    expect(slot(3).getAttribute('aria-label')).toBe('Model 3 (optional): pick a model')
    /* the slots live inside the brief's field */
    expect(dialog().querySelector('textarea')!.parentElement!.contains(slot(1))).toBe(true)
    expect(dialog().querySelector('input[type="checkbox"]')).toBeNull()
    expect(dialog().querySelector('input[aria-label="Search models"]')).toBeNull()
    expect(startButton().textContent).toBe('Start duel · 0 models')
    expect(startButton().disabled).toBe(true)
  })

  it('opens the composer’s menu in each slot, its models in the menu’s place', async () => {
    await render()
    await click(slot(1))
    expect(providers()).toEqual([`Claude${PLAN_MODELS.length}`, 'ChatGPT3', 'Claude API2', 'My Gateway1'])
    /* the duel has one effort, outside the menu */
    expect(menu()!.querySelector('input[type="range"]')).toBeNull()
    await click(menu()!.querySelector<HTMLElement>('[data-provider="chatgpt"] button'))
    expect(document.querySelector('[data-model-list]')).toBeNull()
    expect(menu()!.querySelector('[data-provider]')).toBeNull()
    await click(menu()!.querySelector<HTMLElement>('button[aria-label="All providers"]'))
    expect(menu()!.querySelector('[data-provider]')).toBeTruthy()
    await click(slot(1))
    await pick(1, 'chatgpt', 'GPT-6.1 Sol')
    expect(slotPick(1)).toBe('GPT-6.1 Sol')
    expect(slot(1).getAttribute('aria-label')).toBe('Model 1: GPT-6.1 Sol')
  })

  it('offers no "whatever Claude Code is set to"', async () => {
    mocks.runners.mockResolvedValue({ ...runners, runners: [{ ...plan, model: 'default' }, chatgpt] })
    await render()
    await click(slot(1))
    await click(menu()!.querySelector<HTMLElement>('[data-provider="claude-local"] button'))
    expect(menu()!.textContent).toContain('Opus 5.6')
    expect(menu()!.textContent).not.toContain('Claude Code default')
  })

  it('says inside the menu when a desktop connection is not running', async () => {
    mocks.runners.mockResolvedValue({ ...runners, runners: [{ ...plan, online: false }, chatgpt] })
    await render()
    await click(slot(2))
    expect(providers()).toEqual(['ClaudeNot running', 'ChatGPT3'])
    await click(menu()!.querySelector<HTMLElement>('[data-provider="claude-local"] button'))
    expect(menu()!.textContent).toContain('Desktop app not running')
  })

  it('starts with two slots filled or more, and a slot clears from its menu or the keyboard', async () => {
    await render()
    await pick(1, 'claude-local', 'Opus 5.5')
    expect(startButton().disabled).toBe(true)
    await pick(2, 'chatgpt', 'GPT-6.1 Sol')
    expect(startButton().textContent).toBe('Start duel · 2 models')
    expect(startButton().disabled).toBe(false)
    await pick(3, 'custom:gw1', 'GW Large')
    expect(startButton().textContent).toBe('Start duel · 3 models')
    await click(slot(2))
    await click(button('Clear Model 2'))
    expect(slot(2).textContent).toBe('Model 2')
    act(() => {
      slot(3).dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(slot(3).textContent).toBe('Model 3')
    expect(startButton().disabled).toBe(true)
  })

  it('has one effort for every model, Medium at first, and says where a model runs otherwise', async () => {
    await render()
    expect(dialog().querySelectorAll('input[type="range"]')).toHaveLength(1)
    expect(slider().getAttribute('aria-valuetext')).toBe('Medium')
    await pick(1, 'claude-local', 'Opus 5.6')
    await pick(2, 'chatgpt', 'GPT-5.6 Terra')
    await pick(3, 'custom:gw1', 'GW Large')
    expect(slotPick(1)).toBe('Opus 5.6')
    expect(slotPick(2)).toBe('GPT-5.6 Terra')
    expect(slotPick(3)).toBe('GW LargeNo effort control')
    await setEffort(3)
    expect(slider().getAttribute('aria-valuetext')).toBe('Max')
    expect(slotPick(1)).toBe('Opus 5.6')
  })

  it('starts at the effort the person works at', async () => {
    useRunnerPick.setState({ stored: { provider: 'chatgpt', model: 'gpt-6.1-sol', effort: 'xhigh' } })
    await render()
    expect(slider().getAttribute('aria-valuetext')).toBe('Max')
  })

  it('holds the same model twice back, whatever the effort', async () => {
    await render()
    await pick(1, 'chatgpt', 'GPT-6.1 Sol')
    await pick(2, 'chatgpt', 'GPT-6.1 Sol')
    expect(dialog().querySelector('[role="alert"]')!.textContent).toBe(
      'Model 2 is the same as Model 1. Every model runs at the same effort, so pick another one.',
    )
    expect(startButton().disabled).toBe(true)
    await setEffort(2)
    expect(startButton().disabled).toBe(true)
    await pick(2, 'chatgpt', 'GPT-6 Astra')
    expect(dialog().querySelector('[role="alert"]')).toBeNull()
    expect(startButton().disabled).toBe(false)
  })

  it('sends the filled slots and the one effort', async () => {
    const onClose = vi.fn()
    const onStarted = vi.fn()
    await render('A pricing hero', { onClose, onStarted })
    await pick(1, 'claude-local', 'Fable 5.2')
    await pick(3, 'chatgpt', 'GPT-6.1 Sol')
    await setEffort(2)
    await act(async () => startButton().click())
    expect(mocks.startDuel).toHaveBeenCalledWith(
      'c1',
      'A pricing hero',
      [
        { provider: 'claude-local', model: 'claude-fable-5-2' },
        { provider: 'chatgpt', model: 'gpt-6.1-sol' },
      ],
      undefined,
      'high',
    )
    expect(onStarted).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })
})
