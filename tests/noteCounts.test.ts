import { describe, expect, it } from 'vitest'
import type { MarkColor, MarkIntent } from '../shared/reviewInk'
import type { ElementComment } from '../shared/types'
import { countNotes } from '../src/lib/noteCounts'
import { translateIn } from '../src/lib/i18n'

const COLOR: Record<MarkIntent, MarkColor> = { fix: 'red', keep: 'green', idea: 'blue' }

function mark(
  intent: MarkIntent,
  over: Partial<ElementComment> = {},
  frameId: string | undefined = 'f',
): ElementComment {
  return {
    id: Math.random().toString(36),
    canvasId: 'c',
    snippet: '',
    from: 'Ann',
    text: '',
    at: 0,
    pageId: 'p',
    reviewId: 'r',
    intent,
    ink: {
      color: COLOR[intent],
      strokes: [],
      bbox: { x: 0, y: 0, width: 1, height: 1 },
      ...(frameId ? { frameId } : {}),
    },
    ...over,
  }
}

describe('countNotes', () => {
  it('counts each kind by frame', () => {
    const counts = countNotes([mark('fix'), mark('fix'), mark('idea'), mark('keep', {}, 'g')], 'p')
    expect(Object.fromEntries(counts)).toEqual({ f: { fix: 2, idea: 1 }, g: { keep: 1 } })
  })

  it('leaves out what shows no mark on the frame', () => {
    const { ink: _, ...plain } = mark('fix')
    const comments = [mark('fix', { resolvedAt: 1 }), mark('keep', { pageId: 'other' }), mark('idea', {}, ''), plain]
    expect(countNotes(comments, 'p').size).toBe(0)
  })
})

describe('the words of a count', () => {
  it('agree with their number in both languages', () => {
    expect(translateIn('en', 'ink.countFix', { count: 1 })).toBe('1 fix')
    expect(translateIn('en', 'ink.countFix', { count: 2 })).toBe('2 fixes')
    expect(translateIn('pt-BR', 'ink.countIdea', { count: 1 })).toBe('1 ideia')
    expect(translateIn('pt-BR', 'ink.countFix', { count: 3 })).toBe('3 correções')
  })
})
