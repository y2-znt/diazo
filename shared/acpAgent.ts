/**
 * Local agents over the Agent Client Protocol: the Devin CLI and the Grok CLI
 * run on the person's own desktop, the way the Claude Plan runs Claude Code
 * (shared/localAgent.ts). The desktop shell is the ACP client
 * (desktop/src-tauri/src/acp.rs); the server hands it jobs through the same
 * relay as the Plan (server/localAgentRuns.ts), keyed by agent.
 *
 * Each agent is a connection of its own (`devin-local`, `grok-local`) with
 * a model menu and, where the CLI has one, an effort dial. The menu is what the
 * desktop's CLI lists (`devin models`, `grok models`), which the desktop reports
 * while it polls: no model is written down here.
 */
import type { RunnerOption } from './agentRunner.ts'
import { effortLevels, resolveEffort, type EffortLevel, type ResolvedEffort } from './effort.ts'

export const ACP_AGENTS = ['devin', 'grok'] as const
export type AcpAgent = (typeof ACP_AGENTS)[number]

export type AcpRunnerProvider = 'devin-local' | 'grok-local'

export const ACP_RUNNER: Record<AcpAgent, AcpRunnerProvider> = {
  devin: 'devin-local',
  grok: 'grok-local',
}

export const ACP_RUNNER_PROVIDERS: readonly AcpRunnerProvider[] = ACP_AGENTS.map((agent) => ACP_RUNNER[agent])

/** What the composer, Settings and the meter call each one. */
export const ACP_AGENT_NAMES: Record<AcpAgent, string> = {
  devin: 'Devin',
  grok: 'Grok',
}

/** What the person runs in a terminal to sign the CLI in; the shell says the same. */
export const ACP_LOGIN_COMMANDS: Record<AcpAgent, string> = {
  devin: 'devin auth login',
  grok: 'grok login',
}

export function isAcpAgent(value: unknown): value is AcpAgent {
  return ACP_AGENTS.some((agent) => agent === value)
}

export function isAcpRunnerProvider(value: unknown): value is AcpRunnerProvider {
  return ACP_RUNNER_PROVIDERS.some((provider) => provider === value)
}

export function acpAgentOf(provider: AcpRunnerProvider): AcpAgent {
  return provider === 'devin-local' ? 'devin' : 'grok'
}

/** A model id as the CLI takes it. Mirrors `valid_model` in acp.rs, which
 *  checks it again before it becomes an argument: it can never be a flag. */
export const ACP_MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/

/** `default` is the CLI's own model: no flag. */
export function isAcpModel(value: unknown): value is string {
  return typeof value === 'string' && ACP_MODEL_ID.test(value)
}

/** The effort levels, in order. Devin encodes its effort in the model id
 *  (`swe-2-high`); Grok takes `--reasoning-effort` (mirrored by
 *  `valid_effort` in acp.rs), whose levels its ACP handshake lists. */
export const ACP_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type AcpEffort = (typeof ACP_EFFORT_ORDER)[number]
export const GROK_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const satisfies readonly AcpEffort[]

const EFFORT_NAMES: Record<AcpEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}
const EFFORT_BLURBS: Record<AcpEffort, string> = {
  low: 'Fastest — fine for small, mechanical edits',
  medium: 'A good everyday setting for design work',
  high: 'More thinking per turn — for layouts that have to be right',
  xhigh: 'Deeper still; slower turns',
  max: 'All the thinking it can do, and the slowest turns',
}

function effortOptions(levels: readonly AcpEffort[]): RunnerOption[] {
  return levels.map((id) => ({ id, name: EFFORT_NAMES[id], blurb: EFFORT_BLURBS[id] }))
}

export function isAcpEffort(agent: AcpAgent, value: unknown): value is AcpEffort {
  const levels: readonly string[] = agent === 'grok' ? GROK_EFFORTS : ACP_EFFORT_ORDER
  return typeof value === 'string' && levels.includes(value)
}

export interface AcpAgentPreference {
  enabled: boolean
  /** `default` (the CLI's own setting), a menu id (a Devin family, a Grok
   *  model) or a pinned CLI id */
  model: string
  /** unset = Medium, or the model's step for it (shared/effort.ts) */
  effort?: AcpEffort
}

export const DEFAULT_ACP_MODEL = 'default'

export function normalizeAcpModel(model: unknown): string {
  return isAcpModel(model) ? model : DEFAULT_ACP_MODEL
}

/** One model as the desktop's CLI lists it (acp.rs `parse_*_models`). */
export interface AcpCatalogModel {
  id: string
  name: string
  /** Devin: the family's display name the variant sits under */
  family?: string
  /** Grok: the one its CLI is set to */
  default?: boolean
}

