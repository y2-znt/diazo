// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OTP_RESULT } from './libraryFindFixtures'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* The inbox: accept takes an item out, Keep this one hides the other. */

const base = OTP_RESULT.hits[0]!.item
const ITEMS = [
  {
    ...base,
    id: 'cp.a-draft',
    status: 'draft' as const,
    findings: [{ kind: 'lint' as const, message: 'Lint score 40', score: 40 }],
  },
  {
    ...base,
    id: 'cp.a-copy',
    findings: [{ kind: 'duplicate' as const, message: 'Same content as cp.a-original.', itemId: 'cp.a-original' }],
  },
]
const setLibraryItemsStatus = vi.fn(async () => ({ changed: 1 }))
const libraryInbox = vi.fn(async () => ({ drafts: 1, items: ITEMS }))
vi.mock('../src/lib/api', () => ({
  api: {
    libraryInbox: () => libraryInbox(),
    setLibraryItemsStatus: (...args: unknown[]) => setLibraryItemsStatus(...(args as [])),
    reindexLibrary: async () => ({}),
  },
}))

const { LibraryInbox } = await import('../src/components/library/LibraryInbox')

let root: Root
let host: HTMLDivElement
async function mount() {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<LibraryInbox libraryId="lib1" />))
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}
beforeEach(async () => {
  setLibraryItemsStatus.mockClear()
  await mount()
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === text)!

describe('the inbox', () => {
  it('accepts a draft, which then leaves the list', async () => {
    const box = host.querySelector<HTMLInputElement>('input[aria-label="cp.a-draft"]')!
    await act(async () => box.click())
    await act(async () => button('Accept').click())
    expect(setLibraryItemsStatus).toHaveBeenCalledWith('lib1', ['cp.a-draft'], 'active')
    expect(host.querySelector('[data-inbox-item="cp.a-draft"]')).toBeNull()
  })

  it('hides the other one of a duplicate', async () => {
    await act(async () => button('Keep this one').click())
    expect(setLibraryItemsStatus).toHaveBeenCalledWith('lib1', ['cp.a-original'], 'hidden')
  })

  it('picks an item from its picture', async () => {
    const box = host.querySelector<HTMLInputElement>('input[aria-label="cp.a-draft"]')!
    const label = box.closest('label')!
    expect(
      label.contains(host.querySelector('[data-inbox-item="cp.a-draft"] [data-thumb], [data-inbox-item] img')),
    ).toBe(true)
  })

  it('keeps the item and says so when a change is not saved', async () => {
    setLibraryItemsStatus.mockRejectedValueOnce(new Error('offline'))
    await act(async () => button('Keep this one').click())
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Not saved.')
    expect(host.querySelector('[data-inbox-item="cp.a-copy"]')).not.toBeNull()
  })

  it('says it did not load, not that it is empty, and loads on Try again', async () => {
    await act(async () => root.unmount())
    host.remove()
    libraryInbox.mockRejectedValueOnce(new Error('offline'))
    await mount()
    expect(host.textContent).toContain('Could not load the inbox.')
    expect(host.textContent).not.toContain('Nothing to review')
    await act(async () => button('Try again').click())
    expect(host.querySelectorAll('[data-inbox-item]')).toHaveLength(ITEMS.length)
  })
})
