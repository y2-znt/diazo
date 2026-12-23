import type { Run, RunState } from '../../../shared/runs'
import { runAgent } from '../../lib/runWords'
import { cn } from '@/lib/utils'
import { agentBrandOf, isDiazoAgent } from '../AgentIcon'
import { AgentTile } from '../ask/AskParts'
import { initials } from '../ui/avatar'
import { CheckIcon, PlugIcon } from '../ui/icons'

const HALO = 'shadow-[0_0_0_3px_color-mix(in_srgb,currentColor_24%,transparent)] bg-current'

/** Where a run stands as a small mark, always beside its words. Cyan is for an
 *  agent at work and nothing else. */
export function RunStateMark({ state, className }: { state: RunState; className?: string }) {
  return (
    <span aria-hidden data-run-mark={state} className={cn('grid size-4 flex-none place-items-center', className)}>
      {state === 'done' ? (
        <CheckIcon className="size-3.5 text-keep" strokeWidth={2} />
      ) : state === 'stopped' ? (
        <span className="size-2 bg-ink-3" style={{ borderRadius: 2 }} />
      ) : (
        <span
          className={cn(
            'size-2 rounded-pill',
            state === 'queued' && 'shadow-[inset_0_0_0_1.5px_var(--ink-3)]',
            state === 'running' && 'size-1.5 animate-[agent-pulse_1.6s_ease-in-out_infinite] bg-life',
            state === 'needs_input' && [HALO, 'text-warn'],
            state === 'needs_review' && [HALO, 'text-signal'],
            state === 'failed' && [HALO, 'text-danger'],
          )}
        />
      )}
    </span>
  )
}

/** Who a run is with, on Ask's tile: Diazo's face, a known agent's brand, the
 *  initials of any other, a plug while it waits for an outside agent. */
export function RunTile({ run }: { run: Run }) {
  const agent = runAgent(run)
  if (!agent)
    return (
      <AgentTile name="">
        <PlugIcon className="size-3.5" />
      </AgentTile>
    )
  const known = isDiazoAgent(agent) || agentBrandOf(agent) !== undefined
  return (
    <AgentTile name={agent} working={run.state === 'running'}>
      {known ? undefined : <span className="text-caption font-medium">{initials(agent)}</span>}
    </AgentTile>
  )
}
