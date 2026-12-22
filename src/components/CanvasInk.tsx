import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { useStore } from '../lib/store'
import { api } from '../lib/api'
import { authClient } from '../lib/auth'
import { gesture } from '../lib/gesture'
import { INK_COLOR, MARK_FILL } from '../lib/inkColors'
import { isTypingTarget } from '../lib/keys'
import { requestFrame } from '../lib/frameBridge'
import { resolvePointerAction } from '../lib/tools'
import { useT } from '../lib/i18n'
import { canvasPages, framePageId } from '../../shared/pages'
import { sortByStack } from '../../shared/frameStack'
import {
  GROUP_WINDOW_MS,
  MARK_COLORS,
  MARK_INTENTS,
  arrowHeadPathData,
  boxOf,
  elementTargets,
  imageRegionTarget,
  inkPathData,
  isImageElementHtml,
  isMark,
  isMarkIntent,
  joinsMark,
  markFrame,
  markNumbers,
  padBox,
  simplifyStroke,
  strokeRefs,
  strokesOnFrame,
  toLocal,
  unionBox,
  type InkBox,
  type InkElement,
  type InkFrame,
  type InkPoint,
  type InkStroke,
  type MarkColor,
  type MarkComment,
  type MarkIntent,
  type MarkTarget,
} from '../../shared/reviewInk'
import { Pressable } from './ui/pressable'
import { Textarea } from './ui/textarea'
import { Button } from './ui/button'
import { IconButton } from './ui/icon-button'
import { LinkIcon, TrashIcon } from './ui/icons'
import { Segmented, SegmentedItem } from './ui/segmented'
import { timeAgo, timeShort } from '../lib/time'
import { cn } from '../lib/utils'
import { MentionText, useMentionPicker } from './MentionPicker'
import { NoteColumns } from './NoteColumns'
import { copyCommentLink } from '../lib/commentLink'

/**
 * Review Ink on the stage: the Mark tool draws strokes in world space above
 * the frames, groups the strokes drawn close in time and space into one mark,
 * resolves what each mark is about (the elements under it, read from the
 * frame's live document; a region of a pasted image), saves it as a draft
 * mark and opens its note. Ink never writes a frame's HTML.
 */

/** A mark still being drawn: strokes waiting for the grouping window to close. */
interface Pending {
  color: MarkColor
  strokes: InkStroke[]
  bbox: InkBox
  endedAt: number
}

/* ink keeps a readable width at every zoom: 3 world px, never under 3 screen px */
const INK_WIDTH = 'max(3px, calc(3px / var(--zoom, 1)))'
/* the ink wears its intent's colour and glows a little, so it reads on a pale
   frame as well as on the ground */
const inkGlow = (color: MarkColor) =>
  `drop-shadow(0 0 calc(5px / var(--zoom, 1)) color-mix(in srgb, ${INK_COLOR[color]} 50%, transparent))`
const HEAD_SIZE = 14
const MARK_KEYS: Record<string, MarkColor> = { '1': 'red', '2': 'green', '3': 'blue' }

/** The frames of the open page, back to front, as the ink sees them. */
function pageInkFrames(): Array<InkFrame & { updatedAt: number }> {
  const s = useStore.getState()
  const canvas = s.canvas
  if (!canvas) return []
  const page = s.activePageId ?? canvasPages(canvas)[0]!.id
  return sortByStack(canvas.frames.filter((f) => framePageId(canvas, f) === page)).map((f) => ({
    id: f.id,
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    updatedAt: f.updatedAt,
    ...(f.hidden ? { hidden: true } : {}),
    ...(!f.htmlDeferred && isImageElementHtml(f.html) ? { image: true } : {}),
  }))
}

function isInkElements(value: unknown): value is InkElement[] {
  return Array.isArray(value) && value.every((el) => el && typeof el === 'object' && 'box' in el && 'tag' in el)
}

