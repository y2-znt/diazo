import { DrizzleQueryError } from 'drizzle-orm'

/** The Postgres code behind a failed write, if the database gave one. */
function codeOf(err: unknown): string | undefined {
  const { code } = ((err instanceof DrizzleQueryError ? err.cause : err) ?? {}) as { code?: unknown }
  return typeof code === 'string' ? code : undefined
}

/** The database will refuse this write every time: the data itself is wrong
 *  (class 22), or breaks a constraint (class 23). Anything else can pass. */
function isRefusedForGood(err: unknown): boolean {
  return /^2[23]/.test(codeOf(err) ?? '')
}

const WRITE_TABLE =
  /\b(?:insert\s+into|update|delete\s+from)\s+(?:only\s+)?(?:"?[a-z_][a-z0-9_]*"?\.)?"?([a-z_][a-z0-9_]*)"?/i

/** The table a failed write names, when Postgres or its query carries one. */
export function writeTable(err: unknown): string | undefined {
  if (err instanceof WriteLost) return writeTable(err.cause)
  if (err instanceof DrizzleQueryError) {
    const named = WRITE_TABLE.exec(err.query)?.[1]
    if (named) return named.toLowerCase()
  }
  const table = (err as { table?: unknown } | null)?.table
  return typeof table === 'string' ? table.toLowerCase() : undefined
}

/** A write that is lost: made again, it would be refused again. */
export class WriteLost extends Error {
  constructor(cause: unknown) {
    super('Part of the work could not be saved.', { cause })
  }
}

/** The error a caller waiting for a write gets: whether to try again is in it. */
export const refusal = (err: unknown): unknown => (isRefusedForGood(err) ? new WriteLost(err) : err)

/** An error as a log may keep it. A failed query carries its values (the words
 *  of a run, the drafts of a page): it is told by its message and code only. */
export function loggable(err: unknown): unknown {
  if (err instanceof WriteLost) return loggable(err.cause)
  if (!(err instanceof DrizzleQueryError)) return err
  const code = codeOf(err)
  return `the database refused a query: ${err.cause?.message ?? 'no reason given'}${code ? ` (${code})` : ''}`
}
