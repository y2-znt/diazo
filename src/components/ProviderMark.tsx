import { RUNNER_BRAND } from '../lib/runnerMarks'
import type { RunnerProvider } from '../../shared/agentRunner'
import { BrandMark } from './ui/brand-mark'
import { ServerIcon } from './ui/icons'

/** A connection's logo, for wherever its name is read: its brand's own mark, or
 *  a server for an endpoint the person added. */
export function ProviderMark({
  provider,
  size = 16,
  className,
}: {
  provider: RunnerProvider
  size?: number
  className?: string
}) {
  const brand = RUNNER_BRAND[provider]
  return brand ? (
    <BrandMark brand={brand} size={size} {...(className ? { className } : {})} />
  ) : (
    <ServerIcon size={size} {...(className ? { className } : {})} />
  )
}
