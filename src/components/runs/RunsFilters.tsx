import { useMemo, useState } from 'react'
import { RUN_FILTERS, type ListedRun, type RunFilter } from '../../../shared/runList'
import { useT, type PlainMessageKey } from '../../lib/i18n'
import type { RunCounts, RunsShown } from '../../lib/runList'
import { cn } from '@/lib/utils'
import { isDiazoAgent } from '../AgentIcon'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { ChevronDownIcon, UsersIcon } from '../ui/icons'
import { Skeleton } from '../ui/skeleton'
import { ToggleChipGroup, ToggleChipItem } from '../ui/toggle-chip'

type Shown = 'all' | RunFilter

const FILTERS: readonly { id: Shown; label: PlainMessageKey }[] = [
  { id: 'all', label: 'runs.filterAll' },
  { id: 'needs_me', label: 'runs.filterNeedsMe' },
  { id: 'working', label: 'runs.filterWorking' },
  { id: 'settled', label: 'runs.filterDone' },
]

const countOf = (counts: RunCounts, id: Shown) =>
  id === 'all' ? (Object.keys(RUN_FILTERS) as RunFilter[]).reduce((sum, filter) => sum + counts[filter], 0) : counts[id]

/** Diazo's own roles first, then the agents people connected. */
function agentsOf(runs: readonly ListedRun[], chosen: string | undefined): string[] {
  const names = new Set(runs.map((run) => run.agent).filter(Boolean))
  if (chosen) names.add(chosen)
  const outside = (name: string) => (isDiazoAgent(name) ? 0 : 1)
  return [...names].sort((a, b) => outside(a) - outside(b) || a.localeCompare(b))
}

/** What the list shows: a state with its count, and one agent or all. The
 *  counts are the server's; the last ones stay up while others are read. */
export function RunsFilters({
  shown,
  counts,
  failed,
  runs,
  canEdit,
  onShow,
}: {
  shown: RunsShown
  counts: RunCounts | undefined
  /** the counts could not be read: the filters work without them */
  failed: boolean
  runs: readonly ListedRun[]
  /** what waits on a person waits on the reader */
  canEdit: boolean
  onShow: (shown: RunsShown) => void
}) {
  const t = useT()
  const [held, setHeld] = useState(counts)
  if (counts && counts !== held) setHeld(counts)
  const agents = useMemo(() => agentsOf(runs, shown.agent), [runs, shown.agent])
  const { filter, agent } = shown

  return (
    <div className="flex h-11 flex-none items-center gap-1 px-2.5 pt-1">
      {held || failed ? (
        <ToggleChipGroup
          aria-label={t('runs.filters')}
          value={filter ?? 'all'}
          onValueChange={(next) => onShow({ agent, filter: next === 'all' ? undefined : (next as RunFilter) })}
          className="min-w-0 flex-nowrap gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {FILTERS.map(({ id, label }) => (
            <ToggleChipItem
              key={id}
              value={id}
              size="sm"
              data-run-filter={id}
              className="group/filter h-6.5 flex-none gap-1.5 whitespace-nowrap bg-transparent px-2.5 py-0 text-body font-normal hover:bg-fill data-[state=on]:bg-fill-2"
            >
              {t(id === 'needs_me' && !canEdit ? 'runs.groupNeedsAny' : label)}
              {held && (
                <span
                  data-run-count=""
                  className={cn(
                    'text-meta text-ink-3 tabular-nums',
                    'group-hover/filter:text-ink-2 group-data-[state=on]/filter:text-ink-2',
                  )}
                >
                  {countOf(held, id)}
                </span>
              )}
            </ToggleChipItem>
          ))}
        </ToggleChipGroup>
      ) : (
        <Skeleton className="ml-1 h-6.5 w-64 max-w-full rounded-row" />
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            data-run-agent=""
            aria-label={t('runs.agentFilter', { agent: agent ?? t('runs.agentAll') })}
            className="ml-auto h-6.5 min-w-0 flex-none gap-1 rounded-row font-normal"
          >
            {/* a narrow panel keeps the room for the counts */}
            <span className="hidden max-w-40 truncate @min-[460px]:block">{agent ?? t('runs.agentAll')}</span>
            <UsersIcon className={cn('size-3.5 @min-[460px]:hidden', agent && 'text-ink')} />
            <ChevronDownIcon className="size-3 flex-none text-ink-3" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent width="md" align="end">
          <DropdownMenuRadioGroup
            value={agent ?? ''}
            onValueChange={(next) => onShow({ filter, agent: next || undefined })}
          >
            <DropdownMenuRadioItem value="">{t('runs.agentAll')}</DropdownMenuRadioItem>
            {agents.map((name) => (
              <DropdownMenuRadioItem key={name} value={name}>
                <span title={name} className="block min-w-0 truncate">
                  {name}
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
