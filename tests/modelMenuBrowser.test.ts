import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot.ts'
import type { ModelPreferences } from '../shared/modelPreferences.ts'
import { entered } from './browser.ts'
import { EditorRig, type EditorPerson } from './editorRig.ts'
import { until } from './harness.ts'
import { RunBoard } from './runRig.ts'

/* The model menu in the real editor: where it opens, that it holds still under
   the hand, and that an ask goes out at the model and the effort it shows. */

const EMAIL = 'model-menu-ann@test.dev'
const MODELS = Array.from({ length: 24 }, (_, i) => `shop-${i + 1}`)

const CHIP = '[data-model-chip]'
const MENU = '[data-model-menu]'
const LIST = '[data-model-list]'

interface Box {
  top: number
  left: number
  right: number
  bottom: number
}

/** Where an element is, once it has come in and stopped moving. */
async function still(page: Page, selector: string): Promise<Box> {
  await entered(page, selector)
  return page.evaluate(async (wanted) => {
    const box = () => {
      const { top, left, right, bottom } = document.querySelector(wanted)!.getBoundingClientRect()
      return [top, left, right, bottom].map(Math.round)
    }
    let before: number[]
    let now = box()
    do {
      before = now
      await new Promise((resolve) => setTimeout(resolve, 60))
      now = box()
    } while (now.join() !== before.join())
    const [top, left, right, bottom] = now
    return { top: top!, left: left!, right: right!, bottom: bottom! }
  }, selector)
}

const chipReads = (page: Page, wanted: string) =>
  page.waitForFunction((chip, text) => document.querySelector(chip)?.textContent === text, {}, CHIP, wanted)

const onChip = (page: Page) =>
  page.waitForFunction((chip) => document.activeElement === document.querySelector(chip), {}, CHIP)

describe.skipIf(!findBrowserPath())('the model menu, in the editor', { timeout: 60_000 }, () => {
  let rig: EditorRig
  let ann: EditorPerson

  beforeAll(async () => {
    rig = await EditorRig.start()
    ann = await rig.signUp(EMAIL, 'Ann')
    await rig.stub.connect(ann.client, { name: 'Workshop', models: MODELS, efforts: ['low', 'medium', 'high'] })
  }, 120_000)

  afterEach(() => rig?.closePages())

  afterAll(() => rig?.stop())

  /** The Ask panel of a new canvas, its field ready for the keyboard. */
  async function openAsk(person: EditorPerson, canvasId: string) {
    const page = await person.open(canvasId)
    await page.keyboard.press('/')
    await page.waitForSelector('[data-ask-field] textarea:focus')
    return page
  }

  it('opens above what is being written, and holds still while its list is searched', async () => {
    const { canvasId } = await RunBoard.open(ann.client, 'Model menu')
    const page = await openAsk(ann, canvasId)
    await page.keyboard.type('Make the hero warmer')
    await page.click(CHIP)
    const menu = await still(page, MENU)
    const field = await still(page, '[data-ask-field]')
    expect(menu.bottom).toBeLessThan(field.top)

    await page.hover('[data-provider] [data-cell="main"]')
    const list = await still(page, LIST)
    expect(list.left).toBeGreaterThan(menu.right)
    /* typed on a line, it goes to the search */
    await page.keyboard.type('shop-24')
    await page.waitForFunction((at) => document.querySelectorAll(`${at} [data-picked]`).length === 1, {}, LIST)
    expect(await still(page, LIST)).toEqual(list)
    await page.keyboard.type('zzz')
    await page.waitForFunction((at) => !document.querySelector(`${at} [data-picked]`), {}, LIST)
    expect(await still(page, LIST)).toEqual(list)

    /* one level at a time, and the panel under them stays */
    await page.keyboard.press('Escape')
    await page.waitForSelector(LIST, { hidden: true })
    expect(await page.$(MENU)).not.toBeNull()
    await page.keyboard.press('Escape')
    await page.waitForSelector(MENU, { hidden: true })
    expect(await page.$eval('[data-ask-field] textarea', (el) => (el as HTMLTextAreaElement).value)).toBe(
      'Make the hero warmer',
    )
  })

  it('fades a long list where it goes on, and keeps the keyboard clear of it', async () => {
    const { canvasId } = await RunBoard.open(ann.client, 'Model menu')
    const page = await openAsk(ann, canvasId)
    await page.click(CHIP)
    await page.click('[data-provider] [data-cell="main"]')
    await still(page, LIST)
    const edges = () =>
      page.$eval(LIST, (panel) => {
        const list = [...panel.querySelectorAll('[data-row]')].at(-1)!.parentElement!
        const above = parseFloat(list.style.getPropertyValue('--above'))
        const below = parseFloat(list.style.getPropertyValue('--below'))
        const { top, bottom } = list.getBoundingClientRect()
        const line = document.activeElement!.getBoundingClientRect()
        return { above, below, clear: line.top >= top + above - 1 && line.bottom <= bottom - below + 1 }
      })
    /* the page says it scrolled with its next frame */
    await expect.poll(edges).toEqual({ above: 0, below: 24, clear: true })
    for (let i = 0; i < 16; i++) {
      await page.keyboard.press('ArrowDown')
      await expect.poll(edges).toMatchObject({ clear: true })
    }
    await page.keyboard.press('End')
    await expect.poll(edges).toEqual({ above: 24, below: 0, clear: true })
  })

  it('sends the model and the effort it shows, the same in the person’s other browser', async () => {
    rig.stub.says(() => ({ text: 'It is warm enough.' }))
    const board = await RunBoard.open(ann.client, 'Model menu')
    const page = await openAsk(ann, board.canvasId)
    await chipReads(page, 'shop-1 · Medium')

    /* by the keyboard alone: down to the connection, into its models */
    await page.focus(CHIP)
    await page.keyboard.press('Enter')
    await page.waitForSelector(MENU)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowRight')
    await page.waitForSelector(LIST)
    await page.keyboard.type('shop-17')
    await page.keyboard.press('Enter')
    await chipReads(page, 'shop-17 · Medium')
    await onChip(page)
    await page.keyboard.press('Enter')
    await page.focus(`${MENU} input[type="range"]`)
    await page.keyboard.press('ArrowRight')
    await chipReads(page, 'shop-17 · High')
    await page.keyboard.press('Escape')
    await onChip(page)
    await until(async () => {
      const { lastPick } = (await (await ann.client.get('/api/agent-preferences')).json()) as ModelPreferences
      return lastPick?.model === 'shop-17' && lastPick.effort === 'high'
    }, 'the pick to be saved')

    const elsewhere = await rig.guest()
    await elsewhere.signIn(EMAIL)
    const other = await openAsk(elsewhere, board.canvasId)
    await chipReads(other, 'shop-17 · High')
    await other.keyboard.type('Is the hero warm?')
    await other.keyboard.press('Enter')
    await other.waitForSelector('[data-ask-thread] [data-ask-state="done"]')
    expect(rig.stub.turns.map(({ model, effort }) => `${model} ${effort}`)).toEqual(['shop-17 high'])
  })
})
