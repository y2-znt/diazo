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
      STRIPE_SECRET_KEY: 'sk_test_fake',
      STRIPE_WEBHOOK_SECRET: 'whsec_fake',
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
  const paid = async (name: string, sub: string, second?: string) => {
    const c = await new Client(server).signUp(`${name}@test.dev`, name)
    const id = ((await (await c.post('/api/workspaces', { name })).json()) as { id: string }).id
    await halt()
    await database.pg.query(
      "update workspaces set status='active', plan='team', interval='month', seats=1, stripe_customer_id='cus_x', stripe_subscription_id=$2 where id=$1",
      [id, sub],
    )
    if (second)
      await database.pg.query(
        "insert into workspace_members (workspace_id,user_id,role,added_by,added_at) values ($1,$2,'admin',$2,1)",
        [id, second],
      )
    await reboot()
    calls.length = 0
    return { c, id }
  }
  const drop = async (c: Client) => (await c.post('/api/auth/delete-user', { password: 'password12345' })).status
  const users = async (email: string) =>
    (await database.pg.query('select id from "user" where email=$1', [email])).length
  const seen = (sub: string) => calls.filter((x) => x === `DELETE /v1/subscriptions/${sub}`).length
  it('F3 Stripe down, then retry', async () => {
    const { c } = await paid('f3', 'sub_f3')
    broken.add('sub_f3')
    const first = await drop(c)
    const kept = await users('f3@test.dev')
    broken.clear()
    calls.length = 0
    const again = await drop(c)
    console.log(
      `F3 ${mode}`,
      JSON.stringify({ first, kept, again, cancelled: seen('sub_f3'), user: await users('f3@test.dev') }),
    )
    expect({ first, kept, again, cancelled: seen('sub_f3') }).toEqual({ first: 500, kept: 1, again: 200, cancelled: 1 })
  })
  it('F4 Stripe down, server restarts, then retry', async () => {
    const { c } = await paid('f4', 'sub_f4')
    broken.add('sub_f4')
    const first = await drop(c)
    await halt()
    broken.clear()
    calls.length = 0
    await reboot()
    const again = await drop(c)
    await new Promise((r) => setTimeout(r, 1500))
    console.log(
      `F4 ${mode}`,
      JSON.stringify({ first, again, cancelled: seen('sub_f4'), user: await users('f4@test.dev') }),
    )
    expect(seen('sub_f4')).toBeGreaterThan(0)
  })
  it('F5 one failed cancellation must not block another account', async () => {
    const other = await new Client(server).signUp('f5-other@test.dev', 'Other')
    const { c } = await paid('f5', 'sub_f5')
    broken.add('sub_f5')
    const first = await drop(c)
    const st = await drop(other)
    const user = await users('f5-other@test.dev')
    broken.clear()
    const again = await drop(c)
    console.log(`F5 ${mode}`, JSON.stringify({ first, other: st, otherStillThere: user, again }))
    expect(st).toBe(200)
  })
  it('F6 a transferred workspace keeps its subscription', async () => {
    const b = await new Client(server).signUp('f6-b@test.dev', 'B')
    const bid = await idOf(b)
    const { c, id } = await paid('f6', 'sub_f6', bid)
    const st = await drop(c)
    await new Promise((r) => setTimeout(r, 1500))
    const ws = (await database.pg.query('select owner_id, stripe_subscription_id s from workspaces where id=$1', [
      id,
    ])) as { owner_id: string; s: string }[]
    console.log(
      `F6 ${mode}`,
      JSON.stringify({ st, toB: ws[0]?.owner_id === bid, sub: ws[0]?.s, cancelled: seen('sub_f6') }),
    )
    expect({ st, o: ws[0]?.owner_id, c: seen('sub_f6') }).toEqual({ st: 200, o: bid, c: 0 })
  })
  const sub =
    "update workspaces set status='active', plan='team', interval='month', seats=1, stripe_customer_id='cus_x', stripe_subscription_id=$2 where id=$1"
  it('F7 Stripe still down at the second try: the subscription must not be lost', async () => {
    const { c } = await paid('f7', 'sub_f7')
    broken.add('sub_f7')
    const first = await drop(c)
    const second = await drop(c)
    const user = await users('f7@test.dev')
    await halt()
    broken.clear()
    calls.length = 0
    await reboot()
    const third = user ? await drop(c) : 0
    await new Promise((r) => setTimeout(r, 2000))
    console.log(`F7 ${mode}`, JSON.stringify({ first, second, user, third, cancelled: seen('sub_f7') }))
    expect(seen('sub_f7')).toBeGreaterThan(0)
  })
  it('F8 a refused deletion leaves the workspace and its canvases', async () => {
    const { c, id } = await paid('f8', 'sub_f8')
    const canvas = ((await (await c.post('/api/canvases', { name: 'mine', workspaceId: id })).json()) as { id: string })
      .id
    broken.add('sub_f8')
    const first = await drop(c)
    await new Promise((r) => setTimeout(r, 1000))
    const out = {
      first,
      user: await users('f8@test.dev'),
      ws: (await database.pg.query('select id from workspaces where id=$1', [id])).length,
      canvas: (await c.get(`/api/canvases/${canvas}`)).status,
    }
    broken.clear()
    console.log(`F8 ${mode}`, JSON.stringify(out))
    expect(out).toEqual({ first: 500, user: 1, ws: 1, canvas: 200 })
  })
  it('F9 a second workspace after a refusal keeps both subscriptions tracked', async () => {
    const { c } = await paid('f9', 'sub_f9a')
    broken.add('sub_f9a')
    broken.add('sub_f9b')
    const first = await drop(c)
    const made = await c.post('/api/workspaces', { name: 'again' })
    const id = ((await made.json()) as { id: string }).id
    await halt()
    await database.pg.query(sub, [id, 'sub_f9b'])
    await reboot()
    const second = await drop(c)
    broken.clear()
    await halt()
    calls.length = 0
    await reboot()
    const third = await drop(c)
    await new Promise((r) => setTimeout(r, 2000))
    const out = { a: seen('sub_f9a') > 0, b: seen('sub_f9b') > 0 }
    console.log(`F9 ${mode}`, JSON.stringify({ first, second, third, ...out }))
    expect(out).toEqual({ a: true, b: true })
  })
})
