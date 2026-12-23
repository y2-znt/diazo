import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentModel, AgentTurnRequest, AgentTurnResult } from '../server/agentModel.ts'
import type { ServerMessage } from '../shared/types.ts'
import type { Run, RunEvent } from '../shared/runs.ts'
import type { FrameLint } from '../shared/slopRules.ts'

/**
 * Runs written by the resident (docs/runs.md) with a scripted model standing
 * in for the provider: a board card and a chat ask each go queued, running,
 * then through their steps, streamed text, touched frames and usage to a
 * settled state, persisted and broadcast in the same order. Stop ends a run
 * `stopped`; a provider that throws ends it `failed` after an error event.
 * A client that joins mid-run reads the run over REST, then follows the room
 * without a gap or a duplicate.
 */

const mocks = vi.hoisted(() => ({
  pickModel: vi.fn(),
  lintAndStore: vi.fn(async (): Promise<FrameLint | undefined> => undefined),
}))

/* every write to the canvas tables is out of scope: the run registry has its
   own persistence, captured below */
vi.mock('../server/db/persist.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(
    Object.entries(actual).map(([key, value]) => [key, typeof value === 'function' ? async () => undefined : value]),
  )
})
/* the anti-slop lint says nothing unless a test has it speak: with a renderer
   (CI) it flags the bare fixture and asks the model for a turn the script does
   not have. A picture of a frame is a blank one, for the same reason */
vi.mock('../server/lint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/lint.ts')>()),
  lintAndStore: mocks.lintAndStore,
}))
vi.mock('../server/tools/frameImages.ts', () => ({
  frameImageBlocks: async () => [{ type: 'image', mimeType: 'image/png', data: '' }],
}))
vi.mock('../server/agentModel.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/agentModel.ts')>()),
  pickModel: mocks.pickModel,
}))

const actions = await import('../server/actions.ts')
const runs = await import('../server/runs.ts')
const { agentRunDeps } = await import('../server/agentRuns.ts')
const { ModelAuthError } = await import('../server/agentModel.ts')
const { store } = await import('../server/store.ts')
/* loaded for its wiring: it picks up the queued cards and asks */
await import('../server/resident.ts')
const { mergeRunEvents, firstGap } = await import('../shared/runs.ts')
const runLifecycle = await import('../server/runLifecycle.ts')

type Turn = (req: AgentTurnRequest) => Promise<AgentTurnResult> | AgentTurnResult

const USAGE = { model: 'scripted-1', inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 }

/** The model stand-in: answers each turn from the script, in order. */
function scripted(turns: Turn[]): AgentModel & { run: ReturnType<typeof vi.fn> } {
  let at = 0
  const run = vi.fn(async (req: AgentTurnRequest) => {
    const turn = turns[at++]
    if (!turn) throw new Error(`the script has no turn ${at}`)
    return turn(req)
  })
  /* text-only, so a card does not wait on a screenshot to be verified */
  return { provider: 'anthropic-key', label: 'Claude API (scripted-1)', userId: 'ann', vision: false, run }
}

/** Speak the words through the run's stream, then answer with them. */
function say(req: AgentTurnRequest, ...parts: string[]) {
  for (const part of parts) req.onText?.(part)
  return { type: 'text' as const, text: parts.join('') }
}

let broadcasts: ServerMessage[] = []
let savedRuns: Run[] = []
let savedEvents: RunEvent[] = []
/** the ledger rows of the executions (agent_runs), as the usage panel reads them */
let ledger: { outcome: string }[] = []
let canvasId = ''
let frameId = ''

const runMessages = () => broadcasts.filter((m) => m.type === 'run' || m.type === 'run:event')
const eventsOf = (runId: string) =>
  broadcasts.flatMap((m) => (m.type === 'run:event' && m.event.runId === runId ? [m.event] : []))
const statesOf = (runId: string) => eventsOf(runId).flatMap((e) => (e.type === 'state' ? [e.payload.to] : []))

beforeEach(() => {
  broadcasts = []
  savedRuns = []
  savedEvents = []
  ledger = []
  runs._resetRuns()
  const capture = (_canvasId: string, msg: ServerMessage) => void broadcasts.push(msg)
  actions.wire(capture, () => {})
  runs.wireRuns(capture)
  runs.runDeps.saveRun = async (run) => void savedRuns.push(run)
  runs.runDeps.saveEvent = async (event) => void savedEvents.push(event)
  agentRunDeps.insert = async (row) => void ledger.push(row)
  mocks.pickModel.mockReset()
  mocks.lintAndStore.mockReset()
  canvasId = store.createCanvas('runs', 'ann').id
  const frame = actions.createFrame(
    canvasId,
    { name: 'Hero', html: '<!doctype html><html><body><h1>Hello</h1></body></html>' },
    { name: 'Ann', kind: 'user', color: '#000' },
  )
  frameId = frame!.id
})

