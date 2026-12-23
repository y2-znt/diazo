// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import type { Run, RunEvent, RunEventBody, RunPage } from '../shared/runs.ts'
import { t as say } from '../src/lib/i18n/index.ts'
import { runLines } from '../src/lib/runLines.ts'
import { RunStory } from '../src/lib/runStory.ts'
import {
  agentWords,
  frameWords,
  isRetryable,
  isStoppable,
  placeWords,
  runLasted,
  runCost,
  runModel,
  runTitle,
  standingWords,
  toldBy,
  whenWords,
  type Reader,
} from '../src/lib/runWords.ts'

/* A run in a person's words (docs/runs.md, the event types): its timeline, the
   line of a row, and the whole story read page after page. */

const run = (extra: Partial<Run> = {}): Run => ({
  id: 'run_1',
  canvasId: 'c',
  kind: 'task',
  agent: 'Diazo',
  owner: { name: 'Ann' },
  state: 'running',
  title: 'Design a pricing page',
  taskId: 'card_1',
  frameIds: [],
  attempt: 1,
  tokensIn: 0,
  tokensOut: 0,
  createdAt: 1000,
  startedAt: 2000,
  ...extra,
})
/** Ben can answer and decide; the runs are Ann's. */
const ben: Reader = { meId: 'ben', canEdit: true }
const events = (bodies: RunEventBody[]) =>
  bodies.map((body, i) => ({ ...body, runId: 'run_1', seq: i + 1, at: i }) as RunEvent)
const told = (bodies: RunEventBody[], extra: Partial<Run> = {}) => runLines(events(bodies), run(extra), say)
const texts = (bodies: RunEventBody[], extra: Partial<Run> = {}) => told(bodies, extra).map((line) => line.text)

const opened: RunEventBody = { type: 'state', payload: { from: null, to: 'queued' } }
const started: RunEventBody = { type: 'state', payload: { from: 'queued', to: 'running' } }
const step = (stepId: string, tool: string, summary: string, frameId?: string): RunEventBody => ({
  type: 'step_start',
  payload: { stepId, tool, summary, ...(frameId ? { frameId } : {}) },
})
const over = (stepId: string, tool: string, ok = true, detail?: string): RunEventBody => ({
  type: 'step_end',
  payload: { stepId, tool, ok, ...(detail ? { detail } : {}) },
})

