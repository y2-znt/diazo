// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({
  codeLinks: vi.fn(),
  putCodeLink: vi.fn(),
  deleteCodeLink: vi.fn(),
  suggestCodeLinks: vi.fn(),
}))

vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return { ...actual, api: calls }
})

const { CodeLinkSection } = await import('../src/components/CodeLinkSection')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

const LINK = {
  id: 'l1',
  canvasId: 'c1',
  targetKind: 'component',
  targetId: 'btn',
  path: 'src/ui/Button.tsx',
  exportName: 'Button',
  source: 'manual',
  updatedBy: 'Bryan',
  updatedAt: 0,
}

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

async function render(kind: 'component' | 'frame', id: string, inSheet = false) {
  await act(async () => {
    root.render(<CodeLinkSection canvasId="c1" canEdit inSheet={inSheet} target={{ kind, id, name: 'Button' }} />)
  })
}

/* the choices open in a popover, which is drawn at the end of the page, or under the line in a phone's sheet */
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement

it('shows the target’s mapping as path#export', async () => {
  calls.codeLinks.mockResolvedValue({ links: [LINK] })
  await render('component', 'btn')
  expect(container.textContent).toContain('src/ui/Button.tsx#Button')
  await act(async () => button('Edit').click())
  const choices = document.querySelector('[data-testid="code-link-choices"]')!
  expect([...choices.querySelectorAll('input')].map((i) => i.value)).toEqual(['src/ui/Button.tsx', 'Button'])
  expect(button('Remove')).toBeDefined()
})

it('suggests from the repo and saves the pick as suggested', async () => {
  calls.codeLinks.mockResolvedValue({ links: [] })
  calls.suggestCodeLinks.mockResolvedValue({
    suggestions: [{ path: 'src/pages/Home.tsx', exportName: 'Home', score: 1, reason: 'export+file' }],
    repo: 'site',
    truncated: false,
  })
  calls.putCodeLink.mockResolvedValue({
    link: { ...LINK, targetKind: 'frame', targetId: 'f1', path: 'src/pages/Home.tsx', exportName: 'Home' },
  })
  await render('frame', 'f1')
  expect(container.textContent).toContain('Not linked yet')
  expect(button('Suggest from repo')).toBeUndefined()
  await act(async () => button('Link').click())
  await act(async () => button('Suggest from repo').click())
  expect(calls.suggestCodeLinks).toHaveBeenCalledWith('c1', 'frame', 'f1')
  await act(async () => button('Use').click())
  expect(calls.putCodeLink).toHaveBeenCalledWith('c1', {
    targetKind: 'frame',
    targetId: 'f1',
    path: 'src/pages/Home.tsx',
    exportName: 'Home',
    source: 'suggested',
  })
  expect(container.textContent).toContain('src/pages/Home.tsx#Home')
})

it('unfolds its choices in the sheet itself on a phone, and folds them once saved', async () => {
  calls.codeLinks.mockResolvedValue({ links: [LINK] })
  calls.putCodeLink.mockResolvedValue({ link: { ...LINK, path: 'src/ui/Pill.tsx' } })
  await render('component', 'btn', true)
  expect(button('Edit').getAttribute('aria-expanded')).toBe('false')
  await act(async () => button('Edit').click())
  /* inside the section: a popover would be at the end of the page, out of the sheet */
  const choices = container.querySelector('[data-testid="code-link-choices"]')!
  expect(button('Edit').getAttribute('aria-controls')).toBe(choices.id)
  expect([...choices.querySelectorAll('input')].map((i) => i.value)).toEqual(['src/ui/Button.tsx', 'Button'])
  await act(async () => button('Save').click())
  expect(calls.putCodeLink).toHaveBeenCalledTimes(1)
  expect(container.querySelector('[data-testid="code-link-choices"]')).toBeNull()
  expect(container.textContent).toContain('src/ui/Pill.tsx#Button')
})