afterEach(() => vi.useRealTimers())

async function settled(runId: string, state: Run['state']) {
  await vi.waitFor(() => expect(runs.getRun(runId)?.state).toBe(state), { timeout: 5000 })
  await runs.flushRuns()
}

describe('a board card is a run', () => {
  it('goes queued, running, through its steps and words, to its review, written and broadcast in order', async () => {
    const model = scripted([
      (req) => ({
        content: [
          say(req, 'Tightening ', 'the hero.'),
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'edit_frame_html',
            input: { frame_id: frameId, find: 'Hello', replace: 'Hello there' },
          },
        ],
        stop_reason: 'tool_use',
        usage: USAGE,
      }),
      (req) => ({ content: [say(req, 'Done: the hero ', 'says hello there.')], stop_reason: 'end_turn', usage: USAGE }),
    ])
    mocks.pickModel.mockResolvedValue(model)

    const card = actions.addQueuedCard(canvasId, 'Make the hero friendlier', 'Ann', undefined, [], 'ann')!
    const run = runs.runForTask(card.id)!
    expect(run).toMatchObject({
      kind: 'task',
      state: 'queued',
      title: 'Make the hero friendlier',
      owner: { userId: 'ann', name: 'Ann' },
    })
    await settled(run.id, 'needs_review')

    expect(statesOf(run.id)).toEqual(['queued', 'running', 'needs_review'])
    const events = eventsOf(run.id)
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1))
    expect(events.map((e) => e.type)).toEqual([
      'state', // queued
      'state', // running
      'text', // a turn's words, then what it cost
      'usage',
      'step_start',
      'step_end',
      'frame_touched',
      'text',
      'usage',
      'state', // needs_review
    ])
    const step = events.find((e) => e.type === 'step_start')
    expect(step?.payload).toMatchObject({ tool: 'edit_frame_html', summary: 'Edit Hero', frameId })
    expect(events.find((e) => e.type === 'step_end')?.payload).toMatchObject({ ok: true })
    expect(events.find((e) => e.type === 'frame_touched')?.payload).toEqual({ frameId, name: 'Hero' })
    expect(events.flatMap((e) => (e.type === 'text' ? [e.payload.delta] : [])).join('')).toBe(
      'Tightening the hero.Done: the hero says hello there.',
    )

    /* the row: what ran it, what it cost in tokens, what it touched */
    expect(runs.getRun(run.id)).toMatchObject({
      state: 'needs_review',
      provider: 'anthropic-key',
      model: 'scripted-1',
      tokensIn: 240,
      tokensOut: 60,
      frameIds: [frameId],
    })
    expect(runs.getRun(run.id)?.agentRunId).toBeTypeOf('string')

    /* persisted in the order it was broadcast */
    expect(savedEvents.filter((e) => e.runId === run.id)).toEqual(events)
    const rowsBroadcast = runMessages().flatMap((m) => (m.type === 'run' ? [m.run.state] : []))
    expect(savedRuns.map((r) => r.state)).toEqual(rowsBroadcast)
    expect(savedRuns.at(-1)?.state).toBe('needs_review')
  })

  it('coalesces streamed text into one event per ~100 ms', async () => {
    vi.useFakeTimers()
    const id = runs.openRun({
      canvasId,
      kind: 'task',
      agent: 'Diazo',
      owner: { name: 'Ann' },
      title: 't',
      running: true,
    }).id
    const stream = runs.textStream(() => [id])
    stream.push('a')
    stream.push('b')
    vi.advanceTimersByTime(99)
    expect(eventsOf(id).filter((e) => e.type === 'text')).toHaveLength(0)
    vi.advanceTimersByTime(1)
    stream.push('c')
    stream.flush()
    expect(eventsOf(id).flatMap((e) => (e.type === 'text' ? [e.payload.delta] : []))).toEqual(['ab', 'c'])
  })

  it('ends `stopped` when a person stops it mid-turn, and takes no events after', async () => {
    let started!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    const model = scripted([
      (req) =>
        new Promise((_, reject) => {
          req.onText?.('Starting…')
          req.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          started()
        }),
    ])
    mocks.pickModel.mockResolvedValue(model)
    const card = actions.addQueuedCard(canvasId, 'Redo the pricing table', 'Ann', undefined, [], 'ann')!
    const run = runs.runForTask(card.id)!
    await running
    actions.stopCard(canvasId, card.id, 'Bob')
    await settled(run.id, 'stopped')
    await vi.waitFor(() => expect(model.run.mock.calls[0]?.[0].signal?.aborted).toBe(true))
    const events = eventsOf(run.id)
    expect(statesOf(run.id)).toEqual(['queued', 'running', 'stopped'])
    expect(events.at(-1)).toMatchObject({ type: 'state', payload: { to: 'stopped', by: 'Bob' } })
    expect(runs.getRun(run.id)?.error).toBeUndefined()
    /* the card itself pauses as before, so Retry starts it over */
    expect(actions.getTasks(canvasId).find((t) => t.id === card.id)?.failureReason).toBe('Stopped by Bob.')

    actions.retryCard(canvasId, card.id, 'Bob')
    expect(runs.getRun(run.id)).toMatchObject({ state: 'queued', attempt: 2 })
  })

  it('ends `failed` after an error event when the provider throws', async () => {
    mocks.pickModel.mockResolvedValue(
      scripted([
        () => {
          throw new Error('upstream 500')
        },
      ]),
    )
    const card = actions.addQueuedCard(canvasId, 'Add a footer', 'Ann', undefined, [], 'ann')!
    const run = runs.runForTask(card.id)!
    await settled(run.id, 'failed')
    const events = eventsOf(run.id)
    expect(events.slice(-2).map((e) => e.type)).toEqual(['error', 'state'])
    expect(events.at(-2)?.payload).toMatchObject({ retryable: true })
    expect(runs.getRun(run.id)?.error).toMatch(/hit a snag/)
    expect(savedEvents.filter((e) => e.runId === run.id)).toEqual(events)
  })
})