export const ACP_CATALOG_MAX = 400

/* ---------------------------------------------------------------- */
/* Devin: a family per menu entry, its effort a suffix               */
/* ---------------------------------------------------------------- */

/** A Devin model family: the menu entry. `efforts` are the steps it has, each
 *  a variant of its own in the CLI; none means the id runs as is. */
export interface DevinFamily {
  id: string
  name: string
  efforts: readonly AcpEffort[]
  /** the CLI's own id at each step */
  variants: Partial<Record<AcpEffort, string>>
  /** the model a heading of `devin models` is about, where the rest under it are
   *  that model at another speed, or a pair of models */
  main: boolean
}

/* a variant's id: the model, its effort, then the speed or the context it is
   sold at where it has one (`claude-opus-5-5-high-fast`, `glm-5-2-max-1m`) */
const VARIANT_ID = new RegExp(`^(.+)-(${ACP_EFFORT_ORDER.join('|')})(-(?:fast|priority|lightning|1m))?$`)
/* the same step in its name, wherever the CLI put it: "SWE-2.1 Ultrafast Low",
   "GPT-6 Sol Low Thinking Fast" */
const VARIANT_NAME = /^(.*)\b(Low|Medium|High|XHigh|Max)\b(?: Thinking\b)?(.*)$/
/* a Fusion is two models on one task, `fusion-<lead>-sidekick-<helper>`. The
   effort to turn is the lead's; the helper keeps its own, in its name */
const FUSION_ID = /^(.+?)(-sidekick-.+)$/
const FUSION_NAME = /^(.+?)( \+ .+)$/

interface DevinVariant {
  /** the family's id: the variant's without its effort */
  family: string
  /** the family's name, read from the variant's */
  name: string
  effort?: AcpEffort
}

function devinVariant({ id, name, family }: AcpCatalogModel): DevinVariant {
  const [, leadId = id, helperId = ''] = FUSION_ID.exec(id) ?? []
  const [, leadName = name, helperName = ''] = (helperId && FUSION_NAME.exec(name)) || []
  const [, model, effort, speed = ''] = VARIANT_ID.exec(leadId) ?? []
  const [, before = '', word, after = ''] = VARIANT_NAME.exec(leadName) ?? []
  /* a bare id may name its step in its name alone ("GLM-5.2 High") */
  const step = (effort ?? word?.toLowerCase()) as AcpEffort | undefined
  return {
    family: (model ? model + speed : leadId) + helperId,
    name: (word ? `${before.trimEnd()}${after}`.trim() : leadName) + helperName || family || id,
    ...(step ? { effort: step } : {}),
  }
}

/** `devin models`' variants folded into families: `swe-2-high` is SWE-2 at
 *  high, `swe-2-high-lightning` SWE-2 Ultrafast at high, and a Fusion is one
 *  family per pair of models; a variant with no step (`adaptive`,
 *  `gpt-6-sol-none`) is a model of its own with no dial. The CLI's order. */
export function devinFamilies(catalog: readonly AcpCatalogModel[] = []): DevinFamily[] {
  const found = new Map<
    string,
    { id: string; name: string; bare?: string; heading?: string; variants: Map<AcpEffort, string> }
  >()
  for (const model of catalog) {
    if (!isAcpModel(model.id)) continue
    const { family, name, effort } = devinVariant(model)
    const entry = found.get(family) ?? {
      id: family,
      name,
      ...(model.family ? { heading: model.family } : {}),
      variants: new Map<AcpEffort, string>(),
    }
    if (model.id === family) entry.bare = model.name || model.id
    /* the id that spells its step wins over a bare one that only says it */
    if (effort && (model.id !== family || !entry.variants.has(effort))) entry.variants.set(effort, model.id)
    found.set(family, entry)
  }
  return [...found.values()].map(({ id, name, bare, heading, variants }) => {
    /* an id alone under its name has no step to choose, whatever its name says */
    const alone = [...variants.values()].every((variant) => variant === id)
    const shown = alone && bare ? bare : name
    return {
      id,
      name: shown,
      efforts: alone ? [] : ACP_EFFORT_ORDER.filter((effort) => variants.has(effort)),
      variants: alone ? {} : Object.fromEntries(variants),
      main: !heading || heading === shown,
    }
  })
}

/** The effort steps one Devin model has: its family's, or the one a pinned
 *  variant names. The CLI's own default, and an id with no step, have none. */
function devinEfforts(model: string, families: readonly DevinFamily[]): readonly AcpEffort[] {
  const family = families.find((f) => f.id === model)
  if (family) return family.efforts
  const lead = FUSION_ID.exec(model)?.[1] ?? model
  const pinned = VARIANT_ID.exec(lead)?.[2] as AcpEffort | undefined
  return pinned ? [pinned] : []
}

