import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it, vi } from 'vitest'
import type { ElementComment, Frame } from '../shared/types.ts'
import type { Review } from '../shared/reviewInk.ts'

/* The review loop: a sent review asks for changes on every frame with a fix
   mark, resolving a frame's last open mark puts it up for review again, and
   nothing but a person signs a frame off. Persistence is stubbed; the store,
   the actions and the MCP server are the real ones. */
vi.mock('../server/db/persist.ts', () => ({
  saveFrame: () => {},
  saveFrameNow: async () => {},
  saveCanvas: () => {},
  saveTask: () => {},
  saveFeedback: () => {},
  saveComment: () => {},
  deleteComment: () => {},
  saveReview: () => {},
  deleteReview: () => {},
  saveActivity: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
  saveFrameVersion: () => {},
  saveComponent: () => {},
}))
vi.mock('../server/resident.ts', () => ({ onFeedback: () => {} }))
vi.mock('../server/distill.ts', () => ({ onDecision: () => {} }))

const actions = await import('../server/actions.ts')
const { store } = await import('../server/store.ts')
const { buildMcpServer } = await import('../server/mcp.ts')
const { parseMarkInput } = await import('../server/reviewInput.ts')

const OWNER = { id: 'owner-1', name: 'Bryan' }
const person = actions.resolveActor({ name: OWNER.name, kind: 'user' })

/** A canvas with three frames side by side, 400×300 each. */
function board() {
  const canvas = store.createCanvas('Loop', OWNER.id)
  const pageId = canvas.pages![0]!.id
  const make = (name: string, x: number) =>
    actions.createFrame(canvas.id, { name, html: `<h1>${name}</h1>`, x, y: 0, width: 400, height: 300 }, person)!
  return { canvas, pageId, home: make('Home', 0), pricing: make('Pricing', 500), about: make('About', 1000) }
}

/** A mark drawn over a frame the way the browser posts it. */
function mark(pageId: string, frame: Frame, color: 'red' | 'green' | 'blue', note = '') {
  const input = parseMarkInput(
    {
      pageId,
      color,
      note,
      frameId: frame.id,
      strokes: [
        {
          kind: 'pen',
          points: [
            { x: frame.x + 20, y: 20 },
            { x: frame.x + 120, y: 60 },
          ],
        },
      ],
    },
    (id) => store.getFrame(id),
  )
  if ('error' in input) throw new Error(input.error)
  return actions.addMark(frame.canvasId, input, OWNER.name, OWNER.id)!
}

const statusOf = (frame: Frame) => actions.frameStatusView(store.getFrame(frame.id)!).status

function send(canvasId: string) {
  const review = actions.getReviews(canvasId).find((r) => r.status === 'draft')!
  return actions.sendReview(review.id, OWNER.name, { wakeResident: false, userId: OWNER.id })!
}

async function connect() {
  const server = buildMcpServer(OWNER.name, OWNER.id)
  const client = new Client({ name: 'review-loop-test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean
      content: Array<{ type: string; text?: string }>
    }
    const text = result.content.find((c) => c.type === 'text')?.text ?? ''
    return { isError: !!result.isError, text, json: () => JSON.parse(text) as Record<string, unknown> }
  }
  return { call, client, close: () => client.close() }
}

describe('the review loop', () => {
  it('sends: each frame with a fix mark moves to Changes requested, the others stay', () => {
    const { canvas, pageId, home, pricing, about } = board()
    actions.setFrameApproval(about.id, true, OWNER)
    mark(pageId, home, 'red', 'Bigger title')
    mark(pageId, pricing, 'green', 'Keep the cards')
    mark(pageId, about, 'red', 'Wrong logo')
    expect(statusOf(home)).toBe('Draft')
    send(canvas.id)
    expect([statusOf(home), statusOf(pricing), statusOf(about)]).toEqual([
      'Changes requested',
      'Draft',
      'Changes requested',
    ])
    expect(store.getFrame(home.id)!.approval).toMatchObject({ statusId: 'changes', approvedBy: 'Bryan' })
    expect(actions.getActivity(canvas.id).map((a) => a.message)).toContain('moved “Home” to Changes requested')
  })

  it('a draft review moves nothing', () => {
    const { pageId, home } = board()
    mark(pageId, home, 'red', 'Not sent yet')
    expect(statusOf(home)).toBe('Draft')
  })

  it('resolves: the last open mark on a frame moves it to Ready for review, never to Approved', () => {
    const { canvas, pageId, home } = board()
    const first = mark(pageId, home, 'red', 'Bigger title')
    const second = mark(pageId, home, 'blue', 'Darker?')
    send(canvas.id)
    actions.resolveComment(first.id, 'Claude', { user: OWNER, agent: actions.resolveActor({ name: 'Claude' }) })
    expect(statusOf(home)).toBe('Changes requested')
    actions.resolveComment(second.id, 'Claude', { user: OWNER, agent: actions.resolveActor({ name: 'Claude' }) })
    expect(statusOf(home)).toBe('Ready for review')
    expect(store.getFrame(home.id)!.approval).toMatchObject({ approvedBy: 'Bryan', approvedVia: 'Claude' })
    expect(actions.getReviews(canvas.id)[0]?.status).toBe('done')
  })

  it('leaves a signed-off frame signed off when its keep mark is resolved', () => {
    const { canvas, pageId, home } = board()
    actions.setFrameApproval(home.id, true, OWNER)
    const keep = mark(pageId, home, 'green', 'Love this')
    send(canvas.id)
    expect(statusOf(home)).toBe('Approved')
    actions.resolveComment(keep.id, 'Bryan')
    expect(statusOf(home)).toBe('Approved')
  })

  it('a frame that only had an idea mark is up for review once it is answered', () => {
    const { canvas, pageId, pricing } = board()
    const idea = mark(pageId, pricing, 'blue', 'Annual toggle?')
    send(canvas.id)
    expect(statusOf(pricing)).toBe('Draft')
    actions.resolveComment(idea.id, 'Bryan')
    expect(statusOf(pricing)).toBe('Ready for review')
  })
})

