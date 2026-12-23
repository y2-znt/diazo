import { describe, expect, it } from 'vitest'
import {
  askBlocks,
  askSections,
  askThreads,
  leadRun,
  runsOfThread,
  threadToOpen,
  waitingAsk,
} from '../src/lib/askThreads'
import type { Run } from '../shared/runs'
import type { ChatMessage } from '../shared/types'
import { aPlan, aRun, asked, said, told } from './askRows'

/* The canvas chat as conversations: which one opens, which answer belongs to
   which ask, and where in them a run is told. */

const thread = (...lines: ChatMessage[]) => askThreads([...lines].reverse())[0]!

describe('the conversations of a chat', () => {
  it('puts the last one to speak first, its lines oldest first, under its first words', () => {
    const chat = [
      told('a2', 'Sure.', 5),
      said('q2', 'And the footer?', 4),
      said('r1', 'Yes, tighter', 3, { threadId: 'q1' }),
      told('a1', 'Tighter?', 2),
      said('q1', 'The hero is loose', 1),
    ]
    const threads = askThreads(chat)
    expect(threads.map(({ id, title, at }) => [id, title, at])).toEqual([
      ['q1', 'The hero is loose', 5],
      ['q2', 'And the footer?', 4],
    ])
    expect(threads[0]!.lines.map(({ id }) => id)).toEqual(['q1', 'a1', 'r1', 'a2'])
  })

  it('still names one whose first line left the log', () => {
    const chat = [said('r1', 'Go on', 9, { threadId: 'gone' }), told('a1', 'Shall I?', 8, { threadId: 'gone' })]
    expect(askThreads(chat)).toMatchObject([{ id: 'gone', title: 'Go on' }])
  })

  it('counts the cards its plan queued as its own work', () => {
    const one = thread(asked('q1', 'Design it', 1), told('a1', 'A plan', 2, { plan: aPlan() }))
    const runs = [
      aRun('done', { id: 'ask' }),
      aRun('running', {
        id: 'card',
        kind: 'task',
        chatMessageId: undefined,
        taskId: 't',
        threadId: 'q1',
      } as Partial<Run>),
      aRun('running', { id: 'other', chatMessageId: 'elsewhere' }),
    ]
    expect(runsOfThread(runs, one).map(({ id }) => id)).toEqual(['ask', 'card'])
  })
})

describe('the conversation Ask opens on', () => {
  const HOUR = 3_600_000
  const old = said('q1', 'Long ago', 1)
  const older = said('q0', 'Longer ago', 0)

  it('is the last one spoken in within the hour', () => {
    const threads = askThreads([old, older])
    expect(threadToOpen(threads, [], HOUR - 1)?.id).toBe('q1')
    expect(threadToOpen(threads, [], 2 * HOUR)).toBeUndefined()
  })

  it('is one whose work is still open, however old', () => {
    const threads = askThreads([old, older])
    const waits = aRun('needs_review', { chatMessageId: 'q0', frameIds: ['f'] })
    expect(threadToOpen(threads, [waits], 9 * HOUR)?.id).toBe('q0')
    expect(threadToOpen(threads, [{ ...waits, state: 'done' }], 9 * HOUR)).toBeUndefined()
  })
})

describe('the answer to each ask', () => {
  const shape = (...lines: ChatMessage[]) =>
    askSections(lines).map(({ asks, lines: own }) => [
      asks.map(({ id }) => id).join('+'),
      own.map(({ id }) => id).join('+'),
    ])

  it('stays under its own ask when a second one came while the agent worked', () => {
    const lines = [
      asked('q1', 'The hero', 1, { claimedAt: 2, answeredAt: 5 }),
      asked('r1', 'And the footer', 3, { threadId: 'q1', claimedAt: 6, answeredAt: 9 }),
      told('a1', 'The hero is tighter.', 5),
      told('a2', 'So is the footer.', 9),
    ]
    expect(shape(...lines)).toEqual([
      ['q1', 'q1+a1'],
      ['r1', 'r1+a2'],
    ])
  })

  it('leaves what people say once all is over with the last ask', () => {
    const lines = [
      asked('q1', 'The hero', 1, { claimedAt: 1, answeredAt: 2 }),
      told('a1', 'Done.', 2),
      said('r1', 'Nice, thanks', 8, { threadId: 'q1' }),
    ]
    expect(shape(...lines)).toEqual([['q1', 'q1+a1+r1']])
  })

  it('has no ask for a room that talked among itself', () => {
    expect(shape(said('q1', 'Lunch?', 1), said('r1', 'Sure', 2, { threadId: 'q1' }))).toEqual([['', 'q1+r1']])
  })
})

