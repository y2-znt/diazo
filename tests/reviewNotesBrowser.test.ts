import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot'
import type { MarkColor, MarkIntent } from '../shared/reviewInk'
import type { ElementComment, Frame } from '../shared/types'
import { pagePerTest } from './browser'
import { canvasFrame, prepareCanvasPage, showCanvasPage } from './canvasPageFixture'

/* Review notes on the real canvas page: in the margin beside their frame,
   level with their mark, one under the other (src/lib/noteColumns.ts decides
   the side, the browser stacks the column). */

const COLOR: Record<MarkIntent, MarkColor> = { fix: 'red', keep: 'green', idea: 'blue' }
const LONG =
  'The headline runs over four lines on a laptop, so the button falls under the fold. Cut it to one idea, please, and keep the proof.'
const FRAME = canvasFrame({ id: 'f', name: 'Hero', x: 0, y: 0, width: 1000, height: 800 })
/** the frame at 60%, with 400px on each side of it */
const ROOMY = { x: 400, y: 100, zoom: 0.6 }

interface MarkAt {
  id: string
  x: number
  y: number
  intent?: MarkIntent
  text?: string
  frameId?: string | null
  over?: Partial<ElementComment>
}

function mark({ id, x, y, intent = 'fix', text = 'A note.', frameId = 'f', over }: MarkAt): ElementComment {
  const box = { x, y, width: 120, height: 80 }
  return {
    id,
    canvasId: 'c',
    snippet: '',
    from: 'Tester',
    fromUserId: 'u',
    text,
    at: x + y,
    pageId: 'c:page1',
    x,
    y,
    reviewId: 'r',
    intent,
    ink: {
      color: COLOR[intent],
      strokes: [
        {
          kind: 'arrow',
          points: [
            { x, y },
            { x: x + box.width, y: y + box.height },
          ],
        },
      ],
      bbox: box,
      ...(frameId ? { frameId } : {}),
    },
    targets: [],
    refs: [],
    ...over,
  }
}

interface NoteBox {
  id: string
  place: string
  left: number
  right: number
  top: number
  bottom: number
  /** the middle of the note's first line, and of its mark's badge */
  line: number
  badge: number
}

