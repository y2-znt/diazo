import type { ComponentProps, ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { NumberField } from './ui/property-field'

/** One titled block of the frame's Inspector: a quiet heading over its
 *  controls, on a hairline. */
export function InspectorGroup({
  title,
  action,
  children,
}: {
  title: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="border-t border-line-soft px-4 py-3.5">
      <div className="mb-2.5 flex h-5 items-center justify-between gap-2">
        <h3 className="text-body font-medium text-ink-2">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  )
}

/** A number field of the frame's Inspector: the letter or short word before the
 *  value in the value's own mono, no unit letters after it, 30px high (40 on a
 *  phone). Everything else is the shared field: the scrub on its prefix, the
 *  arrow keys, the draft. */
export function InspectorNumber({
  name,
  unit = '',
  ...props
}: Omit<ComponentProps<typeof NumberField>, 'prefix' | 'unit' | 'className'> & { name: ReactNode; unit?: string }) {
  return (
    <NumberField
      {...props}
      unit={unit}
      prefix={<span className="font-mono text-micro text-ink-2">{name}</span>}
      className={cn(
        'h-[30px] min-h-[30px] px-2.5 max-md:h-10 max-md:min-h-10',
        /* the prefix is as wide as its word */
        '[&>span:first-child]:gap-2 [&>span:first-child>span:first-child]:w-auto',
        !unit && '[&_[data-unit]]:hidden',
      )}
    />
  )
}
