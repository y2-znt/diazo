/**
 * Which models of a connection its list opens on. A provider keeps years of
 * models, and a CLI sells each at several speeds: a list opens on the newest of
 * each line ("GPT-6.3 Astra" for Astra) and folds the rest. A release takes the
 * front by itself, with no list to bring up to date by hand.
 */
import { knownModelName, modelOption, type RunnerOption, type RunnerProvider } from '../../shared/agentRunner'
import { isCustomProviderKind } from '../../shared/customProvider'
import { modelLine, newestOfLines } from '../../shared/modelLines'

/** The most a list opens on: the first lines of a connection that has dozens. */
const FRONT_MAX = 8

/** What a model is for, in two words, the way its blurb puts it: never "best",
 *  since a connection may list several makers' models side by side. */
export type ModelRole = 'hardest' | 'complex' | 'detail' | 'everyday' | 'quick'

/** The order a list reads in, from the hardest tasks to the quickest edits. */
const ROLE_ORDER: readonly ModelRole[] = ['hardest', 'complex', 'detail', 'everyday', 'quick']

/* by line and not by version, so a release says it from its first day */
const ROLES: Readonly<Record<string, ModelRole>> = {
  fable: 'hardest',
  opus: 'complex',
  sonnet: 'everyday',
  haiku: 'quick',
  'gpt astra': 'hardest',
  'gpt sol': 'detail',
  'gpt terra': 'everyday',
  'gpt luna': 'quick',
  'swe flash': 'quick',
  'gemini pro': 'hardest',
  'gemini flash': 'everyday',
  'deepseek pro': 'hardest',
  'deepseek flash': 'everyday',
}

export function modelRole(name: string): ModelRole | undefined {
  return ROLES[modelLine(name).line]
}

const rank = ({ name }: RunnerOption) => ROLE_ORDER.findIndex((role) => role === modelRole(name))

/** A connection's list as its menu shows it: what is up front, then what
 *  "More models" opens. What the connection puts first itself leads (Claude
 *  Code's current models), else the newest of each line in the connection's own
 *  order. The list of a custom provider is a choice its person made and folds
 *  nothing. The pick is always up front, one the list does not know included. */
export function splitModels(
  provider: RunnerProvider,
  models: readonly RunnerOption[],
  pickedId: string | undefined,
): { front: RunnerOption[]; more: RunnerOption[] } {
  let front = [...models]
  if (!isCustomProviderKind(provider)) {
    const first = models.filter((model) => model.recommended)
    front = [...newestOfLines(first.length ? first : models).values()].slice(0, FRONT_MAX)
    /* a connection gives no order of strength: where every line says its use,
       the list reads by it. A mixed one (a CLI's) keeps the order it came in */
    if (front.every((model) => rank(model) >= 0)) front.sort((a, b) => rank(a) - rank(b))
  }
  const picked = pickedId
    ? (modelOption(models, pickedId) ?? { id: pickedId, name: knownModelName(provider, pickedId), blurb: '' })
    : undefined
  if (picked && !front.some((model) => model.id === picked.id)) front.unshift(picked)
  return { front, more: models.filter((model) => !front.includes(model)) }
}

/** The models a query names, every word of it in the name or the id, whatever
 *  joins them: "gpt 6.3" finds GPT-6.3 Astra. */
export function searchModels(models: readonly RunnerOption[], query: string): RunnerOption[] {
  const words = query
    .toLowerCase()
    .split(/[\s-]+/)
    .filter(Boolean)
  return models.filter((model) => {
    const text = `${model.name} ${model.id}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
}
