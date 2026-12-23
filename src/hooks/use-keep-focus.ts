import { useEffect, type RefObject } from 'react'

/**
 * Keeps the keyboard in a box whose controls go away once they are pressed (an
 * answer picked, a frame kept, a chip taken off). The browser leaves it on the
 * page then, where the next key is a shortcut of the canvas: `onLost` gives it
 * to something that stays. Only a control the keyboard had reached counts, so
 * a click or a tap moves nothing.
 */
export function useKeepFocus(boxRef: RefObject<HTMLElement | null>, onLost: () => void) {
  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    /* the control the keyboard is on */
    let held: Element | null = null
    const check = () => {
      if (!held || document.activeElement !== document.body) return
      const gone = !held.isConnected || held.matches(':disabled')
      held = null
      if (gone) onLost()
    }
    const onFocusIn = ({ target }: FocusEvent) => {
      held = target instanceof Element && target.matches(':focus-visible') ? target : null
    }
    const onFocusOut = ({ relatedTarget }: FocusEvent) => {
      if (relatedTarget) {
        held = null
        return
      }
      /* nothing took it: the control may be on its way out, or disabled */
      requestAnimationFrame(check)
    }
    /* not every browser says that a control left with the focus on it */
    const observer = new MutationObserver(check)
    observer.observe(box, { childList: true, subtree: true })
    box.addEventListener('focusin', onFocusIn)
    box.addEventListener('focusout', onFocusOut)
    return () => {
      observer.disconnect()
      box.removeEventListener('focusin', onFocusIn)
      box.removeEventListener('focusout', onFocusOut)
    }
  }, [boxRef, onLost])
}
