import { describe, expect, it } from 'vitest'
import type { RunnerOption, RunnerProvider } from '../shared/agentRunner.ts'
import { modelRole, searchModels, splitModels } from '../src/lib/modelLines.ts'

/* "*" flags what the connection puts first itself, as the server does */
const list = (...names: string[]): RunnerOption[] =>
  names.map((entry) => {
    const name = entry.replace(/^\*/, '')
    return { id: name.toLowerCase(), name, blurb: '', ...(entry.startsWith('*') ? { recommended: true } : {}) }
  })
const split = (models: RunnerOption[], picked?: string, provider: RunnerProvider = 'openai-key') => {
  const { front, more } = splitModels(provider, models, picked)
  return { front: front.map((m) => m.name), more: more.map((m) => m.name) }
}

/* what a ChatGPT plan lists, in no order of strength or age */
const CHATGPT = list(
  'GPT-6 Astra',
  'GPT-5.6 Luna',
  'GPT-6.3 Astra',
  'GPT-6.2 Astra',
  'GPT-6.2 Sol',
  'GPT-6.1 Terra',
  'GPT-6.1 Sol',
  'GPT-6 Luna',
)

describe('what a connection’s list opens on', () => {
  it('is the newest model of each line, wherever it stands in the list', () => {
    expect(split(CHATGPT)).toEqual({
      front: ['GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna'],
      more: ['GPT-6 Astra', 'GPT-5.6 Luna', 'GPT-6.2 Astra', 'GPT-6.1 Sol'],
    })
  })

  it('reads from the hardest tasks to the quickest edits, where every line says its use', () => {
    const claude = ['Haiku 4.5', 'Sonnet 5', 'Claude Fable 5.2', 'Claude Opus 5.6']
    expect(split(list(...claude)).front).toEqual(['Claude Fable 5.2', 'Claude Opus 5.6', 'Sonnet 5', 'Haiku 4.5'])
    /* one line of unknown use, and the list keeps the order it came in */
    expect(split(list('Claude Mythos 5.2', ...claude)).front).toEqual([
      'Claude Mythos 5.2',
      'Haiku 4.5',
      'Sonnet 5',
      'Claude Fable 5.2',
      'Claude Opus 5.6',
    ])
  })

  it('is what the connection puts first itself, where it says', () => {
    /* Claude Code: its current models, whatever else it still runs */
    const claude = list('*Opus 5.6', '*Fable 5.2', '*Sonnet 5.6', '*Haiku 5.5', 'Opus 5.5', 'Haiku 4.5', 'Mythos 5.2')
    expect(split(claude, undefined, 'claude-local')).toEqual({
      front: ['Fable 5.2', 'Opus 5.6', 'Sonnet 5.6', 'Haiku 5.5'],
      more: ['Opus 5.5', 'Haiku 4.5', 'Mythos 5.2'],
    })
    /* Devin: a model of each line, and not the same one at another speed */
    const devin = list(
      '*SWE-2.1',
      'SWE-2.1 Ultrafast',
      '*SWE-2',
      '*Claude Opus 5.6',
      '*Claude Opus 5.5',
      'Fusion (A + B)',
    )
    expect(split(devin, undefined, 'devin-local')).toEqual({
      front: ['SWE-2.1', 'Claude Opus 5.6'],
      more: ['SWE-2.1 Ultrafast', 'SWE-2', 'Claude Opus 5.5', 'Fusion (A + B)'],
    })
  })

  it('stops after eight lines', () => {
    const many = list(...'ABCDEFGHIJKL'.split('').map((letter) => `Maker ${letter}`))
    expect(split(many).front).toHaveLength(8)
    expect(split(many).more).toHaveLength(4)
  })

  it('counts a version by its numbers and not by its letters', () => {
    expect(split(list('GPT-6.9 Sol', 'GPT-6.10 Sol')).front).toEqual(['GPT-6.10 Sol'])
    expect(split(list('Claude Opus 5', 'Claude Opus 4.8')).front).toEqual(['Claude Opus 5'])
  })

  it('takes the model itself over its dated builds', () => {
    expect(split(list('GPT-6.3 Astra 2026-12-02', 'GPT-6.3 Astra')).front).toEqual(['GPT-6.3 Astra'])
    expect(split(list('DeepSeek V4.1 Flash 1017', 'DeepSeek V4.1 Flash 1214')).front).toEqual([
      'DeepSeek V4.1 Flash 1214',
    ])
  })

  it('always holds the pick, one the list does not know included', () => {
    expect(split(CHATGPT, 'gpt-6.1 sol')).toMatchObject({
      front: ['GPT-6.1 Sol', 'GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna'],
      more: ['GPT-6 Astra', 'GPT-5.6 Luna', 'GPT-6.2 Astra'],
    })
    expect(split(list('*SWE-2'), 'claude-opus-5-6', 'devin-local').front).toEqual(['Claude Opus 5.6', 'SWE-2'])
    /* a pick saved under a short name is the model that answers to it */
    const plan = [{ id: 'claude-opus-5-6', name: 'Opus 5.6', blurb: '', recommended: true, aliases: ['opus'] }]
    expect(split(plan, 'opus', 'claude-local')).toEqual({ front: ['Opus 5.6'], more: [] })
    expect(split(list('Mine', 'Other'), 'other').front).toEqual(['Mine', 'Other'])
  })

  it('folds nothing of a list a person wrote', () => {
    const own = list(...Array.from({ length: 20 }, (_, i) => `Model ${i + 1}`))
    expect(split(own, undefined, 'custom:gateway01')).toMatchObject({ front: own.map((m) => m.name), more: [] })
  })
})

describe('what a model is for', () => {
  it('goes by the line, so a new version says it from its first day', () => {
    expect(modelRole('Claude Opus 5.6')).toBe('complex')
    expect(modelRole('Opus')).toBe('complex')
    expect(modelRole('Claude Opus 7')).toBe('complex')
    expect(modelRole('GPT-6.3 Astra')).toBe('hardest')
    expect(modelRole('SWE-2 Flash')).toBe('quick')
  })

  it('says nothing of a line it does not know, nor of a model at another speed', () => {
    expect(modelRole('Muse Wonder')).toBeUndefined()
    expect(modelRole('Claude Opus 5.6 Fast')).toBeUndefined()
    expect(modelRole('Fusion (Claude Opus 5.6 + SWE-2.1 Medium)')).toBeUndefined()
  })
})

describe('the search', () => {
  it('finds every word in the name or the id, whatever joins them', () => {
    const models = [...CHATGPT, { id: 'openai/gpt-6.3-astra', name: 'Astra', blurb: '' }]
    const found = (query: string) => searchModels(models, query).map((m) => m.name)
    expect(found('gpt 6.3')).toEqual(['GPT-6.3 Astra', 'Astra'])
    expect(found('sol 6.1')).toEqual(['GPT-6.1 Sol'])
    expect(found('GPT-5')).toEqual(['GPT-5.6 Luna'])
    expect(found('nothing')).toEqual([])
  })
})
