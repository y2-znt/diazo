/*
 * With Rust in front and owning automations, its routes answer there and
 * Node answers 503 on the public port while Rust is away.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const AWAY = { error: 'the server is not available, try again' }

vi.setConfig({ testTimeout: 60_000 })

describe.skipIf(!binary)('with Rust in front, automations are Rust’s', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server
  let pids: string
  let broken: string
  let owner: Client
  let canvasId: string

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-automations-front-'))
    database = await startDatabase()
    pids = path.join(dir, 'pids')
    broken = path.join(dir, 'broken')
    const launcher = path.join(dir, 'rust')
    writeFileSync(
      launcher,
      `#!/bin/sh\necho $$ >> '${pids}'\n[ -e '${broken}' ] && exit 1\nexec '${path.resolve(binary as string)}'\n`,
    )
    chmodSync(launcher, 0o755)
    server = await boot(
      {
        RUST_SERVER_BIN: launcher,
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: 'front-auto-secret-front-auto-secret-front',
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
        ADMIN_EMAILS: 'boss@test.dev',
      },
      undefined,
      inject('templateDir'),
    )
    owner = await new Client(server).signUp('front-auto@test.dev', 'Front Auto')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Front canvas' })).json()) as { id: string }).id
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes through Rust, then answers 503 from Node when Rust is away', async () => {
    const created = await owner.post('/api/automations', {
      name: 'Rust workflow',
      schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'Europe/Berlin' },
      steps: [{ type: 'agent', title: 'Review', prompt: 'Review it.', roles: ['ux'], canvasId }],
    })
    expect(created.status).toBe(200)
    expect(created.headers.get('x-powered-by')).toBeNull()
    const automation = (await created.json()) as { id: string; nextRunAt: number | null }
    expect(automation.nextRunAt).toBeGreaterThan(Date.now())
    const patched = await owner.patch(`/api/automations/${automation.id}`, { enabled: false })
    expect(patched.status).toBe(200)
    expect(patched.headers.get('x-powered-by')).toBeNull()
    expect(((await patched.json()) as { nextRunAt: number | null }).nextRunAt).toBeNull()

    // Delete goes through Rust, then Node's internal cleanup removes the runs.
    const created2 = (await (
      await owner.post('/api/automations', {
        name: 'To delete',
        schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'UTC' },
        steps: [],
      })
    ).json()) as { id: string }
    await database.pg.query(
      `insert into automation_runs (id, automation_id, started_at, status) values ('del-run', $1, 1, 'ok')`,
      [created2.id],
    )
    const removed = await owner.delete(`/api/automations/${created2.id}`)
    expect(removed.status).toBe(200)
    expect(removed.headers.get('x-powered-by')).toBeNull()
    expect(await removed.json()).toEqual({ ok: true })
    expect(
      (await database.pg.query('select 1 from automation_runs where automation_id = $1', [created2.id])).length,
    ).toBe(0)

    writeFileSync(broken, '')
    process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    const away = await until(async () => {
      const res = await owner.get('/api/automations').catch(() => undefined)
      return res?.status === 503 ? res : undefined
    }, 'Node answers 503 for automations')
    expect(await away.json()).toEqual(AWAY)
    for (const [method, url, body] of [
      ['POST', '/api/automations', { name: 'Late' }],
      ['GET', `/api/automations/${automation.id}`, undefined],
      ['PATCH', `/api/automations/${automation.id}`, { name: 'Late' }],
      ['DELETE', `/api/automations/${automation.id}`, undefined],
      ['POST', `/api/automations/${automation.id}/run`, undefined],
    ] as const) {
      const res = await owner.req(url, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      expect(res.status, `${method} ${url}`).toBe(503)
      expect(await res.json(), `${method} ${url}`).toEqual(AWAY)
    }
    const kept = await database.pg.query<{ name: string; enabled: boolean }>(
      'select name, enabled from automations where id = $1',
      [automation.id],
    )
    expect(kept).toEqual([{ name: 'Rust workflow', enabled: false }])
  })
})
