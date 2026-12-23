/**
 * The lines the model menu is made of (`ModelMenu`), and how the keyboard goes
 * through them. A line is a `data-row`; its controls are `data-cell`s, a star
 * before the name on a model's. ↑ and ↓ move from line to line and keep the
 * cell, ← and → move between the cells of one.
 */
import { useEffect, useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { AlertIcon, CheckIcon, StarIcon } from './ui/icons'
import { Pressable } from './ui/pressable'

/* ---- the keyboard ---- */

export function rowsOf(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('[data-row]')]
}

export function focusRow(row: HTMLElement | undefined, cell = 'main') {
  if (!row) return
  const target =
    row.querySelector<HTMLElement>(`[data-cell="${cell}"]`) ?? row.querySelector<HTMLElement>('input, button')
  target?.focus()
}

/** Where the keyboard lands in a list: on the pick, else on its first model
 *  (a search above it takes what is typed from anywhere), else on its first line. */
export function focusPick(root: HTMLElement) {
  const rows = rowsOf(root)
  const picked = rows.find((row) => row.dataset.picked === 'true')
  picked?.scrollIntoView?.({ block: 'nearest' })
  focusRow(picked ?? rows.find((row) => row.dataset.picked) ?? rows[0])
}

/** Moves the focus for ↑, ↓, Home or End; false for any other key. */
export function moveFocus(event: KeyboardEvent<HTMLElement>): boolean {
  const { key, currentTarget } = event
  const from = event.target as HTMLElement
  const rows = rowsOf(currentTarget)
  const at = rows.findIndex((row) => row.contains(from))
  const cell = from.dataset.cell
  if (key === 'ArrowDown') focusRow(rows[(at + 1) % rows.length], cell)
  else if (key === 'ArrowUp') focusRow(rows.at(at < 0 ? -1 : at - 1), cell)
  else if (key === 'Home') focusRow(rows[0], cell)
  else if (key === 'End') focusRow(rows.at(-1), cell)
  else return false
  event.preventDefault()
  return true
}

/* ---- the lines ---- */

/** A line: 30px. It fills under the pointer or the keyboard, and stays filled while it has `data-on`. */
export const ROW =
  'group/row relative flex w-full items-stretch rounded-row transition-colors duration-fast hover:bg-fill hover:duration-instant has-focus-visible:bg-fill data-on:bg-fill-2'
/* the line fills, its control wears the ring */
const CELL =
  'rounded-row focus-visible:ring-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-signal'
/** What a line is pressed for, after the column of its star or glyph. */
export const MAIN = `${CELL} flex min-h-7.5 min-w-0 flex-1 items-center gap-2 py-1 pr-2.5 text-body text-ink pointer-coarse:min-h-10`
/** The star's column, which every name in the menu starts after. */
export const GLYPH = 'grid w-8.25 flex-none place-items-center text-ink-3 pointer-coarse:w-10'
/** What a line says at its end, clear of the column of its check or chevron. */
export const META = 'mr-2 text-meta'
/** The grey of a line's small text. One step up once the line fills, or it would drop under 4.5:1. */
export const QUIET =
  'text-ink-3 group-hover/row:text-ink-2 group-has-focus-visible/row:text-ink-2 group-data-on/row:text-ink-2'

export function MenuCaption({ id, mark, children }: { id?: string; mark?: ReactNode; children: ReactNode }) {
  return (
    <div id={id} className="flex h-6.5 flex-none items-center gap-1.5 px-2.5 text-caption font-medium text-ink-3">
      {mark}
      <span className="truncate">{children}</span>
    </div>
  )
}

/** How far a list fades where it goes on, in pixels. */
const FADE = 24

/** The lines that scroll. The list fades where more of it is hidden: without a
 *  scrollbar, one that is cut between two lines looks whole. The keyboard stops
 *  clear of the fade. */
export function MenuScroll({ className, children }: { className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const fade = () => {
    const list = ref.current
    if (!list) return
    const above = list.scrollTop
    const below = list.scrollHeight - list.clientHeight - above
    list.style.setProperty('--above', `${Math.max(0, Math.min(FADE, above))}px`)
    list.style.setProperty('--below', `${Math.max(0, Math.min(FADE, below))}px`)
  }
  /* at each render, for a line that came or went, and when the menu's own
     height changes */
  useLayoutEffect(fade)
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(fade)
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [])
  return (
    <div
      ref={ref}
      onScroll={fade}
      className={cn(
        '-mx-1.5 flex-1 scroll-py-7.5 overflow-y-auto overscroll-contain px-1.5',
        '[mask-image:linear-gradient(transparent,black_var(--above,0px),black_calc(100%-var(--below,0px)),transparent)]',
        className,
      )}
    >
      {children}
    </div>
  )
}

