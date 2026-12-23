import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot.ts'
import { CHAT_LOG_CAP } from '../shared/chat.ts'
import type { ChatMessage } from '../shared/types.ts'
import { EditorRig, type EditorPerson } from './editorRig.ts'
import { createFrame, editFrame, isChatTurn, RunBoard, startDesign } from './runRig.ts'
import { StubRefusal } from './stubModel.ts'

/* Ask in the real editor, over the real server and a stub model: one person
   with the keyboard alone, then two people who watch the same work and settle
   it, neither of them reloading, and the note a guest reads in its place. */

const SHOTS = process.env.ASK_SHOTS

/** The agent's question in the conversation, with its answers to pick from. */
const askInChat = (question: string, options: string[]) => ({
  name: 'ask_in_chat',
  args: { question, options },
})

const FIELD = '[data-ask-field] textarea'

const onField = (page: Page) =>
  page.waitForFunction((field) => document.activeElement === document.querySelector(field), {}, FIELD)

/** Press Tab (or Shift+Tab) until the keyboard is on `selector`. */
async function tabTo(page: Page, selector: string, { back = false } = {}) {
  for (let presses = 1; presses <= 12; presses++) {
    if (back) await page.keyboard.down('Shift')
    await page.keyboard.press('Tab')
    if (back) await page.keyboard.up('Shift')
    if (await page.evaluate((wanted) => document.activeElement?.matches(wanted), selector)) return
  }
  const at = await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 200))
  throw new Error(`the keyboard never got to ${selector}; it is on ${at}`)
}

const state = (page: Page, wanted: string) => page.waitForSelector(`[data-ask-thread] [data-ask-state="${wanted}"]`)

const textOf = (page: Page, selector: string) =>
  page.$$eval(selector, (found) => found.map((el) => (el as HTMLElement).innerText.trim()))

