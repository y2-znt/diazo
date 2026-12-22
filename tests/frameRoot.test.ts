// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import type { DesignToken } from '../shared/designTokens'
import { BODY_SELECTOR, fillToken, paintsBackground, rootSelector } from '../src/lib/frameRoot'

const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`
const paper = { name: '--paper', type: 'color', value: '#F7F4EC' } as DesignToken

describe('rootSelector', () => {
  it('is the one box that holds the design', () => {
    const selector = rootSelector(page('<main><h1>Title</h1><p>Text</p></main>'))
    expect(selector).not.toBe(BODY_SELECTOR)
    expect(
      new DOMParser().parseFromString(page('<main><h1>Title</h1></main>'), 'text/html').querySelector(selector)
        ?.tagName,
    ).toBe('MAIN')
  })

  it('is the body for several top-level elements, a lone text, or nothing', () => {
    expect(rootSelector(page('<header>A</header><main><p>B</p></main>'))).toBe(BODY_SELECTOR)
    expect(rootSelector(page('<p>Only words</p>'))).toBe(BODY_SELECTOR)
    expect(rootSelector('')).toBe(BODY_SELECTOR)
  })
})

describe('the background of the root', () => {
  it('counts a colour or an image, not a transparent box', () => {
    expect(paintsBackground({ backgroundColor: 'rgb(255, 255, 255)', image: null })).toBe(true)
    expect(paintsBackground({ backgroundColor: 'rgba(0, 0, 0, 0)', image: null })).toBe(false)
  })

  it('names the token an inline style points at, and none for a plain colour', () => {
    const html = page('<main><p>A</p></main>')
    const read = (background: string) =>
      fillToken(
        { html },
        rootSelector(html),
        { inline: { 'background-color': background }, backgroundColor: 'rgb(247, 244, 236)' },
        [paper],
      )
    expect(read('var(--paper)')).toBe(paper)
    expect(read('var(--gone)')).toBeUndefined()
    expect(read('#F7F4EC')).toBeUndefined()
  })
})
