import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { ModelMenu, modelName } from '@/components/ModelMenu'
import { MenuRule } from '@/components/ModelRows'
import { Button } from '@/components/ui/button'
import { StepSlider } from '@/components/ui/step-slider'
import type { AgentRunner, RunnerPick } from '../../shared/agentRunner'
import type { FavoriteView } from '../../shared/modelPreferences'

/**
 * The composer's model menu: what the person starred, every connection they
 * have (each opens its models beside the menu, in its place on a phone), then
 * whatever the chip adds under them. `ModelPicker` is the chip that mounts it.
 */
const meta = { title: 'Agent/Model menu' } satisfies Meta
export default meta

type Story = StoryObj<typeof meta>

const RUNNERS: AgentRunner[] = [
  {
    provider: 'anthropic-key',
    name: 'Claude API',
    model: 'claude-sonnet-5-6',
    models: [
      { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', blurb: '' },
      { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', blurb: '' },
      { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', blurb: '' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', blurb: '' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', blurb: '' },
    ],
  },
  {
    provider: 'claude-local',
    name: 'Claude',
    online: false,
    model: 'opus',
    models: [
      { id: 'opus', name: 'Opus', blurb: '' },
      { id: 'sonnet', name: 'Sonnet', blurb: '' },
    ],
    unlisted: 'away',
  },
]
const STARRED: FavoriteView[] = [
  {
    provider: 'anthropic-key',
    model: 'claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    connection: 'Claude API',
    available: true,
  },
  { provider: 'openai-key', model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', connection: 'OpenAI', available: false },
]
const NOTCHES = [
  { id: 'low', name: 'Low', hint: 'Little thinking. Quickest, and costs least.' },
  { id: 'medium', name: 'Medium', hint: 'Thinks when a step needs it.' },
  { id: 'high', name: 'High', hint: 'More thinking per step. Slower, and costs more.' },
]

function Demo({ runners, starred }: { runners: AgentRunner[]; starred: FavoriteView[] }) {
  const [pick, setPick] = useState<RunnerPick>({ provider: 'anthropic-key', model: 'claude-sonnet-5-6' })
  const [favorites, setFavorites] = useState(starred)
  const [effort, setEffort] = useState('medium')
  const runner = runners.find((held) => held.provider === pick.provider)
  const same = (a: FavoriteView) => (b: FavoriteView) => a.provider === b.provider && a.model === b.model
  return (
    <div className="flex h-[520px] items-end">
      <ModelMenu
        runners={runners}
        failed={false}
        onRetry={() => {}}
        value={runner && pick}
        onModel={(chosen, model) => setPick({ provider: chosen.provider, model })}
        favorites={{
          list: favorites,
          toggle: (one) =>
            setFavorites((held) => (held.some(same(one)) ? held.filter((b) => !same(one)(b)) : [...held, one])),
        }}
        trigger={<Button>{runner && pick.model ? modelName(runner, pick.model) : 'Diazo Agent'}</Button>}
        footer={() => (
          <>
            <MenuRule />
            <div data-row="" className="px-2.5 pb-2">
              <StepSlider
                variant="rail"
                label="Effort"
                steps={NOTCHES}
                value={effort}
                onValueChange={setEffort}
                ends={['Faster', 'Smarter']}
              />
            </div>
          </>
        )}
      />
    </div>
  )
}

/** Two favourites, one of a connection that is gone; a connection that leads with the newest model of
 *  each line; a desktop connection that is not running and has not said which models it has. */
export const Menu: Story = { render: () => <Demo runners={RUNNERS} starred={STARRED} /> }

/** Nothing starred and nothing connected: a line each on what to do about it. */
export const Empty: Story = { render: () => <Demo runners={[]} starred={[]} /> }
