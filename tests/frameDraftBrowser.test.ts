import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, prepareCanvasPage, showCanvasPage } from './canvasPageFixture'
import type { Run } from '../shared/runs'
import type { AgentTask, Frame, Presence } from '../shared/types'

/* A frame an agent draws, on the real canvas page: its ring and glow, the
   sketch of an empty one, the placeholder of an agent that has none yet, and
   the agent standing beside its frame. */

const DESIGN = '<!doctype html><html><body><h1>Pricing</h1></body></html>'

const frame = (id: string, column: number, html = DESIGN): Frame => ({
  ...canvasFrame({ id, name: id, x: column * 1600, y: 0, width: 1440, height: 900 }),
  html,
})

interface Work {
  runs: Run[]
  presences: Record<string, Presence>
  tasks: AgentTask[]
  pendingFrames: Record<string, Record<string, 'created' | 'changed'>>
}

/** One agent with a card: at work on `on`, or on no frame yet. */
function atWork(agent: string, on?: string, patch: Partial<Run> = {}): Work {
  const id = `run-${agent}`
  const card = {
    id: `card-${agent}`,
    agentName: agent,
    color: '#000',
    status: 'Pricing',
    startedAt: 1,
    queuedBy: 'Ann',
  }
  const run: Run = {
    id,
    canvasId: 'c',
    taskId: card.id,
    kind: 'chat',
    agent,
    owner: { name: 'Ann' },
    state: 'running',
    title: 'Pricing',
    frameIds: on ? [on] : [],
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
    createdAt: 1,
    progress: { index: 3, total: 5, label: 'Tiers' },
    ...patch,
  }
  const presence: Presence = {
    clientId: `agent:${agent}`,
    name: agent,
    color: '#000',
    kind: 'agent',
    status: 'Reading the brief',
    activeFrameId: on ?? null,
  }
  return {
    runs: [run],
    presences: { [presence.clientId]: presence },
    tasks: [card],
    pendingFrames: on ? { [id]: { [on]: 'created' } } : {},
  }
}

const together = (...all: Work[]): Work => ({
  runs: all.flatMap((work) => work.runs),
  presences: Object.assign({}, ...all.map((work) => work.presences)) as Work['presences'],
  tasks: all.flatMap((work) => work.tasks),
  pendingFrames: Object.assign({}, ...all.map((work) => work.pendingFrames)) as Work['pendingFrames'],
})

