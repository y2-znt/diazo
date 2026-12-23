/**
 * How hard a model thinks: the four notches of the product (Low, Medium,
 * High, Max) on one side, each provider's own levels on the other
 * (docs/effort.md).
 *
 * This is the one place that knows which levels a model takes. The model menu
 * reads it to offer a model's notches, the transports to send the level, the
 * run row to say what really ran, so the three cannot disagree. A model with
 * no level here has no effort control: nothing is sent for it and its menu
 * entry offers no notch.
 *
 * The levels are the providers' own words, read in their documentation (the
 * sources are in docs/effort.md). A version newer than the ones listed is taken
 * to keep its family's current ladder. What a CLI on the person's desktop says
 * of its own models comes first (`offered`). Nothing is asked of a provider at
 * run time: a catalogue that cannot be reached must not change what a run sends.
 */
import { fromRunEffort, RUN_EFFORTS, toRunEffort, type RunEffort } from './runs.ts'
import type { RunnerProvider } from './agentRunner.ts'

/** Every level a provider takes, lowest first. */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type EffortLevel = (typeof EFFORT_LEVELS)[number]

/** What a run thinks at when nobody chose. */
export const DEFAULT_RUN_EFFORT: RunEffort = 'medium'

/** Every connection a run can go to: a person's own, and the server's. */
export type EffortConnection = RunnerProvider | 'anthropic' | 'azure' | 'gemini-cloud'

export function isEffortLevel(value: unknown): value is EffortLevel {
  return EFFORT_LEVELS.some((level) => level === value)
}

/** Levels as declared by a person or a CLI: known ones, once, in order. */
export function orderedLevels(levels: readonly unknown[]): EffortLevel[] {
  return EFFORT_LEVELS.filter((level) => levels.includes(level))
}

const NO_CONTROL: readonly EffortLevel[] = []
const FULL: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']
const TO_XHIGH: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh']
const TO_HIGH: readonly EffortLevel[] = ['low', 'medium', 'high']
/* Kimi and DeepSeek name three levels, and send Medium to High themselves */
const LOW_HIGH_MAX: readonly EffortLevel[] = ['low', 'high', 'max']

/** A version as one comparable number: 5.6 is 506, 4.20 is 420. */
const v = (major: number, minor = 0) => major * 100 + minor

/** The version an id names, by the two groups of `shape`: `gpt-5.6-sol` is
 *  v(5, 6). Undefined for an id shaped otherwise. */
function versionOf(id: string, shape: RegExp): number | undefined {
  const match = shape.exec(id)
  return match ? v(Number(match[1]), Number(match[2] ?? 0)) : undefined
}

/* ---- OpenAI: `reasoning.effort` ---- */

/** The models from GPT-5.6 on that also take `none`; the others refuse it. */
const OPENAI_TAKES_NONE = /^gpt-(?:5\.6-|6-(?:sol|luna)|6\.1-terra)/

function openaiLevels(model: string): readonly EffortLevel[] {
  if (/^o\d/.test(model)) return /^o1-(?:mini|preview)/.test(model) ? NO_CONTROL : TO_HIGH
  const version = versionOf(model, /^gpt-(\d+)(?:\.(\d+))?/)
  if (version === undefined || version < v(5) || /-chat(?:-|$)/.test(model)) return NO_CONTROL
  if (version >= v(5, 6)) return OPENAI_TAKES_NONE.test(model) ? ['none', ...FULL] : FULL
  if (version >= v(5, 2)) {
    if (/-pro(?:-|$)/.test(model)) return ['medium', 'high', 'xhigh']
    return model.startsWith('gpt-5.2-codex') ? TO_XHIGH : ['none', ...TO_XHIGH]
  }
  if (model.startsWith('gpt-5.1-codex-max')) return TO_XHIGH
  if (/-codex/.test(model)) return TO_HIGH
  if (version === v(5, 1)) return ['none', ...TO_HIGH]
  return /-pro(?:-|$)/.test(model) ? ['high'] : ['minimal', ...TO_HIGH]
}

/* ---- Claude: `output_config.effort`, and `claude --effort` ---- */

