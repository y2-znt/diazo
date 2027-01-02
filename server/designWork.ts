import type { RunAsk } from '../shared/runs.ts'
import type { Actor, AgentTask, ChatMessage } from '../shared/types.ts'
import { framePageId } from '../shared/pages.ts'
import { canEditCanvas } from './access.ts'
import { findChatMessage, getTasks } from './actions.ts'
import { postAgentChat, postLastLine } from './agentChat.ts'
import * as chat from './chatOwner.ts'
import * as task from './taskOwner.ts'
import { contextPage } from './askContext.ts'
import * as runLifecycle from './runLifecycle.ts'
import * as runs from './runs.ts'
import { cutText } from './storable.ts'
import { store } from './store.ts'
import type { FramePlacement } from './tools/placement.ts'

/**
 * What the design loop (server/resident.ts) works on: a board card, or a chat
 * ask the agent took on as design work. The loop is the same for both; they
 * differ in where a question and the closing words go, and in what settles.
 */

/** How much of its words a card or an ask is called by. */
const LABEL_CHARS = 80

export type QuestionAsk = Extract<RunAsk, { type: 'question' }>

export interface DesignJob {
  /** the card's id, or the ask's */
  id: string
  /** its run (docs/runs.md) */
  runId: string
  /** what it is called to the agent */
  label: string
  /** the words that decide the strategy, the skills and the sites it needs */
  text: string
  /** it ended under the loop: a person stopped it, or it failed */
  over: () => boolean
  /** put a question to the person, where they answer it */
  ask: (question: QuestionAsk) => void | Promise<void>
  /** the turn ended on that question: the run waits for the answer */
  wait: () => void | Promise<void>
  done: (summary: string) => void | Promise<void>
  fail: (reason: string) => void | Promise<void>
}

export function cardJob(canvasId: string, card: AgentTask, actor: Actor): DesignJob {
  const runId = runLifecycle.cardRun(canvasId, card).id
  return {
    id: card.id,
    runId,
    label: `the card “${cutText(card.status, LABEL_CHARS)}”`,
    text: card.status,
    /* Rust gives the worker a copy: read the card Node keeps in step. */
    over: () => {
      const current = getTasks(canvasId).find((item) => item.id === card.id)
      return Boolean(current?.failedAt || current?.endedAt)
    },
    ask: (question) => runLifecycle.agentAsked([runId], question),
    wait: async () => {
      await task.awaitCardAnswer(canvasId, card.id, actor.name)
    },
    /* a card moves to the next agent in its pipeline, or finishes here */
    done: async () => {
      await task.advanceCard(canvasId, card.id, actor)
    },
    fail: async (reason) => {
      await task.failCard(canvasId, card.id, reason)
    },
  }
}

/** An ask is answered in its thread: the question, the closing words and the
 *  reason it failed are all lines of the agent there (`revived`: postLastLine). */
export function askJob(ask: ChatMessage, actor: Actor, revived = false): DesignJob {
  const { canvasId } = ask
  const runId = runLifecycle.chatRun(ask).id
  return {
    id: ask.id,
    runId,
    label: `the ask “${cutText(ask.text, LABEL_CHARS)}”`,
    text: [ask.text, ask.design?.brief ?? ''].join('\n'),
    over: () => {
      const current = findChatMessage(ask.id)
      return Boolean(current?.failedAt || current?.answeredAt)
    },
    ask: async (question) => {
      const line = await postAgentChat(canvasId, actor, ask, question.payload.text)
      runLifecycle.agentAsked(
        [runId],
        line ? { ...question, payload: { ...question.payload, messageId: line.id } } : question,
      )
    },
    wait: async () => {
      await chat.awaitChatAnswer(ask.id)
    },
    done: async (summary) => {
      if (summary) await postLastLine(canvasId, actor, ask, summary, revived)
      await chat.answerChatAsk(ask.id)
    },
    fail: async (reason) => {
      await postLastLine(canvasId, actor, ask, reason, revived)
      await chat.failChatAsk(ask.id, reason)
    },
  }
}

/** Why this ask may not draw, if it may not: only the ask of someone who can
 *  edit the canvas does. Read when the agent takes it on and again when the
 *  work starts, since the right may be gone by then. */
export function drawRefusal(ask: ChatMessage): string | undefined {
  const canvas = store.getCanvas(ask.canvasId)
  if (canvas && canEditCanvas(ask.fromUserId, canvas)) return undefined
  return `${ask.from} cannot edit this canvas, so nothing was drawn.`
}

/** An ask the loop will not start: it fails in its thread, and its run with it. */
export async function refuseAsk(ask: ChatMessage, actor: Actor, reason: string): Promise<void> {
  const job = askJob(ask, actor)
  runs.emit(job.runId, { type: 'error', payload: { reason, retryable: false } })
  await job.fail(reason)
}

/** The page a new frame of this ask goes on: the one the person was on. */
export function askPlacement(ask: ChatMessage): FramePlacement | undefined {
  const canvas = store.getCanvas(ask.canvasId)
  const frame = ask.design?.frameIds.map((id) => store.getFrame(id)).find((f) => f?.canvasId === ask.canvasId)
  const pageId = contextPage(ask.canvasId, ask.context) ?? (canvas && frame ? framePageId(canvas, frame) : undefined)
  return pageId ? { pageId } : undefined
}
