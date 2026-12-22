import { MARK_INTENTS, type MarkIntent } from '../../shared/reviewInk'
import { useT } from '../lib/i18n'
import { useNoteCounts, type NoteCounts } from '../lib/noteCounts'
import { cn } from '../lib/utils'

const LABEL = { fix: 'ink.countFix', keep: 'ink.countKeep', idea: 'ink.countIdea' } as const
/* written on the canvas itself, where the light theme's fix and keep stop at
   4:1: the ink of the status that shares their colour carries the word */
const TONE: Record<MarkIntent, string> = { fix: 'text-danger', keep: 'text-ok', idea: 'text-idea' }

/* The title's width on screen (its container query) under which the words
   would eat the name, and only the digits stay. The type is mono, so the
   length of the words says how wide they are: past "2 fixes 2 keeps 2 ideas"
   (two-digit counts, or all three in Portuguese) they fold sooner. */
const SHORT_WORDS = 23
const FOLD = {
  short: { words: '@max-[230px]/title:hidden', digits: '@max-[230px]/title:flex' },
  long: { words: '@max-[300px]/title:hidden', digits: '@max-[300px]/title:flex' },
}

/** What a review has on a frame, after its name: "1 fix 1 keep 1 idea", or "1 1 1" on a narrow frame. */
export function FrameNoteCounts({ frameId }: { frameId: string }) {
  const counts = useNoteCounts(frameId)
  return counts ? <NoteCountList counts={counts} /> : null
}

export function NoteCountList({ counts }: { counts: NoteCounts }) {
  const t = useT()
  const items = MARK_INTENTS.flatMap((intent) => {
    const count = counts[intent]
    return count ? [{ intent, count, words: t(LABEL[intent], { count }) }] : []
  })
  const words = items.map((item) => item.words)
  const fold = words.join(' ').length > SHORT_WORDS ? FOLD.long : FOLD.short
  return (
    <span
      data-frame-note-counts=""
      title={words.join(' ')}
      /* it never shrinks, so the name is what an ellipsis cuts. On a frame too
         narrow even for the digits, a whole one wraps out of the line rather
         than lose its edge: the 12px are the status dot and its gap */
      className="flex h-[1.45em] max-w-[calc(100%-12px)] shrink-0 overflow-hidden font-mono text-caption"
    >
      <span className="sr-only">{words.join(', ')}</span>
      <span data-note-count-words="" aria-hidden className={cn('ml-1.5 flex gap-x-[1ch]', fold.words)}>
        {items.map((item) => (
          <span key={item.intent} className={TONE[item.intent]}>
            {item.words}
          </span>
        ))}
      </span>
      <span data-note-count-digits="" aria-hidden className={cn('hidden min-w-0 flex-wrap gap-x-[1ch]', fold.digits)}>
        {items.map((item) => (
          <span key={item.intent} className={TONE[item.intent]}>
            {item.count}
          </span>
        ))}
      </span>
    </span>
  )
}