function claudeLevels(model: string): readonly EffortLevel[] {
  if (model.startsWith('claude-mythos-preview')) return ['low', 'medium', 'high', 'max']
  /* a date closes the older ids (`claude-opus-4-20250514` is Opus 4.0). The
     Claude 3 ids put the family last, and none of them has the control */
  const family = /^claude-([a-z]+)-\d/.exec(model)?.[1]
  const version = versionOf(model, /^claude-[a-z]+-(\d{1,2})(?:-(\d{1,2}))?(?:-|$)/)
  if (!family || version === undefined) return NO_CONTROL
  if (version >= v(5) || (family === 'opus' && version >= v(4, 7))) return FULL
  if (family === 'haiku') return NO_CONTROL
  if (version >= v(4, 6)) return ['low', 'medium', 'high', 'max']
  return family === 'opus' && version === v(4, 5) ? TO_HIGH : NO_CONTROL
}

function claudeCliLevels(model: string): readonly EffortLevel[] {
  /* an alias is the newest model of its family; `default` is whatever the
     person's Claude Code is set to, which lowers a level it lacks itself */
  if (!model.startsWith('claude-')) return FULL
  return /^claude-opus-4-5(?:-|$)/.test(model) ? NO_CONTROL : claudeLevels(model)
}

/* ---- Grok CLI: `--reasoning-effort` ---- */

function grokLevels(model: string): readonly EffortLevel[] {
  /* the CLI's own default model is its newest */
  if (model === 'default') return TO_XHIGH
  const version = versionOf(model, /^grok-(\d+)(?:\.(\d+))?(?:-|$)/)
  /* 4.20 came before 4.3, and has no such control */
  if (version === undefined || version === v(4, 20)) return NO_CONTROL
  if (version >= v(4, 6)) return TO_XHIGH
  if (version === v(4, 5)) return TO_HIGH
  return version === v(4, 3) ? ['low', 'medium'] : NO_CONTROL
}

/* ---- Gemini: `reasoning_effort` on the OpenAI-compatible endpoint ---- */

function geminiLevels(model: string): readonly EffortLevel[] {
  if (/^gemini-(?:helium|4-(?:neon|hydrogen))/.test(model)) return TO_XHIGH
  if (/^gemini-3-pro/.test(model)) return ['low', 'high']
  const version = versionOf(model, /^gemini-(\d+)(?:\.(\d+))?/)
  /* the `-latest` aliases and the named families follow the current ladder */
  return version === undefined || version >= v(2, 5) ? TO_HIGH : NO_CONTROL
}

/* ---- the rosters whose levels differ model by model ---- */

/** OpenRouter: `reasoning.effort`, per `supported_efforts` in its catalogue. */
const OPENROUTER_LEVELS: Readonly<Record<string, readonly EffortLevel[]>> = {
  'moonshotai/kimi-k3': LOW_HIGH_MAX,
  'moonshotai/kimi-k2.6': NO_CONTROL,
  'moonshotai/kimi-k2.7-code': NO_CONTROL,
  'qwen/qwen3.8-max-0902': ['minimal', ...TO_XHIGH],
  'qwen/qwen3.7-plus': NO_CONTROL,
  'google/gemini-3.7-flash': TO_HIGH,
  'z-ai/glm-5.3-flash': LOW_HIGH_MAX,
  'z-ai/glm-5.3': LOW_HIGH_MAX,
  'deepseek/deepseek-v4.1-flash': LOW_HIGH_MAX,
  'deepseek/deepseek-v4-pro': ['high', 'xhigh'],
  'minimax/minimax-m3': NO_CONTROL,
  'xiaomi/mimo-v2.6-pro': NO_CONTROL,
}

/** DeepSeek: `reasoning_effort`. */
const DEEPSEEK_LEVELS: Readonly<Record<string, readonly EffortLevel[]>> = {
  'deepseek-flash': LOW_HIGH_MAX,
  'deepseek-v4-pro': LOW_HIGH_MAX,
}

/** Kimi and Kimi Code: `reasoning_effort`, on the K3 tiers only. */
const KIMI_LEVELS: Readonly<Record<string, readonly EffortLevel[]>> = {
  'kimi-k3.1-pro': LOW_HIGH_MAX,
  'kimi-k3.1-pro-highspeed': LOW_HIGH_MAX,
  'kimi-k3': LOW_HIGH_MAX,
}
const KIMI_CODE_LEVELS: Readonly<Record<string, readonly EffortLevel[]>> = {
  'k3.1-pro': LOW_HIGH_MAX,
  'k3.1-pro-highspeed': LOW_HIGH_MAX,
  k3: LOW_HIGH_MAX,
}

