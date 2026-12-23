import { type ReviewDecision, type RunFrame, type RunState } from '../../shared/runs'
import { goToFrame } from '../lib/goTo'
import { useT } from '../lib/i18n'
import { cn } from '@/lib/utils'
import type { RunReview } from '@/hooks/use-run-review'
import { ConfirmDialog } from './ui/alert-dialog'
import { Button } from './ui/button'

/* The frames a run created or changed, one row each: its name, which goes to
   it, and Keep / Revert while nobody has decided. Under them, both for all of
   them at once. A run that was stopped or failed asks nothing: its frames can
   only be put back. Presentational: useRunReview reads and decides. */

const QUIET = 'press h-6 flex-none rounded-control px-2 text-meta hover:bg-fill-2'

export interface RunFramesProps {
  /** the ones shown here */
  frames: readonly RunFrame[]
  /** what "all" stands for when it is not the ones shown: a launched plan
   *  lists each screen's frames, and settles the lot once, at its end */
  all?: readonly RunFrame[]
  /** the run's: only one that waits for its review can be kept */
  state: RunState
  /** absent for who can only read */
  onDecide?: (decision: ReviewDecision, frameId?: string) => void
  busy?: boolean
}

/** Nobody has decided on it, and it is still there to decide on. */
export const isPending = (frame: RunFrame) => frame.decision === 'pending' && frame.exists

export function RunFrames({ frames, all = frames, state, onDecide, busy = false }: RunFramesProps) {
  const t = useT()
  const keeps = state === 'needs_review'
  return (
    <div data-run-frames="" className="flex min-w-0 flex-col gap-0.5">
      {frames.length > 0 && (
        <ul aria-label={t('panels.runFrames')} className="m-0 flex list-none flex-col p-0">
          {frames.map((frame) => (
            <FrameRow key={frame.frameId} frame={frame} keeps={keeps} busy={busy} {...(onDecide ? { onDecide } : {})} />
          ))}
        </ul>
      )}
      {onDecide && all.filter(isPending).length > 1 && (
        <div className="flex items-center justify-end gap-1">
          {keeps && (
            <Button size="sm" data-run-keep-all="" disabled={busy} onClick={() => onDecide('keep')}>
              {t('panels.runKeepAll')}
            </Button>
          )}
          <Button size="sm" data-run-revert-all="" disabled={busy} onClick={() => onDecide('revert')}>
            {t('panels.runRevertAll')}
          </Button>
        </div>
      )}
    </div>
  )
}

interface FrameProps {
  frame: RunFrame
  /** it can be kept, not only put back */
  keeps: boolean
  busy: boolean
  onDecide?: (decision: ReviewDecision, frameId?: string) => void
}

function FrameRow(props: FrameProps) {
  const t = useT()
  const { frame } = props
  return (
    <li data-run-frame={frame.decision} className="flex h-7 min-w-0 items-center gap-2 text-meta">
      <Button
        variant="bare"
        size="inline"
        disabled={!frame.exists}
        title={frame.exists ? t('panels.activityGoTo', { name: frame.name }) : frame.name}
        className="block min-w-0 shrink truncate text-left text-meta font-normal text-ink disabled:text-ink-3 disabled:opacity-100"
        onClick={() => goToFrame(frame.frameId)}
      >
        {frame.name}
      </Button>
      <FrameNotes frame={frame} />
      <span className="ml-auto flex flex-none items-center gap-0.5">
        <FrameDecision {...props} />
      </span>
    </li>
  )
}

/** That the run made it, and that somebody changed it since: what a revert
 *  would remove, or lose. */
export function FrameNotes({ frame }: { frame: RunFrame }) {
  const t = useT()
  const notes = [
    frame.change === 'created' ? t('panels.runFrameNew') : '',
    frame.editedSince && frame.decision === 'pending' ? t('panels.runFrameEdited') : '',
  ].filter(Boolean)
  return notes.length ? <span className="min-w-0 truncate text-meta text-ink-3">{notes.join(' · ')}</span> : null
}

/** What was decided on it, or the two ways to decide. */
export function FrameDecision({ frame, keeps, busy, onDecide }: FrameProps) {
  const t = useT()
  if (!isPending(frame)) {
    const decided =
      frame.decision === 'kept'
        ? t('panels.runFrameKept')
        : frame.decision === 'reverted'
          ? t('panels.runFrameReverted')
          : t('panels.runFrameGone')
    return (
      <span
        title={frame.decidedBy ? t('panels.runFrameDecidedBy', { name: frame.decidedBy }) : undefined}
        className="text-meta text-ink-3"
      >
        {decided}
      </span>
    )
  }
  if (!onDecide) return null
  return (
    <>
      {keeps && (
        <Button
          variant="bare"
          size="sm"
          disabled={busy}
          aria-label={t('panels.runKeepFrame', { name: frame.name })}
          className={cn(QUIET, 'text-ink hover:text-ink')}
          onClick={() => onDecide('keep', frame.frameId)}
        >
          {t('panels.runKeep')}
        </Button>
      )}
      <Button
        variant="bare"
        size="sm"
        disabled={busy}
        aria-label={t('panels.runRevertFrame', { name: frame.name })}
        title={frame.change === 'created' ? t('panels.runRevertNewTitle') : t('panels.runRevertTitle')}
        className={cn(QUIET, 'text-ink-2 hover:text-ink')}
        onClick={() => onDecide('revert', frame.frameId)}
      >
        {t('panels.runRevert')}
      </Button>
    </>
  )
}

/** What may come with those frames: they could not be read, or one of them
 *  was edited since and a revert would lose that too. */
export function ReviewNotes({ review }: { review: RunReview }) {
  const t = useT()
  return (
    <>
      {review.failed && (
        <p className="m-0 flex items-center gap-2 pl-1 text-meta text-ink-2">
          {t('panels.runFramesFailed')}
          <Button variant="bare" size="inline" className="text-meta text-ink" onClick={review.retry}>
            {t('panels.activityRetry')}
          </Button>
        </p>
      )}
      <ConfirmDialog
        open={review.conflict !== null}
        onOpenChange={(open) => !open && review.dropConflict()}
        title={t('panels.runConflictTitle')}
        description={t('panels.runConflictDescription', { names: (review.conflict?.names ?? []).join(', ') })}
        confirmLabel={t('panels.runConflictConfirm')}
        destructive
        onConfirm={() => {
          review.dropConflict()
          review.conflict?.force()
        }}
      />
    </>
  )
}
