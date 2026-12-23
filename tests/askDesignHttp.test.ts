import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Client, startServer, until, type Server } from './harness.ts'
import { createFrame, editFrame, isChatTurn, RUN_ENV, RunBoard, startDesign, statesOf } from './runRig.ts'
import { StubModel, type StubReply, type StubTurn } from './stubModel.ts'
import type { Run } from '../shared/runs.ts'
import type { ChatMessage, Frame } from '../shared/types.ts'

/**
 * An ask that draws, on the REAL server (docs/runs.md, An ask that draws): the
 * chat turn answers in words or hands the ask to the design loop, which goes
 * on in the same run. A stub model (./stubModel.ts) plays both turns.
 */

let server: Server
let owner: Client
let stub: StubModel
let board: RunBoard
let hero: Frame

beforeAll(async () => {
  stub = await StubModel.start()
  server = await startServer(RUN_ENV)
  owner = await new Client(server).signUp('ask-design-owner@test.dev', 'Owner')
  await stub.connect(owner)
}, 70_000)

afterAll(async () => {
  server?.stop()
  await stub?.stop()
})

beforeEach(async () => {
  board = await RunBoard.open(owner, 'An ask that draws')
  hero = await board.addFrame('Hero')
  stub.turns.length = 0
})

const DARKER = startDesign('Make the hero darker, keep its words.')
/* its words turn light with it: dark on dark is a page the agent is asked to fix */
const darken = () => editFrame(hero.id, 'margin:0', 'margin:0;background:#111;color:#fff')

/** Hands every ask over at once, and draws with `design`. */
const draws = (design: (turn: StubTurn) => StubReply | Promise<StubReply>) =>
  stub.says((turn) => (isChatTurn(turn) ? { calls: [DARKER] } : design(turn)))

const chatTurns = () => stub.turns.filter(isChatTurn)
const designTurns = () => stub.turns.filter((turn) => !isChatTurn(turn))
const lines = async () => (await board.chat()).map((m) => `${m.from}: ${m.text}`)
/** Someone on the canvas through its link, with a model of their own. */
async function linkGuest(name: string, linkAccess: 'comment' | 'edit'): Promise<Client> {
  await owner.patch(`/api/canvases/${board.canvasId}`, { linkAccess })
  const client = await new Client(server).signUp(`ask-design-${name.toLowerCase()}@test.dev`, name)
  await stub.connect(client)
  return client
}