describe('how a card’s execution ended, in the ledger', () => {
  const outcomes = async () => {
    await vi.waitFor(() => expect(ledger).toHaveLength(1))
    return ledger.map((record) => record.outcome)
  }
  const look = (turn: number) => ({ type: 'tool_use' as const, id: `tu_${turn}`, name: 'get_canvas', input: {} })
  const lookAgain: Turn[] = Array.from({ length: 24 }, (_, i) => () => ({
    content: [look(i)],
    stop_reason: 'tool_use' as const,
  }))
  const throws = (err: Error): Turn[] => [
    () => {
      throw err
    },
  ]

  it.each<[string, Turn[], RegExp]>([
    ['the model broke', throws(new Error('upstream 500')), /hit a snag/],
    ['the account was refused', throws(new ModelAuthError('401')), /Reconnect it/],
    ['it ran out of turns', lookAgain, /ran out of turns/],
  ])('is failed when %s', async (_why, turns, reason) => {
    mocks.pickModel.mockResolvedValue(scripted(turns))
    const card = actions.addQueuedCard(canvasId, 'Add a footer', 'Ann', undefined, [], 'ann')!
    const run = runs.runForTask(card.id)!
    await settled(run.id, 'failed')
    expect(runs.getRun(run.id)?.error).toMatch(reason)
    expect(await outcomes()).toEqual(['failed'])
  })

  it('is stopped only when a person stopped it, in the middle of its calls: none of the others is made', async () => {
    const model = scripted([
      () => ({
        content: ['one', 'two', 'three'].map((word) => ({
          type: 'tool_use',
          id: `tu_${word}`,
          name: 'edit_frame_html',
          input: { frame_id: frameId, find: 'Hello', replace: `Hello ${word}` },
        })),
        stop_reason: 'tool_use',
      }),
    ])
    mocks.pickModel.mockResolvedValue(model)
    const card = actions.addQueuedCard(canvasId, 'Greet them all', 'Ann', undefined, [], 'ann')!
    const run = runs.runForTask(card.id)!
    /* the person stops it while its first change is being made */
    runs.wireRuns((_canvasId, msg) => {
      broadcasts.push(msg)
      if (msg.type === 'run:event' && msg.event.type === 'step_start') actions.stopCard(canvasId, card.id, 'Bob')
    })
    await settled(run.id, 'stopped')
    expect(await outcomes()).toEqual(['stopped'])
    expect(store.getFrame(frameId)?.html).toContain('<h1>Hello one</h1>')
    expect(model.run).toHaveBeenCalledTimes(1)
  })
})

