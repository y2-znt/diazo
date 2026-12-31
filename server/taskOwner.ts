import type { Actor, AgentTask } from '../shared/types.ts'
import * as actions from './actions.ts'
import {
  CanvasOwnerError,
  askOwner,
  canvasOwnerRust,
  ownerRecentlyUnavailable,
  ownerUnavailable,
} from './canvasOwner.ts'
import { env } from './env.ts'

/**
 * The task calls the Node worker makes under CANVAS_OWNER=rust (DIA-209):
 * Rust owns the `tasks` rows and the canvas state; Node tells it what the
 * worker claims, advances, fails or clears. In Node mode these are the
 * actions.
 */

const ownerTasks = () => canvasOwnerRust() || env.DIAZO_TEST_CANVAS_OWNER

const tails = new Map<string, Promise<unknown>>()

function serial<T>(canvasId: string, work: () => Promise<T>): Promise<T> {
  const previous = tails.get(canvasId) ?? Promise.resolve()
  const next = previous.then(work, work)
  tails.set(
    canvasId,
    next.catch(() => undefined),
  )
  return next
}

function taskCall<T>(canvasId: string, action: string, body: Record<string, unknown>): Promise<T> {
  return serial(canvasId, () => askOwner<T>('POST', `/internal/canvas-tasks/${action}`, { canvasId, ...body }))
}

const missing = (error: unknown) => error instanceof CanvasOwnerError && error.status === 404

export function waitingCardsFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
): Promise<AgentTask[]> {
  if (!ownerTasks()) return Promise.resolve(actions.waitingCardsFor(canvasId, agentName, payer, runner))
  return taskCall<AgentTask[]>(canvasId, 'waiting', {
    agentName,
    payer: payer ?? null,
    runner: runner ?? null,
  })
}

export function takeQueuedCardsFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
  only?: ReadonlySet<string>,
): Promise<AgentTask[]> {
  if (!ownerTasks()) return Promise.resolve(actions.takeQueuedCardsFor(canvasId, agentName, payer, runner, only))
  return taskCall<AgentTask[]>(canvasId, 'take', {
    agentName,
    payer: payer ?? null,
    runner: runner ?? null,
    only: only ? [...only] : null,
  })
}

export async function boardCard(canvasId: string, cardId: string): Promise<AgentTask | undefined> {
  if (!ownerTasks()) return actions.boardCard(canvasId, cardId)
  return (await taskCall<AgentTask | null>(canvasId, 'board', { cardId })) ?? undefined
}

function ownerGone(error: unknown): boolean {
  return ownerUnavailable(error)
}

/** Rust is gone: the run still ends in Node's memory and run registry, with
 *  no row written, as a lost owner leaves work for the next boot to reconcile. */
function advanceLocally(canvasId: string, cardId: string, by: Actor): AgentTask | undefined {
  const card = actions.getTasks(canvasId).find((task) => task.id === cardId && task.queuedBy)
  if (!card) return undefined
  if (card.endedAt || card.failedAt) return card
  const pipeline = actions.pipelineOf(card)
  const nextStage = (card.stage ?? 0) + 1
  if (nextStage >= pipeline.length) {
    const ended: AgentTask = { ...card, endedAt: Date.now() }
    actions.rustTaskAction({ canvasId, action: 'done', tasks: [ended], task: ended })
    return ended
  }
  const next: AgentTask = { ...card, stage: nextStage, agentName: '' }
  delete next.claimedAt
  delete next.failedAt
  delete next.failureReason
  actions.rustTaskAction({ canvasId, action: 'handed-off', tasks: [next], task: next, actor: by })
  return next
}

function failLocally(canvasId: string, cardId: string, reason: string): AgentTask | undefined {
  const card = actions.getTasks(canvasId).find((task) => task.id === cardId && task.queuedBy)
  if (!card) return undefined
  if (card.endedAt || card.failedAt) return card
  const failed: AgentTask = { ...card, failedAt: Date.now(), failureReason: reason }
  actions.rustTaskAction({ canvasId, action: 'failed', tasks: [failed], task: failed, reason })
  return failed
}

