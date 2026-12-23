import { expect, it } from 'vitest'
import { screenOfFrame } from '../src/lib/planCards'

/* Which screen of a launched plan shows each frame its cards made. */

const NAMES: Record<string, string> = { a: 'Landing', b: ' pricing ', c: 'FAQ draft', d: 'Extra' }
const place = (screens: string[], ...lists: (string[] | undefined)[]) =>
  Object.fromEntries(
    screenOfFrame(
      screens.map((name) => ({ name })),
      lists.map((frameIds) => (frameIds ? { frameIds } : undefined)),
      (id) => NAMES[id],
    ),
  )

it('puts a frame under the screen it is named after, whichever card lists it', () => {
  const batch = ['b', 'a']
  expect(place(['Landing', 'Pricing'], batch, batch)).toEqual({ a: 0, b: 1 })
})

it('gives one named otherwise to a screen without a frame, then to the last', () => {
  const batch = ['a', 'c', 'd']
  expect(place(['Landing', 'FAQ'], batch, batch)).toEqual({ a: 0, c: 1, d: 1 })
})

it('keeps a frame with the card that made it when each drew alone', () => {
  expect(place(['Landing', 'Pricing'], ['c'], ['a'])).toEqual({ c: 0, a: 1 })
})

it('waits for the cards that have made nothing yet', () => {
  expect(place(['Landing', 'Pricing'], undefined, [])).toEqual({})
})
