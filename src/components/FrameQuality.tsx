import { useRef, useState, type ReactNode } from 'react'
import type { Frame } from '../../shared/types'
import { checksAreCurrent, runFrameChecksNow } from '../lib/frameChecks'
import { useStore } from '../lib/store'
import { useT } from '../lib/i18n'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { Pressable } from './ui/pressable'

/* the least of an opened list to show under its line, about three issues */
const LIST_PEEK_PX = 120

/** An opened list with no room left under its line would open out of sight, as
 *  on a phone: the section then comes up in the panel. */
function bringListIntoView(section: HTMLElement | null) {
  const line = section?.querySelector('button')
  const body = section?.closest('[data-slot="panel-body"]')
  if (!section || !line || !body) return
  const room = body.getBoundingClientRect().bottom - line.getBoundingClientRect().bottom
  if (room < LIST_PEEK_PX) section.scrollIntoView({ block: 'nearest' })
}

/** The Quality line of the frame's Inspector: how many issues the lint and the
 *  frame checks found. A click opens both lists, and the run button, in place. */
export function FrameQuality({ frame, canRun }: { frame: Frame; canRun: boolean }) {
  const t = useT()
  const section = useRef<HTMLDivElement>(null)
  const known = frame.lint || frame.checks
  const count = (frame.lint?.issues.length ?? 0) + (frame.checks?.issues.length ?? 0)
  return (
    <Collapsible
      ref={section}
      className="border-t border-line-soft"
      data-testid="frame-quality"
      onOpenChange={(open) => {
        if (open) requestAnimationFrame(() => bringListIntoView(section.current))
      }}
    >
      <CollapsibleTrigger className="relative w-full px-4 py-3 text-body text-ink-2 hover:bg-fill focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-signal max-md:min-h-11 [&>svg]:absolute [&>svg]:right-1 [&>svg]:opacity-0 data-[state=open]:[&>svg]:opacity-100 hover:[&>svg]:opacity-100 focus-visible:[&>svg]:opacity-100">
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span>{t('lint.groupQuality')}</span>
          <span className="min-w-0 truncate font-mono text-micro text-ink-3" data-quality-summary>
            {!known ? t('lint.summaryNone') : count === 0 ? t('lint.summaryClean') : t('lint.summary', { count })}
          </span>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="px-4 pt-1.5 pb-3.5">
        <FrameLintIssues frame={frame} />
        <FrameChecksSummary frame={frame} canRun={canRun} />
      </CollapsibleContent>
    </Collapsible>
  )
}

/** One issue: its weight, its rule and what it says; a click selects the
 *  element it blames. */
function IssueRow({
  frame,
  issue,
  children,
}: {
  frame: Frame
  issue: { ruleId: string; severity: string; selector?: string }
  children: ReactNode
}) {
  const t = useT()
  const pickElement = useStore((s) => s.pickElement)
  return (
    <Pressable
      className="flex items-start gap-1.5 rounded-tag px-1 py-0.5 text-label hover:bg-fill"
      title={issue.selector ? t('lint.pickIssueTitle') : undefined}
      onClick={() => issue.selector && pickElement({ frameId: frame.id, selector: issue.selector })}
    >
      <span
        className={cn(
          'mt-0.5 shrink-0 rounded-tag px-1 py-px text-micro font-medium',
          issue.severity === 'error' ? 'bg-warning/[0.12] text-warning-ink' : 'bg-sub text-ink-faint',
        )}
      >
        {issue.severity === 'error' ? t('lint.issueSeverityError') : t('lint.issueSeverityWarning')}
      </span>
      <span className="min-w-0 flex-1 text-ink-soft">
        <span className="font-medium text-ink">{issue.ruleId}</span> {children}
      </span>
    </Pressable>
  )
}

/** The anti-slop verdict: score, then each issue — clicking one selects the
 *  element it blames so the fix is one click away. */
function FrameLintIssues({ frame }: { frame: Frame }) {
  const t = useT()
  const lint = frame.lint
  if (!lint) {
    return <p className="m-0 text-label text-ink-faint">{t('lint.notLinted')}</p>
  }
  if (lint.issues.length === 0) {
    return <p className="m-0 text-label text-success-ink">{t('lint.noIssues')}</p>
  }
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {lint.issues.map((issue, i) => (
        <li key={`${issue.ruleId}-${i}`}>
          <IssueRow frame={frame} issue={issue}>
            {issue.message}
          </IssueRow>
        </li>
      ))}
    </ul>
  )
}

/** The frame checks (375 / 768 / 1440 + keyboard walk): one line per width,
 *  the keyboard summary, then each issue — clicking one selects the element
 *  it blames, as with the lint. */
function FrameChecksSummary({ frame, canRun }: { frame: Frame; canRun: boolean }) {
  const t = useT()
  const [running, setRunning] = useState(false)
  const [failed, setFailed] = useState(false)
  const checks = frame.checks
  const run = async () => {
    setRunning(true)
    setFailed(false)
    const ok = await runFrameChecksNow(frame.id)
    setRunning(false)
    setFailed(!ok)
  }
  return (
    <div className="mt-2 flex flex-col gap-1 border-t border-line-soft pt-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-label font-medium text-ink">{t('checks.heading')}</span>
        {canRun && (
          <Button variant="bare" size="inline" disabled={running} onClick={() => void run()}>
            {running ? t('checks.running') : t('checks.run')}
          </Button>
        )}
      </div>
      {failed && <p className="m-0 text-label text-warning-ink">{t('checks.runFailed')}</p>}
      {!checks ? (
        <p className="m-0 text-label text-ink-faint">{t('checks.notChecked')}</p>
      ) : (
        <>
          {!checksAreCurrent(frame) && <p className="m-0 text-label text-ink-faint">{t('checks.stale')}</p>}
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-label text-ink-soft">
            {checks.viewports.map((vp) => (
              <li key={vp.width} className="flex justify-between gap-2">
                <span className="font-medium text-ink">{t('checks.widthRow', { width: vp.width })}</span>
                <span>
                  {vp.issues === 0 ? t('checks.widthClean') : t('checks.widthIssues', { count: vp.issues })}
                  {vp.overflowPx > 0 && ` · ${t('checks.widthOverflow', { px: vp.overflowPx })}`}
                </span>
              </li>
            ))}
            <li>
              {checks.focus
                ? t('checks.focusSummary', {
                    reached: checks.focus.reached,
                    focusables: checks.focus.focusables,
                    hidden: checks.focus.withoutVisibleFocus,
                  })
                : t('checks.focusUnavailable')}
            </li>
          </ul>
          {checks.issues.length === 0 ? (
            <p className="m-0 text-label text-success-ink">{t('checks.noIssues')}</p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {checks.issues.map((issue, i) => (
                <li key={`${issue.ruleId}-${i}`}>
                  <IssueRow frame={frame} issue={issue}>
                    {issue.message}{' '}
                    <span className="text-ink-faint">
                      (
                      {issue.widths.length === 0
                        ? t('checks.keyboard')
                        : issue.widths.length === checks.viewports.length
                          ? t('checks.allWidths')
                          : issue.widths.join(' / ')}
                      )
                    </span>
                  </IssueRow>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  )
}
