import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/**
 * Effort that does what it says (docs/effort.md): for every connection,
 * the field or argument each notch really sends, a model without an effort
 * control getting none, and the notch the run row records. Requests are
 * recorded and refused before they leave: no provider is ever called.
 */

const mocks = vi.hoisted(() => ({
  account: vi.fn(),
  plan: vi.fn(),
  acp: vi.fn(),
  start: vi.fn(async () => ({ success: true, text: '' })),
  /* what the Devin on the desktop lists: one id per model and effort */
  devin: [
    ...['low', 'medium', 'high', 'xhigh', 'max'].map((effort) => ({ id: `claude-opus-5-5-${effort}`, name: '' })),
    ...['medium', 'high', 'max'].map((effort) => ({ id: `swe-2-${effort}`, name: '' })),
  ],
}))
vi.mock('../server/db/index.ts', () => ({ db: { select: () => ({ from: () => ({ where: async () => [] }) }) } }))
vi.mock('../server/localAgentPreferences.ts', () => ({ getLocalAgentPreference: mocks.plan }))
vi.mock('../server/acpAgentPreferences.ts', () => ({ getAcpPreferences: mocks.acp }))
vi.mock('../server/localAgentRuns.ts', () => ({
  localAgentRuns: {
    online: () => true,
    catalog: (_userId: string, agent: string) => (agent === 'devin' ? mocks.devin : undefined),
    start: mocks.start,
  },
}))
vi.mock('../server/customProviderFetch.ts', () => ({
  customProvidersEnabled: () => true,
  customProviderFetch: (url: string, init: RequestInit) => fetch(url, init),
}))
vi.mock('../server/modelAccounts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/modelAccounts.ts')>()),
  getAccounts: async () => {
    const account = mocks.account() as object | undefined
    return account ? [{ enabled: true, connectedAt: 1, userId: 'alice', ...account }] : []
  },
}))

import { pickModel, serverDescriber } from '../server/agentModel.ts'
import type { RunnerPick, RunnerProvider } from '../shared/agentRunner.ts'
import {
  effortLevels,
  effortNotches,
  isEffortKnown,
  outputBudget,
  resolveEffort,
  type EffortLevel,
} from '../shared/effort.ts'
import { RUN_EFFORTS, type RunEffort } from '../shared/runs.ts'
import { DEEPSEEK_MODELS, KIMI_CODE_MODELS, KIMI_MODELS, OPENROUTER_MODELS } from '../shared/modelMenu.ts'
import { parseCustomProviderConfig } from '../shared/customProvider.ts'

const off = { enabled: false, model: 'default' }
let bodies: Record<string, unknown>[] = []

beforeEach(() => {
  bodies = []
  mocks.plan.mockResolvedValue(off)
  mocks.acp.mockResolvedValue({ devin: off, grok: off })
  mocks.account.mockReturnValue(undefined)
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return new Response('{"error":{"message":"recorded"}}', { status: 400 })
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  mocks.start.mockClear()
  unstubAllEnvs()
})

const TURN = { system: [{ text: 'Design' }], tools: [], messages: [], maxTokens: 16_000 }

const CUSTOM = 'custom:abcdefgh' as const
const customAccount = (apiType: 'openai-chat' | 'anthropic', efforts?: EffortLevel[]) => ({
  kind: CUSTOM,
  apiKey: 'k',
  custom: {
    name: 'Mine',
    apiType,
    baseUrl: 'https://llm.example.com',
    models: [{ id: 'm', vision: true, ...(efforts ? { efforts } : {}) }],
  },
})

/** Connect one provider the way its own Settings would. */
function connect(provider: RunnerProvider, custom?: ReturnType<typeof customAccount>) {
  if (provider === 'claude-local') mocks.plan.mockResolvedValue({ enabled: true, model: 'sonnet' })
  else if (provider === 'grok-local')
    mocks.acp.mockResolvedValue({ devin: off, grok: { enabled: true, model: 'default' } })
  else if (provider === 'devin-local')
    mocks.acp.mockResolvedValue({ devin: { enabled: true, model: 'default' }, grok: off })
  else if (custom) mocks.account.mockReturnValue(custom)
  else if (provider === 'chatgpt')
    mocks.account.mockReturnValue({
      kind: 'chatgpt',
      accessToken: 't',
      refreshToken: 'r',
      expiresAt: Date.now() + 3_600_000,
    })
  else mocks.account.mockReturnValue({ kind: provider, apiKey: 'k' })
}