export async function advanceCard(canvasId: string, cardId: string, by: Actor): Promise<AgentTask | undefined> {
  if (!ownerTasks()) return actions.advanceCard(canvasId, cardId, by)
  if (ownerRecentlyUnavailable()) return advanceLocally(canvasId, cardId, by)
  try {
    const card = await taskCall<AgentTask | null>(canvasId, 'advance', { cardId, actor: by })
    return card ?? undefined
  } catch (error) {
    if (ownerGone(error)) return advanceLocally(canvasId, cardId, by)
    throw error
  }
}

export async function completeCard(canvasId: string, cardId: string): Promise<AgentTask | undefined> {
  if (!ownerTasks()) return actions.completeCard(canvasId, cardId)
  try {
    return (await taskCall<AgentTask | null>(canvasId, 'complete', { cardId })) ?? undefined
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
}

export async function failCard(canvasId: string, cardId: string, reason: string): Promise<AgentTask | undefined> {
  if (!ownerTasks()) return actions.failCard(canvasId, cardId, reason)
  if (ownerRecentlyUnavailable()) return failLocally(canvasId, cardId, reason)
  try {
    const card = await taskCall<AgentTask | null>(canvasId, 'fail', { cardId, reason })
    return card ?? undefined
  } catch (error) {
    if (ownerGone(error)) return failLocally(canvasId, cardId, reason)
    throw error
  }
}

export async function stopCard(canvasId: string, cardId: string, by: string): Promise<AgentTask | undefined> {
  if (!ownerTasks()) return actions.stopCard(canvasId, cardId, by)
  try {
    return (await taskCall<AgentTask | null>(canvasId, 'stop', { cardId, by })) ?? undefined
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
}

export async function retryCard(
  canvasId: string,
  cardId: string,
  by: string,
  heldTask?: string,
): Promise<AgentTask | undefined> {
  if (!ownerTasks()) return actions.retryCard(canvasId, cardId, by, heldTask)
  try {
    return (
      (await taskCall<AgentTask | null>(canvasId, 'retry', { cardId, by, heldTask: heldTask ?? null })) ?? undefined
    )
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
}

export async function awaitCardAnswer(
  canvasId: string,
  cardId: string,
  agentName: string,
): Promise<AgentTask | undefined> {
  if (!ownerTasks()) return actions.awaitCardAnswer(canvasId, cardId, agentName)
  return (await taskCall<AgentTask | null>(canvasId, 'await-answer', { cardId, agentName })) ?? undefined
}

export function setAgentStatus(canvasId: string, actor: Actor, status: string): void {
  if (!ownerTasks()) {
    actions.setAgentStatus(canvasId, actor, status)
    return
  }
  if (ownerRecentlyUnavailable()) return
  void taskCall<null>(canvasId, 'set-status', {
    actor: {
      name: actor.name,
      kind: actor.kind,
      color: actor.color,
      ...(actor.clientId ? { clientId: actor.clientId } : {}),
      ...(actor.owner ? { owner: actor.owner } : {}),
      ...(actor.runId ? { runId: actor.runId } : {}),
    },
    status,
  }).catch((error: unknown) => {
    console.error('[resident] task status failed', error)
  })
}

export async function reconcileInterruptedTasks(): Promise<void> {
  if (!ownerTasks()) return
  const writes = actions.takeInterruptedTaskWrites()
  if (writes.length === 0) return
  const byCanvas = new Map<string, typeof writes>()
  for (const write of writes) {
    const list = byCanvas.get(write.canvasId) ?? []
    list.push(write)
    byCanvas.set(write.canvasId, list)
  }
  for (const [canvasId, list] of byCanvas) {
    await taskCall<null>(canvasId, 'reconcile', {
      tasks: list.map(({ id, endedAt, failedAt, failureReason }) => ({
        id,
        endedAt: endedAt ?? null,
        failedAt: failedAt ?? null,
        failureReason: failureReason ?? null,
      })),
    })
  }
}

export async function taskCanvasId(taskId: string): Promise<string | undefined> {
  if (!ownerTasks()) return actions.taskCanvasId(taskId)
  const answer = await askOwner<string | null>('POST', '/internal/canvas-tasks/task-canvas', { id: taskId })
  return answer ?? undefined
}
