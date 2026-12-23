import { useEffect, useMemo, useState } from 'react'
import { isOpen, type Run } from '../../../shared/runs'
import { runsOfThread, type AskThread } from '../../lib/askThreads'
import { useClock } from '../../lib/clock'
import { showAskThread } from '../../lib/askField'
import { isCanvasElement } from '../../lib/drawing'
import { useT } from '../../lib/i18n'
import { refreshLocalRepo, useLocalRepo } from '../../lib/localRepo'
import { canCommentOpenCanvas, canEditOpenCanvas, useStore } from '../../lib/store'
import { timeShort } from '../../lib/time'
import { cn } from '@/lib/utils'
import { Button } from '../ui/button'
import { ChevronDownIcon, FolderIcon } from '../ui/icons'
import { Pressable } from '../ui/pressable'
import { AgentTile } from './AskParts'
import { AskState } from './AskState'

/** Recent conversations shown before "Show all". */
const RECENT_SHOWN = 4

/** Ask with no conversation open: what it does, a few asks to start from, and
 *  the conversations to go back to. */
export function AskStart({
  canvasId,
  threads,
  runs,
  onAsk,
}: {
  canvasId: string
  /** the last to speak first */
  threads: readonly AskThread[]
  runs: readonly Run[]
  /** send a suggestion as it stands */
  onAsk: (text: string) => void
}) {
  const t = useT()
  const canEdit = useStore(canEditOpenCanvas)
  const canComment = useStore(canCommentOpenCanvas)
  const [title, body] = canEdit
    ? [t('ask.startTitle'), t('ask.startBody')]
    : canComment
      ? [t('ask.startRoomTitle'), t('ask.startRoomBody')]
      : [t('ask.startReadTitle'), t('ask.startReadBody')]
  return (
    <div data-ask-start="" className="flex min-h-0 flex-auto flex-col gap-4 overflow-y-auto px-5 pt-4.5 pb-1.5">
      <div className="flex gap-3">
        <AgentTile name="Diazo" />
        <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
          <h3 className="m-0 text-body font-medium text-ink">{title}</h3>
          <p className="m-0 text-body/[1.6] text-ink-2">{body}</p>
          {canEdit && <Suggestions canvasId={canvasId} onAsk={onAsk} />}
          {canEdit && <LocalProject canvasId={canvasId} />}
        </div>
      </div>
      <Recent threads={threads} runs={runs} />
    </div>
  )
}

/** A few asks to start from, tied to this canvas: the frame in hand (selected,
 *  else the page's first) and its first skill. */
function Suggestions({ canvasId, onAsk }: { canvasId: string; onAsk: (text: string) => void }) {
  const t = useT()
  const frames = useStore((s) => s.canvas?.frames)
  const firstPage = useStore((s) => s.canvas?.pages?.[0]?.id)
  const pageId = useStore((s) => s.activePageId) ?? firstPage
  const selectedId = useStore((s) => s.selectedId)
  const skill = useStore((s) => s.canvas?.skills?.[0]?.name)
  const name = useMemo(() => {
    const onPage = (frames ?? []).filter((f) => (f.pageId ?? firstPage) === pageId && !isCanvasElement(f.html ?? ''))
    return (onPage.find((f) => f.id === selectedId) ?? onPage[0])?.name
  }, [frames, firstPage, pageId, selectedId])
  const chip =
    'h-6.5 max-w-full min-w-0 rounded-row bg-fill-2 px-2.25 text-body text-ink-2 transition-colors duration-fast hover:bg-fill-3 hover:text-ink hover:duration-instant'
  return (
    <div className="flex flex-wrap gap-1.5 pt-1">
      {name !== undefined && (
        <Pressable
          layout="inline"
          focus="ring"
          className={chip}
          onClick={() => onAsk(t('ask.suggestReviewPrompt', { name }))}
        >
          <span className="min-w-0 truncate">{t('ask.suggestReview', { name })}</span>
        </Pressable>
      )}
      <Pressable layout="inline" focus="ring" className={chip} onClick={() => onAsk(t('ask.suggestPricingPrompt'))}>
        <span className="min-w-0 truncate">{t('ask.suggestPricing')}</span>
      </Pressable>
      <Pressable layout="inline" focus="ring" className={chip} onClick={() => onAsk(t('ask.suggestLandingPrompt'))}>
        <span className="min-w-0 truncate">{t('ask.suggestLanding')}</span>
      </Pressable>
      {skill && (
        /* a skill is a start, not an ask: it waits in the field for the rest */
        <Pressable
          layout="inline"
          focus="ring"
          className={chip}
          onClick={() => {
            const s = useStore.getState()
            s.setComposerDraft(canvasId, `/${skill} `)
            s.requestComposerFocus()
          }}
        >
          <span className="min-w-0 truncate">{t('ask.suggestSkill', { name: skill })}</span>
        </Pressable>
      )}
    </div>
  )
}

