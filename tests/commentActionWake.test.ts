import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas, ElementComment, Frame } from '../shared/types.ts'

const mocks = vi.hoisted(() => ({ onFeedback: vi.fn() }))
vi.mock('../server/db/persist.ts', () => ({
  saveFrame: () => {},
  saveFrameNow: async () => {},
  saveCanvas: () => {},
  saveTask: () => {},
  saveFeedback: () => {},
  saveComment: () => {},
  saveActivity: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
  loadCanvasForResync: async () => undefined,
}))
vi.mock('../server/resident.ts', () => ({ onFeedback: mocks.onFeedback }))
vi.mock('../server/distill.ts', () => ({ onDecision: () => {} }))

const actions = await import('../server/actions.ts')
const { store } = await import('../server/store.ts')
const events = await import('../server/events.ts')
const { applyCommentAction } = await import('../server/canvasOwner.ts')

const CANVAS: Canvas = {
  id: 'c1',
  name: 'Board',
  ownerId: 'owner',
  createdAt: 0,
  updatedAt: 0,
  frames: [],
}
const FRAME: Frame = {
  id: 'f1',
  canvasId: CANVAS.id,
  name: 'Hero',
  html: '',
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'owner',
}
const comment = (extra: Partial<ElementComment> = {}): ElementComment => ({
  id: 'cm1',
  canvasId: CANVAS.id,
  frameId: FRAME.id,
  snippet: '<h1/>',
  from: 'Owner',
  fromUserId: 'owner',
  text: 'hello',
  at: 10,
  ...extra,
})

describe('comment events committed by Rust', () => {
  const seen: { type: string; [key: string]: unknown }[] = []
  let unsubscribe = () => {}

  beforeEach(() => {
    vi.clearAllMocks()
    seen.length = 0
    store.adoptCanvas(CANVAS)
    actions.hydrateLogs({
      tasks: new Map(),
      feedback: new Map(),
      comments: new Map([[CANVAS.id, []]]),
      activity: new Map(),
      decisions: new Map(),
      proposals: new Map(),
    })
    unsubscribe()
    unsubscribe = events.onCanvasEvent((_canvasId, event) => seen.push(event as never))
  })

  it('wakes the resident for an agent comment and emits the same event Node does', async () => {
    const root = comment({ forAgent: true, targetAgent: 'Diazo' })
    await applyCommentAction({
      kind: 'comment-action',
      canvasId: CANVAS.id,
      action: 'created',
      comment: root,
      thread: [root],
      frame: FRAME,
      actorKind: 'user',
      mentions: ['alex'],
    })
    await vi.waitFor(() => expect(mocks.onFeedback).toHaveBeenCalledWith(CANVAS.id))
    expect(actions.getComments(CANVAS.id)).toEqual([root])
    expect(seen).toEqual([
      {
        type: 'comment.created',
        comment: root,
        frame: FRAME,
        actorKind: 'user',
        mentions: ['alex'],
      },
    ])
  })

  it('does not wake for a plain comment, and emits replies and resolves', async () => {
    const root = comment({ text: 'root' })
    await applyCommentAction({
      kind: 'comment-action',
      canvasId: CANVAS.id,
      action: 'created',
      comment: root,
      thread: [root],
      frame: FRAME,
      actorKind: 'user',
    })
    expect(mocks.onFeedback).not.toHaveBeenCalled()
    const reply = comment({ id: 'cm2', parentId: root.id, text: 'reply', at: 11 })
    await applyCommentAction({
      kind: 'comment-action',
      canvasId: CANVAS.id,
      action: 'replied',
      comment: reply,
      thread: [root, reply],
      frame: FRAME,
      actorKind: 'agent',
    })
    expect(seen.map((event) => event.type)).toEqual(['comment.created', 'comment.replied'])
    expect(seen[1]).toMatchObject({ actorKind: 'agent', frame: FRAME })

    const closed = { ...root, resolvedBy: 'Owner', resolvedAt: 12 }
    await applyCommentAction({
      kind: 'comment-action',
      canvasId: CANVAS.id,
      action: 'resolved',
      comment: closed,
      thread: [closed, reply],
      frame: FRAME,
      by: 'Owner',
    })
    expect(seen[2]).toMatchObject({ type: 'comment.resolved', comment: closed, by: 'Owner', frame: FRAME })
  })

  it('wakes on retry and emits no canvas event for it', async () => {
    const retried = comment({ id: 'cm3', forAgent: true })
    await applyCommentAction({
      kind: 'comment-action',
      canvasId: CANVAS.id,
      action: 'retried',
      comment: retried,
      thread: [retried],
      wake: true,
    })
    await vi.waitFor(() => expect(mocks.onFeedback).toHaveBeenCalledWith(CANVAS.id))
    expect(seen).toEqual([])
    expect(actions.getComments(CANVAS.id)).toEqual([retried])
  })

  it.each(['claimed', 'failed', 'resolved'])(
    'keeps a %s request away from the agent after a reply or a move',
    async (end) => {
      const root = comment({ forAgent: true, targetAgent: 'Diazo' })
      const reply = comment({ id: 'cm2', parentId: root.id, text: 'thanks', at: 11 })
      const event = { kind: 'comment-action', canvasId: CANVAS.id }
      await applyCommentAction({ ...event, action: 'created', comment: { ...root }, thread: [{ ...root }] })
      expect(actions.takeAgentCommentsFor(CANVAS.id, 'Diazo')).toHaveLength(1)
      if (end === 'failed') actions.failComment(root.id, 'boom')
      if (end === 'resolved') actions.resolveComment(root.id, 'Diazo')

      /* Rust never saw what the agent did: Node may not write comments */
      await applyCommentAction({ ...event, action: 'replied', comment: reply, thread: [{ ...root }, reply] })
      expect(actions.pendingWorkAgents(CANVAS.id)).toEqual([])
      actions.rustCommentsUpdated(CANVAS.id, [{ ...root, x: 50, y: 60 }])
      expect(actions.findComment(root.id)).toMatchObject({ x: 50, y: 60, claimedBy: 'Diazo' })
      expect(actions.pendingWorkAgents(CANVAS.id)).toEqual([])
    },
  )
})
