import type { TokenUsage } from './usage.ts'
import type { AcpAgent, AcpEffort } from './acpAgent.ts'
import type { RunnerOption } from './agentRunner.ts'
import { effortLevels, type EffortLevel } from './effort.ts'

/**
 * The Claude Code run on the user's own desktop, and its models: the ones that
 * Claude Code lists itself. The desktop shell asks it (`ask_models` in
 * desktop/src-tauri/src/claude.rs), the page reads the answer with
 * `claudeCatalog` and hands it to the server while it polls, so a release is on
 * the menu the day the CLI knows it, under its own name. No list is kept here.
 *
 * A model is picked by its exact id. The short names below are what a pick was
 * saved as before that: they still run, as the newest model of their family, and
 * the list says which one that is today. Keep the shape rule in sync with
 * `valid_model` in claude.rs, which checks it again before the id becomes a CLI
 * argument.
 */
export const CLAUDE_MODEL_ALIASES = ['default', 'fable', 'opus', 'sonnet', 'haiku'] as const
export type ClaudeModelAlias = (typeof CLAUDE_MODEL_ALIASES)[number]

/** An exact model: shaped like an Anthropic model id. */
export const CLAUDE_MODEL_ID = /^claude-[a-z0-9][a-z0-9.-]{0,98}$/

/** An exact `claude-*` id, or a short name. */
export type ClaudeModel = string

/** What the Plan runs on until its person picks: whichever Sonnet is the newest. */
export const DEFAULT_CLAUDE_MODEL: ClaudeModelAlias = 'sonnet'

export function isClaudeAlias(value: unknown): value is ClaudeModelAlias {
  return CLAUDE_MODEL_ALIASES.some((alias) => alias === value)
}

export function isClaudeModel(value: unknown): value is ClaudeModel {
  return isClaudeAlias(value) || (typeof value === 'string' && CLAUDE_MODEL_ID.test(value))
}

/** A stored preference as it will run: a short name or an exact id as is,
 *  anything older or unknown on the default. */
export function normalizeClaudeModel(model: unknown): ClaudeModel {
  return isClaudeModel(model) ? model : DEFAULT_CLAUDE_MODEL
}

const capitalised = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** A Claude id as Anthropic writes the model, for a line written without the
 *  list: `claude-opus-5-6` is Opus 5.6, `claude-haiku-4-5-20251001` Haiku 4.5. A
 *  short name gives its family alone, never a version it cannot know. */
export function claudeModelName(id: string): string {
  if (id === 'default') return 'Claude Code default'
  if (isClaudeAlias(id)) return capitalised(id)
  const [, family, major, minor] = /^claude-([a-z]+)-(\d{1,2})(?:[-.](\d{1,2}))?(?:-\d{6,})?$/.exec(id) ?? []
  return family ? `${capitalised(family)} ${major}${minor ? `.${minor}` : ''}` : id
}

/** `claude --effort`: how hard it thinks per turn; unset runs at Medium
 *  (shared/effort.ts). Mirrored by `valid_effort` in claude.rs. */
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number]

export const CLAUDE_EFFORT_OPTIONS: { id: ClaudeEffort; name: string; blurb: string }[] = [
  { id: 'low', name: 'Low', blurb: 'Fastest — fine for small, mechanical edits' },
  { id: 'medium', name: 'Medium', blurb: 'A good everyday setting for design work' },
  { id: 'high', name: 'High', blurb: 'More thinking per turn — for layouts that have to be right' },
  { id: 'xhigh', name: 'Extra high', blurb: 'Deeper still; slower turns' },
  { id: 'max', name: 'Max', blurb: 'All the thinking it can do, and the slowest turns' },
]

export function isClaudeEffort(value: unknown): value is ClaudeEffort {
  return CLAUDE_EFFORTS.some((effort) => effort === value)
}

/* ---------------------------------------------------------------- */
/* the models one Claude Code lists                                  */
/* ---------------------------------------------------------------- */

/** One model of the Plan, as the page reports it to the server. */
export interface ClaudeCatalogModel {
  id: string
  name: string
  /** what the CLI says it is for */
  blurb?: string
  /** the short names it answers to today: `opus`, `default` */
  aliases?: ClaudeModelAlias[]
  /** an earlier version, which Claude Code keeps out of its own first list */
  older?: boolean
  /** its `--effort` levels, none for a model without the control; absent from a
   *  Claude Code that does not say */
  efforts?: ClaudeEffort[]
}

export const CLAUDE_CATALOG_MAX = 100

/* a Claude Code from before it resolved its short names lists "Opus", and says
   which one at the head of its description: "Opus 4.8 · Most capable…" */
