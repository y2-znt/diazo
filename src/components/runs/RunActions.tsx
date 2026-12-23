import { useState } from 'react'
import type { ListedRun } from '../../../shared/runList'
import { openAsk, type Run, type RunEvent, type RunFrame } from '../../../shared/runs'
import { isFirstClick } from '../../lib/agentUi'
import { threadOfRun } from '../../lib/runThread'
import { api } from '../../lib/api'
import { openAskThread } from '../../lib/askField'
import { goToFrames } from '../../lib/goTo'
import { useT } from '../../lib/i18n'
import { actionProblem, retryRun, stopRun } from '../../lib/runActions'
import { answerRun } from '../../lib/runAnswer'
import { useFrameNames } from '../../lib/runFacts'
import { framesLeft, isRetryable, isStoppable } from '../../lib/runWords'
import { useWorkspaceName } from '../../lib/workspaceName'
import { useRunReview } from '@/hooks/use-run-review'
import { isPending, ReviewNotes, RunFrames } from '../RunFrames'
import { RunQuestion } from '../RunQuestion'
import { Button } from '../ui/button'
import { StopIcon } from '../ui/icons'
import { RunRoute } from './RunRoute'

const NONE: readonly RunFrame[] = []

/**
 * The foot of a run: the question it asks or the frames to decide on one by
 * one, then what can be done with it now, the pressing one in blue. A run with
 * nothing to do has no foot.
 */
export function RunActions({
  run,
  events,
  runs,
  canEdit,
}: {
  run: Run
  events: readonly RunEvent[]
  /** the others on the canvas: the outside agents a card can be left for */
  runs: readonly ListedRun[]
  canEdit: boolean
}) {
  const t = useT()
  const names = useFrameNames()
  const workspace = useWorkspaceName()
  const review = useRunReview(run, events)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()

  const ask = run.state === 'needs_input' ? openAsk(events) : undefined
  const question = ask?.type === 'question' ? ask.payload : undefined
  const planThread = ask?.type === 'plan' ? threadOfRun(run) : undefined
  const pending = review.frames.filter(isPending)
  const several = pending.length > 1
  const keeps = canEdit && run.state === 'needs_review' && pending.length > 0
  const reverts = canEdit && pending.length > 0
  const left = framesLeft(run, names)
  const { taskId } = run
  /* a plan is let go in its conversation */
  const stops = canEdit && isStoppable(run) && ask?.type !== 'plan'
  const retries = canEdit && isRetryable(run)
  const routes = canEdit && run.state === 'queued' && run.kind === 'task' && taskId
  const acts = !!planThread || stops || retries || !!routes || reverts

  const act = async (work: Promise<unknown>) => {
    setBusy(true)
    setProblem(undefined)
    try {
      await work
    } catch (err) {
      setProblem(actionProblem(err, t))
    }
    setBusy(false)
  }

  return (
    <>
      {question && (
        <div data-run-asks="" className="mx-5 mt-2 mb-3 flex-none rounded-field bg-fill px-3 py-2.5">
          <RunQuestion
            key={question.id}
            question={question}
            {...(canEdit ? { onAnswer: (given) => answerRun(run.id, given) } : {})}
          />
        </div>
      )}
      {review.frames.length > 1 && pending.length > 0 && (
        <div
          data-run-decides=""
          className="mx-5 mt-2 mb-3 max-h-[min(250px,28svh)] flex-none overflow-y-auto overscroll-contain rounded-field bg-fill px-3 py-1.5"
        >
          <RunFrames
            frames={review.frames}
            all={NONE}
            state={run.state}
            busy={review.busy}
            {...(canEdit ? { onDecide: review.decide } : {})}
          />
        </div>
      )}
      <div className="mx-5 mb-3 flex-none empty:hidden">
        <ReviewNotes review={review} />
      </div>
      {(acts || left.length > 0) && (
        <footer data-run-actions="" className="flex flex-none flex-col border-t border-line-soft px-5 py-3">
          {problem && (
            <p role="alert" data-run-problem="" className="m-0 pb-2 text-meta break-words text-danger">
              {problem}
            </p>
          )}
          <div className="flex min-w-0 items-center gap-1.5">
            {planThread && (
              <Button variant="action" data-run-plan="" onClick={() => openAskThread(run.canvasId, planThread)}>
                {t('runs.openPlan')}
              </Button>
            )}
            {keeps && (
              <Button variant="action" data-run-keep="" disabled={review.busy} onClick={() => review.decide('keep')}>
                {t(several ? 'panels.runKeepAll' : 'panels.runKeep')}
              </Button>
            )}
            {stops && (
              <Button
                data-run-stop=""
                disabled={busy}
                onClick={(e) => {
                  if (isFirstClick(e)) void act(stopRun(run))
                }}
              >
                {run.state !== 'queued' && <StopIcon size={14} />}
                {t(run.state === 'queued' ? 'runs.cancel' : 'runs.stop')}
              </Button>
            )}
            {retries && (
              <Button
                data-run-retry=""
                disabled={busy}
                onClick={(e) => {
                  if (isFirstClick(e)) void act(retryRun(run))
                }}
              >
                {t('runs.retry')}
              </Button>
            )}
            {routes && (
              <RunRoute
                run={run}
                runs={runs}
                disabled={busy}
                onRoute={(route) => void act(api.setCardRoute(run.canvasId, taskId, route))}
              />
            )}
            {reverts && (
              <Button
                data-run-revert=""
                disabled={review.busy}
                title={
                  several
                    ? undefined
                    : t(pending[0]?.change === 'created' ? 'panels.runRevertNewTitle' : 'panels.runRevertTitle')
                }
                onClick={() => review.decide('revert')}
              >
                {t(several ? 'panels.runRevertAll' : 'panels.runRevert')}
              </Button>
            )}
            {left.length > 0 && (
              <Button variant={acts ? 'ghost' : 'default'} data-run-open="" onClick={() => goToFrames(left)}>
                {t(left.length > 1 ? 'runs.openFrames' : 'runs.openFrame')}
              </Button>
            )}
            <span title={workspace} className="ml-auto min-w-0 truncate text-meta text-ink-3 @max-[460px]:hidden">
              {workspace}
            </span>
          </div>
        </footer>
      )}
    </>
  )
}