describe('statuses for agents', () => {
  it('get_review and get_canvas show each frame’s status; resolve_comment moves it for the owner', async () => {
    const { canvas, pageId, home, pricing } = board()
    const fix = mark(pageId, home, 'red', 'Bigger title')
    mark(pageId, pricing, 'green')
    const review = send(canvas.id)
    const { call, close } = await connect()
    try {
      const read = (await call('get_review', { canvas_id: canvas.id, include_images: false })).json()
      expect(read.frames).toEqual([
        { id: home.id, name: 'Home', status: 'Changes requested', statusCategory: 'draft', openMarks: 1 },
        { id: pricing.id, name: 'Pricing', status: 'Draft', statusCategory: 'draft', openMarks: 1 },
      ])
      expect(String(read.how)).toContain('check_frame')

      const overview = (await call('get_canvas', { canvas_id: canvas.id })).json() as {
        frameStatuses: Array<{ name: string; category: string }>
        frames: Array<{ id: string; status: string; statusCategory: string; approvalStatus: string }>
      }
      expect(overview.frameStatuses.map((s) => s.name)).toEqual([
        'Draft',
        'Changes requested',
        'Ready for review',
        'Approved',
        'Implemented',
      ])
      expect(overview.frames.find((f) => f.id === home.id)).toMatchObject({
        status: 'Changes requested',
        statusCategory: 'draft',
        approvalStatus: 'draft',
      })
      const wanted = (await call('get_canvas', { canvas_id: canvas.id, status: 'Changes requested' })).json() as {
        frames: Array<{ id: string }>
      }
      expect(wanted.frames.map((f) => f.id)).toEqual([home.id])
      expect((await call('get_canvas', { canvas_id: canvas.id, status: 'Shipped' })).isError).toBe(true)

      const frame = (await call('get_frame', { frame_id: home.id })).json()
      expect(frame.status).toBe('Changes requested')

      expect(
        (await call('resolve_comment', { canvas_id: canvas.id, comment_id: fix.id, agent_name: 'Claude' })).isError,
      ).toBe(false)
      expect(statusOf(home)).toBe('Ready for review')
      expect(store.getFrame(home.id)!.approval).toMatchObject({ approvedBy: 'Bryan', approvedVia: 'Claude' })
      const again = (
        await call('get_review', { canvas_id: canvas.id, review_id: review.id, include_images: false })
      ).json()
      expect((again.frames as Array<{ status: string }>)[0]?.status).toBe('Ready for review')
    } finally {
      await close()
    }
  })

  it('set_frame_approval sets a named status for the person, only when asked', async () => {
    const { home } = board()
    const { call, client, close } = await connect()
    try {
      const { tools } = await client.listTools()
      const tool = tools.find((t) => t.name === 'set_frame_approval')!
      expect(tool.description).toContain('ONLY when a human asks you to')
      const set = await call('set_frame_approval', { frame_id: home.id, status: 'Approved', agent_name: 'Claude' })
      expect(set.isError).toBe(false)
      expect(set.json()).toMatchObject({ ok: true, status: 'Approved', frame: { status: 'Approved' } })
      expect(store.getFrame(home.id)!.approval).toMatchObject({
        status: 'ready_for_dev',
        approvedBy: 'Bryan',
        approvedVia: 'Claude',
      })
      const wrong = await call('set_frame_approval', { frame_id: home.id, status: 'Shipped', agent_name: 'Claude' })
      expect(wrong.isError).toBe(true)
      expect(wrong.text).toContain('“Ready for review” (review)')
    } finally {
      await close()
    }
  })
})

describe('Rust-owned reviews in Node memory', () => {
  it('mirrors review state and removed draft marks', () => {
    const canvasId = 'rust-review-canvas'
    const review: Review = {
      id: 'rust-review',
      canvasId,
      pageId: 'p1',
      status: 'draft',
      authorName: 'Bryan',
      createdAt: 1,
    }
    actions.rustReviewSaved(review, true)
    expect(actions.findReview(review.id)).toEqual(review)
    const sent = { ...review, status: 'sent' as const, sentAt: 2 }
    actions.rustReviewSaved(sent, false)
    expect(actions.getReviews(canvasId)).toEqual([sent])
    const done = { ...sent, status: 'done' as const, doneAt: 3 }
    actions.rustReviewSaved(done, false)
    expect(actions.findReview(review.id)?.status).toBe('done')
    const mark: ElementComment = {
      id: 'rust-mark',
      canvasId,
      pageId: 'p1',
      x: 1,
      y: 2,
      snippet: '',
      from: 'Bryan',
      text: '',
      at: 4,
      ink: { color: 'red', strokes: [], bbox: { x: 1, y: 2, width: 0, height: 0 } },
      intent: 'fix',
      reviewId: review.id,
    }
    actions.rustCommentAdded(canvasId, mark)
    expect(actions.findComment(mark.id)).toEqual(mark)
    actions.rustCommentsUpdated(canvasId, [{ ...mark, text: 'changed' }])
    expect(actions.findComment(mark.id)?.text).toBe('changed')
    actions.rustCommentsRemoved(canvasId, [mark.id])
    expect(actions.findComment(mark.id)).toBeUndefined()
    actions.rustReviewRemoved(canvasId, review.id)
    expect(actions.findReview(review.id)).toBeUndefined()
  })
})