describe.skipIf(!findBrowserPath())('Ask, in the editor', { timeout: 60_000 }, () => {
  let rig: EditorRig
  let ann: EditorPerson
  let ben: EditorPerson
  let board: RunBoard

  beforeAll(async () => {
    rig = await EditorRig.start()
    ann = await rig.signUp('ask-panel-ann@test.dev', 'Ann')
    ben = await rig.signUp('ask-panel-ben@test.dev', 'Ben')
    await rig.stub.connect(ann.client)
  }, 120_000)

  beforeEach(async () => {
    board = await RunBoard.open(ann.client, 'Ask')
  })

  afterEach(() => rig?.closePages())

  afterAll(() => rig?.stop())

  const shot = async (page: Page, name: string) => {
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` })
  }

  it('goes from the canvas to a kept frame with the keyboard alone', async () => {
    const checkout = await board.addFrame('Checkout')
    await board.addFrame('Pricing')
    rig.stub.says((turn) => {
      if (!isChatTurn(turn))
        return turn.since.length === 0
          ? { calls: [editFrame(checkout.id, '<h1>Checkout</h1>', '<h1>Warm checkout</h1>')] }
          : { text: 'The checkout is warmer.' }
      return turn.kickoff.includes('Amber')
        ? { calls: [startDesign('Make the checkout warmer, in amber', [checkout.id])] }
        : { calls: [askInChat('Which accent?', ['Rose', 'Amber'])] }
    })
    const page = await ann.open(board.canvasId)
    const { keyboard } = page

    await keyboard.press('/')
    await onField(page)
    await keyboard.type('Make @che')
    await page.waitForSelector('[data-ask-menu="point"] [role="option"][aria-selected="true"]')
    expect(await textOf(page, '[data-ask-menu] [role="option"]')).toEqual(['Checkout'])
    await shot(page, 'keyboard-1-point')
    await keyboard.press('Enter')
    await page.waitForSelector('[data-ask-field] [data-ask-chip]')
    await keyboard.type('warmer')
    await keyboard.press('Enter')

    /* the question is answered by one of its options, and the keyboard is back
       on the field once they are gone */
    await state(page, 'needs_input')
    expect(await textOf(page, '[data-ask-turn="person"] [data-ask-line]')).toEqual(['Make warmer'])
    expect(await textOf(page, '[data-ask-turn="person"] [data-ask-chip]')).toEqual(['Checkout'])
    await tabTo(page, '[data-run-option="Amber"]', { back: true })
    await shot(page, 'keyboard-2-question')
    await keyboard.press('Enter')

    await state(page, 'needs_review')
    await page.waitForSelector('[data-ask-thread] [data-run-frame="pending"]')
    await onField(page)
    await tabTo(page, '[aria-label="Keep Checkout"]', { back: true })
    await shot(page, 'keyboard-3-review')
    await keyboard.press('Enter')
    await state(page, 'done')
    await onField(page)
    await shot(page, 'keyboard-4-kept')

    await keyboard.press('Escape')
    await page.waitForSelector('[data-ask-sheet]', { hidden: true })
    expect((await board.frame(checkout.id))?.html).toContain('Warm checkout')
  })

  it('answers in one turn what was asked while it worked', async () => {
    let answer = () => {}
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    rig.stub.says(async (turn) => {
      if (turn.kickoff.includes('And the footer?')) return { text: 'Both can stay.' }
      await held
      return { text: 'The hero is fine.' }
    })
    const page = await ann.open(board.canvasId)
    await page.keyboard.press('/')
    await onField(page)
    await page.keyboard.type('Is the hero fine?')
    await page.keyboard.press('Enter')
    await state(page, 'running')
    for (const more of ['And the footer?', 'And the header?']) {
      /* the line before may still be on its way: what is typed is kept, and
         goes once Send is back */
      await page.keyboard.type(more)
      await page.waitForSelector('[data-composer-send]:enabled')
      await page.keyboard.press('Enter')
      await page.waitForFunction(
        (text) => [...document.querySelectorAll('[data-ask-line]')].some((line) => line.textContent === text),
        {},
        more,
      )
    }
    await page.waitForSelector('[data-ask-thread] [data-ask-state="queued"]')
    await shot(page, 'row-1-waiting')
    answer()

    await page.waitForFunction(
      () =>
        document.querySelectorAll('[data-ask-thread] [data-ask-state]').length === 2 &&
        [...document.querySelectorAll('[data-ask-thread] [data-ask-state]')].every(
          (line) => line.getAttribute('data-ask-state') === 'done',
        ),
    )
    await shot(page, 'row-2-answered')
    expect(await textOf(page, '[data-ask-thread] [data-ask-line]')).toEqual([
      'Is the hero fine?',
      'The hero is fine.',
      'And the footer?',
      'And the header?',
      'Both can stay.',
    ])
  })

  it('shows two people the same work as it goes, and either of them settles it', async () => {
    await ann.client.patch(`/api/canvases/${board.canvasId}`, { linkAccess: 'edit' })
    const hero = await board.addFrame('Hero')
    let draw = () => {}
    const held = new Promise<void>((resolve) => {
      draw = resolve
    })
    rig.stub.says(async (turn) => {
      if (isChatTurn(turn))
        return turn.kickoff.includes('Yearly')
          ? { calls: [startDesign('Design the pricing, yearly first', [hero.id])] }
          : { calls: [askInChat('Which plan leads?', ['Monthly', 'Yearly'])] }
      if (turn.since.length > 0) return { text: 'The pricing page is ready.' }
      await held
      return { calls: [createFrame('Pricing'), editFrame(hero.id, '<h1>Hero</h1>', '<h1>Pay yearly</h1>')] }
    })
    const [annPage, benPage] = await Promise.all([ann.open(board.canvasId), ben.open(board.canvasId)])
    await Promise.all([annPage.locator('[data-ask]').click(), benPage.locator('[data-ask]').click()])
    await Promise.all([onField(annPage), onField(benPage)])
    await annPage.keyboard.type('Design the pricing')
    await annPage.keyboard.press('Enter')

    /* Ben was on a new conversation: Ann's is among the recent ones */
    await benPage.locator('[data-ask-recent]').click()
    await Promise.all([state(annPage, 'needs_input'), state(benPage, 'needs_input')])
    await shot(benPage, 'two-1-ben-asked')
    await benPage.locator('[data-run-option="Yearly"]').click()

    await Promise.all([state(annPage, 'running'), state(benPage, 'running')])
    expect(await textOf(annPage, '[data-ask-turn="person"]')).toEqual([
      'You\nDesign the pricing',
      expect.stringMatching(/^Ben\s.*\s?Yearly$/s),
    ])
    await shot(annPage, 'two-2-ann-running')
    draw()

    await Promise.all([state(annPage, 'needs_review'), state(benPage, 'needs_review')])
    await shot(annPage, 'two-3-ann-review')
    await benPage.locator('[data-ask-thread] [aria-label="Keep Pricing"]').click()
    await annPage.waitForSelector('[data-ask-thread] [data-run-frame="kept"]')
    await annPage.locator('[data-ask-thread] [aria-label="Revert Hero"]').click()
    await Promise.all([state(annPage, 'done'), state(benPage, 'done')])
    await benPage.waitForSelector('[data-ask-thread] [data-run-frame="reverted"]')
    await shot(benPage, 'two-4-ben-done')
    expect((await board.frame(hero.id))?.html).toContain('<h1>Hero</h1>')
  })

  it.each([
    { on: 'a computer', width: 1400, height: 900 },
    { on: 'a phone', width: 390, height: 844 },
  ])('asks a guest to sign up just above the bar, on $on', async ({ on, ...viewport }) => {
    await ann.client.patch(`/api/canvases/${board.canvasId}`, { linkAccess: 'view' })
    const guest = await rig.guest()
    const page = await guest.open(board.canvasId, viewport)
    await page.waitForSelector('[data-bar-dock] [role="status"] button')
    await shot(page, `guest-${on.split(' ')[1]}`)
    const seen = await page.evaluate(() => {
      const note = document.querySelector('[data-bar-dock] [role="status"]')!
      const { left, right, bottom } = note.getBoundingClientRect()
      const inReach = [...note.querySelectorAll('button')].filter((button) => {
        const { x, y, width, height } = button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      })
      return {
        inReach: inReach.map((button) => button.textContent),
        inWindow: left >= 0 && right <= innerWidth,
        aboveBar: bottom <= document.querySelector('[data-editor-bar]')!.getBoundingClientRect().top,
        emptyIslands: [...document.querySelectorAll('[data-top-island]')].filter(
          (island) => island.checkVisibility() && ![...island.children].some((child) => child.checkVisibility()),
        ).length,
      }
    })
    expect(seen).toEqual({ inReach: ['Sign in', 'Sign up'], inWindow: true, aboveBar: true, emptyIslands: 0 })
  })

  it('shows two people an ask that waits, stops, starts again and fails', async () => {
    await ann.client.patch(`/api/canvases/${board.canvasId}`, { linkAccess: 'edit' })
    let go = () => {}
    const held = new Promise<void>((resolve) => {
      go = resolve
    })
    rig.stub.says(async () => {
      await held
      throw new StubRefusal(400)
    })
    const [annPage, benPage] = await Promise.all([ann.open(board.canvasId), ben.open(board.canvasId)])
    await Promise.all([annPage.locator('[data-ask]').click(), benPage.locator('[data-ask]').click()])
    await onField(annPage)
    await annPage.keyboard.type('Is the hero fine?')
    await annPage.keyboard.press('Enter')
    await benPage.locator('[data-ask-recent]').click()
    const both = (wanted: string) => Promise.all([state(annPage, wanted), state(benPage, wanted)])
    await both('running')
    await benPage.locator('[data-ask-stop]').click()
    await both('stopped')
    expect(await textOf(annPage, '[data-ask-thread] [data-ask-state]')).toEqual([
      expect.stringMatching(/^stopped by Ben · \d+:\d\d$/),
    ])
    let retries = 0
    annPage.on('request', (request) => {
      if (request.url().endsWith('/retry')) retries++
    })
    await annPage.locator('[data-ask-retry]').click()
    await both('running')

    /* a double click on Stop: Retry has come under it before its second half */
    await annPage.locator('[data-ask-stop]').click()
    await both('stopped')
    const { x, y } = await (await annPage.waitForSelector('[data-ask-retry]'))!.clickablePoint()
    const mouse = await annPage.createCDPSession()
    for (const type of ['mousePressed', 'mouseReleased'] as const)
      await mouse.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 2 })

    await annPage.locator('[data-ask-retry]').click()
    await both('running')
    go()
    await both('failed')
    expect(retries).toBe(2)
    const reasons = await Promise.all([annPage, benPage].map((page) => textOf(page, '[data-ask-failure]')))
    expect(reasons[0]).toEqual([expect.stringMatching(/\w/)])
    expect(reasons[1]).toEqual(reasons[0])
  })

  /* a canvas keeps the last lines said on it: past that many, each new one
     takes the oldest away, above whoever reads */
  it('follows a conversation longer than the log, and holds still for whoever reads back', async () => {
    await ann.client.patch(`/api/canvases/${board.canvasId}`, { linkAccess: 'comment' })
    const cleo = await rig.signUp('ask-panel-cleo@test.dev', 'Cleo')
    let said = 0
    let last: string | undefined
    const say = async () => {
      const line = { text: `Line ${++said}`, ...(last ? { threadId: last } : {}) }
      const { client } = said % 2 ? ben : cleo
      const res = await client.post(`/api/canvases/${board.canvasId}/chat`, line)
      last = ((await res.json()) as ChatMessage).id
    }
    while (said < CHAT_LOG_CAP + 2) await say()

    const page = await ann.open(board.canvasId)
    await page.locator('[data-ask]').click()
    /** Once the newest line is in and the scroll at rest: how far the end is
     *  under the reader, and where a line they read stands. */
    const rest = (read = '') =>
      page.evaluate(
        async (newest, wanted) => {
          const lines = () => [...document.querySelectorAll('[data-ask-line]')]
          const scroller = () => document.querySelector('[data-ask-thread]')?.parentElement
          for (let still = 0, at = -1; still < 12;) {
            await new Promise(requestAnimationFrame)
            const top = scroller()?.scrollTop ?? -1
            still = lines().at(-1)?.textContent === newest && top === at ? still + 1 : 0
            at = top
          }
          const { scrollHeight, scrollTop, clientHeight } = scroller()!
          const line = lines().find((el) => el.textContent === wanted)
          return {
            under: Math.round(scrollHeight - scrollTop - clientHeight),
            at: line && Math.round(line.getBoundingClientRect().top),
          }
        },
        `Line ${said}`,
        read,
      )
    expect((await rest()).under).toBe(0)
    for (let more = 0; more < 4; more++) {
      await say()
      expect((await rest()).under).toBe(0)
    }
    expect(await page.$('[data-ask-latest]')).toBeNull()

    /* a small step up is enough to be left where they are */
    await page.mouse.move(700, 500)
    await page.mouse.wheel({ deltaY: -20 })
    expect((await rest()).under).toBe(20)
    await say()
    expect((await rest()).under).toBeGreaterThan(20)
    await page.mouse.wheel({ deltaY: -400 })
    const read = 'Line 195'
    const { at } = await rest(read)
    await say()
    await say()
    expect((await rest(read)).at).toBe(at)
    expect(await textOf(page, '[data-ask-latest]')).toEqual(['New messages'])
    await shot(page, 'long-1-read-back')
    await page.locator('[data-ask-latest]').click()
    expect((await rest()).under).toBe(0)
    expect(await page.$('[data-ask-latest]')).toBeNull()
  })
})
