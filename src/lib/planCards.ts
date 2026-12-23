import type { Run } from '../../shared/runs'

const plain = (name: string) => name.trim().toLowerCase()

/**
 * Which screen of a launched plan shows each frame, by the frame's id. Cards
 * drawn in one go each list every frame of that go: a frame goes under the
 * screen it is named after; one named otherwise goes, in order, to a screen
 * that has none of its own, and what is left to the last screen that lists it.
 */
export function screenOfFrame(
  screens: readonly { name: string }[],
  /** each screen's card, in the same order */
  runs: readonly (Pick<Run, 'frameIds'> | undefined)[],
  nameOf: (frameId: string) => string | undefined,
): Map<string, number> {
  const owner = new Map<string, number>()
  const listed = [...new Set(runs.flatMap((run) => run?.frameIds ?? []))]
  const listing = (frameId: string) => screens.flatMap((_, i) => (runs[i]?.frameIds.includes(frameId) ? [i] : []))
  for (const frameId of listed) {
    const name = nameOf(frameId)
    const at = name && listing(frameId).find((i) => plain(screens[i]!.name) === plain(name))
    if (typeof at === 'number') owner.set(frameId, at)
  }
  for (const frameId of listed) {
    if (owner.has(frameId)) continue
    const at = listing(frameId)
    const taken = new Set(owner.values())
    owner.set(frameId, at.find((i) => !taken.has(i)) ?? at.at(-1)!)
  }
  return owner
}
