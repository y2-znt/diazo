import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Client, startServer, until, type Room, type Server } from './harness.ts'
import { editFrame, isChatTurn, RUN_ENV, RunBoard, startDesign } from './runRig.ts'
import { hang, StubModel, type StubReply, type StubTurn } from './stubModel.ts'
import { findBrowserPath } from '../server/screenshot.ts'
import type { Run, RunEvent, RunStepsPayload } from '../shared/runs.ts'
import type { Frame } from '../shared/types.ts'

/**
 * An ask while it draws, on the REAL server (docs/runs.md, An ask that draws
 * and Steps): it stops, retries, asks, and survives a killed process like a
 * card's run, going back to the stage it left; and it says where it is.
 */

/* people without a model of their own ask on the server's tier, a task at a
   time, so what an ask costs can be read back */
let env: Record<string, string>
let server: Server
let owner: Client
let stub: StubModel
let board: RunBoard
let hero: Frame

beforeAll(async () => {
  stub = await StubModel.start()
  env = { ...RUN_ENV, RESIDENT_TASK_LIMIT: '25', ...stub.tierEnv() }
  server = await startServer(env)
  owner = await new Client(server).signUp('ask-stages-owner@test.dev', 'Owner')
  await stub.connect(owner)
}, 70_000)

afterAll(async () => {
  server?.stop()
  await stub?.stop()
})

beforeEach(async () => {
  board = await RunBoard.open(owner, 'An ask at work')
  hero = await board.addFrame('Hero')
  stub.turns.length = 0
})

const DARKER = startDesign('Make the hero darker, keep its words.')
/* its words turn light with it: dark on dark is a page the agent is asked to fix */
const darken = () => editFrame(hero.id, 'margin:0', 'margin:0;background:#111;color:#fff')
const says = (steps: string[]) => ({ name: 'set_steps', args: { steps } })
const starts = (step: number) => ({ name: 'start_step', args: { step } })

/** Hands every ask over at once, and draws with `design`. */
const draws = (design: (turn: StubTurn) => StubReply | Promise<StubReply>) =>
  stub.says((turn) => (isChatTurn(turn) ? { calls: [DARKER] } : design(turn)))

const chatTurns = () => stub.turns.filter(isChatTurn)
const designTurns = () => stub.turns.filter((turn) => !isChatTurn(turn))
const stepsOf = (events: RunEvent[]) =>
  events.flatMap((e): RunStepsPayload[] => (e.type === 'steps' ? [e.payload] : []))
const lines = async () => (await board.chat()).map((m) => `${m.from}: ${m.text}`)
const used = async (client: Client) =>
  ((await (await client.get('/api/agent-allowance')).json()) as { used: number }).used

/** Kill the process mid-run and start the next one on the same database. */
async function restart(then: () => void) {
  /* what it said by then is in the database, not only in its memory */
  await new Promise((resolve) => setTimeout(resolve, 600))
  await server.crash()
  then()
  server = await startServer(env, server.dataDir)
}

/** What the room heard of one run: its steps, and its row each time it changed. */
const heard = (room: Room, runId: string) => ({
  steps: stepsOf(
    room.messages
      .flatMap((m) => (m.type === 'run:event' ? [m.event as RunEvent] : []))
      .filter((e) => e.runId === runId),
  ),
  progress: room.messages
    .flatMap((m) => (m.type === 'run' ? [m.run as Run] : []))
    .filter((run) => run.id === runId)
    .map((run) => run.progress?.index ?? 0),
})

