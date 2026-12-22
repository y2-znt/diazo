import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

/* Cards draw at the 12px card corner, the same as the home and gallery tiles
   (01 Foundations: radius-card). */
const cardVariants = cva('min-w-0 bg-fill', {
  variants: {
    tone: {
      /* a resting surface: squircle corners, no drawn border — the edge is
         the half-pixel ring inside the elevation shadow */
      default: 'rounded-card corner-squircle shadow-elevation-1',
      /* settings/admin sections: a flat panel that groups rows */
      flat: 'rounded-card',
      /* clickable tiles (canvas cards): the shadow deepens on hover — the
         lift is under the card, nothing is redrawn */
      raised:
        'rounded-card corner-squircle shadow-elevation-1 transition-[box-shadow] duration-normal ease-out-quad hover:shadow-elevation-1-hover',
      /* an empty state's placeholder: a dashed outline on the paper, no surface */
      dashed: 'rounded-card border-[1.5px] border-dashed border-line bg-transparent',
    },
    /* `hero` is the generous corner of the one card on an otherwise empty page */
    shape: { default: '', hero: 'rounded-[18px]' },
  },
  defaultVariants: { tone: 'default', shape: 'default' },
})

function Card({ className, tone, shape, ...props }: React.ComponentProps<'div'> & VariantProps<typeof cardVariants>) {
  return <div data-slot="card" className={cn(cardVariants({ tone, shape, className }))} {...props} />
}

/* Inside a SettingsCard the card parts drop their box: the section is the
   page's own column, its rows calm hairline rows (Abyss: sections separated
   by space rather than boxes). A boxed Card elsewhere keeps its padding. */
const SectionContext = React.createContext(false)

/** A section of a settings pane (Settings, Workspace, Admin, Integrations): a
 *  title, a line of why, then its rows, spaced from the section above it. It
 *  draws no box; `tone="flat"` is kept for callers and draws nothing either,
 *  and `tone="danger"` is the danger zone, a section whose title says so. */
function SettingsCard({
  className,
  tone: _tone,
  shape: _shape,
  ...props
}: Omit<React.ComponentProps<typeof Card>, 'tone'> & { tone?: VariantProps<typeof cardVariants>['tone'] | 'danger' }) {
  return (
    <SectionContext.Provider value={true}>
      <section
        data-slot="settings-card"
        className={cn('mt-10 min-w-0 max-w-[880px] first:mt-6 sm:mt-12 sm:first:mt-8', className)}
        {...props}
      />
    </SectionContext.Provider>
  )
}

function CardHeader({ className, ...props }: React.ComponentProps<'div'>) {
  const section = React.useContext(SectionContext)
  return (
    <div
      data-slot="card-header"
      className={cn(
        section ? 'pb-3' : 'border-b border-line-soft px-4 pb-[15px] pt-[17px] sm:px-[22px] sm:pb-4 sm:pt-[18px]',
        className,
      )}
      {...props}
    />
  )
}

function CardTitle({ className, ...props }: React.ComponentProps<'h2'>) {
  return <h2 data-slot="card-title" className={cn('text-heading font-medium text-ink', className)} {...props} />
}

function CardDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <p data-slot="card-description" className={cn('mt-1 max-w-[62em] text-body text-ink-2', className)} {...props} />
  )
}

function CardBody({ className, ...props }: React.ComponentProps<'div'>) {
  const section = React.useContext(SectionContext)
  return <div data-slot="card-body" className={cn(section ? 'py-3' : 'px-4 py-4 sm:px-5', className)} {...props} />
}

/* The field a row edits sits at a fixed width from sm up, so the fields of one
   card line up; on phones the row is one column and the field fills it. */
const cardControlWidths = {
  /* a name, a password */
  md: 'sm:w-[280px]',
  /* a URL */
  lg: 'sm:w-[420px]',
} as const

/** A labelled row inside a settings card: label, field, trailing action. The
 *  three columns stack into one on phones, where the label reads as a heading
 *  over its field rather than a column beside it. `control` is the row's field
 *  (an Input), sized by `controlWidth`; `children` follow it: notes, errors, or
 *  the row's whole content when it edits nothing. */
function CardRow({
  label,
  action,
  control,
  controlWidth = 'md',
  className,
  children,
  ...props
}: React.ComponentProps<'div'> & {
  label?: React.ReactNode
  action?: React.ReactNode
  control?: React.ReactNode
  controlWidth?: keyof typeof cardControlWidths
}) {
  const section = React.useContext(SectionContext)
  return (
    <div
      data-slot="card-row"
      className={cn(
        section
          ? 'flex min-h-[52px] flex-col items-stretch gap-2 border-t border-line-soft py-3 sm:flex-row sm:items-center sm:gap-[14px]'
          : 'flex flex-col items-stretch gap-2 border-b border-line-soft px-4 py-[15px] last:border-b-0 sm:flex-row sm:items-center sm:gap-[14px] sm:px-[22px] sm:py-[14px]',
        className,
      )}
      {...props}
    >
      {label ? (
        <span className="min-w-0 flex-none text-body font-medium break-words text-ink-2 sm:w-[160px] sm:font-normal">
          {label}
        </span>
      ) : null}
      {/* nothing in it, no slot: on a phone it would leave a gap between the label and the action */}
      <span data-slot="card-row-body" className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5 empty:hidden">
        {control ? (
          <span
            data-slot="card-control"
            className={cn('flex w-full min-w-0 flex-none', cardControlWidths[controlWidth])}
          >
            {control}
          </span>
        ) : null}
        {children}
      </span>
      {action ? <span className="flex flex-wrap items-center justify-start gap-2.5 sm:ml-auto">{action}</span> : null}
    </div>
  )
}

export { Card, SettingsCard, CardHeader, CardTitle, CardDescription, CardBody, CardRow, cardVariants }
