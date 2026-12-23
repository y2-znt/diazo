// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { MAX_CONTEXT_FRAMES } from '../shared/askContext'
import { askContextInput, askSelection, selectionKey, type AskPick } from '../src/lib/askContext'
import { aFrame } from './askRows'

/* What an ask points at, from the canvas selection and the names picked. */

const HERO = aFrame('hero', {
  name: 'Hero',
  html: '<body><main class="page"><h1>Pay yearly</h1><svg><path d="M0 0"/></svg></main></body>',
})
/* paths as the frame's runtime writes them */
const MAIN = 'body:nth-of-type(1) > main:nth-of-type(1)'
const TITLE = `${MAIN} > h1:nth-of-type(1)`
const PRICING = aFrame('pricing', { name: 'Pricing' })
const frames = [HERO, PRICING]
const none = { frames, selectedIds: [], selectedElement: null }
const pick = (kind: AskPick['kind'], id: string): AskPick => ({ kind, id, name: id })

describe('the selection as the field shows it', () => {
  it('is the frames selected, in the order of the canvas', () => {
    const selection = askSelection({ ...none, selectedIds: ['pricing', 'hero'] })
    expect(selection).toEqual({
      kind: 'frames',
      frames: [
        { id: 'hero', name: 'Hero' },
        { id: 'pricing', name: 'Pricing' },
      ],
    })
    expect(selectionKey(selection!)).toBe('hero,pricing')
  })

  it('is the element, not its frame, once one is selected', () => {
    const selection = askSelection({
      ...none,
      selectedIds: ['hero'],
      selectedElement: { frameId: 'hero', selector: TITLE },
    })
    expect(selection).toMatchObject({ kind: 'element', frameId: 'hero', label: 'Pay yearly', layer: 'text' })
    expect(selectionKey(selection!)).toBe(`hero:${TITLE}`)
  })

  it('names it as the Layers panel does, by its tag when it has no layer', () => {
    const label = (selector: string) => askSelection({ ...none, selectedElement: { frameId: 'hero', selector } })
    expect(label(MAIN)).toMatchObject({ label: 'main.page', layer: 'box' })
    expect(label(`${MAIN} > svg:nth-of-type(1) > path:nth-of-type(1)`)).toMatchObject({ label: 'path', layer: 'box' })
  })

  it('is nothing when nothing is selected, or what was is gone', () => {
    expect(askSelection(none)).toBeUndefined()
    expect(askSelection({ ...none, selectedIds: ['gone'] })).toBeUndefined()
    expect(askSelection({ ...none, selectedElement: { frameId: 'gone', selector: 'body' } })).toBeUndefined()
  })
})

describe('what is sent', () => {
  const both = askSelection({ ...none, selectedIds: ['hero', 'pricing'] })

  it('names each frame once, the picked ones first', () => {
    expect(askContextInput(both, [pick('frame', 'pricing'), pick('page', 'p2')], ['ref'])).toEqual({
      frames: ['pricing', 'hero'],
      pages: ['p2'],
      attachments: ['ref'],
    })
  })

  it('sends an element with its frame inside it', () => {
    const selectedElement = { frameId: 'hero', selector: MAIN }
    expect(askContextInput(askSelection({ ...none, selectedElement }), [], [])).toEqual({ element: selectedElement })
  })

  it('stops at what one ask carries', () => {
    const many = Array.from({ length: MAX_CONTEXT_FRAMES + 3 }, (_, i) => aFrame(`f${i}`))
    const all = askSelection({ frames: many, selectedIds: many.map(({ id }) => id), selectedElement: null })
    expect(askContextInput(all, [pick('frame', 'hero')], [])!.frames).toEqual([
      'hero',
      ...many.slice(0, MAX_CONTEXT_FRAMES - 1).map(({ id }) => id),
    ])
  })

  it('is nothing at all without anything to point at', () => {
    expect(askContextInput(undefined, [], [])).toBeUndefined()
  })
})