describe('while it draws', () => {
  it('stops, and Retry goes back to the design, not to the chat turn', async () => {
    draws(hang)
    const ask = await board.ask('Make it darker')
    const run = await board.runOf(ask, 'running')
    await until(() => designTurns().length, 'the design to start')
    expect((await owner.post(`/api/chat/${ask.id}/stop`)).status).toBe(200)
    expect(await board.runOf(ask, 'stopped')).toMatchObject({ id: run.id })
    expect((await board.frame(hero.id))?.html).toBe(hero.html)

    stub.turns.length = 0
    draws((turn) => (turn.since.length === 0 ? { calls: [darken()] } : { text: 'Dark.' }))
    expect((await owner.post(`/api/chat/${ask.id}/retry`)).status).toBe(200)
    expect(await board.runOf(ask, 'needs_review')).toMatchObject({ id: run.id })
    expect(chatTurns()).toHaveLength(0)
    expect(await lines()).toEqual(['Owner: Make it darker', 'Diazo: Dark.'])
  })

  it('asks in the thread, and the reply there carries the same run on', async () => {
    const question = { question: 'Black or navy?', options: ['Black', 'Navy'], suggested: 'Navy' }
    draws((turn) => {
      if (!turn.kickoff.includes('Owner answered: "Navy"')) return { calls: [{ name: 'ask_question', args: question }] }
      return turn.since.length === 0 ? { calls: [darken()] } : { text: 'Navy it is.' }
    })
    const ask = await board.ask('Make it darker')
    const waiting = await board.runOf(ask, 'needs_input')
    const asked = (await board.chat()).at(-1)
    expect(asked).toMatchObject({ agent: true, text: 'Black or navy?', threadId: ask.id })
    const { events } = await board.run(waiting.id)
    expect(events.find((e) => e.type === 'question')?.payload).toMatchObject({
      text: 'Black or navy?',
      options: ['Black', 'Navy'],
      suggested: 'Navy',
      messageId: asked?.id,
    })

    await board.say('Navy', ask.id)
    expect(await board.runOf(ask, 'needs_review')).toMatchObject({ id: waiting.id, attempt: 1 })
    expect(await board.runs()).toHaveLength(1)
    expect(chatTurns()).toHaveLength(1)
    expect(await lines()).toEqual([
      'Owner: Make it darker',
      'Diazo: Black or navy?',
      'Owner: Navy',
      'Diazo: Navy it is.',
    ])
  })

  /* the server's tier sees images, so its frames are checked on a render */
  it.skipIf(!findBrowserPath())(
    'costs one task in all, with a question, a crash and a restart on the way',
    async () => {
      /* no model of their own: the server's tier works for them */
      const guest = await new Client(server).signUp('ask-stages-metered@test.dev', 'Metered')
      await owner.patch(`/api/canvases/${board.canvasId}`, { linkAccess: 'edit' })
      const theirs = board.as(guest)
      draws((turn) =>
        turn.kickoff.includes('answered: "Navy"')
          ? hang()
          : { calls: [{ name: 'ask_question', args: { question: 'Black or navy?' } }] },
      )
      const ask = await theirs.ask('Make it darker')
      const run = await board.runOf(ask, 'needs_input')
      expect(await used(guest)).toBe(1)
      await theirs.say('Navy', ask.id)
      await until(() => designTurns().length === 2, 'the design to go on')
      await restart(() =>
        draws((turn) =>
          turn.since.length === 0
            ? { calls: [darken()] }
            : turn.since.length < 3
              ? { calls: [{ name: 'screenshot_frame', args: { frame_id: hero.id } }] }
              : { text: 'Navy it is.' },
        ),
      )
      expect(await board.runOf(ask, 'needs_review')).toMatchObject({ id: run.id, attempt: 2 })
      expect(await used(guest)).toBe(1)
    },
    60_000,
  )
})

describe('the steps it says', () => {
  const STEPS = ['Read the hero', 'Darken it', 'Check it']

  it('reach the row, the events, REST and the room, one at a time', async () => {
    draws((turn) => {
      const at = turn.since.length
      if (at === 0) return { calls: [says(STEPS)] }
      if (at === 2) return { calls: [starts(2), darken()] }
      if (at === 5) return { calls: [starts(3), starts(3), says(['Another', 'Plan'])] }
      return { text: 'Dark.' }
    })
    const room = await owner.room(board.canvasId)
    const run = await board.runOf(await board.ask('Make it darker'), 'needs_review')
    const progress = { index: 3, total: 3, label: 'Check it' }
    expect(run.progress).toEqual(progress)
    const said = [1, 2, 3].map((current) => ({ steps: STEPS, current }))
    const { events, run: read } = await board.run(run.id)
    expect(stepsOf(events)).toEqual(said)
    expect(read.progress).toEqual(progress)
    const listed = (await (await owner.get(`/api/canvases/${board.canvasId}/run-list`)).json()) as { runs: Run[] }
    expect(listed.runs.find((r) => r.id === run.id)?.progress).toEqual(progress)
    await until(() => heard(room, run.id).steps.length === 3, 'the room to hear every step')
    expect(heard(room, run.id).steps).toEqual(said)
    expect([...new Set(heard(room, run.id).progress)]).toEqual([0, 1, 2, 3])
    /* they are where the work stands, not work of their own */
    expect(events.flatMap((e) => (e.type === 'step_start' ? [e.payload.tool] : []))).toEqual([
      'start_design',
      'edit_frame_html',
    ])
    room.close()
  })

  it('are none for a run that says none, or says no list of steps', async () => {
    draws((turn) =>
      turn.since.length === 0 ? { calls: [says(['Only one']), starts(1), darken()] } : { text: 'Dark.' },
    )
    const run = await board.runOf(await board.ask('Make it darker'), 'needs_review')
    expect(run).not.toHaveProperty('progress')
    expect(stepsOf((await board.run(run.id)).events)).toEqual([])
  })

  it('are not said again by the process that takes the run up', async () => {
    draws((turn) => (turn.since.length === 0 ? { calls: [says(STEPS), starts(2)] } : hang()))
    const ask = await board.ask('Make it darker')
    const cut = await board.runWhere((run) => run.progress?.index === 2, 'the run to be on its second step')
    await restart(() =>
      draws((turn) =>
        turn.since.length === 0 ? { calls: [says(STEPS), starts(2), starts(3), darken()] } : { text: 'Dark.' },
      ),
    )
    const run = await board.runOf(ask, 'needs_review')
    expect(run).toMatchObject({ id: cut.id, attempt: 2, progress: { index: 3, total: 3 } })
    expect(stepsOf((await board.run(run.id)).events).map((said) => said.current)).toEqual([1, 2, 3])
    expect(designTurns().at(-1)?.kickoff).toContain(
      'The steps you already said for this work: 1. Read the hero, 2. Darken it, 3. Check it (you are on 2).',
    )
  }, 40_000)
})
