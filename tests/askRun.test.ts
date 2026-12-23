import { describe, expect, it } from 'vitest'
import { currentWords, spentAt, stepRows, stoppedBy, timeSpent } from '../src/lib/askRun'
import type { RunEventBody } from '../shared/runs'
import { aRun, eventsOf, moved } from './askRows'

/* What the conversation tells of a run, read out of its events. */

type At = RunEventBody & { at?: number }
const tool = (stepId: string, summary: string, name = 'edit_frame_html', frameId?: string): RunEventBody => ({
  type: 'step_start',
  payload: { stepId, tool: name, summary, ...(frameId ? { frameId } : {}) },
})
const ended = (stepId: string, ok = true): RunEventBody => ({
  type: 'step_end',
  payload: { stepId, tool: 'edit_frame_html', ok },
})
const steps = (list: string[], current: number): RunEventBody => ({ type: 'steps', payload: { steps: list, current } })
const words = (delta: string): RunEventBody => ({ type: 'text', payload: { delta } })
const at = (when: number, body: RunEventBody): At => ({ ...body, at: when })

const brief = (rows: ReturnType<typeof stepRows>['rows']) => rows.map(({ label, status }) => [label, status])

describe('the steps', () => {
  it('are its tool calls, each with how it went and how long it took', () => {
    const events = eventsOf([
      at(0, moved('running')),
      at(1_000, tool('s1', 'Read Hero')),
      at(3_000, ended('s1')),
      at(3_000, tool('s2', 'Edit Hero')),
      at(4_000, ended('s2', false)),
      at(5_000, tool('s3', 'Edit Hero again', 'edit_frame_html', 'f1')),
    ])
    const { rows, earlier } = stepRows(events, 'running')
    expect(earlier).toBe(0)
    expect(rows).toEqual([
      { id: 's1', label: 'Read Hero', status: 'done', took: 2_000, at: 1_000 },
      { id: 's2', label: 'Edit Hero', status: 'failed', took: 1_000, at: 3_000 },
      { id: 's3', label: 'Edit Hero again', status: 'live', frameId: 'f1', at: 5_000 },
    ])
  })

  it('leave out the calls that hand over to the person', () => {
    const events = eventsOf([tool('s1', 'Start designing', 'start_design'), tool('s2', 'Ask', 'ask_in_chat')])
    expect(stepRows(events, 'needs_input').rows).toEqual([])
  })

  it('are the ones the agent said, with what is left to do', () => {
    const plan = ['Read the frames', 'Draw the sheet', 'Check the contrast']
    const events = eventsOf([
      at(0, moved('running')),
      at(1_000, tool('s1', 'Read Hero')),
      at(2_000, ended('s1')),
      at(3_000, steps(plan, 1)),
      at(10_000, steps(plan, 2)),
      at(11_000, tool('s2', 'Create Pricing', 'create_frame', 'f2')),
    ])
    const { rows } = stepRows(events, 'running')
    expect(brief(rows)).toEqual([
      ['Read Hero', 'done'],
      ['Read the frames', 'done'],
      ['Draw the sheet', 'live'],
      ['Check the contrast', 'todo'],
    ])
    expect(rows[1]!.took).toBe(7_000)
    /* the one it is at names the frame in its hands */
    expect(rows[2]!.frameId).toBe('f2')
  })

  it('stop where the run did', () => {
    const plan = ['Draw', 'Check']
    const events = eventsOf([steps(plan, 1)])
    expect(brief(stepRows(events, 'failed').rows)).toEqual([
      ['Draw', 'failed'],
      ['Check', 'todo'],
    ])
    expect(stepRows(events, 'stopped').rows[0]!.status).toBe('stopped')
    expect(stepRows(events, 'needs_input').rows[0]!.status).toBe('waiting')
    expect(stepRows(eventsOf([steps(plan, 2)]), 'needs_review').rows.map(({ status }) => status)).toEqual([
      'done',
      'done',
    ])
  })

  it('keep the last ones, and say how many came before', () => {
    const events = eventsOf(Array.from({ length: 9 }, (_, i) => tool(`s${i}`, `Edit ${i}`)))
    const short = stepRows(events, 'running')
    expect(short.rows).toHaveLength(6)
    expect(short.earlier).toBe(3)
    expect(stepRows(events, 'running', true)).toMatchObject({ earlier: 0, rows: { length: 9 } })
  })

  it('start over with a Retry', () => {
    const events = eventsOf([
      moved('running'),
      tool('s1', 'First try'),
      moved('failed', 'running'),
      moved('queued', 'failed', 'Ann'),
      moved('running'),
      tool('s2', 'Second try'),
    ])
    expect(brief(stepRows(events, 'running').rows)).toEqual([['Second try', 'live']])
  })
})

