import { useEffect, useMemo, useRef, useState } from 'react'
import type { Run } from '../../../shared/runs'
import { askSections, type AskThread as Thread } from '../../lib/askThreads'
import { useT } from '../../lib/i18n'
import { useStickToEnd } from '@/hooks/use-stick-to-end'
import { Button } from '../ui/button'
import { AskTurns } from './AskTurn'

/** One conversation, oldest line first. Its end stays in view while it grows,
 *  until the reader scrolls up; a line of their own brings them back down. */
export function AskThread({
  thread,
  runs,
  meId,
}: {
  thread: Thread
  runs: readonly Run[]
  /** the reader's own account */
  meId: string | undefined
}) {
  const t = useT()
  const sections = useMemo(() => askSections(thread.lines), [thread])
  const answers = useMemo(
    () => new Map(runs.flatMap((run): [string, Run][] => (run.chatMessageId ? [[run.chatMessageId, run]] : []))),
    [runs],
  )
  const { scrollRef, contentRef, onScroll, place, toEnd } = useStickToEnd()

  const last = thread.lines.at(-1)
  const lastId = last?.id
  /* the newest line they had in view when they scrolled up */
  const [seen, setSeen] = useState(lastId)
  if (place === 'end' && seen !== lastId) setSeen(lastId)
  const mine = !!last && !last.agent && !!meId && last.fromUserId === meId
  const told = useRef(lastId)
  useEffect(() => {
    if (told.current === lastId) return
    told.current = lastId
    if (mine) toEnd()
  }, [lastId, mine, toEnd])

  return (
    <div className="relative flex min-h-0 flex-auto flex-col">
      <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-auto overflow-y-auto overscroll-contain">
        <div
          ref={contentRef}
          role="log"
          aria-label={t('ask.log')}
          aria-relevant="additions"
          data-ask-thread={thread.id}
          className="flex flex-col gap-4 px-5 pt-4.5 pb-1.5"
        >
          {sections.map((section) => (
            <AskTurns
              key={section.id}
              section={section}
              runs={section.asks.flatMap(({ id }) => answers.get(id) ?? [])}
              meId={meId}
            />
          ))}
        </div>
      </div>
      {place === 'away' && (
        <Button
          variant="glass"
          size="sm"
          data-ask-latest=""
          className="absolute bottom-2 left-1/2 -translate-x-1/2"
          onClick={toEnd}
        >
          {lastId === seen ? t('ask.jumpLatest') : t('ask.newLines')}
        </Button>
      )}
    </div>
  )
}
