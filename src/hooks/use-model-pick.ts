import { resolveRunnerPick, type AgentRunner } from '../../shared/agentRunner'
import { toRunEffort, type RunEffort } from '../../shared/runs'
import { posthog } from '../lib/posthog'
import { useAgentRunners, useRunnerPick } from '../lib/runnerPick'

/** What the next ask runs on, for a line that only reads it. */
export function useResolvedPick() {
  const runners = useRunnerPick((s) => s.runners)
  const stored = useRunnerPick((s) => s.stored)
  return resolveRunnerPick(runners, stored)
}

/** The composer's model and effort: the person's pick met with what is
 *  connected, and the two ways to change it. Reads the connections again on
 *  every mount. */
export function useModelPick() {
  const answer = useAgentRunners()
  const { stored, setPick } = useRunnerPick()
  const resolved = useResolvedPick()

  function chooseModel(runner: AgentRunner, model: string) {
    /* the effort the person chose goes along, whatever this model makes of it:
       the next one may take it again */
    const effort = toRunEffort(stored?.effort)
    setPick({ provider: runner.provider, model, ...(effort ? { effort } : {}) })
    posthog.capture('agent_runner_picked', { provider: runner.provider, model, via: 'composer' })
  }

  function chooseEffort(effort: RunEffort) {
    if (!resolved) return
    setPick({ ...resolved.pick, effort })
    posthog.capture('agent_effort_changed', { effort, provider: resolved.runner.provider, via: 'composer' })
  }

  return { answer, stored, resolved, chooseModel, chooseEffort }
}
