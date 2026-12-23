import { describe, expect, it } from 'vitest'
import { proseBlocks } from '../src/lib/askText'

/* The little Markdown the agent writes, read into blocks. */

const paragraph = (text: string, options?: { streaming?: boolean }) => {
  const [block, ...rest] = proseBlocks(text, options)
  expect(rest).toEqual([])
  if (block?.kind !== 'paragraph') throw new Error(`not a paragraph: ${JSON.stringify(block)}`)
  return block.spans
}

describe('the words of a line', () => {
  it('tells bold, code, links and quoted phrases from the rest', () => {
    expect(paragraph('Set **Pay yearly** in `Pricing`, see [the brief](https://x.dev/a) or “Buy now”.')).toEqual([
      { kind: 'text', text: 'Set ' },
      { kind: 'strong', text: 'Pay yearly' },
      { kind: 'text', text: ' in ' },
      { kind: 'code', text: 'Pricing' },
      { kind: 'text', text: ', see ' },
      { kind: 'link', text: 'the brief', href: 'https://x.dev/a' },
      { kind: 'text', text: ' or ' },
      { kind: 'quote', text: '“Buy now”' },
      { kind: 'text', text: '.' },
    ])
  })

  it('links a bare address without the full stop after it', () => {
    expect(paragraph('It is on https://x.dev/a?b=1.')).toEqual([
      { kind: 'text', text: 'It is on ' },
      { kind: 'link', text: 'https://x.dev/a?b=1', href: 'https://x.dev/a?b=1' },
      { kind: 'text', text: '.' },
    ])
  })

  it('links nothing but web addresses', () => {
    const text = '[run](javascript:alert(1)) and <b>tags</b> stay the words they are'
    expect(paragraph(text)).toEqual([{ kind: 'text', text }])
  })

  it('keeps a mark that marks nothing', () => {
    const text = '2 * 3 ** 4 is a sum, "this'
    expect(paragraph(text)).toEqual([{ kind: 'text', text }])
  })
})

describe('the blocks', () => {
  it('are paragraphs, headings and lists', () => {
    const text = [
      '## What changed',
      'One line',
      'and the next',
      '',
      '- first',
      '- second',
      '',
      '3. third',
      '4) fourth',
    ].join('\n')
    expect(
      proseBlocks(text).map((block) =>
        block.kind === 'list' ? [block.ordered, block.start, block.items.length] : block.kind,
      ),
    ).toEqual(['heading', 'paragraph', [false, 1, 2], [true, 3, 2]])
    expect(proseBlocks(text)[1]).toEqual({
      kind: 'paragraph',
      spans: [{ kind: 'text', text: 'One line\nand the next' }],
    })
  })

  it('keep a list whole across the blank lines a model puts in it', () => {
    expect(proseBlocks('1. one\n\n2. two\n\n3. three')).toMatchObject([{ kind: 'list', items: { length: 3 } }])
  })

  it('are none for an empty text', () => {
    expect(proseBlocks('  \n ')).toEqual([])
  })
})

describe('a text cut while it streams', () => {
  it('reads as bold or as code already', () => {
    expect(paragraph('Set **Pay ye', { streaming: true })).toEqual([
      { kind: 'text', text: 'Set ' },
      { kind: 'strong', text: 'Pay ye' },
    ])
    expect(paragraph('In `Pri', { streaming: true }).at(-1)).toEqual({ kind: 'code', text: 'Pri' })
  })

  it('hides the mark that has only been opened', () => {
    expect(paragraph('Set **', { streaming: true })).toEqual([{ kind: 'text', text: 'Set' }])
    expect(paragraph('In `', { streaming: true })).toEqual([{ kind: 'text', text: 'In' }])
  })
})