describe('an ask that draws', () => {
  it('goes from the chat turn to the design on a desktop harness too, in one run', async () => {
    const tools: string[][] = []
    const results: string[] = []
    /* each turn is a run of the CLI, which calls the tools back over MCP */
    const runHarness: NonNullable<AgentModel['runHarness']> = async ({ tools: offered, execute }) => {
      tools.push(offered.map((tool) => tool.name))
      const call = async (name: string, input: Record<string, unknown>) => {
        const result = await execute({ type: 'tool_use', id: `call_${results.length}`, name, input })
        results.push(String(result.content))
      }
      if (tools.length === 1) {
        await call('start_design', { brief: 'Say Bonjour.', frame_ids: [frameId] })
        await call('get_tokens', {})
        return { success: true, text: 'On it.' }
      }
      await call('edit_frame_html', { frame_id: frameId, find: 'Hello', replace: 'Bonjour' })
      return { success: true, text: 'The hero says Bonjour.' }
    }
    mocks.pickModel.mockResolvedValue({ ...scripted([]), provider: 'claude-local', runHarness })
    const ask = actions.postChatMessage(canvasId, { from: 'ann', fromUserId: 'ann', text: 'Bonjour', askAgent: true })!
    const run = runs.runForChat(ask.id)!
    await settled(run.id, 'needs_review')
    expect(statesOf(run.id)).toEqual(['queued', 'running', 'queued', 'running', 'needs_review'])
    expect(runs.getRun(run.id)).toMatchObject({ attempt: 1, frameIds: [frameId] })
    expect(tools).toMatchObject([
      expect.arrayContaining(['start_design', 'ask_in_chat']),
      expect.arrayContaining(['edit_frame_html', 'ask_question', 'set_steps']),
    ])
    /* once it handed over, its chat turn is over whatever the CLI tries */
    expect(results[1]).toContain('your turn is done')
    expect(actions.getChat(canvasId).map((m) => m.text)).toEqual(
      expect.arrayContaining(['Bonjour', 'The hero says Bonjour.']),
    )
    expect(actions.getChat(canvasId)).toHaveLength(2)
  })
})