const EFFORT_FIELDS = ['reasoning', 'reasoning_effort', 'output_config']

/** What one pick puts on the wire (or on the CLI), and the notch it records. */
async function sent(pick: RunnerPick): Promise<{ wire: unknown; recorded: RunEffort | undefined }> {
  const model = await pickModel('alice', pick)
  if (!model) throw new Error('nothing to run on')
  expect(model.provider).toBe(pick.provider)
  if (model.runHarness) {
    await model.runHarness({ canvasId: 'c', prompt: '', system: '', tools: [], maxTurns: 1, execute: vi.fn() })
    const [, args] = mocks.start.mock.calls.at(-1) as unknown as [string, { model: string; effort?: string }]
    return { wire: { model: args.model, ...(args.effort ? { effort: args.effort } : {}) }, recorded: model.effort }
  }
  await model.run(TURN).catch(() => {})
  const body = bodies.at(-1) ?? {}
  expect(body.model).toBe(pick.model)
  return {
    wire: Object.fromEntries(Object.entries(body).filter(([key]) => EFFORT_FIELDS.includes(key))),
    recorded: model.effort,
  }
}

const responses = (effort: string) => ({ reasoning: { effort } })
const chatgpt = (effort: string) => ({ reasoning: { effort, summary: 'auto' } })
const claude = (effort: string) => ({ output_config: { effort } })
const chat = (reasoning_effort: string) => ({ reasoning_effort })

/* connection, model, how a level goes out, the level per notch (low, medium,
   high, max) and the notch the row records for each */
type Row = [
  provider: RunnerProvider,
  model: string,
  field: (level: string) => unknown,
  levels: [string, string, string, string],
  recorded: [RunEffort, RunEffort, RunEffort, RunEffort],
  notches: RunEffort[],
]
const ALL: RunEffort[] = ['low', 'medium', 'high', 'max']
const as = <T extends [RunEffort, RunEffort, RunEffort, RunEffort]>(...notches: T) => notches

const TABLE: Row[] = [
  ['chatgpt', 'gpt-5.6-terra', chatgpt, ['low', 'medium', 'high', 'max'], as('low', 'medium', 'high', 'max'), ALL],
  ['openai-key', 'gpt-6-astra', responses, ['low', 'medium', 'high', 'max'], as('low', 'medium', 'high', 'max'), ALL],
  ['openai-key', 'gpt-5.4', responses, ['low', 'medium', 'high', 'xhigh'], as('low', 'medium', 'high', 'max'), ALL],
  [
    'openai-key',
    'gpt-5.1-codex',
    responses,
    ['low', 'medium', 'high', 'high'],
    as('low', 'medium', 'high', 'high'),
    ['low', 'medium', 'high'],
  ],
  [
    'openai-key',
    'gpt-5.5-pro',
    responses,
    ['medium', 'medium', 'high', 'xhigh'],
    as('medium', 'medium', 'high', 'max'),
    ['medium', 'high', 'max'],
  ],
  ['anthropic-key', 'claude-opus-5', claude, ['low', 'medium', 'high', 'max'], as('low', 'medium', 'high', 'max'), ALL],
  [
    'anthropic-key',
    'claude-opus-4-5',
    claude,
    ['low', 'medium', 'high', 'high'],
    as('low', 'medium', 'high', 'high'),
    ['low', 'medium', 'high'],
  ],
  [
    'gemini-key',
    'gemini-3.7-flash',
    chat,
    ['low', 'medium', 'high', 'high'],
    as('low', 'medium', 'high', 'high'),
    ['low', 'medium', 'high'],
  ],
  ['gemini-key', 'gemini-4-neon', chat, ['low', 'medium', 'high', 'xhigh'], as('low', 'medium', 'high', 'max'), ALL],
  [
    'openrouter-key',
    'moonshotai/kimi-k3',
    responses,
    ['low', 'high', 'high', 'max'],
    as('low', 'high', 'high', 'max'),
    ['low', 'high', 'max'],
  ],
  [
    'openrouter-key',
    'qwen/qwen3.8-max-0902',
    responses,
    ['low', 'medium', 'high', 'xhigh'],
    as('low', 'medium', 'high', 'max'),
    ALL,
  ],
  [
    'openrouter-key',
    'deepseek/deepseek-v4-pro',
    responses,
    ['high', 'high', 'high', 'xhigh'],
    as('high', 'high', 'high', 'max'),
    ['high', 'max'],
  ],
  [
    'deepseek-key',
    'deepseek-flash',
    chat,
    ['low', 'high', 'high', 'max'],
    as('low', 'high', 'high', 'max'),
    ['low', 'high', 'max'],
  ],
  [
    'kimi-key',
    'kimi-k3.1-pro',
    chat,
    ['low', 'high', 'high', 'max'],
    as('low', 'high', 'high', 'max'),
    ['low', 'high', 'max'],
  ],
  [
    'kimi-code',
    'k3.1-pro',
    chat,
    ['low', 'high', 'high', 'max'],
    as('low', 'high', 'high', 'max'),
    ['low', 'high', 'max'],
  ],
  [
    'claude-local',
    'opus',
    (effort) => ({ model: 'opus', effort }),
    ['low', 'medium', 'high', 'max'],
    as('low', 'medium', 'high', 'max'),
    ALL,
  ],
  [
    'grok-local',
    'grok-4.7',
    (effort) => ({ model: 'grok-4.7', effort }),
    ['low', 'medium', 'high', 'xhigh'],
    as('low', 'medium', 'high', 'max'),
    ALL,
  ],
  [
    'grok-local',
    'grok-4.5',
    (effort) => ({ model: 'grok-4.5', effort }),
    ['low', 'medium', 'high', 'high'],
    as('low', 'medium', 'high', 'high'),
    ['low', 'medium', 'high'],
  ],
]

