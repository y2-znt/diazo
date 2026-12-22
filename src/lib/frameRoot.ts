import type { Frame } from '../../shared/types'
import { aliasOf, frameTheme, resolveToken, type DesignToken } from '../../shared/designTokens'
import { colorAlpha, rgbToHex } from './cssValues'
import type { ElementInfo } from './frameBridge'
import { buildLayerTree } from './layers'

/** The document's own root, as the frame bridge names it. */
export const BODY_SELECTOR = 'body'

/** The element a frame's Fill and Layout speak about: the one box that holds
 *  the whole design, else the body when the design has several top-level
 *  elements or none. */
export function rootSelector(html: string): string {
  const [only, ...more] = buildLayerTree(html)
  return only && !more.length && only.kind === 'box' ? only.selector : BODY_SELECTOR
}

/** Whether the element draws something of its own behind its content. */
export function paintsBackground(info: Pick<ElementInfo, 'backgroundColor' | 'image'>): boolean {
  return !!info.image || colorAlpha(info.backgroundColor) > 0
}

const declared = (style: CSSStyleDeclaration) =>
  style.getPropertyValue('background-color') || style.getPropertyValue('background')

/** The tokens the document's own style sheets give the element's background,
 *  the last rule first. The bridge reports inline styles only, and a design
 *  written with classes names its token in a rule. */
function sheetAliases(doc: Document, el: Element): string[] {
  const names: string[] = []
  for (const block of doc.querySelectorAll('style')) {
    try {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(block.textContent ?? '')
      for (const rule of sheet.cssRules) {
        if (!(rule instanceof CSSStyleRule) || !el.matches(rule.selectorText)) continue
        const name = aliasOf(declared(rule.style))
        if (name) names.unshift(name)
      }
    } catch {
      /* a sheet or a selector this browser cannot read names nothing */
    }
  }
  return names
}

/** A CSS colour as the bridge reports one, for comparing the two. */
function computedHex(color: string): string | null {
  const probe = document.createElement('i').style
  probe.color = color
  return rgbToHex(probe.color)
}

/** The design token behind the background `info` reports, or undefined for a
 *  plain colour. An inline `var(--x)` is the token; one written in a style
 *  sheet counts only when it resolves to the colour that is drawn, so a rule
 *  another one overrides never names the wrong token. */
export function fillToken(
  frame: Pick<Frame, 'html'>,
  selector: string,
  info: Pick<ElementInfo, 'inline' | 'backgroundColor'>,
  tokens: readonly DesignToken[],
): DesignToken | undefined {
  const byName = (name: string | null) => (name ? tokens.find((token) => token.name === name) : undefined)
  const inline = info.inline['background-color']
  if (inline) return byName(aliasOf(inline))
  if (!tokens.length) return undefined
  const doc = new DOMParser().parseFromString(frame.html, 'text/html')
  const el = doc.querySelector(selector)
  if (!el) return undefined
  const shorthand = el.getAttribute('style') ? aliasOf(declared((el as HTMLElement).style)) : null
  const drawn = rgbToHex(info.backgroundColor)
  const theme = frameTheme(frame.html) ?? undefined
  return [shorthand, ...sheetAliases(doc, el)].map(byName).find((token) => {
    const value = token && resolveToken(tokens, token.name, theme)
    return !!value && drawn !== null && computedHex(value) === drawn
  })
}