/** What a mark is about, on the frame it was drawn over. */
async function markTargets(
  strokes: InkStroke[],
  frames: InkFrame[],
): Promise<{ frameId?: string; targets: MarkTarget[] }> {
  const frame = markFrame(strokes, frames)
  if (!frame) return { targets: [] }
  const local = strokesOnFrame(strokes, frame, frames).map((s) => ({ kind: s.kind, points: toLocal(s.points, frame) }))
  if (frame.image) {
    const region = imageRegionTarget(frame.id, local, frame)
    return { frameId: frame.id, targets: region ? [region] : [] }
  }
  const area = padBox(boxOf(local.flatMap((s) => s.points)), 40)
  /* a frame drawn as a thumbnail (zoomed far out) has no document to ask: the mark keeps its box only */
  const reply = await requestFrame(frame.id, 'doop:ink-elements', { box: area })
  const elements = isInkElements(reply?.elements) ? reply.elements : []
  return { frameId: frame.id, targets: elementTargets(frame.id, local, elements) }
}

async function saveMark(pending: Pending): Promise<MarkComment | null> {
  const s = useStore.getState()
  const canvas = s.canvas
  if (!canvas) return null
  const pageId = s.activePageId ?? canvasPages(canvas)[0]!.id
  const frames = pageInkFrames()
  const { frameId, targets } = await markTargets(pending.strokes, frames)
  const mark = await api.addMark(canvas.id, {
    pageId,
    color: pending.color,
    strokes: pending.strokes,
    ...(frameId ? { frameId } : {}),
    targets,
    refs: strokeRefs(pending.strokes, frames),
  })
  useStore.getState().upsertComment(mark)
  return isMark(mark) ? mark : null
}

