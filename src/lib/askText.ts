/**
 * What the agent writes, as the Ask panel sets it: paragraphs, headings and
 * lists, with **bold**, `code`, links and short “quotes” told apart. Models
 * write a little Markdown; this reads the part of it a chat line needs and
 * leaves everything else as the words it is. It never yields HTML.
 */

export type ProseSpan =
  { kind: 'text' | 'strong' | 'code' | 'quote'; text: string } | { kind: 'link'; text: string; href: string }

export type ProseBlock =
  | { kind: 'paragraph' | 'heading'; spans: ProseSpan[] }
  | { kind: 'list'; ordered: boolean; start: number; items: ProseSpan[][] }

/** A quote longer than this is a passage, not a phrase to pick out. */
const QUOTE_MAX = 80

/* in order: `code`, **bold**, [label](address), a bare address, “a phrase”
   and "a phrase" */
const SPAN = new RegExp(
  [
    '`([^`\\n]+)`',
    '\\*\\*(?=\\S)([^*]+?)\\*\\*',
    '\\[([^\\]\\n]+)\\]\\((https?://[^\\s)]+)\\)',
    '(https?://[^\\s<>"“”]*[^\\s<>"“”.,;:!?)\\]\'’])',
    `“[^”\\n]{1,${QUOTE_MAX}}”`,
    `"[^"\\s][^"\\n]{0,${QUOTE_MAX - 1}}"`,
  ].join('|'),
  'g',
)

function spansOf(text: string): ProseSpan[] {
  const spans: ProseSpan[] = []
  let at = 0
  for (const match of text.matchAll(SPAN)) {
    if (match.index > at) spans.push({ kind: 'text', text: text.slice(at, match.index) })
    const [whole, code, strong, label, href, url] = match
    if (code !== undefined) spans.push({ kind: 'code', text: code })
    else if (strong !== undefined) spans.push({ kind: 'strong', text: strong })
    else if (href !== undefined) spans.push({ kind: 'link', text: label ?? href, href })
    else if (url !== undefined) spans.push({ kind: 'link', text: url, href: url })
    /* a phrase keeps its quotation marks */
    else spans.push({ kind: 'quote', text: whole })
    at = match.index + whole.length
  }
  if (at < text.length) spans.push({ kind: 'text', text: text.slice(at) })
  return spans
}

const HEADING = /^#{1,6}\s+(.*?)\s*#*$/
const BULLET = /^\s*[-*•]\s+(.*)$/
const NUMBER = /^\s*(\d{1,3})[.)]\s+(.*)$/

/** A stream cut in the middle of a mark: `**bol` reads as bold already, and
 *  the lone mark that opens one is not shown. */
function closed(text: string): string {
  const line = text.slice(text.lastIndexOf('\n') + 1)
  if ((line.match(/\*\*/g)?.length ?? 0) % 2 === 1)
    return /\*\*\s*$/.test(line) ? text.replace(/\*\*\s*$/, '') : `${text}**`
  if ((line.match(/`/g)?.length ?? 0) % 2 === 1) return /`\s*$/.test(line) ? text.replace(/`\s*$/, '') : `${text}\``
  return text
}

/** The blocks of a text. `streaming`: more of it is on its way. */
export function proseBlocks(text: string, { streaming = false } = {}): ProseBlock[] {
  const blocks: ProseBlock[] = []
  /* the lines of the paragraph being read; a line break inside it stays */
  let paragraph: string[] = []
  const endParagraph = () => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', spans: spansOf(paragraph.join('\n')) })
    paragraph = []
  }
  for (const line of (streaming ? closed(text) : text).trim().split('\n')) {
    const heading = HEADING.exec(line)
    const bullet = BULLET.exec(line)
    const number = NUMBER.exec(line)
    if (!line.trim()) {
      endParagraph()
    } else if (heading) {
      endParagraph()
      blocks.push({ kind: 'heading', spans: spansOf(heading[1] ?? '') })
    } else if (bullet || number) {
      endParagraph()
      const ordered = !bullet
      const item = spansOf((bullet ? bullet[1] : number?.[2]) ?? '')
      const last = blocks.at(-1)
      if (last?.kind === 'list' && last.ordered === ordered) last.items.push(item)
      else blocks.push({ kind: 'list', ordered, start: Number(number?.[1] ?? 1), items: [item] })
    } else {
      paragraph.push(line)
    }
  }
  endParagraph()
  return blocks
}