export function MenuRule() {
  return <div role="separator" className="mx-2.5 my-1 h-px flex-none bg-line-soft" />
}

export function MenuNote({ children }: { children: ReactNode }) {
  return <p className="m-0 px-2.5 pt-0.5 pb-2 text-meta text-ink-3">{children}</p>
}

/** What went wrong, where the person was looking. */
export function MenuProblem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="m-0 flex gap-1.5 px-2.5 py-1.5 text-meta text-danger">
      <AlertIcon size={14} className="mt-px flex-none" />
      {children}
    </p>
  )
}

/** One model: a star that keeps it in Favourites, then the model itself. */
export function ModelRow({
  name,
  blurb,
  meta,
  mark,
  problem,
  picked,
  starred,
  onStar,
  onPick,
}: {
  name: string
  /** what it is for, said by the browser's own tooltip */
  blurb?: string
  /** at the end of the line: a favourite's connection, what a model is for */
  meta?: string
  /** the connection's logo, before its name */
  mark?: ReactNode
  /** why it cannot be picked now, under the name */
  problem?: string
  picked: boolean
  starred: boolean
  /** absent when the favourites are not to be changed from here */
  onStar?: () => void
  onPick: () => void
}) {
  const t = useT()
  const problemId = useId()
  return (
    <div data-row="" data-picked={picked} data-on={picked || undefined} className={ROW}>
      {onStar ? (
        <Pressable
          focus="none"
          data-cell="star"
          aria-label={t('modelMenu.star', { model: name })}
          aria-pressed={starred}
          onClick={onStar}
          className={cn(CELL, GLYPH, 'hover:text-ink', starred && 'text-ink-2')}
        >
          <StarIcon size={15} className={cn(starred && 'fill-current')} />
        </Pressable>
      ) : (
        <span className="w-2.5 flex-none" />
      )}
      <Pressable
        focus="none"
        data-cell="main"
        aria-pressed={picked}
        aria-disabled={problem ? true : undefined}
        aria-describedby={problem ? problemId : undefined}
        onClick={() => {
          if (!problem) onPick()
        }}
        className={cn(MAIN, problem && 'cursor-default')}
      >
        {/* the name keeps its length and what follows it gives way first */}
        <span
          className={cn(
            'flex min-w-0 flex-col',
            !meta ? 'flex-1' : mark ? 'max-w-[calc(100%-108px)] flex-none' : 'max-w-[calc(100%-88px)] flex-none',
          )}
        >
          {/* two lines at most: a CLI's long names differ by their end */}
          <span
            title={blurb ? `${name}. ${blurb}` : name}
            className={cn('line-clamp-2 break-words', problem && 'text-ink-3')}
          >
            {name}
          </span>
          {problem && (
            <span id={problemId} className={cn('text-meta', QUIET)}>
              {problem}
            </span>
          )}
        </span>
        {meta && (
          <span title={meta} className={cn(META, QUIET, 'ml-auto flex min-w-0 items-center gap-1.5')}>
            {mark}
            <span className="truncate">{meta}</span>
          </span>
        )}
        <CheckIcon size={14} className={cn('flex-none text-ink-2', !picked && 'invisible')} />
      </Pressable>
    </div>
  )
}

/** A plain action of the menu: connect, try again, compare, clear. */
export function MenuButtonRow({
  icon,
  meta,
  onClick,
  children,
}: {
  icon?: ReactNode
  meta?: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <div data-row="" className={ROW}>
      <Pressable focus="none" data-cell="main" onClick={onClick} className={cn(MAIN, icon ? 'gap-0' : 'pl-2.5')}>
        {icon && (
          <span aria-hidden className={GLYPH}>
            {icon}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{children}</span>
        {/* no check nor chevron here: it ends where theirs would start */}
        {meta && <span className={cn(META, QUIET, 'mr-7.5 flex-none')}>{meta}</span>}
      </Pressable>
    </div>
  )
}