export function useMarkTool(stage: RefObject<HTMLDivElement | null>) {
  const [pending, renderPending] = useState<Pending | null>(null)
  const pendingRef = useRef<Pending | null>(null)
  /* marks finished and on their way to the server: still drawn meanwhile */
  const [saving, setSaving] = useState<Pending[]>([])
  const [live, setLive] = useState<{ color: MarkColor; stroke: InkStroke } | null>(null)
  const [noteFor, setNoteFor] = useState<string | null>(null)
  const timer = useRef<number | null>(null)
  const cleanup = useRef<(() => void) | null>(null)

  const setPending = useCallback((value: Pending | null) => {
    pendingRef.current = value
    renderPending(value)
  }, [])

  /* a link to a mark (?comment=) or its row in the Comments panel asks for
     it: its note opens. Consumed once open, like a comment pin's request. */
  const requestedMark = useStore((s) =>
    s.threadRequest && s.comments.some((c) => c.id === s.threadRequest?.id && isMark(c)) ? s.threadRequest : null,
  )
  const [seenMark, setSeenMark] = useState<typeof requestedMark>(null)
  if (requestedMark !== seenMark) {
    setSeenMark(requestedMark)
    if (requestedMark) setNoteFor(requestedMark.id)
  }
  useEffect(() => {
    if (requestedMark) useStore.getState().clearThreadRequest()
  }, [requestedMark])

  /** Close the open mark: save it, then open its note. */
  const flush = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
    const done = pendingRef.current
    if (!done) return
    setPending(null)
    setSaving((list) => [...list, done])
    saveMark(done)
      .then((mark) => {
        /* the note opens unless the next mark is already being drawn */
        if (mark && useStore.getState().tool === 'mark' && !pendingRef.current && !cleanup.current) setNoteFor(mark.id)
      })
      .catch((err: unknown) => console.error('[ink] the mark was not saved', err))
      .finally(() => setSaving((list) => list.filter((p) => p !== done)))
  }, [setPending])

  const discard = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
    cleanup.current?.()
    cleanup.current = null
    setLive(null)
    setPending(null)
  }, [setPending])

  useEffect(() => {
    /* leaving the tool or the page keeps what was drawn: the open mark is saved */
    const unsub = useStore.subscribe((s, prev) => {
      if (s.tool !== prev.tool || s.activePageId !== prev.activePageId || s.canvas?.id !== prev.canvas?.id) {
        flush()
        if (s.tool !== 'mark') setNoteFor(null)
      }
    })
    function onKey(e: KeyboardEvent) {
      if (useStore.getState().tool !== 'mark' || e.isComposing || isTypingTarget(e.target)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const color = MARK_KEYS[e.key]
      if (color) {
        e.preventDefault()
        useStore.getState().setMarkColor(color)
      } else if (e.key === 'Escape' && pendingRef.current) {
        /* Esc drops the strokes not yet saved; a second Esc leaves the tool */
        e.preventDefault()
        e.stopImmediatePropagation()
        discard()
      } else if (e.key === 'Enter' && pendingRef.current) {
        e.preventDefault()
        flush()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      unsub()
      window.removeEventListener('keydown', onKey, true)
      cleanup.current?.()
      if (timer.current !== null) window.clearTimeout(timer.current)
    }
  }, [discard, flush])

  function toWorld(clientX: number, clientY: number): InkPoint {
    const rect = stage.current!.getBoundingClientRect()
    const vp = useStore.getState().viewport
    return { x: (clientX - rect.left - vp.x) / vp.zoom, y: (clientY - rect.top - vp.y) / vp.zoom }
  }

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    const s = useStore.getState()
    if (s.tool !== 'mark') return
    if ((e.target as Element).closest('[data-ink-ui], [data-comment-ui], [data-ruler]')) return
    if (!e.isPrimary || gesture.pinching) return
    const action = resolvePointerAction({
      tool: 'mark',
      target: 'background',
      button: e.button,
      pointerType: e.pointerType,
      spaceHeld: s.panMode,
    })
    if (action !== 'mark') return
    e.preventDefault()
    e.stopPropagation()
    setNoteFor(null)
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
    const color = s.markColor
    const startedAt = Date.now()
    const start = toWorld(e.clientX, e.clientY)
    const points: InkPoint[] = [start]
    let arrow = e.shiftKey
    setLive({ color, stroke: { kind: arrow ? 'arrow' : 'pen', points: [start] } })
    const el = e.currentTarget
    const pointerId = e.pointerId
    el.setPointerCapture(pointerId)

    function move(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return
      if (gesture.pinching) return discard()
      const zoom = useStore.getState().viewport.zoom
      for (const sample of ev.getCoalescedEvents?.() ?? [ev]) {
        const at = toWorld(sample.clientX, sample.clientY)
        const last = points[points.length - 1]!
        if (Math.hypot(at.x - last.x, at.y - last.y) * zoom >= 1.5) points.push(at)
      }
      arrow = ev.shiftKey
      const end = points[points.length - 1]!
      setLive({ color, stroke: arrow ? { kind: 'arrow', points: [start, end] } : { kind: 'pen', points: [...points] } })
    }
    function up(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return
      cleanup.current?.()
      cleanup.current = null
      setLive(null)
      if (gesture.pinching) return
      const zoom = useStore.getState().viewport.zoom
      const end = points[points.length - 1]!
      const box = boxOf(points)
      /* a tap is not ink */
      if (Math.max(box.width, box.height) * zoom < 4) {
        if (pendingRef.current) timer.current = window.setTimeout(flush, GROUP_WINDOW_MS)
        return
      }
      const stroke: InkStroke = arrow
        ? { kind: 'arrow', points: [start, end] }
        : { kind: 'pen', points: simplifyStroke(points, 0.8 / zoom) }
      const bbox = boxOf(stroke.points)
      const open = pendingRef.current
      const now = Date.now()
      if (open && joinsMark(open, { color, bbox, startedAt }, zoom)) {
        setPending({ ...open, strokes: [...open.strokes, stroke], bbox: unionBox([open.bbox, bbox]), endedAt: now })
      } else {
        flush()
        setPending({ color, strokes: [stroke], bbox, endedAt: now })
      }
      timer.current = window.setTimeout(flush, GROUP_WINDOW_MS)
    }
    function cancelled(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return
      cleanup.current?.()
      cleanup.current = null
      setLive(null)
    }
    cleanup.current = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancelled)
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancelled)
  }

  const drafts = [...saving, ...(pending ? [pending] : [])]
  const layer = (
    <InkLayer
      stage={stage}
      drafts={drafts}
      live={live}
      noteFor={noteFor}
      onOpenNote={(id) => {
        flush()
        setNoteFor(id)
      }}
      onCloseNote={() => setNoteFor(null)}
    />
  )
  return { layer, onPointerDown }
}

