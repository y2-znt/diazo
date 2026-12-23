import { isResidentLimit } from '../components/TeamAllowance'
import { useStore } from './store'

/* What the Ask sheet, the composers and the run cards share:
   the limit wall on a metered call, the click that Stop and Retry listen to,
   a composer field that grows with its draft, and the two ways a run's time
   is written. */

/** A metered agent call failed: a 403 `resident_limit` means the free tier
 *  ran out, so the connect wall goes up; anything else is logged. */
export function reportLimit(err: unknown) {
  if (isResidentLimit(err)) useStore.getState().setLimitWall(true)
  else console.error(err)
}

/** Stop and Retry take each other's place under the pointer, and a stopped card
 *  leaves its own to the next: the second click of a double click would undo
 *  the first, or stop another agent. False for that one. The keyboard counts
 *  no clicks. */
export function isFirstClick(e: { detail: number }): boolean {
  return e.detail < 2
}

/** Size a composer field to its draft, up to `maxLines` lines, then scroll. */
export function autosize(ta: HTMLTextAreaElement, maxLines: number) {
  ta.style.height = 'auto'
  if (!ta.scrollHeight) return // not laid out (hidden, or a DOM without layout)
  const line = parseFloat(getComputedStyle(ta).lineHeight) || 20
  ta.style.height = `${Math.min(ta.scrollHeight, Math.round(line * maxLines))}px`
}

/** A span of time in words: "42s", "3m 5s", "1h 12m". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

/** A running clock: m:ss, or h:mm:ss past the hour (a run card's timer). */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}