describe('what each notch sends', () => {
  it.each(TABLE)('%s · %s', async (provider, model, field, levels, recorded, notches) => {
    connect(provider)
    for (const [i, effort] of RUN_EFFORTS.entries()) {
      expect(await sent({ provider, model, effort }), effort).toEqual({
        wire: field(levels[i]!),
        recorded: recorded[i],
      })
    }
    /* nothing asked is Medium */
    expect(await sent({ provider, model })).toEqual({ wire: field(levels[1]), recorded: recorded[1] })
    expect(effortNotches(effortLevels(provider, model))).toEqual(notches)
  })

  it('writes a Devin effort into the model id, the family’s own steps only', async () => {
    connect('devin-local')
    const run = (model: string, effort?: string) =>
      sent({ provider: 'devin-local', model, ...(effort ? { effort } : {}) })
    expect(await run('claude-opus-5-5', 'low')).toEqual({ wire: { model: 'claude-opus-5-5-low' }, recorded: 'low' })
    expect(await run('claude-opus-5-5')).toEqual({ wire: { model: 'claude-opus-5-5-medium' }, recorded: 'medium' })
    expect(await run('claude-opus-5-5', 'max')).toEqual({ wire: { model: 'claude-opus-5-5-max' }, recorded: 'max' })
    /* SWE-2 has no Low: it runs, and is recorded, at Medium */
    expect(await run('swe-2', 'low')).toEqual({ wire: { model: 'swe-2-medium' }, recorded: 'medium' })
    /* a pinned variant is what it is, whatever was asked */
    expect(await run('swe-2-high', 'low')).toEqual({ wire: { model: 'swe-2-high' }, recorded: 'high' })
    expect(await run('default', 'max')).toEqual({ wire: { model: 'default' }, recorded: undefined })
  })

  it('sends a custom provider the levels its person declared, over either API', async () => {
    connect(CUSTOM, customAccount('openai-chat', ['low', 'high']))
    expect(await sent({ provider: CUSTOM, model: 'm', effort: 'max' })).toEqual({
      wire: chat('high'),
      recorded: 'high',
    })
    connect(CUSTOM, customAccount('anthropic', ['low', 'medium', 'max']))
    expect(await sent({ provider: CUSTOM, model: 'm' })).toEqual({ wire: claude('medium'), recorded: 'medium' })
    expect(await sent({ provider: CUSTOM, model: 'm', effort: 'max' })).toEqual({
      wire: claude('max'),
      recorded: 'max',
    })
  })
})

