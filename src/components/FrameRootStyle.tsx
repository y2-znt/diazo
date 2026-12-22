import { useEffect, useMemo, useState } from 'react'
import type { Frame } from '../../shared/types'
import { tokenLabel } from '../../shared/designTokens'
import {
  inspectElement,
  onFrameChange,
  styleElement,
  styleGesture,
  type ElementInfo,
  type StylePatch,
} from '../lib/frameBridge'
import { colorAlpha, colorWithAlpha, rgbToHex } from '../lib/cssValues'
import { BODY_SELECTOR, fillToken, paintsBackground, rootSelector } from '../lib/frameRoot'
import { isLayerLocked } from '../lib/layerEdits'
import { useStore } from '../lib/store'
import { useT } from '../lib/i18n'
import { cn } from '@/lib/utils'
import { Input } from './ui/input'
import { PropertyScrubContext } from './ui/property-field'
import { InspectorGroup, InspectorNumber } from './InspectorGroup'

/* a burst of render and font-load events shares one read, as in the element panel */
const READ_DELAY_MS = 120

interface Part {
  selector: string
  info: ElementInfo
}
interface RootRead {
  frameId: string
  /** the root element: what Gap and Pad edit */
  root: Part
  /** the element whose background shows: the root, or the body behind a root
   *  that draws none */
  fill: Part
}

async function readRoot(frameId: string, selector: string): Promise<RootRead | null> {
  const info = await inspectElement(frameId, selector)
  if (!info) return null
  const root = { selector, info }
  if (selector !== BODY_SELECTOR && !paintsBackground(info)) {
    const body = await inspectElement(frameId, BODY_SELECTOR)
    if (body && paintsBackground(body)) return { frameId, root, fill: { selector: BODY_SELECTOR, info: body } }
  }
  return { frameId, root, fill: root }
}

/** Fill and Layout of the frame's Inspector: the background, the gap and the
 *  padding of the frame's root element, read and written through the frame
 *  bridge exactly as the element panel does for a layer. The fields wait,
 *  empty, until the frame has answered. */
export function FrameRootStyle({ frame, canEdit }: { frame: Frame; canEdit: boolean }) {
  const t = useT()
  const selector = useMemo(() => rootSelector(frame.html), [frame.html])
  const [seen, setRead] = useState<RootRead | null>(null)
  const read = seen?.frameId === frame.id && seen.root.selector === selector ? seen : null

  useEffect(() => {
    let live = true
    let timer: number | undefined
    let request = 0
    const now = () => {
      const current = ++request
      readRoot(frame.id, selector)
        .then((next) => {
          if (live && current === request && next) setRead(next)
        })
        .catch(console.error)
    }
    const refresh = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(now, READ_DELAY_MS)
    }
    now()
    const off = onFrameChange(frame.id, refresh)
    return () => {
      live = false
      off()
      window.clearTimeout(timer)
    }
  }, [frame.id, frame.html, selector])

  /* the frame answers a write with the element as it now is */
  function write(part: Part, reply: Promise<ElementInfo | null>) {
    reply
      .then((info) => {
        if (!info) return
        setRead((current) => {
          if (current?.frameId !== frame.id) return current
          const fresh = { selector: part.selector, info }
          return {
            ...current,
            root: current.root.selector === part.selector ? fresh : current.root,
            fill: current.fill.selector === part.selector ? fresh : current.fill,
          }
        })
      })
      .catch(console.error)
  }
  const apply = (part: Part, styles: StylePatch) => write(part, styleElement(frame.id, part.selector, styles))
  const editable = (part: Part | undefined) =>
    !!part && canEdit && !frame.locked && !isLayerLocked(frame, part.selector)

  const root = read?.root
  const flows = !!root && /flex|grid/.test(root.info.display)
  const gaps = root && flows ? [root.info.rowGap ?? 0, root.info.columnGap ?? 0] : []
  const pads = root?.info.padding ?? []
  return (
    <>
      <InspectorGroup title={t('inspector.sectionFill')}>
        <FrameFill
          frame={frame}
          part={read?.fill}
          disabled={!editable(read?.fill)}
          onCommit={(styles) => read && apply(read.fill, styles)}
        />
      </InspectorGroup>
      <InspectorGroup title={t('inspector.sectionLayout')}>
        <PropertyScrubContext.Provider
          value={{
            onStart: () => root && write(root, styleGesture(frame.id, root.selector, 'begin')),
            onEnd: (cancel) => root && write(root, styleGesture(frame.id, root.selector, cancel ? 'cancel' : 'commit')),
          }}
        >
          <div className="grid grid-cols-2 gap-2">
            <span title={root && !flows ? t('inspector.gapNeedsLayout') : undefined} className="flex min-w-0">
              <InspectorNumber
                label={t('inspector.gap')}
                name={t('inspector.gap')}
                value={shared(gaps)}
                placeholder={flows && shared(gaps) === null ? t('inspector.mixed') : undefined}
                disabled={!flows || !editable(root)}
                onCommit={(v) => root && apply(root, { 'row-gap': `${v}px`, 'column-gap': `${v}px` })}
              />
            </span>
            <InspectorNumber
              label={t('inspector.padding')}
              name={t('inspector.pad')}
              value={shared(pads)}
              placeholder={root && shared(pads) === null ? t('inspector.mixed') : undefined}
              disabled={!editable(root)}
              onCommit={(v) =>
                root &&
                apply(root, {
                  'padding-top': `${v}px`,
                  'padding-right': `${v}px`,
                  'padding-bottom': `${v}px`,
                  'padding-left': `${v}px`,
                })
              }
            />
          </div>
        </PropertyScrubContext.Provider>
      </InspectorGroup>
    </>
  )
}

