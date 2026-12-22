import { describe, expect, it } from 'vitest'
import {
  NOTE_EDGE,
  NOTE_GAP,
  NOTE_HEIGHT,
  NOTE_RISE,
  NOTE_WIDTH,
  frameSpan,
  layoutNotes,
  type NoteCamera,
  type NoteColumn,
  type NoteFrame,
  type PlacedMark,
} from '../src/lib/noteColumns'

const FRAME: NoteFrame = { id: 'f', x: 0, y: 0, width: 1000, height: 800 }
/* the frame in the middle of a window with 400px on each side */
const CAMERA: NoteCamera = { x: 400, zoom: 1, left: 0, right: 1800 }
const REACH = NOTE_EDGE + NOTE_WIDTH

function mark(id: string, x: number, y: number, frameId: string | undefined = 'f', width = 100): PlacedMark {
  return { id, x, y, box: { x, y, width, height: 60 }, ...(frameId ? { frameId } : {}) }
}

/** Each note's place: "a:left b:beside". */
const places = (columns: NoteColumn[]) =>
  columns
    .flatMap((c) => c.notes.map((n) => `${n.id}:${c.place}`))
    .sort()
    .join(' ')

function lay(marks: PlacedMark[], options: Partial<Parameters<typeof layoutNotes>[0]> = {}) {
  return layoutNotes({ marks, frames: [FRAME], camera: CAMERA, ...options })
}

