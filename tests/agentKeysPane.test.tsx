// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* The Agent keys pane: a list that did not load is not an empty one. */

const KEY = { id: 'k1', name: 'nightly-export', start: 'doop_ab12', createdAt: 1, lastUsedAt: null }
const listAgentKeys = vi.fn(async () => [KEY])
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/api')>()),
  api: { listAgentKeys: () => listAgentKeys() },
}))

const { AgentKeys } = await import('../src/components/AgentKeys')

let root: Root
let host: HTMLDivElement

async function mount() {
  await act(async () => root.render(<AgentKeys />))
}
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!

describe('the agent keys pane', () => {
  it('lists the keys', async () => {
    await mount()
    expect(host.textContent).toContain('nightly-export')
    expect(host.textContent).not.toContain('No keys yet')
  })

  it('says the keys did not load, still lets one be made, and loads on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    listAgentKeys.mockRejectedValueOnce(new Error('offline'))
    await mount()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Your keys could not be loaded')
    expect(host.textContent).not.toContain('No keys yet')
    expect(button('Create key').disabled).toBe(false)
    await act(async () => button('Try again').click())
    expect(host.textContent).toContain('nightly-export')
  })
})
