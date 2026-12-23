/**
 * The line a model belongs to, read off its name: "Claude Opus 5.6" is version
 * 5.6 of "opus". A provider lists years of models; the newest of each line is
 * what a menu opens on (src/lib/modelLines.ts) and what a new connection starts
 * on (server/agentRunners.ts), with no list of ours to bring up to date.
 */

export interface ModelLine {
  /** the name without its numbers: "Claude Opus 5.6" is one of "opus" */
  line: string
  /** where it stands in its line */
  version: readonly number[]
  /** a dated build ("DeepSeek V4.1 Flash 1214"); none is the one to take */
  build: number
}

const NUMBER = /\d+(?:\.\d+)*(?![a-z\d.])/g

export function modelLine(name: string): ModelLine {
  const lower = name.toLowerCase()
  const [version, ...build] = lower.match(NUMBER) ?? []
  return {
    line: lower
      .replace(NUMBER, ' ')
      .replace(/\b(?:claude|preview)\b/g, ' ')
      .replace(/[^a-z\d]+/g, ' ')
      .trim(),
    version: version?.split('.').map(Number) ?? [],
    build: build.length ? Number(build.join('')) : Infinity,
  }
}

function isNewer(a: ModelLine, b: ModelLine): boolean {
  for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
    const step = (a.version[i] ?? 0) - (b.version[i] ?? 0)
    if (step) return step > 0
  }
  return a.build > b.build
}

/** The newest model of each line, the lines in the order they are first met. */
export function newestOfLines<T extends { name: string }>(models: readonly T[]): Map<string, T> {
  const newest = new Map<string, { model: T; at: ModelLine }>()
  for (const model of models) {
    const at = modelLine(model.name)
    const held = newest.get(at.line)
    if (!held || isNewer(at, held.at)) newest.set(at.line, { model, at })
  }
  return new Map([...newest].map(([line, { model }]) => [line, model]))
}
