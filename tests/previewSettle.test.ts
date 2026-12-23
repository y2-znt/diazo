import { afterAll, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { findBrowserPath, getBrowser, renderFrame } from '../server/screenshot.ts'
import type { Frame } from '../shared/types.ts'

/**
 * Frame previews skip the pause before a capture when the page is already
 * painted and still. A page that changes by itself keeps the whole pause.
 */

const page = (body: string, head = '') =>
  ({
    id: 'settle',
    width: 200,
    height: 200,
    updatedAt: 1,
    html: `<!doctype html><html><head><style>body{margin:0;background:#fff}</style>${head}</head>${body}</html>`,
  }) as Frame

const GREEN = 'rgb(20,160,60)'
const TURN_GREEN = `setTimeout(() => { document.body.style.background = '${GREEN}' }, 70)`
const svg = (rect: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" style="display:block">${rect}</svg>`
const LATE_RECT = `<rect width="200" height="200" fill="#fff"><set attributeName="fill" to="${GREEN}" begin="0.07s" fill="freeze"/></rect>`
const FADE = `<style>@keyframes in{from{background:#fff}to{background:${GREEN}}}body,p{animation:in 70ms step-end forwards}</style>`

/** Pages that are white at first and green within the pause. */
const MOVING: Record<string, Frame> = {
  'a script': page(`<body><script>${TURN_GREEN}</script></body>`),
  'a script that removes itself': page(`<body><script>${TURN_GREEN};document.currentScript.remove()</script></body>`),
  'an event handler': page(`<body onpageshow="${TURN_GREEN}"></body>`),
  'an embedded page': page(
    `<body><object type="text/html" width="200" height="200" data="data:text/html,${encodeURIComponent(`<body><script>${TURN_GREEN}</script>`)}"></object></body>`,
  ),
  'an animation': page('<body></body>', FADE),
  'an animation in a shadow root': page(
    `<body><div><template shadowrootmode="open">${FADE}<p style="margin:0;height:200px"></p></template></div></body>`,
  ),
  'an animated SVG': page(`<body>${svg(LATE_RECT)}</body>`),
  'an animated SVG image': page(
    `<body><img style="display:block" src="data:image/svg+xml,${encodeURIComponent(svg(LATE_RECT))}"></body>`,
  ),
}

const STILL = page('<body><h1>Pricing</h1><p>Three plans, one page.</p></body>')

async function corner(frame: Frame): Promise<number[]> {
  const png = await renderFrame(frame, 1, { settleEarly: true })
  return [...(await sharp(png).removeAlpha().raw().toBuffer()).subarray(0, 3)]
}

describe.skipIf(!findBrowserPath())('the pause before a preview capture', { timeout: 60_000 }, () => {
  afterAll(async () => (await getBrowser()).close())

  it('draws a still page the same, without the pause', async () => {
    const full = await renderFrame(STILL, 1)
    const realSetTimeout = globalThis.setTimeout
    const timers = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((run: () => void, ms?: number) =>
        realSetTimeout(run, ms === 120 ? 20_000 : ms)) as typeof setTimeout)
    try {
      const start = performance.now()
      const early = await renderFrame(STILL, 1, { settleEarly: true })
      expect(timers.mock.calls.some(([, ms]) => ms === 120)).toBe(true)
      expect(performance.now() - start).toBeLessThan(15_000)
      expect(early.equals(full)).toBe(true)
    } finally {
      timers.mockRestore()
    }
  })

  it.each(Object.entries(MOVING))('waits for %s', async (_name, frame) => {
    expect(await corner(frame)).toEqual([20, 160, 60])
  })

  it('waits for the second image of a GIF', async () => {
    const pixels = Buffer.concat([
      Buffer.alloc(200 * 200 * 3, 255),
      Buffer.alloc(200 * 200 * 3, Buffer.from([20, 160, 60])),
    ])
    const gif = await sharp(pixels, { raw: { width: 200, height: 400, channels: 3, pageHeight: 200 } })
      .gif({ delay: [70, 10_000], loop: 1 })
      .toBuffer()
    const [r, g, b] = await corner(
      page(`<body><img style="display:block" src="data:image/gif;base64,${gif.toString('base64')}"></body>`),
    )
    expect(Math.abs(r! - 20) + Math.abs(g! - 160) + Math.abs(b! - 60)).toBeLessThan(15)
  })

  it('waits for a large image to be decoded', async () => {
    const png = await sharp({ create: { width: 6000, height: 6000, channels: 3, background: GREEN } })
      .png()
      .toBuffer()
    const frame = page(
      `<body><img decoding="async" width="200" height="200" src="data:image/png;base64,${png.toString('base64')}"></body>`,
    )
    expect(await corner(frame)).toEqual([20, 160, 60])
  })

  it('still captures a page whose own elements hide document.fonts', async () => {
    expect(await corner(page(`<body style="background:${GREEN}"><form name="fonts"></form></body>`))).toEqual([
      20, 160, 60,
    ])
  })
})