/** Whether a roster model's levels are written down here: one that is not
 *  runs without an effort, so a test holds every roster to this. */
export function isEffortKnown(provider: EffortConnection, model: string): boolean {
  if (provider === 'openrouter-key') return model in OPENROUTER_LEVELS
  if (provider === 'deepseek-key') return model in DEEPSEEK_LEVELS
  if (provider === 'kimi-key') return model in KIMI_LEVELS
  if (provider === 'kimi-code') return model in KIMI_CODE_LEVELS
  return true
}

/**
 * The levels one model takes on one connection, lowest first; empty for a
 * model with no effort control. `offered` is what the connection says itself:
 * the variants a Devin CLI lists, the levels Claude Code gives its models, the
 * ones a person declared for a custom provider's. Without it Claude Code's are
 * read off the model, and the others have no control.
 */
export function effortLevels(
  provider: EffortConnection,
  model: string,
  offered?: readonly EffortLevel[],
): readonly EffortLevel[] {
  switch (provider) {
    case 'chatgpt':
    case 'openai-key':
      return openaiLevels(model)
    case 'anthropic-key':
    case 'anthropic':
      return claudeLevels(model)
    case 'claude-local':
      return offered ?? claudeCliLevels(model)
    case 'grok-local':
      return grokLevels(model)
    case 'gemini-key':
      return geminiLevels(model)
    case 'openrouter-key':
      return OPENROUTER_LEVELS[model] ?? NO_CONTROL
    case 'deepseek-key':
      return DEEPSEEK_LEVELS[model] ?? NO_CONTROL
    case 'kimi-key':
      return KIMI_LEVELS[model] ?? NO_CONTROL
    case 'kimi-code':
      return KIMI_CODE_LEVELS[model] ?? NO_CONTROL
    /* the cloud pilot runs the Gemini CLI, which has no flag for it */
    case 'gemini-cloud':
      return NO_CONTROL
    /* a Devin model's variants, an Azure deployment of unknown make, a custom
       provider: only what the connection says about itself */
    default:
      return offered ?? NO_CONTROL
  }
}

/** The notches a slider offers for a model with these levels. */
export function effortNotches(levels: readonly EffortLevel[]): RunEffort[] {
  const reached = new Set(levels.map(toRunEffort))
  return RUN_EFFORTS.filter((notch) => reached.has(notch))
}

/** What a run sends, and the notch it is. */
export interface ResolvedEffort {
  level: EffortLevel
  notch: RunEffort
}

/**
 * The level a model is sent for what was asked: the level itself where the
 * model takes it (a pick of `xhigh` saved before the notches stays `xhigh`),
 * else the model's level for that notch. Nothing asked, or nothing known, is
 * Medium. Undefined for a model with no effort control: nothing is sent.
 */
export function resolveEffort(levels: readonly EffortLevel[], asked: string | undefined): ResolvedEffort | undefined {
  const exact = levels.find((level) => level === asked)
  const level = exact ?? fromRunEffort(toRunEffort(asked) ?? DEFAULT_RUN_EFFORT, levels)
  const notch = toRunEffort(level)
  return isEffortLevel(level) && notch ? { level, notch } : undefined
}

/* a provider counts a turn's thinking against its output budget, so a deep
   turn on the everyday budget is cut off before it writes the design */
const BUDGET_FACTOR: Readonly<Record<RunEffort, number>> = { low: 1, medium: 1, high: 2, max: 4 }
/** The most a deep turn asks for; every model with an effort control allows it. */
const DEEP_TURN_TOKENS = 64_000

/** A turn's output budget at an effort: the caller's, with room for the
 *  thinking on top at High and Max. */
export function outputBudget(maxTokens: number, effort: RunEffort | undefined): number {
  if (!effort) return maxTokens
  return Math.max(maxTokens, Math.min(maxTokens * BUDGET_FACTOR[effort], DEEP_TURN_TOKENS))
}
