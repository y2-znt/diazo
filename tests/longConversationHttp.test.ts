import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'
import { RUN_ENV, RunBoard } from './runRig.ts'
import { StubModel } from './stubModel.ts'
import { CHAT_HISTORY_LINES } from '../shared/chat.ts'

/**
 * A conversation whose first line is no longer in the server's log, on the
 * REAL server (docs/runs.md, The thread). The log comes back with the newest
 * lines of a canvas after a restart: the agent still reads what was said last,
 * its question is still answered in the thread, and its new plan still takes
 * the place of the open one.
 */

const SAID = 150
const ROOT = 'said_1'

let server: Server
let owner: Client
let stub: StubModel
let board: RunBoard

beforeAll(async () => {
  stub = await StubModel.start()
  server = await startServer(RUN_ENV)
  owner = await new Client(server).signUp('long-owner@test.dev', 'Owner')
  await stub.connect(owner)
  board = await RunBoard.open(owner, 'Long')
  const { port, dataDir } = server
  server.stop({ keepData: true })
  await server.stopped
  const pg = new PGlite(path.join(dataDir, 'data', 'pg'))
  await pg.query(
    `INSERT INTO chat_messages (id, canvas_id, thread_id, from_name, text, at)
     SELECT 'said_' || n, $1, CASE WHEN n > 1 THEN $2 END, 'Ben', 'Line ' || n, 1797800000000 + n
     FROM generate_series(1, $3::int) AS n`,
    [board.canvasId, ROOT, SAID],
  )
  await pg.close()
  server = await startServer({ ...RUN_ENV, PORT: String(port) }, dataDir)
}, 90_000)

afterAll(async () => {
  server?.stop()
  await stub?.stop()
})

const plan = (summary: string) => ({
  name: 'propose_plan',
  args: { summary, screens: [{ name: 'Pricing', width: 1440, height: 900, outline: 'Three tiers' }] },
})

it('goes on: the agent knows what was said last, and its question and its plans are settled there', async () => {
  const before = await board.chat()
  expect(before.map(({ id }) => id)).not.toContain(ROOT)
  expect(before.at(-1)!.text).toBe(`Line ${SAID}`)

  stub.says(() => ({ calls: [{ name: 'ask_in_chat', args: { question: 'Which one?', options: ['Dark', 'Light'] } }] }))
  const asked = await board.ask('Make it bolder', before.at(-1)!.id)
  expect(asked.threadId).toBe(ROOT)
  const waiting = await board.runOf(asked, 'needs_input')
  const read = stub.turns.at(-1)!.kickoff
  /* the ask itself is the last of the lines it reads back */
  expect(read).toContain(`Ben: Line ${SAID}\n`)
  expect(read).toContain(`Ben: Line ${SAID - CHAT_HISTORY_LINES + 2}\n`)
  expect(read).not.toContain(`Ben: Line ${SAID - CHAT_HISTORY_LINES + 1}\n`)

  /* a person's words there answer the run that waits: they open no other one */
  stub.says(() => ({ calls: [plan('One screen')] }))
  const reply = await (await board.say('Dark', asked.id)).json()
  expect(reply).not.toHaveProperty('forAgent')
  await board.runOf(asked, 'needs_input')
  stub.says(() => ({ calls: [plan('Two screens')] }))
  await board.say('Two screens, please', asked.id)
  await board.runOf(asked, 'needs_input')
  const plans = (await board.chat()).filter((line) => line.plan)
  expect(plans.map((line) => [line.plan!.summary, line.plan!.status])).toEqual([
    ['One screen', 'revised'],
    ['Two screens', 'proposed'],
  ])

  expect((await owner.post(`/api/chat/${plans[1]!.id}/cancel`)).status).toBe(200)
  expect(await board.runOf(asked, 'stopped')).toMatchObject({ id: waiting.id, attempt: 1 })
  expect(await board.runs()).toHaveLength(1)
}, 60_000)
