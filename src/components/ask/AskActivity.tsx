import type { ActivityItem } from '../../../shared/types'
import { useClock } from '../../lib/clock'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { timeAgo } from '../../lib/time'
import { Dot } from '../ui/dot'
import { PanelBody } from '../ui/panel'

/** What people and agents did on this canvas, the newest first. */
export function AskActivity() {
  const t = useT()
  const activity = useStore((s) => s.activity)
  return (
    <PanelBody className="py-2">
      {activity.length === 0 && <p className="m-0 px-4.5 py-2.5 text-body text-ink-3">{t('panels.activityEmpty')}</p>}
      {activity.map((entry) => (
        <Entry key={entry.id} entry={entry} />
      ))}
    </PanelBody>
  )
}

function Entry({ entry }: { entry: ActivityItem }) {
  const age = useClock(() => timeAgo(entry.at))
  return (
    <div className="flex gap-2.5 px-4.5 py-2 text-body">
      {/* anything an agent does wears the life colour, people their own */}
      <Dot className="mt-1.5" style={{ background: entry.actorKind === 'agent' ? 'var(--agent)' : entry.actorColor }} />
      <div className="min-w-0">
        <span className="font-medium text-ink">{entry.actorName}</span>{' '}
        <span className="text-meta text-ink-3">{entry.actorKind}</span>{' '}
        <span className="break-words text-ink-2">{entry.message}</span>
        <div className="mt-0.5 text-meta text-ink-3">{age}</div>
      </div>
    </div>
  )
}
