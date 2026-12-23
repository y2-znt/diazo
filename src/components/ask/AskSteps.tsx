import { useMemo, useState } from 'react'
import type { RunEvent, RunState } from '../../../shared/runs'
import { formatDuration } from '../../lib/agentUi'
import { stepRows, type StepRow, type StepStatus } from '../../lib/askRun'
import { goToFrame } from '../../lib/goTo'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { cn } from '@/lib/utils'
import { JellyGlyph } from '../abyss/JellyGlyph'
import { Button } from '../ui/button'
import { CheckIcon } from '../ui/icons'

/** The steps of a run, one 26px row each (mockup 06): a tick for what is done,
 *  the jellyfish on the one the agent is at, a ring for what comes next. */
export function AskSteps({ events, state }: { events: readonly RunEvent[]; state: RunState }) {
  const t = useT()
  const [all, setAll] = useState(false)
  const { rows, earlier } = useMemo(() => stepRows(events, state, all), [events, state, all])
  if (!rows.length) return null
  return (
    <ol
      aria-label={t('ask.steps')}
      data-ask-steps=""
      className="m-0 flex list-none flex-col rounded-field bg-fill px-3 py-1.5"
    >
      {earlier > 0 && (
        <li className="flex h-6.5 items-center">
          <Button
            variant="bare"
            size="inline"
            className="ml-7 text-body font-normal text-ink-3 hover:text-ink"
            onClick={() => setAll(true)}
          >
            {t('panels.runEarlierSteps', { count: earlier })}
          </Button>
        </li>
      )}
      {rows.map((row) => (
        <Step key={row.id} row={row} />
      ))}
    </ol>
  )
}

const TEXT: Record<StepStatus, string> = {
  done: 'text-ink-2',
  live: 'text-ink',
  waiting: 'text-ink',
  todo: 'text-ink-3',
  failed: 'text-ink',
  stopped: 'text-ink-2',
}

function Step({ row }: { row: StepRow }) {
  const t = useT()
  /* one the agent is on says which frame it has in hand */
  const frame = useStore((s) => (row.frameId ? s.canvas?.frames.find(({ id }) => id === row.frameId)?.name : undefined))
  const live = row.status === 'live'
  return (
    <li data-ask-step={row.status} className="flex h-6.5 min-w-0 items-center gap-2.5">
      <StepMark status={row.status} />
      <span title={row.label} className={cn('min-w-0 truncate text-body', TEXT[row.status])}>
        {row.label}
        {row.status !== 'done' && row.status !== 'live' && row.status !== 'todo' && (
          <span className="sr-only"> · {t(`ask.step_${row.status}`)}</span>
        )}
      </span>
      {live && frame && row.frameId && !row.label.includes(frame) && (
        <Button
          variant="bare"
          size="inline"
          title={t('panels.activityGoTo', { name: frame })}
          className="ml-auto block max-w-[45%] min-w-0 shrink truncate font-mono font-normal text-ink-3 hover:text-ink"
          onClick={() => goToFrame(row.frameId)}
        >
          {frame}
        </Button>
      )}
      {!live && row.took !== undefined && row.took >= 1000 && (
        <span className="ml-auto flex-none font-mono text-caption text-ink-3 tabular-nums">
          {formatDuration(row.took)}
        </span>
      )}
    </li>
  )
}

/** The mark in its 18px box. Cyan only for the step being worked on. */
function StepMark({ status }: { status: StepStatus }) {
  if (status === 'live') return <JellyGlyph size={18} className="bg-transparent shadow-none" />
  return (
    <span aria-hidden className="grid size-4.5 flex-none place-items-center">
      {status === 'done' && (
        <span className="grid size-full place-items-center rounded-pill bg-keep/14 text-keep">
          <CheckIcon className="size-3" strokeWidth={2.2} />
        </span>
      )}
      {(status === 'todo' || status === 'waiting') && (
        <span
          className={cn(
            'size-[7px] rounded-pill shadow-[inset_0_0_0_1.5px_currentColor]',
            status === 'todo' ? 'text-ink-3' : 'text-ink',
          )}
        />
      )}
      {status === 'failed' && <span className="size-[7px] rounded-pill bg-danger" />}
      {status === 'stopped' && <span className="size-[7px] rounded-pill bg-ink-3" />}
    </span>
  )
}
