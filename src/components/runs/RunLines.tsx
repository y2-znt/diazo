import { memo, useState, type ComponentType } from 'react'
import { isRunState } from '../../../shared/runs'
import { openAskThread } from '../../lib/askField'
import { goToFrame } from '../../lib/goTo'
import { useT } from '../../lib/i18n'
import type { RunLine, RunLineIcon } from '../../lib/runLines'
import { fullDate, secondWords, type FrameNames } from '../../lib/runWords'
import { cn } from '@/lib/utils'
import { AskChip } from '../ask/AskParts'
import { AskProse } from '../ask/AskProse'
import { Button } from '../ui/button'
import { Pressable } from '../ui/pressable'
import {
  AlertIcon,
  BulletListIcon,
  CheckIcon,
  CircleDotIcon,
  CirclePlusIcon,
  ClockIcon,
  CommentIcon,
  EditIcon,
  EyeIcon,
  FrameIcon,
  HelpIcon,
  OrderedListIcon,
  PlayIcon,
  SearchIcon,
  TrashIcon,
  type IconProps,
} from '../ui/icons'
import { RunStateMark } from './RunMark'

const ICONS: Partial<Record<RunLineIcon, ComponentType<IconProps>>> = {
  opened: CircleDotIcon,
  started: PlayIcon,
  step: OrderedListIcon,
  read: EyeIcon,
  edit: EditIcon,
  create: CirclePlusIcon,
  delete: TrashIcon,
  check: CheckIcon,
  search: SearchIcon,
  note: BulletListIcon,
  say: CommentIcon,
  plan: BulletListIcon,
  question: HelpIcon,
  answer: CommentIcon,
  line: ClockIcon,
}

/** Words past this many characters fold behind "Show more". */
const FOLD_AT = 280

function LineIcon({ line }: { line: RunLine }) {
  if (line.live) return <RunStateMark state="running" />
  if (isRunState(line.icon) && line.mark) return <RunStateMark state={line.icon} />
  const Icon = line.failed ? AlertIcon : (ICONS[line.icon] ?? AlertIcon)
  return (
    <Icon
      className={cn(
        'size-3.5 text-ink-3',
        line.icon === 'question' && 'text-caution-ink',
        line.failed && 'text-danger',
      )}
    />
  )
}

/** The frame a line is about, as the line reads: its words end on the name
 *  ("Edit Pricing"), or they say something else of it ("Tightened the title"). */
function frameOf({ frame, text, wrote }: RunLine, names: FrameNames) {
  if (!frame) return {}
  const name = names.get(frame.id)
  const known = name ?? frame.name
  if (known && text.endsWith(known)) return name ? { ends: { id: frame.id, name } } : {}
  return wrote ? { chip: { id: frame.id, ...(name ? { name } : {}), label: known } } : {}
}

/** The frame a line wrote without naming it: a way there, or its name once it
 *  is gone. */
function FrameChip({ id, name, label }: { id: string; name?: string; label: string | undefined }) {
  const t = useT()
  return (
    <AskChip
      className="-my-0.5 h-6 max-w-[min(42cqw,14rem)]"
      icon={<FrameIcon className="size-3" />}
      label={label ?? t('runs.deletedFrame')}
      {...(name
        ? { title: t('runs.goTo', { frame: name }), onOpen: () => goToFrame(id) }
        : { title: t('runs.frameGone') })}
    />
  )
}

/** The line's words; the frame they end on is the way to it. */
function LineText({ line, ends }: { line: RunLine; ends: { id: string; name: string } | undefined }) {
  const t = useT()
  if (!ends) return line.text
  return (
    <>
      {line.text.slice(0, -ends.name.length)}
      <Pressable
        layout={null}
        focus="ring"
        title={t('runs.goTo', { frame: ends.name })}
        className="rounded-tag text-ink underline-offset-3 hover:underline"
        onClick={() => goToFrame(ends.id)}
      >
        {ends.name}
      </Pressable>
    </>
  )
}

