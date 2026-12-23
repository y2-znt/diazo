import type { Frame as PageFrame } from 'puppeteer-core'

const FONT_WAIT_MS = 3000

/** A font from a linked stylesheet is only requested by the layout that needs
 *  it, which can come after the load event, so `document.fonts.ready` alone
 *  may resolve before the request. */
const FONTS_EXPR = `(async () => {
  for (let round = 0; round < 3; round++) {
    document.documentElement.getBoundingClientRect()
    if (document.fonts.status === 'loaded') return
    await document.fonts.ready
  }
})()`

/** Wait for the web fonts the document uses, at most FONT_WAIT_MS. */
export async function settleFonts(frame: PageFrame): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, FONT_WAIT_MS)
  })
  const ready = frame.evaluate(FONTS_EXPR).then(
    () => undefined,
    () => undefined,
  )
  await Promise.race([ready, timeout])
  clearTimeout(timer)
}
