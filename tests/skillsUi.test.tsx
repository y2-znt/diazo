// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types'
import type { CanvasSkill } from '../shared/skills'

const calls = vi.hoisted(() => ({
  setSkill: vi.fn(() => Promise.resolve({ ok: true })),
  deleteSkill: vi.fn(() => Promise.resolve({ ok: true, deleted: true })),
  sendChat: vi.fn(() => Promise.resolve({})),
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
  hasLocalRepo: () => false,
}))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return { ...actual, api: calls }
})

const { SkillModal } = await import('../src/components/SkillModal')
const { AskPanel } = await import('../src/components/ask/AskPanel')
const { useStore } = await import('../src/lib/store')
const { TooltipProvider } = await import('../src/components/ui/tooltip')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SKILL: CanvasSkill = {
  name: 'pricing-page',
  description: 'When asked for a pricing page',
  markdown: 'Three tiers.',
  updatedAt: 1,
  updatedBy: 'Bryan',
}

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  vi.clearAllMocks()
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const canvas = (skills: CanvasSkill[] = []) =>
  ({ id: 'c', role: 'edit', pages: [{ id: 'p', name: 'Page' }], frames: [], skills }) as unknown as Canvas

function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
const buttonByText = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement

it('creates a skill with its slug, description and instructions', async () => {
  useStore.setState({ canvas: canvas() })
  act(() => root.render(<SkillModal canvasId="c" name={null} onClose={() => {}} />))
  const [name, description] = [...document.querySelectorAll<HTMLInputElement>('input')]
  act(() => type(name!, 'Pricing Page'))
  act(() => type(description!, 'When asked for a pricing page'))
  act(() => type(document.querySelector('textarea')!, 'Three tiers.'))
  expect(document.body.textContent).toContain('/pricing-page')
  await act(async () => buttonByText('Save').click())
  expect(calls.setSkill).toHaveBeenCalledWith('c', 'pricing-page', {
    description: 'When asked for a pricing page',
    markdown: 'Three tiers.',
  })
})

/** The Ask field with `text` typed in it, the caret after it. */
async function typeInAsk(text: string) {
  await act(async () =>
    root.render(
      <TooltipProvider>
        <AskPanel canvasId="c" onClose={() => {}} />
      </TooltipProvider>,
    ),
  )
  const field = container.querySelector('textarea')!
  act(() => {
    field.focus()
    type(field, text)
  })
  return field
}
const offered = () => [...container.querySelectorAll<HTMLElement>('[data-ask-menu="act"] [role="option"]')]

it('typing / in Ask offers the skills once the canvas has some', async () => {
  useStore.setState({ canvas: canvas(), chat: [] })
  await typeInAsk('/')
  expect(offered().some((el) => el.textContent?.includes('pricing-page'))).toBe(false)
  act(() => useStore.setState({ canvas: canvas([SKILL]) }))
  expect(offered()[0]?.textContent).toBe('/pricing-pageWhen asked for a pricing page')
})

it('picking a skill writes /name into the ask', async () => {
  useStore.setState({ canvas: canvas([SKILL]), chat: [], composerDrafts: {} })
  const field = await typeInAsk('/')
  act(() => offered()[0]!.click())
  expect(field.value).toBe('/pricing-page ')
})