describe.skipIf(!findBrowserPath())('a frame an agent draws', { timeout: 60_000 }, () => {
  const pages = pagePerTest()
  const errors: string[] = []
  let page: Page

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', (error) => errors.push(String(error)))
    await page.setViewport({ width: 1440, height: 900 })
    await prepareCanvasPage(page)
  }, 60_000)

  afterAll(() => {
    expect(errors).toEqual([])
  })

  const open = async (frames: Frame[], work: Work, zoom = 0.25) => {
    await showCanvasPage(page, frames)
    await hear({ ...work, viewport: { x: 40, y: 200, zoom } })
  }

  /** Set the state, and wait for the browser to have drawn it. */
  const hear = (state: object) =>
    page.evaluate(async (state) => {
      window.canvasPageHarness.set(state)
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, state)

  /** What of the look is on the canvas now. */
  const seen = () =>
    page.evaluate(() => {
      const count = (selector: string) => document.querySelectorAll(selector).length
      return {
        edges: count('[data-drafting-edge]'),
        sketches: count('[data-draft-sketch]'),
        placeholders: count('[data-ghost-frame]'),
        agents: [...document.querySelectorAll('[data-cursor=agent]')].map((el) => el.textContent),
      }
    })

  const NOTHING = { edges: 0, sketches: 0, placeholders: 0, agents: [] }

  it('has a ring of one screen pixel and the same glow at every zoom, until the run is over', async () => {
    const work = atWork('Diazo', 'pricing', { state: 'running' })
    await open([frame('pricing', 0), frame('by-hand', 1, '')], work)
    /* its design is there, so no sketch; the empty frame a person made keeps its own look */
    expect(await seen()).toEqual({ ...NOTHING, edges: 1, agents: ['Diazo'] })
    for (const zoom of [0.1, 0.25, 0.6, 1]) {
      await hear({ viewport: { x: 40, y: 200, zoom } })
      const px = await page.$eval('[data-drafting-edge]', (el) => {
        const lengths = (css: string) => (css.match(/-?[\d.]+px/g) ?? []).map(parseFloat)
        const beam = getComputedStyle(el, '::before')
        /* the utility's own empty layers (a ring, an inset) come before the two drawn ones */
        const shadows = lengths(getComputedStyle(el).boxShadow.replaceAll('rgba(0, 0, 0, 0) 0px 0px 0px 0px', ''))
        return [...shadows, parseFloat(beam.paddingTop), parseFloat(beam.top)]
      })
      /* offsets, blur and spread of the ring, then of the glow, then the beam */
      const onScreen = px.map((length) => Math.round(length * zoom * 10) / 10 + 0)
      expect(onScreen, `at ${zoom}`).toEqual([0, 0, 0, 1, 0, 0, 40, -8, 1, -1])
    }
    await hear({ runs: [{ ...work.runs[0]!, state: 'needs_review' }] })
    expect(await seen()).toEqual(NOTHING)
  })

  it('stands beside the frame, a jellyfish in a small tile and a name', async () => {
    await open([frame('pricing', 0)], atWork('Diazo', 'pricing'))
    const at = await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
      const edge = box('[data-drafting-edge]')
      const tile = box('[data-cursor=agent] [data-slot=jelly-glyph]')
      const name = box('[data-cursor=agent] span:last-child')
      return { gap: tile.left - edge.right, tile: [tile.width, tile.height], name: name.left - tile.right }
    })
    expect(at.gap).toBeCloseTo(5, 0)
    expect(at.tile.map(Math.round)).toEqual([20, 20])
    expect(at.name).toBeCloseTo(4, 0)
  })

  it('has a placeholder first, which yields to the real frame, which is sketched until its design arrives', async () => {
    await open([frame('landing', 0)], atWork('Diazo'))
    expect(await seen()).toEqual({ ...NOTHING, edges: 1, sketches: 1, placeholders: 1 })
    const label = await page.$eval('[data-ghost-frame]', (el) => el.querySelector('.sr-only')?.textContent)
    expect(label).toBe('drafting, 3 of 5')
    expect(await page.$eval('[data-ghost-frame]', (el) => el.textContent)).toContain('Diazo')

    const work = atWork('Diazo', 'pricing')
    const canvas = (html: string) => ({
      canvas: { id: 'c', name: 'Canvas', frames: [frame('landing', 0), frame('pricing', 1, html)], role: 'edit' },
    })
    await hear({ ...canvas(''), ...work })
    expect(await seen()).toEqual({ ...NOTHING, edges: 1, sketches: 1, agents: ['Diazo'] })
    await hear(canvas(DESIGN))
    expect(await seen()).toEqual({ ...NOTHING, edges: 1, agents: ['Diazo'] })
  })

  it('swims in one sketch at a time, the first on screen, whatever number of agents is at work', async () => {
    const names = ['Ada', 'Bo', 'Cy']
    const work = (busy: string[]) => together(...busy.map((name) => atWork(name, name)))
    await open(
      names.map((name, i) => frame(name, i, '')),
      work(names),
    )
    const states = () =>
      page.$$eval('[data-jelly=sketch]', (all) => all.map((el) => (el as HTMLElement).dataset.jellyState))
    await expect.poll(states).toEqual(['running', 'paused', 'paused'])
    /* the first one's design arrives */
    const frames = names.map((name, i) => frame(name, i, i === 0 ? DESIGN : ''))
    await hear({ canvas: { id: 'c', name: 'Canvas', frames, role: 'edit' } })
    await expect.poll(states).toEqual(['running', 'paused'])
    /* the second one leaves the screen */
    await hear({ viewport: { x: -3300 * 0.25, y: 200, zoom: 0.25 } })
    await expect.poll(states).toEqual(['paused', 'running'])
  })

  it('holds still under reduced motion', async () => {
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
    await open([frame('landing', 0), frame('pricing', 1, '')], together(atWork('Diazo', 'pricing'), atWork('Codex')))
    expect(await seen()).toEqual({ edges: 2, sketches: 2, placeholders: 1, agents: ['Diazo'] })
    const picture = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLCanvasElement>('[data-draft-sketch] canvas, [data-cursor=agent] canvas')].map(
          (canvas) => [canvas.dataset.jellyState, canvas.toDataURL()],
        ),
      )
    /* the glyphs are drawn once more when their font has loaded, and never again */
    await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    const before = await picture()
    expect(before.map(([state]) => state)).toEqual(['still', 'still', 'still'])
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)))
    expect(await picture()).toEqual(before)
    const beam = await page.$eval('[data-drafting-edge]', (el) => getComputedStyle(el, '::before').animationName)
    expect(beam).toBe('none')
  })
})
