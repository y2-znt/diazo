// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FailureLine } from '../src/components/FailureLine'
import { Callout } from '../src/components/ui/callout'
import { CheckboxCard } from '../src/components/ui/checkbox'
import { CodeBlock } from '../src/components/ui/code-block'
import { Note } from '../src/components/ui/note'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* What the small shared pieces say besides their colour. Their layout is in
   sharedPiecesBrowser.test.ts. */

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const show = (node: ReactNode) => act(async () => root.render(node))
const glyph = () => host.querySelector('svg')?.innerHTML

describe('a failure', () => {
  it('has one glyph, whichever piece says it', async () => {
    await show(<FailureLine>Not saved.</FailureLine>)
    const said = glyph()
    expect(said).toBeTruthy()
    await show(<Note tone="error">Not saved.</Note>)
    expect(glyph()).toBe(said)
    await show(<Callout tone="error">Not saved.</Callout>)
    expect(glyph()).toBe(said)
  })

  it('is announced, with its words and nothing else', async () => {
    for (const node of [<Note tone="error">Not saved.</Note>, <Callout tone="error">Not saved.</Callout>]) {
      await show(node)
      expect(host.querySelector('[role="alert"]')?.textContent).toBe('Not saved.')
    }
  })
})

describe('a quiet message', () => {
  it('is not announced as a failure', async () => {
    await show(<Callout>Your plan ends soon.</Callout>)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(glyph()).toBeTruthy()
  })

  it('has no glyph in a muted note', async () => {
    await show(<Note>Used by the agent.</Note>)
    expect(host.querySelector('svg')).toBeNull()
  })

  it('puts the button that answers a callout after its words', async () => {
    await show(<Callout action={<button>Choose a plan</button>}>No plan yet.</Callout>)
    expect(host.textContent).toBe('No plan yet.Choose a plan')
  })
})

it('says a command was copied', async () => {
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  await show(<CodeBlock text="npx diazo" />)
  const button = host.querySelector('button')!
  expect(button.textContent).toBe('Copy')
  await act(async () => button.click())
  expect(writeText).toHaveBeenCalledWith('npx diazo')
  expect(button.textContent).toBe('Copied')
  writeText.mockRestore()
})

it('ticks a card by pressing its words', async () => {
  const onChange = vi.fn()
  await show(<CheckboxCard checked={false} onChange={onChange} title="Whole site" description="Every page." />)
  await act(async () => host.querySelector<HTMLElement>('label')!.click())
  expect(onChange).toHaveBeenCalledWith(true)
})
