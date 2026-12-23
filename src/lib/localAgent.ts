import { create } from 'zustand'
import { api, ApiError } from './api'
import { useStore } from './store'
import { catalogSender } from './catalogSender'
import {
  claudeCatalog,
  type ClaudeCatalogModel,
  type ClaudeRunOutput,
  type LocalAgentJob,
  type LocalAgentPreference,
  type LocalAgentResult,
} from '../../shared/localAgent'
import { fromClaudeCliResult } from '../../shared/usage'

type NativeStatus = {
  installed: boolean
  connected: boolean
  enabled: boolean
  email?: string
  plan?: string
  /** the Claude Code found is too old to report or complete a sign-in */
  outdated?: boolean
  cliPath?: string
  cliVersion?: string
  minVersion?: string
  /** chosen in Settings, what the login shell runs, or the newest install found */
  cliSource?: 'chosen' | 'shell' | 'found'
  /** a Claude Code chosen in Settings whose file is gone; the default runs meanwhile */
  chosenMissing?: string
  /** the models it lists; empty when it did not answer, absent from a shell that
   *  does not ask */
  models?: ClaudeCatalogModel[]
}
type Bridge = {
  __DOOP_CLAUDE_CLI__?: boolean
  __DOOP_CLAUDE_INSTALL__?: boolean
  __DOOP_CLAUDE_CHOOSE__?: boolean
  __TAURI__?: {
    core: { invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T> }
    event: { listen: <T>(name: string, callback: (event: { payload: T }) => void) => Promise<() => void> }
  }
}
const bridge = globalThis as Bridge
export const canInstallClaude = () => bridge.__DOOP_CLAUDE_INSTALL__ === true
export const hasLocalClaude = () => bridge.__DOOP_CLAUDE_CLI__ === true
export const canChooseClaude = () => bridge.__DOOP_CLAUDE_CHOOSE__ === true

export function invokeClaude<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!hasLocalClaude() || !bridge.__TAURI__)
    return Promise.reject(new Error('Update the Diazo desktop app to use local Claude.'))
  return bridge.__TAURI__.core.invoke<T>(command, args)
}

export const useLocalAgent = create<{
  preference: LocalAgentPreference | null
  native: NativeStatus | null
  running: boolean
  progress: string
  error: string
}>(() => ({ preference: null, native: null, running: false, progress: '', error: '' }))

/** The shell passes Claude Code's own lines on: what they mean is read here, so
 *  a new field needs no new desktop app. */
async function claudeStatus(userId: string, fresh: boolean): Promise<NativeStatus> {
  const { models, ...status } = await invokeClaude<Omit<NativeStatus, 'models'> & { models?: unknown }>(
    'claude_status',
    { userId, fresh },
  )
  return { ...status, ...(models === undefined ? {} : { models: claudeCatalog(models) }) }
}

/** `fresh` asks the login shell again for the `claude` it runs, and that one for
 *  its models (the Refresh button). */
export async function refreshLocalAgent(userId: string, fresh = false) {
  const [preference, native] = await Promise.all([
    api.localAgent(),
    hasLocalClaude() ? claudeStatus(userId, fresh) : Promise.resolve(null),
  ])
  useLocalAgent.setState({ preference, native })
  return { preference, native }
}

export async function selectLocalAgent(userId: string, preference: LocalAgentPreference) {
  if (preference.enabled) {
    await invokeClaude('claude_connect', { userId, enabled: true })
  }
  const saved = await api.setLocalAgent(preference)
  // Server routing is authoritative. Disabling local execution must not depend
  // on the installed CLI responding to a separate status request.
  useLocalAgent.setState({ preference: saved })
  if (preference.enabled) await refreshLocalAgent(userId)
  useStore.getState().allowanceChanged()
}

export async function disconnectLocalAgent(userId: string) {
  const current = useLocalAgent.getState().preference
  await api.setLocalAgent({ enabled: false, model: current?.model ?? 'default', effort: current?.effort })
  await invokeClaude('claude_stop')
  await invokeClaude('claude_connect', { userId, enabled: false })
  await refreshLocalAgent(userId)
  useStore.getState().allowanceChanged()
}

/** Lives above navigation. One random claimant per webview lifetime prevents
 * another device (or a reloaded page) from taking over a still-running process. */
export function startLocalAgent(userId: string): () => void {
  if (!hasLocalClaude()) return () => {}
  const deviceId = crypto.randomUUID()
  let disposed = false
  let polling = false
  let activeId: string | null = null
  let completed: { id: string; result: LocalAgentResult } | null = null
  const catalog = catalogSender<ClaudeCatalogModel>()
  let unlisten: (() => void) | undefined
  useLocalAgent.setState({ preference: null, native: null, running: false, progress: '', error: '' })
  bridge
    .__TAURI__!.event.listen<{ id: string; text: string }>('claude-progress', ({ payload }) => {
      if (!disposed && payload.id === activeId)
        useLocalAgent.setState((s) => ({ progress: (s.progress + payload.text).slice(-6000) }))
    })
    .then((stop) => {
      if (disposed) stop()
      else unlisten = stop
    })
    .catch(() => {})

  const launch = async (job: LocalAgentJob) => {
    activeId = job.id
    useLocalAgent.setState({ running: true, progress: '', error: '' })
    let result: LocalAgentResult
    try {
      const { cliUsage, ...output } = await invokeClaude<ClaudeRunOutput>('claude_run', { userId, job })
      const usage = fromClaudeCliResult(cliUsage, job.model)
      result = usage.length > 0 ? { ...output, usage } : output
    } catch (error) {
      result = { success: false, text: String(error) }
    }
    if (disposed) return
    result.text = result.text.slice(0, 100_000)
    completed = { id: job.id, result }
    useLocalAgent.setState({ running: false, progress: result.text, error: result.success ? '' : result.text })
  }

  const poll = async () => {
    if (disposed || polling) return
    polling = true
    try {
      const native = useLocalAgent.getState().native
      if (!native) {
        await refreshLocalAgent(userId)
        return
      }
      if (!native.enabled || !native.connected) return
      /* the poll does not wait for it: the next one carries what changed */
      if (catalog.due(native.models)) refreshLocalAgent(userId).catch(() => {})
      if (completed) {
        try {
          await api.finishLocalAgent(completed.id, deviceId, completed.result)
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 409)) throw error
        }
        completed = null
        activeId = null
      }
      const { job, enabled } = await catalog.poll(native.models, (list) => api.pollLocalAgent(deviceId, list))
      if (disposed) return
      if ((!enabled || !job || job.id !== activeId) && activeId) {
        await invokeClaude('claude_stop')
        return
      }
      if (job && !activeId) void launch(job)
    } catch (error) {
      if (!disposed) useLocalAgent.setState({ error: error instanceof Error ? error.message : String(error) })
    } finally {
      polling = false
    }
  }
  void poll()
  const timer = window.setInterval(() => {
    void poll()
  }, 3000)
  return () => {
    disposed = true
    window.clearInterval(timer)
    unlisten?.()
    // Revocation on the server follows lease expiry; never send the old user's
    // result using a newly signed-in browser session.
    invokeClaude('claude_stop').catch(() => {})
  }
}
