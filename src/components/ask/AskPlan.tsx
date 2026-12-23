import { useEffect, useMemo, useState } from 'react'
import { isOpenPlan } from '../../../shared/chat'
import { isWorkOver, openAsk, reviewOutcome, type Run, type RunEvent, type RunFrame } from '../../../shared/runs'
import type { ChatMessage, ChatPlan, ChatPlanReference, ChatPlanScreen } from '../../../shared/types'
import { isFirstClick, reportLimit } from '../../lib/agentUi'
import { api } from '../../lib/api'
import { stoppedBy } from '../../lib/askRun'
import { goToFrame } from '../../lib/goTo'
import { useT } from '../../lib/i18n'
import { screenOfFrame } from '../../lib/planCards'
import { posthog } from '../../lib/posthog'
import { answerRun } from '../../lib/runAnswer'
import { syncRun } from '../../lib/runSync'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { useRunReview } from '@/hooks/use-run-review'
import { cn } from '@/lib/utils'
import { FrameDecision, FrameNotes, isPending, ReviewNotes, RunFrames } from '../RunFrames'
import { RunQuestion } from '../RunQuestion'
import { Button } from '../ui/button'
import { ChevronDownIcon, StopIcon, XIcon } from '../ui/icons'
import { IconButton } from '../ui/icon-button'
import { Input } from '../ui/input'
import { Textarea } from '../ui/textarea'
import { AskState } from './AskState'

const NO_EVENTS: RunEvent[] = []
const NO_RUNS: Run[] = []
const NO_FRAMES: RunFrame[] = []

/** Each screen's card once the plan is launched, and which screen shows each
 *  of the frames they made. */
function usePlanCards(plan: ChatPlan) {
  const launched = plan.taskIds !== undefined
  const all = useStore((s) => (launched ? s.runs : NO_RUNS))
  const frames = useStore((s) => (launched ? s.canvas?.frames : undefined))
  return useMemo(() => {
    const runs = plan.screens.map((_, i) => {
      const taskId = plan.taskIds?.[i]
      return taskId ? all.find((run) => run.taskId === taskId) : undefined
    })
    const names = new Map(frames?.map((frame) => [frame.id, frame.name]))
    return { runs, screenOf: screenOfFrame(plan.screens, runs, (id) => names.get(id)) }
  }, [plan, all, frames])
}

/** A design plan the agent put in the conversation: what it is for, the
 *  screens it would make and the questions it still owes, with what shapes or
 *  launches it while it is open. Once launched, each screen says where its
 *  card stands; one that was replaced or dropped folds into its first line. */
