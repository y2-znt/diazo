import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type OutgoingHttpHeaders } from 'node:http'
import { createServer as tcp } from 'node:net'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type Server } from './harness.ts'
import { differences, rustBinary, startRust, writtenBy, type Answer, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()

/* waiting for Rust to come back and for Node to take the port */
vi.setConfig({ testTimeout: 60_000 })

const json = <T = Record<string, unknown>>(answer: Answer) =>
  JSON.parse(Buffer.from(answer.body, 'latin1').toString()) as T
const idOf = async (client: Client) => ((await (await client.get('/api/me')).json()) as { id: string }).id

describe.skipIf(!binary).each(['node', 'rust'])('purge %s', (mode) => {
  let dir: string, database: Awaited<ReturnType<typeof startDatabase>>, server: Server
  const calls: string[] = []
  const broken = new Set<string>()
  const fake = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`)
    req.resume()
    if ([...broken].some((id) => req.url?.includes(id))) {
      res.writeHead(503, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { type: 'api_error', message: 'down' } }))
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'sub_x', object: 'subscription', status: 'canceled', items: { data: [] } }))
  })
  let env: Record<string, string>
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-purge-'))
    database = await startDatabase()
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
    const launcher = path.join(dir, 'rust')
    writeFileSync(
      launcher,
      `#!/bin/sh\necho $$ > '${dir}/pid'\nexport DATABASE_URL='${database.pg.url}'\nexec '${path.resolve(binary as string)}'\n`,
    )
    chmodSync(launcher, 0o755)
    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'events-secret-events-secret-events',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      SMTP_HOST: '',
      FAKE_STRIPE_PORT: String((fake.address() as AddressInfo).port),
      NODE_OPTIONS: `--import ${import.meta.dirname}/fakeStripe.mjs`,
      ...(mode === 'rust' ? { RUST_SERVER_BIN: launcher } : { RUST_SERVER_BIN: '' }),
    }
    server = await boot(env, undefined, inject('templateDir'))
  }, 240_000)
  afterAll(async () => {
    server?.stop()
    await server?.stopped
    fake.close()
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })
  const halt = async () => {
    await new Promise((r) => setTimeout(r, 400))
    server.stop()
    await server.stopped
  }
  const reboot = async () => {
    server = await boot({ ...env, PORT: String(server.port) }, undefined, inject('templateDir'))
  }
  it('G1 a canvas shared with a guest outlives its owner', async () => {
    const guest = await new Client(server).signUp('g-guest@test.dev', 'Guest')
    const solo = await new Client(server).signUp('g-solo@test.dev', 'Solo')
    const workspaceId = ((await (await solo.post('/api/workspaces', { name: 'G' })).json()) as { id: string }).id
    const mk = async (body: object) => ((await (await solo.post('/api/canvases', body)).json()) as { id: string }).id
    const inWs = await mk({ name: 'in', workspaceId })
    const outside = await mk({ name: 'out' })
    for (const id of [inWs, outside])
      expect((await solo.post(`/api/canvases/${id}/members`, { email: 'g-guest@test.dev' })).status).toBe(200)
    expect((await guest.get(`/api/canvases/${inWs}`)).status).toBe(200)
    const del = (await solo.post('/api/auth/delete-user', { password: 'password12345' })).status
    await new Promise((r) => setTimeout(r, 1500))
    const out = {
      del,
      inWs: (await guest.get(`/api/canvases/${inWs}`)).status,
      outside: (await guest.get(`/api/canvases/${outside}`)).status,
      row: (await database.pg.query('select id from canvases where id=$1', [inWs])).length,
    }
    console.log(`G1 ${mode}`, JSON.stringify(out))
    expect(out).toEqual({ del: 200, inWs: 200, outside: 200, row: 1 })
  })
  it('G2 a surviving canvas leaves the deleted workspace', async () => {
    const guest = await new Client(server).signUp('h-guest@test.dev', 'Guest')
    const former = await new Client(server).signUp('h-former@test.dev', 'Former')
    const solo = await new Client(server).signUp('h-solo@test.dev', 'Solo')
    const formerId = await idOf(former)
    const workspaceId = ((await (await solo.post('/api/workspaces', { name: 'H' })).json()) as { id: string }).id
    await solo.post(`/api/workspaces/${workspaceId}/members`, { email: 'h-former@test.dev' })
    const shared = ((await (await solo.post('/api/canvases', { name: 's', workspaceId })).json()) as { id: string }).id
    const theirs = ((await (await former.post('/api/canvases', { name: 't', workspaceId })).json()) as { id: string })
      .id
    expect((await solo.post(`/api/canvases/${shared}/members`, { email: 'h-guest@test.dev' })).status).toBe(200)
    expect((await solo.delete(`/api/workspaces/${workspaceId}/members/${formerId}`)).status).toBe(200)
    const del = (await solo.post('/api/auth/delete-user', { password: 'password12345' })).status
    await new Promise((r) => setTimeout(r, 1500))
    const rows = await database.pg.query(
      'select name, workspace_id w from canvases where id in ($1,$2) order by name',
      [shared, theirs],
    )
    const ws = (await database.pg.query('select id from workspaces where id=$1', [workspaceId])).length
    const view = [
      (await guest.get(`/api/canvases/${shared}`)).status,
      (await former.get(`/api/canvases/${theirs}`)).status,
    ]
    console.log(
      `G2 ${mode}`,
      JSON.stringify({ del, ws, rows, dead: rows.map((r) => (r as { w: string | null }).w === workspaceId), view }),
    )
    expect(rows).toEqual([
      { name: 's', w: null },
      { name: 't', w: null },
    ])
  })
})
