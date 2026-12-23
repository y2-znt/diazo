import { useSyncExternalStore } from 'react'

/* One second hand for every running time on screen. A component subscribes to
   the words it shows, not to the time: it renders again only when they change,
   so a thousand rows saying "3h ago" cost a comparison each, not a render. */

const listeners = new Set<() => void>()
let now = Date.now()
let timer: ReturnType<typeof setInterval> | undefined

function tick() {
  now = Date.now()
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!timer) {
    now = Date.now()
    timer = setInterval(tick, 1000)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size > 0) return
    clearInterval(timer)
    timer = undefined
  }
}

/** What `words` says at this second, kept current. */
export function useClock(words: (now: number) => string): string {
  return useSyncExternalStore(subscribe, () => {
    /* nobody has started the hand yet: it stands where it was last read */
    if (!timer) now = Date.now()
    return words(now)
  })
}
