/* Fitting world boxes into the part of the stage nothing covers. The stage
   spans the whole window, but the top bar and the floating panels sit over
   its edges; a fit measured against the full stage centres the selection
   under them. The insets say how far in from each edge the open canvas
   begins. */

export interface StageInsets {
  top: number
  right: number
  bottom: number
  left: number
}

export const NO_INSETS: StageInsets = { top: 0, right: 0, bottom: 0, left: 0 }

export interface WorldBox {
  x: number
  y: number
  width: number
  height: number
}

export interface Camera {
  x: number
  y: number
  zoom: number
}

/** the room the fitted box keeps from the visible area's edges, in screen px */
export const FIT_PAD = 80

/** the room left between two insets along one axis: where it starts and how
 *  long it is. A window too narrow for the panels falls back to the whole
 *  axis rather than fitting into nothing. */
function span(size: number, start: number, end: number, pad: number): { from: number; length: number } {
  const length = size - start - end
  return length > pad * 2 ? { from: start, length } : { from: 0, length: size }
}

/** the camera that fits `box` into the stage's uncovered area, centred there,
 *  with its zoom clamped to `limits` */
export function fitBox(
  box: WorldBox,
  stage: { width: number; height: number },
  insets: StageInsets,
  limits: { min: number; max: number },
  pad = FIT_PAD,
): Camera {
  const across = span(stage.width, insets.left, insets.right, pad)
  const down = span(stage.height, insets.top, insets.bottom, pad)
  const fits = Math.min(
    (across.length - pad * 2) / Math.max(1, box.width),
    (down.length - pad * 2) / Math.max(1, box.height),
  )
  const zoom = Math.min(limits.max, Math.max(limits.min, fits))
  return {
    x: across.from + (across.length - box.width * zoom) / 2 - box.x * zoom,
    y: down.from + (down.length - box.height * zoom) / 2 - box.y * zoom,
    zoom,
  }
}

/** Something that lies over the middle of the stage and stands on the bar (the
 *  Ask sheet), in stage px. */
export interface Cover {
  left: number
  top: number
  right: number
}

/** the room a box keeps around it beside that, in screen px */
export const CLEAR_PAD = 32
/** a strip narrower than this shows nothing worth the trip */
const CLEAR_MIN = 160

/** The parts of the stage it leaves open, as insets: above it, on its right,
 *  on its left. */
function openParts(
  stage: { width: number; height: number },
  insets: StageInsets,
  { left, top, right }: Cover,
): StageInsets[] {
  return [
    { ...insets, bottom: Math.max(insets.bottom, stage.height - top) },
    { ...insets, left: Math.max(insets.left, right) },
    { ...insets, right: Math.max(insets.right, stage.width - left) },
  ].filter((part) => Math.min(stage.width - part.left - part.right, stage.height - part.top - part.bottom) >= CLEAR_MIN)
}

/** `fitBox` in the open part where the box reads largest, or nothing when
 *  none has the room to show it. */
export function fitBeside(
  box: WorldBox,
  stage: { width: number; height: number },
  insets: StageInsets,
  limits: { min: number; max: number },
  cover: Cover,
): Camera | undefined {
  return openParts(stage, insets, cover)
    .map((part) => fitBox(box, stage, part, limits, CLEAR_PAD))
    .reduce<Camera | undefined>((best, camera) => (best && best.zoom >= camera.zoom ? best : camera), undefined)
}
