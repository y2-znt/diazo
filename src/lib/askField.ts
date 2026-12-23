/**
 * The Ask field's state besides its text (which is the store's composer
 * draft): the conversation it writes in, what was named with `@`, the images
 * and the selection taken off. It is one canvas's, and lives here so closing
 * Ask, or a send that failed, loses none of it.
 */
import { create } from 'zustand'
import { MAX_ATTACHMENTS, MAX_CONTEXT_FRAMES, MAX_CONTEXT_PAGES, type AskContextInput } from '../../shared/askContext'
import { chatThreadId } from '../../shared/chat'
import { isResidentLimit } from '../components/TeamAllowance'
import { ApiError, api, errorMessage, type Allowance } from './api'
import { askContextInput, type AskPick, type AskSelection } from './askContext'
import { uploadImageFrames } from './frameClipboard'
import { t } from './i18n'
import { posthog } from './posthog'
import { currentRunnerPick } from './runnerPick'
import { canEditOpenCanvas, useStore } from './store'

/** mirrors the server's asset cap */
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024

export interface AskAttachment {
  file: File
  /** object URL of its thumbnail; also what tells two of the same file apart */
  preview: string
  /** its reference frame, once uploaded: a second try does not add another */
  frameId?: string
}

interface AskField {
  canvasId: string | null
  /** the conversation on screen; null for a new one, undefined before the
   *  panel has picked one */
  threadId: string | null | undefined
  picks: AskPick[]
  attachments: AskAttachment[]
  /** the selection taken off the field (selectionKey) */
  dismissed: string | null
  /** what the last file handed over could not be, in words */
  attachError: string | null
}

const EMPTY = { threadId: undefined, picks: [], attachments: [], dismissed: null, attachError: null }

export const useAskField = create<AskField>(() => ({ canvasId: null, ...EMPTY }))

const field = () => useAskField.getState()

/** The field is `canvasId`'s from here; another canvas's leaves with it. */
export function enterAskField(canvasId: string) {
  if (field().canvasId === canvasId) return
  release(field().attachments)
  useAskField.setState({ canvasId, ...EMPTY })
}

function release(attachments: readonly AskAttachment[]) {
  for (const { preview } of attachments) URL.revokeObjectURL(preview)
}

/** The conversation on screen; null for a new one. */
export function showAskThread(threadId: string | null) {
  useAskField.setState({ threadId })
}

/** The Ask panel on one conversation, from anywhere on its canvas. */
export function openAskThread(canvasId: string, threadId: string) {
  enterAskField(canvasId)
  showAskThread(threadId)
  useStore.getState().setAskView('ask')
}

/** Point at a frame or a page by name, once. */
export function pickAskTarget(pick: AskPick) {
  const { picks } = field()
  const same = picks.filter(({ kind }) => kind === pick.kind)
  const full = same.length >= (pick.kind === 'frame' ? MAX_CONTEXT_FRAMES : MAX_CONTEXT_PAGES)
  if (full || same.some(({ id }) => id === pick.id)) return
  useAskField.setState({ picks: [...picks, pick] })
}

export function dropAskTarget({ kind, id }: AskPick) {
  useAskField.setState(({ picks }) => ({ picks: picks.filter((pick) => pick.kind !== kind || pick.id !== id) }))
}

export function dropAskSelection(key: string) {
  useAskField.setState({ dismissed: key })
}

/** Attach the images among these files, as many as one ask carries. */
export function attachImages(files: Iterable<File>) {
  const images = [...files].filter((file) => file.type.startsWith('image/'))
  if (!images.length) return
  const { attachments } = field()
  const room = MAX_ATTACHMENTS - attachments.length
  const fitting = images.filter((file) => file.size <= MAX_ATTACHMENT_BYTES)
  const oversize = images.find((file) => file.size > MAX_ATTACHMENT_BYTES)
  useAskField.setState({
    attachments: [
      ...attachments,
      ...fitting.slice(0, room).map((file) => ({ file, preview: URL.createObjectURL(file) })),
    ],
    attachError: oversize
      ? t('ask.imageTooBig', { name: oversize.name })
      : fitting.length > room
        ? t('ask.imagesTooMany', { count: MAX_ATTACHMENTS })
        : null,
  })
}

export function dropAttachment(attachment: AskAttachment) {
  release([attachment])
  useAskField.setState(({ attachments }) => ({
    attachments: attachments.filter(({ preview }) => preview !== attachment.preview),
    attachError: null,
  }))
}

/* ---- the send ---- */

/** How long after a send a newly drawn frame still gets the camera. */
const FLY_WINDOW_MS = 3 * 60_000

let cancelFlight: (() => void) | null = null

/**
 * After a send, the first frame that was not on the canvas before gets the
 * camera: what the agent draws streams in on screen, never somewhere the
 * person has to go and find. A store subscription rather than an effect:
 * closing Ask while the agent works must not cancel the flight. Leaving the
 * canvas does: another canvas's frames are all new to this watch. A newer
 * send replaces an older watch.
 */
function flyToNextFrame(canvasId: string, own: readonly string[]) {
  cancelFlight?.()
  const known = new Set([...(useStore.getState().canvas?.frames ?? []).map((frame) => frame.id), ...own])
  const unsubscribe = useStore.subscribe((s) => {
    /* null while a canvas loads: only a different canvas ends the watch */
    if (!s.canvas) return
    if (s.canvas.id !== canvasId) return stop()
    const arrived = s.canvas.frames.find((frame) => !known.has(frame.id))
    if (!arrived) return
    stop()
    s.requestFlyTo(arrived.id)
  })
  const timer = window.setTimeout(stop, FLY_WINDOW_MS)
  function stop() {
    unsubscribe()
    window.clearTimeout(timer)
    if (cancelFlight === stop) cancelFlight = null
  }
  cancelFlight = stop
}

