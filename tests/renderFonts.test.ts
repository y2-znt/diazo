import fs from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types.ts'

/**
 * A font declared in a linked stylesheet can arrive after the page's load
 * event. Every server render waits for it, within a limit.
 */

const FONT = fs.readFileSync(new URL('../src/assets/fonts/geist-mono-latin.woff2', import.meta.url))

vi.mock('../server/publicUrl.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/publicUrl.ts')>()
  const fetchUrl = async (raw: string | URL) => {
    const [name, type] = new URL(raw).pathname.slice(1).split('.')
    if (type === 'css') {
      const css = `@font-face{font-family:Late;src:url(https://fonts.example.com/${name}.woff2) format('woff2')}`
      return new Response(css, { headers: { 'content-type': 'text/css' } })
    }
    if (name === 'never') await new Promise(() => {})
    if (name === 'missing') return new Response('', { status: 404 })
    await sleep(800)
    return new Response(new Uint8Array(FONT), {
      headers: { 'content-type': 'font/woff2', 'access-control-allow-origin': '*' },
    })
  }
  return {
    ...original,
    guardPublicPageRequests: ((page, options) =>
      original.guardPublicPageRequests(page, {
        ...options,
        fetchUrl: fetchUrl as unknown as typeof original.fetchPinnedPublicUrl,
      })) as typeof original.guardPublicPageRequests,
  }
})

const { findBrowserPath, getBrowser, inspectFrame, renderFrame, renderLayerSvg } =
  await import('../server/screenshot.ts')
const { renderFramePdfPage } = await import('../server/pdfExport.ts')

const page = (head: string, css = 'body{font:40px Late,serif}') =>
  ({
    id: 'fonts',
    width: 400,
    height: 200,
    updatedAt: 1,
    html: `<!doctype html><html><head>${head}<style>${css}</style></head><body><h1><span>Pricing</span></h1></body></html>`,
  }) as Frame

const linked = (name: string) => `<link rel="stylesheet" href="https://fonts.example.com/${name}.css">`
const INLINE = page(
  `<style>@font-face{font-family:Late;src:url(data:font/woff2;base64,${FONT.toString('base64')})}</style>`,
)
const FALLBACK = page('')

describe.skipIf(!findBrowserPath())('web fonts in server renders', { timeout: 60_000 }, () => {
  afterAll(async () => (await getBrowser()).close())

  it.each([false, true])('draws a font that arrives after load (settleEarly: %s)', async (settleEarly) => {
    const [late, inline, fallback] = await Promise.all([
      renderFrame(page(linked('late')), 1, { settleEarly }),
      renderFrame(INLINE, 1),
      renderFrame(FALLBACK, 1),
    ])
    expect(inline.equals(fallback)).toBe(false)
    expect(late.equals(inline)).toBe(true)
  })

  describe('a font first needed at the final frame height', () => {
    const tall = (frame: Frame) => ({ ...frame, height: 5000 })
    const LATE = tall(page(linked('late'), 'body{font:40px serif}@media (min-height:4500px){body{font-family:Late}}'))

    it('is drawn', async () => {
      const [late, inline] = await Promise.all([renderFrame(LATE, 1), renderFrame(tall(INLINE), 1)])
      expect(late.equals(inline)).toBe(true)
    })

    it('sizes a layer SVG', async () => {
      const box = async (frame: Frame) => {
        const svg = (await renderLayerSvg(frame, 'span')).toString()
        return ['width', 'height', 'viewBox'].map((name) => svg.match(new RegExp(`^<svg[^>]* ${name}="([^"]+)"`))?.[1])
      }
      const [late, inline, fallback] = await Promise.all([box(LATE), box(tall(INLINE)), box(tall(FALLBACK))])
      expect(inline).not.toContain(undefined)
      expect(inline).not.toEqual(fallback)
      expect(late).toEqual(inline)
    })
  })

  it('measures and prints with the font', async () => {
    const [late, inline, pdf] = await Promise.all([
      inspectFrame(page(linked('late'))),
      inspectFrame(INLINE),
      renderFramePdfPage(page(linked('late'))),
    ])
    expect(late.elements).toEqual(inline.elements)
    expect(Buffer.from(pdf).toString('latin1')).toContain('GeistMono')
  })

  it('draws the fallback when the font is missing or never arrives', async () => {
    const [missing, never, fallback] = await Promise.all([
      renderFrame(page(linked('missing')), 1),
      renderFrame(page(linked('never')), 1),
      renderFrame(FALLBACK, 1),
    ])
    expect(missing.equals(fallback)).toBe(true)
    expect(never.length).toBeGreaterThan(0)
  })
})
