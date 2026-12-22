import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'
import { MetaLine } from './ui/tile'

/** A `MetaLine` that reads on like a sentence: a long part wraps inside
 *  itself, and no line opens on a stray "·". */
export function FlowingMeta({ className, ...props }: ComponentProps<typeof MetaLine>) {
  return (
    <MetaLine
      className={cn(
        'block [overflow-wrap:anywhere] text-ink-2 [&>*]:inline [&>[aria-hidden]]:mx-1.5 [&>[aria-hidden]]:opacity-100',
        className,
      )}
      {...props}
    />
  )
}