describe('asks sent one after the other', () => {
  const first = { claimedAt: 2, answeredAt: 9 }
  const asks = (lines: ChatMessage[]) => askSections(lines).map((section) => section.asks.map(({ id }) => id).join('+'))
  const pair = (one: Partial<ChatMessage>, next: Partial<ChatMessage>) =>
    asks([
      asked('q1', 'On it', 1, first),
      asked('r1', 'The footer', 3, { threadId: 'q1', ...one }),
      asked('r2', 'And the nav', 4, { threadId: 'q1', ...next }),
    ])

  it('share the turn that answers them, from the moment they wait together', () => {
    expect(pair({}, {})).toEqual(['q1', 'r1+r2'])
    /* the room tells them one by one: taken, then answered */
    expect(pair({}, { claimedAt: 10 })).toEqual(['q1', 'r1+r2'])
    expect(pair({ claimedAt: 11 }, { claimedAt: 10 })).toEqual(['q1', 'r1+r2'])
    expect(pair({ claimedAt: 11, answeredAt: 20 }, { claimedAt: 10 })).toEqual(['q1', 'r1+r2'])
    expect(pair({ claimedAt: 11, answeredAt: 20 }, { claimedAt: 10, answeredAt: 21 })).toEqual(['q1', 'r1+r2'])
  })

  it('are told apart when the agent took them one after the other', () => {
    expect(pair({ claimedAt: 10, answeredAt: 20 }, { claimedAt: 21 })).toEqual(['q1', 'r1', 'r2'])
    /* the first failed, and was tried again after the second was done */
    expect(pair({ claimedAt: 30 }, { claimedAt: 10, answeredAt: 20 })).toEqual(['q1', 'r1', 'r2'])
  })

  it('are told apart when each is worked by itself', () => {
    const design = { brief: 'Draw it', frameIds: [] }
    expect(pair({ design }, {})).toEqual(['q1', 'r1', 'r2'])
    expect(pair({}, { design })).toEqual(['q1', 'r1', 'r2'])
    expect(pair({}, { from: 'Ben', fromUserId: 'ben' })).toEqual(['q1', 'r1', 'r2'])
    expect(pair({}, { runner: { provider: 'chatgpt', model: 'gpt-5' } })).toEqual(['q1', 'r1', 'r2'])
  })

  it('let the work that goes on speak for them', () => {
    const run = (id: string, state: Run['state']) => aRun(state, { id })
    expect(leadRun([run('a', 'stopped'), run('b', 'running')])?.id).toBe('b')
    expect(leadRun([run('a', 'done'), run('b', 'stopped')])?.id).toBe('b')
    expect(leadRun([run('a', 'running'), run('b', 'running')])?.id).toBe('a')
    expect(leadRun([])).toBeUndefined()
  })
})