describe('a model with no effort control', () => {
  it.each<[RunnerProvider, string]>([
    ['anthropic-key', 'claude-haiku-4-5-20251001'],
    ['anthropic-key', 'claude-sonnet-4-5'],
    ['openrouter-key', 'moonshotai/kimi-k2.6'],
    ['openrouter-key', 'minimax/minimax-m3'],
    ['gemini-key', 'gemini-2.0-flash'],
  ])('%s · %s gets no field, reports no notch and records none', async (provider, model) => {
    connect(provider)
    expect(await sent({ provider, model, effort: 'max' })).toEqual({ wire: {}, recorded: undefined })
    expect(effortNotches(effortLevels(provider, model))).toEqual([])
  })

  it('is what a desktop CLI is told too', async () => {
    connect('claude-local')
    expect(await sent({ provider: 'claude-local', model: 'claude-haiku-4-5', effort: 'high' })).toEqual({
      wire: { model: 'claude-haiku-4-5' },
      recorded: undefined,
    })
    connect('grok-local')
    expect(await sent({ provider: 'grok-local', model: 'grok-4.20', effort: 'high' })).toEqual({
      wire: { model: 'grok-4.20' },
      recorded: undefined,
    })
  })

  it('is what a custom model is until its person says otherwise', async () => {
    connect(CUSTOM, customAccount('openai-chat'))
    expect(await sent({ provider: CUSTOM, model: 'm', effort: 'high' })).toEqual({ wire: {}, recorded: undefined })
  })
})

describe('what a choice means', () => {
  it('keeps a pick saved as xhigh, and reads anything else through its notch', async () => {
    connect('openai-key')
    expect(await sent({ provider: 'openai-key', model: 'gpt-6-astra', effort: 'xhigh' })).toEqual({
      wire: responses('xhigh'),
      recorded: 'max',
    })
    connect('grok-local')
    expect(await sent({ provider: 'grok-local', model: 'grok-4.7', effort: 'xhigh' })).toMatchObject({
      wire: { effort: 'xhigh' },
      recorded: 'max',
    })
    connect('openai-key')
    expect(await sent({ provider: 'openai-key', model: 'gpt-6-astra', effort: 'turbo' })).toEqual({
      wire: responses('medium'),
      recorded: 'medium',
    })
  })

  it('runs work without a pick at the effort set in Settings, else at Medium', async () => {
    mocks.account.mockReturnValue({ kind: 'openai-key', apiKey: 'k', model: 'gpt-5.6-sol', effort: 'high' })
    expect((await pickModel('alice'))?.effort).toBe('high')
    mocks.plan.mockResolvedValue({ enabled: true, model: 'opus', effort: 'xhigh' })
    mocks.account.mockReturnValue(undefined)
    const plan = await pickModel('alice')
    expect(plan).toMatchObject({ effort: 'max', label: 'Claude CLI (opus, xhigh effort)' })
    mocks.plan.mockResolvedValue({ enabled: true, model: 'opus' })
    expect(await pickModel('alice')).toMatchObject({ effort: 'medium', label: 'Claude CLI (opus, medium effort)' })
  })

  it('leaves a deep turn room to think, within what every such model may write', async () => {
    connect('anthropic-key')
    for (const [effort, tokens] of [
      ['medium', 16_000],
      ['high', 32_000],
      ['max', 64_000],
    ] as const) {
      await sent({ provider: 'anthropic-key', model: 'claude-opus-5', effort })
      expect(bodies.at(-1)?.max_tokens, effort).toBe(tokens)
    }
    /* never past the ceiling, never below what the caller asked, and nothing
       changes for a model that does not think on demand */
    expect(outputBudget(32_000, 'max')).toBe(64_000)
    expect(outputBudget(100_000, 'max')).toBe(100_000)
    expect(outputBudget(16_000, undefined)).toBe(16_000)
  })
})

describe('the server’s own tier', () => {
  it('runs the Claude API at Medium, and describes images on a model without the control', async () => {
    stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test')
    const tier = await pickModel()
    expect(tier).toMatchObject({ provider: 'anthropic', effort: 'medium' })
    await tier!.run(TURN).catch(() => {})
    expect(bodies.at(-1)).toMatchObject(claude('medium'))
    const describer = serverDescriber('anthropic')
    expect(describer?.effort).toBeUndefined()
    await describer!.run(TURN).catch(() => {})
    expect(bodies.at(-1)).not.toHaveProperty('output_config')
  })

  it('sends an Azure deployment the effort its operator set, and none otherwise', async () => {
    const azure = async (effort: string | undefined) => {
      vi.resetModules()
      vi.stubEnv('AZURE_OPENAI_ENDPOINT', 'https://x.openai.azure.com')
      vi.stubEnv('AZURE_OPENAI_DEPLOYMENT', 'mine')
      vi.stubEnv('AZURE_OPENAI_API_KEY', 'k')
      vi.stubEnv('AZURE_OPENAI_REASONING_EFFORT', effort)
      const model = (await import('../server/agentModel.ts')).serverDescriber('azure')
      await model!.run(TURN).catch(() => {})
      return { wire: bodies.at(-1)?.reasoning, recorded: model!.effort }
    }
    expect(await azure('xhigh')).toEqual({ wire: { effort: 'xhigh' }, recorded: 'max' })
    expect(await azure(undefined)).toEqual({ wire: undefined, recorded: undefined })
  })
})

