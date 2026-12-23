import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import type { CanvasPageInfo, Frame } from '../shared/types'
import { findBrowserPath } from '../server/screenshot'
import { entered, fixtureUrl, pagePerTest } from './browser'

/* The Layers panel and the Inspector as the editor shows them: glass islands as
   tall as their content, down to the bar, then scrolling inside. */

interface Harness {
  sidePanels: {
    seed(frames: Partial<Frame>[], pages?: CanvasPageInfo[]): void
    select(id: string | null): void
    selectedElement(): { frameId: string; selector: string } | null
  }
}

const frame = (id: string, extra: Partial<Frame> = {}): Partial<Frame> => ({
  id,
  canvasId: 'c',
  name: `Frame ${id}`,
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  html: `<main data-doop-id="${id}-main"><h1>Title</h1><p>One</p><p>Two</p><p>Three</p><a href="#">Go</a></main>`,
  createdAt: 1,
  updatedAt: 10,
  updatedBy: 'Alex Moreau',
  ...extra,
})

describe.skipIf(!findBrowserPath())('the side panels', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1400, height: 900 })
    await page.goto(fixtureUrl('sidePanels.html'))
    await page.waitForFunction(() => 'sidePanels' in window)
  })

  const seed = (frames: Partial<Frame>[], canvasPages?: CanvasPageInfo[]) =>
    page.evaluate((list, names) => (window as unknown as Harness).sidePanels.seed(list, names), frames, canvasPages)
  const select = (id: string) => page.evaluate((f) => (window as unknown as Harness).sidePanels.select(f), id)
  const order = () =>
    page.$$eval('[data-row-key]', (rows) =>
      rows.map((row) => row.getAttribute('data-row-key')!).filter((k) => !k.includes('|')),
    )

  it('opens a selected frame and brings it into view, in its own place', async () => {
    /* the list runs front to back, so the first frame is its last row */
    await seed(Array.from({ length: 60 }, (_, i) => frame(`f${i}`)))
    await page.waitForSelector('[data-row-key="f0"]')
    const listed = await order()
    const inView = (key: string) =>
      page.$eval(`[data-row-key="${key}"]`, (row) => {
        const list = row.closest('[role="tree"]')!.getBoundingClientRect()
        const { top, bottom } = row.getBoundingClientRect()
        return top >= list.top - 1 && bottom <= list.bottom + 1
      })
    expect(await inView('f0')).toBe(false)

    await select('f0')
    await page.waitForSelector('[data-row-key^="f0|"]')
    expect(await inView('f0')).toBe(true)
    /* its first layers come with it */
    expect(await page.$$eval('[data-row-key^="f0|"]', (rows) => rows.length)).toBeGreaterThan(0)
    expect(await inView(await page.$eval('[data-row-key^="f0|"]', (row) => row.getAttribute('data-row-key')!))).toBe(
      true,
    )
    expect(await order()).toEqual(listed)

    /* and from the bottom of the list back to its top */
    await select('f59')
    await page.waitForSelector('[data-row-key^="f59|"]')
    expect(await inView('f59')).toBe(true)
    expect(await order()).toEqual(listed)
  })

  it('goes down to the bar with the pages at its foot, however many frames it lists', async () => {
    const edges = async (selector: string) => {
      await entered(page, selector)
      return page.$eval(selector, (el) => {
        const { top, bottom } = el.getBoundingClientRect()
        return { top, bottom }
      })
    }
    for (const count of [2, 60]) {
      await seed(Array.from({ length: count }, (_, i) => frame(`f${i}`)))
      await page.waitForFunction((n) => document.querySelectorAll('[data-row-key]').length === n, {}, count)
      expect(await edges('[data-layers-panel]')).toEqual({ top: 60, bottom: 900 - 96 })
      expect((await edges('[data-testid="pages-foot"]')).bottom).toBeGreaterThan(900 - 96 - 12)
    }
  })

  it('counts the issues on one line, and opens the list and its run in place', async () => {
    await seed([
      frame('a', {
        lint: {
          score: 66,
          errors: 1,
          warnings: 1,
          checkedAt: 20,
          version: 1,
          engine: 'dom',
          issues: [
            {
              ruleId: 'AS-COL-02',
              severity: 'error',
              message: 'span renders text as a gradient',
              elementId: 'a-main',
              selector: '[data-doop-id="a-main"]',
            },
            { ruleId: 'AS-COPY-03', severity: 'warning', message: 'generic CTA "Learn more"' },
          ],
        },
      }),
    ])
    await select('a')
    const line = await page.waitForSelector('[data-testid="frame-quality"] button')
    const text = () => page.$eval('[data-testid="frame-quality"]', (el) => (el as HTMLElement).innerText)
    expect(await page.$eval('[data-quality-summary]', (el) => el.textContent)).toBe('2 issues · shown in review')
    /* one line, read whole at the panel's width */
    expect(await page.$eval('[data-quality-summary]', (el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(await text()).not.toContain('AS-COL-02')
    const closed = (await line!.boundingBox())!

    await line!.click()
    await page.waitForFunction(() =>
      document.querySelector<HTMLElement>('[data-testid="frame-quality"]')!.innerText.includes('AS-COL-02'),
    )
    expect((await line!.boundingBox())!.y).toBe(closed.y)
    expect(await text()).toContain('Responsive and accessibility')
    const issue = await page.waitForSelector('::-p-xpath(//button[contains(., "renders text as a gradient")])')
    expect((await issue!.boundingBox())!.y).toBeGreaterThan(closed.y + closed.height - 1)
    await issue!.click()
    expect(await page.evaluate(() => (window as unknown as Harness).sidePanels.selectedElement())).toEqual({
      frameId: 'a',
      selector: '[data-doop-id="a-main"]',
    })

    /* the same press folds it, from the keyboard too */
    await line!.focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      () => !document.querySelector<HTMLElement>('[data-testid="frame-quality"]')!.innerText.includes('AS-COL-02'),
    )

    /* with no room left under the line, the panel scrolls the list up to it */
    await page.setViewport({ width: 1400, height: 640 })
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => {
      const issue = [...document.querySelectorAll('[data-testid="frame-quality"] li')][0]
      const body = document.querySelector('[data-testid="frame-quality"]')!.closest('[data-slot="panel-body"]')!
      return !!issue && issue.getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom
    })
  })

  /* letters typed with the focus elsewhere are the canvas's shortcuts: a field
     that looks open and is not would switch tools */
  describe('types into its fields', () => {
    const focused = (label: string) =>
      page.waitForFunction((l) => document.activeElement?.getAttribute('aria-label') === l, {}, label)
    async function onPhone() {
      await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
      await page.goto(fixtureUrl('sidePanels.html?phone'))
      await page.waitForFunction(() => 'sidePanels' in window)
    }

    it('opens the name ready to type from a page’s menu', async () => {
      await seed(
        [frame('a')],
        [
          { id: 'p1', name: 'Home' },
          { id: 'p2', name: 'Pricing' },
        ],
      )
      await page.click('[data-testid="pages-foot"]')
      const row = await page.waitForSelector('[data-page-id="p2"]')
      await row!.click({ button: 'right' })
      const rename = await page.waitForSelector('::-p-xpath(//*[@role="menuitem"][.="Rename"])')
      await rename!.click()
      await focused('Page name')
      await page.keyboard.type('Plans')
      expect(await page.$eval('input[aria-label="Page name"]', (input) => input.value)).toBe('Plans')
    })

    it('takes the letters of the pages’ filter inside a phone’s sheet', async () => {
      await onPhone()
      await seed(
        [frame('a')],
        Array.from({ length: 130 }, (_, i) => ({ id: `p${i}`, name: `Screen ${i + 1}` })),
      )
      /* a locator waits for the sheet to come to rest */
      await page.locator('[data-testid="pages-foot"]').click()
      await page.locator('input[aria-label="Filter pages"]').click()
      await focused('Filter pages')
      await page.keyboard.type('130')
      await page.waitForFunction(() => document.querySelectorAll('[data-page-id]').length === 1)
    })

    it('takes the file a frame lives in inside a phone’s sheet', async () => {
      await onPhone()
      await seed([frame('a')])
      await select('a')
      await page.locator('[data-testid="code-link"] button').click()
      await page.locator('input[aria-label="File in the repo"]').click()
      await focused('File in the repo')
      await page.keyboard.type('src/Home.tsx')
      expect(await page.$eval('input[aria-label="File in the repo"]', (input) => input.value)).toBe('src/Home.tsx')
      /* the choices opened under the fold of the sheet, and came into view */
      const save = await page.waitForSelector('::-p-xpath(//*[@data-testid="code-link-choices"]//button[.="Save"])')
      expect(await save!.isIntersectingViewport({ threshold: 1 })).toBe(true)
    })
  })
})
