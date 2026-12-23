import type { Run } from '../../shared/runs'
import { isResidentLimit } from '../components/TeamAllowance'
import { reportLimit } from './agentUi'
import { api, errorMessage } from './api'
import type { Translate } from './i18n'

/* A run is stopped by its own id, but asked for again through what it is the
   run of: its board card, or its line in the conversation. */

/** Why one of these failed, in words. Nothing for the free tier's limit, which
 *  puts its own wall up. */
export function actionProblem(err: unknown, t: Translate): string | undefined {
  if (!isResidentLimit(err)) return errorMessage(err, t('runs.actionFailed'))
  reportLimit(err)
  return undefined
}

export const stopRun = (run: Run): Promise<unknown> => api.stopRun(run.id)

export function retryRun(run: Run): Promise<unknown> {
  if (run.taskId) return api.retryCard(run.canvasId, run.taskId)
  if (run.chatMessageId) return api.retryChatAsk(run.chatMessageId)
  return Promise.reject(new Error('This run has no card or message to ask again.'))
}
