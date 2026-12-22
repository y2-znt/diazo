import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'
import { AlertIcon, CheckIcon } from './icons'

/* Inline status copy: the line under a field, the error a form shows, the
   "saved" confirmation. One place decides what success and failure look like:
   both lead with their glyph, as a FailureLine does. The glyph hangs in the
   padding, so a note keeps it whether its caller wraps, clamps or cuts it. */
const TONED = 'relative inline-block max-w-full break-words pl-5'
const noteVariants = cva('', {
  variants: {
    tone: {
      muted: 'text-ink-3',
      error: cn(TONED, 'text-danger'),
      success: cn(TONED, 'text-ok'),
    },
    size: {
      xs: 'text-caption',
      sm: 'text-body',
    },
  },
  defaultVariants: { tone: 'muted', size: 'xs' },
})

const TONE_ICON = { muted: null, error: AlertIcon, success: CheckIcon } as const

function Note({
  className,
  tone,
  size,
  children,
  ...props
}: React.ComponentProps<'span'> & VariantProps<typeof noteVariants>) {
  const Icon = TONE_ICON[tone ?? 'muted']
  return (
    <span
      data-slot="note"
      role={tone === 'error' ? 'alert' : undefined}
      className={cn(noteVariants({ tone, size, className }))}
      {...props}
    >
      {Icon && <Icon size="rail" aria-hidden className={cn('absolute left-0', size === 'sm' ? 'top-0.5' : 'top-px')} />}
      {children}
    </span>
  )
}

export { Note, noteVariants }
