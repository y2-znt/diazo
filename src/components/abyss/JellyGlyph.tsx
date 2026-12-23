import { cn } from '@/lib/utils'
import { AsciiJellyfish } from './AsciiJellyfish'
import type { JellyPaletteName } from './jellyField'

export type JellyGlyphSize = 18 | 20 | 24 | 28 | 32 | 44

/** the tile's corner at each size */
const CORNER: Record<JellyGlyphSize, number> = { 18: 6, 20: 6, 24: 7, 28: 9, 32: 10, 44: 13 }

export interface JellyGlyphProps {
  /** the tile's side in px: 18 / 24 in a row or a chip, 20 on the agent's
   *  cursor, 28 beside its words in Ask, 32 in a run's card, 44 alone (24) */
  size?: JellyGlyphSize
  /** what assistive tech reads, e.g. "Diazo is working"; without it the
   *  glyph is decorative and the text beside it carries the state */
  label?: string
  /** force a palette, for a tile that keeps its colours in both themes */
  palette?: JellyPaletteName
  className?: string
}

/**
 * The agent's "working" indicator: one mini jellyfish of dots pulsing in a
 * small tile with a faint life ring. Show it only while an agent works (a run's
 * card, the agent's cursor, its avatar), never as decoration. Under reduced
 * motion it is a still frame.
 */
export function JellyGlyph({ size = 24, label, palette, className }: JellyGlyphProps) {
  return (
    <span
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-slot="jelly-glyph"
      className={cn(
        'relative inline-flex flex-none overflow-hidden bg-life-tile shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--life)_30%,transparent)]',
        className,
      )}
      style={{ width: size, height: size, borderRadius: CORNER[size] }}
    >
      <AsciiJellyfish variant="mini" palette={palette} />
    </span>
  )
}
