import { memo } from 'react'
import type { ListedRun } from '../../../shared/runList'
import { useClock } from '../../lib/clock'
import { useT } from '../../lib/i18n'
import {
  aboutWords,
  framesLeft,
  runTitle,
  standingWords,
  whenWords,
  type FrameNames,
  type Reader,
  type RunTold,
} from '../../lib/runWords'
import { useStore } from '../../lib/store'
import { cn } from '@/lib/utils'
import { Pressable } from '../ui/pressable'
import { RunStateMark, RunTile } from './RunMark'

export interface RunRowProps {
  run: ListedRun
  names: FrameNames
  told: RunTold | undefined
  reader: Reader
  /** the one row Tab stops at; the arrows move between the others */
  tabbable: boolean
  onOpen: (runId: string) => void
}

/** The small text of a row goes one step darker on its fill. */
const QUIET =
  'text-ink-3 transition-colors duration-fast group-hover/run:text-ink-2 group-focus-visible/run:text-ink-2 group-hover/run:duration-instant'

/**
 * One run on two lines: what and who on the left, where it stands and since
 * when on the right. The whole row opens it; hovering it outlines the frame it
 * is on. Rows out of sight are not laid out, so a thousand scroll like fifty.
 */
export const RunRow = memo(function RunRow({ run, names, told, reader, tabbable, onOpen }: RunRowProps) {
  const t = useT()
  const title = runTitle(run, t)
  const about = aboutWords(run, names, reader, t)
  const standing = standingWords(run, told, reader, t)
  const when = useClock((now) => whenWords(run, told, now, t))
  const outline = (on: boolean) => {
    const frameId = framesLeft(run, names).at(-1)
    if (frameId) useStore.getState().setHoveredLayer(on ? { frameId, selector: 'body' } : null)
  }
  return (
    <Pressable
      data-run-row={run.id}
      data-run-state={run.state}
      tabIndex={tabbable ? 0 : -1}
      onClick={() => onOpen(run.id)}
      onPointerEnter={() => outline(true)}
      onPointerLeave={() => outline(false)}
      className="group/run flex h-12 flex-none items-center gap-3 rounded-control px-3 transition-colors duration-fast [contain-intrinsic-size:auto_48px] [content-visibility:auto] hover:bg-fill hover:duration-instant focus-visible:bg-fill"
    >
      <RunTile run={run} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span title={title} className="truncate text-body font-medium text-ink">
          {title}
        </span>
        <span title={about} className={cn('truncate text-meta', QUIET)}>
          {about}
        </span>
      </span>
      <span className="flex max-w-[46%] flex-none flex-col items-end gap-px">
        <span className="flex max-w-full items-center gap-1 text-meta text-ink-2">
          <RunStateMark state={run.state} />
          <span
            title={standing}
            className={cn(
              'truncate tabular-nums',
              run.state === 'running' && 'text-life-ink',
              run.state === 'needs_input' && 'text-caution-ink',
            )}
          >
            {standing}
          </span>
        </span>
        <span title={when} className={cn('max-w-full truncate text-meta tabular-nums', QUIET)}>
          {when}
        </span>
      </span>
    </Pressable>
  )
})
