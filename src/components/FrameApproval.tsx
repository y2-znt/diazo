import { Fragment, useState, type CSSProperties } from 'react'
import type { Frame } from '../../shared/types'
import {
  DEFAULT_FRAME_STATUSES,
  FRAME_STATUS_CATEGORIES,
  frameStatusOf,
  isApproved,
  isReopened,
  isSignOff,
  type FrameStatus,
  type FrameStatusCategory,
} from '../../shared/frameStatuses'
import { setFramesStatus, useFrameStatuses } from '../lib/frameApproval'
import { useStore } from '../lib/store'
import { getLocale, useT, type PlainMessageKey, type Translate } from '../lib/i18n'
import { useFrameSaves } from '../lib/frameSaves'
import { cn } from '@/lib/utils'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Dot } from './ui/dot'
import {
  DropdownMenu,
  DropdownMenuCaption,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'
import { CheckIcon, ChevronDownIcon, ClockIcon } from './ui/icons'
import { Tooltip } from './ui/tooltip'

const CATEGORY_LABEL: Record<FrameStatusCategory, PlainMessageKey> = {
  draft: 'stage.statusCategoryDraft',
  review: 'stage.statusCategoryReview',
  approved: 'stage.statusCategoryApproved',
  done: 'stage.statusCategoryDone',
}

/* the default statuses read in the viewer's language; a workspace's own names as written */
const DEFAULT_NAME = new Map<string, PlainMessageKey>([
  ['draft', 'stage.statusNameDraft'],
  ['changes', 'stage.statusNameChanges'],
  ['review', 'stage.statusNameReview'],
  ['approved', 'stage.statusNameApproved'],
  ['done', 'stage.statusNameDone'],
])

function statusName(t: Translate, status: FrameStatus): string {
  const key = DEFAULT_NAME.get(status.id)
  const isDefault = DEFAULT_FRAME_STATUSES.some((d) => d.id === status.id && d.name === status.name)
  return key && isDefault ? t(key) : status.name
}

/** Who set the frame's status (and through which agent), and when; for a
 *  sign-off an edit reopened, who had approved it. */
function statusLine(t: Translate, approval: NonNullable<Frame['approval']>): string {
  const name = approval.approvedVia
    ? t('stage.approverVia', { name: approval.approvedBy, agent: approval.approvedVia })
    : approval.approvedBy
  const vars = { name, date: new Date(approval.approvedAt).toLocaleString(getLocale()) }
  if (isReopened(approval)) return t('stage.previouslyApprovedByOn', vars)
  return isApproved(approval) ? t('stage.approvedByOn', vars) : t('stage.statusSetByOn', vars)
}

/* The default statuses speak in the theme's own marks, so "Changes requested"
   is the red of a fix and "Approved" the green of a keep, in both themes. */
const DEFAULT_MARK = new Map<string, { color: string; ink: string }>([
  ['draft', { color: 'var(--ink-3)', ink: 'var(--ink-2)' }],
  ['changes', { color: 'var(--fix)', ink: 'var(--danger)' }],
  ['review', { color: 'var(--warn)', ink: 'var(--caution-ink)' }],
  ['approved', { color: 'var(--keep)', ink: 'var(--ok)' }],
  ['done', { color: 'var(--signal)', ink: 'var(--action-ink)' }],
])

/** The colour a status is drawn in, and the one its name is written in on a
 *  tint of it. A colour a workspace picked is drawn as it is, its name in ink:
 *  nothing says that colour can carry text. */
function statusMark(status: FrameStatus): { color: string; ink: string } {
  const isDefault = DEFAULT_FRAME_STATUSES.some((d) => d.id === status.id && d.color === status.color)
  return (isDefault && DEFAULT_MARK.get(status.id)) || { color: status.color, ink: 'var(--ink)' }
}

/* the tint both the name's tag and the Inspector's chip sit on */
const statusTint =
  'bg-[color-mix(in_srgb,var(--status)_13%,transparent)] text-(--status-ink) shadow-none [--status-ink:var(--ink)]'

function statusVars(status: FrameStatus): CSSProperties {
  const mark = statusMark(status)
  return { '--status': mark.color, '--status-ink': mark.ink } as CSSProperties
}

/** A status's colour, the one place a workspace's own colour is drawn. */
function StatusDot({ status }: { status: FrameStatus }) {
  return <Dot size="md" style={{ color: statusMark(status).color }} data-status-dot={status.id} />
}

/** The frame's status as the dot before its name on the canvas: the status's
 *  colour, or the agent's life with a glow while one is drafting it. */
export function FrameStatusDot({ frame, drafting = false }: { frame: Frame; drafting?: boolean }) {
  const statuses = useFrameStatuses()
  const status = frameStatusOf(frame.approval, statuses)
  if (drafting)
    return <Dot size="sm" className="bg-life shadow-[0_0_8px_var(--life)]" data-status-dot="drafting" aria-hidden />
  return <Dot size="sm" style={{ color: statusMark(status).color }} data-status-dot={status.id} aria-hidden />
}

/** The frame's status as a tag after its name, shown once it has left the
 *  first draft status: the name on a tint of its colour. The dot is already
 *  before the frame's name (FrameStatusDot), so the tag does not repeat it. */
export function FrameApprovalBadge({ frame }: { frame: Frame }) {
  const t = useT()
  const statuses = useFrameStatuses()
  const approval = frame.approval
  if (!approval) return null
  const status = frameStatusOf(approval, statuses)
  const reopened = isReopened(approval)
  const label = reopened ? t('stage.needsReview') : statusName(t, status)
  return (
    <Badge
      tone={reopened ? 'accent' : 'default'}
      className={cn('shrink-0', !reopened && statusTint)}
      style={reopened ? undefined : statusVars(status)}
      title={`${label} · ${statusLine(t, approval)}`}
      aria-label={label}
      data-status={status.id}
    >
      {reopened ? (
        <ClockIcon className="size-3" aria-hidden />
      ) : isSignOff(status.category) ? (
        <CheckIcon className="size-3" aria-hidden />
      ) : null}
      {label}
    </Badge>
  )
}

/** The frame's status at the end of its layer row: a dot, or a clock once an
 *  edit reopened a sign-off. While an agent works on the frame, `agent` is its
 *  name and the dot is the agent's life. */
export function FrameStatusMark({ frame, agent }: { frame: Frame; agent?: string }) {
  const t = useT()
  const statuses = useFrameStatuses()
  const approval = frame.approval
  if (agent)
    return (
      <span
        role="img"
        aria-label={t('panels.layersDesigning')}
        title={`${agent} · ${t('panels.layersDesigning')}`}
        data-status="drafting"
        className="grid size-3 flex-none items-center justify-items-end"
      >
        <Dot size="sm" className="bg-life shadow-[0_0_8px_var(--life)]" />
      </span>
    )
  if (!approval) return null
  const status = frameStatusOf(approval, statuses)
  const reopened = isReopened(approval)
  const label = reopened ? t('stage.needsReview') : statusName(t, status)
  return (
    <span
      role="img"
      aria-label={label}
      title={`${label} · ${statusLine(t, approval)}`}
      data-status={status.id}
      className="grid size-3 flex-none items-center justify-items-end"
    >
      {reopened ? (
        <ClockIcon className="size-3 text-danger" aria-hidden />
      ) : (
        <Dot size="sm" style={{ color: statusMark(status).color }} />
      )}
    </span>
  )
}

/** The frame's status in the Inspector: a chip on a tint of the status's
 *  colour, whose menu holds every status of the canvas by category, who set
 *  this one, and why a sign-off has to wait. An edit that reopened a sign-off
 *  shows as its own state on the chip; any status then answers it, the review
 *  one it already sits in included. */
export function FrameApprovalControl({
  frame,
  hasUnsavedChanges = false,
}: {
  frame: Frame
  hasUnsavedChanges?: boolean
}) {
  const t = useT()
  const statuses = useFrameStatuses()
  const [saving, setSaving] = useState(false)
  const streaming = useStore((s) => !!s.streams[frame.id])
  const pendingSave = useFrameSaves((s) => !!s.pending[frame.id])
  const awaitingChanges = streaming || pendingSave || hasUnsavedChanges
  const current = frameStatusOf(frame.approval, statuses)
  const reopened = isReopened(frame.approval)
  const name = reopened ? t('stage.needsReview') : statusName(t, current)
  const setBy = frame.approval ? statusLine(t, frame.approval) : undefined
  const groups = FRAME_STATUS_CATEGORIES.map((category) => ({
    category,
    items: statuses.filter((s) => s.category === category),
  })).filter((g) => g.items.length)

  async function pick(status: FrameStatus) {
    if (status.id === current.id && !reopened) return
    setSaving(true)
    try {
      await setFramesStatus([frame], status)
    } finally {
      setSaving(false)
    }
  }

  return (
    <DropdownMenu>
      <Tooltip label={setBy} side="bottom" align="start">
        <DropdownMenuTrigger asChild>
          <Button
            variant="bare"
            className={cn(
              'h-7 max-w-full min-w-0 gap-1.5 rounded-row px-2.5 font-normal max-md:h-10',
              statusTint,
              'hover:bg-[color-mix(in_srgb,var(--status)_20%,transparent)] hover:text-(--status-ink)',
            )}
            style={statusVars(current)}
            disabled={saving}
            aria-busy={saving}
            aria-label={`${t('stage.status')}: ${name}`}
            data-frame-status={current.id}
          >
            {reopened ? (
              <ClockIcon className="size-3" aria-hidden />
            ) : (
              <Dot size="sm" style={{ color: statusMark(current).color }} />
            )}
            <span className="min-w-0 truncate">{name}</span>
            <ChevronDownIcon className="size-3" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        align="start"
        width="lg"
        /* the canvas listens on window: a letter that finds a row in the menu
           must not pick a tool as well, nor Esc drop the selection */
        onKeyDown={(e) => e.stopPropagation()}
        onEscapeKeyDown={(e) => e.stopPropagation()}
      >
        <DropdownMenuRadioGroup value={reopened ? '' : current.id}>
          {groups.map((group, index) => (
            <Fragment key={group.category}>
              {index > 0 && <DropdownMenuSeparator />}
              <DropdownMenuCaption>{t(CATEGORY_LABEL[group.category])}</DropdownMenuCaption>
              {group.items.map((status) => (
                <DropdownMenuRadioItem
                  key={status.id}
                  value={status.id}
                  disabled={isSignOff(status.category) && awaitingChanges && status.id !== current.id}
                  onSelect={() => void pick(status)}
                >
                  <StatusDot status={status} />
                  <span className="min-w-0 truncate">{statusName(t, status)}</span>
                </DropdownMenuRadioItem>
              ))}
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
        {(setBy || awaitingChanges) && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="px-2.5 pt-1 pb-1.5 text-caption text-balance text-ink-3">
              {setBy && <p>{setBy}</p>}
              {awaitingChanges && <p>{t('stage.approvalWait')}</p>}
            </DropdownMenuLabel>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