describe('the timeline', () => {
  it('tells a whole run, one line per thing that happened', () => {
    const lines = told([
      opened,
      started,
      { type: 'text', payload: { delta: 'I will read ' } },
      { type: 'text', payload: { delta: 'the page.' } },
      { type: 'usage', payload: { tokensIn: 1200, tokensOut: 90 } },
      step('a', 'get_frame', 'Read Pricing', 'f1'),
      over('a', 'get_frame'),
      step('b', 'edit_frame_html', 'Edit Pricing', 'f1'),
      over('b', 'edit_frame_html'),
      { type: 'frame_touched', payload: { frameId: 'f1', name: 'Pricing' } },
      { type: 'state', payload: { from: 'running', to: 'needs_review' } },
      {
        type: 'review_decision',
        payload: { by: 'Ann', name: 'Pricing', frameId: 'f1', decision: 'keep' },
      } as RunEventBody,
      { type: 'state', payload: { from: 'needs_review', to: 'done' } },
    ])
    expect(lines.map((line) => line.text)).toEqual([
      'Ann asked for this',
      'Started working',
      'I will read the page.',
      'Read Pricing',
      'Edit Pricing',
      'Ready for review',
      'Ann kept Pricing',
      'Done',
    ])
    /* the way to a frame it read, and to the one it wrote */
    expect(lines[3]).toMatchObject({ frame: { id: 'f1' } })
    expect(lines[3]!.wrote).toBeUndefined()
    expect(lines[4]).toMatchObject({ frame: { id: 'f1', name: 'Pricing' }, wrote: true })
    expect(lines[5]!.note).toBe('1 frame changed')
    expect(lines.some((line) => line.live)).toBe(false)
  })

  it('says a question once, and the answer that sent it back to work', () => {
    const bodies: RunEventBody[] = [
      opened,
      started,
      { type: 'text', payload: { delta: 'I read it.\n\nWhich plan leads?' } },
      step('q', 'ask_question', 'Ask a question'),
      { type: 'question', payload: { id: 'q1', text: 'Which plan leads?', why: 'It sets the order.' } },
      { type: 'state', payload: { from: 'running', to: 'needs_input' } },
      { type: 'answer', payload: { id: 'q1', text: 'Yearly', by: 'Ann' } } as RunEventBody,
      { type: 'state', payload: { from: 'needs_input', to: 'queued' } },
      { type: 'state', payload: { from: 'queued', to: 'running' } },
    ]
    expect(texts(bodies)).toEqual([
      'Ann asked for this',
      'Started working',
      'I read it.',
      'Asked “Which plan leads?”',
      'Ann answered “Yearly”',
    ])
  })

  it('says each step the agent goes to, with its number and its label', () => {
    const steps = ['Header', 'Pricing table', 'Check on a phone']
    const lines = told([
      opened,
      started,
      { type: 'steps', payload: { steps, current: 1 } },
      step('a', 'edit_frame_html', 'Edit Pricing', 'f1'),
      over('a', 'edit_frame_html'),
      { type: 'frame_touched', payload: { frameId: 'f1', name: 'Pricing' } },
      { type: 'steps', payload: { steps, current: 2 } },
      /* a number past the labels says nothing a person can read */
      { type: 'steps', payload: { steps, current: 4 } },
    ])
    expect(lines.slice(2).map(({ icon, text }) => [icon, text])).toEqual([
      ['step', 'Step 1 of 3: Header'],
      ['edit', 'Edit Pricing'],
      ['step', 'Step 2 of 3: Pricing table'],
    ])
  })

  it('marks the step at work, the one that failed and the one that was cut', () => {
    const working = told([opened, started, step('a', 'edit_frame_html', 'Edit Pricing', 'f1')])
    expect(working.at(-1)).toMatchObject({ text: 'Edit Pricing', live: true })
    const failed = told([
      opened,
      started,
      step('a', 'import_webpage', 'Import x'),
      over('a', 'import_webpage', false, 'ENOTFOUND'),
    ])
    expect(failed.at(-1)).toMatchObject({ failed: true, detail: 'ENOTFOUND' })
    expect(failed.at(-1)!.live).toBeUndefined()
    const cut = told([
      opened,
      started,
      step('a', 'edit_frame_html', 'Edit Pricing'),
      { type: 'state', payload: { from: 'running', to: 'stopped', by: 'Ann' } },
    ])
    expect(cut.at(-2)!.live).toBeUndefined()
    expect(cut.at(-1)!.text).toBe('Stopped by Ann')
  })

  it('says why it failed once', () => {
    const lines = told([
      opened,
      started,
      { type: 'error', payload: { reason: 'lost its session', retryable: true } },
      { type: 'state', payload: { from: 'running', to: 'failed', reason: 'lost its session' } },
    ])
    expect(lines.filter((line) => `${line.text} ${line.detail}`.includes('lost its session'))).toHaveLength(1)
    /* where it stands now is said over the timeline, with its reason */
    const now = told(
      [opened, started, { type: 'state', payload: { from: 'running', to: 'failed', reason: 'lost its session' } }],
      { state: 'failed', error: 'lost its session' },
    )
    expect(now.at(-1)).toMatchObject({ text: 'Failed', failed: true })
    expect(now.at(-1)!.detail).toBeUndefined()
  })

  it('tells an outside agent’s run by its name, and who took a card left for it', () => {
    const outside = { agent: 'Claude Code', kind: 'external' as const, taskId: undefined }
    const first = told([opened, started, step('a', 'set_status', 'Reading Pricing')], outside)
    expect(first[0]!.text).toContain('Claude Code')
    expect(first).toHaveLength(2)
    expect(texts([opened, { type: 'state', payload: { from: 'queued', to: 'running', by: 'Codex' } }])[1]).toBe(
      'Codex took it',
    )
  })
})