describe.skipIf(!findBrowserPath())('review notes in the margin', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  beforeEach(async () => {
    page = await pages.open()
    await page.setViewport({ width: 1400, height: 900 })
    await prepareCanvasPage(page)
  })

  async function review(marks: MarkAt[], frames: Frame[] = [FRAME], viewport = ROOMY) {
    await showCanvasPage(page, frames)
    await page.evaluate(
      (comments, viewport) => {
        const review = { id: 'r', canvasId: 'c', pageId: 'c:page1', status: 'draft', authorName: 'Tester' } as const
        window.canvasPageHarness.set({
          comments,
          reviews: [{ ...review, authorUserId: 'u', createdAt: 0 }],
          viewport,
          tool: 'mark',
        })
      },
      marks.map(mark),
      viewport,
    )
    await rest()
  }
  const look = async (viewport: typeof ROOMY) => {
    await page.evaluate((viewport) => window.canvasPageHarness.set({ viewport }), viewport)
    await rest()
  }
  const rest = () => page.evaluate(() => window.canvasPageHarness.settled())

  /** Every note's box on screen, by its mark's id. */
  async function notes(): Promise<Record<string, NoteBox>> {
    const list = await page.evaluate(() => {
      const middle = (el: Element) => {
        const r = el.getBoundingClientRect()
        return r.top + r.height / 2
      }
      const badges = [...document.querySelectorAll('[data-ink-layer] button[aria-label^="Mark "]')]
      return [...document.querySelectorAll<HTMLElement>('[data-mark-note]')].map((note) => {
        const { left, right, top, bottom } = note.getBoundingClientRect()
        const heading = note.querySelector('button > span, [data-mark-note-open] > div')!
        const id = note.dataset.markNote!
        const kind = heading.textContent
        /* the nearest badge down the page is the note's own in these scenes */
        const badge = badges
          .map(middle)
          .sort((a, b) => Math.abs(a - middle(heading)) - Math.abs(b - middle(heading)))[0]!
        const place = note.closest<HTMLElement>('[data-note-column]')!.dataset.noteColumn!
        return { id, place, left, right, top, bottom, line: middle(heading), badge, kind }
      })
    })
    return Object.fromEntries(list.map((note) => [note.id, note]))
  }
  const frameBox = (id = 'f') =>
    page.evaluate(
      (name) => {
        const surface = [...document.querySelectorAll<HTMLElement>('[data-frame-title]')]
          .find((title) => title.querySelector('[data-frame-name]')?.textContent === name)!
          .parentElement!.querySelector('[data-frame-surface]')!
        const { left, right, top, bottom } = surface.getBoundingClientRect()
        return { left, right, top, bottom }
      },
      id === 'f' ? 'Hero' : id,
    )

  function expectApart(boxes: NoteBox[]) {
    const sorted = [...boxes].sort((a, b) => a.top - b.top)
    sorted
      .slice(1)
      .forEach((note, i) => expect(note.top, `${note.id} under ${sorted[i]!.id}`).toBeGreaterThan(sorted[i]!.bottom))
  }

  it.each([0.1, 0.25, 0.6, 1, 2])('sits 16px out, 236px wide and level with its mark at zoom %d', async (zoom) => {
    /* a small frame, so the window keeps its margins even at 200% */
    const small = canvasFrame({ id: 'f', name: 'Hero', x: 0, y: 0, width: 300, height: 300 })
    const camera = { x: 700 - 150 * zoom, y: 200, zoom }
    await review(
      [
        { id: 'a', x: 10, y: 60 },
        { id: 'b', x: 170, y: 60, intent: 'idea' },
      ],
      [small],
      camera,
    )
    const { a, b } = await notes()
    const frame = await frameBox()
    expect(a).toMatchObject({ place: 'left', right: expect.closeTo(frame.left - 16, 0) })
    expect(b).toMatchObject({ place: 'right', left: expect.closeTo(frame.right + 16, 0) })
    for (const note of [a!, b!]) {
      expect(note.right - note.left).toBeCloseTo(236, 0)
      expect(Math.abs(note.line - note.badge)).toBeLessThan(1.5)
    }
  })

  it('keeps the notes of one side apart and in the order of their marks', async () => {
    await review([
      { id: 'a', x: 40, y: 200, text: LONG },
      { id: 'b', x: 180, y: 200, text: LONG },
      { id: 'c', x: 320, y: 200 },
      { id: 'far', x: 60, y: 700 },
    ])
    for (const zoom of [0.6, 0.1]) {
      await look({ x: 700 - 500 * zoom, y: 100, zoom })
      const { a, b, c, far } = await notes()
      expect([a, b, c, far].map((note) => note?.place)).toEqual(['left', 'left', 'left', 'left'])
      expect([a, b, c, far].map((note) => note!.top)).toEqual(
        [a, b, c, far].map((note) => note!.top).sort((m, n) => m - n),
      )
      expectApart([a!, b!, c!, far!])
      /* right under the one before, not further */
      expect(b!.top - a!.bottom).toBeCloseTo(8, 0)
    }
    /* with room to spare the last one is at its own mark */
    await look(ROOMY)
    const { far } = await notes()
    expect(Math.abs(far!.line - far!.badge)).toBeLessThan(1.5)
  })

  it('goes back beside its mark when the frame fills the window, and only once the camera rests', async () => {
    await review([{ id: 'a', x: 100, y: 200 }])
    expect((await notes()).a?.place).toBe('left')
    /* a pan and a zoom under way: the note stays where it was */
    const during = await page.evaluate(async () => {
      const seen = new Set<string>()
      for (let i = 1; i <= 20; i++) {
        window.canvasPageHarness.set({ viewport: { x: 400 - i * 20, y: 100, zoom: 0.6 + i * 0.04 } })
        await new Promise(requestAnimationFrame)
        seen.add(document.querySelector<HTMLElement>('[data-note-column]')!.dataset.noteColumn!)
      }
      return [...seen]
    })
    expect(during).toEqual(['left'])
    await rest()
    const { a } = await notes()
    const frame = await frameBox()
    expect(a?.place).toBe('beside')
    expect(a!.left).toBeCloseTo(frame.left + 100 * 1.4 + 16, 0)
  })

  it('goes back beside its mark next to a frame it would cover, and only there', async () => {
    const next = canvasFrame({ id: 'n', name: 'Next', x: 1064, y: 0, width: 1000, height: 800 })
    const marks: MarkAt[] = [
      { id: 'a', x: 700, y: 200 },
      { id: 'b', x: 760, y: 200, text: LONG },
    ]
    await review(marks, [FRAME, next])
    const beside = await notes()
    expect([beside.a?.place, beside.b?.place]).toEqual(['beside', 'beside'])
    expectApart([beside.a!, beside.b!])
    /* the same neighbour, lower than the notes */
    await review(marks, [FRAME, { ...next, y: 600 }])
    const lower = await notes()
    expect([lower.a?.place, lower.b?.place]).toEqual(['right', 'right'])
  })

  it('leaves room for the Layers panel', async () => {
    await review([{ id: 'a', x: 100, y: 200 }], [FRAME], { ...ROOMY, x: 300 })
    expect((await notes()).a?.place).toBe('left')
    await page.evaluate(() => window.canvasPageHarness.set({ layersOpen: true }))
    await rest()
    expect((await notes()).a?.place).toBe('beside')
  })

  it('shows a note beside a mark on no frame, and none for a resolved one or another page', async () => {
    await review([
      { id: 'free', x: 1300, y: 100, frameId: null },
      { id: 'done', x: 100, y: 100, over: { resolvedAt: 1 } },
      { id: 'elsewhere', x: 100, y: 300, over: { pageId: 'c:page2' } },
    ])
    expect(Object.values(await notes()).map((note) => `${note.id}:${note.place}`)).toEqual(['free:beside'])
  })

  it('leaves the designs alone outside review, but for the mark whose note is open', async () => {
    await review([
      { id: 'a', x: 100, y: 200 },
      { id: 'b', x: 700, y: 400, intent: 'idea', over: { fromUserId: 'v' } },
    ])
    const seen = () =>
      page.evaluate(() => ({
        strokes: document.querySelectorAll('[data-ink]').length,
        badges: [...document.querySelectorAll('[data-ink-layer] button[aria-label^="Mark "]')].map(
          (badge) => badge.textContent,
        ),
        notes: [...document.querySelectorAll<HTMLElement>('[data-mark-note]')].map((note) => note.dataset.markNote),
      }))
    const all = { strokes: 2, badges: ['1', '2'], notes: ['a', 'b'] }
    const none = { strokes: 0, badges: [], notes: [] }
    expect(await seen()).toEqual(all)
    for (const tool of ['select', 'hand', 'comment'] as const) {
      await page.evaluate((tool) => window.canvasPageHarness.set({ tool }), tool)
      await rest()
      expect(await seen(), tool).toEqual(none)
    }

    /* its row in the Comments panel, or a link to it */
    await page.evaluate(() => window.canvasPageHarness.set({ tool: 'select', threadRequest: { id: 'b', at: 1 } }))
    await page.waitForSelector('[data-mark-note-open="b"]')
    await rest()
    expect(await seen()).toEqual({ strokes: 1, badges: ['2'], notes: ['b'] })
    await page.mouse.click(700, 880)
    await page.waitForFunction(() => !document.querySelector('[data-mark-note-open]'))
    expect(await seen()).toEqual(none)

    await page.evaluate(() => window.canvasPageHarness.set({ tool: 'mark' }))
    await rest()
    expect(await seen()).toEqual(all)
  })

  it('opens the note being written in its place, and keeps what is typed when that place changes', async () => {
    await review([
      { id: 'a', x: 100, y: 200, intent: 'keep', text: 'First' },
      { id: 'b', x: 100, y: 210 },
    ])
    const before = await notes()
    /* from the keyboard: Enter on the note opens it, its field takes the focus */
    await page.focus('[data-mark-note-preview="a"]')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-mark-note-open="a"] textarea')
    await page.keyboard.press('End')
    await page.keyboard.type(' and more')
    await rest()
    const open = await notes()
    expect(open.a).toMatchObject({ place: 'left', left: before.a!.left, right: before.a!.right, top: before.a!.top })
    expectApart([open.a!, open.b!])
    expect(await page.$eval('[data-mark-note-open]', (el) => getComputedStyle(el).boxShadow)).toMatch(/1\.5px/)

    await look({ x: 40, y: 100, zoom: 0.6 })
    expect((await notes()).a?.place).toBe('beside')
    expect(
      await page.evaluate(() => {
        const field = document.activeElement as HTMLTextAreaElement
        return [field.tagName, field.value]
      }),
    ).toEqual(['TEXTAREA', 'First and more'])

    const saved = page.waitForRequest((r) => r.url().endsWith('/api/comments/a/mark') && r.method() === 'PATCH')
    await page.keyboard.press('Enter')
    expect(JSON.parse((await saved).postData()!)).toEqual({ note: 'First and more' })
    await page.waitForFunction(() => !document.querySelector('[data-mark-note-open]'))
  })

  it.each([
    ['badge', '[data-ink-layer] button[aria-label^="Mark "]'],
    ['note', '[data-mark-note-preview]'],
  ])('outlines the %s the keyboard is on', async (_name, selector) => {
    await review([{ id: 'a', x: 100, y: 200 }])
    await page.focus(selector)
    await page.keyboard.press('Shift')
    const outline = await page.evaluate(() => {
      const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(document.activeElement!)
      return [outlineStyle, outlineWidth, outlineOffset]
    })
    expect(outline).toEqual(['solid', '2px', '2px'])
  })

  describe('the counts after the name', () => {
    const marks: MarkAt[] = [
      { id: 'a', x: 100, y: 200 },
      { id: 'b', x: 100, y: 400 },
      { id: 'c', x: 700, y: 200, intent: 'idea' },
      { id: 'd', x: 700, y: 500, intent: 'keep', over: { resolvedAt: 1 } },
    ]
    const shown = () =>
      page.evaluate(() => {
        const row = document.querySelector<HTMLElement>('[data-frame-note-counts]')
        const end = row?.getBoundingClientRect().bottom ?? 0
        const visible = [...(row?.querySelectorAll('[aria-hidden] > *') ?? [])].filter((el) => {
          const box = el.getBoundingClientRect()
          return box.width > 0 && box.top < end - 1
        })
        const name = document.querySelector<HTMLElement>('[data-frame-name]')!
        const tags = document.querySelector('[data-frame-badges]')
        return {
          counts: visible.map((el) => el.textContent),
          nameCut: name.scrollWidth > name.clientWidth,
          tags: !!tags && getComputedStyle(tags).display !== 'none',
        }
      })

    it('stand alone after the name in review mode', async () => {
      await review(marks)
      await page.mouse.move(5, 500)
      expect(await shown()).toEqual({ counts: ['2 fixes', '1 idea'], nameCut: false, tags: false })
      await page.hover('[data-frame-surface]')
      expect(await shown()).toEqual({ counts: ['2 fixes', '1 idea'], nameCut: false, tags: false })
    })

    it('go with review mode, where a pointer brings the tags and a selection takes them away', async () => {
      await review(marks)
      expect(await page.$('[data-frame-badges]')).toBeNull()
      await page.evaluate(() => window.canvasPageHarness.set({ tool: 'select' }))
      await page.waitForSelector('[data-frame-badges]')
      expect(await shown()).toEqual({ counts: [], nameCut: false, tags: false })
      /* a machine with no mouse, like the ones of CI, turns hover styles off */
      const mouse = await page.evaluate(() => matchMedia('(hover: hover)').matches)
      await page.hover('[data-frame-surface]')
      await expect.poll(shown).toEqual({ counts: [], nameCut: false, tags: mouse })
      await page.click('[data-frame-title]')
      await page.waitForSelector('[data-frame-id][data-selected], [data-selected] [data-frame-title]')
      expect(await page.$('[data-frame-badges]')).toBeNull()
    })

    it('keep their digits alone on a narrow frame, and still say the words', async () => {
      await review(marks)
      await page.mouse.move(5, 500)
      await look({ ...ROOMY, zoom: 0.24 })
      expect(await shown()).toMatchObject({ counts: ['2 fixes', '1 idea'], nameCut: false })
      await look({ ...ROOMY, zoom: 0.22 })
      expect(await shown()).toMatchObject({ counts: ['2', '1'], nameCut: false })
      const words = await page.$eval('[data-frame-note-counts]', (row) => [
        row.getAttribute('title'),
        row.querySelector(':scope > :not([aria-hidden])')?.textContent,
      ])
      expect(words).toEqual(['2 fixes 1 idea', '2 fixes, 1 idea'])
    })

    it('fold long words sooner, so they do not eat the name', async () => {
      const more = Array.from({ length: 24 }, (_, i): MarkAt => {
        const idea = i % 2 === 1
        return { id: `k${i}`, x: idea ? 700 : 100, y: 10 + i * 25, intent: idea ? 'idea' : 'fix' }
      })
      await review([...marks, ...more, { id: 'z', x: 700, y: 600, intent: 'keep' }])
      await look({ ...ROOMY, zoom: 0.32 })
      expect(await shown()).toMatchObject({ counts: ['14 fixes', '1 keep', '13 ideas'], nameCut: false })
      await look({ ...ROOMY, zoom: 0.28 })
      expect(await shown()).toMatchObject({ counts: ['14', '1', '13'], nameCut: false })
    })

    it('outlast the name on a very narrow frame, each one whole', async () => {
      await review(marks, [{ ...FRAME, name: 'Landing page, the hero' }])
      await look({ ...ROOMY, zoom: 0.1 })
      expect(await shown()).toMatchObject({ counts: ['2', '1'], nameCut: true })
      await look({ ...ROOMY, zoom: 0.03 })
      expect(await shown()).toMatchObject({ counts: ['2'], nameCut: true })
    })
  })

  it('signs a note with a first name and a short time, and says both in full', async () => {
    const at = Date.now() - 90 * 60_000
    await review([{ id: 'a', x: 100, y: 200, over: { from: 'Alex Martin', at } }])
    const meta = await page.$eval('[data-mark-note-meta]', (el) => [
      el.textContent,
      el.getAttribute('aria-hidden'),
      el.previousElementSibling?.textContent,
      el.parentElement?.title,
    ])
    expect(meta).toEqual(['Alex · 1h', 'true', 'Alex Martin · 1h ago', 'Alex Martin · 1h ago'])
  })
})
