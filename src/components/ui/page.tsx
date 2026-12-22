import * as React from 'react'

import { cn } from '@/lib/utils'
import { AsciiJellyfish } from '../abyss/AsciiJellyfish'
import { DiazoWordmark } from '../Logo'
import { DashHeader } from './dash'
import { Pressable } from './pressable'

/* The secondary pages' language (Abyss, lot D2): Settings, Workspace,
   Libraries, Automations, Integrations, Community and Admin sit on the slim
   rail like Home and speak the same way. A quiet 15px title in a bare header,
   the page's actions at its right edge (one blue action at most), a row of
   quiet text tabs when the page has panes, and sections separated by space
   rather than boxes (SettingsCard). Nothing here draws a hero, an eyebrow or a
   coloured accent word. */

/** The page's top bar: the title on the left, the page's own actions on the
 *  right. On a phone the brand row (rail toggle + wordmark) leads it and the
 *  title drops to a line of its own under it. */
function PageHeader({
  title,
  meta,
  actions,
  className,
  children,
}: {
  /** the page title, drawn as a quiet 15px h1 */
  title: React.ReactNode
  /** a line of meta after the title ("3 people · Team plan") */
  meta?: React.ReactNode
  /** the page's actions, at the right edge */
  actions?: React.ReactNode
  className?: string
  /** anything between the title and the actions (a search field) */
  children?: React.ReactNode
}) {
  return (
    <DashHeader
      variant="bare"
      className={cn('relative z-[2] flex-none gap-y-1 md:h-[76px] md:gap-3 md:px-12', className)}
    >
      <div
        data-slot="page-heading"
        className="flex min-w-0 items-baseline gap-3 max-md:order-last max-md:basis-full max-md:pt-1"
      >
        <PageTitle>{title}</PageTitle>
        {meta ? <PageMeta>{meta}</PageMeta> : null}
      </div>
      <span className="flex-1" />
      {children}
      {actions ? <div className="flex flex-none items-center gap-2">{actions}</div> : null}
    </DashHeader>
  )
}

function PageTitle({ className, ...props }: React.ComponentProps<'h1'>) {
  return (
    <h1
      data-slot="page-title"
      className={cn('min-w-0 truncate text-heading font-medium text-ink', className)}
      {...props}
    />
  )
}

function PageMeta({ className, ...props }: React.ComponentProps<'span'>) {
  return <span data-slot="page-meta" className={cn('min-w-0 truncate text-caption text-ink-3', className)} {...props} />
}

/** The page's body column: the same left edge as the title, room at the foot
 *  for the phone's home indicator. `width` caps the reading column of a
 *  settings-like page; a gallery leaves it full. */
function PageBody({
  width = 'full',
  className,
  ...props
}: React.ComponentProps<'div'> & { width?: 'full' | 'settings' }) {
  return (
    <div
      data-slot="page-body"
      className={cn(
        'relative flex-1 px-4 pb-[calc(56px+env(safe-area-inset-bottom))] pt-1 md:px-12 md:pb-16',
        width === 'settings' && 'w-full max-w-[976px]',
        className,
      )}
      {...props}
    />
  )
}

/** A page's panes as a row of quiet text tabs (Settings, Workspace, Admin):
 *  the lit one sits on the lifted fill, as a lit glyph does in the rail. It scrolls
 *  sideways on a phone rather than wrap, and brings its open tab into view. */
function PageTabs({ className, ...props }: React.ComponentProps<'nav'>) {
  const ref = useOpenTabInView()
  return (
    <nav
      ref={ref}
      data-slot="page-tabs"
      className={cn(
        '-mx-2.5 flex items-center gap-0.5 overflow-x-auto px-0.5 [scrollbar-width:none] max-md:-mx-1 [&::-webkit-scrollbar]:hidden',
        className,
      )}
      {...props}
    />
  )
}

/** Room kept past the open tab, so the next one shows there is more. */
const TAB_PEEK_PX = 28

