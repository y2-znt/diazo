import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useKeepFocus } from '@/hooks/use-keep-focus'
import { useT } from '../../lib/i18n'
import { closeRun, openRun, useRunsPlace } from '../../lib/runsView'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { RunDetail } from '../runs/RunDetail'
import { RunsList } from '../runs/RunsList'
import { AskHeader, HeaderAction } from './AskParts'

/**
 * Every run of the canvas, and the one opened in the list's place. The list
 * stays behind it, so going back (the word in the head, or Esc) finds the
 * filter, the scroll and the keyboard where they were.
 */
export function AskRuns({ canvasId, onClose, onAsk }: { canvasId: string; onClose: () => void; onAsk: () => void }) {
  const t = useT()
  const { runId } = useRunsPlace(canvasId)
  const canEdit = useStore(canEditOpenCanvas)
  const [cameFrom, setCameFrom] = useState<string>()
  const boxRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const toBack = useCallback(() => backRef.current?.focus({ preventScroll: true }), [])
  const open = useCallback((id: string) => openRun(canvasId, id), [canvasId])
  const back = () => {
    setCameFrom(runId)
    closeRun(canvasId)
  }

  /* what was pressed to come here is gone: the keyboard starts on the way back */
  useLayoutEffect(() => {
    if (runId || document.activeElement === document.body) toBack()
  }, [runId, toBack])
  /* once the list may take the keyboard again, it goes to the row it left */
  useLayoutEffect(() => {
    if (runId || !cameFrom) return
    const row = listRef.current?.querySelector<HTMLElement>(`[data-run-row="${CSS.escape(cameFrom)}"]`)
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest' })
  }, [runId, cameFrom])
  /* a run's own button leaves once it is pressed: Stop, Keep all */
  useKeepFocus(boxRef, toBack)

  return (
    <div
      ref={boxRef}
      className="flex min-h-0 flex-auto flex-col"
      onKeyDown={(e) => {
        if (!runId || e.key !== 'Escape' || e.defaultPrevented) return
        e.preventDefault()
        back()
      }}
    >
      <AskHeader
        title={t(runId ? 'runs.one' : 'runs.title')}
        {...(runId
          ? {
              about: (
                <span title={t('runs.id')} data-run-id="" className="font-mono text-caption select-all">
                  {runId}
                </span>
              ),
            }
          : {})}
        onClose={onClose}
      >
        {runId ? (
          <HeaderAction key="list" ref={backRef} data-run-back="" onClick={back}>
            {t('runs.back')}
          </HeaderAction>
        ) : (
          <HeaderAction key="ask" ref={backRef} data-ask-back="" onClick={onAsk}>
            {t(canEdit ? 'ask.back' : 'ask.log')}
          </HeaderAction>
        )}
      </AskHeader>
      <div
        data-ask-view="runs"
        className="@container relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-b-sheet"
      >
        <RunsList ref={listRef} canvasId={canvasId} away={!!runId} onOpen={open} />
        {runId && <RunDetail key={runId} canvasId={canvasId} runId={runId} />}
      </div>
    </div>
  )
}
