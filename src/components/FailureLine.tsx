import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n'
import { Button } from './ui/button'
import { AlertIcon } from './ui/icons'

/** A failure said where it happened (a list that did not load, a change that
 *  was not saved): the glyph and the words in the danger colour, and "Try
 *  again" when asking twice can help. */
export function FailureLine({
  children,
  onRetry,
  className,
}: {
  children: ReactNode
  onRetry?: () => void
  className?: string
}) {
  const t = useT()
  return (
    <div role="alert" data-slot="failure-line" className={cn('flex items-start gap-1.5 text-caption', className)}>
      <AlertIcon size="rail" className="mt-px flex-none text-danger" />
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-1 text-danger">
        <span className="max-w-full break-words">{children}</span>
        {onRetry && (
          <Button size="inline" variant="link" onClick={onRetry}>
            {t('common.retry')}
          </Button>
        )}
      </span>
    </div>
  )
}