/** The linked local project: while the asker's app is open, the agent reads it
 *  for the plans it writes. */
function LocalProject({ canvasId }: { canvasId: string }) {
  const t = useT()
  const status = useLocalRepo((s) => s.status[canvasId])
  useEffect(() => {
    void refreshLocalRepo(canvasId).catch(() => {})
  }, [canvasId])
  if (!status?.link) return null
  return (
    <p className="m-0 flex min-w-0 items-center gap-1.5 pt-1 text-meta text-ink-3">
      <FolderIcon className="size-3.5 flex-none" />
      <span className="flex-none text-ink-2">{status.link.name}</span>
      <span className="min-w-0 truncate">{t(status.online ? 'ask.projectRead' : 'ask.projectClosed')}</span>
    </p>
  )
}

/** The conversations of this canvas. */
function Recent({ threads, runs }: { threads: readonly AskThread[]; runs: readonly Run[] }) {
  const t = useT()
  const [all, setAll] = useState(false)
  if (!threads.length) return null
  return (
    <section aria-label={t('ask.recent')} className="-mx-2 flex flex-col">
      <h3 className="m-0 px-2 pb-1 text-meta font-normal text-ink-3">{t('ask.recent')}</h3>
      {(all ? threads : threads.slice(0, RECENT_SHOWN)).map((thread) => (
        <RecentThread key={thread.id} thread={thread} runs={runs} />
      ))}
      {threads.length > RECENT_SHOWN && (
        <Button
          variant="ghost"
          size="sm"
          className="self-start px-2"
          aria-expanded={all}
          onClick={() => setAll((v) => !v)}
        >
          {all ? t('panels.activityShowLess') : t('panels.activityShowAll')}
          <ChevronDownIcon className={cn('size-3 transition-transform', all && 'rotate-180')} />
        </Button>
      )}
    </section>
  )
}

/** One of them: its first words, then where its work stands, or its age. */
function RecentThread({ thread, runs }: { thread: AskThread; runs: readonly Run[] }) {
  const open = useMemo(() => {
    const own = runsOfThread(runs, thread).filter((run) => isOpen(run.state))
    /* what waits on the person first */
    return own.find((run) => run.state === 'needs_input') ?? own.find((run) => run.state === 'needs_review') ?? own[0]
  }, [runs, thread])
  const plan = open?.state === 'needs_input' && thread.lines.at(-1)?.plan !== undefined
  const age = useClock(() => timeShort(thread.at))
  return (
    <Pressable
      data-ask-recent={thread.id}
      className="flex h-8 items-center gap-3 rounded-control px-2 text-body hover:bg-fill-2 focus-visible:bg-fill-2"
      onClick={() => showAskThread(thread.id)}
    >
      <span className="min-w-0 flex-1 truncate text-ink">{thread.title}</span>
      {open ? (
        <AskState state={open.state} run={open} plan={plan} className="flex-none" />
      ) : (
        <span className="flex-none font-mono text-caption text-ink-3 tabular-nums">{age}</span>
      )}
    </Pressable>
  )
}
