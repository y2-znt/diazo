import { useMemo } from 'react'
import type { CardRouteChoice } from '../../../shared/cardRoute'
import type { ListedRun } from '../../../shared/runList'
import { outsideAgent, type Run } from '../../../shared/runs'
import { useT } from '../../lib/i18n'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuCaption,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { ChevronDownIcon } from '../ui/icons'

const ANY = 'any'
const OUTSIDE = 'outside'
const named = (agent: string) => `agent:${agent}`

/** Who may take a card that waits: anyone, any outside agent, or one of those
 *  that have worked on this canvas. */
export function RunRoute({
  run,
  runs,
  disabled,
  onRoute,
}: {
  run: Run
  runs: readonly ListedRun[]
  disabled: boolean
  onRoute: (route: CardRouteChoice) => void
}) {
  const t = useT()
  const { route } = run
  const leftFor = route?.agent
  const agents = useMemo(() => {
    const names = new Set(runs.map(outsideAgent).filter((name) => name !== undefined))
    if (leftFor) names.add(leftFor)
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [runs, leftFor])
  const value = !route ? ANY : leftFor ? named(leftFor) : OUTSIDE
  const chosen = !route
    ? t('runs.routeAny')
    : leftFor
      ? t('runs.routeAgent', { agent: leftFor })
      : t('runs.routeOutside')

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          data-run-route={value}
          disabled={disabled}
          title={chosen}
          aria-label={`${t('runs.route')}: ${chosen}`}
          className="min-w-0 shrink font-normal"
        >
          <span className="flex-none text-ink-3 @max-[460px]:hidden">{t('runs.route')}</span>
          <span className="min-w-0 truncate text-ink">{chosen}</span>
          <ChevronDownIcon className="size-3 text-ink-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent width="lg" align="start" side="top">
        <DropdownMenuCaption>{t('runs.route')}</DropdownMenuCaption>
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(next) => {
            if (next === ANY) onRoute({ to: 'any' })
            else if (next === OUTSIDE) onRoute({ to: 'outside' })
            else {
              const agent = agents.find((name) => named(name) === next)
              if (agent) onRoute({ to: 'outside', agent })
            }
          }}
        >
          <DropdownMenuRadioItem value={ANY} description={t('runs.routeAnyHint')}>
            {t('runs.routeAny')}
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value={OUTSIDE} description={t('runs.routeOutsideHint')}>
            {t('runs.routeOutside')}
          </DropdownMenuRadioItem>
          {agents.map((agent) => (
            <DropdownMenuRadioItem key={agent} value={named(agent)}>
              <span title={agent} className="block min-w-0 truncate">
                {t('runs.routeAgent', { agent })}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
