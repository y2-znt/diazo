import { useCallback, useEffect, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import type { MarkComment } from '../../shared/reviewInk'
import { useNoteCamera } from '../hooks/use-note-camera'
import {
  NOTE_BESIDE,
  NOTE_EDGE,
  NOTE_GAP,
  NOTE_RISE,
  NOTE_WIDTH,
  layoutNotes,
  type NoteColumn,
  type NoteLayoutInput,
  type NotePlace,
  type PlacedMark,
} from '../lib/noteColumns'
import { useStore } from '../lib/store'
import { cn } from '../lib/utils'

/* from the column's line to the note (screen px) */
const OFFSET: Record<NotePlace, { left: number; top: number }> = {
  left: { left: -(NOTE_EDGE + NOTE_WIDTH), top: -NOTE_RISE },
  right: { left: NOTE_EDGE, top: -NOTE_RISE },
  beside: { left: NOTE_BESIDE.x, top: NOTE_BESIDE.y },
}

/** A length of the world in a column's px, which keep their screen size. */
const zoomed = (world: number, px = 0) => `calc(${world}px * var(--zoom, 1) + ${px}px)`

/**
 * Review notes in the margins of their frames (noteColumns.ts says which goes
 * where). A column is one flow the browser stacks by itself: each note is a
 * float that clears the ones before it, after a spacer as tall as the way down
 * from the mark above. So a note is level with its mark, or just under the
 * note above it when that one runs past, at every zoom and with no script.
 */
export function NoteColumns({
  marks,
  openId,
  stage,
  children,
}: {
  /** the marks whose notes show; the same array until one of them changes */
  marks: readonly MarkComment[]
  /** the note being read or written */
  openId: string | undefined
  stage: RefObject<HTMLElement | null>
  children: (mark: MarkComment) => ReactNode
}) {
  const [heights, measure] = useNoteHeights()
  const columns = useNoteLayout(marks, heights, stage)
  const byId = new Map(marks.map((m) => [m.id, m]))
  return columns.map((column) => {
    const holdsOpen = column.notes.some((n) => n.id === openId)
    return (
      <div
        /* the open note's column keeps one key wherever the note goes, so what
           is being typed is never remounted */
        key={holdsOpen ? 'open' : column.key}
        data-note-column={column.place}
        className={cn(
          'absolute size-0 origin-top-left [contain:layout] [transform:scale(calc(1/var(--zoom,1)))]',
          holdsOpen && 'z-10',
        )}
        style={{ left: column.x, top: column.y }}
      >
        {column.notes.flatMap(({ id, drop, shift }) => {
          const mark = byId.get(id)
          if (!mark) return []
          const { left, top } = OFFSET[column.place]
          return [
            <div key={`level-${id}`} aria-hidden style={{ height: zoomed(drop) }} />,
            <div
              key={id}
              ref={measure}
              data-mark-note={id}
              className={cn('relative float-left clear-left', id === openId && 'z-10')}
              style={noteStyle(zoomed(shift, left), top)}
            >
              {children(mark)}
            </div>,
          ]
        })}
      </div>
    )
  })
}

/* the note takes no width in the flow, only height: its place across is its own */
function noteStyle(left: string, top: number): CSSProperties {
  return { left, top, width: NOTE_WIDTH, marginRight: -NOTE_WIDTH, marginBottom: NOTE_GAP }
}

/** The columns for the camera at rest, worked out again when a mark, a frame
 *  or a note's height changes, from the ones in place. */
function useNoteLayout(
  marks: readonly MarkComment[],
  heights: ReadonlyMap<string, number>,
  stage: RefObject<HTMLElement | null>,
): NoteColumn[] {
  const frames = useStore((s) => s.canvas?.frames)
  const camera = useNoteCamera(stage)
  const [laid, setLaid] = useState(() => ({ marks, frames, camera, heights, columns: layout(null) }))
  function layout(before: NoteColumn[] | null): NoteColumn[] {
    const input: NoteLayoutInput = { marks: marks.map(placedMark), frames: frames ?? [], camera, heights }
    return layoutNotes(before ? { ...input, before } : input)
  }
  if (laid.marks === marks && laid.frames === frames && laid.camera === camera && laid.heights === heights)
    return laid.columns
  const columns = layout(laid.columns)
  setLaid({ marks, frames, camera, heights, columns })
  return columns
}

function placedMark(mark: MarkComment): PlacedMark {
  return {
    id: mark.id,
    x: mark.x ?? mark.ink.bbox.x,
    y: mark.y ?? mark.ink.bbox.y,
    box: mark.ink.bbox,
    ...(mark.ink.frameId ? { frameId: mark.ink.frameId } : {}),
  }
}

/** The notes' heights as the browser reports them, and the ref that has one measured. */
function useNoteHeights() {
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [observer] = useState(
    () =>
      new ResizeObserver((entries) => {
        const measured = entries.flatMap(({ target, borderBoxSize: [box] }): [string, number][] => {
          const id = target.getAttribute('data-mark-note')
          /* against its width, so the unit is the note's own px whatever the world's zoom */
          return id && box?.inlineSize ? [[id, Math.round((box.blockSize / box.inlineSize) * NOTE_WIDTH)]] : []
        })
        setHeights((known) =>
          measured.every(([id, height]) => known.get(id) === height) ? known : new Map([...known, ...measured]),
        )
      }),
  )
  useEffect(() => () => observer.disconnect(), [observer])
  const measure = useCallback(
    (el: HTMLElement | null) => {
      if (!el) return
      observer.observe(el)
      return () => observer.unobserve(el)
    },
    [observer],
  )
  return [heights, measure] as const
}
