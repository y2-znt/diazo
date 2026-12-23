import { afterEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  plan: vi.fn(),
  acp: vi.fn(),
  accounts: vi.fn(async (): Promise<unknown[]> => []),
  online: vi.fn(),
  catalog: vi.fn((): unknown[] | undefined => undefined),
  start: vi.fn(),
}))
/* no default marked: the fallback order decides */
vi.mock('../server/db/index.ts', () => ({ db: { select: () => ({ from: () => ({ where: async () => [] }) }) } }))
vi.mock('../server/localAgentPreferences.ts', () => ({ getLocalAgentPreference: mocks.plan }))
vi.mock('../server/acpAgentPreferences.ts', () => ({ getAcpPreferences: mocks.acp }))
vi.mock('../server/modelAccounts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/modelAccounts.ts')>()),
  getAccounts: mocks.accounts,
}))
vi.mock('../server/localAgentRuns.ts', () => ({
  localAgentRuns: { online: mocks.online, catalog: mocks.catalog, start: mocks.start },
}))
import { pickModel } from '../server/agentModel.ts'
import { listRunners } from '../server/agentRunners.ts'
import { resolveDefault } from '../server/agentDefaults.ts'
import type { LocalAgentRuns, LocalHarnessRequest } from '../server/localAgentRuns.ts'
import type { ModelAccount } from '../server/modelAccounts.ts'
import {
  acpMenu,
  acpRunArgs,
  devinFamilies,
  devinModelId,
  devinModelName,
  grokModelName,
  grokModels,
  isAcpModel,
  type AcpCatalogModel,
} from '../shared/acpAgent.ts'
import { isLocalRunner, isRunnerProvider, parseRunnerPick, RUNNER_NAMES } from '../shared/agentRunner.ts'
import { fromAcpUsage } from '../shared/usage.ts'

const { LocalAgentRuns: RealRuns } =
  await vi.importActual<typeof import('../server/localAgentRuns.ts')>('../server/localAgentRuns.ts')

afterEach(() => {
  vi.clearAllMocks()
  mocks.accounts.mockResolvedValue([])
  mocks.catalog.mockReturnValue(undefined)
})

const off = { enabled: false, model: 'default' }
const prefs = (devin: object = off, grok: object = off) => ({ devin, grok })

/* `devin models` as the shell reports it (acp.rs parse_devin_models) */
const DEVIN_CATALOG: AcpCatalogModel[] = [
  { id: 'adaptive', name: 'Adaptive', family: 'Adaptive' },
  { id: 'swe-2-high', name: 'SWE-2 High', family: 'SWE-2' },
  { id: 'swe-2-medium', name: 'SWE-2 Medium', family: 'SWE-2' },
  { id: 'swe-2-max', name: 'SWE-2 Max', family: 'SWE-2' },
  { id: 'swe-2-max-lightning', name: 'SWE-2 Max Ultrafast', family: 'SWE-2' },
  { id: 'gpt-6-sol-low', name: 'GPT-6 Sol Low Thinking', family: 'GPT-6 Sol' },
  { id: 'gpt-6-sol-high', name: 'GPT-6 Sol High Thinking', family: 'GPT-6 Sol' },
  { id: 'gpt-6-sol-none', name: 'GPT-6 Sol No Thinking', family: 'GPT-6 Sol' },
]

/* lines of a real list (Devin 3000.17), one model of each shape it uses */
const DEVIN_SHAPES: AcpCatalogModel[] = [
  ['swe-2-1', 'SWE-2.1'],
  ['swe-2-1-low', 'SWE-2.1 Low'],
  ['swe-2-1-max', 'SWE-2.1 Max'],
  ['swe-2-1-lightning', 'SWE-2.1 Ultrafast'],
  ['swe-2-1-low-lightning', 'SWE-2.1 Ultrafast Low'],
  ['swe-2-1-max-lightning', 'SWE-2.1 Ultrafast Max'],
  ['swe-2-high-lightning', 'SWE-2 High Ultrafast'],
  ['gpt-6-3-astra-low', 'GPT-6.3 Astra Low Thinking'],
  ['gpt-6-3-astra-xhigh', 'GPT-6.3 Astra XHigh Thinking'],
  ['gpt-6-3-astra-low-priority', 'GPT-6.3 Astra Low Thinking Fast'],
  ['gpt-6-sol-none-priority', 'GPT-6 Sol No Thinking Fast'],
  ['glm-5-2', 'GLM-5.2 High'],
  ['glm-5-2-max', 'GLM-5.2 Max'],
  ['glm-5-2-1m', 'GLM-5.2 High 1M'],
  ['glm-5-2-max-1m', 'GLM-5.2 Max 1M'],
  ['fusion-claude-opus-5-6-medium-sidekick-swe-2-1-medium', 'Fusion (Claude Opus 5.6 Medium + SWE-2.1 Medium)'],
  ['fusion-claude-opus-5-6-xhigh-sidekick-swe-2-1-medium', 'Fusion (Claude Opus 5.6 XHigh + SWE-2.1 Medium)'],
  ['fusion-claude-opus-5-5-high-fast-sidekick-glm-5-2', 'Fusion (Claude Opus 5.5 High Fast + GLM-5.2 High)'],
].map(([id, name]) => ({ id: id!, name: name! }))

