/**
 * Saves of one value the person can change faster than the server answers (a
 * slider, a star): the screen shows the change at once, one request is in
 * flight at a time, and only the newest value waits behind it. When the last
 * save fails the screen goes back to what the server confirmed, then to what
 * the server says it holds now (another session may have changed it, or the
 * save landed and only its answer was lost), so it never keeps showing
 * something the server does not have.
 */
export interface LatestSave<T> {
  /** what the server holds, as far as this browser knows */
  confirm: (value: T) => void
  /** the person changed it: shown now, saved as soon as it can be */
  push: (value: T) => void
  /** a change is on its way: an older answer must not overwrite it */
  busy: () => boolean
}

export function latestSave<T>({
  save,
  read,
  show,
  failed,
}: {
  save: (value: T) => Promise<unknown>
  /** what the server holds now; undefined when it holds nothing or cannot say */
  read: () => Promise<T | undefined>
  show: (value: T) => void
  /** the save failed and `show` has put the confirmed value back */
  failed: (err: unknown) => void
}): LatestSave<T> {
  let confirmed: { value: T } | undefined
  let waiting: { value: T } | undefined
  let saving = false
  let changes = 0

  async function askAgain() {
    const at = changes
    const held = await read().catch(() => undefined)
    if (held === undefined || at !== changes) return
    confirmed = { value: held }
    show(held)
  }

  async function drain() {
    saving = true
    let error: { cause: unknown } | undefined
    while (waiting) {
      const { value } = waiting
      waiting = undefined
      try {
        await save(value)
        confirmed = { value }
        error = undefined
      } catch (cause) {
        error = { cause }
      }
    }
    saving = false
    if (!error) return
    if (confirmed) show(confirmed.value)
    failed(error.cause)
    await askAgain()
  }

  return {
    confirm: (value) => {
      changes++
      confirmed = { value }
    },
    push: (value) => {
      changes++
      show(value)
      waiting = { value }
      if (!saving) void drain()
    },
    busy: () => saving,
  }
}
