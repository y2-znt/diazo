import { afterAll, describe, expect, it } from 'vitest'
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

const STILL = page('<body><h1>Pricing</h1><p>Three plans, one page.</p></body>')

async function corner(frame: Frame): Promise<number[]> {
  const png = await renderFrame(frame, 1, { settleEarly: true })
  return [...(await sharp(png).removeAlpha().raw().toBuffer()).subarray(0, 3)]
}

async function fastest(settleEarly: boolean): Promise<number> {
  const times: number[] = []
  for (let i = 0; i < 4; i++) {
    const start = performance.now()
    await renderFrame(STILL, 1, { settleEarly })
    times.push(performance.now() - start)
  }
  return Math.min(...times)
}

describe.skipIf(!findBrowserPath())('the pause before a preview capture', { timeout: 60_000 }, () => {
  afterAll(async () => (await getBrowser()).close())

  it('draws a still page the same, sooner', async () => {
    const full = await renderFrame(STILL, 1)
    expect((await renderFrame(STILL, 1, { settleEarly: true })).equals(full)).toBe(true)
    expect(await fastest(true)).toBeLessThan(await fastest(false))
  })

  it('waits for a script that draws after load', async () => {
    const late = page(
      '<body><script>setTimeout(() => { document.body.style.background = "rgb(20,160,60)" }, 70)</script></body>',
    )
    expect(await corner(late)).toEqual([20, 160, 60])
  })

  it('waits for an animation that starts the page hidden', async () => {
    const animated = page(
      '<body></body>',
      '<style>@keyframes in{from{background:#fff}to{background:rgb(20,160,60)}}body{animation:in 70ms step-end forwards}</style>',
    )
    expect(await corner(animated)).toEqual([20, 160, 60])
  })

  it('still captures a page whose own elements hide document.fonts', async () => {
    const png = await renderFrame(
      page('<body style="background:rgb(20,160,60)"><form name="fonts"></form></body>'),
      1,
      {
        settleEarly: true,
      },
    )
    expect((await sharp(png).metadata()).width).toBe(200)
  })
})
