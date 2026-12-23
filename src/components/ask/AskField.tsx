import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { MAX_CONTEXT_FRAMES } from '../../../shared/askContext'
import { MAX_CHAT_TEXT_CHARS } from '../../../shared/chat'
import { canvasPages, pageFrames } from '../../../shared/pages'
import type { Run } from '../../../shared/runs'
import { autosize } from '../../lib/agentUi'
import { askSelection, selectionKey, type AskSelection } from '../../lib/askContext'
import {
  attachImages,
  dropAskSelection,
  dropAskTarget,
  dropAttachment,
  pickAskTarget,
  sendAsk,
  showAskThread,
  useAskField,
} from '../../lib/askField'
import { isCanvasElement } from '../../lib/drawing'
import { useT } from '../../lib/i18n'
import { isComposingEnter } from '../../lib/keys'
import { showRuns } from '../../lib/runsView'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { useResolvedPick } from '@/hooks/use-model-pick'
import { cn } from '@/lib/utils'
import { DuelDialog } from '../DuelDialog'
import { LayerKindIcon } from '../LayerKindIcon'
import { ModelPicker } from '../ModelPicker'
import { meterText, type Allowance } from '../TeamAllowance'
import { Button } from '../ui/button'
import { AttachmentIcon, DuelIcon, FrameIcon, PageIcon, PlugIcon, PlusIcon } from '../ui/icons'
import { IconButton } from '../ui/icon-button'
import { Input } from '../ui/input'
import { Note } from '../ui/note'
import { Textarea, composerTextClass } from '../ui/textarea'
import { Tooltip } from '../ui/tooltip'
import { AskChip } from './AskParts'
import { useAskMenu, type AskMenuEntry } from './useAskMenu'

/** The field grows with the draft up to this many lines, then scrolls. */
const MAX_LINES = 8
/** A request for the keyboard older than this is not for a field that mounts now. */
const FOCUS_REQUEST_TTL_MS = 2000
const IMAGE_TYPES = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml'

/**
 * The one field of Ask (mockup 06): a question, a change, a new screen, the
 * answer to what the agent asked. What is selected on the canvas attaches
 * itself as a chip; `@` points at a frame or a page, `/` names a skill or runs
 * an action. A person who cannot edit writes to the room with it.
 */
