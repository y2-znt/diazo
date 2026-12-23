import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** Within this many px of the end, a list counts as read to the bottom. */
const SLACK_PX = 48

/** Where the reader stands: at the end, which is kept in view; just above it,
 *  let go of; or up the list, with the end out of their sight. */
export type Place = 'end' | 'near' | 'away'

export interface StickToEnd {
  /** the element that scrolls */
  scrollRef: RefObject<HTMLDivElement | null>
  /** what grows inside it */
  contentRef: RefObject<HTMLDivElement | null>
  onScroll: () => void
  place: Place
  toEnd: () => void
}

const under = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight

/**
 * Keeps the end of a conversation in view while it grows (a line, a step, the
 * words that stream), until the reader scrolls up to read something, however
 * little: what arrives then does not move them. It follows again once they are
 * back down.
 */
export function useStickToEnd(): StickToEnd {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const follows = useRef(true)
  const last = useRef({ top: 0, height: 0 })
  const [place, setPlace] = useState<Place>('end')

  const stand = useCallback((el: HTMLElement, follow: boolean) => {
    follows.current = follow
    /* a log at its limit loses its first line to each new one. The browser
       then moves the scroll up to hold what is on screen: right for somebody
       who reads back, taken for them leaving at the end */
    el.style.overflowAnchor = follow ? 'none' : ''
    last.current = { top: el.scrollTop, height: el.scrollHeight }
    setPlace(follow ? 'end' : under(el) > SLACK_PX ? 'away' : 'near')
  }, [])

  const toEnd = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    stand(el, true)
  }, [stand])

  const onScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const moved = el.scrollTop - last.current.top
    /* only the reader goes up a list that has not changed; one that has is
       about to be brought to its end */
    const left = moved < 0 && el.scrollHeight === last.current.height
    const back = moved > 0 && under(el) <= SLACK_PX
    stand(el, under(el) <= 1 || (follows.current ? !left : back))
  }, [stand])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const settle = () => (follows.current ? toEnd() : stand(el, false))
    settle()
    if (typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(settle)
    watch.observe(el)
    if (contentRef.current) watch.observe(contentRef.current)
    return () => watch.disconnect()
  }, [stand, toEnd])

  return { scrollRef, contentRef, onScroll, place, toEnd }
}
