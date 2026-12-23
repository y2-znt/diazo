import type { Meta, StoryObj } from '@storybook/react-vite'
import { AsciiJellyfish } from '@/components/abyss/AsciiJellyfish'
import { cn } from '@/lib/utils'

/**
 * The tokens every component is built from (Abyss, docs/design/abyss.md),
 * read live from the stylesheet so a token change shows up here before
 * anyone touches a component. Dark is the default theme; the toolbar flips it.
 */
const meta = { title: 'Foundations' } satisfies Meta
export default meta

type Story = StoryObj<typeof meta>

type Swatch = { token: string; cls: string; role: string }

const ROLES: Swatch[] = [
  { token: '--ground', cls: 'bg-ground', role: 'the canvas and the app backdrop (the water)' },
  { token: '--paper', cls: 'bg-paper', role: 'a page' },
  { token: '--surface', cls: 'bg-surface', role: 'islands, cards, menus (solid glass)' },
  { token: '--fill', cls: 'bg-fill', role: 'at rest: a field, a track, a box, a key cap' },
  { token: '--fill-2', cls: 'bg-fill-2', role: 'a button, a chip, a row under the pointer or chosen' },
  { token: '--fill-3', cls: 'bg-fill-3', role: 'what is on: the active tool or tab' },
  { token: '--line', cls: 'bg-line', role: 'a 1px ring or rule' },
  { token: '--ink', cls: 'bg-ink', role: 'text, the inverse button' },
  { token: '--ink-2', cls: 'bg-ink-2', role: 'secondary text, icons' },
  { token: '--ink-3', cls: 'bg-ink-3', role: 'meta: captions, timestamps, counts' },
]

const SIGNALS: Swatch[] = [
  { token: '--action', cls: 'bg-action', role: 'the one action colour: Talk, Invite, Send review' },
  { token: '--signal', cls: 'bg-signal', role: 'people, selection, focus' },
  { token: '--life', cls: 'bg-life', role: 'the agent only: working frame, cursor, tasks, jellyfish' },
  { token: '--fix', cls: 'bg-fix', role: 'Review Ink: fix this' },
  { token: '--keep', cls: 'bg-keep', role: 'Review Ink: keep this' },
  { token: '--idea', cls: 'bg-idea', role: 'Review Ink: an idea' },
  { token: '--warn', cls: 'bg-warn', role: 'pending, risky, a hovered frame' },
  { token: '--danger', cls: 'bg-danger', role: 'failure, always with an icon and text' },
  { token: '--ok', cls: 'bg-ok', role: 'connected, passed, done' },
]

function Swatches({ list }: { list: Swatch[] }) {
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {list.map((c) => (
        <div key={c.token} className="flex items-center gap-3 rounded-card bg-surface p-2.5 shadow-ring">
          <span className={cn('size-9 flex-none rounded-control shadow-ring', c.cls)} />
          <span className="min-w-0">
            <span className="block font-mono text-micro text-ink">{c.token}</span>
            <span className="block text-caption text-ink-3">{c.role}</span>
          </span>
        </div>
      ))}
    </div>
  )
}

/** The roles in the theme the toolbar is set to. */
export const Colours: Story = {
  render: () => (
    <div className="flex max-w-[760px] flex-col gap-6">
      <Swatches list={ROLES} />
      <Swatches list={SIGNALS} />
    </div>
  ),
}

function PaletteColumn({ name, note }: { name: string; note: string }) {
  return (
    <div className="flex flex-col gap-4 rounded-sheet bg-paper p-5 text-ink shadow-ring">
      <p className="text-heading font-medium">
        {name} <span className="text-ink-3">{note}</span>
      </p>
      <Swatches list={ROLES} />
      <Swatches list={SIGNALS} />
    </div>
  )
}

/** Deep water and clear water side by side: the same structure, contrasts recomputed. */
export const Palette: Story = {
  name: 'Palette, dark and light',
  globals: { theme: 'light' },
  render: () => (
    <div className="grid max-w-[1200px] grid-cols-1 gap-4 lg:grid-cols-2">
      <div className="dark rounded-sheet">
        <PaletteColumn name="Dark" note="deep water, the default" />
      </div>
      <PaletteColumn name="Light" note="clear water" />
    </div>
  ),
}

const FACES = [
  {
    token: '--font-ui / --font-display',
    cls: 'font-sans',
    family: 'Geist',
    weights: '400 · 500 · 600',
    role: 'Everything the chrome says, and its headings: labels, rows, buttons, titles, the display line.',
    sample: 'Make the hero calmer and keep one call to action.',
  },
  {
    token: '--font-mono',
    cls: 'font-mono',
    family: 'Geist Mono',
    weights: '400 · 500',
    role: 'Meta only: step counts, timings, ids, sizes, key caps, code, and the jellyfish’s ASCII. Never a tagline in a pill.',
    sample: 'step 3 of 5 · 0:42 · ⌘K · 1440 × 900',
  },
] as const