describe('layoutNotes', () => {
  it('puts a note on the side of the frame its mark is on, by the middle of the ink', () => {
    expect(places(lay([mark('a', 100, 100), mark('b', 800, 100)]))).toBe('a:left b:right')
    /* its corner is on the left half, most of it on the right one */
    expect(places(lay([mark('wide', 450, 100, 'f', 400)]))).toBe('wide:right')
  })

  it('starts a column at its first mark and keeps the order of their heights', () => {
    const [column] = lay([mark('low', 100, 500), mark('high', 100, 100), mark('mid', 200, 300)])
    expect(column).toMatchObject({ place: 'left', x: 0, y: 100 })
    expect(column!.notes).toEqual([
      { id: 'high', drop: 0, shift: 0 },
      { id: 'mid', drop: 200, shift: 0 },
      { id: 'low', drop: 200, shift: 0 },
    ])
  })

  it('leaves a note beside its mark on no frame, on a hidden one, or on one that moved away', () => {
    expect(places(lay([mark('a', 1200, 100, '')]))).toBe('a:beside')
    expect(places(lay([mark('a', 100, 100)], { frames: [{ ...FRAME, hidden: true }] }))).toBe('a:beside')
    expect(places(lay([mark('a', 100, 100)], { frames: [{ ...FRAME, y: 3000 }] }))).toBe('a:beside')
  })

  describe('the room in the window', () => {
    const at = (x: number, right = 1800) => ({ camera: { ...CAMERA, x, right } })

    it('needs the note and its gap between the frame and the edge', () => {
      expect(places(lay([mark('a', 100, 100)], at(REACH + 40)))).toBe('a:left')
      expect(places(lay([mark('a', 100, 100)], at(REACH - 1)))).toBe('a:beside')
      expect(places(lay([mark('b', 800, 100)], at(400, 1400 + REACH - 1)))).toBe('b:beside')
    })

    it('counts from the end of an open panel', () => {
      expect(places(lay([mark('a', 100, 100)], { camera: { ...CAMERA, left: 260 } }))).toBe('a:beside')
    })

    it('does not go back and forth around the limit', () => {
      const marks = [mark('a', 100, 100)]
      const inMargin = lay(marks)
      /* kept while it fits, dropped once it does not */
      const kept = lay(marks, { ...at(REACH), before: inMargin })
      expect(places(kept)).toBe('a:left')
      const dropped = lay(marks, { ...at(REACH - 1), before: kept })
      expect(places(dropped)).toBe('a:beside')
      /* the same spot no longer brings it back: that takes some more room */
      expect(places(lay(marks, { ...at(REACH), before: dropped }))).toBe('a:beside')
      expect(places(lay(marks, { ...at(REACH + 40), before: dropped }))).toBe('a:left')
    })

    it('places a mark out of sight as a view centred on its frame would', () => {
      expect(places(lay([mark('a', 100, 100)], at(-5000)))).toBe('a:left')
      expect(places(lay([mark('a', 100, 100)], at(-5000, 1200)))).toBe('a:beside')
    })
  })

  describe('a frame next door', () => {
    const next = (over: Partial<NoteFrame>): NoteFrame => ({
      id: 'n',
      x: 1064,
      y: 0,
      width: 1000,
      height: 800,
      ...over,
    })
    const right = mark('b', 800, 300)

    it('takes the margin only when the note would cover its design', () => {
      expect(places(lay([right], { frames: [FRAME, next({})] }))).toBe('b:beside')
      expect(places(lay([right], { frames: [FRAME, next({ x: 1300 })] }))).toBe('b:right')
      /* right beside it, but lower than the note ends */
      const end = 300 - NOTE_RISE + NOTE_HEIGHT
      expect(places(lay([right], { frames: [FRAME, next({ y: end })] }))).toBe('b:right')
      expect(places(lay([right], { frames: [FRAME, next({ y: end - 1 })] }))).toBe('b:beside')
      expect(places(lay([right], { frames: [FRAME, next({ hidden: true })] }))).toBe('b:right')
    })

    it('goes by the height the note really has', () => {
      const frames = [FRAME, next({ y: 300 - NOTE_RISE + 62 })]
      expect(places(lay([right], { frames }))).toBe('b:beside')
      expect(places(lay([right], { frames, heights: new Map([['b', 62]]) }))).toBe('b:right')
    })

    it('counts a note pushed down by the one above it where it ends up', () => {
      const frames = [FRAME, next({ y: 420 })]
      expect(places(lay([right], { frames }))).toBe('b:right')
      expect(places(lay([mark('a', 800, 295), right], { frames }))).toBe('a:right b:beside')
    })

    it('never puts the notes of two frames on one another', () => {
      const frames = [FRAME, next({ x: 1400 })]
      const facing = [mark('a', 800, 100), mark('b', 1450, 120, 'n')]
      expect(places(lay(facing, { frames }))).toBe('a:right b:beside')
      expect(places(lay([facing[0]!, mark('b', 1450, 400, 'n')], { frames }))).toBe('a:right b:left')
    })

    it('scales the room with the zoom', () => {
      const frames = [FRAME, next({ x: 1400 })]
      expect(places(lay([right], { frames }))).toBe('b:right')
      expect(places(lay([right], { frames, camera: { ...CAMERA, zoom: 0.5 } }))).toBe('b:beside')
    })
  })

  describe('beside the marks', () => {
    const tight = { camera: { ...CAMERA, x: 0, right: 1000 } }

    it('stacks the notes that would cover one another, and only those', () => {
      const columns = lay([mark('a', 100, 100), mark('b', 200, 100), mark('c', 700, 100)], tight)
      expect(columns.map((c) => c.notes.map((n) => n.id))).toEqual([['a', 'b'], ['c']])
      expect(columns[0]!.notes[1]).toEqual({ id: 'b', drop: 0, shift: 100 })
    })
  })

  describe('a turned frame', () => {
    const turned = (rotation: number) => ({ ...FRAME, rotation })

    it('keeps each note at the edge the frame has at its height', () => {
      /* turned by 45 degrees the box around the frame is far from its sides */
      const frame = turned(45)
      const top = 60
      const columns = lay([mark('a', 300, top)], { frames: [frame], camera: { ...CAMERA, x: 800, right: 3000 } })
      expect(columns[0]!.place).toBe('left')
      const down = { from: top - NOTE_RISE, to: top - NOTE_RISE + NOTE_HEIGHT }
      expect(columns[0]!.x).toBeCloseTo(frameSpan(frame, down)!.from)
      /* the box starts at -136 */
      expect(columns[0]!.x).toBeCloseTo(50.4, 0)
    })

    it('covers the box it takes at a quarter turn', () => {
      expect(frameSpan(turned(90), { from: 0, to: 10 })).toMatchObject({
        from: expect.closeTo(100),
        to: expect.closeTo(900),
      })
      /* its bottom is now 900 down, not 800 */
      expect(frameSpan(turned(90), { from: 850, to: 890 })).not.toBeNull()
      expect(frameSpan(turned(90), { from: 901, to: 950 })).toBeNull()
    })
  })

  it('stacks as the browser will: under the note above, a gap apart', () => {
    /* twenty marks at one height: the last one's place is past nineteen notes,
       where a frame waits, and the ones before it are clear of it */
    const marks = Array.from({ length: 20 }, (_, i) => mark(`m${String(i).padStart(2, '0')}`, 100, 100))
    const last = 100 - NOTE_RISE + 19 * (NOTE_HEIGHT + NOTE_GAP)
    const below: NoteFrame = { id: 'n', x: -300, y: last + 1, width: 280, height: 50 }
    const columns = lay(marks, { frames: [FRAME, below] })
    expect(columns.find((c) => c.place === 'left')!.notes).toHaveLength(19)
    expect(columns.find((c) => c.place === 'beside')!.notes.map((n) => n.id)).toEqual(['m19'])
  })
})
