import * as React from 'react'

import { cn } from '@/lib/utils'

/* The stacked rows panels are built from: a caption, an optional explanatory
   line, then rows that are usually buttons. Nothing is ruled: space tells the
   rows apart, and the one under the pointer takes a fill. Kept dumb: callers
   decide what goes in the title and meta slots. */
function ListSection({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="list-section"
      className={cn(
        'flex min-h-[26px] items-center justify-between gap-2 px-4 pb-1 pt-3 text-caption font-medium text-ink-3',
        className,
      )}
      {...props}
    />
  )
}

/** The explanatory line an empty section shows instead of rows. */
function ListHint({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="list-hint" className={cn('px-4 pb-2 pt-0.5 text-caption text-ink-2', className)} {...props} />
}

function ListRow({ className, ...props }: React.ComponentProps<'button'>) {
  return (
    <button
      type="button"
      data-slot="list-row"
      className={cn(
        'mx-1.5 flex w-[calc(100%-0.75rem)] flex-none flex-col gap-0.5 rounded-row px-2.5 py-2 text-left text-ink transition-colors duration-fast hover:bg-fill-2 hover:duration-instant focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-signal',
        className,
      )}
      {...props}
    />
  )
}

/** A row that is not interactive (decisions, read-only history). */
function ListItem({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="list-item" className={cn('flex flex-col gap-0.5 px-4 py-2', className)} {...props} />
}

function ListTitle({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="list-title"
      className={cn('min-w-0 truncate text-body/4 font-medium text-ink', className)}
      {...props}
    />
  )
}

function ListSummary({ className, ...props }: React.ComponentProps<'span'>) {
  return <span data-slot="list-summary" className={cn('truncate text-caption text-ink-2', className)} {...props} />
}

function ListMeta({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span data-slot="list-meta" className={cn('min-w-0 truncate text-caption/3.5 text-ink-3', className)} {...props} />
  )
}

export interface PersonRowProps extends Omit<React.ComponentProps<'span'>, 'children'> {
  /** the face, usually an `Avatar` (28–32px); any disc of the same size fits */
  avatar: React.ReactNode
  name: React.ReactNode
  /** the line under the name: an email, a member count, when they joined */
  detail?: React.ReactNode
  /** the right-hand end: a role, a badge, a remove action */
  trailing?: React.ReactNode
}

/** One person on a line: face, name over a secondary line, and whatever sits
 *  at the end. The share list, the members table and the account menu.
 *  A span all the way down, so it nests inside a `CardRow` or a label. */
function PersonRow({ avatar, name, detail, trailing, className, ...props }: PersonRowProps) {
  return (
    <span data-slot="person-row" className={cn('flex min-w-0 items-center gap-2.5', className)} {...props}>
      {avatar}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body font-medium text-ink">{name}</span>
        {detail ? <span className="truncate text-label font-normal text-ink-3">{detail}</span> : null}
      </span>
      {trailing ? <span className="flex flex-none items-center gap-2.5">{trailing}</span> : null}
    </span>
  )
}

export { ListSection, ListHint, ListRow, ListItem, ListTitle, ListSummary, ListMeta, PersonRow }
