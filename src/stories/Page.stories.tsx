import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Button } from '@/components/ui/button'
import { CardDescription, CardHeader, CardRow, CardTitle, SettingsCard } from '@/components/ui/card'
import { DashLayout, DashMain } from '@/components/ui/dash'
import { Input } from '@/components/ui/input'
import { PlusIcon } from '@/components/ui/icons'
import {
  PageBody,
  PageHeader,
  PageSectionHeading,
  PageState,
  PageStateScreen,
  PageTab,
  PageTabs,
  StillJelly,
} from '@/components/ui/page'
import { Switch } from '@/components/ui/switch'

/**
 * The secondary pages' language (Abyss): Settings, Workspace, Libraries,
 * Automations, Integrations, Community and Admin. A quiet 15px title in a
 * bare header with the page's own actions at its right edge (one blue action
 * at most), quiet text tabs when the page has panes, sections separated by
 * space rather than boxes, and one calm full-page state for not found, no
 * access and nothing yet.
 */
const meta = { title: 'Page', parameters: { layout: 'fullscreen' } } satisfies Meta
export default meta

type Story = StoryObj<typeof meta>

const PANES = ['General', 'Diazo Agent', 'Fonts', 'Agent keys', 'Webhooks', 'Account', 'Appearance']

/** PageHeader, PageTabs and SettingsCard sections: a settings-like page. */
export const SettingsLike: Story = {
  render: function Render() {
    const [pane, setPane] = useState('General')
    return (
      <DashLayout className="min-h-[640px] md:grid-cols-1">
        <DashMain className="[background:var(--ground)]">
          <PageHeader title="Settings" />
          <PageBody width="settings">
            <PageTabs aria-label="Settings">
              {PANES.map((p) => (
                <PageTab key={p} active={p === pane} onClick={() => setPane(p)}>
                  {p}
                </PageTab>
              ))}
            </PageTabs>
            <SettingsCard>
              <CardHeader>
                <CardTitle>Profile</CardTitle>
                <CardDescription>How you appear to people and agents on a canvas.</CardDescription>
              </CardHeader>
              <CardRow label="Name" control={<Input defaultValue="Ada Lovelace" />} />
              <CardRow label="Email" control={<Input defaultValue="ada@example.com" disabled />} />
            </SettingsCard>
            <SettingsCard>
              <CardHeader>
                <CardTitle>Home</CardTitle>
              </CardHeader>
              <CardRow label="Prompt box" control={<Switch defaultChecked aria-label="Prompt box" />} />
            </SettingsCard>
          </PageBody>
        </DashMain>
      </DashLayout>
    )
  },
}

/** The tabs of a page narrower than they are: the open one is in view, and the page has not moved. */
export const TabsNarrow: Story = {
  name: 'PageTabs, worst case',
  render: function Render() {
    const [pane, setPane] = useState('Appearance')
    return (
      <div className="w-[320px] p-4">
        <PageTabs aria-label="Settings">
          {PANES.map((p, i) => (
            <PageTab key={p} active={p === pane} count={i * 37} onClick={() => setPane(p)}>
              {p}
            </PageTab>
          ))}
        </PageTabs>
      </div>
    )
  },
}

/** A list page: the title with its meta, the one blue action, a section heading. */
export const ListPage: Story = {
  render: () => (
    <DashLayout className="min-h-[420px] md:grid-cols-1">
      <DashMain className="[background:var(--ground)]">
        <PageHeader
          title="Automations"
          meta="2 running"
          actions={
            <Button variant="action" className="h-9 gap-2 rounded-pill pl-3 pr-3.5">
              <PlusIcon size={16} /> New automation
            </Button>
          }
        />
        <PageBody>
          <PageSectionHeading title="Start from an example" meta="9" />
          <p className="mt-2 text-body text-ink-2">Rows go here, each on a hairline.</p>
        </PageBody>
      </DashMain>
    </DashLayout>
  ),
}

/** PageState inside the shell (a library not found) and PageStateScreen on its own (a canvas not found). */
export const States: Story = {
  render: () => (
    <div className="flex flex-col">
      <div className="h-[420px] [background:var(--ground)]">
        <PageState
          title="Library not found"
          description="It may have been deleted, or the link may be wrong."
          action={
            <Button variant="glass" className="h-9 rounded-pill px-3.5">
              Back to libraries
            </Button>
          }
        />
      </div>
      <PageStateScreen
        className="min-h-[420px]"
        title="Canvas not found"
        description="“c1x9” doesn’t match a canvas we know about."
        action={
          <Button variant="glass" className="h-9 rounded-pill px-3.5">
            Back to your canvases
          </Button>
        }
      />
    </div>
  ),
}

/** StillJelly: the calm mark of a page with nothing to show, at 40 and 56px. */
export const Jelly: Story = {
  render: () => (
    <div className="flex items-center gap-4 p-6 [background:var(--ground)]">
      <StillJelly />
      <StillJelly size={56} />
    </div>
  ),
}