/** Scrolls a row of tabs, and never the page, to the tab that just opened. */
function useOpenTabInView() {
  const ref = React.useRef<HTMLElement>(null)
  const shown = React.useRef<Element | null>(null)
  React.useLayoutEffect(() => {
    const row = ref.current
    const tab = row?.querySelector('[data-active]')
    if (!row || !tab || tab === shown.current) return
    shown.current = tab
    const rowBox = row.getBoundingClientRect()
    const tabBox = tab.getBoundingClientRect()
    const past = tabBox.right + TAB_PEEK_PX - rowBox.right
    const before = tabBox.left - TAB_PEEK_PX - rowBox.left
    if (before < 0) row.scrollLeft += before
    else if (past > 0) row.scrollLeft += past
  })
  return ref
}

function PageTab({
  active,
  count,
  className,
  children,
  ...props
}: React.ComponentProps<typeof Pressable> & {
  active?: boolean
  /** a number after the label */
  count?: React.ReactNode
}) {
  return (
    <Pressable
      layout="inline"
      focus="ring"
      data-slot="page-tab"
      data-active={active || undefined}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group/tab h-8 flex-none gap-2 whitespace-nowrap rounded-row px-2.5 text-body text-ink-2 transition-colors duration-fast hover:text-ink hover:duration-instant data-[active]:bg-fill-2 data-[active]:text-ink',
        className,
      )}
      {...props}
    >
      {children}
      {count !== undefined && count !== null && count !== '' ? (
        <span className="text-caption tabular-nums text-ink-3 group-data-[active]/tab:text-ink-2">{count}</span>
      ) : null}
    </Pressable>
  )
}

/** A still jellyfish in the glyph's tile: the calm mark of a page with
 *  nothing to show. Still, because nothing is working. */
function StillJelly({ size = 40, className }: { size?: number; className?: string }) {
  return (
    <span
      aria-hidden
      data-slot="still-jelly"
      className={cn(
        'relative inline-flex flex-none overflow-hidden bg-life-tile shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--life)_24%,transparent)]',
        className,
      )}
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.3) }}
    >
      <AsciiJellyfish variant="mini" still />
    </span>
  )
}

/** One calm full-page state (not found, no access, nothing yet): a still
 *  jellyfish, a 15px title, one sentence and one action, centred in the
 *  space it is given. */
function PageState({
  title,
  description,
  action,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'title'> & {
  title: React.ReactNode
  description?: React.ReactNode
  /** the one way out */
  action?: React.ReactNode
}) {
  return (
    <div
      data-slot="page-state"
      role="status"
      className={cn(
        'flex min-h-[60vh] flex-1 flex-col items-center justify-center px-6 py-16 text-center animate-enter',
        className,
      )}
      {...props}
    >
      <StillJelly />
      <h1 className="mt-5 text-heading font-medium text-ink">{title}</h1>
      {description ? <p className="mt-1.5 max-w-[42ch] text-body text-ink-2">{description}</p> : null}
      {action ? <div className="mt-5 flex items-center gap-2">{action}</div> : null}
    </div>
  )
}

/** A PageState that is the whole screen, for a page with no rail around it
 *  (a canvas that is not there): the wordmark top left, the state centred on
 *  the ground. */
function PageStateScreen({ className, ...props }: React.ComponentProps<typeof PageState>) {
  return (
    <main data-slot="page-state-screen" className="flex min-h-dvh flex-col [background:var(--ground)]">
      <div className="flex h-[72px] flex-none items-center px-6 max-md:h-14 max-md:px-4">
        <DiazoWordmark height={18} />
      </div>
      <PageState className={cn('pb-[88px]', className)} {...props} />
    </main>
  )
}

/** A list's or a pane's group heading inside the body: 15px, medium, with an
 *  optional line of meta and actions on the right. */
function PageSectionHeading({
  title,
  meta,
  actions,
  className,
}: {
  title: React.ReactNode
  meta?: React.ReactNode
  actions?: React.ReactNode
  className?: string
}) {
  return (
    <div
      data-slot="page-section-heading"
      className={cn('flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1', className)}
    >
      <h2 className="text-heading font-medium text-ink">{title}</h2>
      {meta ? <span className="text-caption text-ink-3">{meta}</span> : null}
      {actions ? <div className="ml-auto flex items-center gap-2">{actions}</div> : null}
    </div>
  )
}

export {
  PageHeader,
  PageTitle,
  PageMeta,
  PageBody,
  PageTabs,
  PageTab,
  PageState,
  PageStateScreen,
  PageSectionHeading,
  StillJelly,
}
