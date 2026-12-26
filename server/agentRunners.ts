/**
 * The connections a person's composer may send a task to, as
 * `GET /api/agent-runners` lists them: the Claude Plan while it is on, the
 * desktop agents over ACP (Devin, Grok) that are on, and every model
 * account that is on. `default` is what work carrying no pick
 * runs on (agentDefaults.ts). The Settings pane gets every account, on or
 * off, through `accountsView`.
 */
import { effortFor } from './openaiAgent.ts'
import { geminiCloudWorkerFor } from './geminiCloudRuns.ts'
import { localAgentRuns } from './localAgentRuns.ts'
import { readConnections } from './agentDefaults.ts'
import { modelCatalogFor, type ModelCatalog } from './modelCatalog.ts'
import {
  accountEffortLevels,
  accountModelFor,
  accountVisionFor,
  chatgptConnectEnabled,
  isKnownAccountModel,
  statusOf,
  takesReasoningEffort,
  withFreshToken,
  type AccountStatus,
  type BuiltinAccountKind,
  type ModelAccount,
} from './modelAccounts.ts'
import { customMenu } from './customProviders.ts'
import { customProvidersEnabled } from './customProviderFetch.ts'
import { CLAUDE_EFFORT_OPTIONS, claudeEffortLevels, claudeMenu, isClaudeModel } from '../shared/localAgent.ts'
import { ACP_AGENTS, ACP_RUNNER, acpEffortLevels, acpMenu, isAcpModel } from '../shared/acpAgent.ts'
import { effortNotches, type EffortLevel } from '../shared/effort.ts'
import {
  DEEPSEEK_MODELS,
  KIMI_CODE_MODELS,
  KIMI_MODELS,
  OPENROUTER_MODELS,
  reasoningEffortOptions,
} from '../shared/modelMenu.ts'
import type { ModelOption } from '../shared/modelMenu.ts'
import {
  isRunnerProvider,
  knownModelName,
  modelOption,
  RUNNER_NAMES,
  type AgentRunner,
  type AgentRunners,
  type RunnerOption,
  type RunnerProvider,
  type UnlistedReason,
} from '../shared/agentRunner.ts'

/** the rosters still written by hand, for the kinds whose provider is not asked
 *  yet; every other kind's models come from its provider (modelCatalog.ts) */
export const ROSTER_MENUS: Partial<Record<BuiltinAccountKind, ModelOption[]>> = {
  'openrouter-key': OPENROUTER_MODELS,
  'deepseek-key': DEEPSEEK_MODELS,
  'kimi-key': KIMI_MODELS,
  'kimi-code': KIMI_CODE_MODELS,
}

/** The list one connected account has without asking its provider: a roster, or
 *  the models a custom provider's person listed. */
function rosterFor(account: ModelAccount): ModelOption[] {
  if (account.custom) return customMenu(account.custom)
  return ROSTER_MENUS[account.kind as BuiltinAccountKind] ?? []
}

/** What the composer and the meter call a connection. */
function nameOf(account: ModelAccount): string {
  if (account.kind === 'elevenlabs-key') return 'ElevenLabs'
  return account.custom?.name ?? RUNNER_NAMES[account.kind as Exclude<BuiltinAccountKind, 'elevenlabs-key'>]
}

/** The models one connected account can really run, for every menu that
 *  lists them: the provider's own catalog (modelCatalog.ts), or the model in use
 *  alone while there is none, with the reason. A ChatGPT token may have lapsed
 *  since the last run; a refresh that fails leaves the stale token to be
 *  refused, which the catalog reports as "reconnect" rather than this call
 *  failing outright. */
export async function catalogForAccount(account: ModelAccount): Promise<ModelCatalog> {
  const live = await Promise.race([
    withFreshToken(account).catch(() => account),
    /* the refresh has no timeout of its own; a stalled token endpoint must
       not hold the picker past the catalog's own budget */
    new Promise<ModelAccount>((resolve) => setTimeout(resolve, 8_000, account).unref()),
  ])
  const catalog = await modelCatalogFor(live, rosterFor(account))
  const id = accountModelFor(account)
  if (catalog.models.length || !id) return catalog
  const inUse = {
    id,
    name: knownModelName(account.kind as RunnerProvider, id),
    blurb: '',
    vision: accountVisionFor(account),
  }
  return { ...catalog, models: [inUse] }
}

/** Why a desktop connection's menu is not its CLI's own list, when it is not. */
function unlistedReason(catalog: readonly unknown[] | undefined, online: boolean): { unlisted?: UnlistedReason } {
  if (catalog?.length) return {}
  if (catalog) return { unlisted: 'noAnswer' }
  return { unlisted: online ? 'oldApp' : 'away' }
}

/** A connection's menu, each model with the effort notches it accepts. */
function withNotches(models: readonly RunnerOption[], levelsOf: (id: string) => readonly EffortLevel[]) {
  return models.map((model) => ({ ...model, notches: effortNotches(levelsOf(model.id)) }))
}

/** The connections, and whether one of them can run a model right now. */
export interface RunnerMenu extends AgentRunners {
  offers: (provider: RunnerProvider, model: string) => boolean
}

export async function listRunners(userId: string): Promise<AgentRunners> {
  const { offers: _offers, ...runners } = await runnerMenu(userId)
  return runners
}

