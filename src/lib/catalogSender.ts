const RELIST_MS = 30 * 60_000
const RETRY_MS = 60_000

/**
 * The models a desktop's CLI lists, on their way to the server: they ride on a
 * poll when they changed, and again when the server says it holds none of this
 * desktop's (it restarted, another computer was running the work). Every other
 * poll, one every three seconds, carries nothing.
 */
export function catalogSender<T>() {
  /* what the server holds, as it was sent */
  let held: string | undefined
  let askedAt = Date.now()
  return {
    /** Whether to ask the CLI for its models again. The app stays open for days, and
     *  what comes out meanwhile must show without a press on Refresh; a CLI that
     *  gave none is asked again soon. */
    due(models: readonly T[] | undefined): boolean {
      const now = Date.now()
      if (now - askedAt < (models?.length === 0 ? RETRY_MS : RELIST_MS)) return false
      askedAt = now
      return true
    },
    async poll<R extends { wantsCatalog?: boolean }>(
      models: readonly T[] | undefined,
      send: (models: readonly T[] | undefined) => Promise<R>,
    ): Promise<R> {
      const now = models && JSON.stringify(models)
      const answer = await send(now === held ? undefined : models)
      held = answer.wantsCatalog ? undefined : now
      return answer
    },
  }
}