const VERSIONED = /^[A-Z][a-z]+ \d+(?:\.\d+)?(?= |$)/

/**
 * What `claude_status` reports as `models` (Claude Code's own fields, passed on
 * by the shell) as the Plan's models, in the CLI's order. Its "Default" line is
 * one of the others under another name, so it becomes a short name of that one.
 */
export function claudeCatalog(listed: unknown): ClaudeCatalogModel[] {
  const entries = (Array.isArray(listed) ? listed : []).filter(
    (entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null,
  )
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
  /* the levels are listed for the models that have some: where any has, a model
     without them has no such control */
  const tellsEffort = entries.some((entry) => Array.isArray(entry.supportedEffortLevels))
  const found = new Map<string, ClaudeCatalogModel>()
  const defaults: string[] = []
  for (const entry of entries) {
    const id = [entry.resolvedModel, entry.value].find(isClaudeModel)
    if (!id) continue
    if (entry.value === 'default') {
      defaults.push(id)
      continue
    }
    const known = found.get(id)
    const aliases = [
      ...(known?.aliases ?? []),
      ...(isClaudeAlias(entry.value) && entry.value !== id ? [entry.value] : []),
    ]
    if (known) {
      if (aliases.length) known.aliases = aliases
      continue
    }
    const name = text(entry.displayName)
    const blurb = text(entry.description)
    const levels = Array.isArray(entry.supportedEffortLevels) ? entry.supportedEffortLevels : []
    found.set(id, {
      id,
      name: (/\d/.test(name) ? name : VERSIONED.exec(blurb)?.[0]) || name || claudeModelName(id),
      ...(blurb ? { blurb } : {}),
      ...(aliases.length ? { aliases } : {}),
      ...(entry.overflow === true ? { older: true } : {}),
      ...(tellsEffort ? { efforts: CLAUDE_EFFORTS.filter((level) => levels.includes(level)) } : {}),
    })
  }
  for (const id of defaults) {
    const known = found.get(id)
    if (known) known.aliases = [...(known.aliases ?? []), 'default']
  }
  return [...found.values()].slice(0, CLAUDE_CATALOG_MAX)
}

/** The Plan's menu: what its Claude Code listed, the ones that Claude Code puts
 *  first up front. Until it has, the families `--model` takes by name, under
 *  that name alone: which version they are is what is not known. */
export function claudeMenu(catalog: readonly ClaudeCatalogModel[]): RunnerOption[] {
  if (catalog.length === 0)
    return CLAUDE_MODEL_ALIASES.filter((alias) => alias !== 'default').map((id) => ({
      id,
      name: claudeModelName(id),
      blurb: '',
    }))
  return catalog.map(({ id, name, blurb = '', aliases, older }) => ({
    id,
    name,
    blurb,
    ...(aliases ? { aliases } : {}),
    ...(older ? {} : { recommended: true }),
  }))
}

/** The effort levels one model of the Plan takes: what its Claude Code says,
 *  else what is known of the model (shared/effort.ts). */
export function claudeEffortLevels(model: string, catalog: readonly ClaudeCatalogModel[]): readonly EffortLevel[] {
  const listed = catalog.find(({ id, aliases }) => id === model || aliases?.some((alias) => alias === model))
  return effortLevels('claude-local', listed?.id ?? model, listed?.efforts)
}

export interface LocalAgentPreference {
  enabled: boolean
  model: ClaudeModel
  /** unset = Medium, where the model has an effort control */
  effort?: ClaudeEffort
}

/** One run handed to the desktop. Absent `agent` is the Claude Plan (what
 *  every shell before the ACP agents knows); `devin` / `grok` go to acp.rs. */
export interface LocalAgentJob {
  id: string
  token: string
  prompt: string
  system: string
  model: ClaudeModel
  effort?: ClaudeEffort | AcpEffort
  maxTurns: number
  agent?: AcpAgent
  /** the run's Doop tool names: an ACP agent's permission requests are
   *  granted for these alone */
  tools?: string[]
}

export interface LocalAgentResult {
  success: boolean
  text: string
  /** what the run consumed, per model, for the usage meter */
  usage?: TokenUsage[]
}

/** What the desktop shell's `claude_run` returns: the result, plus the CLI's
 *  raw usage figures from its final event (absent from older shells). */
export interface ClaudeRunOutput extends LocalAgentResult {
  cliUsage?: unknown
}

/** What the desktop shell's `acp_run` returns: the result, plus the
 *  prompt's ACP `usage` and the last `usage_update` cost, when the agent
 *  reported them. */
export interface AcpRunOutput extends LocalAgentResult {
  stopReason?: string
  acpUsage?: { usage?: unknown; cost?: unknown }
}
