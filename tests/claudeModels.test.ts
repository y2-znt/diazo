import { describe, expect, it } from 'vitest'
import {
  claudeCatalog,
  claudeEffortLevels,
  claudeMenu,
  claudeModelName,
  CLAUDE_MODEL_ALIASES,
  isClaudeEffort,
  isClaudeModel,
  normalizeClaudeModel,
} from '../shared/localAgent'
import { CLAUDE_CODE_LISTED } from './claudeCodeList'

/**
 * Claude Code on the desktop runs whatever `--model` names. The menu is what it
 * lists itself, by exact id; a short name saved before still runs. The shell
 * checks the same shape rule again (claude.rs valid_model) before the value
 * becomes an argument.
 */
describe('Claude model preferences', () => {
  it.each([...CLAUDE_MODEL_ALIASES])('runs the short name %s as itself', (alias) => {
    expect(normalizeClaudeModel(alias)).toBe(alias)
  })

  it.each([
    'claude-fable-5-1',
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-haiku-4-5-20251001',
    'claude-opus-5-20260901',
  ])('keeps an exact id %s', (id) => {
    expect(isClaudeModel(id)).toBe(true)
    expect(normalizeClaudeModel(id)).toBe(id)
  })

  it.each([
    undefined,
    null,
    '',
    'unknown-model',
    'gpt-6',
    'claude-',
    'claude-Opus',
    'claude-opus 5',
    '--model',
    'claude-x'.padEnd(120, 'x'),
  ])('falls back to the default for %s', (saved) => {
    expect(isClaudeModel(saved)).toBe(false)
    expect(normalizeClaudeModel(saved)).toBe('sonnet')
  })

  it('knows the CLI effort levels and nothing else', () => {
    for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) expect(isClaudeEffort(level)).toBe(true)
    for (const level of ['default', '', 'HIGH', 'none', 3, undefined]) expect(isClaudeEffort(level)).toBe(false)
  })
})

describe('what Claude Code lists', () => {
  const catalog = claudeCatalog(CLAUDE_CODE_LISTED)

  it('is the menu, model for model, under the names and the ids it gave', () => {
    expect(claudeMenu(catalog).map(({ id, name }) => [id, name])).toEqual([
      ['claude-opus-5-6', 'Opus 5.6'],
      ['claude-fable-5-2', 'Fable 5.2'],
      ['claude-sonnet-5-6', 'Sonnet 5.6'],
      ['claude-haiku-5-5', 'Haiku 5.5'],
      ['claude-opus-5-5', 'Opus 5.5'],
      ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
      ['claude-opus-4-6', 'Opus 4.6'],
      ['claude-mythos-5-2', 'Mythos 5.2'],
    ])
    for (const { id } of catalog) expect(isClaudeModel(id)).toBe(true)
  })

  it('puts up front what Claude Code itself does', () => {
    const front = claudeMenu(catalog).filter((model) => model.recommended)
    expect(front.map((model) => model.name)).toEqual(['Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5'])
  })

  it('says which model a short name is today, its default included', () => {
    expect(catalog.map(({ name, aliases }) => [name, aliases]).slice(0, 5)).toEqual([
      ['Opus 5.6', ['opus', 'default']],
      ['Fable 5.2', ['fable']],
      ['Sonnet 5.6', ['sonnet']],
      ['Haiku 5.5', ['haiku']],
      ['Opus 5.5', undefined],
    ])
  })

  it('gives each model the effort levels it has', () => {
    expect(claudeEffortLevels('claude-opus-4-6', catalog)).toEqual(['low', 'medium', 'high', 'max'])
    expect(claudeEffortLevels('claude-haiku-4-5-20251001', catalog)).toEqual([])
    /* a short name has the levels of the model it is */
    expect(claudeEffortLevels('sonnet', catalog)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    /* a model it does not list is read off its id */
    expect(claudeEffortLevels('claude-opus-4-5', catalog)).toEqual([])
    expect(claudeEffortLevels('claude-opus-7', [])).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('reads a Claude Code from before it resolved its short names', () => {
    const old = claudeCatalog([
      { value: 'default', displayName: 'Default (recommended)', description: 'Opus 4.8 · Most capable' },
      { value: 'opus', displayName: 'Opus', description: 'Opus 4.8 · Most capable for complex work' },
      { value: 'haiku', displayName: 'Haiku', description: 'Fastest for quick answers' },
    ])
    expect(old.map(({ id, name, efforts }) => [id, name, efforts])).toEqual([
      ['opus', 'Opus 4.8', undefined],
      ['haiku', 'Haiku', undefined],
    ])
  })

  it('is nothing for an answer of another shape, and leaves out what --model would refuse', () => {
    for (const odd of [undefined, null, 'models', {}, [null, 3, { value: 7 }]]) expect(claudeCatalog(odd)).toEqual([])
    expect(claudeCatalog([{ value: 'opusplan', displayName: 'Opus Plan Mode' }, { value: '--flag' }])).toEqual([])
    expect(claudeCatalog(Array.from({ length: 300 }, (_, i) => ({ value: `claude-x-${i}` })))).toHaveLength(100)
  })
})

describe('the Plan’s menu before Claude Code has listed anything', () => {
  it('is the families by name, with no version it would be guessing', () => {
    expect(claudeMenu([]).map(({ id, name, recommended }) => [id, name, recommended])).toEqual([
      ['fable', 'Fable', undefined],
      ['opus', 'Opus', undefined],
      ['sonnet', 'Sonnet', undefined],
      ['haiku', 'Haiku', undefined],
    ])
  })
})

describe('claudeModelName', () => {
  it.each([
    ['claude-opus-5-6', 'Opus 5.6'],
    ['claude-fable-5', 'Fable 5'],
    ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-opus-5-20260901', 'Opus 5'],
    ['claude-sonnet-5.5', 'Sonnet 5.5'],
    ['opus', 'Opus'],
    ['default', 'Claude Code default'],
    ['claude-ledger', 'claude-ledger'],
  ])('reads %s as %s', (id, name) => {
    expect(claudeModelName(id)).toBe(name)
  })
})
