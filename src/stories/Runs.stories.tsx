import type { Meta, StoryObj } from '@storybook/react-vite'
import { AskRuns } from '@/components/ask/AskRuns'
import { RunCardStack, RunCardView } from '@/components/editor/RunCardStack'
import { RunRow } from '@/components/runs/RunRow'
import { TooltipProvider } from '@/components/ui/tooltip'
import { api } from '@/lib/api'
import { closeRun, openRun } from '@/lib/runsView'
import { toldBy } from '@/lib/runWords'
import { useStore } from '@/lib/store'
import { filterOf, type ListedRun, type RunFilter } from '../../shared/runList'
import type { RunEvent, RunEventBody, RunState } from '../../shared/runs'
import type { Canvas } from '../../shared/types'

/**
 * Every run of a canvas, in Ask's sheet (docs/runs.md, Runs in Ask): the list,
 * and one run in its place. The most pressing ones are on a card above the bar
 * while Ask is closed. Cyan is an agent at work and nothing else, amber a run
 * that waits for an answer; a figure nobody gave is left out.
 */
const meta = { title: 'Agent/Runs' } satisfies Meta
export default meta

type Story = StoryObj<typeof meta>

const CANVAS = 'story'
const NOW = Date.now()
const MINUTE = 60_000

function run(state: RunState, title: string, extra: Partial<ListedRun> = {}): ListedRun {
  return {
    id: `run_${state}`,
    canvasId: CANVAS,
    kind: 'task',
    agent: 'Diazo',
    owner: { name: 'Ann Lee' },
    state,
    title,
    taskId: `card_${state}`,
    frameIds: ['hero'],
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
    createdAt: NOW - 3 * MINUTE,
    startedAt: NOW - 3 * MINUTE,
    ...extra,
  }
}

const settled = (createdAt: number, lasted: number) => ({
  createdAt,
  startedAt: createdAt,
  endedAt: createdAt + lasted,
})

const RUNS: ListedRun[] = [
  run('needs_input', 'Redesign onboarding in three steps', { model: 'claude-sonnet-5-5', effort: 'medium' }),
  run('needs_review', 'Fix the three hero notes', { agent: 'Claude Code', ...settled(NOW - 9 * MINUTE, 151_000) }),
  run('running', 'Add a yearly toggle to Pricing', {
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    tokensIn: 9200,
    tokensOut: 480,
    costUsd: 0.05,
    startedAt: NOW - 42_000,
    progress: { index: 3, total: 5, label: 'Pricing table' },
  }),
  run('queued', 'Draft the Emails page', { startedAt: undefined, queuePosition: 1, frameIds: [] }),
  run('failed', 'Tidy the focus states', {
    agent: 'Codex',
    error: 'The model did not answer in time.',
    ...settled(NOW - 60 * MINUTE, 12_000),
  }),
  run('stopped', 'Try a serif for the story', settled(NOW - 80 * MINUTE, 31_000)),
  run('done', 'Make the hero calmer', { outcome: 'kept', ...settled(NOW - 90 * MINUTE, 48_000) }),
]

const STEPS = ['Read the page', 'Header', 'Pricing table', 'Yearly switch', 'Check on a phone']

const BEGUN: RunEventBody[] = [
  { type: 'state', payload: { from: null, to: 'queued' } },
  { type: 'state', payload: { from: 'queued', to: 'running' } },
  { type: 'text', payload: { delta: 'Reading Pricing first, so the switch keeps the rhythm of the page.' } },
  { type: 'step_start', payload: { stepId: 'a', tool: 'get_frame', summary: 'Read Pricing', frameId: 'pricing' } },
  { type: 'step_end', payload: { stepId: 'a', tool: 'get_frame', ok: true } },
]

const EVENTS: Partial<Record<string, RunEventBody[]>> = {
  run_running: [
    ...BEGUN,
    { type: 'steps', payload: { steps: STEPS, current: 3 } },
    { type: 'step_start', payload: { stepId: 'b', tool: 'edit_frame_html', summary: 'Edit Hero', frameId: 'hero' } },
  ],
  run_needs_input: [
    ...BEGUN,
    {
      type: 'question',
      payload: {
        id: 'q',
        text: 'Which plan leads?',
        options: ['Monthly', 'Yearly'],
        suggested: 'Yearly',
        why: 'It sets the order of the tiers.',
      },
    },
    { type: 'state', payload: { from: 'running', to: 'needs_input' } },
  ],
}