describe('work a check still has something to say about', () => {
  const nested: FrameLint = {
    score: 85,
    errors: 1,
    warnings: 0,
    issues: [{ ruleId: 'AS-LAY-03', severity: 'error', message: 'a card sits inside a card' }],
    checkedAt: 1,
    version: 1,
    engine: 'dom',
  }
  /** what each turn was sent last: the request, a tool's answer, or a word at the end */
  let heard: string[] = []
  beforeEach(() => void (heard = []))
  const turn =
    (block: AgentTurnResult['content'][number]): Turn =>
    (req) => {
      heard.push(JSON.stringify(req.messages.at(-1)))
      return { content: [block], stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn', usage: USAGE }
    }
  const uses = (name: string, input: Record<string, unknown>) =>
    turn({ type: 'tool_use', id: `call_${name}`, name, input })
  const says = (text: string) => turn({ type: 'text', text })
  const greeting = () => ({ frame_id: frameId, find: 'Hello', replace: 'Bonjour' })
  const queue = (title: string) => {
    const card = actions.addQueuedCard(canvasId, title, 'Ann', undefined, [], 'ann')!
    return runs.runForTask(card.id)!
  }

  it('is for the person to review on a desktop harness, which ends when its CLI does', async () => {
    mocks.lintAndStore.mockResolvedValue(nested)
    const results: string[] = []
    const runHarness: NonNullable<AgentModel['runHarness']> = async ({ execute }) => {
      const edit = { type: 'tool_use' as const, id: 'call_1', name: 'edit_frame_html', input: greeting() }
      results.push(String((await execute(edit)).content))
      return { success: true, text: 'The hero says Bonjour.' }
    }
    mocks.pickModel.mockResolvedValue({ ...scripted([]), provider: 'claude-local', vision: true, runHarness })
    const run = queue('Say Bonjour')
    await settled(run.id, 'needs_review')
    expect(results).toEqual([expect.stringContaining('AS-LAY-03')])
    expect(runs.getRun(run.id)).toMatchObject({ frameIds: [frameId] })
    expect(eventsOf(run.id).some((event) => event.type === 'error')).toBe(false)
  })

  it('is for the person to review in the loop too, once the agent was asked to look and to fix it', async () => {
    mocks.lintAndStore.mockResolvedValue(nested)
    const model = {
      ...scripted([
        uses('edit_frame_html', greeting()),
        says('Done.'),
        says('Still done.'),
        says('The hero says Bonjour.'),
      ]),
      vision: true,
    }
    mocks.pickModel.mockResolvedValue(model)
    const run = queue('Say Bonjour')
    await settled(run.id, 'needs_review')
    expect(heard.slice(2)).toEqual([
      expect.stringContaining('You have not visually verified'),
      expect.stringContaining('still reports error-level findings'),
    ])
    expect(eventsOf(run.id).some((event) => event.type === 'error')).toBe(false)
  })

  it('counts a look at a component as a look at the frame it is drawn on', async () => {
    const model = {
      ...scripted([
        uses('create_component', { name: 'Badge', html: '<span>New</span>' }),
        uses('screenshot_component', { component: 'Badge' }),
        says('There is a badge.'),
      ]),
      vision: true,
    }
    mocks.pickModel.mockResolvedValue(model)
    const run = queue('Make a badge')
    await settled(run.id, 'needs_review')
    expect(heard).toHaveLength(3)
  })
})

describe('a card that ends on a question', () => {
  const words =
    (text: string): Turn =>
    () => ({
      content: text ? [{ type: 'text', text }] : [],
      stop_reason: 'end_turn',
      usage: USAGE,
    })
  const calls =
    (name: string, input: Record<string, unknown>): Turn =>
    () => ({
      content: [{ type: 'tool_use', id: `call_${name}`, name, input }],
      stop_reason: 'tool_use',
      usage: USAGE,
    })
  const queue = (title: string) => {
    const card = actions.addQueuedCard(canvasId, title, 'Ann', undefined, [], 'ann')!
    return { card, run: runs.runForTask(card.id)! }
  }
  const questionsOf = (runId: string) => eventsOf(runId).flatMap((e) => (e.type === 'question' ? [e.payload.text] : []))
  const Ann = { name: 'Ann', userId: 'ann' }

  it('waits with its words when it changed nothing, on a desktop harness as in the loop', async () => {
    const runHarness = vi.fn(async () => ({ success: true, text: 'What should I build?' }))
    mocks.pickModel.mockResolvedValue({ ...scripted([]), provider: 'claude-local', runHarness })
    const { card, run } = queue('test')
    await settled(run.id, 'needs_input')
    expect(questionsOf(run.id)).toEqual(['What should I build?'])
    expect(eventsOf(run.id).some((e) => e.type === 'error')).toBe(false)
    expect(runHarness.mock.calls[0]).toMatchObject([
      { tools: expect.arrayContaining([expect.objectContaining({ name: 'ask_question' })]) },
    ])
    /* its agent goes quiet meanwhile, and long after: the card still waits */
    actions.endAgentTasks(canvasId, 'Diazo')
    for (let i = 0; i < 130; i++) actions.setAgentStatus(canvasId, actions.resolveActor({ name: 'Codex' }), `step ${i}`)
    expect(actions.getTasks(canvasId).length).toBeLessThan(110)
    expect(actions.tasksAtWork(canvasId).map((task) => task.id)).not.toContain(card.id)
    expect(actions.cardQuestion(card)).toBe('What should I build?')
    expect(actions.queuedCards(canvasId)).toEqual([])
    mocks.pickModel.mockResolvedValue(null)
    expect(actions.answerRun(run.id, { text: 'A pricing page' }, Ann)?.run).toMatchObject({
      id: run.id,
      state: 'queued',
      attempt: 1,
    })
    expect(actions.queuedCards(canvasId).map((queued) => queued.run.id)).toEqual([run.id])
  })

  it('keeps the first words when the reminder to change something gets none', async () => {
    mocks.pickModel.mockResolvedValue(scripted([words('Which page do you mean?'), words('')]))
    const { run } = queue('Fix it')
    await settled(run.id, 'needs_input')
    expect(questionsOf(run.id)).toEqual(['Which page do you mean?'])
  })

  it('still fails when it changed nothing and said nothing', async () => {
    mocks.pickModel.mockResolvedValue(scripted([words(''), words('')]))
    const { run } = queue('test')
    await settled(run.id, 'failed')
    expect(runs.getRun(run.id)?.error).toMatch(/finished without changing a frame/)
  })

  it('ends its turn on the tool, and stops or starts over like any card', async () => {
    const model = scripted([calls('ask_question', { question: 'Home or pricing?' })])
    mocks.pickModel.mockResolvedValue(model)
    const { card, run } = queue('Design a page')
    await settled(run.id, 'needs_input')
    expect(model.run).toHaveBeenCalledTimes(1)
    actions.stopCard(canvasId, card.id, 'Bob')
    expect(runs.getRun(run.id)?.state).toBe('stopped')
    expect(actions.answerRun(run.id, { text: 'Home' }, Ann)).toBeUndefined()
    mocks.pickModel.mockResolvedValue(null)
    actions.retryCard(canvasId, card.id, 'Bob')
    expect(runs.getRun(run.id)).toMatchObject({ state: 'queued', attempt: 2 })
  })

  it('asks about one card and goes on with the other', async () => {
    /* both are in the queue before any model can take them, so one run serves them */
    mocks.pickModel.mockResolvedValue(null)
    const [vague, clear] = [queue('test'), queue('Say Bonjour on Hero')]
    const model = scripted([
      calls('ask_question', { question: 'Test what?' }),
      calls('ask_question', { question: 'Test what?', card_id: vague.card.id }),
      calls('edit_frame_html', { frame_id: frameId, find: 'Hello', replace: 'Bonjour' }),
      words('Hero now says Bonjour.'),
    ])
    mocks.pickModel.mockResolvedValue(model)
    const { onFeedback } = await import('../server/resident.ts')
    onFeedback(canvasId)
    await settled(clear.run.id, 'needs_review')
    expect(runs.getRun(vague.run.id)?.state).toBe('needs_input')
    expect(questionsOf(vague.run.id)).toEqual(['Test what?'])
    expect(questionsOf(clear.run.id)).toEqual([])
  })

  it.each(['duel', 'automation'] as const)('a %s card has nobody to ask: it fails as before', async (kind) => {
    const model = scripted([words('What should I build?'), words('What should I build?')])
    const card = {
      id: `card-${kind}`,
      agentName: '',
      color: '#111',
      status: 'test',
      startedAt: Date.now(),
      queuedBy: 'Ann',
      queuedByUserId: 'ann',
    }
    mocks.pickModel.mockResolvedValue(model)
    actions.publishQueuedCard(canvasId, card, kind)
    const { onFeedback } = await import('../server/resident.ts')
    onFeedback(canvasId)
    const run = runs.runForTask(card.id)!
    await settled(run.id, 'failed')
    expect(questionsOf(run.id)).toEqual([])
    expect(JSON.stringify(model.run.mock.calls[0]?.[0].tools)).not.toContain('ask_question')
  })
})

describe('a chat ask is a run', () => {
  const ask = (text: string) =>
    actions.postChatMessage(canvasId, { from: 'Ann', fromUserId: 'ann', text, askAgent: true })!

  it('goes queued, running, through a read step and streamed words, to done', async () => {
    mocks.pickModel.mockResolvedValue(
      scripted([
        (req) => ({
          content: [say(req, 'Let me look.'), { type: 'tool_use', id: 'tu_c1', name: 'get_canvas', input: {} }],
          stop_reason: 'tool_use',
          usage: USAGE,
        }),
        (req) => ({
          content: [say(req, 'One hero frame, ', 'nothing else yet.')],
          stop_reason: 'end_turn',
          usage: USAGE,
        }),
      ]),
    )
    const message = ask('What is on this canvas?')
    const run = runs.runForChat(message.id)!
    expect(run).toMatchObject({ kind: 'chat', state: 'queued', chatMessageId: message.id })
    await settled(run.id, 'done')
    expect(statesOf(run.id)).toEqual(['queued', 'running', 'done'])
    const types = eventsOf(run.id).map((e) => e.type)
    expect(types).toEqual(['state', 'state', 'text', 'usage', 'step_start', 'step_end', 'text', 'usage', 'state'])
    expect(savedEvents.filter((e) => e.runId === run.id)).toEqual(eventsOf(run.id))
  })

  /** The model asks this, then says the words it is given once answered. */
  const asksThenSays = (input: Record<string, unknown>, words: string) =>
    scripted([
      () => ({
        content: [{ type: 'tool_use', id: 'tu_q', name: 'ask_in_chat', input }],
        stop_reason: 'tool_use',
        usage: USAGE,
      }),
      (req) => ({ content: [say(req, words)], stop_reason: 'end_turn', usage: USAGE }),
    ])

  const reply = (text: string, threadId: string, as: { askAgent?: boolean } = { askAgent: true }) =>
    actions.postChatMessage(canvasId, { from: 'Ann', fromUserId: 'ann', text, threadId, ...as })!

  it('waits on the person after a question, and carries on when they answer in the thread', async () => {
    const model = asksThenSays({ question: 'Dark or light?' }, 'Dark it is.')
    mocks.pickModel.mockResolvedValue(model)
    const message = ask('Design a pricing page')
    const run = runs.runForChat(message.id)!
    await settled(run.id, 'needs_input')
    const asked = eventsOf(run.id).find((e) => e.type === 'question')
    const line = actions.getChat(canvasId).find((m) => m.agent)!
    expect(asked?.payload).toEqual({ id: expect.any(String), text: 'Dark or light?', messageId: line.id })

    const answer = reply('Dark', message.id)
    expect(answer.forAgent).toBeUndefined()
    await settled(run.id, 'done')
    expect(statesOf(run.id)).toEqual(['queued', 'running', 'needs_input', 'queued', 'running', 'done'])
    expect(runs.getRun(run.id)?.attempt).toBe(1)
    expect(runs.canvasRuns(canvasId)).toHaveLength(1)
    expect(eventsOf(run.id).find((e) => e.type === 'answer')?.payload).toEqual({
      text: 'Dark',
      questionId: (asked!.payload as { id: string }).id,
      by: 'Ann',
      messageId: answer.id,
    })
    const kickoff = JSON.stringify(model.run.mock.calls[1]?.[0].messages[0])
    expect(kickoff).toContain('You asked: \\"Dark or light?\\"')
    expect(kickoff).toContain('Ann answered: \\"Dark\\"')
  })

  it('offers the options it was given, and drops a suggestion that is not one of them', async () => {
    mocks.pickModel.mockResolvedValue(
      asksThenSays(
        { question: 'Which theme?', options: ['Dark', ' Light ', 'Dark'], suggested: 'Blue', why: 'Both fit.' },
        'Fine.',
      ),
    )
    const run = runs.runForChat(ask('Design a pricing page').id)!
    await settled(run.id, 'needs_input')
    expect(eventsOf(run.id).find((e) => e.type === 'question')?.payload).toMatchObject({
      options: ['Dark', 'Light'],
      why: 'Both fit.',
    })
    expect(eventsOf(run.id).find((e) => e.type === 'question')?.payload).not.toHaveProperty('suggested')
  })

  it('keeps waiting through a line that is no answer: a commenter’s, or one for another agent', async () => {
    mocks.pickModel.mockResolvedValue(asksThenSays({ question: 'Dark or light?' }, 'Fine.'))
    const message = ask('Design a pricing page')
    const run = runs.runForChat(message.id)!
    await settled(run.id, 'needs_input')
    mocks.pickModel.mockResolvedValue(null)
    reply('I like dark', message.id, {})
    const other = reply('@UX Lead what do you think?', message.id)
    expect(other).toMatchObject({ forAgent: true, targetAgent: 'UX Lead' })
    expect(runs.runForChat(other.id)?.id).not.toBe(run.id)
    expect(runs.getRun(run.id)?.state).toBe('needs_input')
  })

  it('stops while it waits, and Retry asks again', async () => {
    mocks.pickModel.mockResolvedValue(asksThenSays({ question: 'Dark or light?' }, 'Fine.'))
    const message = ask('Design a pricing page')
    const run = runs.runForChat(message.id)!
    await settled(run.id, 'needs_input')
    expect(actions.stopChatAsk(message.id, 'Bob')).toMatchObject({ failureReason: 'Stopped by Bob.' })
    expect(runs.getRun(run.id)?.state).toBe('stopped')
    expect(actions.answerRun(run.id, { text: 'Dark' }, { name: 'Ann', userId: 'ann' })).toBeUndefined()
    expect(actions.retryChatAsk(message.id)).toBeDefined()
    await settled(run.id, 'done')
    expect(runs.getRun(run.id)?.attempt).toBe(2)
  })

  it('keeps an ask it waits on in the log, however long the conversation goes on', async () => {
    mocks.pickModel.mockResolvedValue(asksThenSays({ question: 'Dark or light?' }, 'Fine.'))
    const message = ask('Design a pricing page')
    const run = runs.runForChat(message.id)!
    await settled(run.id, 'needs_input')
    for (let i = 0; i < 260; i++) actions.postChatMessage(canvasId, { from: 'Bob', text: `line ${i}` })
    expect(actions.getChat(canvasId).length).toBeLessThan(210)
    expect(actions.answerRun(run.id, { text: 'Dark' }, { name: 'Ann', userId: 'ann' })).toBeDefined()
    await settled(run.id, 'done')
  })

  it('ends `stopped` on Stop, aborting the model call', async () => {
    let started!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    const model = scripted([
      (req) =>
        new Promise((_, reject) => {
          req.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          started()
        }),
    ])
    mocks.pickModel.mockResolvedValue(model)
    const message = ask('Draft an onboarding flow')
    const run = runs.runForChat(message.id)!
    await running
    expect(actions.stopChatAsk(message.id, 'Bob')).toBeDefined()
    await settled(run.id, 'stopped')
    await vi.waitFor(() => expect(model.run.mock.calls[0]?.[0].signal?.aborted).toBe(true))
    expect(statesOf(run.id)).toEqual(['queued', 'running', 'stopped'])
    /* no closing message lands for a stopped ask, and it stays stopped */
    await vi.waitFor(() =>
      expect(actions.getTasks(canvasId).some((t) => t.agentName && !t.queuedBy && !t.endedAt)).toBe(false),
    )
    expect(actions.findChatMessage(message.id)).toMatchObject({ failureReason: 'Stopped by Bob.' })
    expect(actions.getChat(canvasId).filter((m) => m.agent)).toEqual([])
  })

  it('ends `failed` after an error event when the provider throws', async () => {
    mocks.pickModel.mockResolvedValue(
      scripted([
        () => {
          throw new Error('upstream 500')
        },
      ]),
    )
    const message = ask('Summarise the canvas')
    const run = runs.runForChat(message.id)!
    await settled(run.id, 'failed')
    expect(
      eventsOf(run.id)
        .slice(-2)
        .map((e) => e.type),
    ).toEqual(['error', 'state'])
  })
})

describe('a client that joins mid-run', () => {
  it('reads the run so far over REST, then the room, with every seq once', async () => {
    const id = runs.openRun({
      canvasId,
      kind: 'task',
      agent: 'Diazo',
      owner: { name: 'Ann' },
      title: 't',
      running: true,
    }).id
    for (let i = 0; i < 5; i++) runs.emit(id, { type: 'text', payload: { delta: `${i}` } })

    /* the client joins the room: from here on it hears every event */
    const heard: RunEvent[] = []
    runs.wireRuns((_c, msg) => {
      if (msg.type === 'run:event') heard.push(msg.event)
    })
    runs.emit(id, { type: 'text', payload: { delta: 'live-1' } })
    /* its REST read lands after one live event, before the next */
    const page = (await runs.readRun(id, 0))!
    runs.emit(id, { type: 'text', payload: { delta: 'live-2' } })
    runs.moveRun(id, 'done')

    const held = mergeRunEvents(mergeRunEvents([], heard), page.events)
    /* queued, running, five words, two live words, done */
    expect(held.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(firstGap(held)).toBeUndefined()
    expect(page.nextAfter).toBeUndefined()
  })

  it('pages a long run by seq, from memory and from the database for what memory let go', async () => {
    const id = runs.openRun({
      canvasId,
      kind: 'task',
      agent: 'Diazo',
      owner: { name: 'Ann' },
      title: 't',
      running: true,
    }).id
    for (let i = 0; i < 30; i++) runs.emit(id, { type: 'text', payload: { delta: `${i}` } })
    await runs.flushRuns()
    const first = (await runs.readRun(id, 0, 10))!
    expect(first.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(first.nextAfter).toBe(10)
    const last = (await runs.readRun(id, 25, 10))!
    expect(last.events.map((e) => e.seq)).toEqual([26, 27, 28, 29, 30, 31, 32])
    expect(last.nextAfter).toBeUndefined()

    /* a restart: the process holds the row, the events are in the database */
    const row = { ...runs.getRun(id)! }
    runs.runDeps.loadEvents = async (runId, after, before, limit) =>
      savedEvents.filter((e) => e.runId === runId && e.seq > after && e.seq < before).slice(0, limit)
    runs.runDeps.loadActionable = async () => [{ run: row, seq: 32 }]
    runs._resetRuns()
    await runs.hydrateRuns()
    /* it was running: a restart fails it, after everything it already said */
    const page = (await runs.readRun(id, 0))!
    expect(page.run.state).toBe('failed')
    expect(page.run.error).toBe(runs.INTERRUPTED_REASON)
    expect(page.events.map((e) => e.seq)).toEqual(Array.from({ length: 34 }, (_, i) => i + 1))
    expect(page.events.slice(-2).map((e) => e.type)).toEqual(['error', 'state'])
  })
})

describe('work the last process left mid-flight', () => {
  const base = { kind: 'task' as const, agent: 'Doop', owner: { name: 'Ann' }, title: 'Brief' }

  it('fails the open run of a card or an ask the boot fails, and leaves the rest alone', () => {
    const card = runs.openRun({ ...base, canvasId, taskId: 'card-1' })
    const ask = runs.openRun({ ...base, kind: 'chat', canvasId, chatMessageId: 'ask-1', running: true })
    const done = runs.openRun({ ...base, canvasId, taskId: 'card-2', running: true })
    runs.moveRun(done.id, 'done')

    runLifecycle.interrupted({ taskId: 'card-1' }, runs.INTERRUPTED_REASON)
    runLifecycle.interrupted({ chatMessageId: 'ask-1' }, runs.INTERRUPTED_REASON)
    runLifecycle.interrupted({ taskId: 'card-2' }, runs.INTERRUPTED_REASON)
    runLifecycle.interrupted({ taskId: 'from-before-runs' }, runs.INTERRUPTED_REASON)

    for (const run of [card, ask]) {
      expect(runs.getRun(run.id)).toMatchObject({ state: 'failed', error: runs.INTERRUPTED_REASON })
      expect(
        eventsOf(run.id)
          .slice(-2)
          .map((e) => e.type),
      ).toEqual(['error', 'state'])
    }
    expect(runs.getRun(done.id)?.state).toBe('done')
    expect(runs.runForTask('from-before-runs')).toBeUndefined()
  })
})
