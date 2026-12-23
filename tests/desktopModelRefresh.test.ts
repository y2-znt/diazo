// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CLAUDE_CODE_LISTED } from './claudeCodeList'

const api = vi.hoisted(() => ({
  localAgent: vi.fn(),
  pollLocalAgent: vi.fn(),
  acpAgent: vi.fn(),
  pollAcpAgent: vi.fn(),
}))
vi.mock('../src/lib/api', () => ({ api, ApiError: class extends Error {} }))
vi.mock('../src/lib/store', () => ({ useStore: { getState: () => ({ allowanceChanged: () => {} }) } }))
import { startLocalAgent } from '../src/lib/localAgent'
import { startAcpAgents } from '../src/lib/acpAgent'

/**
 * The desktop app stays open for days. The models its CLIs list are asked again
 * meanwhile, so one that came out since is offered without anyone pressing Refresh.
 */

const MINUTE = 60_000
const here = { installed: true, connected: true, enabled: true }
const invoke = vi.fn()
/** what the desktop sent with its polls, those that carried a list */
const listsOf = (poll: typeof api.pollLocalAgent, at: number) =>
  poll.mock.calls.flatMap((call) => (call[at] ? [(call[at] as { id: string }[]).map((model) => model.id)] : []))
const asked = (command: string) => invoke.mock.calls.filter(([name]) => name === command).length

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('__DOOP_CLAUDE_CLI__', true)
  vi.stubGlobal('__DOOP_ACP_AGENTS__', ['devin'])
  vi.stubGlobal('__TAURI__', { core: { invoke }, event: { listen: async () => () => {} } })
  api.localAgent.mockResolvedValue({ enabled: true, model: 'sonnet' })
  api.acpAgent.mockResolvedValue({ enabled: true, model: 'swe-2' })
  api.pollLocalAgent.mockResolvedValue({ job: null, enabled: true })
  api.pollAcpAgent.mockResolvedValue({ job: null, enabled: true })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('offers what Claude Code learnt since the app was opened', async () => {
  let models: unknown[] = CLAUDE_CODE_LISTED.filter((model) => model.value !== 'fable')
  invoke.mockImplementation(async (command: string) => (command === 'claude_status' ? { ...here, models } : undefined))
  const stop = startLocalAgent('alice')
  await vi.advanceTimersByTimeAsync(10 * MINUTE)
  models = [...CLAUDE_CODE_LISTED]
  await vi.advanceTimersByTimeAsync(10 * MINUTE)
  expect(asked('claude_status')).toBe(1)
  expect(listsOf(api.pollLocalAgent, 1)).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(11 * MINUTE)
  expect(asked('claude_status')).toBe(2)
  const [before, after, ...more] = listsOf(api.pollLocalAgent, 1)
  expect(before).not.toContain('claude-fable-5-2')
  expect(after).toContain('claude-fable-5-2')
  expect(more).toEqual([])
  stop()
})

it('asks a CLI that listed nothing again after a minute, and keeps polling when it fails', async () => {
  let models: unknown[] = []
  let broken = false
  invoke.mockImplementation(async (command: string) => {
    if (command !== 'acp_status') return undefined
    if (broken) throw new Error('the CLI did not start')
    return { ...here, models }
  })
  const stop = startAcpAgents('alice')
  await vi.advanceTimersByTimeAsync(MINUTE / 2)
  models = [{ id: 'swe-2', name: 'SWE-2', family: 'SWE-2' }]
  await vi.advanceTimersByTimeAsync(MINUTE)
  expect(listsOf(api.pollAcpAgent, 2)).toEqual([[], ['swe-2']])
  broken = true
  const polls = api.pollAcpAgent.mock.calls.length
  await vi.advanceTimersByTimeAsync(40 * MINUTE)
  expect(asked('acp_status')).toBe(3)
  expect(api.pollAcpAgent.mock.calls.length).toBeGreaterThan(polls + 700)
  expect(listsOf(api.pollAcpAgent, 2)).toHaveLength(2)
  stop()
})