export function AskPlan({ message, plan }: { message: ChatMessage; plan: ChatPlan }) {
  const t = useT()
  const canEdit = useStore(canEditOpenCanvas)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const past = plan.status === 'revised' || plan.status === 'canceled'
  const [unfolded, setUnfolded] = useState(false)
  const open = isOpenPlan(plan)
  const acts = open && canEdit
  const cards = usePlanCards(plan)

  const act = (send: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    send()
      .catch(reportLimit)
      .finally(() => setBusy(false))
  }

  return (
    <section
      data-ask-plan={plan.status}
      aria-label={t('ask.planTitle')}
      className="flex min-w-0 flex-col gap-2 rounded-field bg-fill px-3 py-2.5 text-body"
    >
      <div className="flex min-w-0 items-center gap-2">
        <h3 className={cn('m-0 text-body font-medium', past ? 'text-ink-2' : 'text-ink')}>{t('ask.planTitle')}</h3>
        <span className="min-w-0 truncate font-mono text-caption text-ink-3">
          {plan.launchedBy ? t('ask.planLaunchedBy', { name: plan.launchedBy }) : t(`ask.planStatus_${plan.status}`)}
        </span>
        {past && (
          <IconButton
            size="sm"
            aria-expanded={unfolded}
            aria-label={unfolded ? t('panels.activityShowLess') : t('panels.activityShowAll')}
            className="-my-1 ml-auto size-5"
            onClick={() => setUnfolded((v) => !v)}
          >
            <ChevronDownIcon className={cn('size-3 transition-transform', unfolded && 'rotate-180')} />
          </IconButton>
        )}
      </div>
      {editing && open ? (
        <PlanEditor message={message} plan={plan} busy={busy} onDone={() => setEditing(false)} />
      ) : past && !unfolded ? null : (
        <>
          <p className="m-0 break-words whitespace-pre-wrap text-ink-2">{plan.summary}</p>
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
            {plan.screens.map((screen, i) => (
              <PlanScreen
                key={i}
                index={i}
                screen={screen}
                launched={!!plan.taskIds?.[i]}
                run={cards.runs[i]}
                screenOf={cards.screenOf}
                removable={acts}
                busy={busy}
                onRemove={(libraryId) => act(() => api.removeChatPlanReference(message.id, i, libraryId))}
              />
            ))}
          </ol>
          {plan.openQuestions && plan.openQuestions.length > 0 && (
            <div className="border-t border-line-soft pt-2">
              <h4 className="m-0 text-meta font-normal text-ink-3">{t('ask.planQuestions')}</h4>
              <ul className="m-0 mt-0.5 flex list-disc flex-col gap-0.5 pl-4.5 text-ink-2 marker:text-ink-3">
                {plan.openQuestions.map((question, i) => (
                  <li key={i} className="break-words">
                    {question}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {acts && (
            /* wraps in a narrow panel: Revise and Go design stay together */
            <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 border-t border-line-soft pt-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                title={t('ask.planCancelTitle')}
                onClick={() => act(() => api.cancelChatPlan(message.id))}
              >
                {t('ask.planCancel')}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing(true)}>
                {t('ask.planEdit')}
              </Button>
              <span className="ml-auto flex items-center gap-1">
                {/* the words go in the one field: they reach this plan's thread */}
                <Button
                  size="sm"
                  disabled={busy}
                  title={t('ask.planReviseTitle')}
                  onClick={() => useStore.getState().requestComposerFocus()}
                >
                  {t('ask.planRevise')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  title={t('ask.planLaunchTitle')}
                  onClick={() =>
                    act(() => api.launchChatPlan(message.id).then(() => posthog.capture('chat_plan_launched')))
                  }
                >
                  {t('ask.planLaunch')}
                </Button>
              </span>
            </div>
          )}
        </>
      )}
    </section>
  )
}

/** One screen of a plan: what it holds before Go design, where its card
 *  stands after. */
function PlanScreen({
  index,
  screen,
  launched,
  run,
  screenOf,
  removable,
  busy,
  onRemove,
}: {
  index: number
  screen: ChatPlanScreen
  /** Go design queued a card for it */
  launched: boolean
  /** that card's run */
  run: Run | undefined
  /** which screen shows each frame the plan's cards made */
  screenOf: ReadonlyMap<string, number>
  removable: boolean
  busy: boolean
  onRemove: (libraryId: string) => void
}) {
  const t = useT()
  return (
    <li className="flex min-w-0 gap-2.5">
      <span
        aria-hidden
        className={cn(
          'flex w-3 flex-none items-center self-start font-mono text-caption text-ink-3 tabular-nums',
          run ? 'h-6' : 'h-[1lh]',
        )}
      >
        {index + 1}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {run ? (
          <PlanCard index={index} name={screen.name} run={run} screenOf={screenOf} />
        ) : (
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 truncate text-ink">{screen.name}</span>
            <span className="ml-auto flex-none font-mono text-caption text-ink-3 tabular-nums">
              {screen.width} × {screen.height}
            </span>
          </div>
        )}
        {!launched && (
          <>
            <p className="m-0 line-clamp-2 break-words text-ink-2">{screen.outline}</p>
            {screen.reuse && screen.reuse.length > 0 && (
              <p className="m-0 truncate text-meta text-ink-3" title={screen.reuse.join(', ')}>
                {t('ask.planReuse', { items: screen.reuse.join(', ') })}
              </p>
            )}
            {screen.references && screen.references.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1.5">
                {screen.references.map((reference) => (
                  <PlanReference
                    key={reference.libraryId}
                    reference={reference}
                    removable={removable}
                    busy={busy}
                    onRemove={() => onRemove(reference.libraryId)}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </li>
  )
}

/** The card of a launched screen: its state, one quiet action, then what it
 *  waits on, settled here. A card is not the conversation's own ask: its
 *  question is answered in its own field. */
function PlanCard({
  index,
  name,
  run,
  screenOf,
}: {
  index: number
  name: string
  run: Run
  screenOf: ReadonlyMap<string, number>
}) {
  const t = useT()
  const canEdit = useStore(canEditOpenCanvas)
  const canvasId = useStore((s) => s.canvas?.id)
  const events = useStore((s) => s.runEvents[run.id] ?? NO_EVENTS)
  const screenAt = (id: string) => screenOf.get(id) ?? index
  /* the last frame it made that is still on the canvas */
  const frameId = useStore((s) =>
    run.frameIds.filter((id) => screenAt(id) === index && s.canvas?.frames.some((frame) => frame.id === id)).at(-1),
  )
  const waits = run.state === 'needs_input'
  const reads = waits || run.state === 'stopped'
  useEffect(() => {
    if (reads) void syncRun(run.id)
  }, [run.id, reads])
  const review = useRunReview(run, events)
  const asks = waits ? openAsk(events) : undefined
  const question = asks?.type === 'question' ? asks.payload : undefined
  /* cards drawn in one go list the same frames and wait for one review: each
     shows its own, where that stands, and the last one settles them all */
  const own = review.frames.filter((frame) => screenAt(frame.frameId) === index)
  const last = review.frames.every((frame) => screenAt(frame.frameId) <= index)
  const settled = run.state === 'needs_review' && own.length > 0 && !own.some(isPending)
  const state = settled ? 'done' : run.state
  /* one frame, named as planned: it is this very line, decision and all */
  const frame = own.length === 1 && own[0]!.name === name ? own[0] : undefined
  const outcome = frame || own.some(isPending) ? null : reviewOutcome(own.map(({ decision }) => decision))
  const keeps = run.state === 'needs_review'
  const quiet = '-my-1 h-6 flex-none px-2 text-meta [&_svg]:size-3'
  return (
    <>
      <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2" data-run-frame={frame?.decision}>
        <Button
          variant="bare"
          size="inline"
          disabled={!frameId}
          title={frameId ? t('panels.activityGoTo', { name }) : name}
          className="block min-w-0 truncate text-left text-body font-normal text-ink disabled:opacity-100"
          onClick={() => goToFrame(frameId)}
        >
          {name}
        </Button>
        {frame && <FrameNotes frame={frame} />}
        <span className="ml-auto flex min-w-0 flex-none items-center gap-1">
          <AskState
            state={state}
            run={run}
            outcome={outcome}
            {...(state === 'stopped' ? { by: stoppedBy(events) } : {})}
          />
          {frame && (
            <span className="ml-1 flex min-w-[104px] flex-none items-center justify-end gap-0.5">
              <FrameDecision
                frame={frame}
                keeps={keeps}
                busy={review.busy}
                {...(canEdit ? { onDecide: review.decide } : {})}
              />
            </span>
          )}
          {canEdit && !isWorkOver(run.state) && (
            <Button
              variant="ghost"
              size="sm"
              className={quiet}
              title={t('panels.activityStopTitle')}
              onClick={(e) => {
                if (isFirstClick(e)) void api.stopRun(run.id).catch(console.error)
              }}
            >
              <StopIcon size={12} />
              {t('panels.runStop')}
            </Button>
          )}
          {canEdit && canvasId && run.taskId && (run.state === 'failed' || run.state === 'stopped') && (
            <Button
              variant="ghost"
              size="sm"
              className={quiet}
              onClick={(e) => {
                if (isFirstClick(e)) void api.retryCard(canvasId, run.taskId!).catch(reportLimit)
              }}
            >
              {t('panels.activityRetry')}
            </Button>
          )}
        </span>
      </div>
      {question && (
        <RunQuestion
          key={question.id}
          question={question}
          {...(canEdit ? { onAnswer: (answer) => answerRun(run.id, answer) } : {})}
        />
      )}
      {own.length > 0 && (
        <RunFrames
          frames={frame ? NO_FRAMES : own}
          all={last ? review.frames : NO_FRAMES}
          state={run.state}
          busy={review.busy}
          {...(canEdit ? { onDecide: review.decide } : {})}
        />
      )}
      <ReviewNotes review={review} />
      {run.state === 'failed' && run.error && <p className="m-0 text-meta break-words text-danger">{run.error}</p>}
    </>
  )
}

/** One library reference on a plan: a thumbnail of the frame the screen will
 *  build on, its label and id, a link that opens it, and while the plan is
 *  open the button that drops it. */
function PlanReference({
  reference,
  removable,
  busy,
  onRemove,
}: {
  reference: ChatPlanReference
  removable: boolean
  busy: boolean
  onRemove: () => void
}) {
  const t = useT()
  return (
    <div className="group/reference relative w-24 flex-none overflow-hidden rounded-control bg-fill-2 shadow-ring">
      <a
        href={`/c/${reference.canvasId}?frame=${reference.frameId}`}
        target="_blank"
        rel="noreferrer"
        title={`${reference.label}: ${reference.why}`}
        className="block transition-shadow focus-visible:shadow-elevation-1-focus hover:shadow-elevation-1-hover"
      >
        <img
          src={
            reference.itemId
              ? `/api/libraries/${reference.canvasId}/items/${encodeURIComponent(reference.itemId)}/thumb.jpg`
              : `/i/${reference.frameId}.jpg?preview`
          }
          onError={(e) => {
            /* an item with no image yet: the frame's preview stands in */
            const fallback = `/i/${reference.frameId}.jpg?preview`
            if (!e.currentTarget.src.endsWith(fallback)) e.currentTarget.src = fallback
          }}
          alt={reference.label}
          loading="lazy"
          className="block aspect-[4/3] w-full object-cover object-top"
        />
        <span className="block truncate px-1.5 pt-0.5 text-caption font-medium text-ink">{reference.label}</span>
        <span className="block truncate px-1.5 pb-1 font-mono text-micro text-ink-3">{reference.frameId}</span>
      </a>
      {removable && (
        <IconButton
          variant="frosted"
          size="sm"
          disabled={busy}
          aria-label={t('ask.planRemoveReference')}
          onClick={onRemove}
          className="absolute top-0.5 right-0.5 size-5 opacity-0 transition-opacity group-hover/reference:opacity-100 focus-visible:opacity-100"
        >
          <XIcon size="rail" />
        </IconButton>
      )}
    </div>
  )
}

/** The editor's own version of the plan: its summary, and each screen's name
 *  and outline. Saving approves it: a person shaped it. */
function PlanEditor({
  message,
  plan,
  busy,
  onDone,
}: {
  message: ChatMessage
  plan: ChatPlan
  busy: boolean
  onDone: () => void
}) {
  const t = useT()
  const [summary, setSummary] = useState(plan.summary)
  const [screens, setScreens] = useState<ChatPlanScreen[]>(plan.screens)
  const change = (at: number, patch: Partial<ChatPlanScreen>) =>
    setScreens((list) => list.map((screen, i) => (i === at ? { ...screen, ...patch } : screen)))

  const save = () => {
    if (!summary.trim() || !screens.length) return
    api
      .editChatPlan(message.id, {
        summary: summary.trim(),
        screens,
        ...(plan.openQuestions ? { openQuestions: plan.openQuestions } : {}),
      })
      .then(onDone)
      .catch(reportLimit)
  }

  return (
    <div className="flex flex-col gap-2">
      <Textarea
        variant="well"
        rows={2}
        aria-label={t('ask.planEditSummary')}
        autoFocus
        value={summary}
        disabled={busy}
        onChange={(e) => setSummary(e.target.value)}
      />
      {screens.map((screen, i) => (
        <div key={i} className="rounded-control bg-fill px-2.5 py-1.5 shadow-field focus-within:shadow-field-focus">
          <Input
            variant="bare"
            inputSize="auto"
            aria-label={t('ask.planEditScreenName')}
            className="h-6 w-full"
            value={screen.name}
            disabled={busy}
            onChange={(e) => change(i, { name: e.target.value })}
          />
          <Textarea
            variant="bare"
            rows={2}
            aria-label={t('ask.planEditScreenOutline')}
            className="w-full text-ink-2"
            value={screen.outline}
            disabled={busy}
            onChange={(e) => change(i, { outline: e.target.value })}
          />
        </div>
      ))}
      <div className="flex items-center gap-1">
        <Button variant="primary" size="sm" disabled={busy || !summary.trim()} onClick={save}>
          {t('ask.planSave')}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onDone}>
          {t('ask.planCancelEdit')}
        </Button>
      </div>
    </div>
  )
}