/** The `--model` a Devin run gets: a family at the pick's effort step
 *  (`swe-2` + `xhigh` -> `swe-2-max`), a pinned variant id as is, the CLI's
 *  own default as `default` (no flag). */
export function devinModelId(model: string, effort: string | undefined, families: readonly DevinFamily[]): string {
  const family = families.find((f) => f.id === model)
  const step = family && resolveEffort(family.efforts, effort)
  return (step && family.variants[step.level as AcpEffort]) ?? model
}

/** A Devin id as a person reads it, for the times its CLI is away and cannot
 *  name it: `claude-opus-5-6` is Claude Opus 5.6, `swe-2-1` SWE-2.1. */
export function devinModelName(id: string): string {
  if (id === DEFAULT_ACP_MODEL) return 'Devin default'
  const fusion = /^fusion-(.+?)-sidekick-(.+)$/.exec(id)
  if (fusion) return `Fusion (${devinModelName(fusion[1]!)} + ${devinModelName(fusion[2]!)})`
  const joined = id
    /* the ids write a version with dashes; a longer number is a date */
    .replace(/(\d)-(?=\d{1,2}(?:-|$))/g, '$1.')
    .replace(/^(swe|gpt|glm)-/, (_, family: string) => `${family.toUpperCase()}~`)
  return joined
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
    .replace('~', '-')
}

/* ---------------------------------------------------------------- */
/* Grok: models as listed, effort a flag                             */
/* ---------------------------------------------------------------- */

/** A Grok id as xAI writes the model: its CLI lists ids alone. */
export function grokModelName(id: string): string {
  if (id === DEFAULT_ACP_MODEL) return 'Grok default'
  return id
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/** What the desktop's CLI lists, in its order; the one it is set to answers to
 *  `default`, which a pick made before the list may still say. */
export function grokModels(catalog: readonly AcpCatalogModel[] = []): RunnerOption[] {
  return catalog
    .filter((model) => isAcpModel(model.id))
    .map(({ id, name, default: isDefault }) => ({
      id,
      name: name && name !== id ? name : grokModelName(id),
      blurb: '',
      ...(isDefault ? { aliases: [DEFAULT_ACP_MODEL] } : {}),
    }))
}

/* ---------------------------------------------------------------- */
/* the menus, and what a pick runs as                                */
/* ---------------------------------------------------------------- */

export interface AcpMenu {
  models: RunnerOption[]
  efforts: RunnerOption[]
}

/** The menu each agent's pickers show: what its CLI lists, and nothing until it
 *  has. A Devin model is up front, its other speeds and the pairs are not. */
export function acpMenu(agent: AcpAgent, catalog: readonly AcpCatalogModel[] = []): AcpMenu {
  if (agent === 'grok') return { models: grokModels(catalog), efforts: effortOptions(GROK_EFFORTS) }
  const families = devinFamilies(catalog)
  return {
    models: families.map(({ id, name, main }) => ({ id, name, blurb: '', ...(main ? { recommended: true } : {}) })),
    /* the dial covers every step some family has; each run snaps to its own */
    efforts: effortOptions(
      families.length ? ACP_EFFORT_ORDER.filter((e) => families.some((f) => f.efforts.includes(e))) : ACP_EFFORT_ORDER,
    ),
  }
}

/** The effort levels one model of a desktop agent takes. */
export function acpEffortLevels(
  agent: AcpAgent,
  model: string,
  catalog: readonly AcpCatalogModel[] = [],
): readonly EffortLevel[] {
  return effortLevels(ACP_RUNNER[agent], model, agent === 'devin' ? devinEfforts(model, devinFamilies(catalog)) : [])
}

/** The effort a run really gets; undefined for a model with no such control. */
export function acpRunEffort(
  agent: AcpAgent,
  model: string,
  effort: string | undefined,
  catalog: readonly AcpCatalogModel[] = [],
): ResolvedEffort | undefined {
  return resolveEffort(acpEffortLevels(agent, model, catalog), effort)
}

/** What one run hands the desktop: the CLI's `--model` (`default` for
 *  none) and, for Grok, its `--reasoning-effort`. */
export function acpRunArgs(
  agent: AcpAgent,
  model: string,
  effort: string | undefined,
  catalog: readonly AcpCatalogModel[] = [],
): { model: string; effort?: AcpEffort } {
  if (agent === 'devin') return { model: devinModelId(model, effort, devinFamilies(catalog)) }
  const level = acpRunEffort(agent, model, effort)?.level
  return { model, ...(isAcpEffort('grok', level) ? { effort: level } : {}) }
}
