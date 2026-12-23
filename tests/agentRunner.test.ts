import { describe, expect, it } from 'vitest'
import { parseRunnerPick, resolveRunnerPick, runnerKey, type AgentRunners } from '../shared/agentRunner.ts'
import { readStoredPick, RUNNER_PICK_KEY } from '../src/lib/runnerPick.ts'

const runners: AgentRunners = {
  runners: [
    {
      provider: 'claude-local',
      name: 'Claude',
      online: true,
      model: 'sonnet',
      /* the connection's own effort never decides for a card */
      effort: 'max',
      models: [
        { id: 'opus', name: 'Opus', blurb: '', notches: ['low', 'medium', 'high', 'max'] },
        { id: 'sonnet', name: 'Sonnet', blurb: '', notches: ['low', 'medium', 'high', 'max'] },
      ],
    },
    {
      provider: 'chatgpt',
      name: 'ChatGPT',
      email: 'alice@example.com',
      model: 'gpt-5.6-terra',
      models: [
        { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', blurb: '', notches: ['low', 'medium', 'high', 'max'] },
        { id: 'gpt-codex', name: 'GPT Codex', blurb: '', notches: ['low', 'medium', 'high'] },
        { id: 'gpt-pro', name: 'GPT Pro', blurb: '', notches: ['high'] },
        { id: 'gpt-4.1', name: 'GPT-4.1', blurb: '', notches: [] },
      ],
    },
  ],
  default: 'claude-local',
}

describe('parseRunnerPick', () => {
  it('keeps a well-formed pick and trims its ids', () => {
    expect(parseRunnerPick({ provider: 'chatgpt', model: ' gpt-5.6-sol ', effort: 'high' })).toEqual({
      provider: 'chatgpt',
      model: 'gpt-5.6-sol',
      effort: 'high',
    })
    expect(parseRunnerPick({ provider: 'claude-local' })).toEqual({ provider: 'claude-local' })
  })
  it('drops nonsense: an unknown connection, no object, oversized ids', () => {
    expect(parseRunnerPick({ provider: 'server' })).toBeUndefined()
    expect(parseRunnerPick('chatgpt')).toBeUndefined()
    expect(parseRunnerPick(null)).toBeUndefined()
    expect(parseRunnerPick({ provider: 'chatgpt', model: 'x'.repeat(121) })).toEqual({ provider: 'chatgpt' })
    expect(parseRunnerPick({ provider: 'chatgpt', model: 7 })).toEqual({ provider: 'chatgpt' })
  })
})

describe('runnerKey', () => {
  it('is empty for the Settings default and tells picks apart by every field', () => {
    expect(runnerKey(undefined)).toBe('')
    expect(runnerKey({ provider: 'chatgpt' })).not.toBe(runnerKey({ provider: 'chatgpt', model: 'a' }))
    expect(runnerKey({ provider: 'chatgpt', model: 'a' })).not.toBe(
      runnerKey({ provider: 'chatgpt', model: 'a', effort: 'low' }),
    )
    expect(runnerKey({ provider: 'chatgpt', model: 'a' })).toBe(runnerKey({ provider: 'chatgpt', model: 'a' }))
  })
})

describe('resolveRunnerPick', () => {
  const at = (model: string, effort?: string) =>
    resolveRunnerPick(runners, { provider: 'chatgpt', model, ...(effort ? { effort } : {}) })
  it('is the Settings default with its own model at Medium when nothing was picked', () => {
    expect(resolveRunnerPick(runners, null)?.pick).toEqual({
      provider: 'claude-local',
      model: 'sonnet',
      effort: 'medium',
    })
  })
  it('is the stored pick when its connection is still there', () => {
    expect(at('gpt-5.6-terra', 'max')?.pick).toEqual({ provider: 'chatgpt', model: 'gpt-5.6-terra', effort: 'max' })
  })
  it('reads an effort saved before the notches, and takes nonsense for none', () => {
    expect(at('gpt-5.6-terra', 'xhigh')?.pick.effort).toBe('max')
    expect(at('gpt-5.6-terra', 'bogus')?.pick.effort).toBe('medium')
  })
  it('carries the notch the model will run at, and none for a model with no control', () => {
    expect(at('gpt-codex', 'max')).toMatchObject({ notches: ['low', 'medium', 'high'], pick: { effort: 'high' } })
    expect(at('gpt-pro', 'low')?.pick.effort).toBe('high')
    expect(at('gpt-4.1', 'max')?.pick).toEqual({ provider: 'chatgpt', model: 'gpt-4.1' })
  })
  it('knows the notches of a model its connection does not list', () => {
    expect(at('gpt-5.6-sol', 'high')?.pick).toEqual({ provider: 'chatgpt', model: 'gpt-5.6-sol', effort: 'high' })
  })
  it('falls back to the default when the stored connection is gone', () => {
    const only: AgentRunners = { runners: [runners.runners[1]!], default: 'chatgpt' }
    expect(resolveRunnerPick(only, { provider: 'claude-local', model: 'opus' })?.pick).toEqual({
      provider: 'chatgpt',
      model: 'gpt-5.6-terra',
      effort: 'medium',
    })
  })
  it('takes the first connection when the default is the operator pilot', () => {
    expect(resolveRunnerPick({ ...runners, default: 'gemini-cloud' }, null)?.runner.provider).toBe('claude-local')
  })
  it('is nothing with no connection to pick from', () => {
    expect(resolveRunnerPick(null, null)).toBeUndefined()
    expect(resolveRunnerPick({ runners: [] }, { provider: 'chatgpt' })).toBeUndefined()
  })
})

describe('readStoredPick', () => {
  const storage = (value: string | null) => ({ getItem: (key: string) => (key === RUNNER_PICK_KEY ? value : null) })
  it('reads a saved pick and survives garbage', () => {
    expect(readStoredPick(storage(JSON.stringify({ provider: 'chatgpt', model: 'gpt-5.6-sol' })))).toEqual({
      provider: 'chatgpt',
      model: 'gpt-5.6-sol',
    })
    expect(readStoredPick(storage('{not json'))).toBeNull()
    expect(readStoredPick(storage(JSON.stringify({ provider: 'nope' })))).toBeNull()
    expect(readStoredPick(storage(null))).toBeNull()
    expect(readStoredPick(undefined)).toBeNull()
  })
})