export function AskField({
  canvasId,
  allowance,
  waiting,
  onConnect,
}: {
  canvasId: string
  allowance: Allowance | null
  /** the ask of this conversation that waits on the person */
  waiting: { run: Run; plan: boolean } | undefined
  /** opens Connect AI (an editor's only) */
  onConnect?: () => void
}) {
  const t = useT()
  const canEdit = useStore(canEditOpenCanvas)
  const text = useStore((s) => s.composerDrafts[canvasId] ?? '')
  const setDraft = useStore((s) => s.setComposerDraft)
  const hydrateDraft = useStore((s) => s.hydrateComposerDraft)
  const focusAt = useStore((s) => s.composerFocusAt)
  /* this canvas's send only: another one's outcome is not ours to show */
  const send = useStore((s) => (s.composerSend?.canvasId === canvasId ? s.composerSend : null))
  const busy = send?.status === 'busy'
  const { threadId, attachError } = useAskField()
  const model = useResolvedPick()
  const selection = useFieldSelection()
  const [duel, setDuel] = useState(false)
  const boxRef = useRef<HTMLFormElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  /* a draft parked before a reload rejoins the field before paint */
  useLayoutEffect(() => {
    hydrateDraft(canvasId)
  }, [canvasId, hydrateDraft])
  useLayoutEffect(() => {
    if (inputRef.current) autosize(inputRef.current, MAX_LINES)
  }, [text])
  useEffect(() => {
    if (focusAt && Date.now() - focusAt < FOCUS_REQUEST_TTL_MS) inputRef.current?.focus()
  }, [focusAt])

  const points = usePointEntries()
  const acts = useActEntries({
    canEdit,
    onAttach: () => fileRef.current?.click(),
    onDuel: () => setDuel(true),
    onConnect,
  })
  const menu = useAskMenu({
    value: text,
    onChange: (next) => setDraft(canvasId, next),
    fieldRef: inputRef,
    points,
    acts,
  })

  function submit() {
    const clean = text.trim()
    if (busy) return
    if (!clean) return inputRef.current?.focus()
    void sendAsk({ canvasId, text: clean, selection, answers: !!waiting, allowance })
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (menu.onKeyDown(e)) return
    if (e.key === 'Escape' && selection) {
      e.preventDefault()
      dropAskSelection(selectionKey(selection))
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !isComposingEnter(e)) {
      e.preventDefault()
      submit()
    }
  }

  const placeholder = !canEdit
    ? t('ask.placeholderRoom')
    : waiting
      ? t(waiting.plan ? 'ask.placeholderPlan' : 'ask.placeholderAnswer')
      : t(threadId ? 'ask.placeholderReply' : 'ask.placeholderNew')
  const error = attachError ?? (send?.status === 'error' ? send.message : null)
  const meter = canEdit ? meterText(allowance, t, model?.pick.provider, model?.runner.name) : null

  return (
    <div className="flex flex-none flex-col px-3.5 pt-3 pb-3.5">
      {error && (
        <Note tone="error" size="sm" className="mx-1 mb-2 self-start">
          {error}
        </Note>
      )}
      <form
        ref={boxRef}
        data-ask-field=""
        className="relative cursor-text rounded-card bg-fill shadow-field transition-shadow duration-fast focus-within:shadow-field-focus"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
        onMouseDown={(e) => {
          /* the whole box is the field, not only its line of text */
          if (e.target instanceof Element && e.target.closest('button, textarea, input, [role="listbox"]')) return
          e.preventDefault()
          inputRef.current?.focus()
        }}
      >
        {menu.list}
        <div className="relative px-3.5 pt-3 pb-1.5">
          <Textarea
            ref={inputRef}
            variant="bare"
            rows={1}
            maxLength={MAX_CHAT_TEXT_CHARS}
            aria-label={t(canEdit ? 'ask.label' : 'ask.labelRoom')}
            /* drawn over the field in its place, for the key in it */
            placeholder={placeholder}
            className={cn('block placeholder:text-transparent', composerTextClass)}
            value={text}
            onKeyDown={onKeyDown}
            onChange={(e) => {
              setDraft(canvasId, e.target.value)
              menu.onCaret(e)
            }}
            onPaste={(e) => {
              const files = [...(e.clipboardData?.files ?? [])].filter((file) => file.type.startsWith('image/'))
              if (!files.length || !canEdit) return
              e.preventDefault()
              if (!busy) attachImages(files)
            }}
            {...menu.fieldProps}
          />
          {!text && <Placeholder text={placeholder} />}
        </div>
        <div className="flex items-end gap-1.5 px-2 pt-1.5 pb-2">
          {canEdit && (
            <>
              <Input
                ref={fileRef}
                type="file"
                accept={IMAGE_TYPES}
                multiple
                hidden
                tabIndex={-1}
                onChange={(e) => {
                  attachImages(e.target.files ?? [])
                  e.target.value = '' // the same file can be picked again once removed
                }}
              />
              <IconButton
                aria-label={t('ask.attach')}
                disabled={busy}
                className="mb-px"
                onClick={() => fileRef.current?.click()}
              >
                <AttachmentIcon className="size-4" />
              </IconButton>
            </>
          )}
          <FieldChips selection={selection} busy={busy} />
          <span className="ml-auto flex min-w-0 flex-none items-center">
            {canEdit && <ModelPicker disabled={busy} over={boxRef} onCompare={() => setDuel(true)} />}
            <Tooltip label={meter ?? t('ask.sendHint')} side="top" align="end">
              <Button
                variant="action"
                type="submit"
                data-composer-send=""
                disabled={busy}
                className={cn('ml-1.5 px-3.5', busy && 'disabled:text-ink-2')}
              >
                {t(busy ? 'ask.sending' : 'ask.send')}
              </Button>
            </Tooltip>
          </span>
        </div>
      </form>
      {duel && (
        <DuelDialog
          canvasId={canvasId}
          brief={text}
          onClose={() => setDuel(false)}
          onStarted={() => {
            setDraft(canvasId, '')
            showRuns(canvasId)
          }}
        />
      )}
    </div>
  )
}

/** The field's placeholder, its "/" set as the key it is. */
function Placeholder({ text }: { text: string }) {
  const [before, after] = text.split('/')
  return (
    <span
      aria-hidden
      data-ask-placeholder=""
      className={cn('pointer-events-none absolute inset-x-3.5 top-3 truncate text-ink-3', composerTextClass)}
    >
      {before}
      {after !== undefined && (
        <>
          <span className="font-mono text-caption text-ink-2">/</span>
          {after}
        </>
      )}
    </span>
  )
}

/* ---- what it points at ---- */

/** The canvas selection as the field attaches it, unless it was taken off or
 *  is already named among the picks. */
function useFieldSelection(): AskSelection | undefined {
  const frames = useStore((s) => s.canvas?.frames)
  const selectedIds = useStore((s) => s.selectedIds)
  const selectedElement = useStore((s) => s.selectedElement)
  const dismissed = useAskField((s) => s.dismissed)
  const picks = useAskField((s) => s.picks)
  const selection = useMemo(
    () => askSelection({ frames: frames ?? [], selectedIds, selectedElement }),
    [frames, selectedIds, selectedElement],
  )
  if (!selection || selectionKey(selection) === dismissed) return undefined
  if (selection.kind === 'frames' && selection.frames.every(({ id }) => picks.some((pick) => pick.id === id)))
    return undefined
  return selection
}

const CHIP = 'h-6.5'