describe('a run in a row’s words', () => {
  const names = new Map([
    ['f1', 'Pricing'],
    ['f2', 'Hero'],
  ])
  it('names the agent, whom it works for and the frames that are left', () => {
    expect(agentWords(run(), ben, say)).toBe('Diazo for Ann')
    expect(agentWords(run({ owner: { name: '' } }), ben, say)).toBe('Diazo')
    /* Diazo works for the reader unless told otherwise; an outside agent is somebody's */
    const bens = { name: 'Ben', userId: 'ben' }
    expect(agentWords(run({ owner: bens }), ben, say)).toBe('Diazo')
    expect(agentWords(run({ owner: bens, agent: 'Codex' }), ben, say)).toBe('Codex for Ben')
    expect(frameWords(run({ frameIds: ['f1', 'f2'] }), names, say)).toBe('Pricing, Hero')
    /* what it touched is a fact, whatever became of a frame since */
    expect(frameWords(run({ frameIds: ['f1', 'gone', 'f2'] }), names, say)).toBe('3 frames')
    expect(frameWords(run({ frameIds: ['gone'] }), names, say)).toBe('a deleted frame')
    expect(frameWords(run({ frameIds: [] }), names, say)).toBe('')
    expect(runTitle(run({ title: '  ' }), say)).toBe('Untitled run')
  })

  it('says "3 of 5" only while the agent is on a step it said, and never a model it was not told', () => {
    const progress = { index: 3, total: 5, label: 'Pricing table' }
    const words = (extra: Partial<Run>, reader = ben) => standingWords(run(extra), undefined, reader, say)
    expect(words({})).toBe('Working')
    expect(words({ progress })).toBe('Working · 3 of 5')
    expect(words({ progress, state: 'needs_input' })).toBe('Needs your answer')
    expect(words({ progress, state: 'needs_input' }, { canEdit: false })).toBe('Needs an answer')
    expect(words({ progress, state: 'done' })).toBe('Done')
    expect(runModel(run({ agent: 'Codex', kind: 'external' }))).toBeUndefined()
    expect(runModel(run({ model: 'some/unknown-model' }))).toBe('some/unknown-model')
  })

  it('gives a queued run its place, or the agent it waits for', () => {
    const queued = run({ state: 'queued', startedAt: undefined })
    expect(placeWords({ ...queued, queuePosition: 1 }, say)).toBe('next in line')
    expect(placeWords({ ...queued, queuePosition: 4 }, say)).toBe('behind 3 others')
    expect(placeWords({ ...queued, route: { to: 'outside', agent: 'Codex' } }, say)).toBe('waits for Codex')
    expect(placeWords(queued, say)).toBe('')
  })

  it('counts the time it worked, and stops the clock when it ends', () => {
    expect(runLasted(run(), undefined, 12_000)).toBe(10_000)
    expect(runLasted(run({ state: 'done', endedAt: 5000 }), undefined, 99_000)).toBe(3000)
    expect(runLasted(run({ state: 'queued', startedAt: undefined }), undefined, 9000)).toBeUndefined()
  })

  it('gives a finished run the same time in the list and on its page, which has its events', () => {
    const over = run({ state: 'needs_review', startedAt: 1000, endedAt: 151_000 })
    /* it waited a minute on an answer in between */
    const heard = toldBy(over, [
      { type: 'state', payload: { from: 'queued', to: 'running' }, runId: 'run_1', seq: 1, at: 1000 },
      { type: 'state', payload: { from: 'running', to: 'needs_input' }, runId: 'run_1', seq: 2, at: 31_000 },
      { type: 'state', payload: { from: 'needs_input', to: 'running' }, runId: 'run_1', seq: 3, at: 91_000 },
      { type: 'state', payload: { from: 'running', to: 'needs_review' }, runId: 'run_1', seq: 4, at: 151_000 },
    ])
    expect(runLasted(over, heard, 999_000)).toBe(runLasted(over, undefined, 999_000))
  })

  it('says since when it stands there, and only the time so far while it works', () => {
    const when = (extra: Partial<Run>, now: number) => whenWords(run(extra), undefined, now, say)
    expect(when({ state: 'done', endedAt: 5000 }, 185_000)).toBe('3m ago · 0:03')
    expect(when({}, 62_000)).toBe('1:00')
    expect(when({ state: 'queued', startedAt: undefined }, 181_000)).toBe('3m ago')
  })

  it('rounds a cost to the cent when that says it all', () => {
    expect([0.38, 0.042, 12.5].map(runCost)).toEqual(['$0.38', '$0.042', '$12.50'])
  })

  it('offers Stop and Retry where the server takes them', () => {
    expect(
      ['queued', 'running', 'needs_input', 'needs_review', 'done'].map((state) =>
        isStoppable(run({ state: state as Run['state'] })),
      ),
    ).toEqual([true, true, true, false, false])
    expect(isStoppable(run({ kind: 'review', taskId: undefined }))).toBe(false)
    expect(isRetryable(run({ state: 'failed' }))).toBe(true)
    expect(isRetryable(run({ state: 'done' }))).toBe(false)
  })
})

describe('the whole story', () => {
  const all = events(Array.from({ length: 450 }, () => ({ type: 'text', payload: { delta: 'x' } }) as RunEventBody))
  const page = (after: number): RunPage => {
    const part = all.slice(after, after + 200)
    return { run: run(), events: part, ...(after + 200 < all.length ? { nextAfter: after + 200 } : {}) } as RunPage
  }

  it('reads every page, then keeps what the room adds without asking again', async () => {
    const read = vi.fn((_id: string, after: number) => Promise.resolve(page(after)))
    const story = new RunStory('run_1', read)
    await story.catchUp()
    expect(read.mock.calls.map(([, after]) => after)).toEqual([0, 200, 400])
    expect(story.getSnapshot()).toMatchObject({ read: true, failed: false })
    const next = (seq: number) => ({ type: 'text', payload: { delta: 'y' }, runId: 'run_1', seq, at: seq }) as RunEvent
    story.hearEvents([next(451)])
    story.hearEvents([next(451), next(452)])
    expect(story.getSnapshot().events).toHaveLength(452)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('reads what is missing when the room skipped some', async () => {
    const read = vi.fn((_id: string, after: number) => Promise.resolve(page(after)))
    const story = new RunStory('run_1', read)
    story.hearEvents(all.slice(430))
    await vi.waitFor(() => expect(story.getSnapshot().read).toBe(true))
    expect(story.getSnapshot().events.map((event) => event.seq)).toEqual(all.map((event) => event.seq))
  })

  it('keeps the row the room sent over an older page, and says when it cannot read', async () => {
    let answer = (_page: RunPage) => {}
    const story = new RunStory('run_1', () => new Promise((resolve) => (answer = resolve)))
    const reading = story.catchUp()
    story.hearRun(run({ state: 'done' }))
    answer({ ...page(400), nextAfter: undefined } as RunPage)
    await reading
    expect(story.getSnapshot().run?.state).toBe('done')

    vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = new RunStory('run_1', () => Promise.reject(new Error('down')))
    await broken.catchUp()
    expect(broken.getSnapshot()).toMatchObject({ failed: true, gone: false, read: false })
  })
})
