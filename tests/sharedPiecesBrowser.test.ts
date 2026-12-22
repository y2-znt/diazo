import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot'
import { fixtureUrl, pagePerTest } from './browser'

/* The shared pieces where only a layout can tell: what a click lands on, what
   keeps its size on a phone, whose width wins. Skipped without a Chromium. */

const PHONE = { width: 390, height: 844 }
const WIDE = { width: 1440, height: 900 }

describe.skipIf(!findBrowserPath())('the shared pieces in Chromium', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  async function show(piece: string, viewport: { width: number; height: number }, props: Record<string, unknown> = {}) {
    await page.setViewport(viewport)
    await page.evaluate(
      (name, given) => (window as unknown as { renderPiece(n: string, p: unknown): void }).renderPiece(name, given),
      piece,
      props,
    )
  }
  const box = (selector: string) => page.$eval(selector, (el) => el.getBoundingClientRect().toJSON() as DOMRect)
  /** the box once its enter animation is over */
  async function restingBox(selector: string) {
    await page.waitForFunction(
      (s) => {
        const el = document.querySelector(s)
        return !!el && el.getAnimations({ subtree: true }).every((a) => a.playState !== 'running')
      },
      {},
      selector,
    )
    return box(selector)
  }
  const buttonBox = (label: string) =>
    page.evaluate((text) => {
      const found = [...document.querySelectorAll('button')].find((b) => b.textContent === text)!
      return found.getBoundingClientRect().toJSON() as DOMRect
    }, label)

  beforeEach(async () => {
    page = await pages.open()
    await page.goto(fixtureUrl('sharedPieces.html'))
    await page.waitForFunction(() => 'renderPiece' in window)
  })

  it.each([
    { on: 'a wide screen', viewport: WIDE },
    { on: 'a phone', viewport: PHONE },
  ])('ticks a checkbox pressed on its square, with no label, on $on', async ({ viewport }) => {
    await show('checkbox', viewport)
    const square = await box('[data-slot="checkbox-control"]')
    expect([square.width, square.height]).toEqual([20, 20])
    await page.mouse.click(square.x + 10, square.y + 10)
    expect(await page.$eval('input[type=checkbox]', (el) => (el as HTMLInputElement).checked)).toBe(true)
  })

  it.each([
    { on: 'a phone', viewport: PHONE, width: 390 },
    { on: 'a wide screen', viewport: WIDE, width: 960 },
  ])('gives a sheet the width its caller asks for on $on', async ({ viewport, width }) => {
    await show('sheet', viewport)
    expect((await restingBox('[data-slot="sheet-content"]')).width).toBe(width)
  })

  it('shows a message over a phone’s sheet, and pressing it leaves the sheet open', async () => {
    await show('message', PHONE)
    await restingBox('[data-slot="sheet-content"]')
    await restingBox('[data-slot="toast"]')
    const retry = await buttonBox('Retry')
    const at = { x: retry.x + retry.width / 2, y: retry.y + retry.height / 2 }
    const onTop = await page.evaluate(
      ({ x, y }) => !!document.elementFromPoint(x, y)?.closest('[data-slot="toast"]'),
      at,
    )
    expect(onTop).toBe(true)
    await page.mouse.click(at.x, at.y)
    await page.waitForFunction(() => document.body.textContent?.includes('Answered 1'))
    expect(await page.$('[data-slot="sheet-content"][data-state="open"]')).not.toBeNull()
  })

  it('keeps an action before the spacer at its size and at the left on a phone', async () => {
    await show('modal', PHONE)
    await restingBox('[data-slot="modal"]')
    const [remove, cancel, save, foot] = await Promise.all([
      buttonBox('Delete'),
      buttonBox('Cancel'),
      buttonBox('Save'),
      box('[data-slot="modal-actions"]'),
    ])
    expect(remove.x).toBe(foot.x)
    expect(remove.width).toBeLessThan(80)
    /* the two others share what is left */
    expect(Math.abs(cancel.width - save.width)).toBeLessThan(1)
    expect(cancel.width).toBeGreaterThan(remove.width)
    expect(save.x + save.width).toBeCloseTo(foot.x + foot.width, 0)
  })

  it('leaves no slot in a card row that holds nothing, on a phone', async () => {
    await show('cardRow', PHONE)
    const slots = await page.$$eval('[data-slot="card-row-body"]', (els) =>
      els.map((el) => getComputedStyle(el).display),
    )
    expect(slots).toEqual(['none', 'flex'])
  })

  it('brings the open tab into view without moving the page', async () => {
    await show('tabs', PHONE, { open: 'General' })
    /* a face that lands late changes the row's height, and the browser keeps its place */
    await page.evaluate(() => document.fonts.ready)
    await page.evaluate(() => window.scrollTo(0, 120))
    await show('tabs', PHONE, { open: 'Usage' })
    const [row, tab] = await Promise.all([box('[data-slot="page-tabs"]'), box('[data-slot="page-tab"][data-active]')])
    expect(tab.x).toBeGreaterThanOrEqual(row.x)
    expect(tab.x + tab.width).toBeLessThanOrEqual(row.x + row.width + 1)
    expect(await page.evaluate(() => window.scrollY)).toBe(120)
  })

  it('keeps a long command clear of the copy button', async () => {
    await show('code', PHONE)
    const overlap = await page.evaluate(() => {
      const well = document.querySelector('[data-slot="code-block"]')!
      const button = well.querySelector('button')!.getBoundingClientRect()
      const words = document.createRange()
      words.selectNodeContents(well.firstChild!)
      return [...words.getClientRects()].some((line) => line.right > button.left)
    })
    expect(overlap).toBe(false)
  })
})