function StrokePaths({ color, strokes }: { color: MarkColor; strokes: readonly InkStroke[] }) {
  return (
    <>
      {strokes.map((stroke, i) => (
        <g
          key={i}
          stroke={INK_COLOR[color]}
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{ strokeWidth: INK_WIDTH }}
        >
          <path d={inkPathData(stroke)} />
          {stroke.kind === 'arrow' && <path d={arrowHeadPathData(stroke, HEAD_SIZE)} />}
        </g>
      ))}
    </>
  )
}

/** One mark's ink in world space: an SVG over its bounds, overflowing for the stroke width. */
function InkSvg({ color, strokes }: { color: MarkColor; strokes: readonly InkStroke[] }) {
  const box = padBox(unionBox(strokes.map((s) => boxOf(s.points))), HEAD_SIZE)
  return (
    <svg
      data-ink=""
      aria-hidden
      className="pointer-events-none absolute overflow-visible"
      style={{
        left: box.x,
        top: box.y,
        width: Math.max(1, box.width),
        height: Math.max(1, box.height),
        filter: inkGlow(color),
      }}
      viewBox={`${box.x} ${box.y} ${Math.max(1, box.width)} ${Math.max(1, box.height)}`}
    >
      <StrokePaths color={color} strokes={strokes} />
    </svg>
  )
}

/* badges keep their screen size at every zoom, like comment pins */
const COUNTER_SCALE = 'origin-top-left [transform:scale(calc(1/var(--zoom,1)))]'
/* an outline, since a badge and a note have a shadow of their own, which a ring would fight */
const FOCUS_OUTLINE =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal focus-visible:outline-solid'

function InkLayer({
  stage,
  drafts,
  live,
  noteFor,
  onOpenNote,
  onCloseNote,
}: {
  stage: RefObject<HTMLElement | null>
  drafts: readonly Pending[]
  live: { color: MarkColor; stroke: InkStroke } | null
  noteFor: string | null
  onOpenNote: (id: string) => void
  onCloseNote: () => void
}) {
  const t = useT()
  const pageId = useStore((s) => (s.canvas ? (s.activePageId ?? canvasPages(s.canvas)[0]!.id) : null))
  const comments = useStore((s) => s.comments)
  const reviews = useStore((s) => s.reviews)
  const reviewing = useStore((s) => s.tool === 'mark')
  const { data: session } = authClient.useSession()
  const numbers = markNumbers(comments)
  /* outside review the canvas shows the designs alone, but for the mark whose note is open: the
     Comments panel or a link asked for it */
  const marks = useMemo(
    () =>
      comments.filter(
        (c): c is MarkComment => isMark(c) && c.pageId === pageId && !c.resolvedAt && (reviewing || c.id === noteFor),
      ),
    [comments, pageId, reviewing, noteFor],
  )
  const open = noteFor ? marks.find((m) => m.id === noteFor) : undefined
  /* in review mode every note shows, so the draft reads without opening one */
  const noted = useMemo(() => marks.filter((m) => m.id === noteFor || m.text.trim()), [marks, noteFor])
  const editable =
    !!open && open.fromUserId === session?.user.id && reviews.find((r) => r.id === open.reviewId)?.status === 'draft'
  return (
    <div data-ink-layer="" className="pointer-events-none absolute left-0 top-0 z-20">
      {marks.map((m) => (
        <InkSvg key={m.id} color={m.ink.color} strokes={m.ink.strokes} />
      ))}
      {drafts.map((p, i) => (
        <InkSvg key={`draft-${i}`} color={p.color} strokes={p.strokes} />
      ))}
      {live && <InkSvg color={live.color} strokes={[live.stroke]} />}
      {marks.map((m) => {
        const n = numbers.get(m.id) ?? 0
        return (
          <div key={`badge-${m.id}`} className={`absolute ${COUNTER_SCALE}`} style={{ left: m.x, top: m.y }}>
            <Pressable
              data-ink-ui=""
              layout="inline"
              focus="none"
              aria-label={t('ink.markBadge', { n, intent: t(INTENT_LABEL[m.intent]) })}
              onClick={() => onOpenNote(m.id)}
              className={cn(
                'pointer-events-auto -translate-x-3/4 -translate-y-3/4 justify-center rounded-pill text-caption font-semibold text-white',
                FOCUS_OUTLINE,
              )}
              style={{
                backgroundColor: MARK_FILL[m.ink.color],
                boxShadow: `0 0 0 3px color-mix(in srgb, var(--ground) 80%, transparent), 0 0 18px ${MARK_FILL[m.ink.color]}`,
                minWidth: 22,
                height: 22,
                padding: '0 6px',
              }}
            >
              {n}
            </Pressable>
          </div>
        )
      })}
      {noted.length > 0 && (
        <NoteColumns marks={noted} openId={open?.id} stage={stage}>
          {(m) =>
            m.id === open?.id ? (
              <MarkNote mark={m} n={numbers.get(m.id) ?? 0} editable={editable} onClose={onCloseNote} />
            ) : (
              <MarkNotePreview mark={m} onOpen={() => onOpenNote(m.id)} />
            )
          }
        </NoteColumns>
      )}
    </div>
  )
}

