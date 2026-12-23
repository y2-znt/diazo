/**
 * What a thread tells of a run, out of its events (docs/runs.md): the steps
 * it went through, with the ones the agent said ahead of time, and the words
 * it is saying now. Pure; nothing is guessed that the events do not say.
 */
import type { Run, RunEvent, RunState } from '../../shared/runs'

export type StepStatus = 'done' | 'live' | 'waiting' | 'todo' | 'failed' | 'stopped'

export interface StepRow {
  id: string
  label: string
  status: StepStatus
  /** how long it took, once it is over */
  took?: number
  /** the frame it works on, for the one the agent is at */
  frameId?: string
}

export interface StepRows {
  rows: StepRow[]
  /** the ones before them, left out */
  earlier: number
}

type Told<T extends RunEvent['type']> = Extract<RunEvent, { type: T }>

/** Calls that hand over to the person or to the drawing itself: the turn shows
 *  what came of them, so none is a step of its own. */
const HAND_OVERS = new Set(['start_design', 'propose_plan', 'ask_in_chat', 'ask_question'])

/** The agent's own steps lead: this many of what it did before saying them. */
const BEFORE_PLAN = 2
/** Without any, its last tool calls. */
const TOOLS_SHOWN = 6

/** What the last try did: a Retry starts over, an answer or a restart goes on. */
function lastTry(events: readonly RunEvent[]): readonly RunEvent[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!
    if (event.type !== 'state' || event.payload.to !== 'queued') continue
    if (event.payload.from === 'failed' || event.payload.from === 'stopped') return events.slice(i)
  }
  return events
}

/** Where the step the agent was at stands, by where its run does. */
const HERE: Record<RunState, StepStatus> = {
  queued: 'waiting',
  running: 'live',
  needs_input: 'waiting',
  needs_review: 'done',
  done: 'done',
  failed: 'failed',
  stopped: 'stopped',
}

interface TimedRow extends StepRow {
  at: number
}

/** One row per tool call. */
function toolRows(events: readonly RunEvent[], state: RunState): TimedRow[] {
  const rows: TimedRow[] = []
  const open = new Map<string, TimedRow>()
  for (const event of events) {
    if (event.type === 'step_start') {
      const { stepId, tool, summary, frameId } = event.payload
      if (HAND_OVERS.has(tool)) continue
      const row: TimedRow = {
        id: stepId,
        label: summary,
        status: HERE[state],
        at: event.at,
        ...(frameId ? { frameId } : {}),
      }
      rows.push(row)
      open.set(stepId, row)
    } else if (event.type === 'step_end') {
      const row = open.get(event.payload.stepId)
      if (!row) continue
      row.status = event.payload.ok ? 'done' : 'failed'
      row.took = event.at - row.at
      open.delete(row.id)
    }
  }
  return rows
}

/** The last frame the agent touched since `at`. */
function frameSince(events: readonly RunEvent[], at: number): string | undefined {
  for (let i = events.length - 1; i >= 0 && events[i]!.at >= at; i--) {
    const event = events[i]!
    if (event.type === 'step_start' && event.payload.frameId) return event.payload.frameId
    if (event.type === 'frame_touched') return event.payload.frameId
  }
  return undefined
}

/** The steps the agent said, and when it said them. */
function saidRows(events: readonly RunEvent[], state: RunState): { rows: StepRow[]; at: number } | undefined {
  const said = events.filter((event): event is Told<'steps'> => event.type === 'steps')
  const last = said.at(-1)
  if (!last) return undefined
  const { steps, current } = last.payload
  /* saying other steps starts over */
  const same = said.filter((event) => event.payload.steps.join('\n') === steps.join('\n'))
  const startOf = new Map<number, number>()
  for (const event of same) if (!startOf.has(event.payload.current)) startOf.set(event.payload.current, event.at)
  const over = events.at(-1)?.at ?? last.at
  const rows = steps.map((label, i): StepRow => {
    const step = i + 1
    const id = `said-${step}`
    if (step > current) return { id, label, status: 'todo' }
    const start = startOf.get(step)
    const status = step < current ? 'done' : HERE[state]
    if (status === 'live') {
      const frameId = frameSince(events, start ?? last.at)
      return { id, label, status, ...(frameId ? { frameId } : {}) }
    }
    /* it lasted until the agent said the next one, or until its run ended */
    const next = [...startOf].filter(([other]) => other > step).map(([, at]) => at)
    const end = next.length ? Math.min(...next) : over
    return { id, label, status, ...(start !== undefined && status === 'done' ? { took: end - start } : {}) }
  })
  return { rows, at: same[0]!.at }
}

/** The rows of a run. `all`: with the ones left out. */
export function stepRows(events: readonly RunEvent[], state: RunState, all = false): StepRows {
  const now = lastTry(events)
  const tools = toolRows(now, state)
  const said = saidRows(now, state)
  const before = said ? tools.filter((row) => row.at < said.at) : tools
  const shown = all ? before : before.slice(-(said ? BEFORE_PLAN : TOOLS_SHOWN))
  return { rows: [...shown, ...(said?.rows ?? [])], earlier: before.length - shown.length }
}

/** What the agent is saying: its words since its last tool call, or the ones
 *  before it while it works on. Nothing yet after an answer or a Retry. */
export function currentWords(events: readonly RunEvent[]): string {
  const now = lastTry(events)
  let words = ''
  for (let i = now.length - 1; i >= 0; i--) {
    const event = now[i]!
    if (event.type === 'text') words = event.payload.delta + words
    else if (words.trim() || event.type === 'answer') break
    else words = ''
  }
  return words.trim()
}

export interface TimeSpent {
  /** over with, in ms */
  spent: number
  /** when the stretch it is on began, while it works */
  since?: number
}

/** How long the agent has been at a run. The time it waited on a person is not
 *  its own, so this comes from the run's moves; from its dates while those are
 *  not here. */
export function timeSpent(run: Run, events: readonly RunEvent[]): TimeSpent | undefined {
  const { startedAt, endedAt } = run
  if (startedAt === undefined) return undefined
  const now = lastTry(events)
  /* the ones of a run that started before the reader came may be missing */
  const first = now[0]
  if (first && (now !== events || first.seq === 1)) {
    let spent = 0
    let since: number | undefined
    for (const event of now) {
      if (event.type !== 'state') continue
      if (since !== undefined) spent += event.at - since
      since = event.payload.to === 'running' ? event.at : undefined
    }
    if ((since !== undefined) === (run.state === 'running')) return { spent, ...(since === undefined ? {} : { since }) }
  }
  return endedAt === undefined ? { spent: 0, since: startedAt } : { spent: endedAt - startedAt }
}

export function spentAt({ spent, since }: TimeSpent, now: number): number {
  return spent + (since === undefined ? 0 : Math.max(0, now - since))
}

/** Who stopped the run. */
export function stoppedBy(events: readonly RunEvent[]): string | undefined {
  const last = events.filter((event): event is Told<'state'> => event.type === 'state').at(-1)
  return last?.payload.to === 'stopped' ? last.payload.by : undefined
}
