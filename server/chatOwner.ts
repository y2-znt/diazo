import type { AskDesign } from '../shared/askContext.ts'
import type { ChatMessage } from '../shared/types.ts'
import * as actions from './actions.ts'
import type { ChatPostInput } from './actions.ts'
import { askOwner, canvasOwnerRust } from './canvasOwner.ts'
import * as runLifecycle from './runLifecycle.ts'
import { getRun, moveRun } from './runs.ts'

/**
 * The chat calls the Node worker makes under CANVAS_OWNER=rust (DIA-208):
 * Rust owns the `chat_messages` rows and the canvas state; Node tells it what
 * the worker claims, answers or fails. In Node mode these are the actions.
 */

type ChatAnswer = { message: ChatMessage | null; waited?: boolean; changed?: boolean }

async function chatCall<T>(action: string, body: Record<string, unknown>): Promise<T> {
  return askOwner<T>('POST', `/internal/canvas-chat/${action}`, body)
}

export async function findChatMessage(id: string): Promise<ChatMessage | undefined> {
  if (!canvasOwnerRust()) return actions.findChatMessage(id)
  return (await chatCall<ChatMessage | null>('message', { id })) ?? undefined
}

export async function chatThread(canvasId: string, rootId: string): Promise<ChatMessage[]> {
  if (!canvasOwnerRust()) return actions.chatThread(canvasId, rootId)
  return chatCall<ChatMessage[]>('thread', { canvasId, rootId })
}

export async function postChatMessage(canvasId: string, input: ChatPostInput): Promise<ChatMessage | undefined> {
  if (!canvasOwnerRust()) return actions.postChatMessage(canvasId, input)
  const message = await chatCall<ChatMessage | null>('agent-post', {
    canvasId,
    from: input.from,
    text: input.text,
    threadId: input.threadId ?? null,
    plan: input.plan ?? null,
    runner: input.runner ?? null,
  })
  return message ?? undefined
}

export async function waitingAsksFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
): Promise<ChatMessage[]> {
  if (!canvasOwnerRust()) return actions.waitingAsksFor(canvasId, agentName, payer, runner)
  return chatCall<ChatMessage[]>('waiting', {
    canvasId,
    agentName,
    payer: payer ?? null,
    runner: runner ?? null,
  })
}

export async function takeChatAsksFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
  only?: ReadonlySet<string>,
): Promise<ChatMessage[]> {
  if (!canvasOwnerRust()) return actions.takeChatAsksFor(canvasId, agentName, payer, runner, only)
  const taken = await chatCall<ChatMessage[]>('take', {
    canvasId,
    agentName,
    payer: payer ?? null,
    runner: runner ?? null,
    only: only ? [...only] : null,
  })
  for (const message of taken) runLifecycle.chatClaimed(message)
  return taken
}

export async function waitingDesignAsk(id: string): Promise<ChatMessage | undefined> {
  if (!canvasOwnerRust()) return actions.waitingDesignAsk(id)
  return (await chatCall<ChatMessage | null>('design-waiting', { id })) ?? undefined
}

export async function takeDesignAsk(id: string, agentName: string): Promise<ChatMessage | undefined> {
  if (!canvasOwnerRust()) return actions.takeDesignAsk(id, agentName)
  const taken = await chatCall<ChatMessage | null>('design-take', { id, agentName })
  if (taken) runLifecycle.chatClaimed(taken)
  return taken ?? undefined
}

export async function planAskDesign(id: string, design: AskDesign): Promise<ChatMessage | undefined> {
  if (!canvasOwnerRust()) return actions.planAskDesign(id, design)
  const updated = await chatCall<ChatMessage | null>('plan-design', { id, design })
  if (updated) runLifecycle.askDraws(updated, design.frameIds)
  return updated ?? undefined
}

export async function handAskToDesign(id: string): Promise<ChatMessage | undefined> {
  if (!canvasOwnerRust()) return actions.handAskToDesign(id)
  const handed = await chatCall<ChatMessage | null>('hand-design', { id })
  if (handed) runLifecycle.askHandedOff(handed)
  return handed ?? undefined
}

export async function answerChatAsk(id: string): Promise<ChatMessage | undefined> {
  if (!canvasOwnerRust()) return actions.answerChatAsk(id)
  const result = await chatCall<ChatAnswer>('answer', { id })
  const message = result.message ?? undefined
  if (result.changed && message?.forAgent) runLifecycle.chatAnswered(message)
  return message
}

export async function awaitChatAnswer(id: string): Promise<ChatMessage | undefined> {
  if (!canvasOwnerRust()) return actions.awaitChatAnswer(id)
  const result = await chatCall<ChatAnswer>('await', { id })
  const message = result.message ?? undefined
  if (result.waited && message) runLifecycle.chatWaits(message)
  return message
}

export async function failChatAsk(id: string, reason: string): Promise<ChatMessage | undefined> {
  if (!canvasOwnerRust()) return actions.failChatAsk(id, reason)
  const result = await chatCall<ChatAnswer>('fail', { id, reason })
  const message = result.message ?? undefined
  if (result.changed && message?.forAgent) runLifecycle.chatFailed(message, reason)
  return message
}

export async function reviseChatPlans(canvasId: string, rootId: string, exceptId: string): Promise<void> {
  if (!canvasOwnerRust()) {
    actions.reviseChatPlans(canvasId, rootId, exceptId)
    return
  }
  await chatCall<ChatMessage[]>('revise-plans', { canvasId, rootId, exceptId })
}

/** Rust owns the ask: Node must neither write it nor look for it in memory. */
const rustAsk = (runId: string) => canvasOwnerRust() && Boolean(getRun(runId)?.chatMessageId)

/** An ask lost with its process is not put back in the queue yet: it fails, visibly. */
export function resumeLostRun(runId: string, reason: string): boolean {
  return !rustAsk(runId) && actions.resumeLostRun(runId, reason)
}

export async function failLostRun(runId: string, reason: string): Promise<void> {
  const run = getRun(runId)
  if (!rustAsk(runId) || !run?.chatMessageId) return actions.failLostRun(runId, reason)
  if (run.state !== 'running') return
  const message = await failChatAsk(run.chatMessageId, reason)
  if (getRun(runId)?.state !== 'running') return
  /* Rust had the ask answered, or no longer has it: the run still ends */
  if (!message?.answeredAt) moveRun(runId, 'failed', { error: reason })
  else if (runLifecycle.openAskOf(runId)) runLifecycle.chatWaits(message)
  else runLifecycle.chatAnswered(message)
}
