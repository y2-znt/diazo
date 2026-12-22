import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n'
import { XIcon } from './icons'
import { keepOpenForToast } from './toast'

/* 01 Foundations · Dialog: the one modal shell (Share, Export, Import, Skill,
   token diff…), in the Abyss dialog language (mockup 09, Share). A
   glass-strong card with 22px corners over a dimmed, slightly blurred canvas;
   a calm header, the 15px title with the context beside it in quiet text
   (never an eyebrow above it); 13px body; at most one blue action, at the
   right end of the foot. It enters over 280ms on the Abyss curve (fade, 6px
   up, .98 to 1) and leaves at 70% of that on the exit curve; under reduced
   motion the global rule turns both into a short fade. Built on Radix so it
   brings a focus trap, Escape and scroll-locking with it. Call sites mount it
   conditionally, so `open` defaults to true and `onClose` is the only
   dismissal wiring they need. */
const modalVariants = cva(
  [
    'fixed left-1/2 top-1/2 z-[60] w-full -translate-x-1/2 -translate-y-1/2 overflow-y-auto',
    'glass-strong rounded-sheet px-6 pt-[22px] pb-5 text-body text-ink',
    'outline-none motion-safe:data-[state=open]:animate-[dialog-in_var(--dur-slow)_var(--ease-abyss)] motion-safe:data-[state=closed]:animate-[dialog-out_200ms_var(--ease-exit)_forwards]',
    'max-h-[calc(100dvh-24px)] sm:max-h-[calc(100vh-96px)]',
  ],
  {
    variants: {
      size: {
        sm: 'max-w-[min(480px,calc(100vw-24px))]',
        md: 'max-w-[min(560px,calc(100vw-24px))]',
        lg: 'max-w-[min(660px,calc(100vw-24px))]',
        xl: 'max-w-[min(760px,calc(100vw-24px))]',
      },
    },
    defaultVariants: { size: 'md' },
  },
)

/* the canvas stays in view behind a dialog, dimmed and softened (09) */
const overlayCls =
  'fixed inset-0 z-[60] bg-[var(--scrim)] backdrop-blur-[3px] motion-safe:data-[state=open]:animate-[fade-in_var(--dur-slow)_var(--ease-abyss)] motion-safe:data-[state=closed]:animate-[fade-out_200ms_var(--ease-exit)_forwards]'

/* Call sites mount a Modal while it is open and unmount it to close, so by
   the time Radix could play a closing animation the node is gone. Instead,
   when an open modal unmounts, a copy of its card and backdrop is left in
   the document for the length of the closing animation and then removed.
   The copy is inert and ignores the pointer; typed values and scroll
   positions are carried over (cloneNode copies neither) so a form does not
   blank out or jump to the top as it fades. The layout-effect cleanup runs
   before React detaches the nodes, which is what makes the copy possible.
   Under reduced motion there is no animation to show, so no copy is left.
   StrictMode runs the cleanup once at mount too, with the node still in the
   document, so the copy is taken at once but only kept if the original has
   really gone a tick later. */
const GHOST_MS = 300
function leaveGhost(node: HTMLElement | null) {
  if (!node || !node.isConnected) return
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const ghost = node.cloneNode(true) as HTMLElement
  const inputs = node.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')
  ghost.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea').forEach((el, i) => {
    const source = inputs[i]
    if (source) el.value = source.value
  })
  /* same tree shape on both sides, so the i-th element of one is the i-th
     of the other; copy scroll offsets once the ghost is in the document */
  const sources = [node, ...node.querySelectorAll<HTMLElement>('*')]
  const copies = [ghost, ...ghost.querySelectorAll<HTMLElement>('*')]
  const scrolled = sources.flatMap((el, i) =>
    el.scrollTop || el.scrollLeft ? [[i, el.scrollTop, el.scrollLeft] as const] : [],
  )
  ghost.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'))
  ghost.setAttribute('inert', '')
  ghost.setAttribute('aria-hidden', 'true')
  ghost.setAttribute('data-state', 'closed')
  ghost.style.pointerEvents = 'none'
  queueMicrotask(() => {
    if (node.isConnected) return
    document.body.appendChild(ghost)
    /* a DOM that does not run CSS animations (the test runners) would leave
       the copy sitting there for the next query to find; with nothing to
       show, it goes at once */
    if (ghost.getAnimations({ subtree: true }).length === 0) {
      ghost.remove()
      return
    }
    for (const [i, top, left] of scrolled) {
      const copy = copies[i]
      if (copy) {
        copy.scrollTop = top
        copy.scrollLeft = left
      }
    }
    window.setTimeout(() => ghost.remove(), GHOST_MS)
  })
}

