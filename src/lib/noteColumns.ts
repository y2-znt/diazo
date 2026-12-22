import { frameWorldPoint, type TurnedRect } from '../../shared/frameRotation'
import type { InkBox } from '../../shared/reviewInk'

/**
 * Where a review's notes sit on the canvas. A note goes in the margin beside
 * its frame, on the side its mark is on and level with it; where the margin
 * cannot take it, it stays beside its mark.
 *
 * This decides the place of each note and hands back columns. How far down a
 * note really is, the browser works out alone (NoteColumns.tsx): in a column a
 * note is at its own level, or under the one above it. The rule here follows
 * the same arithmetic, to know what a note would cover.
 */

/* a note keeps its screen size at every zoom, so these are screen px */
export const NOTE_WIDTH = 236
/** from the frame's edge to the note */
export const NOTE_EDGE = 16
/** between two notes of one column */
export const NOTE_GAP = 8
/** a margin note starts this far above its mark's corner, so its first line faces the badge */
export const NOTE_RISE = 21.5
/** a note beside its mark starts here, from the mark's corner */
export const NOTE_BESIDE = { x: 16, y: 12 }
/** a note not measured yet: its heading and three lines */
export const NOTE_HEIGHT = 104
/** how much more room a note asks for to go back to the margin than to stay in it */
export const NOTE_SLACK = 24

export type NotePlace = 'left' | 'right' | 'beside'

export interface PlacedMark {
  id: string
  /** the mark's corner, where its badge sits (world px) */
  x: number
  y: number
  /** its ink's bounds (world px) */
  box: InkBox
  /** the frame it was drawn over */
  frameId?: string
}

export type NoteFrame = TurnedRect & { id: string; hidden?: boolean }

/** The camera at rest, and the part of the stage no panel covers (stage px). */
export interface NoteCamera {
  x: number
  zoom: number
  left: number
  right: number
}

export interface ColumnNote {
  id: string
  /** its level under the one of the note above it, the column's own for the first (world px) */
  drop: number
  /** how far it is across from the column (world px) */
  shift: number
}

/** Notes stacked in one flow, from the point (`x`, `y`) of the world. */
export interface NoteColumn {
  key: string
  place: NotePlace
  x: number
  y: number
  notes: ColumnNote[]
}

export interface NoteLayoutInput {
  marks: readonly PlacedMark[]
  frames: readonly NoteFrame[]
  camera: NoteCamera
  /** the notes' heights, as far as they are measured (screen px) */
  heights?: ReadonlyMap<string, number>
  /** the layout in place: a note stays in the margin more easily than it returns to it */
  before?: readonly NoteColumn[]
}

interface Span {
  from: number
  to: number
}

/** What a margin note covers (world px). */
interface Rect {
  across: Span
  down: Span
}

const overlaps = (a: Span, b: Span) => a.from < b.to && b.from < a.to

/** The part of the world's width a frame, turned or not, covers between two heights. */
export function frameSpan(frame: TurnedRect, band: Span): Span | null {
  if (!frame.rotation) {
    return overlaps(band, { from: frame.y, to: frame.y + frame.height })
      ? { from: frame.x, to: frame.x + frame.width }
      : null
  }
  const corners = frameCorners(frame)
  if (!overlaps(band, spanOf(corners.map((c) => c.y)))) return null
  const across: number[] = []
  corners.forEach((a, i) => {
    const b = corners[(i + 1) % corners.length]!
    if (a.y >= band.from && a.y <= band.to) across.push(a.x)
    for (const y of [band.from, band.to]) {
      if ((a.y - y) * (b.y - y) < 0) across.push(a.x + ((b.x - a.x) * (y - a.y)) / (b.y - a.y))
    }
  })
  return spanOf(across)
}

function frameCorners(frame: TurnedRect) {
  const { width, height } = frame
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ].map((corner) => frameWorldPoint(corner, frame))
}

function spanOf(values: readonly number[]): Span {
  return { from: Math.min(...values), to: Math.max(...values) }
}

/** The frame a mark is on: the one it was drawn over, while the ink still touches it. */
function frameUnder(mark: PlacedMark, frames: readonly NoteFrame[]): NoteFrame | undefined {
  const frame = frames.find((f) => f.id === mark.frameId)
  if (!frame) return undefined
  /* a pixel all round, so a flat stroke has a height to meet the frame with */
  const { x, y, width, height } = mark.box
  const span = frameSpan(frame, { from: y - 1, to: y + height + 1 })
  return span && overlaps(span, { from: x - 1, to: x + width + 1 }) ? frame : undefined
}