/** The one value every side has, or null when they differ (or none is known). */
function shared(values: readonly (number | null)[]): number | null {
  const [first = null, ...rest] = values
  return rest.every((value) => value === first) ? first : null
}

/** The background: a swatch that opens the colour picker, its hex, and the
 *  name of the token it comes from. Typing another colour takes the token's
 *  place. */
function FrameFill({
  frame,
  part,
  disabled,
  onCommit,
}: {
  frame: Frame
  part: Part | undefined
  disabled: boolean
  onCommit: (styles: StylePatch) => void
}) {
  const t = useT()
  const tokens = useStore((s) => s.canvas?.tokens)
  const token = useMemo(
    () => (part ? fillToken(frame, part.selector, part.info, tokens ?? []) : undefined),
    [frame, part, tokens],
  )
  const color = part?.info.backgroundColor ?? 'transparent'
  const alpha = colorAlpha(color)
  const hex = alpha === 0 ? null : rgbToHex(color)
  const shown = hex?.toUpperCase() ?? ''
  const [draft, setDraft] = useState(shown)
  const [seen, setSeen] = useState(shown)
  if (seen !== shown) {
    setSeen(shown)
    setDraft(shown)
  }
  /* a translucent fill keeps its alpha; an empty one starts opaque */
  const save = (value: string) =>
    onCommit({ 'background-color': alpha < 1 && hex ? colorWithAlpha(value, alpha) : value })
  function commit() {
    const typed = draft.trim().toLowerCase()
    if (typed === '') {
      if (hex) onCommit({ 'background-color': 'transparent' })
      return
    }
    const next = typed.startsWith('#') ? typed : `#${typed}`
    if (/^#[0-9a-f]{6}$/.test(next)) {
      if (next !== hex) save(next)
    } else setDraft(shown)
  }
  return (
    <div className={cn('flex h-[22px] items-center gap-2.5 max-md:h-10', disabled && part && 'opacity-60')}>
      <span
        className="relative size-[22px] flex-none overflow-hidden rounded-tag shadow-ring"
        style={{ background: alpha > 0 ? color : undefined }}
      >
        <Input
          type="color"
          variant="bare"
          inputSize="auto"
          aria-label={t('inspector.pickLabel', { label: t('inspector.fillColor').toLowerCase() })}
          className="absolute -inset-1 h-auto w-auto cursor-pointer opacity-0 disabled:cursor-default disabled:opacity-0"
          value={hex ?? '#ffffff'}
          disabled={disabled}
          onChange={(e) => save(e.target.value)}
        />
      </span>
      <Input
        variant="bare"
        inputSize="auto"
        aria-label={t('inspector.fillColor')}
        className="min-w-0 flex-1 font-mono text-micro uppercase placeholder:normal-case md:text-micro disabled:opacity-100"
        value={draft}
        placeholder={part?.info.image ? t('inspector.image') : t('inspector.colorNone')}
        disabled={disabled}
        spellCheck={false}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      />
      {token && (
        <span
          className="min-w-0 max-w-[60%] flex-none truncate font-mono text-micro text-ink-3"
          title={t('inspector.tokenBound', { name: tokenLabel(token.name) })}
          data-fill-token={token.name}
        >
          {tokenLabel(token.name)}
        </span>
      )}
    </div>
  )
}