/** The two faces, self-hosted from src/assets/fonts (OFL). */
export const Typefaces: Story = {
  render: () => (
    <div className="flex max-w-[760px] flex-col gap-5">
      {FACES.map((f) => (
        <div key={f.token} className="flex flex-col gap-2 border-b border-line-soft pb-5">
          <span className={cn(f.cls, 'text-lead text-ink')}>{f.sample}</span>
          <span className={cn(f.cls, 'text-body text-ink-2')}>
            The quick brown fox jumps over the lazy dog · 0123456789
          </span>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-caption text-ink-3">
            <span className="font-mono">{f.token}</span>
            <span className="text-ink-2">{f.family}</span>
            <span>{f.weights}</span>
          </div>
          <p className="max-w-[60ch] text-caption text-ink-3">{f.role}</p>
        </div>
      ))}
      <p className="text-caption text-ink-3">Numbers are tabular everywhere.</p>
    </div>
  ),
}

const SIZES = [
  {
    px: '36',
    name: 'Display',
    spec: '36 / 500 / -3.5%',
    cls: 'text-display font-medium',
    sample: 'Three-step signup',
    steps: 'text-display, text-title',
  },
  {
    px: '15',
    name: 'Title',
    spec: '15 / 500',
    cls: 'text-heading font-medium',
    sample: 'Landing — Hero',
    steps: 'text-heading, text-lead',
  },
  {
    px: '13',
    name: 'Body',
    spec: '13 / 400',
    cls: 'text-body',
    sample: 'Make the hero calmer and keep one call to action.',
    steps: 'text-body, text-label, text-copy',
  },
  {
    px: '12',
    name: 'Editor meta',
    spec: '12 / 400',
    cls: 'text-meta',
    sample: 'Claude Code · step 3 of 5 · 0:42',
    steps: 'text-meta',
  },
  {
    px: '11',
    name: 'Meta · mono',
    spec: '11 / 400',
    cls: 'font-mono text-micro',
    sample: 'step 3 of 5 · 0:42 · ⌘K',
    steps: 'text-caption, text-micro',
  },
] as const

/** Five sizes. The role steps the screens use resolve onto them. */
export const TypeScale: Story = {
  name: 'Type scale',
  render: () => (
    <div className="flex max-w-[860px] flex-col">
      {SIZES.map((s) => (
        <div key={s.name} className="flex items-baseline gap-6 border-b border-line-soft py-4">
          <span className="w-[140px] flex-none font-mono text-micro text-ink-3">
            {s.name}
            <br />
            {s.spec}
          </span>
          <span className={cn(s.cls, 'min-w-0 flex-1 truncate text-ink')}>{s.sample}</span>
          <span className="hidden w-[200px] flex-none font-mono text-micro text-ink-3 sm:block">{s.steps}</span>
        </div>
      ))}
      <p className="pt-4 text-caption text-ink-3">
        Weights: 400 for text, 500 for labels, buttons, titles and the display line, 600 for badges and the Talk button.
      </p>
    </div>
  ),
}

const RADII = [
  ['--radius-tag', '6', 'rounded-tag', 'badges, checkbox squares, key caps'],
  ['--radius-row', '8', 'rounded-row', 'rows, menu items'],
  ['--radius-control', '10', 'rounded-control', 'compact fields, a button of several lines'],
  ['--radius-field', '12', 'rounded-field', '40px fields, the rail’s tiles'],
  ['--radius-menu', '14', 'rounded-menu', 'menus, notes, popovers'],
  ['--radius-cover', '14', 'rounded-cover', 'a canvas’s picture'],
  ['--radius-card', '16', 'rounded-card', 'cards, run cards'],
  ['--radius-panel', '18', 'rounded-panel', 'the side panels'],
  ['--radius-sheet', '22', 'rounded-sheet', 'dialogs'],
  ['--radius-hero', '26', 'rounded-hero', 'Home’s composer'],
  ['--radius-frame', '3', 'rounded-frame', 'a frame on the canvas, at every zoom'],
  ['--radius-pill', '999', 'rounded-pill', 'buttons, the bar, the islands'],
] as const

const SPACE = [4, 8, 12, 16, 24, 32, 48] as const

const SHADOWS = [
  ['shadow-ring', 'a picture or a preview that needs an edge'],
  ['shadow-panel', 'an island, a menu (glass)'],
  ['shadow-modal', 'a dialog (strong glass)'],
] as const

