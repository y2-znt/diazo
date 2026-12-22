import { describe, expect, it } from 'vitest'
import type { CanvasFindHit } from '../shared/canvasFind'
import {
  bySection,
  defaultFocus,
  focusOf,
  groupByFrame,
  resultRows,
  rowDomId,
  rowKey,
  unsaidKind,
} from '../src/lib/findRows'
import { summary } from './libraryFindFixtures'

const hit = (over: Partial<CanvasFindHit>): CanvasFindHit => ({
  frameId: 'f',
  pageId: 'p1',
  pageName: 'Page 1',
  frameName: 'Frame',
  where: 'text',
  n: 0,
  before: '',
  text: 'otp',
  after: '',
  ...over,
})

/* recorded from a search for "otp" on a library canvas */
const HITS: CanvasFindHit[] = [
  hit({
    frameId: 'sec',
    frameName: '§ Inputs A — Text fields & core inputs',
    where: 'text',
    before: 'codes and ',
    after: ' fields',
  }),
  hit({ frameId: 'mention', frameName: 'Settings page', where: 'text', before: 'enter the ', after: ' sent by sms' }),
  hit({
    frameId: 'sheet',
    frameName: 'cp.scb-otp — shadcnblocks · OTP (3)',
    where: 'name',
    n: -1,
    before: 'cp.scb-',
    after: '',
  }),
  hit({
    frameId: 'sheet',
    frameName: 'cp.scb-otp — shadcnblocks · OTP (3)',
    n: 0,
    before: 'cp.scb-',
    after: '-input-dark · dark',
  }),
  hit({
    frameId: 'sheet',
    frameName: 'cp.scb-otp — shadcnblocks · OTP (3)',
    n: 1,
    before: 'cp.scb-',
    after: '-input-six · six',
  }),
  hit({
    frameId: 'sheet',
    frameName: 'cp.scb-otp — shadcnblocks · OTP (3)',
    n: 2,
    before: 'cp.scb-',
    after: '-input-six · again',
  }),
  hit({
    frameId: 'card',
    frameName: 'cp.scb-otp-input-split — Split boxes',
    where: 'name',
    n: -1,
    before: 'cp.scb-',
    after: '-input-split',
  }),
]

describe('groupByFrame', () => {
  const groups = groupByFrame(HITS, 'otp')

  it('ranks the frame named for the term first, section headers last', () => {
    expect(groups.map((g) => g.frameId)).toEqual(['sheet', 'card', 'mention', 'sec'])
  })

  it('splits the frame name and lists the distinct snippets found inside, guessing no variant', () => {
    const sheet = groups[0]!
    expect(sheet).toMatchObject({ id: 'cp.scb-otp', label: 'shadcnblocks · OTP (3)', pageName: 'Page 1' })
    expect(sheet.hits).toHaveLength(4)
    expect(sheet.inside.map((x) => x.label)).toEqual([
      'cp.scb-otp-input-dark · dark',
      'cp.scb-otp-input-six · six',
      'cp.scb-otp-input-six · again',
    ])
    expect(sheet.variantCount).toBeUndefined()
  })

  it('keeps a passing mention as its snippet', () => {
    const mention = groups.find((g) => g.frameId === 'mention')!
    expect(mention.id).toBeNull()
    expect(mention.inside.map((x) => x.label)).toEqual(['enter the otp sent by sms'])
  })
})

describe('rows and focus', () => {
  const groups = groupByFrame(HITS, 'otp')

  it('lists each frame, then its variants when expanded', () => {
    const rows = resultRows(groups, new Set(['sheet']))
    expect(rows.map((r) => r.key)).toEqual([
      'sheet',
      'sheet\ncp.scb-otp-input-dark · dark',
      'sheet\ncp.scb-otp-input-six · six',
      'sheet\ncp.scb-otp-input-six · again',
      'card',
      'mention',
      'sec',
    ])
    expect(rowDomId('sheet\ncp.scb-otp-input-dark')).toBe('find-row-sheet_cp_scb-otp-input-dark')
    expect(rowKey(groups[0]!, 'x')).toBe('sheet\nx')
  })

  it('frames a text row on its snippet, a frame row on its own id or the query', () => {
    const rows = resultRows(groups, new Set(['sheet']))
    expect(focusOf(rows[1]!, 'otp')).toBe('cp.scb-otp-input-dark · dark')
    expect(focusOf(rows[0]!, 'otp')).toBe('cp.scb-otp')
    expect(
      defaultFocus(
        groups.find((g) => g.frameId === 'card')!,
        'otp',
      ),
    ).toBe('cp.scb-otp-input-split')
    expect(
      defaultFocus(
        groups.find((g) => g.frameId === 'mention')!,
        ' otp ',
      ),
    ).toBe('otp')
  })
})

describe('library items in the everywhere scope', () => {
  const lib = (id: string) =>
    hit({ canvasId: 'lib1', canvasName: 'Library', frameId: 'sheet', where: 'name', n: -1, item: summary(id) })
  const groups = groupByFrame(
    [lib('cp.a'), hit({ frameId: 'page', frameName: 'Page' }), lib('cp.b'), lib('cp.a')],
    'otp',
  )

  it('makes one insertable group per item, even when items share a sheet', () => {
    const items = groups.filter((g) => g.item)
    expect(items.map((g) => g.id)).toEqual(['cp.a', 'cp.b'])
    expect(items[0]).toMatchObject({ key: 'lib1:cp.a', libraryId: 'lib1', pageName: 'Inputs & forms' })
  })

  it('lists the canvases first, then the library items', () => {
    expect(bySection(groups).map((g) => g.id ?? g.label)).toEqual(['Page', 'cp.a', 'cp.b'])
  })
})

describe('unsaidKind', () => {
  it('names a kind only when the id does not open with it', () => {
    expect(unsaidKind({ id: 'cp.button', kind: 'cp' })).toBeNull()
    expect(unsaidKind({ id: 'button-large', kind: 'cp' })).toBe('cp')
    expect(unsaidKind({ id: 'button-large', kind: '' })).toBeNull()
  })
})
