import type { TaskFeedback } from '../shared/types.ts'
import * as actions from './actions.ts'
import { askOwner, canvasOwnerRust, ownerRecentlyUnavailable, ownerUnavailable } from './canvasOwner.ts'
import { env } from './env.ts'

/**
 * The feedback calls the Node worker makes under CANVAS_OWNER=rust (DIA-209):
 * Rust owns the `feedback` rows and the canvas state; Node tells it what the
 * worker claims, fails, completes or retries. In Node mode these are the
 * actions.
 */

const ownerFeedback = () => canvasOwnerRust() || env.DIAZO_TEST_CANVAS_OWNER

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

function feedbackCall<T>(canvasId: string, action: string, body: Record<string, unknown>): Promise<T> {
  return serial(canvasId, () => askOwner<T>('POST', `/internal/canvas-feedback/${action}`, { canvasId, ...body }))
}

function failLocally(feedbackId: string, reason: string): TaskFeedback | undefined {
  const feedback = actions.findFeedback(feedbackId)
  if (!feedback) return undefined
  const failed: TaskFeedback = { ...feedback, failedAt: Date.now(), failureReason: reason }
  actions.rustFeedbackAction({
    canvasId: feedback.canvasId,
    action: 'failed',
    feedbacks: [failed],
    feedback: failed,
  })
  return failed
}

function completeLocally(feedbackId: string): TaskFeedback | undefined {
  const feedback = actions.findFeedback(feedbackId)
  if (!feedback) return undefined
  const completed: TaskFeedback = { ...feedback, completedAt: Date.now() }
  delete completed.failedAt
  delete completed.failureReason
  actions.rustFeedbackAction({
    canvasId: feedback.canvasId,
    action: 'completed',
    feedbacks: [completed],
    feedback: completed,
  })
  return completed
}

export async function takeFeedbackFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
): Promise<TaskFeedback[]> {
  if (!ownerFeedback()) return actions.takeFeedbackFor(canvasId, agentName, payer, runner)
  return feedbackCall<TaskFeedback[]>(canvasId, 'take', {
    agentName,
    payer: payer ?? null,
    runner: runner ?? null,
  })
}

export async function failTaskFeedback(feedbackId: string, reason: string): Promise<TaskFeedback | undefined> {
  if (!ownerFeedback()) return actions.failTaskFeedback(feedbackId, reason)
  if (ownerRecentlyUnavailable()) return failLocally(feedbackId, reason)
  const found = actions.findFeedback(feedbackId)
  if (!found) return undefined
  try {
    const feedback = await feedbackCall<TaskFeedback | null>(found.canvasId, 'fail', { feedbackId, reason })
    return feedback ?? undefined
  } catch (error) {
    if (ownerUnavailable(error)) return failLocally(feedbackId, reason)
    throw error
  }
}

export async function completeTaskFeedback(feedbackId: string): Promise<TaskFeedback | undefined> {
  if (!ownerFeedback()) return actions.completeTaskFeedback(feedbackId)
  if (ownerRecentlyUnavailable()) return completeLocally(feedbackId)
  const found = actions.findFeedback(feedbackId)
  if (!found) return undefined
  try {
    const feedback = await feedbackCall<TaskFeedback | null>(found.canvasId, 'complete', { feedbackId })
    return feedback ?? undefined
  } catch (error) {
    if (ownerUnavailable(error)) return completeLocally(feedbackId)
    throw error
  }
}

export async function retryTaskFeedback(feedbackId: string, by: string): Promise<TaskFeedback | undefined> {
  if (!ownerFeedback()) return actions.retryTaskFeedback(feedbackId, by)
  const found = actions.findFeedback(feedbackId)
  if (!found) return undefined
  const feedback = await feedbackCall<TaskFeedback | null>(found.canvasId, 'retry', { feedbackId, by })
  return feedback ?? undefined
}

export async function reconcileInterruptedFeedback(): Promise<void> {
  if (!ownerFeedback()) return
  const writes = actions.takeInterruptedFeedbackWrites()
  if (writes.length === 0) return
  const byCanvas = new Map<string, typeof writes>()
  for (const write of writes) {
    const list = byCanvas.get(write.canvasId) ?? []
    list.push(write)
    byCanvas.set(write.canvasId, list)
  }
  for (const [canvasId, list] of byCanvas) {
    try {
      await feedbackCall<null>(canvasId, 'reconcile', {
        feedbacks: list.map(({ id, failedAt, failureReason }) => ({ id, failedAt, failureReason })),
      })
    } catch (error) {
      console.error('[resident] interrupted feedback not reconciled', canvasId, error)
    }
  }
}
