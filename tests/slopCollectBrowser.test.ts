import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import { findBrowserPath } from '../server/screenshot'
import { SLOP_COLLECTOR_SOURCE } from '../shared/slopCollect'
import { lintSnapshot, type SlopSnapshot } from '../shared/slopRules'
import { pagePerTest } from './browser'

/* What the anti-slop lint takes for the ground of a text, in a real Chromium:
   a browser writes an opaque colour as rgb(), with no alpha to read, and
   neither a snapshot written by hand nor a fake DOM shows it. Every such
   ground once counted for none, and its text was measured against white.
   Skipped where no Chromium is installed. */

describe.skipIf(!findBrowserPath())('the contrast the anti-slop lint measures', { timeout: 30_000 }, () => {
  const pages = pagePerTest()
  let page: Page

  beforeEach(async () => {
    page = await pages.open()
  })

  /** each text the contrast rule refuses: its colour on the ground it was measured against */
  async function refused(body: string, ground = '#fff') {
    await page.setContent(
      `<!doctype html><html><body style="margin:0;background:${ground};font:16px sans-serif">${body}</body></html>`,
    )
    const snap = await page.evaluate(`${SLOP_COLLECTOR_SOURCE}\n;collectSlopSnapshot()`)
    return lintSnapshot(snap as SlopSnapshot)
      .issues.filter((issue) => issue.ruleId === 'AS-A11Y-01')
      .map(({ message, detail }) => `${message}: ${detail}`)
  }

  it('leaves light text on a dark button alone', async () => {
    expect(
      await refused('<button style="border:0;background:#0a6b3d;color:#fbfdfa"><span>Sign in</span></button>'),
    ).toEqual([])
  })

  it('finds the ground of a dark page from however deep the text sits', async () => {
    const depth = 24
    const wrapped = '<div>'.repeat(depth) + '<p style="color:#f2f4f8">Good evening</p>' + '</div>'.repeat(depth)
    expect(await refused(wrapped, '#0b0d12')).toEqual([])
  })

  it('refuses pale text, with the ratio on its own ground', async () => {
    expect(
      await refused(
        '<div style="background:#111"><p style="color:#555">On the dark card</p></div>' +
          '<div style="background:#fff"><div style="background:transparent"><p style="color:#ccc">On the light one</p></div></div>',
        '#0b0d12',
      ),
    ).toEqual([
      'p text has 2.5:1 contrast (needs 4.5:1): rgb(85, 85, 85) on rgb(17, 17, 17)',
      'p text has 1.6:1 contrast (needs 4.5:1): rgb(204, 204, 204) on rgb(255, 255, 255)',
    ])
  })

  it('says nothing of a text whose ground is a gradient, or lets what is under it through', async () => {
    expect(
      await refused(
        '<div style="background:linear-gradient(#111,#eee)"><p style="color:#999">Over a gradient</p></div>' +
          '<div style="background:rgba(255,255,255,.1)"><p style="color:#fff">Over a veil</p></div>',
        '#0b0d12',
      ),
    ).toEqual([])
  })
})