describe('the levels themselves', () => {
  it('has every roster model written down', () => {
    for (const [provider, roster] of [
      ['openrouter-key', OPENROUTER_MODELS],
      ['deepseek-key', DEEPSEEK_MODELS],
      ['kimi-key', KIMI_MODELS],
      ['kimi-code', KIMI_CODE_MODELS],
    ] as const) {
      for (const model of roster) expect(isEffortKnown(provider, model.id), model.id).toBe(true)
    }
  })

  it.each<[Parameters<typeof effortLevels>[0], string, string]>([
    ['openai-key', 'gpt-5.6-sol', 'none low medium high xhigh max'],
    ['openai-key', 'gpt-6.2-sol', 'low medium high xhigh max'],
    ['openai-key', 'gpt-7', 'low medium high xhigh max'],
    ['openai-key', 'gpt-5.10', 'low medium high xhigh max'],
    ['openai-key', 'gpt-5.2-codex', 'low medium high xhigh'],
    ['openai-key', 'gpt-5.1', 'none low medium high'],
    ['openai-key', 'gpt-5-mini', 'minimal low medium high'],
    ['openai-key', 'gpt-5-pro', 'high'],
    ['openai-key', 'gpt-5.2-chat-latest', ''],
    ['openai-key', 'o4-mini', 'low medium high'],
    ['anthropic-key', 'claude-fable-5-2', 'low medium high xhigh max'],
    ['anthropic-key', 'claude-haiku-5-5', 'low medium high xhigh max'],
    ['anthropic-key', 'claude-opus-4-7', 'low medium high xhigh max'],
    ['anthropic-key', 'claude-opus-4-6', 'low medium high max'],
    ['anthropic-key', 'claude-sonnet-4-6', 'low medium high max'],
    ['anthropic-key', 'claude-opus-4-5-20251101', 'low medium high'],
    ['anthropic-key', 'claude-opus-4-20250514', ''],
    ['anthropic-key', 'claude-3-7-sonnet-latest', ''],
    ['claude-local', 'claude-opus-4-5', ''],
    ['claude-local', 'default', 'low medium high xhigh max'],
    ['grok-local', 'grok-4.3', 'low medium'],
    ['gemini-key', 'gemini-3-pro-preview', 'low high'],
    ['gemini-key', 'gemini-flash-latest', 'low medium high'],
    ['gemini-cloud', 'gemini-3.7-flash', ''],
    ['azure', 'mine', ''],
  ])('%s · %s takes [%s]', (provider, model, levels) => {
    expect(effortLevels(provider, model).join(' ')).toBe(levels)
  })

  it('sends a server default of none only where the model takes it', () => {
    expect(resolveEffort(effortLevels('openai-key', 'gpt-5.6-sol'), 'none')).toEqual({ level: 'none', notch: 'low' })
    expect(resolveEffort(effortLevels('openai-key', 'gpt-6-astra'), 'none')).toEqual({ level: 'low', notch: 'low' })
  })

  it('checks and orders the levels declared for a custom model', () => {
    const parse = (efforts: unknown) =>
      parseCustomProviderConfig({
        name: 'Mine',
        apiType: 'openai-chat',
        baseUrl: 'https://llm.example.com',
        models: [{ id: 'm', vision: true, efforts }],
      })
    expect(parse(['high', 'low', 'high'])).toMatchObject({ value: { models: [{ efforts: ['low', 'high'] }] } })
    expect(parse(['turbo'])).toMatchObject({ ok: false })
    const none = parse([])
    expect(none.ok && none.value.models[0]).not.toHaveProperty('efforts')
  })
})