export async function runnerMenu(userId: string): Promise<RunnerMenu> {
  const connections = await readConnections(userId)
  const runners: AgentRunner[] = []
  /* ids a connection runs although its menu does not list them: an exact
     Claude Code id typed in Settings, a desktop CLI's models before it listed
     them, any id of the right shape while the provider's catalogue cannot be read */
  const unlisted = new Map<RunnerProvider, (model: string) => boolean>()
  const { plan } = connections
  if (plan.enabled) {
    unlisted.set('claude-local', isClaudeModel)
    const online = localAgentRuns.online(userId)
    const catalog = localAgentRuns.catalog(userId, 'claude')
    const models = claudeMenu(catalog ?? [])
    runners.push({
      provider: 'claude-local',
      name: RUNNER_NAMES['claude-local'],
      online,
      /* a short name saved before exact ids is shown as the model it is */
      model: modelOption(models, plan.model)?.id ?? plan.model,
      ...(plan.effort ? { effort: plan.effort } : {}),
      models: withNotches(models, (id) => claudeEffortLevels(id, catalog ?? [])),
      ...unlistedReason(catalog, online),
      efforts: CLAUDE_EFFORT_OPTIONS,
    })
  }
  /* a desktop agent's menu: what its CLI listed on the desktop */
  for (const agent of ACP_AGENTS) {
    const preference = connections.acp?.[agent]
    if (!preference?.enabled) continue
    const provider = ACP_RUNNER[agent]
    const online = localAgentRuns.online(userId, Date.now(), agent)
    const catalog = localAgentRuns.catalog(userId, agent)
    const menu = acpMenu(agent, catalog)
    if (!catalog?.length) unlisted.set(provider, isAcpModel)
    runners.push({
      provider,
      name: RUNNER_NAMES[provider],
      online,
      model: modelOption(menu.models, preference.model)?.id ?? preference.model,
      ...(preference.effort ? { effort: preference.effort } : {}),
      models: withNotches(menu.models, (id) => acpEffortLevels(agent, id, catalog)),
      ...unlistedReason(catalog, online),
      efforts: menu.efforts,
    })
  }
  /* the menu must list what the connection can actually run, so it comes
     from the provider's own catalog — every account's asked at once, bounded
     by the slowest rather than their sum (each loader bounds itself at 8s) */
  const enabled = connections.accounts.filter(
    (account): account is ModelAccount & { kind: Exclude<ModelAccount['kind'], 'elevenlabs-key'> } =>
      account.enabled && isRunnerProvider(account.kind),
  )
  const catalogs = await Promise.all(enabled.map((account) => catalogForAccount(account)))
  for (const [i, account] of enabled.entries()) {
    const effort = takesReasoningEffort(account.kind) ? effortFor(account) : undefined
    if (catalogs[i]?.error) unlisted.set(account.kind, (model) => isKnownAccountModel(account, model))
    runners.push({
      provider: account.kind,
      name: nameOf(account),
      ...(account.email ? { email: account.email } : {}),
      model: accountModelFor(account),
      ...(effort ? { effort } : {}),
      models: withNotches(
        (catalogs[i]?.models ?? []).map(({ id, name, blurb }) => ({ id, name, blurb })),
        (id) => accountEffortLevels(account, id),
      ),
      ...(effort ? { efforts: reasoningEffortOptions(effort) } : {}),
    })
  }
  const fallback = geminiCloudWorkerFor(userId) ? ('gemini-cloud' as const) : connections.default
  const offers = (provider: RunnerProvider, model: string) => {
    const runner = runners.find((candidate) => candidate.provider === provider)
    if (!runner) return false
    return runner.model === model || !!modelOption(runner.models, model) || Boolean(unlisted.get(provider)?.(model))
  }
  return { runners, ...(fallback ? { default: fallback } : {}), offers }
}

/** What the Settings pane renders: every connected account, on or off, and
 *  which connection is the default. Every account route answers with it, so
 *  the pane re-renders straight from the response. */
export interface AccountsView {
  accounts: AccountStatus[]
  default?: RunnerProvider
  chatgptEnabled: boolean
  /** the lists that ask no provider: the rosters, and each connected custom
   *  provider's own. Every other kind's come from `/api/model-account/models` */
  menus: Record<string, ModelOption[]>
  /** whether this server lets people add custom providers at all */
  customProviders: boolean
}

export async function accountsView(userId: string, marked?: RunnerProvider): Promise<AccountsView> {
  const connections = await readConnections(userId, marked)
  return {
    accounts: connections.accounts.map(statusOf),
    ...(connections.default ? { default: connections.default } : {}),
    chatgptEnabled: chatgptConnectEnabled(),
    menus: {
      ...ROSTER_MENUS,
      ...Object.fromEntries(connections.accounts.flatMap((a) => (a.custom ? [[a.kind, customMenu(a.custom)]] : []))),
    },
    customProviders: customProvidersEnabled(),
  }
}

/** The view once `provider` is the default, or null when it cannot be: it has
 *  to be connected and on right now. */
export async function viewWithDefault(userId: string, provider: RunnerProvider): Promise<AccountsView | null> {
  const view = await accountsView(userId, provider)
  return view.default === provider ? view : null
}