const eventsOf = (runId: string) =>
  (EVENTS[runId] ?? BEGUN).map(
    (body, i) => ({ ...body, runId, seq: i + 1, at: NOW - 42_000 + i * 4000 }) as unknown as RunEvent,
  )

/** The catalogue has no server: the runs above are all it answers with. */
function seed(runs: ListedRun[] = RUNS) {
  const count = (filter: RunFilter) => runs.filter((row) => filterOf(row.state) === filter).length
  api.listRunPage = (_canvasId, { filter } = {}) =>
    Promise.resolve({
      runs: runs.filter((row) => !filter || filterOf(row.state) === filter),
      counts: { needs_me: count('needs_me'), working: count('working'), settled: count('settled') },
      totals: { runs: runs.length, tokensIn: 0, tokensOut: 0 },
    })
  api.getRun = (runId) => Promise.resolve({ run: runs.find((row) => row.id === runId)!, events: eventsOf(runId) })
  api.getRunFrames = (runId) => Promise.resolve({ run: runs.find((row) => row.id === runId)!, frames: [] })
  api.listDuels = () => Promise.resolve([])
  const frames = [
    { id: 'hero', name: 'Hero' },
    { id: 'pricing', name: 'Pricing' },
  ]
  useStore.setState({
    canvas: { id: CANVAS, name: 'Marketing site', role: 'edit', frames } as unknown as Canvas,
    runs,
    runEvents: {},
  })
}

const sheet = (
  <TooltipProvider>
    <div className="glass-strong flex h-[672px] w-[680px] max-w-full flex-col rounded-sheet">
      <AskRuns canvasId={CANVAS} onClose={() => {}} onAsk={() => {}} />
    </div>
  </TooltipProvider>
)

const NAMES = new Map([['hero', 'Hero']])

/** RunRow in its seven states: who and what at the left, where it stands and since when at the right. */
export const Rows: Story = {
  beforeEach: () => seed(),
  render: () => (
    <div className="glass-strong flex w-[680px] max-w-full flex-col rounded-sheet p-2">
      {RUNS.map((row) => (
        <RunRow
          key={row.id}
          run={row}
          names={NAMES}
          told={toldBy(row, eventsOf(row.id))}
          reader={{ canEdit: true }}
          tabbable
          onOpen={() => {}}
        />
      ))}
    </div>
  ),
}

/** The filters with the server's counts, what needs a person, what works, then the days. */
export const List: Story = {
  beforeEach: () => {
    seed()
    closeRun(CANVAS)
  },
  render: () => sheet,
}

/** One run in the list's place: what it took, then everything that happened, live. */
export const Working: Story = {
  beforeEach: () => {
    seed()
    openRun(CANVAS, 'run_running')
  },
  render: () => sheet,
}

/** One that waits for an answer: the question is over the foot, with its options. */
export const Question: Story = {
  beforeEach: () => {
    seed()
    openRun(CANVAS, 'run_needs_input')
  },
  render: () => sheet,
}

const nothing = () => {}

/** RunCardView in its seven states: one line of title, one of meta, one action. A failure and a
 *  review have an × at the corner, under the pointer or the keyboard. */
export const Cards: Story = {
  beforeEach: () => seed(),
  render: () => (
    <TooltipProvider>
      <div className="flex w-[340px] max-w-full flex-col">
        {RUNS.map((row) => (
          <RunCardView
            key={row.id}
            run={row}
            leaving={false}
            names={NAMES}
            told={toldBy(row, eventsOf(row.id))}
            reader={{ canEdit: true }}
            onDismiss={nothing}
            onOpen={nothing}
          />
        ))}
      </div>
    </TooltipProvider>
  ),
}

const stack = (folded: boolean) => (
  <TooltipProvider>
    <div className="flex w-[495px] max-w-full flex-col items-center">
      <RunCardStack canvasId={CANVAS} folded={folded} onShowAll={nothing} onOpenThread={nothing} onOpenRun={nothing} />
    </div>
  </TooltipProvider>
)

/** Above the bar: the two most pressing, then how many more. */
export const Stack: Story = { beforeEach: () => seed(), render: () => stack(false) }

/** The same while the properties are open: the first run, and how many more. */
export const Folded: Story = { beforeEach: () => seed(), render: () => stack(true) }