const INTENT_LABEL = { fix: 'ink.intentFix', keep: 'ink.intentKeep', idea: 'ink.intentIdea' } as const
const INTENT_DOT: Record<MarkIntent, string> = { fix: 'bg-fix', keep: 'bg-keep', idea: 'bg-idea' }
/* the note being written wears a thin ring in its colour, over the glass's own shadow */
const INTENT_RING: Record<MarkIntent, string> = {
  fix: 'shadow-[var(--shadow-glass),0_0_0_1.5px_var(--fix)]',
  keep: 'shadow-[var(--shadow-glass),0_0_0_1.5px_var(--keep)]',
  idea: 'shadow-[var(--shadow-glass),0_0_0_1.5px_var(--idea)]',
}

/** A mark's note in review mode: the intent, who and when, the words. */
function MarkNotePreview({ mark, onOpen }: { mark: MarkComment; onOpen: () => void }) {
  const t = useT()
  const meta = `${mark.from} · ${timeAgo(mark.at)}`
  return (
    <Pressable
      data-ink-ui=""
      data-mark-note-preview={mark.id}
      layout="inline"
      focus="none"
      onClick={onOpen}
      className={cn(
        'pointer-events-auto flex w-full glass flex-col items-stretch gap-1 rounded-menu px-3 py-2.5 text-left',
        FOCUS_OUTLINE,
      )}
    >
      <span className="flex items-center gap-[7px] text-label">
        <span className={cn('size-1.5 shrink-0 rounded-full', INTENT_DOT[mark.intent])} aria-hidden />
        <span className="font-medium text-ink">{t(INTENT_LABEL[mark.intent])}</span>
        <span className="ml-auto truncate font-mono text-caption text-ink-3" title={meta}>
          <span className="sr-only">{meta}</span>
          <span data-mark-note-meta="" aria-hidden>
            {mark.from.trim().split(/\s+/)[0]} · {timeShort(mark.at)}
          </span>
        </span>
      </span>
      <span className="line-clamp-3 text-copy text-ink-2">
        <MentionText text={mark.text} />
      </span>
    </Pressable>
  )
}