/** The agent's own words: folded when long, its newest ones while it writes. */
function Words({ text, writing }: { text: string; writing: boolean }) {
  const t = useT()
  const [whole, setWhole] = useState(false)
  const long = text.length > FOLD_AT
  const folded = long && !whole
  return (
    <>
      <div data-run-words="" className={cn('min-w-0', folded && !writing && 'line-clamp-4')}>
        <AskProse text={folded && writing ? `…${text.slice(-FOLD_AT)}` : text.trimEnd()} streaming={writing} />
      </div>
      {long && !writing && (
        <Button
          variant="bare"
          size="inline"
          aria-expanded={whole}
          className="self-start text-meta font-normal text-ink-3 hover:text-ink"
          onClick={() => setWhole((v) => !v)}
        >
          {t(whole ? 'runs.showLess' : 'runs.showMore')}
        </Button>
      )}
    </>
  )
}

interface LineProps {
  line: RunLine
  names: FrameNames
  canvasId: string
  writing: boolean
}

const Line = memo(
  function Line({ line, names, canvasId, writing }: LineProps) {
    const t = useT()
    const { thread } = line
    const { ends, chip } = frameOf(line, names)
    return (
      <li
        data-run-line={line.icon}
        className={cn(
          'relative flex min-h-8 flex-none items-start gap-2.5 py-1.5 text-body/5 [contain-intrinsic-size:auto_32px] [content-visibility:auto]',
          /* the thread between the marks */
          'before:absolute before:top-0 before:left-[calc(3.5rem+0.625rem+7.5px)] before:h-1 before:w-px before:bg-line first:before:hidden',
          'after:absolute after:top-7 after:bottom-0 after:left-[calc(3.5rem+0.625rem+7.5px)] after:w-px after:bg-line last:after:hidden',
        )}
      >
        <time
          dateTime={new Date(line.at).toISOString()}
          title={fullDate(line.at)}
          className="w-14 flex-none font-mono text-caption/5 text-ink-3 tabular-nums"
        >
          {secondWords(line.at)}
        </time>
        <span aria-hidden className="grid h-5 w-4 flex-none place-items-center">
          <LineIcon line={line} />
        </span>
        {/* the figure and the frame go under the words where the panel is too narrow for both */}
        <span className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-1">
          <span className="flex min-w-0 flex-1 basis-32 flex-col">
            {line.icon === 'say' ? (
              <Words text={line.text} writing={writing} />
            ) : (
              <span className={cn('min-w-0 break-words text-ink-2', (line.live || line.mark) && 'text-ink')}>
                <LineText line={line} ends={ends} />
                {line.live && <span className="sr-only"> · {t('runs.stepLive')}</span>}
              </span>
            )}
            {line.detail && (
              <span title={line.detail} className="line-clamp-3 min-w-0 text-meta break-words text-ink-3">
                {line.detail}
              </span>
            )}
          </span>
          {(line.note || chip || thread) && (
            <span className="flex max-w-full min-w-0 items-start gap-3">
              {line.note && <span className="flex-none text-meta/5 text-ink-3 tabular-nums">{line.note}</span>}
              {chip && <FrameChip {...chip} />}
              {thread && (
                <AskChip
                  className="-my-0.5 h-6"
                  icon={<CommentIcon className="size-3" />}
                  label={t('ask.log')}
                  title={t('panels.runOpenChat')}
                  onOpen={() => openAskThread(canvasId, thread)}
                />
              )}
            </span>
          )}
        </span>
      </li>
    )
  },
  (a, b) => a.names === b.names && a.writing === b.writing && sameLine(a.line, b.line),
)

/** Lines are derived anew on each event; most say what they said. */
function sameLine(a: RunLine, b: RunLine): boolean {
  return (
    a.key === b.key &&
    a.text === b.text &&
    a.icon === b.icon &&
    a.detail === b.detail &&
    a.note === b.note &&
    a.live === b.live &&
    a.failed === b.failed &&
    a.thread === b.thread &&
    a.frame?.id === b.frame?.id &&
    a.frame?.name === b.frame?.name
  )
}

/** A run from its first event to now, a line each in a person's words. */
export function RunLines({
  lines,
  names,
  canvasId,
  writing,
}: {
  lines: readonly RunLine[]
  names: FrameNames
  canvasId: string
  /** the run works: its last words are still coming */
  writing: boolean
}) {
  const t = useT()
  return (
    <ol aria-label={t('runs.timeline')} className="m-0 flex list-none flex-col p-0">
      {lines.map((line, i) => (
        <Line
          key={line.key}
          line={line}
          names={names}
          canvasId={canvasId}
          writing={writing && i === lines.length - 1 && line.icon === 'say'}
        />
      ))}
    </ol>
  )
}
