import * as React from 'react'
import * as SheetPrimitive from '@radix-ui/react-dialog'

import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n'
import { XIcon } from './icons'
import { keepOpenForToast } from './toast'

/* A dialog that slides from an edge: the phone's rail drawer, the editor's
   sheets. Same Abyss material as Modal (glass-strong over a dimmed canvas,
   22px corners on its open edge, the 30px round close), sliding on the Abyss
   curve. */
function Sheet({ ...props }: React.ComponentProps<typeof SheetPrimitive.Root>) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose({ ...props }: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetPortal({ ...props }: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />
}

function SheetOverlay({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Overlay>) {
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        'fixed inset-0 z-50 bg-[var(--scrim)] backdrop-blur-[3px] duration-slow ease-abyss data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-200',
        className,
      )}
      {...props}
    />
  )
}

/* the edge each side slides from. Plain classes, so what a caller passes (a
   width, a height, a corner) takes their place */
const SHEET_SIDE = {
  bottom:
    'inset-x-0 bottom-0 h-auto rounded-t-sheet data-open:slide-in-from-bottom-10 data-closed:slide-out-to-bottom-10',
  top: 'inset-x-0 top-0 h-auto rounded-b-sheet data-open:slide-in-from-top-10 data-closed:slide-out-to-top-10',
  left: 'inset-y-0 left-0 h-full w-3/4 rounded-r-sheet data-open:slide-in-from-left-10 data-closed:slide-out-to-left-10 sm:max-w-sm',
  right:
    'inset-y-0 right-0 h-full w-3/4 rounded-l-sheet data-open:slide-in-from-right-10 data-closed:slide-out-to-right-10 sm:max-w-sm',
} as const

function SheetContent({
  className,
  children,
  side = 'right',
  showCloseButton = true,
  onInteractOutside,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: keyof typeof SHEET_SIDE
  showCloseButton?: boolean
}) {
  const t = useT()
  return (
    <SheetPortal>
      <SheetOverlay />
      <SheetPrimitive.Content
        data-slot="sheet-content"
        data-side={side}
        className={cn(
          'glass-strong fixed z-50 flex flex-col gap-4 text-body text-ink outline-none duration-slow ease-abyss data-closed:duration-200',
          'data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0',
          SHEET_SIDE[side],
          className,
        )}
        onInteractOutside={(event) => {
          keepOpenForToast(event)
          onInteractOutside?.(event)
        }}
        {...props}
      >
        {children}
        {showCloseButton && (
          <SheetPrimitive.Close
            data-slot="sheet-close"
            aria-label={t('common.close')}
            className="absolute top-4 right-[18px] grid size-[30px] place-items-center rounded-full text-ink-2 transition-colors duration-fast hover:bg-fill-2 hover:text-ink hover:duration-instant focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal"
          >
            <XIcon className="size-4" />
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Content>
    </SheetPortal>
  )
}

/** The title and its line; the room at the right end is the round ×'s. */
function SheetHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="sheet-header" className={cn('flex flex-col gap-0.5 p-4 pr-14', className)} {...props} />
}

function SheetFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="sheet-footer" className={cn('mt-auto flex flex-col gap-2 p-4', className)} {...props} />
}

function SheetTitle({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn('text-heading font-medium text-ink', className)}
      {...props}
    />
  )
}

function SheetDescription({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn('text-copy text-ink-2', className)}
      {...props}
    />
  )
}

export { Sheet, SheetTrigger, SheetClose, SheetContent, SheetHeader, SheetFooter, SheetTitle, SheetDescription }
