import { ApiError, api, errorMessage } from './api'
import { t } from './i18n'
import { syncRun } from './runSync'
import { useStore } from './store'

/** An option the agent offered, or the person's own words. */
export type RunAnswer = { option: string } | { text: string }

/** Answer what a run asked. One that no longer waits is read again, so what
 *  became of it shows instead of the question. */
export async function answerRun(runId: string, answer: RunAnswer): Promise<void> {
  const s = useStore.getState()
  try {
    s.upsertRun((await api.answerRun(runId, answer)).run)
  } catch (err) {
    const late = err instanceof ApiError && err.status === 409
    s.pushNotice(late ? t('panels.runAnswerLate') : errorMessage(err, t('panels.runAnswerFailed')))
    if (late) void syncRun(runId, { tail: true })
  }
}