export const ShapeAndDepth: Story = {
  name: 'Radius, space, depth',
  render: () => (
    <div className="flex max-w-[860px] flex-col gap-10">
      <div className="flex flex-wrap gap-6">
        {RADII.map(([token, px, cls, role]) => (
          <div key={token} className="flex w-[140px] flex-col items-center gap-2 text-center">
            <span className={cn('size-16 bg-surface shadow-ring', cls)} />
            <span className="font-mono text-micro text-ink">
              {token} · {px}
            </span>
            <span className="font-mono text-micro text-ink-2">{cls}</span>
            <span className="text-caption text-ink-3">{role}</span>
          </div>
        ))}
      </div>
      <div className="flex items-end gap-4">
        {SPACE.map((px) => (
          <div key={px} className="flex flex-col items-center gap-2">
            <span className="rounded-tag bg-life-wash" style={{ width: px, height: px }} />
            <span className="font-mono text-micro text-ink-3">{px}</span>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-6">
        {SHADOWS.map(([cls, role]) => (
          <div key={cls} className="flex flex-col items-center gap-2">
            <span className={cn('h-16 w-28 rounded-card bg-surface', cls)} />
            <span className="font-mono text-micro text-ink">{cls}</span>
            <span className="text-caption text-ink-3">{role}</span>
          </div>
        ))}
      </div>
    </div>
  ),
}

/** One material for the chrome. Without backdrop-filter, or under reduced transparency, it turns solid. */
export const Glass: Story = {
  render: () => (
    <div className="relative h-[420px] max-w-[860px] overflow-hidden rounded-sheet bg-ground">
      <AsciiJellyfish count={4} className="absolute inset-0" />
      <div className="absolute top-10 left-10 flex w-[300px] flex-col gap-2 rounded-card p-5 glass">
        <p className="text-heading font-medium text-ink">glass</p>
        <p className="text-body text-ink-2">Bars, menus, run cards, notes. One surface, no borders.</p>
        <p className="font-mono text-micro text-ink-3">blur 24 · saturate 165% · inner 1px 7% · 0 16 44 -12</p>
      </div>
      <div className="absolute right-10 bottom-10 flex w-[300px] flex-col gap-2 rounded-sheet p-5 glass-strong">
        <p className="text-heading font-medium text-ink">glass-strong</p>
        <p className="text-body text-ink-2">Dialogs: denser, so a form never fights what is behind it.</p>
        <p className="font-mono text-micro text-ink-3">blur 30 · saturate 170% · 92%</p>
      </div>
    </div>
  ),
}

const DURATIONS = [
  ['--dur-instant', '80ms', 'hover in, an active row'],
  ['--dur-fast', '140ms', 'hover out'],
  ['--dur-press', '160ms', 'a press: scale(.97)'],
  ['--dur-base', '200ms', 'enters, a tab glide'],
  ['--dur-slow', '280ms', 'panels, a shared expand'],
  ['--dur-slower', '420ms', 'a number roll'],
] as const

const CURVES = [
  ['ease-abyss', 'cubic-bezier(.23,1,.32,1): slow and organic, every chrome move'],
  ['ease-out', 'enter (the same curve)'],
  ['ease-in-out', 'move between two states'],
  ['ease-exit', 'leave, at 70% of the enter time'],
  ['ease-spring-soft', 'dialogs, toasts (400ms)'],
  ['ease-spring-snap', 'segmented pill, chips (320ms)'],
] as const

/** Hover a row to replay its curve; press the button. Under reduced motion every move becomes a short fade. */
export const Motion: Story = {
  render: () => (
    <div className="flex max-w-[860px] flex-col gap-6">
      <div className="flex flex-col gap-2">
        {DURATIONS.map(([token, ms, role]) => (
          <div key={token} className="flex items-baseline gap-4 border-b border-line-soft pb-2">
            <span className="w-[140px] flex-none font-mono text-micro text-ink">{token}</span>
            <span className="w-[60px] flex-none font-mono text-micro text-ink-2">{ms}</span>
            <span className="text-caption text-ink-3">{role}</span>
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-2">
        {CURVES.map(([curve, role]) => (
          <div key={curve} className="group flex items-center gap-4 rounded-row px-2 py-1.5 hover:bg-fill-2">
            <span className="w-[140px] flex-none font-mono text-micro text-ink">{curve}</span>
            <span className="relative h-2 flex-1 rounded-pill bg-fill">
              <span
                className={cn(
                  'absolute top-0 left-0 size-2 rounded-pill bg-signal transition-[left] duration-slower group-hover:left-[calc(100%-8px)]',
                  curve,
                )}
              />
            </span>
            <span className="w-[260px] flex-none text-caption text-ink-3">{role}</span>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-4">
        <button type="button" className="press h-9 rounded-pill bg-action px-4 text-body font-medium text-on-action">
          Press me
        </button>
        <span className="shimmer-text text-body font-medium">Reading the Pricing frame…</span>
        <span className="agent-beam relative h-10 w-24 rounded-row bg-surface shadow-ring" />
      </div>
    </div>
  ),
}
