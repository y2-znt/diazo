import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'
import { AlertIcon, CheckIcon, InfoIcon } from './icons'

/* A message inside a form, a page or a dialog: the notice a reset link was
   sent, the error a sign-in failed with. A wash of its role, no border, and
   its glyph on the first line: a failure and a success are never told by
   colour alone. Bigger than a Note, quieter than a modal. */
const calloutVariants = cva('flex flex-wrap items-center gap-x-4 gap-y-2 rounded-field px-3 py-2.5 text-body', {
  variants: {
    tone: {
      neutral: 'bg-fill-2 text-ink',
      error: 'bg-danger-wash text-danger',
      success: 'bg-ok-wash text-ok',
    },
  },
  defaultVariants: { tone: 'neutral' },
})

const TONE_ICON = { neutral: InfoIcon, error: AlertIcon, success: CheckIcon } as const

function Callout({
  className,
  tone,
  action,
  children,
  ...props
}: React.ComponentProps<'div'> &
  VariantProps<typeof calloutVariants> & {
    /** the one button that answers the message: at its end, under it when there is no room */
    action?: React.ReactNode
  }) {
  const Icon = TONE_ICON[tone ?? 'neutral']
  return (
    <div
      data-slot="callout"
      role={tone === 'error' ? 'alert' : undefined}
      className={cn(calloutVariants({ tone, className }))}
      {...props}
    >
      <div className="flex min-w-0 flex-[1_1_15rem] items-start gap-2">
        <Icon
          size="rail"
          aria-hidden
          className={cn('mt-0.5 flex-none', (tone ?? 'neutral') === 'neutral' && 'text-ink-2')}
        />
        <div className="min-w-0 flex-1 break-words [&_b]:font-medium">{children}</div>
      </div>
      {action}
    </div>
  )
}

export { Callout, calloutVariants }
