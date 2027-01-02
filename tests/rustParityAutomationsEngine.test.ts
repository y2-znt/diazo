/*
 * The durable automation engine in Rust under slow and unavailable Node
 * calls, retries that must not replay side effects, and a scheduled run
 * whose creation succeeded before a later database error.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request, type Server as Http } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary, startRust, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

vi.setConfig({ testTimeout: 90_000 })
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!rustBinary())('the Rust automation engine survives slow and absent Node', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let proxy: Http
  let owner: Client
  let canvasId: string
  let secret: string
  /** override one /internal/automations/<key> answer */
  let stand: Record<string, (body: Record<string, unknown>) => Promise<{ status: number; json?: unknown }>> = {}
  let asked: string[] = []

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-engine-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    }
    node = await boot(env, undefined, inject('templateDir'))
    owner = await new Client(node).signUp('engine@test.dev', 'Engine')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Engine canvas' })).json()) as { id: string }).id
    secret = readFileSync(path.join(dir, 'versions')).subarray(8, 72).toString()
    proxy = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        const key = req.url!.split('/').pop()!
        if (req.url!.includes('/internal/automations/')) {
          asked.push(key)
          const override = stand[key]
          if (override) {
            void override(JSON.parse(body.toString() || '{}')).then(({ status, json }) => {
              res
                .writeHead(status, { 'content-type': 'application/json' })
                .end(json === undefined ? undefined : JSON.stringify(json))
            })
            return
          }
        }
        const { host: _host, ...headers } = req.headers
        const forward = request(
          { host: '127.0.0.1', port: node.port, method: req.method, path: req.url, headers },
          (answer) => {
            res.writeHead(answer.statusCode!, answer.headers)
            answer.pipe(res)
          },
        )
        forward.on('error', () => res.destroy())
        forward.end(body)
      })
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    rust = await startRust(rustBinary() as string, {
      env: {
        ...env,
        BETTER_AUTH_URL: node.base,
        NODE_SERVER_URL: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      },
    })
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    proxy?.closeAllConnections()
    proxy?.close()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    stand = {}
    asked = []
  })

  const agent = () => ({ type: 'agent', title: 'Run', prompt: 'Do it.', roles: ['doop'], canvasId })
  const slack = () => ({ type: 'slack', canvasId, channelId: 'C123', message: 'Hi' })
  const pull = () => ({ type: 'pull', accountId: 'act_1', filter: 'active', canvasId })
  const make = async (steps: unknown[]) =>
    (
      (await (
        await owner.post('/api/automations', {
          name: 'Engine test',
          schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'UTC' },
          steps,
        })
      ).json()) as { id: string }
    ).id
  const runsOf = (id: string) =>
    database.pg.query<{
      id: string
      status: string
      error: string | null
      summary: string | null
      state: string | null
    }>(
      'select id, status, error, summary, state::text as state from automation_runs where automation_id = $1 order by started_at',
      [id],
    )
  const post = (base: string, url: string, body?: unknown, cookie?: string) =>
    fetch(base + url, {
      method: 'POST',
      headers: {
        'x-diazo-secret': secret,
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const rustBase = () => `http://127.0.0.1:${rust.port}`
  const workflows = () => post(rustBase(), '/internal/test/automations/workflows')
  const addTask = (id: string) =>
    database.pg.query(
      "insert into tasks (id, canvas_id, agent_name, color, status, started_at) values ($1,$2,'','#000','Run',$3)",
      [id, canvasId, Date.now()],
    )
  /** Start a run whose agent task is waiting for an agent, as a worker does. */
  const waiting = async () => {
    const id = await make([agent()])
    stand = {
      'agent-task': async (body) => {
        await addTask(String(body.taskId))
        return { status: 200, json: { ok: true } }
      },
    }
    const response = await post(rustBase(), `/api/automations/${id}/run`, undefined, owner.header())
    expect(response.status).toBe(200)
    stand = {}
    const [run] = await runsOf(id)
    expect(run!.status).toBe('running')
    return id
  }

  it('lets a 6-second Slack action finish and runs the next step', async () => {
    const id = await make([slack(), slack()])
    let sent = 0
    stand = {
      action: async () => {
        const call = ++sent
        if (call === 1) await wait(6000)
        return { status: 200, json: { summary: 'sent' } }
      },
    }
    const response = await post(rustBase(), `/api/automations/${id}/run`, undefined, owner.header())
    expect(response.status).toBe(200)
    expect((await runsOf(id))[0]).toMatchObject({ status: 'running', summary: 'sent', error: null })
    await workflows()
    await until(async () => {
      const [run] = await runsOf(id)
      return run?.status === 'ok' ? run : undefined
    }, 'the second Slack step')
    const [run] = await runsOf(id)
    expect(run).toMatchObject({ status: 'ok', summary: 'sent · sent', error: null })
    expect(sent).toBe(2)
  })

  it('lets a 6-second Meta pull finish', async () => {
    const id = await make([pull(), slack()])
    stand = {
      pull: async () => {
        await wait(6000)
        return { status: 200, json: { summary: 'pulled' } }
      },
      action: async () => ({ status: 200, json: { summary: 'posted' } }),
    }
    const response = await post(rustBase(), `/api/automations/${id}/run`, undefined, owner.header())
    expect(response.status).toBe(200)
    expect((await runsOf(id))[0]).toMatchObject({ status: 'running', summary: 'pulled' })
    await workflows()
    await until(async () => {
      const [run] = await runsOf(id)
      return run?.status === 'ok' ? run : undefined
    }, 'the step after the pull')
    const [run] = await runsOf(id)
    expect(run).toMatchObject({ status: 'ok', summary: 'pulled · posted' })
    expect(asked.filter((key) => key === 'pull')).toHaveLength(1)
  })

  it('keeps a run while its agent card is created slowly, then finishes it once', async () => {
    const id = await make([agent()])
    let taskId = ''
    stand = {
      'agent-task': async (body) => {
        taskId = String(body.taskId)
        await addTask(taskId)
        await wait(6000)
        return { status: 200, json: { ok: true } }
      },
    }
    const response = await post(rustBase(), `/api/automations/${id}/run`, undefined, owner.header())
    expect(response.status).toBe(200)
    const [waitingRun] = await runsOf(id)
    expect(waitingRun).toMatchObject({ status: 'running', error: null, summary: 'Working on Run' })
    expect(JSON.parse(String(waitingRun!.state))).toMatchObject({ taskId })
    const task = await database.pg.query<{ failed_at: number | null; ended_at: number | null }>(
      'select failed_at, ended_at from tasks where id = $1',
      [taskId],
    )
    expect(task[0]).toEqual({ failed_at: null, ended_at: null })
    stand = {}
    await database.pg.query('update tasks set ended_at = $1 where id = $2', [Date.now(), taskId])
    await workflows()
    await until(async () => {
      const [run] = await runsOf(id)
      return run?.status === 'ok' || undefined
    }, 'the completed agent run')
    expect(asked.filter((key) => key === 'agent-task')).toHaveLength(1)
  })

  it('retries a run when Node answers 503 to a read-only bridge call', async () => {
    const id = await waiting()
    stand = { 'sources-current': async () => ({ status: 503, json: { error: 'busy' } }) }
    await workflows()
    await wait(500)
    const [blocked] = await runsOf(id)
    expect(blocked).toMatchObject({ status: 'running', error: null })
    const tasks = await database.pg.query<{ failed_at: number | null }>('select failed_at from tasks')
    expect(tasks.every((task) => task.failed_at === null)).toBe(true)
    stand = {}
    await workflows()
    await wait(500)
    const [resumed] = await runsOf(id)
    expect(resumed).toMatchObject({ status: 'running', error: null })
  })

  it('survives a real Node drain and resume without failing a waiting run', async () => {
    const id = await waiting()
    const drain = await post(node.base, '/internal/canvas-drain')
    expect(drain.status).toBe(200)
    await workflows()
    await wait(500)
    const [blocked] = await runsOf(id)
    expect(blocked).toMatchObject({ status: 'running', error: null })
    const resume = await post(node.base, '/internal/canvas-drain/resume')
    expect(resume.status).toBe(200)
    await workflows()
    await wait(500)
    const [resumed] = await runsOf(id)
    expect(resumed).toMatchObject({ status: 'running', error: null })
  })

  it('does not re-arm or replay an occurrence when a database fault hits after the run exists', async () => {
    const id = await make([slack()])
    let sent = 0
    stand = {
      action: async () => {
        sent++
        return { status: 200, json: { summary: 'sent' } }
      },
    }
    await database.pg.query('update automations set next_run_at = null')
    await database.pg.query('update automations set next_run_at = 1000 where id = $1', [id])
    await database.pg.query(
      "create or replace function rv_fail() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$",
    )
    await database.pg.query(
      'create trigger rv before update on automation_runs for each row execute function rv_fail()',
    )
    const now = Date.now()
    try {
      const ticked = await post(rustBase(), '/internal/test/automations/tick', { now })
      expect(ticked.status).toBe(200)
      await wait(1000)
      const next = await database.pg.query<{ next_run_at: string }>(
        'select next_run_at from automations where id = $1',
        [id],
      )
      expect(Number(next[0]?.next_run_at)).toBeGreaterThan(now)
      expect(await runsOf(id)).toHaveLength(1)
    } finally {
      await database.pg.query('drop trigger if exists rv on automation_runs')
      await database.pg.query('drop function if exists rv_fail()')
    }
    await workflows()
    await until(async () => {
      const [run] = await runsOf(id)
      return run?.status === 'ok' || undefined
    }, 'the single scheduled run to finish')
    const second = await post(rustBase(), '/internal/test/automations/tick', { now: now + 60_000 })
    expect(second.status).toBe(200)
    await wait(500)
    expect(sent).toBe(1)
    expect(await runsOf(id)).toHaveLength(1)
  })

  it('marks an unreadable run state failed instead of leaving it running', async () => {
    const id = await make([slack()])
    await database.pg.query(
      `insert into automation_runs (id, automation_id, started_at, status, canvas_id, state, lease_until)
       values ('bad-state', $1, 1, 'running', $2, '[]'::jsonb, 0)`,
      [id, canvasId],
    )
    await workflows()
    const run = await until(async () => {
      const [row] = await database.pg.query<{ status: string; error: string | null }>(
        "select status, error from automation_runs where id = 'bad-state'",
      )
      return row && row.status !== 'running' ? row : undefined
    }, 'the unreadable run to be marked failed')
    expect(run).toMatchObject({ status: 'failed', error: expect.stringMatching(/state could not be read/) })
  })
})