describe('where a run is told', () => {
  const shape = (lines: ChatMessage[], run?: Run) =>
    askBlocks(askSections(lines)[0]!, run).map(({ agent, lines: own, tellsRun }) => [
      agent ? 'agent' : 'person',
      own.map(({ id }) => id).join('+'),
      tellsRun,
    ])

  it('has a turn of its own from the moment the ask is sent', () => {
    const lines = [asked('q1', 'The hero', 1)]
    expect(shape(lines)).toEqual([
      ['person', 'q1', false],
      ['agent', '', true],
    ])
    expect(shape(lines, aRun('running'))).toEqual(shape(lines))
  })

  it('goes with the words it ended on', () => {
    const lines = [asked('q1', 'The hero', 1, { answeredAt: 5 }), told('a1', 'Tighter.', 5)]
    expect(shape(lines, aRun('needs_review', { frameIds: ['f'], endedAt: 5 }))).toEqual([
      ['person', 'q1', false],
      ['agent', 'a1', true],
    ])
  })

  it('stays where the agent finished when somebody writes after it', () => {
    const lines = [
      asked('q1', 'The hero', 1, { answeredAt: 5 }),
      told('a1', 'Tighter.', 5),
      said('r1', 'Nice', 8, { threadId: 'q1', from: 'Ben', fromUserId: 'ben' }),
    ]
    const done = [
      ['person', 'q1', false],
      ['agent', 'a1', true],
      ['person', 'r1', false],
    ]
    expect(shape(lines, aRun('needs_review', { frameIds: ['f'] }))).toEqual(done)
    expect(shape(lines, aRun('done'))).toEqual(done)
  })

  it('follows what people write while it works', () => {
    const lines = [
      asked('q1', 'The hero', 1),
      told('a1', 'On it.', 2),
      said('r1', 'And the footer', 3, { threadId: 'q1', from: 'Ben', fromUserId: 'ben' }),
    ]
    expect(shape(lines, aRun('running'))).toEqual([
      ['person', 'q1', false],
      ['agent', 'a1', false],
      ['person', 'r1', false],
      ['agent', '', true],
    ])
  })

  it('comes before what the asker wrote next, when it ended without a word', () => {
    const lines = [asked('q1', 'The hero', 1, { failedAt: 4 }), said('r1', 'What happened?', 6, { threadId: 'q1' })]
    expect(shape(lines, aRun('failed', { endedAt: 4 }))).toEqual([
      ['person', 'q1', false],
      ['agent', '', true],
      ['person', 'r1', false],
    ])
  })

  it('still says so when the agent ended without another word', () => {
    const lines = [
      asked('q1', 'The hero', 1, { answeredAt: 5 }),
      told('a1', 'Which one?', 2),
      said('r1', 'The big one', 3, { threadId: 'q1' }),
    ]
    expect(shape(lines, aRun('done'))).toEqual([
      ['person', 'q1', false],
      ['agent', 'a1', false],
      ['person', 'r1', false],
      ['agent', '', true],
    ])
  })

  it('is told once for asks answered together', () => {
    const lines = [
      asked('q1', 'The hero', 1, { claimedAt: 3, answeredAt: 5 }),
      asked('r1', 'And the footer', 2, { threadId: 'q1', claimedAt: 3, answeredAt: 6 }),
      told('a1', 'Both are tighter.', 5),
    ]
    expect(shape(lines, aRun('done'))).toEqual([
      ['person', 'q1+r1', false],
      ['agent', 'a1', true],
    ])
  })
})

describe('the ask that waits on the person', () => {
  it('is the one of this conversation with a question or a plan open', () => {
    const one = thread(asked('q1', 'Design it', 1), told('a1', 'Which plan leads?', 2))
    expect(waitingAsk(one, [aRun('needs_input')])?.id).toBe('run_1')
    expect(waitingAsk(one, [aRun('running')])).toBeUndefined()
    expect(waitingAsk(one, [aRun('needs_input', { chatMessageId: 'elsewhere' })])).toBeUndefined()
    /* a card's question is answered on its plan, not by a line of the thread */
    const card = { ...aRun('needs_input', { threadId: 'q1', taskId: 't' }), chatMessageId: undefined } as unknown as Run
    expect(waitingAsk(one, [card])).toBeUndefined()
    expect(waitingAsk(undefined, [aRun('needs_input')])).toBeUndefined()
  })
})