/** The room between the frame's edge and the end of the open stage, in screen
 *  px. A mark out of sight gets what a view centred on its frame would leave,
 *  so a pan that brings it in finds its note already in place. */
function windowRoom(side: 'left' | 'right', mark: PlacedMark, frame: Span, camera: NoteCamera): number {
  const onScreen = (x: number) => x * camera.zoom + camera.x
  const badge = onScreen(mark.x)
  if (badge < camera.left || badge > camera.right)
    return (camera.right - camera.left - (frame.to - frame.from) * camera.zoom) / 2
  return side === 'left' ? onScreen(frame.from) - camera.left : camera.right - onScreen(frame.to)
}

/** A margin column being filled: where its last note is level with, and where it ends. */
interface OpenColumn {
  column: NoteColumn
  level: number
  bottom: number
}

export function layoutNotes({ marks, frames, camera, heights, before = [] }: NoteLayoutInput): NoteColumn[] {
  const { zoom } = camera
  const world = (px: number) => px / zoom
  const shown = frames.filter((f) => !f.hidden)
  const settled = new Set(before.flatMap((c) => (c.place === 'beside' ? [] : c.notes.map((n) => n.id))))
  const open = new Map<string, OpenColumn>()
  const taken: Rect[] = []
  const beside: PlacedMark[] = []

  /** The note's place in the margin, or null when something is in its way. */
  function marginSpot(mark: PlacedMark, frame: NoteFrame, place: 'left' | 'right', above?: OpenColumn) {
    const top = Math.max(mark.y - world(NOTE_RISE), above ? above.bottom + world(NOTE_GAP) : -Infinity)
    const down = { from: top, to: top + world(heights?.get(mark.id) ?? NOTE_HEIGHT) }
    /* a note pushed past the end of a turned frame keeps clear of all of it */
    const edges = frameSpan(frame, down) ?? spanOf(frameCorners(frame).map((c) => c.x))
    const edge = place === 'left' ? edges.from : edges.to
    const needed = NOTE_EDGE + NOTE_WIDTH + (settled.has(mark.id) ? 0 : NOTE_SLACK)
    if (windowRoom(place, mark, edges, camera) < needed) return null
    const across =
      place === 'left'
        ? { from: edge - world(needed), to: edge - world(NOTE_EDGE) }
        : { from: edge + world(NOTE_EDGE), to: edge + world(needed) }
    if (taken.some((note) => overlaps(note.down, down) && overlaps(note.across, across))) return null
    const covers = (other: NoteFrame) => {
      const design = frameSpan(other, down)
      return !!design && overlaps(design, across)
    }
    if (shown.some((other) => other !== frame && covers(other))) return null
    return { edge, across, down }
  }

  for (const mark of [...marks].sort((a, b) => a.y - b.y)) {
    const frame = frameUnder(mark, shown)
    const place = frame && mark.box.x + mark.box.width / 2 > frame.x + frame.width / 2 ? 'right' : 'left'
    const key = `${frame?.id}:${place}`
    const above = open.get(key)
    const spot = frame && marginSpot(mark, frame, place, above)
    if (!spot) {
      beside.push(mark)
      continue
    }
    taken.push(spot)
    const column = above?.column ?? { key, place, x: spot.edge, y: mark.y, notes: [] }
    column.notes.push({ id: mark.id, drop: mark.y - (above?.level ?? mark.y), shift: spot.edge - column.x })
    open.set(key, { column, level: mark.y, bottom: spot.down.to })
  }
  return [...[...open.values()].map((c) => c.column), ...besideColumns(beside, zoom)]
}

/** The notes left beside their marks. The ones of a frame that would meet
 *  side to side share a column, so there too no note covers another. */
function besideColumns(marks: readonly PlacedMark[], zoom: number): NoteColumn[] {
  const reach = (NOTE_WIDTH + NOTE_GAP) / zoom
  const groups: PlacedMark[][] = []
  for (const mark of [...marks].sort((a, b) => a.x - b.x)) {
    const group = groups.find((g) => g[0]!.frameId === mark.frameId && mark.x - g.at(-1)!.x < reach)
    if (group) group.push(mark)
    else groups.push([mark])
  }
  return groups.map((group) => {
    const notes = group.sort((a, b) => a.y - b.y)
    const first = notes[0]!
    return {
      key: `beside:${first.id}`,
      place: 'beside',
      x: first.x,
      y: first.y,
      notes: notes.map((mark, i) => ({
        id: mark.id,
        drop: mark.y - (notes[i - 1] ?? first).y,
        shift: mark.x - first.x,
      })),
    }
  })
}