describe('the ACP model menus', () => {
  it('folds Devin variants into families whose effort is a suffix', () => {
    const families = devinFamilies(DEVIN_CATALOG)
    const swe = families.find((f) => f.id === 'swe-2')
    expect(swe).toMatchObject({ name: 'SWE-2', efforts: ['medium', 'high', 'max'] })
    expect(families.find((f) => f.id === 'gpt-6-sol')).toMatchObject({ name: 'GPT-6 Sol', efforts: ['low', 'high'] })
    /* the same model at another speed is a family of its own, its effort a step */
    expect(families.find((f) => f.id === 'swe-2-lightning')).toMatchObject({
      name: 'SWE-2 Ultrafast',
      efforts: ['max'],
    })
    /* a suffix that is no effort is a model of its own, with no dial */
    expect(families.find((f) => f.id === 'gpt-6-sol-none')).toMatchObject({
      name: 'GPT-6 Sol No Thinking',
      efforts: [],
    })
    expect(families.find((f) => f.id === 'adaptive')).toMatchObject({ name: 'Adaptive', efforts: [] })
    /* the CLI's order, and nothing it did not list */
    expect(families.map((f) => f.id)).toEqual(['adaptive', 'swe-2', 'swe-2-lightning', 'gpt-6-sol', 'gpt-6-sol-none'])
    expect(devinFamilies()).toEqual([])
  })
  it('composes the Devin model id at the effort step the pick means', () => {
    const families = devinFamilies(DEVIN_CATALOG)
    expect(devinModelId('swe-2', 'high', families)).toBe('swe-2-high')
    expect(devinModelId('swe-2', 'xhigh', families)).toBe('swe-2-max')
    expect(devinModelId('swe-2', 'low', families)).toBe('swe-2-medium')
    /* no pick: Medium, or the family's step for it */
    expect(devinModelId('swe-2', undefined, families)).toBe('swe-2-medium')
    expect(devinModelId('gpt-6-sol', undefined, families)).toBe('gpt-6-sol-high')
    expect(devinModelId('adaptive', 'max', families)).toBe('adaptive')
    /* at another speed the step sits before it */
    expect(devinModelId('swe-2-lightning', 'low', families)).toBe('swe-2-max-lightning')
    /* a pinned variant id and the CLI's own default go through as they are */
    expect(devinModelId('swe-2-max-lightning', 'low', families)).toBe('swe-2-max-lightning')
    expect(devinModelId('default', 'high', families)).toBe('default')
    /* a model it does not list is not given a step it may not have */
    expect(devinModelId('claude-opus-5-5', 'max', families)).toBe('claude-opus-5-5')
    expect(acpRunArgs('devin', 'swe-2-max', 'low')).toEqual({ model: 'swe-2-max' })
  })
  it('gives each Devin model one entry per speed, named as the CLI names it', () => {
    expect(devinFamilies(DEVIN_SHAPES).map(({ id, name, efforts }) => [id, name, efforts.join(' ')])).toEqual([
      ['swe-2-1', 'SWE-2.1', 'low max'],
      ['swe-2-1-lightning', 'SWE-2.1 Ultrafast', 'low max'],
      ['swe-2-lightning', 'SWE-2 Ultrafast', 'high'],
      ['gpt-6-3-astra', 'GPT-6.3 Astra', 'low xhigh'],
      ['gpt-6-3-astra-priority', 'GPT-6.3 Astra Fast', 'low'],
      ['gpt-6-sol-none-priority', 'GPT-6 Sol No Thinking Fast', ''],
      /* a bare id whose name alone says its step */
      ['glm-5-2', 'GLM-5.2', 'high max'],
      ['glm-5-2-1m', 'GLM-5.2 1M', 'high max'],
      /* two models on one task: the effort is the lead's */
      ['fusion-claude-opus-5-6-sidekick-swe-2-1-medium', 'Fusion (Claude Opus 5.6 + SWE-2.1 Medium)', 'medium xhigh'],
      ['fusion-claude-opus-5-5-fast-sidekick-glm-5-2', 'Fusion (Claude Opus 5.5 Fast + GLM-5.2 High)', 'high'],
    ])
  })
  it('sends only ids the Devin CLI listed, at any effort', () => {
    const ids = DEVIN_SHAPES.map((model) => model.id)
    for (const { id } of devinFamilies(DEVIN_SHAPES))
      for (const effort of [undefined, 'low', 'medium', 'high', 'xhigh', 'max'])
        expect(ids, `${id} at ${effort}`).toContain(acpRunArgs('devin', id, effort, DEVIN_SHAPES).model)
    expect(acpRunArgs('devin', 'glm-5-2-1m', 'high', DEVIN_SHAPES)).toEqual({ model: 'glm-5-2-1m' })
    expect(acpRunArgs('devin', 'fusion-claude-opus-5-6-sidekick-swe-2-1-medium', 'max', DEVIN_SHAPES)).toEqual({
      model: 'fusion-claude-opus-5-6-xhigh-sidekick-swe-2-1-medium',
    })
  })
  it('names a Devin id a person can read while its CLI is away', () => {
    expect(devinModelName('default')).toBe('Devin default')
    expect(devinModelName('swe-2')).toBe('SWE-2')
    expect(devinModelName('swe-2-1')).toBe('SWE-2.1')
    expect(devinModelName('claude-opus-5-6')).toBe('Claude Opus 5.6')
    expect(devinModelName('gpt-6-3-astra')).toBe('GPT-6.3 Astra')
    /* a longer number is a date, not a version */
    expect(devinModelName('claude-haiku-4-5-20251001')).toBe('Claude Haiku 4.5 20251001')
    expect(devinModelName('fusion-claude-opus-5-6-sidekick-swe-2-1-medium')).toBe(
      'Fusion (Claude Opus 5.6 + SWE-2.1 Medium)',
    )
  })
  it('puts up front the model each heading of the list is about', () => {
    const list = (rows: [string, string, string][]) => rows.map(([id, name, family]) => ({ id, name, family }))
    const { models } = acpMenu(
      'devin',
      list([
        ['swe-2-1-low', 'SWE-2.1 Low', 'SWE-2.1'],
        ['swe-2-1-low-lightning', 'SWE-2.1 Ultrafast Low', 'SWE-2.1'],
        ['gpt-6-sol-high', 'GPT-6 Sol High Thinking', 'GPT-6 Sol'],
        ['gpt-6-sol-none', 'GPT-6 Sol No Thinking', 'GPT-6 Sol'],
        ['fusion-swe-2-1-high-sidekick-glm-5-2', 'Fusion (SWE-2.1 High + GLM-5.2 High)', 'Fusion'],
      ]),
    )
    expect(models.map((m) => [m.name, m.recommended])).toEqual([
      ['SWE-2.1', true],
      ['SWE-2.1 Ultrafast', undefined],
      ['GPT-6 Sol', true],
      ['GPT-6 Sol No Thinking', undefined],
      ['Fusion (SWE-2.1 + GLM-5.2 High)', undefined],
    ])
  })
  it('lists the Grok models of the CLI and no other, with its effort as a flag', () => {
    const models = grokModels([
      { id: 'grok-4.7-build-fast', name: 'grok-4.7-build-fast' },
      { id: 'grok-4.7', name: 'grok-4.7', default: true },
      { id: 'grok-5-preview', name: 'Grok 5 (preview)' },
      { id: 'Bad Id', name: 'x' },
    ])
    expect(models.map(({ id, name, aliases }) => [id, name, aliases])).toEqual([
      ['grok-4.7-build-fast', 'Grok 4.7 Build Fast', undefined],
      /* the one it is set to: a pick that says "default" is this one */
      ['grok-4.7', 'Grok 4.7', ['default']],
      ['grok-5-preview', 'Grok 5 (preview)', undefined],
    ])
    expect(grokModelName('default')).toBe('Grok default')
    expect(acpMenu('grok').efforts.map((e) => e.id)).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(acpRunArgs('grok', 'grok-4.7', 'xhigh')).toEqual({ model: 'grok-4.7', effort: 'xhigh' })
    /* Max is the CLI's highest level, and no pick is Medium */
    expect(acpRunArgs('grok', 'grok-4.7', 'max')).toEqual({ model: 'grok-4.7', effort: 'xhigh' })
    expect(acpRunArgs('grok', 'grok-4.7', undefined)).toEqual({ model: 'grok-4.7', effort: 'medium' })
    expect(acpMenu('devin').efforts.map((e) => e.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })
  it('names no model before the CLI has', () => {
    expect(acpMenu('devin').models).toEqual([])
    expect(acpMenu('grok').models).toEqual([])
  })
  it('keeps model ids to a shape that can never be a flag', () => {
    for (const ok of ['swe-2-high', 'grok-4.7', 'default', 'gpt_6']) expect(isAcpModel(ok)).toBe(true)
    for (const bad of ['', '-m', '--model', 'Grok', 'a b', 'x;y', 'a/b']) expect(isAcpModel(bad)).toBe(false)
  })
  it('names the runner kinds and keeps them apart from model accounts', () => {
    expect(RUNNER_NAMES['devin-local']).toBe('Devin')
    expect(RUNNER_NAMES['grok-local']).toBe('Grok')
    expect(isRunnerProvider('devin-local') && isRunnerProvider('grok-local')).toBe(true)
    expect(isLocalRunner('grok-local') && isLocalRunner('claude-local') && !isLocalRunner('chatgpt')).toBe(true)
    expect(parseRunnerPick({ provider: 'grok-local', model: 'grok-4.7', effort: 'high' })).toEqual({
      provider: 'grok-local',
      model: 'grok-4.7',
      effort: 'high',
    })
  })
})

describe('ACP usage', () => {
  it('reads the prompt usage and a USD cost, and nothing when the agent reported none', () => {
    expect(
      fromAcpUsage(
        {
          usage: { inputTokens: 120, cachedReadTokens: 20, outputTokens: 30, thoughtTokens: 5 },
          cost: { amount: 0.25, currency: 'USD' },
        },
        'grok-4.7',
      ),
    ).toEqual([
      {
        model: 'grok-4.7',
        inputTokens: 100,
        outputTokens: 35,
        cacheReadTokens: 20,
        cacheWriteTokens: 0,
        costUsd: 0.25,
      },
    ])
    expect(fromAcpUsage({ usage: null, cost: { amount: 3, currency: 'EUR' } }, 'swe-2-high')).toEqual([])
    expect(fromAcpUsage(undefined, 'x')).toEqual([])
  })
})

describe('the default with desktop agents', () => {
  const chatgpt = { kind: 'chatgpt', enabled: true } as ModelAccount
  it('honours a marked ACP agent while it is on, and falls back to it last', () => {
    expect(resolveDefault('grok-local', false, [chatgpt], ['grok-local'])).toBe('grok-local')
    expect(resolveDefault('grok-local', false, [chatgpt], [])).toBe('chatgpt')
    expect(resolveDefault(undefined, true, [chatgpt], ['devin-local'])).toBe('claude-local')
    expect(resolveDefault(undefined, false, [chatgpt], ['devin-local'])).toBe('chatgpt')
    expect(resolveDefault(undefined, false, [], ['devin-local', 'grok-local'])).toBe('devin-local')
  })
})

function harness(): LocalHarnessRequest {
  return {
    canvasId: 'canvas-a',
    prompt: 'Design a page',
    system: 'Use canvas tools',
    maxTurns: 24,
    tools: [
      { name: 'create_frame', input_schema: { type: 'object' } },
      { name: 'get_canvas', input_schema: { type: 'object' } },
    ],
    execute: async (block) => ({ type: 'tool_result', tool_use_id: block.id, content: 'ok' }),
  }
}

describe('the relay keyed by agent', () => {
  it('hands an ACP job only to that agent’s poll, with the tool names, and keeps Claude jobs unchanged', async () => {
    const runs: LocalAgentRuns = new RealRuns()
    const grok = runs.start('alice', { agent: 'grok', model: 'grok-4.7', effort: 'high' }, harness())
    const plan = runs.start('alice', { model: 'sonnet' }, harness())
    const claudeJob = runs.poll('alice', 'mac')!
    expect(claudeJob.agent).toBeUndefined()
    expect(claudeJob.tools).toBeUndefined()
    expect(runs.poll('alice', 'mac', Date.now(), 'devin')).toBeNull()
    const job = runs.poll('alice', 'mac', Date.now(), 'grok', [{ id: 'grok-4.6', name: 'grok-4.6' }])!
    expect(job).toMatchObject({
      agent: 'grok',
      model: 'grok-4.7',
      effort: 'high',
      tools: ['create_frame', 'get_canvas'],
    })
    expect(runs.online('alice', Date.now(), 'grok')).toBe(true)
    expect(runs.online('bob', Date.now(), 'grok')).toBe(false)
    expect(runs.catalog('alice', 'grok')).toEqual([{ id: 'grok-4.6', name: 'grok-4.6' }])
    /* stopping Grok leaves the Plan's run alone */
    await runs.cancel('alice', 'grok')
    expect(await grok).toEqual({ success: false, text: 'Local Grok run stopped.' })
    expect(runs.authorized(claudeJob.id, claudeJob.token)).toBeDefined()
    expect(await runs.finish(claudeJob.id, 'alice', 'mac', { success: true, text: 'Done' })).toBe(true)
    expect(await plan).toEqual({ success: true, text: 'Done' })
  })
})

describe('routing to a desktop agent', () => {
  const req = harness()
  it('runs a Grok pick with its model and effort, while that desktop is online', async () => {
    mocks.plan.mockResolvedValue(off)
    mocks.acp.mockResolvedValue(prefs(off, { enabled: true, model: 'grok-4.6' }))
    mocks.online.mockReturnValue(true)
    const model = await pickModel('alice', { provider: 'grok-local', model: 'grok-4.7', effort: 'xhigh' })
    expect(model).toMatchObject({ provider: 'grok-local', label: 'Grok (grok-4.7, xhigh effort)' })
    void model?.runHarness?.(req)
    expect(mocks.start).toHaveBeenCalledWith('alice', { agent: 'grok', model: 'grok-4.7', effort: 'xhigh' }, req)
    expect(mocks.online).toHaveBeenCalledWith('alice', expect.any(Number), 'grok')
  })
  it('composes a Devin family and effort into one model id from the desktop’s catalog', async () => {
    mocks.plan.mockResolvedValue(off)
    mocks.acp.mockResolvedValue(prefs({ enabled: true, model: 'swe-2', effort: 'medium' }))
    mocks.online.mockReturnValue(true)
    mocks.catalog.mockReturnValue(DEVIN_CATALOG)
    const model = await pickModel('alice', { provider: 'devin-local', effort: 'xhigh' })
    void model?.runHarness?.(req)
    expect(mocks.start).toHaveBeenCalledWith('alice', { agent: 'devin', model: 'swe-2-max' }, req)
    /* no pick: the stored model and effort */
    const fallback = await pickModel('alice')
    expect(fallback?.label).toBe('Devin (swe-2-medium)')
  })
  it('waits for the desktop rather than moving the work, and ignores a pick of an agent that is off', async () => {
    mocks.plan.mockResolvedValue(off)
    mocks.acp.mockResolvedValue(prefs({ enabled: true, model: 'default' }))
    mocks.accounts.mockResolvedValue([])
    mocks.online.mockReturnValue(false)
    expect(await pickModel('alice', { provider: 'devin-local' })).toBeNull()
    mocks.online.mockReturnValue(true)
    /* Grok is off: the pick falls to the default, which is Devin */
    expect((await pickModel('alice', { provider: 'grok-local' }))?.provider).toBe('devin-local')
  })
})

describe('listRunners with desktop agents', () => {
  it('lists each ACP agent that is on with what its CLI lists', async () => {
    mocks.plan.mockResolvedValue(off)
    mocks.acp.mockResolvedValue(prefs({ enabled: true, model: 'swe-2', effort: 'high' }, off))
    mocks.online.mockReturnValue(true)
    mocks.catalog.mockReturnValue(DEVIN_CATALOG)
    const listed = await listRunners('alice')
    expect(listed.default).toBe('devin-local')
    expect(listed.runners.map((r) => r.provider)).toEqual(['devin-local'])
    const [devin] = listed.runners
    expect(devin).toMatchObject({ name: 'Devin', online: true, model: 'swe-2', effort: 'high' })
    expect(devin?.models.map((m) => m.name)).toEqual([
      'Adaptive',
      'SWE-2',
      'SWE-2 Ultrafast',
      'GPT-6 Sol',
      'GPT-6 Sol No Thinking',
    ])
    expect(devin).not.toHaveProperty('unlisted')
    /* the steps some model of the list has */
    expect(devin?.efforts?.map((e) => e.id)).toEqual(['low', 'medium', 'high', 'max'])
  })
})
