import type { Run, RunEvent, RunEventBody, RunState } from '../shared/runs'
import type { Canvas, ChatMessage, ChatPlan, Frame } from '../shared/types'

/* Rows the Ask tests read: a canvas, a run and its events, the lines of a
   conversation. Ann asks, Ben writes too, Diazo answers. */

export const CANVAS = 'c'

export function aCanvas(role: 'edit' | 'comment' | 'view' = 'edit', extra: Partial<Canvas> = {}): Canvas {
  return { id: CANVAS, name: 'Portal', role, pages: [{ id: 'p', name: 'Page 1' }], frames: [], ...extra } as Canvas
}

export function aFrame(id: string, extra: Partial<Frame> = {}): Frame {
  return {
    id,
    canvasId: CANVAS,
    pageId: 'p',
    name: id,
    html: '<p>x</p>',
    x: 0,
    y: 0,
    width: 400,
    height: 300,
    ...extra,
  } as Frame
}

/** The run of the ask `q1`, unless told otherwise. */
export function aRun(state: RunState, extra: Partial<Run> = {}): Run {
  return {
    id: 'run_1',
    canvasId: CANVAS,
    kind: 'chat',
    agent: 'Diazo',
    owner: { name: 'Ann' },
    state,
    title: 'Tighten the hero',
    chatMessageId: 'q1',
    frameIds: [],
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
    createdAt: 1,
    ...(state === 'queued' ? {} : { startedAt: 1 }),
    ...extra,
  }
}

/** Events in order, one time unit apart unless an entry says when. */
export function eventsOf(bodies: readonly (RunEventBody & { at?: number })[], runId = 'run_1'): RunEvent[] {
  return bodies.map((body, i) => ({ at: i + 1, ...body, runId, seq: i + 1 }))
}

export const moved = (to: RunState, from: RunState | null = 'queued', by?: string): RunEventBody => ({
  type: 'state',
  payload: { from, to, ...(by ? { by } : {}) },
})

/** A person's line. */
export function said(id: string, text: string, at: number, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, canvasId: CANVAS, from: 'Ann', fromUserId: 'ann', text, at, ...extra }
}

/** A line that asks the agent something. */
export const asked = (id: string, text: string, at: number, extra: Partial<ChatMessage> = {}): ChatMessage =>
  said(id, text, at, { forAgent: true, ...extra })

/** What the agent says in the thread `q1`. */
export function told(id: string, text: string, at: number, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, canvasId: CANVAS, from: 'Diazo', agent: true, text, at, threadId: 'q1', ...extra }
}

export function aPlan(extra: Partial<ChatPlan> = {}): ChatPlan {
  return {
    summary: 'A landing page and a pricing sheet.',
    screens: [
      { name: 'Landing', width: 1280, height: 800, outline: 'hero, features, footer' },
      { name: 'Pricing', width: 1280, height: 800, outline: 'three tiers' },
    ],
    openQuestions: ['Which brand font?'],
    status: 'proposed',
    ...extra,
  }
}