/** The selection, the frames and pages named with `@`, the images: one chip
 *  each, with its way off the field. */
function FieldChips({ selection, busy }: { selection: AskSelection | undefined; busy: boolean }) {
  const t = useT()
  const { picks, attachments } = useAskField()
  const chip = (name: string, onRemove: () => void) => ({
    className: CHIP,
    label: name,
    title: name,
    removeLabel: t('ask.remove', { name }),
    disabled: busy,
    onRemove,
  })
  return (
    <span className="flex min-h-8 min-w-0 flex-wrap items-center gap-1.5">
      {selection && (
        <AskChip
          {...chip(selectionName(selection, t), () => dropAskSelection(selectionKey(selection)))}
          icon={
            selection.kind === 'element' ? (
              <LayerKindIcon kind={selection.layer} />
            ) : (
              <FrameIcon className="size-[13px]" />
            )
          }
        />
      )}
      {picks.map((pick) => (
        <AskChip
          key={pick.id}
          {...chip(pick.name, () => dropAskTarget(pick))}
          icon={pick.kind === 'frame' ? <FrameIcon className="size-[13px]" /> : <PageIcon className="size-[13px]" />}
        />
      ))}
      {attachments.map((attachment) => (
        <AskChip
          key={attachment.preview}
          {...chip(attachment.file.name, () => dropAttachment(attachment))}
          icon={<img src={attachment.preview} alt="" className="size-4.5 rounded-tag object-cover" />}
        />
      ))}
    </span>
  )
}

function selectionName(selection: AskSelection, t: ReturnType<typeof useT>): string {
  if (selection.kind === 'element') return selection.label || t('ask.element')
  const { frames } = selection
  if (frames.length === 1) return frames[0]!.name
  /* one ask carries so many: the chip says how many of them it takes */
  return frames.length > MAX_CONTEXT_FRAMES
    ? t('ask.framesOf', { count: MAX_CONTEXT_FRAMES, total: frames.length })
    : t('ask.frames', { count: frames.length })
}

/** What `@` offers: the frames of the page in view, then the pages. */
function usePointEntries(): AskMenuEntry[] {
  const canvas = useStore((s) => s.canvas)
  const activePageId = useStore((s) => s.activePageId)
  const picks = useAskField((s) => s.picks)
  return useMemo(() => {
    if (!canvas) return []
    const pages = canvasPages(canvas)
    const picked = new Set(picks.map((pick) => pick.id))
    const entry = (kind: 'frame' | 'page', { id, name }: { id: string; name: string }): AskMenuEntry[] =>
      picked.has(id)
        ? []
        : [
            {
              group: kind === 'frame' ? 'frames' : 'pages',
              key: `${kind}:${id}`,
              name,
              icon: kind === 'frame' ? <FrameIcon className="size-3.5" /> : <PageIcon className="size-3.5" />,
              onPick: () => pickAskTarget({ kind, id, name }),
            },
          ]
    return [
      /* a rectangle or an arrow drawn on the canvas is no design to point at */
      ...pageFrames(canvas, activePageId ?? pages[0]!.id)
        .filter((frame) => !isCanvasElement(frame.html ?? ''))
        .flatMap((frame) => entry('frame', frame)),
      ...pages.flatMap((page) => entry('page', page)),
    ]
  }, [canvas, activePageId, picks])
}

/** What `/` offers an editor: the canvas's skills, then what the field can
 *  start besides an ask. */
function useActEntries({
  canEdit,
  onAttach,
  onDuel,
  onConnect,
}: {
  canEdit: boolean
  onAttach: () => void
  onDuel: () => void
  onConnect: (() => void) | undefined
}): AskMenuEntry[] {
  const t = useT()
  const skills = useStore((s) => s.canvas?.skills)
  const threadId = useAskField((s) => s.threadId)
  const action = (key: string, name: string, icon: AskMenuEntry['icon'], onPick: () => void): AskMenuEntry => ({
    group: 'actions',
    key: `act:${key}`,
    name,
    icon,
    onPick,
  })
  const fresh = action('new', t('ask.newThread'), <PlusIcon className="size-3.5" />, () => showAskThread(null))
  return [
    ...(canEdit ? (skills ?? []) : []).map((skill): AskMenuEntry => ({
      group: 'skills',
      key: `skill:${skill.name}`,
      name: skill.name,
      icon: <span className="font-mono text-caption">/</span>,
      hint: skill.description,
      writes: `/${skill.name} `,
    })),
    ...(threadId ? [fresh] : []),
    ...(canEdit
      ? [
          action('attach', t('ask.attach'), <AttachmentIcon className="size-3.5" />, onAttach),
          action('duel', t('ask.actDuel'), <DuelIcon className="size-3.5" />, onDuel),
        ]
      : []),
    ...(onConnect ? [action('connect', t('canvas.connectAi'), <PlugIcon className="size-3.5" />, onConnect)] : []),
  ]
}
