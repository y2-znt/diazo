/*
 * Scheduled workflows, read by Rust (ADR 0017): the same answers as Node for
 * the list, one automation and its run history. Writes, the scheduler and the
 * runs stay on Node, which keeps the tables.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, type Server } from './harness.ts'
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

  it('leaves writes to Node', async () => {
    const body = JSON.stringify({
      name: 'Written by Node',
      schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'UTC' },
      steps: [],
    })
    const created = await ask(
      rust.port,
      'POST',
      '/api/automations',
      { cookie: owner.header(), 'content-type': 'application/json' },
      body,
    )
    expect(created.status).toBe(200)
    expect(writtenBy(created)).toBe('node')
    const { id } = JSON.parse(created.body) as { id: string }
    const patched = await ask(
      rust.port,
      'PATCH',
      `/api/automations/${id}`,
      { cookie: owner.header(), 'content-type': 'application/json' },
      JSON.stringify({ name: 'Renamed by Node' }),
    )
    expect(patched.status).toBe(200)
    expect(writtenBy(patched)).toBe('node')
    const removed = await ask(rust.port, 'DELETE', `/api/automations/${id}`, { cookie: owner.header() })
    expect(removed.status).toBe(200)
    expect(writtenBy(removed)).toBe('node')
  })
})