function Modal({
  open = true,
  onClose,
  showClose = true,
  size,
  className,
  children,
  onInteractOutside,
  ...props
}: Omit<React.ComponentProps<typeof DialogPrimitive.Content>, 'onOpenChange'> &
  VariantProps<typeof modalVariants> & {
    open?: boolean
    onClose: () => void
    /** the × in the top-right corner, on by default: every modal closes the
     *  same way, and on a phone a wide modal leaves almost no backdrop to
     *  tap. Off only for a modal whose header draws its own */
    showClose?: boolean
  }) {
  const t = useT()
  const overlayRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(
    () => () => {
      leaveGhost(overlayRef.current)
      leaveGhost(contentRef.current)
    },
    [],
  )
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay ref={overlayRef} className={overlayCls} />
        <DialogPrimitive.Content
          ref={contentRef}
          data-slot="modal"
          className={cn(modalVariants({ size, className }))}
          onInteractOutside={(event) => {
            keepOpenForToast(event)
            onInteractOutside?.(event)
          }}
          {...props}
        >
          {children}
          {/* after the content, so opening focuses the dialog's first control
              rather than its ×; drawn in the corner all the same */}
          {showClose && (
            <DialogPrimitive.Close
              aria-label={t('common.close')}
              className="absolute top-[22px] right-6 z-[1] grid size-[30px] place-items-center rounded-full text-ink-2 transition-colors duration-fast hover:bg-fill-2 hover:text-ink hover:duration-instant focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal"
            >
              <XIcon className="size-4" />
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/** A caption above a modal title. Abyss has no eyebrows (rule 5): put the
 *  context beside the title with ModalTitle's `context` instead. Kept for
 *  the pages that still use it until their own pass. */
function ModalEyebrow({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="modal-eyebrow"
      className={cn('text-caption font-medium leading-none text-ink-3', className)}
      {...props}
    />
  )
}

/** The dialog's 15px title. `context` names what it acts on ("Share ·
 *  Fieldnote — Marketing site"), in quiet text on the same line; it is part
 *  of the accessible name. */
function ModalTitle({
  className,
  context,
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title> & { context?: React.ReactNode }) {
  return (
    <DialogPrimitive.Title
      data-slot="modal-title"
      className={cn('min-h-[30px] py-[5px] pr-10 text-heading font-medium text-ink', className)}
      {...props}
    >
      {children}
      {context ? (
        <span data-slot="modal-title-context" className="ml-2.5 text-body font-normal text-ink-3">
          {context}
        </span>
      ) : null}
    </DialogPrimitive.Title>
  )
}

function ModalLede({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="modal-lede"
      className={cn('mt-1 text-copy text-ink-2', className)}
      {...props}
    />
  )
}

/** The foot: actions at the right end, the main one last; on small phones
 *  they share the row full width. What comes before a `ModalSpacer` (Delete,
 *  Back, a count) keeps its own size and the left end. */
function ModalActions({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="modal-actions"
      className={cn(
        'mt-6 flex flex-wrap items-center justify-end gap-2 [&>*]:max-xs:flex-1 [&>*]:max-xs:justify-center',
        '[&>*:has(~[data-slot=modal-spacer])]:max-xs:max-w-full [&>*:has(~[data-slot=modal-spacer])]:max-xs:flex-none',
        className,
      )}
      {...props}
    />
  )
}

/** Pushes the actions after it to the other end of the row; on a small phone
 *  those actions take that room themselves. */
function ModalSpacer() {
  return <span data-slot="modal-spacer" className="flex-1 max-xs:hidden" aria-hidden />
}

/** A read-only block of markdown or copy inside a modal. */
function MarkdownBlock({ className, ...props }: React.ComponentProps<'pre'>) {
  return (
    <pre
      data-slot="markdown-block"
      className={cn(
        'mt-3.5 max-h-[52vh] overflow-auto whitespace-pre-wrap rounded-card bg-fill px-[18px] py-4 font-mono text-label leading-[1.65] text-ink [word-break:break-word]',
        className,
      )}
      {...props}
    />
  )
}

export {
  Modal,
  ModalEyebrow,
  ModalTitle,
  ModalLede,
  ModalActions,
  ModalSpacer,
  MarkdownBlock,
  modalVariants,
  overlayCls,
}