describe('what an ask ends on', () => {
  it('gives words to a question, and draws nothing', async () => {
    stub.says(() => ({ text: 'The hero says Hero.' }))
    const run = await board.runOf(await board.ask('What does the hero say?'), 'done')
    expect(await lines()).toEqual(['Owner: What does the hero say?', 'Diazo: The hero says Hero.'])
    expect(run.frameIds).toEqual([])
    expect(await board.versions(hero.id)).toHaveLength(0)
    expect(designTurns()).toHaveLength(0)
  })

  it('draws a clear change at once, in the same run and attempt, and waits for its review', async () => {
    draws((turn) => (turn.since.length === 0 ? { calls: [darken()] } : { text: 'The hero is dark now.' }))
    const ask = await board.ask('Make it darker', undefined, { frames: [hero.id] })
    const run = await board.runOf(ask, 'needs_review')

    expect(await board.runs()).toHaveLength(1)
    expect(run).toMatchObject({ kind: 'chat', attempt: 1, chatMessageId: ask.id, threadId: ask.id })
    expect(run.frameIds).toEqual([hero.id])
    expect((await board.review(run.id)).frames).toMatchObject([
      { frameId: hero.id, change: 'changed', decision: 'pending' },
    ])
    expect((await board.frame(hero.id))?.html).toContain('background:#111')
    const { events } = await board.run(run.id)
    expect(statesOf(events)).toEqual(['queued', 'running', 'queued', 'running', 'needs_review'])
    /* one chat turn, which looked at nothing; the design run got the brief,
       the person's words and what they pointed at */
    expect(chatTurns()).toHaveLength(1)
    const [design] = designTurns()
    expect(design?.kickoff).toContain('Make the hero darker, keep its words.')
    expect(design?.kickoff).toContain('Owner: "Make it darker"')
    expect(design?.kickoff).toContain(`frame ${hero.id} ("Hero", 800×600`)
    /* the closing words are the agent's line, posted once */
    expect(await lines()).toEqual(['Owner: Make it darker', 'Diazo: The hero is dark now.'])
  })

  it('stays on the connection and the effort the ask was sent with', async () => {
    const other = await StubModel.start()
    try {
      await other.connect(owner, { name: 'Other model', efforts: ['low', 'medium', 'high'] })
      const { runners } = (await (await owner.get('/api/agent-runners')).json()) as {
        runners: { provider: string; name: string }[]
      }
      const provider = runners.find((runner) => runner.name === 'Other model')?.provider
      other.says((turn) =>
        isChatTurn(turn)
          ? { calls: [DARKER] }
          : turn.since.length === 0
            ? { calls: [darken()] }
            : { text: 'The hero is dark now.' },
      )
      const res = await owner.post(`/api/canvases/${board.canvasId}/chat`, {
        text: 'Make it darker',
        runner: { provider, model: 'stub-1', effort: 'high' },
      })
      const run = await board.runOf((await res.json()) as ChatMessage, 'needs_review')
      expect(run).toMatchObject({ provider, effort: 'high' })
      expect(other.turns.map((turn) => turn.effort)).toEqual(['high', 'high', 'high'])
      expect(stub.turns).toHaveLength(0)
    } finally {
      await other.stop()
    }
  })

  it('queues the cards of a plan on its thread, where the runs list finds them', async () => {
    const plan = {
      summary: 'Two screens',
      screens: ['Pricing', 'FAQ'].map((name) => ({ name, width: 800, height: 600, outline: name })),
    }
    stub.says((turn) =>
      isChatTurn(turn)
        ? { calls: [{ name: 'propose_plan', args: plan }] }
        : turn.since.length === 0
          ? { calls: [createFrame('A screen')] }
          : { text: 'Done.' },
    )
    const ask = await board.ask('Design the pricing flow')
    await board.runOf(ask, 'needs_input')
    const proposed = (await board.chat()).find((m) => m.plan)
    expect((await owner.post(`/api/chat/${proposed?.id}/launch`)).status).toBe(200)
    const cards = await until(async () => {
      const found = (await board.runs()).filter((run) => run.kind === 'task')
      return found.length === 2 && found.every((run) => run.state === 'needs_review') && found
    }, 'both screens to be drawn')
    expect(cards.map((run) => run.threadId)).toEqual([ask.id, ask.id])
    await board.ask('Something else')
    const listed = (await (await owner.get(`/api/canvases/${board.canvasId}/run-list?thread=${ask.id}`)).json()) as {
      runs: Run[]
    }
    expect(listed.runs.map((run) => run.id).sort()).toEqual(
      [...cards.map((run) => run.id), (await board.runOf(ask, 'done')).id].sort(),
    )
  })
})

describe('who may have it drawn', () => {
  it('takes no ask from a viewer or a commenter', async () => {
    const guest = await linkGuest('Guest', 'comment')
    const theirs = board.as(guest)
    expect((await theirs.say('@Diazo make it darker')).status).toBe(403)
    /* a plain line is talk between people */
    expect(await theirs.ask('Darker would be nice')).not.toHaveProperty('forAgent')
    await owner.patch(`/api/canvases/${board.canvasId}`, { linkAccess: 'view' })
    expect((await theirs.say('Darker would be nice')).status).toBe(403)
    expect(await board.runs()).toEqual([])
    expect(stub.turns).toHaveLength(0)
  })

  it.each([
    ['in the chat turn', 'chat'],
    ['once the design started', 'design'],
  ])('refuses an editor who lost the right %s', async (_, stage) => {
    const guest = await linkGuest(`Editor-${stage}`, 'edit')
    const demote = () => owner.patch(`/api/canvases/${board.canvasId}`, { linkAccess: 'comment' })
    stub.says(async (turn) => {
      if (!isChatTurn(turn)) return { calls: [{ name: 'ask_question', args: { question: 'Black or navy?' } }] }
      if (stage === 'chat') await demote()
      return turn.since.length === 0 ? { calls: [DARKER] } : { text: 'You cannot edit it.' }
    })
    const ask = await board.as(guest).ask('Make it darker')
    if (stage === 'chat') {
      await board.runOf(ask, 'done')
      expect(designTurns()).toHaveLength(0)
    } else {
      await board.runOf(ask, 'needs_input')
      await demote()
      stub.turns.length = 0
      /* the owner's answer sends it back to the design, which is still the
         guest's ask */
      await board.say('Navy', ask.id)
      const reason = `Editor-${stage} cannot edit this canvas, so nothing was drawn.`
      expect(await board.runOf(ask, 'failed')).toMatchObject({ error: reason })
      expect((await board.chat()).at(-1)).toMatchObject({ agent: true, text: reason })
      expect(stub.turns).toHaveLength(0)
    }
    expect((await board.frame(hero.id))?.html).toBe(hero.html)
  })
})