describe('the words it is saying', () => {
  it('are the ones since its last call, or the ones before while it works on', () => {
    const saying = [words('Let me '), words('look.')]
    expect(currentWords(eventsOf(saying))).toBe('Let me look.')
    expect(currentWords(eventsOf([...saying, tool('s1', 'Read Hero')]))).toBe('Let me look.')
    expect(currentWords(eventsOf([...saying, tool('s1', 'Read Hero'), words('It is loose.')]))).toBe('It is loose.')
  })

  it('start over after an answer and after a Retry', () => {
    const answer: RunEventBody = { type: 'answer', payload: { text: 'Yearly' } }
    expect(currentWords(eventsOf([words('Which plan?'), answer]))).toBe('')
    expect(currentWords(eventsOf([words('Half a'), moved('queued', 'failed')]))).toBe('')
  })
})

describe('the time it took', () => {
  const run = aRun('needs_review', { startedAt: 0, endedAt: 70_000 })

  it('leaves out what it waited on a person', () => {
    const events = eventsOf([
      at(0, moved('running')),
      at(10_000, moved('needs_input', 'running')),
      at(60_000, moved('queued', 'needs_input')),
      at(62_000, moved('running')),
      at(70_000, moved('needs_review', 'running')),
    ])
    expect(timeSpent(run, events)).toEqual({ spent: 18_000 })
  })

  it('runs on while it works', () => {
    const events = eventsOf([at(5_000, moved('running'))])
    const time = timeSpent(aRun('running', { startedAt: 5_000 }), events)!
    expect(time).toEqual({ spent: 0, since: 5_000 })
    expect(spentAt(time, 9_000)).toBe(4_000)
  })

  it('counts the last try only', () => {
    const events = eventsOf([
      at(0, moved('running')),
      at(50_000, moved('failed', 'running')),
      at(60_000, moved('queued', 'failed')),
      at(61_000, moved('running')),
      at(64_000, moved('done', 'running')),
    ])
    expect(timeSpent(aRun('done', { startedAt: 61_000, endedAt: 64_000 }), events)).toEqual({ spent: 3_000 })
  })

  it('goes by the run’s own dates while its moves are not here', () => {
    expect(timeSpent(run, [])).toEqual({ spent: 70_000 })
    expect(timeSpent(aRun('running', { startedAt: 5 }), [])).toEqual({ spent: 0, since: 5 })
    expect(timeSpent(aRun('queued'), [])).toBeUndefined()
    /* the middle of a run: its beginning is still on its way */
    const middle = eventsOf([at(0, moved('running')), at(9_000, moved('needs_review', 'running'))]).slice(1)
    expect(timeSpent(run, middle)).toEqual({ spent: 70_000 })
  })
})

it('says who stopped it, unless it went on since', () => {
  const stopped = [moved('running'), moved('stopped', 'running', 'Ben')]
  expect(stoppedBy(eventsOf(stopped))).toBe('Ben')
  expect(stoppedBy(eventsOf([...stopped, moved('queued', 'stopped', 'Ann')]))).toBeUndefined()
})
