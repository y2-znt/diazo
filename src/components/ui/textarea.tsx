import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

const textareaVariants = cva(
  'w-full min-w-0 resize-none font-[inherit] text-base text-ink outline-none placeholder:text-ink-3 disabled:cursor-not-allowed disabled:opacity-60 md:text-body/5 aria-invalid:border-danger aria-invalid:animate-[field-shake_300ms_var(--ease-out)]',
  {
    variants: {
      variant: {
        default:
          'rounded-control border border-line-soft bg-fill px-2.5 py-2 transition-[border-color,box-shadow,background-color] duration-fast focus:border-action focus:ring-4 focus:ring-action/22',
        /* the Input's field */
        well: 'rounded-control border border-line-soft bg-fill px-2.5 py-2 transition-[border-color,box-shadow,background-color] duration-fast focus:border-action focus:ring-4 focus:ring-action/22',
        /* an HTML editor: the dark code well at the caption step, tabs two wide. Dark in
           both themes, so its placeholder and its scroll bar take the dark tokens */
        code: 'dark border-0 bg-code p-3 font-mono text-caption/normal text-code-ink [tab-size:2] md:text-caption/normal',
        /* composers: the surrounding card is the field, this is just the text */
        bare: 'border-0 bg-transparent p-0',
        /* the home composer: the brief written at the display step */
        hero: 'border-0 bg-transparent p-0 text-[22px]/[1.25] tracking-[-0.02em] md:text-display md:leading-[1.15] md:tracking-[-0.03em]',
      },
    },
    defaultVariants: { variant: 'default' },
  },
)

const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentProps<'textarea'> & VariantProps<typeof textareaVariants>
>(function Textarea({ className, variant, ...props }, ref) {
  return <textarea ref={ref} data-slot="textarea" className={cn(textareaVariants({ variant, className }))} {...props} />
})

/** The hero variant's type, for text drawn over the field in its place (the
 *  home composer's ghost suggestion): the same size, line and tracking. */
const heroTextClass = 'text-[22px]/[1.25] tracking-[-0.02em] md:text-display md:leading-[1.15] md:tracking-[-0.03em]'

/** A composer's type, for the same use (Ask's placeholder, with a key set in
 *  it): 16px on a phone, where a smaller field makes the page zoom. */
const composerTextClass = 'text-base md:text-body'

export { Textarea, textareaVariants, heroTextClass, composerTextClass }
