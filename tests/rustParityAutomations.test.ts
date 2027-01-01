/*
 * Scheduled workflows, read and written by Rust (ADR 0017, 0019): the same
 * answers and rows as Node for the list, one automation, its run history,
 * create, update, delete, the scheduled tick with its atomic claim, and the
 * durable run engine with approval workflows.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { nextRunAt, type Schedule } from '../shared/automations.ts'
import { boot, Client, until, type Server } from './harness.ts'
import {
  differences,
  rustBinary,
  startMiddle,
  startRust,
  writtenBy,
  type Answer,
  type Middle,
  type RustServer,
} from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()

vi.setConfig({ testTimeout: 60_000 })

function ask(
  port: number,
  method: string,
  url: string,
  headers: OutgoingHttpHeaders = {},
  body?: string,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let text = ''
      res.setEncoding('latin1')
      res.on('data', (chunk: string) => (text += chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}

describe.skipIf(!binary)('Node and Rust read the same scheduled workflows', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let owner: Client
  let other: Client
  let canvasId: string

  const get = (port: number, url: string, client = owner, headers: OutgoingHttpHeaders = {}) =>
    ask(port, 'GET', url, { cookie: client.header(), ...headers })
  /** Node answered the same request; only Express's own header may differ. */
  const same = async (url: string, client = owner, headers: OutgoingHttpHeaders = {}) => {
    const byNode = await get(node.port, url, client, headers)
    const byRust = await get(rust.port, url, client, headers)
    expect(differences(byNode, byRust), url).toEqual(['header:x-powered-by'])
    return { byNode, byRust }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-automations-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
    }
    node = await boot(env, undefined, inject('templateDir'))
    owner = await new Client(node).signUp('automations@test.dev', 'Auto Owner')
    other = await new Client(node).signUp('other-auto@test.dev', 'Other Owner')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Automation canvas' })).json()) as { id: string }).id
    middle = await startMiddle(() => node.port)
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: middle.url },
    })
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    middle?.close()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('lists nothing for a person without automations, and shares the session rule', async () => {
    const { byRust } = await same('/api/automations')
    expect(writtenBy(byRust)).toBe('rust')
    expect(byRust.body).toBe('[]')
    const denied = await same('/api/automations', other)
    expect(writtenBy(denied.byRust)).toBe('rust')
    expect(denied.byRust.body).toBe('[]')
    const anonymous = await ask(node.port, 'GET', '/api/automations')
    const anonymousRust = await ask(rust.port, 'GET', '/api/automations')
    expect(differences(anonymous, anonymousRust)).toEqual([])
    expect(anonymous.status).toBe(anonymousRust.status)
  })

  it('returns the same list, single automation, 404s and validators', async () => {
    const first = (await (
      await owner.post('/api/automations', {
        name: 'Friday review',
        schedule: { kind: 'weekly', weekday: 5, hour: 16, minute: 0, tz: 'Europe/Berlin' },
        steps: [],
      })
    ).json()) as { id: string }
    const second = (await (
      await owner.post('/api/automations', {
        name: 'Weekday polish',
        schedule: { kind: 'weekdays', weekday: 1, hour: 22, minute: 30, tz: 'America/New_York' },
        steps: [{ type: 'agent', title: 'Polish', prompt: 'Tidy every frame.', roles: ['polish'], canvasId }],
      })
    ).json()) as { id: string }
    // The order is by updatedAt, which two requests in one millisecond may tie.
    await database.pg.query('update automations set updated_at = $1 where id = $2', [1_000, first.id])
    await database.pg.query('update automations set updated_at = $1 where id = $2', [2_000, second.id])

    const list = await same('/api/automations')
    expect(writtenBy(list.byRust)).toBe('rust')
    const items = JSON.parse(list.byRust.body) as { id: string }[]
    expect(items.map((item) => item.id)).toEqual([second.id, first.id])

    const one = await same(`/api/automations/${first.id}`)
    expect(writtenBy(one.byRust)).toBe('rust')
    expect(JSON.parse(one.byRust.body)).toMatchObject({
      id: first.id,
      name: 'Friday review',
      enabled: true,
      trigger: { type: 'schedule' },
      steps: [],
      nextRunAt: null,
      lastRun: null,
    })

    const foreign = await same(`/api/automations/${first.id}`, other)
    expect(foreign.byRust.status).toBe(404)
    const missing = await same('/api/automations/does-not-exist')
    expect(missing.byRust.status).toBe(404)
    const missingRuns = await same('/api/automations/does-not-exist/runs')
    expect(missingRuns.byRust.status).toBe(404)
    const trailing = await same('/api/automations/')
    expect(writtenBy(trailing.byRust)).toBe('rust')

    const etag = one.byNode.headers.etag
    expect(etag).toBeTruthy()
    const fresh = await ask(rust.port, 'GET', `/api/automations/${first.id}`, {
      cookie: owner.header(),
      'if-none-match': String(etag),
    })
    expect(fresh.status).toBe(304)
    expect(fresh.body).toBe('')
  })

  it('returns the same run pages and before pages', async () => {
    const { id } = (await (
      await owner.post('/api/automations', {
        name: 'Runs',
        schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'UTC' },
        steps: [{ type: 'agent', title: 'Run', prompt: 'Do it.', roles: ['doop'], canvasId }],
      })
    ).json()) as { id: string }

    const empty = await same(`/api/automations/${id}/runs`)
    expect(writtenBy(empty.byRust)).toBe('rust')
    expect(empty.byRust.body).toBe('[]')

    await database.pg.query(
      `insert into automation_runs (id, automation_id, started_at, ended_at, status, summary, error, canvas_id, failure)
       values ('r1', $1, 1000, 2000, 'ok', 'first', null, null, null),
              ('r2', $1, 3000, 4000, 'failed', null, 'boom', null, 'reconnect'),
              ('r3', $1, 2000, null, 'running', null, null, 'canvas-1', 'other'),
              ('r4', $1, 5000, 6000, 'ok', 'last', null, null, 'weird')`,
      [id],
    )

    const all = await same(`/api/automations/${id}/runs`)
    expect(writtenBy(all.byRust)).toBe('rust')
    expect((JSON.parse(all.byRust.body) as { id: string }[]).map((run) => run.id)).toEqual(['r4', 'r2', 'r3', 'r1'])
    expect((JSON.parse(all.byRust.body) as { failure: string | null }[])[0]!.failure).toBeNull()

    for (const query of ['before=3000', 'before=2001', 'before=2000', 'before=-5', 'before=abc', 'before=0']) {
      const page = await same(`/api/automations/${id}/runs?${query}`)
      expect(writtenBy(page.byRust), query).toBe('rust')
    }

    const foreign = await same(`/api/automations/${id}/runs`, other)
    expect(writtenBy(foreign.byRust)).toBe('rust')
    expect(foreign.byRust.status).toBe(404)

    await database.pg.query(
      `insert into automation_runs (id, automation_id, started_at, status)
       select 'old' || n, $1, n, 'ok' from generate_series(1, 25) n`,
      [id],
    )
    for (const query of ['', '?before=1000']) {
      const page = await same(`/api/automations/${id}/runs${query}`)
      expect(JSON.parse(page.byRust.body), query).toHaveLength(20)
    }

    const one = await same(`/api/automations/${id}`)
    expect(writtenBy(one.byRust)).toBe('rust')
    expect(JSON.parse(one.byRust.body)).toMatchObject({
      lastRun: { id: 'r4', startedAt: 5000, status: 'ok', summary: 'last', failure: null },
    })
    const listed = await same('/api/automations')
    const row = (JSON.parse(listed.byRust.body) as { id: string; lastRun: unknown }[]).find((item) => item.id === id)
    expect(row?.lastRun).toEqual({ id: 'r4', startedAt: 5000, status: 'ok', summary: 'last', failure: null })

    await database.pg.query("update automation_runs set failure = 'reconnect' where id = 'r2'")
    await database.pg.query("update automation_runs set summary = null where id = 'r4'")
    await database.pg.query('update automations set updated_at = $1 where id = $2', [3000, id])
    await same('/api/automations')
    await same(`/api/automations/${id}/runs`)
  })

  const write = (port: number, method: string, url: string, body: unknown, client = owner) =>
    ask(
      port,
      method,
      url,
      { cookie: client.header(), 'content-type': 'application/json' },
      body === undefined ? undefined : JSON.stringify(body),
    )

  const normalized = (answer: Answer, id: string) =>
    answer.body.replaceAll(id, '<id>').replace(/"(createdAt|updatedAt)":\d+/g, '"$1":0')

  const automationRow = async (id: string) => {
    const rows = await database.pg.query<Record<string, unknown>>(
      `select name, enabled, schedule::text as schedule, steps::text as steps, trigger::text as trigger,
              next_run_at, created_at, updated_at, approval_since
       from automations where id = $1`,
      [id],
    )
    return rows[0]!
  }

  it('creates the same workflow, with the same rows, and refuses bad input alike', async () => {
    const body = {
      name: '  Daily review  ',
      schedule: { kind: 'weekdays', weekday: 9, hour: '7', minute: 30, tz: 'pst' },
      steps: [
        {
          type: 'agent',
          title: ' Polish ',
          prompt: '  Tidy every frame.  ',
          roles: ['bogus', 'polish', 'ux'],
          canvasId,
        },
        { id: 'keep', type: 'pull', accountId: 'act_1', filter: 'all', canvasId },
        { type: 'slack', canvasId, channelId: 'C123', message: ' Done ' },
        { type: 'linear', canvasId, teamId: 'team-1', title: ' Ticket ', description: ' Body ' },
      ],
    }
    const byNode = await write(node.port, 'POST', '/api/automations', body)
    const byRust = await write(rust.port, 'POST', '/api/automations', body)
    expect(byRust.status).toBe(200)
    expect(writtenBy(byRust)).toBe('rust')
    const nodeId = (JSON.parse(byNode.body) as { id: string }).id
    const rustId = (JSON.parse(byRust.body) as { id: string }).id
    expect(nodeId).not.toBe(rustId)
    expect(normalized(byRust, rustId)).toBe(normalized(byNode, nodeId))
    expect(JSON.parse(byRust.body)).toMatchObject({
      name: 'Daily review',
      enabled: true,
      schedule: { kind: 'weekdays', weekday: 1, hour: 7, minute: 30, tz: 'pst' },
      trigger: { type: 'schedule' },
      lastRun: null,
    })
    const nodeRow = await automationRow(nodeId)
    const rustRow = await automationRow(rustId)
    expect(rustRow.schedule).toBe(nodeRow.schedule)
    expect(rustRow.steps).toBe(nodeRow.steps)
    expect(rustRow.trigger).toBe(nodeRow.trigger)
    expect(rustRow.next_run_at).toBe(nodeRow.next_run_at)
    expect(Number(rustRow.approval_since)).toBeGreaterThan(0)

    // Cross-reading: each server sees and lists what the other wrote.
    const rustRead = await get(rust.port, `/api/automations/${nodeId}`)
    const nodeRead = await get(node.port, `/api/automations/${rustId}`)
    expect(writtenBy(rustRead)).toBe('rust')
    expect(normalized(rustRead, nodeId)).toBe(normalized(nodeRead, rustId))

    const foreign = (await (await other.post('/api/canvases', { name: 'Foreign' })).json()) as { id: string }
    const approval = (await (await owner.post('/api/canvases', { name: 'Approval canvas' })).json()) as { id: string }
    const refused = [
      { name: '   ' },
      { trigger: null },
      { trigger: { type: 'approval', canvasId: 'missing' } },
      { trigger: { type: 'approval', canvasId: foreign.id }, steps: 'no' },
      { steps: [{ type: 'agent', prompt: 'x', roles: ['ux'], canvasId: foreign.id }] },
      { steps: 'no' },
      { steps: Array.from({ length: 7 }, () => ({ type: 'agent', prompt: 'x', canvasId })) },
      { steps: [{ type: 'webhook' }] },
      {
        steps: [
          { id: 'same', type: 'agent', prompt: 'a', canvasId },
          { id: 'same', type: 'agent', prompt: 'b', canvasId },
        ],
      },
      {
        trigger: { type: 'approval', canvasId: approval.id },
        steps: [{ type: 'agent', prompt: 'x', canvasId }],
      },
    ]
    for (const bad of refused) {
      const byNode = await write(node.port, 'POST', '/api/automations', bad)
      const byRust = await write(rust.port, 'POST', '/api/automations', bad)
      expect(byRust.status, JSON.stringify(bad)).toBe(400)
      expect(byNode.status, JSON.stringify(bad)).toBe(400)
      expect(differences(byNode, byRust), JSON.stringify(bad)).toEqual(['header:x-powered-by'])
    }
    const count = await database.pg.query<{ n: number }>('select count(*)::int as n from automations where name = $1', [
      'Untitled automation',
    ])
    expect(count[0]?.n).toBe(0)
  })

  it('patches the same fields, keeps approvalSince and rename semantics', async () => {
    const completion = {
      steps: [{ type: 'agent', title: 'Review', prompt: 'Review it.', roles: ['ux'], canvasId }],
    }
    const nodeAuto = (await (
      await owner.post('/api/automations', {
        name: 'Patch node',
        schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'UTC' },
        steps: [],
      })
    ).json()) as { id: string }
    const rustAuto = (await (
      await owner.post('/api/automations', {
        name: 'Patch rust',
        schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'UTC' },
        steps: [],
      })
    ).json()) as { id: string }
    // Both start from the same row, except for the id and name.
    await database.pg.query('update automations set approval_since = 111, updated_at = 222 where id = any($1)', [
      [nodeAuto.id, rustAuto.id],
    ])
    const patch = async (label: string, body: unknown, method = 'PATCH') => {
      const beforeA = await automationRow(nodeAuto.id)
      const beforeB = await automationRow(rustAuto.id)
      const url = (id: string) => `/api/automations/${id}`
      const byNode = await write(node.port, method, url(nodeAuto.id), body)
      const byRust = await write(rust.port, method, url(rustAuto.id), body)
      expect(byRust.status, label).toBe(byNode.status)
      expect(writtenBy(byRust), label).toBe('rust')
      if (byNode.status === 200) {
        expect(normalized(byRust, rustAuto.id), label).toBe(
          normalized(byNode, nodeAuto.id).replace('Patch node', 'Patch rust'),
        )
      } else {
        expect(differences(byNode, byRust), label).toEqual(['header:x-powered-by'])
      }
      const a = await automationRow(nodeAuto.id)
      const b = await automationRow(rustAuto.id)
      const stable = ({
        name: _n,
        created_at: _c,
        updated_at: _u,
        approval_since: _a,
        ...rest
      }: Record<string, unknown>) => rest
      expect(stable(b), label).toEqual(stable(a))
      const changedA = a.approval_since !== beforeA.approval_since
      const changedB = b.approval_since !== beforeB.approval_since
      expect(changedB, label).toBe(changedA)
      return { byNode, byRust, a, b, approvalChanged: changedB }
    }

    const completed = await patch('complete', completion)
    expect(completed.b.next_run_at).not.toBeNull()
    expect(completed.approvalChanged).toBe(true)

    const off = await patch('off', { enabled: false })
    expect(off.b.next_run_at).toBeNull()
    expect(off.approvalChanged).toBe(false)

    const renamed = await patch('rename', { name: 'Renamed only' })
    expect(renamed.b.enabled).toBe(false)
    expect(renamed.b.next_run_at).toBeNull()
    expect(renamed.approvalChanged).toBe(false)

    const on = await patch('on', { enabled: true })
    expect(on.approvalChanged).toBe(true)

    const changed = await patch('trigger', {
      trigger: { type: 'approval', canvasId },
      steps: [{ type: 'agent', title: 'Review', prompt: 'Review it.', roles: ['ux'], canvasId }],
    })
    expect(changed.approvalChanged).toBe(true)

    await patch('bad', { steps: [{ type: 'webhook' }] })
    const missingNode = await write(node.port, 'PATCH', '/api/automations/does-not-exist', { name: 'x' })
    const missingRust = await write(rust.port, 'PATCH', '/api/automations/does-not-exist', { name: 'x' })
    expect(missingNode.status).toBe(404)
    expect(missingRust.status).toBe(404)

    const foreignAuto = await write(node.port, 'PATCH', `/api/automations/${nodeAuto.id}`, { name: 'Nope' }, other)
    const foreignRust = await write(rust.port, 'PATCH', `/api/automations/${rustAuto.id}`, { name: 'Nope' }, other)
    expect(foreignAuto.status).toBe(404)
    expect(foreignRust.status).toBe(404)
  })

  it('deletes the automation, its runs and its approval receipts alike', async () => {
    const make = async (name: string) => {
      const res = await owner.post('/api/automations', {
        name,
        schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'UTC' },
        steps: [{ type: 'agent', prompt: 'x', roles: ['doop'], canvasId }],
      })
      return ((await res.json()) as { id: string }).id
    }
    const nodeId = await make('Delete node')
    const rustId = await make('Delete rust')
    for (const id of [nodeId, rustId]) {
      await database.pg.query(
        `insert into automation_runs (id, automation_id, started_at, status) values ($1, $2, 1, 'running'), ($3, $2, 2, 'ok')`,
        [`${id}-r1`, id, `${id}-r2`],
      )
      await database.pg.query(
        'insert into automation_approvals (automation_id, frame_id, approved_at) values ($1, $2, 1)',
        [id, 'f1'],
      )
    }
    const byNode = await write(node.port, 'DELETE', `/api/automations/${nodeId}`, undefined)
    const byRust = await write(rust.port, 'DELETE', `/api/automations/${rustId}`, undefined)
    expect(byRust.status).toBe(200)
    expect(writtenBy(byRust)).toBe('rust')
    expect(normalized(byRust, rustId)).toBe(normalized(byNode, nodeId))
    for (const id of [nodeId, rustId]) {
      expect((await database.pg.query('select 1 from automations where id = $1', [id])).length).toBe(0)
      expect((await database.pg.query('select 1 from automation_runs where automation_id = $1', [id])).length).toBe(0)
      expect(
        (await database.pg.query('select 1 from automation_approvals where automation_id = $1', [id])).length,
      ).toBe(0)
    }
    const goneNode = await write(node.port, 'DELETE', `/api/automations/${nodeId}`, undefined)
    const goneRust = await write(rust.port, 'DELETE', `/api/automations/${rustId}`, undefined)
    expect(goneNode.status).toBe(404)
    expect(goneRust.status).toBe(404)
    expect(differences(goneNode, goneRust)).toEqual(['header:x-powered-by'])
  })

  it('runs manual and approval workflows with the same durable engine', async () => {
    const secret = readFileSync(path.join(dir, 'versions')).subarray(8, 72).toString()
    const make = async (name: string) =>
      (
        (await (
          await owner.post('/api/automations', {
            name,
            schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'UTC' },
            steps: [{ type: 'agent', title: 'Run', prompt: 'Do it.', roles: ['doop'], canvasId }],
          })
        ).json()) as { id: string }
      ).id
    const nodeId = await make('Run node')
    const rustId = await make('Run rust')
    const byNode = await write(node.port, 'POST', `/api/automations/${nodeId}/run`, undefined)
    const byRust = await write(rust.port, 'POST', `/api/automations/${rustId}/run`, undefined)
    expect(byRust.status).toBe(200)
    expect(writtenBy(byRust)).toBe('rust')
    const norm = (answer: Answer, automationId: string) =>
      answer.body
        .replaceAll(automationId, '<automation>')
        .replace(/"id":"[^"]+"/, '"id":"<run>"')
        .replace(/"(startedAt|endedAt)":\d+/g, '"$1":0')
    expect(norm(byRust, rustId)).toBe(norm(byNode, nodeId))
    expect(JSON.parse(byRust.body)).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/no model account/),
    })
    const nodeRun = await database.pg.query<Record<string, unknown>>(
      'select status, error, failure, canvas_id, state::text as state from automation_runs where automation_id = $1',
      [nodeId],
    )
    const rustRun = await database.pg.query<Record<string, unknown>>(
      'select status, error, failure, canvas_id, state::text as state from automation_runs where automation_id = $1',
      [rustId],
    )
    expect({ ...rustRun[0], state: JSON.parse(String(rustRun[0]?.state)) }).toEqual({
      ...nodeRun[0],
      state: JSON.parse(String(nodeRun[0]?.state)),
    })

    await write(node.port, 'PATCH', `/api/automations/${nodeId}`, { enabled: false })
    await write(rust.port, 'PATCH', `/api/automations/${rustId}`, { enabled: false })
    const offNode = await write(node.port, 'POST', `/api/automations/${nodeId}/run`, undefined)
    const offRust = await write(rust.port, 'POST', `/api/automations/${rustId}/run`, undefined)
    expect(offNode.status).toBe(400)
    expect(offRust.status).toBe(400)
    expect(JSON.parse(offRust.body)).toEqual({ error: 'Turn the automation on before running it' })

    // Approval workflow: the approved frame runs once, then its receipt holds.
    const canvas = (await (await owner.post('/api/canvases', { name: 'Approval flow' })).json()) as { id: string }
    const frame = (await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero', html: '<h1>Hi</h1>' })
    ).json()) as { id: string; updatedAt: number }
    const created = await write(rust.port, 'POST', '/api/automations', {
      name: 'On approval',
      trigger: { type: 'approval', canvasId: canvas.id },
      steps: [{ type: 'slack', canvasId: canvas.id, channelId: 'C123', message: 'Approved' }],
    })
    expect(created.status).toBe(200)
    const { id: approvalId } = JSON.parse(created.body) as { id: string }
    expect(JSON.parse(created.body)).toMatchObject({ nextRunAt: null })
    // An approval workflow created after a sign-off skips that older approval.
    const approved = await owner.put(`/api/frames/${frame.id}/approval`, {
      statusId: 'approved',
      expectedUpdatedAt: frame.updatedAt,
    })
    expect(approved.status).toBe(200)
    const approvalReceipt = await database.pg.query('select 1 from automation_approvals where automation_id = $1', [
      approvalId,
    ])
    expect(approvalReceipt).toHaveLength(0)
    const workflows = () => ask(rust.port, 'POST', '/internal/test/automations/workflows', { 'x-diazo-secret': secret })
    const firstTick = await workflows()
    expect(firstTick.status).toBe(200)
    const run = await until(async () => {
      const rows = await database.pg.query<{ status: string; error: string | null; failure: string | null }>(
        'select status, error, failure from automation_runs where automation_id = $1',
        [approvalId],
      )
      return rows[0] && rows[0].status !== 'running' ? rows[0] : undefined
    }, 'the approval run to finish')
    expect(run).toMatchObject({ status: 'failed', failure: 'reconnect' })
    expect(run.error).toMatch(/Connect Slack in Integrations first/)
    const receipts = await database.pg.query('select frame_id from automation_approvals where automation_id = $1', [
      approvalId,
    ])
    expect(receipts).toEqual([{ frame_id: frame.id }])
    expect((await workflows()).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(
      (await database.pg.query('select id from automation_runs where automation_id = $1', [approvalId])).length,
    ).toBe(1)
    expect((await write(rust.port, 'DELETE', `/api/automations/${approvalId}`, undefined)).status).toBe(200)
    expect(
      (await database.pg.query('select 1 from automation_approvals where automation_id = $1', [approvalId])).length,
    ).toBe(0)
    expect(
      (await database.pg.query('select 1 from automation_runs where automation_id = $1', [approvalId])).length,
    ).toBe(0)
  })

  it('fires a due workflow once under concurrent ticks and moves its next run', async () => {
    const secret = readFileSync(path.join(dir, 'versions')).subarray(8, 72).toString()
    const schedule: Schedule = { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'Europe/Berlin' }
    const created = await write(rust.port, 'POST', '/api/automations', {
      name: 'Scheduled tick',
      schedule,
      steps: [{ type: 'agent', title: 'Run', prompt: 'Do it.', roles: ['doop'], canvasId }],
    })
    expect(created.status).toBe(200)
    const { id } = JSON.parse(created.body) as { id: string }
    const now = Date.UTC(2027, 0, 15, 12, 0, 0)
    await database.pg.query('update automations set next_run_at = null')
    await database.pg.query('update automations set next_run_at = 1000 where id = $1', [id])
    middle.asked.length = 0
    const tick = () =>
      ask(
        rust.port,
        'POST',
        '/internal/test/automations/tick',
        { 'x-diazo-secret': secret, 'content-type': 'application/json' },
        JSON.stringify({ now }),
      )
    const [one, two] = await Promise.all([tick(), tick()])
    expect(one.status).toBe(200)
    expect(two.status).toBe(200)
    const fired = (JSON.parse(one.body) as { fired: number }).fired + (JSON.parse(two.body) as { fired: number }).fired
    expect(fired).toBe(1)
    const run = await until(async () => {
      const rows = await database.pg.query<{ status: string; error: string | null }>(
        'select status, error from automation_runs where automation_id = $1',
        [id],
      )
      // The row is inserted as running before Node's first step fails it.
      return rows[0] && rows[0].status !== 'running' ? rows[0] : undefined
    }, 'the scheduled run to finish')
    expect(run.status).toBe('failed')
    expect(run.error).toMatch(/no model account/)
    const row = await automationRow(id)
    expect(Number(row.next_run_at)).toBe(nextRunAt(schedule, now))

    const again = await tick()
    expect((JSON.parse(again.body) as { fired: number }).fired).toBe(0)
    const runs = await database.pg.query('select id from automation_runs where automation_id = $1', [id])
    expect(runs).toHaveLength(1)

    // A workflow missing during a restart still fires once on the next tick.
    await database.pg.query('update automations set next_run_at = 1000 where id = $1', [id])
    await database.pg.query('delete from automation_runs where automation_id = $1', [id])
    const afterRestart = await tick()
    expect((JSON.parse(afterRestart.body) as { fired: number }).fired).toBe(1)
    await until(async () => {
      const rows = await database.pg.query<{ status: string }>(
        'select status from automation_runs where automation_id = $1',
        [id],
      )
      return rows.length === 1 && rows[0]?.status !== 'running' ? rows : undefined
    }, 'the missed run to finish')
  })
})
