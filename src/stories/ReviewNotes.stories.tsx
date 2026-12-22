import type { Meta, StoryObj } from '@storybook/react-vite'
import { NoteCountList } from '@/components/FrameNoteCounts'

const meta = { title: 'Editor/Review notes' } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/** What follows a frame's name in review mode. A narrow frame keeps the digits, then cuts its name. */
export const Counts: Story = {
  render: () => (
    <div className="flex flex-col gap-3 bg-ground p-6 text-meta text-ink-2">
      {[320, 220, 110].map((width) => (
        <div key={width} className="@container/title flex items-center gap-1.5" style={{ width }}>
          <span className="size-1.5 shrink-0 rounded-full bg-danger" />
          <span className="min-w-0 truncate">Landing page, hero</span>
          <NoteCountList counts={{ fix: 1, keep: 1, idea: 1 }} />
        </div>
      ))}
    </div>
  ),
}