/** The small popover a finished mark opens: its note, typed for the agent. */
function MarkNote({
  mark,
  n,
  editable,
  onClose,
}: {
  mark: MarkComment
  n: number
  editable: boolean
  onClose: () => void
}) {
  const t = useT()
  const [note, setNote] = useState(mark.text)
  const [failed, setFailed] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const fieldRef = useRef<HTMLTextAreaElement>(null)
  /* people a note @mentions are told when the review is sent */
  const mentions = useMentionPicker({ value: note, onChange: setNote, fieldRef })

  const save = useCallback(() => {
    if (!editable || note.trim() === mark.text.trim()) return Promise.resolve(true)
    return api
      .updateMark(mark.id, { note })
      .then((next) => {
        useStore.getState().upsertComment(next)
        return true
      })
      .catch(() => {
        setFailed(true)
        return false
      })
  }, [editable, mark.id, mark.text, note])

  /* a press anywhere else, or Esc, closes the note; what was typed is kept */
  useEffect(() => {
    function onPress(e: PointerEvent) {
      if (root.current?.contains(e.target as Node)) return
      void save()
      onClose()
    }
    window.addEventListener('pointerdown', onPress, true)
    return () => window.removeEventListener('pointerdown', onPress, true)
  }, [onClose, save])

  function setIntent(intent: MarkIntent) {
    setFailed(false)
    api
      .updateMark(mark.id, { intent })
      .then((next) => useStore.getState().upsertComment(next))
      .catch(() => setFailed(true))
  }

  function remove() {
    setFailed(false)
    api.deleteMark(mark.id).then(onClose, () => setFailed(true))
  }

  const intentLabel = t(INTENT_LABEL[mark.intent])
  return (
    <div
      ref={root}
      data-ink-ui=""
      data-mark-note-open={mark.id}
      className={cn('glass pointer-events-auto flex flex-col gap-2 rounded-menu p-2.5', INTENT_RING[mark.intent])}
    >
      <div className="flex items-center gap-2 text-label font-medium text-ink">
        <span
          className="inline-flex h-5 min-w-5 items-center justify-center rounded-pill px-1.5 text-caption font-semibold text-white"
          style={{ backgroundColor: MARK_FILL[mark.ink.color] }}
        >
          {n}
        </span>
        <span className="truncate">{t('ink.markLabel', { n })}</span>
        {!editable && <span className="ml-auto text-caption text-ink-3">{intentLabel}</span>}
        <IconButton
          size="sm"
          className={editable ? 'ml-auto' : undefined}
          aria-label={t('stage.copyCommentLink')}
          title={t('stage.copyCommentLink')}
          onClick={() => void copyCommentLink(mark)}
        >
          <LinkIcon size="rail" />
        </IconButton>
        {editable && (
          <IconButton size="sm" variant="danger" aria-label={t('ink.deleteMark', { n })} onClick={remove}>
            <TrashIcon />
          </IconButton>
        )}
      </div>
      {editable ? (
        <>
          <Segmented
            aria-label={t('ink.intentLabel')}
            value={mark.intent}
            onValueChange={(value) => isMarkIntent(value) && value !== mark.intent && setIntent(value)}
          >
            {MARK_INTENTS.map((intent) => (
              <SegmentedItem key={intent} value={intent} className="flex-1">
                {t(INTENT_LABEL[intent])}
              </SegmentedItem>
            ))}
          </Segmented>
          <div className="relative">
            <Textarea
              ref={fieldRef}
              autoFocus
              rows={2}
              aria-label={t('ink.noteLabel', { n })}
              placeholder={t('ink.notePlaceholder')}
              value={note}
              onChange={(e) => {
                setNote(e.target.value)
                mentions.onCaret(e)
              }}
              {...mentions.fieldProps}
              onKeyDown={(e) => {
                if (mentions.onKeyDown(e)) return
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void save().then((ok) => ok && onClose())
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  void save().then(() => onClose())
                }
              }}
            />
            {mentions.list}
          </div>
          <div className="flex items-center justify-between gap-2">
            {failed ? <span className="text-caption text-danger">{t('ink.saveFailed')}</span> : <span />}
            <Button size="sm" onClick={() => void save().then((ok) => ok && onClose())}>
              {t('ink.noteSave')}
            </Button>
          </div>
        </>
      ) : (
        <p className="m-0 whitespace-pre-wrap text-body text-ink-2">
          {mark.text ? <MentionText text={mark.text} /> : t('ink.noNote')}
        </p>
      )}
    </div>
  )
}

/** The three ink colours, for the Review island's chips. */
export const INK_COLORS = MARK_COLORS
