/*
 * DIA-212: the worker contract answered by Rust in front of Node, with a real
 * `bun run worker`, on a real Postgres. Node builds the job and runs its
 * tools; Rust owns `agent_jobs`, the token check, idempotence and the wake and
 * stop notifications.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client, until } from './harness.ts'
import { HandWorker } from './handWorker.ts'
import { startLocalPostgres, type LocalPostgres } from './realPostgres.ts'
import { createFrame, RunBoard, statesOf } from './runRig.ts'
import { StubModel } from './stubModel.ts'
import { SeparateRig, type Worker } from './workerRig.ts'
import { rustBinary } from './rustParityRig.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })
const binary = rustBinary()
const realUrl = process.env.REVIEW_PG_URL
const available = Boolean(binary && (realUrl || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''

describe.skipIf(!available)('the worker contract answered by Rust', () => {
  let local: LocalPostgres | undefined
  let previousUrl: string | undefined
  let rig: SeparateRig
  let stub: StubModel
  let ann: Client
  let board: RunBoard
  let worker: Worker | undefined
  let versionsDir: string
  let versionsFile: string

  beforeAll(async () => {
    if (!realUrl) local = await startLocalPostgres()
    previousUrl = process.env.REVIEW_PG_URL
    process.env.REVIEW_PG_URL = realUrl ?? local!.url
    versionsDir = mkdtempSync(path.join(tmpdir(), 'diazo-agent-jobs-'))
    versionsFile = path.join(versionsDir, 'versions')
    writeFileSync(versionsFile, '')
    ;[rig, stub] = await Promise.all([
      SeparateRig.start({
        RUST_SERVER_BIN: BIN,
        CANVAS_VERSIONS_FILE: versionsFile,
        DOOP_RUNNER_CONCURRENCY: '1',
        DOOP_RUNNER_LEASE_MS: '60000',
      }),
      StubModel.start(),
    ])
    ann = await new Client(rig.web).signUp('jobs-rust@test.dev', 'Rust Jobs')
    await stub.connect(ann)
    await rig.pg.query('create table writer_audit (tbl text, op text, writer text)')
    await rig.pg.query(
      `create function record_writer() returns trigger language plpgsql as $$
       begin
         insert into writer_audit values (
           tg_table_name,
           tg_op,
           case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end);
         return coalesce(new, old);
       end $$`,
    )
    await rig.pg.query(
      `create trigger writer_audit_agent_jobs after insert or update or delete on agent_jobs
       for each row execute function record_writer()`,
    )
  })

  afterAll(async () => {
    await worker?.kill().catch(() => {})
    if (rig) {
      /* graceful, so Node stops its Rust child before the temp database goes */
      rig.web.stop({ keepData: true })
      await rig.web.stopped
      await rig.stop()
    }
    await stub?.stop()
    await local?.stop()
    if (versionsDir) rmSync(versionsDir, { recursive: true, force: true })
    if (previousUrl === undefined) delete process.env.REVIEW_PG_URL
    else process.env.REVIEW_PG_URL = previousUrl
  })

  beforeEach(async () => {
    await rig.pg.query('delete from writer_audit')
    board = await RunBoard.open(ann)
  })

  const updatesBy = () =>
    rig.pg
      .query<{ writer: string }>("select distinct writer from writer_audit where tbl = 'agent_jobs' and op = 'UPDATE'")
      .then((rows) => rows.map((row) => row.writer))

  it('works a card with the real worker, and only Rust updates agent_jobs', async () => {
    stub.says((turn) =>
      turn.since.length === 0 ? { text: 'Drawing.', calls: [createFrame('Pricing')] } : { text: 'Ready.' },
    )
    worker = await rig.startWorker()
    const card = await board.queueCard('Draw a pricing page')
    const run = await board.runOf(card, 'needs_review')
    expect((await board.frames()).map((frame) => frame.name)).toEqual(['Pricing'])
    const { events } = await board.run(run.id)
    expect(statesOf(events)).toEqual(['queued', 'running', 'needs_review'])
    expect(events.flatMap((event) => (event.type === 'text' ? [event.payload.delta] : []))).toEqual([
      'Drawing.',
      'Ready.',
    ])
    await until(async () => (await updatesBy()).length > 0, 'the access row updates')
    expect(await updatesBy()).toEqual(['rust'])
    const [row] = await rig.pg.query<{ state: unknown; last_call: unknown; ended_at: number | null }>(
      'select state, last_call, ended_at from agent_jobs where run_id = $1',
      [run.id],
    )
    expect(row).toMatchObject({ state: null, last_call: null })
    expect(row?.ended_at).toBeTruthy()
    await worker.kill()
    worker = undefined
  })

  it('answers the hand worker once, keeps its job, and wakes and stops workers over doop_run_control', async () => {
    const listener = new pg.Client(rig.pg.url)
    await listener.connect()
    const notices: string[] = []
    listener.on('notification', (note) => {
      if (note.channel === 'doop_run_control' && note.payload) notices.push(note.payload)
    })
    await listener.query('LISTEN doop_run_control')
    try {
      const queued = await board.queueCard('Draw a pricing page')
      await until(() => notices.some((payload) => JSON.parse(payload).type === 'wake'), 'the wake notification')
      const workerJob = await HandWorker.take(rig, await board.runOf(queued, 'queued'))

      expect(await workerJob.post('open', {}, 'nonsense')).toEqual({
        status: 401,
        body: { error: 'unknown job' },
      })
      expect((await workerJob.open()).status).toBe('job')
      const listed = await workerJob.post<{ result: { tools: { name: string }[] } }>('mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      })
      expect(listed.body.result.tools.map((tool) => tool.name)).toContain('create_frame')
      expect((await workerJob.post('progress', { n: 0, events: [] })).status).toBe(400)
      expect((await workerJob.post('next', { id: '' })).status).toBe(400)
      expect((await workerJob.post('settle', { end: 'whenever' })).status).toBe(400)
      expect((await workerJob.post('mcp', [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])).status).toBe(400)
      expect((await board.run(workerJob.run.id)).run.state).toBe('running')

      const batch = { n: 1, events: [{ type: 'text', text: 'Drawing.' }, { type: 'turn' }] }
      expect((await workerJob.post('progress', batch)).status).toBe(200)
      expect((await workerJob.post('progress', batch)).status).toBe(200)

      const first = await workerJob.call('1', createFrame('Pricing'))
      expect(first.status).toBe(200)
      expect(first.body.result.isError).toBeFalsy()
      const again = await workerJob.call('1', createFrame('Pricing'))
      expect(again.body).toEqual(first.body)
      expect((await board.frames()).map((frame) => frame.name)).toEqual(['Pricing'])
      expect((await workerJob.call('2', createFrame('FAQ'))).body.result.isError).toBeFalsy()
      expect((await board.frames()).map((frame) => frame.name).sort()).toEqual(['FAQ', 'Pricing'])

      const refreshed = await workerJob.post<{ error?: { message: string } }>('refresh-chatgpt')
      expect(refreshed.status).toBe(200)
      expect(refreshed.body.error?.message).toMatch(/ChatGPT connection could not be refreshed/)

      const pause = { id: '3', stopReason: 'end_turn', words: 'Ready.' }
      expect((await workerJob.post('next', pause)).body).toEqual({})
      expect(await workerJob.finish('Ready.')).toEqual({ status: 200, body: {} })
      expect(await workerJob.finish('Ready.')).toEqual({ status: 410, body: { error: 'the run is over' } })
      const { run, events } = await board.run(workerJob.run.id)
      expect(run.state).toBe('needs_review')
      expect(statesOf(events)).toEqual(['queued', 'running', 'needs_review'])
      expect(events.flatMap((event) => (event.type === 'text' ? [event.payload.delta] : []))).toEqual(['Drawing.'])
      expect(await updatesBy()).toEqual(['rust'])

      /* a stopped run: the worker hears it over the channel and its job is closed */
      const stopping = await HandWorker.take(rig, await board.runOf(await board.queueCard('Never ends'), 'queued'))
      await stopping.open()
      expect((await ann.post(`/api/runs/${stopping.run.id}/stop`)).status).toBe(200)
      await until(
        () =>
          notices.some(
            (payload) => JSON.parse(payload).type === 'stop' && JSON.parse(payload).runId === stopping.run.id,
          ),
        'the stop notification',
      )
      expect((await board.run(stopping.run.id)).run.state).toBe('stopped')
      expect(await stopping.call('1', createFrame('Too late'))).toEqual({
        status: 410,
        body: { error: 'the run is over' },
      })
    } finally {
      await listener.end()
    }
  })

  it('accepts a job state write callback larger than the 2 MB default body limit', async () => {
    const secret = readFileSync(versionsFile).subarray(8, 72).toString('latin1')
    const send = (size: number, key?: string) =>
      fetch(`${rig.web.base}/internal/agent-jobs/missing/write`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { 'x-diazo-secret': key } : {}) },
        body: JSON.stringify({ state: 'a'.repeat(size) }),
      })
    expect((await send(2_500_000, secret)).status).toBe(204)
    expect((await send(10)).status).toBe(404)
  })

  it('keeps a tool call done once across a web restart', async () => {
    stub.says((turn) => {
      if (turn.since.length === 0) return { text: 'First.', calls: [createFrame('Pricing')] }
      if (turn.since.length > 2) return { text: 'Done.' }
      return { text: 'More.', calls: [createFrame('FAQ')] }
    })
    const workerJob = await HandWorker.take(rig, await board.runOf(await board.queueCard('Two pages'), 'queued'))
    await workerJob.open()
    const first = await workerJob.call('1', createFrame('Pricing'))
    expect(first.status).toBe(200)
    rig.web.stop({ keepData: true })
    await rig.web.stopped
    await rig.startWeb()
    const again = await workerJob.call('1', createFrame('Pricing'))
    expect(again.body).toEqual(first.body)
    expect((await board.frames()).map((frame) => frame.name)).toEqual(['Pricing'])
    expect((await workerJob.finish('Ready.')).status).toBe(200)
    expect((await board.run(workerJob.run.id)).run.state).toBe('needs_review')
  })
})
