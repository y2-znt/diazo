import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Avatar } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { AppIcon } from '@/components/ui/brand-mark'
import { ChoiceList, ChoiceRow } from '@/components/ui/choice-list'
import { BuildingIcon } from '@/components/ui/icons'
import {
  ListHint,
  ListItem,
  ListMeta,
  ListRow,
  ListSection,
  ListSummary,
  ListTitle,
  PersonRow,
} from '@/components/ui/list'
import { SelectionBar, SelectionBarAction } from '@/components/ui/selection-bar'
import { Step, Steps } from '@/components/ui/steps'
import { colorFor } from '../../shared/types'

/** The small rows screens kept drawing by hand: a person on a line, the
 *  "N of M selected" bar over a checklist, and a numbered how-to. */
const meta = { title: 'Primitives/Rows' } satisfies Meta
export default meta

type Story = StoryObj<typeof meta>

/** The rows of a side panel, at a panel's width: buttons that take a fill under
 *  the pointer, a row that only informs, and what an empty section says. */
export const PanelList: Story = {
  name: 'List',
  render: () => (
    <div className="flex w-[280px] flex-col rounded-panel bg-surface py-2 shadow-panel">
      <ListSection>
        References
        <Button variant="ghost" size="sm" className="-my-1 -mr-[9px]">
          Add
        </Button>
      </ListSection>
      <ListHint>Pin a frame to show the agent what good looks like here.</ListHint>
      <ListSection>Rules</ListSection>
      <ListRow>
        <ListTitle>Voice and tone</ListTitle>
        <ListSummary>Short sentences, one idea each.</ListSummary>
        <ListMeta>Mia Chen · 3d ago</ListMeta>
      </ListRow>
      <ListRow>
        <ListTitle>A guide whose title is much longer than the panel it is listed in</ListTitle>
        <ListSummary>Its first line runs on past the edge too, and is cut the same way on one line.</ListSummary>
        <ListMeta>an-agent-with-a-name-that-never-ends-and-cannot-break · 12 months ago</ListMeta>
      </ListRow>
      <ListSection>Decisions</ListSection>
      <ListItem>
        <ListTitle>Prices show their currency first</ListTitle>
        <ListMeta>From a comment · 2h ago</ListMeta>
      </ListItem>
    </div>
  ),
}

/** The share list, the members table and the account menu. */
export const People: Story = {
  name: 'PersonRow',
  render: () => (
    <div className="flex max-w-[420px] flex-col gap-1">
      <PersonRow
        className="py-1.5"
        avatar={<Avatar name="Kevin Goedecke" color={colorFor('kevin')} size={28} />}
        name="Kevin Goedecke (you)"
        detail="kevin@doop.design"
        trailing={<span className="text-label text-ink-faint">Owner</span>}
      />
      <PersonRow
        className="py-1.5"
        avatar={<Avatar name="Mia Chen" color={colorFor('mia')} size={28} />}
        name="Mia Chen"
        detail="mia@example.com · joined 3d ago"
        trailing={
          <>
            <Badge>member</Badge>
            <Button variant="bare-danger" size="sm">
              Remove
            </Button>
          </>
        }
      />
      <PersonRow
        className="py-1.5"
        avatar={
          <span className="grid size-7 flex-none place-items-center rounded-full bg-paper-deep text-ink-soft">
            <BuildingIcon width={14} height={14} aria-hidden />
          </span>
        }
        name="Everyone in Diazo"
        detail="12 people"
        trailing={<span className="text-label text-ink-faint">Can edit</span>}
      />
    </div>
  ),
}

const FRAMES = ['Home', 'Pricing', 'Changelog', 'About', 'Careers']

function SelectionBarDemo() {
  const [selected, setSelected] = useState<Set<string>>(new Set(FRAMES.slice(0, 3)))
  const toggle = (name: string) =>
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  return (
    <div className="flex max-w-[420px] flex-col gap-6">
      <div>
        <SelectionBar
          count={selected.size}
          total={FRAMES.length}
          actions={
            <>
              <SelectionBarAction onClick={() => setSelected(new Set(FRAMES))}>Select all</SelectionBarAction>
              <SelectionBarAction onClick={() => setSelected(new Set())}>Clear</SelectionBarAction>
            </>
          }
        />
        <div className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3">
          {FRAMES.map((name) => (
            <label key={name} className="flex items-center gap-2.5 text-body">
              <Checkbox checked={selected.has(name)} onChange={() => toggle(name)} />
              {name}
            </label>
          ))}
        </div>
      </div>
      <SelectionBar
        count={31}
        total={40}
        tone="error"
        note=" — 25 at most"
        actions={<SelectionBarAction>Clear</SelectionBarAction>}
      />
    </div>
  )
}

export const Selection: Story = { name: 'SelectionBar', render: () => <SelectionBarDemo /> }

/** Numbered from a CSS counter: write the steps in order. */
export const HowTo: Story = {
  name: 'Steps',
  render: () => (
    <Steps className="max-w-[420px]">
      <Step>Copy your frames below.</Step>
      <Step>In Figma, run the “Diazo — Editable import” plugin.</Step>
      <Step>Paste, then add to your current page.</Step>
    </Steps>
  ),
}

/** The import picker's sources and a frame's export formats: one ringed
 *  panel, an app icon per row, a chevron unless the row brings its own. */
export const Choices: Story = {
  name: 'ChoiceList',
  render: () => (
    <ChoiceList className="max-w-[560px]">
      <ChoiceRow icon={<AppIcon brand="website" />} title="Website" description="One page, or discover a whole site." />
      <ChoiceRow
        icon={<AppIcon brand="figma" />}
        title="Figma file"
        description="Paste a file link. Frames stay editable."
      />
      <ChoiceRow
        icon={<AppIcon brand="github" />}
        title="GitHub repo"
        description="Screens read from the repo’s routes."
      />
      <ChoiceRow
        icon={<AppIcon brand="canva" />}
        title="Canva design"
        description="Paste a design link. Pages become frames."
        disabled
        trailing={<span className="text-caption">Soon</span>}
      />
    </ChoiceList>
  ),
}