/** Nothing is left to ask with: no free task and no model of their own. The
 *  cached allowance may be stale (an account connected in another tab), so
 *  the server says it; one that cannot be reached falls through, since it
 *  refuses the ask itself. */
async function usedUp(allowance: Allowance | null): Promise<boolean> {
  const none = (left: Allowance | null) => !!left && !left.byoModel && left.used >= left.limit
  return none(allowance) && none(await api.agentAllowance().catch(() => null))
}

/** Upload the images that have no frame yet; the field remembers each one's,
 *  so a send that fails after this does not put them on the canvas twice. */
async function uploadAttachments(canvasId: string): Promise<string[]> {
  const { attachments } = field()
  const waiting = attachments.filter(({ frameId }) => !frameId)
  const files = waiting.map(({ file }) => file)
  const frames = await uploadImageFrames(canvasId, files, { fallbackName: 'Attached image' })
  const uploaded = attachments.map((attachment) => ({
    ...attachment,
    frameId: attachment.frameId ?? frames[waiting.indexOf(attachment)]?.id,
  }))
  if (field().canvasId === canvasId) useAskField.setState({ attachments: uploaded })
  return uploaded.flatMap(({ frameId }) => (frameId ? [frameId] : []))
}

/** The ids the server says are no longer on the canvas. */
function missingIds(err: unknown): string[] {
  const missing = err instanceof ApiError && err.status === 400 ? err.body.missing : undefined
  return Array.isArray(missing) ? missing.map(String) : []
}

export interface AskSend {
  canvasId: string
  text: string
  allowance: Allowance | null
  /** absent once it was taken off the field */
  selection?: AskSelection
  /** the line answers what the agent asked: it is part of a run already paid
   *  for, and costs no task */
  answers?: boolean
  /** an ask picked from the start: what is in the field stays there and does
   *  not go with it */
  suggested?: boolean
}

/** The line a reply points at: the conversation's last. Its first one, which
 *  names it, may be long out of the server's log. */
function lastLineOf(threadId: string): string {
  return useStore.getState().chat.find((line) => chatThreadId(line) === threadId)?.id ?? threadId
}

/**
 * Send a line. Detached from the panel, which may close meanwhile: progress
 * and failure go to the store. The text, the images and what was pointed at
 * leave the field only once the line is in, so a failure leaves them all for
 * another try.
 */
export async function sendAsk({
  canvasId,
  text,
  allowance,
  selection,
  answers = false,
  suggested = false,
}: AskSend): Promise<void> {
  const store = useStore.getState()
  if (store.composerSend?.status === 'busy') return
  const { threadId } = field()
  const picks = suggested ? [] : field().picks
  store.setComposerSend({ canvasId, status: 'busy' })
  try {
    /* only an editor's line runs the agent: the others write to the room */
    if (canEditOpenCanvas(store) && !answers && (await usedUp(allowance))) {
      store.setComposerSend(null)
      store.setLimitWall(true)
      return
    }
    const attached = suggested ? [] : await uploadAttachments(canvasId)
    const context: AskContextInput | undefined = askContextInput(selection, picks, attached)
    const runner = currentRunnerPick()
    const line = await api.sendChat(canvasId, {
      text,
      ...(threadId ? { threadId: lastLineOf(threadId) } : {}),
      ...(context ? { context } : {}),
      ...(runner ? { runner } : {}),
    })
    posthog.capture('chat_message_sent', {
      attachments: attached.length,
      scope: selection?.kind ?? (picks.length ? 'named' : 'none'),
      runner: runner?.provider ?? 'default',
      thread: threadId ? 'reply' : 'new',
      suggested,
    })
    /* the room tells it too: here at once when it has not yet, and never
       over what it already said since */
    const here = useStore.getState()
    if (here.canvas?.id === canvasId && !here.chat.some(({ id }) => id === line.id)) here.upsertChat(line)
    if (line.forAgent || answers) flyToNextFrame(canvasId, attached)
    store.setComposerDraft(canvasId, typedSince(canvasId, text))
    store.setComposerSend(null)
    if (field().canvasId !== canvasId) return
    showAskThread(chatThreadId(line))
    if (suggested) return
    release(field().attachments)
    useAskField.setState((now) => ({
      picks: now.picks.filter((pick) => !picks.includes(pick)),
      attachments: [],
      attachError: null,
    }))
  } catch (err) {
    failed(canvasId, err)
  } finally {
    /* every meter on screen reads the allowance again */
    useStore.getState().allowanceChanged()
  }
}

/** The draft without the line that went: the next one may have been started
 *  after it meanwhile. */
function typedSince(canvasId: string, sent: string): string {
  const draft = (useStore.getState().composerDrafts[canvasId] ?? '').trimStart()
  return draft.startsWith(sent) ? draft.slice(sent.length).trimStart() : draft
}

function failed(canvasId: string, err: unknown) {
  const store = useStore.getState()
  if (isResidentLimit(err)) {
    store.setLimitWall(true)
    store.setComposerSend(null)
    return
  }
  const missing = missingIds(err)
  if (missing.length && field().canvasId === canvasId)
    useAskField.setState(({ picks, attachments }) => ({
      picks: picks.filter(({ id }) => !missing.includes(id)),
      attachments: attachments.filter(({ frameId }) => !frameId || !missing.includes(frameId)),
    }))
  if (!missing.length) console.error(err)
  store.setComposerSend({
    canvasId,
    status: 'error',
    message: missing.length ? t('ask.targetGone') : errorMessage(err, t('ask.sendFailed')),
    at: Date.now(),
  })
}
