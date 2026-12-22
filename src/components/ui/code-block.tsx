import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n'

import { Button } from './button'
import { CheckIcon, CopyIcon } from './icons'

/* A copyable command. The well is dark in both themes, so it carries the dark
   tokens itself: its edge shows on a dark page and its button reads in light.
   `density="rail"` is the squeezed form for a narrow card, where the command
   is cut to one line and the copy button, a glyph there, does the work. */
const codeBlockVariants = cva('dark relative rounded-control bg-code font-mono text-code-ink shadow-ring', {
  variants: {
    density: {
      default: 'min-h-11 py-3 pr-24 pl-3.5 text-meta/5 break-all whitespace-pre-wrap max-xs:pr-12',
      rail: 'truncate py-2 pr-9 pl-2.5 text-micro/4',
    },
  },
  defaultVariants: { density: 'default' },
})

const COPIED_MS = 1500

function CodeBlock({
  text,
  density,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'children'> & VariantProps<typeof codeBlockVariants> & { text: string }) {
  const [copied, setCopied] = React.useState(false)
  const t = useT()
  const rail = density === 'rail'
  function copy() {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), COPIED_MS)
    }, console.error)
  }
  return (
    <div data-slot="code-block" className={cn(codeBlockVariants({ density, className }))} {...props}>
      {text}
      <Button
        size={rail ? 'icon-sm' : 'sm'}
        className={cn('absolute font-ui', rail ? 'top-1 right-1 size-6' : 'top-2 right-2 max-xs:px-2')}
        onClick={copy}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
        <span className={rail ? 'sr-only' : 'max-xs:sr-only'}>{copied ? t('common.copied') : t('common.copy')}</span>
      </Button>
    </div>
  )
}

export { CodeBlock, codeBlockVariants }
