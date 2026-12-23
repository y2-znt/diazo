import { describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot'
import { fixtureUrl, pagePerTest } from './browser'

/* The canvas chrome where it is tightest: Ask narrower than the smallest phone
   makes it, and the longer pt-BR labels. Nothing may leave its box. */
describe.skipIf(!findBrowserPath())('the canvas chrome at its narrowest, in pt-BR', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  async function open() {
    page = await pages.open()
    page.setDefaultTimeout(10_000)
    await page.setViewport({ width: 900, height: 800 })
    await page.goto(fixtureUrl('narrowChrome.html'))
  }

  /** The buttons and chips of `box` that stick out of it, or are cut short of
   *  their own first letters. */
  const escaped = (box: string) =>
    page.evaluate((selector) => {
      const within = document.querySelector(`#panel ${selector}`)
      if (!within) return [`no ${selector}`]
      const { left, right } = within.getBoundingClientRect()
      return [...within.querySelectorAll('button, [data-ask-chip]')]
        .filter((el) => {
          const own = el.getBoundingClientRect()
          return own.width < 12 || own.left < left - 0.5 || own.right > right + 0.5
        })
        .map((el) => el.textContent || (el.getAttribute('aria-label') ?? ''))
    }, box)

  it("keeps the plan card's actions inside the card at 260px", async () => {
    await open()
    await page.waitForFunction(() =>
      [...document.querySelectorAll('#panel button')].some((b) => b.textContent === 'Cancelar'),
    )
    expect(await escaped('[data-ask-plan]')).toEqual([])
  })

  it('keeps the head and the foot of the field inside theirs', async () => {
    await open()
    await page.waitForSelector('#panel [data-ask-field] [data-ask-chip]')
    expect(await escaped('header')).toEqual([])
    expect(await escaped('[data-ask-field]')).toEqual([])
  })

  it('keeps the head of Runs, and of one run, inside theirs', async () => {
    await open()
    await page.locator('#panel [data-ask-runs]').click()
    await page.waitForSelector('#panel [data-ask-back]')
    expect(await escaped('header')).toEqual([])
    await page.locator('#panel [data-run-row]').click()
    await page.waitForSelector('#panel [data-run-back]')
    expect(await escaped('header')).toEqual([])
  })

  it('lets the toast behind a two-line toast peek above it', async () => {
    await open()
    await page.waitForSelector('[data-slot="toast"][data-depth="1"]')
    /* the stack takes the front toast's height once it is measured */
    await page.waitForFunction(() => {
      const stack = document.querySelector<HTMLElement>('[data-slot="toast-stack"]')
      return !!stack?.style.getPropertyValue('--toast-front-h')
    })
    /* and the toasts have entered and settled into their places */
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState === 'finished'))
    const boxes = await page.evaluate(() => {
      const top = (depth: number) =>
        document.querySelector(`[data-slot="toast"][data-depth="${depth}"]`)!.getBoundingClientRect().top
      const front = document.querySelector<HTMLElement>('[data-slot="toast"][data-depth="0"]')!
      return { front: top(0), behind: top(1), frontHeight: front.offsetHeight }
    })
    /* two lines: taller than the old one-line stack */
    expect(boxes.frontHeight).toBeGreaterThan(46)
    expect(boxes.behind).toBeLessThan(boxes.front)
  })
})
