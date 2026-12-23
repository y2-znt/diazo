/**
 * The two lists of the Ask field (docs/FEATURES.md): `@` points at a frame or
 * a page, `/` names a skill or runs an action. Pure: what is being typed at
 * the caret, and which rows answer it, best first.
 */
import { activeMentionQuery } from '../../shared/personMentions'

export interface AskTrigger {
  kind: 'point' | 'act'
  /** where the `@` or the `/` is */
  start: number
  query: string
}

/** The `@name` or `/name` the caret is in, if any. A `/` counts where a word
 *  may start, as it does for a skill (shared/skills.ts), and takes no space. */
export function askTrigger(text: string, caret: number): AskTrigger | null {
  const slash = /(?:^|[\s(])\/([a-z0-9-]*)$/i.exec(text.slice(0, caret))
  if (slash) {
    const query = slash[1] ?? ''
    return { kind: 'act', start: caret - query.length - 1, query }
  }
  const at = activeMentionQuery(text, caret)
  return at && { kind: 'point', ...at }
}

/** The text without the trigger, and where the caret goes: the spaces on each
 *  side of a word taken out become one. */
export function withoutTrigger(text: string, { start }: AskTrigger, caret: number): { text: string; caret: number } {
  const before = text.slice(0, start)
  const after = text.slice(caret)
  const joined = /\s$/.test(before) || !before ? after.replace(/^[^\S\n]+/, '') : after
  return { text: before + joined, caret: before.length }
}

/** How well a name answers what was typed: it starts with it, one of its
 *  words does, or it has it somewhere. 0 for not at all. */
function answers(name: string, query: string): number {
  const typed = query.trim().toLowerCase()
  if (!typed) return 1
  const own = name.toLowerCase()
  if (own.startsWith(typed)) return 3
  if (own.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(typed))) return 2
  return own.includes(typed) ? 1 : 0
}

/** The entries that answer a query, the best first, else in their own order. */
export function answering<T>(entries: readonly T[], query: string, nameOf: (entry: T) => string): T[] {
  return entries
    .map((entry) => ({ entry, score: answers(nameOf(entry), query) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ entry }) => entry)
}
