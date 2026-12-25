/*
 * Which connection work without a pick runs on, written by Rust (ADR 0019):
 * the same answers and rows as Node, which still holds the accounts and gives
 * Rust the Settings view to answer with.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest'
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

/* waiting for Rust to come back and for Node to take the port */
vi.setConfig({ testTimeout: 60_000 })

const URL = '/api/agent-runners/default'
const AWAY = { error: 'the server is not available, try again' }
const CUSTOM = 'custom:abcdefgh12'
/** Enough models for an answer that is packed, and not ASCII. */
const CUSTOM_CONFIG = {
  name: 'Modèles maison ✓',
  apiType: 'openai-chat',
  baseUrl: 'https://models.example.com/v1',
  models: Array.from({ length: 30 }, (_, i) => ({ id: `model-${i}`, name: `Modèle ${i}`, vision: i % 2 === 0 })),
}

function put(
  port: number,
  body: unknown,
  cookie: string,
  headers: OutgoingHttpHeaders = {},
  url = URL,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port,
        method: 'PUT',
        path: url,
        headers: { 'content-type': 'application/json', cookie, ...headers },
      },
      (res) => {
        let text = ''
        res.setEncoding('latin1')
        res.on('data', (chunk: string) => (text += chunk))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
      },
    )
    outgoing.on('error', reject)
    outgoing.end(typeof body === 'string' ? body : JSON.stringify(body))
  })
}

describe.skipIf(!binary)('Node and Rust write the same default connection', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let user: Client
  let userId: string

  const stored = async () =>
    (
      await database.pg.query<{ provider: string; updated_at: string }>(
        'select provider, updated_at from agent_defaults where user_id = $1',
        [userId],
      )
    )[0]
  const forget = () => database.pg.query('delete from agent_defaults where user_id = $1', [userId])
  const connect = (kind: string, enabled: boolean, custom: unknown = null) =>
    database.pg.query(
      `insert into model_accounts (user_id, kind, enabled, email, custom, connected_at, updated_at)
       values ($1, $2, $3, 'me@test.dev', $4, 1, 1)`,
      [userId, kind, enabled, custom && JSON.stringify(custom)],
    )
  const view = (provider: string) => `/internal/users/${userId}/default/${provider}`
  const asked = () => middle.asked.map(decodeURIComponent)
  const wake = () => `/internal/users/${userId}/wake`

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-default-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
    }
    node = await boot(env, undefined, inject('templateDir'))
    user = await new Client(node).signUp('default@test.dev', 'Default')
    userId = ((await (await user.get('/api/me')).json()) as { id: string }).id
    middle = await startMiddle(() => node.port)
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: middle.url },
    })
    await connect('openai-key', true)
    await connect('gemini-key', false)
    await connect(CUSTOM, true, CUSTOM_CONFIG)
    await connect('custom:broken1234', true, { name: '' })
    expect((await user.put('/api/local-agent', { enabled: true, model: 'opus' })).status).toBe(200)
    expect((await user.put('/api/local-agent/acp/grok', { enabled: true, model: 'default' })).status).toBe(200)
  }, 240_000)

  afterEach(() => {
    middle.failsWith = undefined
    middle.holds = []
    middle.asked.length = 0
  })

  afterAll(async () => {
    rust?.child.kill()
    middle?.close()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it.each(['claude-local', 'grok-local', 'openai-key', CUSTOM])(
    'gives the same view and writes the same row for %s',
    async (provider) => {
      await forget()
      const byNode = await put(node.port, { provider }, user.header())
      expect(byNode.status).toBe(200)
      expect(JSON.parse(byNode.body)).toMatchObject({ default: provider })
      expect((await stored())?.provider).toBe(provider)
      await forget()
      for (const time of ['created', 'updated']) {
        const before = Date.now()
        const byRust = await put(rust.port, { provider, extra: 1 }, user.header())
        expect(writtenBy(byRust), time).toBe('rust')
        expect(differences(byNode, byRust), time).toEqual(['header:x-powered-by'])
        const row = await stored()
        expect(row?.provider, time).toBe(provider)
        expect(Number(row?.updated_at), time).toBeGreaterThanOrEqual(before)
        expect(Number(row?.updated_at), time).toBeLessThanOrEqual(Date.now())
      }
      // what the row says once it is read back
      const settings = await user.get('/api/model-account')
      expect(await settings.json()).toEqual(JSON.parse(Buffer.from(byNode.body, 'latin1').toString()))
      await until(async () => middle.asked.includes(wake()) || undefined, 'Rust wakes the work')
      expect(asked()).toContain(view(provider))
    },
  )

  it('packs the view for a browser that takes gzip', async () => {
    const gzip = { 'accept-encoding': 'gzip' }
    const byNode = await put(node.port, { provider: CUSTOM }, user.header(), gzip)
    const byRust = await put(rust.port, { provider: CUSTOM }, user.header(), gzip)
    expect(byNode.headers['content-encoding']).toBe('gzip')
    expect(byRust.headers['content-encoding']).toBe('gzip')
    expect(byRust.headers.etag).toBe(byNode.headers.etag)
    await until(async () => middle.asked.includes(wake()) || undefined, 'Rust wakes the work')
  })

  it('refuses the same connections the same way, and writes nothing', async () => {
    await put(rust.port, { provider: 'openai-key' }, user.header())
    await until(async () => middle.asked.includes(wake()) || undefined, 'Rust wakes the work')
    middle.asked.length = 0
    const before = await stored()
    for (const [body, error] of [
      [{}, 'unknown connection'],
      [[], 'unknown connection'],
      [{ provider: null }, 'unknown connection'],
      [{ provider: 'other' }, 'unknown connection'],
      [{ provider: 'elevenlabs-key' }, 'unknown connection'],
      [{ provider: 'custom:short' }, 'unknown connection'],
      [{ provider: '../wake' }, 'unknown connection'],
      [{ provider: 'gemini-key' }, 'connect and switch that on first'],
      [{ provider: 'kimi-key' }, 'connect and switch that on first'],
      [{ provider: 'devin-local' }, 'connect and switch that on first'],
      [{ provider: 'custom:unknown1234' }, 'connect and switch that on first'],
      [{ provider: 'custom:broken1234' }, 'connect and switch that on first'],
    ] as const) {
      const byRust = await put(rust.port, body, user.header())
      expect(byRust.status, JSON.stringify(body)).toBe(400)
      expect(JSON.parse(byRust.body), JSON.stringify(body)).toEqual({ error })
      expect(writtenBy(byRust)).toBe('rust')
      expect(differences(await put(node.port, body, user.header()), byRust)).toEqual(['header:x-powered-by'])
    }
    expect((await put(rust.port, '{"provider":', user.header())).status).toBe(400)
    expect(await stored()).toEqual(before)
    expect(middle.asked).not.toContain(wake())
  })

  it('writes nothing when Node does not give the view', async () => {
    await put(rust.port, { provider: 'openai-key' }, user.header())
    const before = await stored()
    middle.failsWith = 500
    const refused = await put(rust.port, { provider: CUSTOM }, user.header())
    expect(refused.status).toBe(503)
    expect(JSON.parse(refused.body)).toEqual(AWAY)

    middle.failsWith = undefined
    let release = () => {}
    middle.holds = [{ match: /\/default\//, release: new Promise((resolve) => (release = resolve)) }]
    const late = await put(rust.port, { provider: CUSTOM }, user.header())
    release()
    expect(late.status).toBe(503)
    expect(JSON.parse(late.body)).toEqual(AWAY)
    expect(await stored()).toEqual(before)
    expect(rust.log()).toContain('default connection not changed, node did not answer')
  })

  it('answers 500 and wakes nothing when the row cannot be written', async () => {
    await database.pg.query('alter table agent_defaults rename to agent_defaults_away')
    try {
      const refused = await put(rust.port, { provider: 'openai-key' }, user.header())
      expect(refused.status).toBe(500)
      expect(differences(await put(node.port, { provider: 'openai-key' }, user.header()), refused)).toEqual([
        'header:x-powered-by',
      ])
      expect(asked()).toEqual([view('openai-key')])
    } finally {
      await database.pg.query('alter table agent_defaults_away rename to agent_defaults')
    }
  })

  it('gives the view only to who has the secret', async () => {
    const callers: Record<string, string>[] = [{ cookie: user.header() }, { 'x-diazo-secret': 'guess' }]
    for (const headers of callers) {
      const res = await fetch(`${node.base}${view('openai-key')}`, { headers })
      expect(res.status).toBe(404)
      expect(await res.text()).toBe('')
    }
  })

  it('lets Node answer who has no session, would be extended, or views as someone else', async () => {
    const forged = await put(rust.port, { provider: CUSTOM }, 'better-auth.session_token=forged')
    expect(forged.status).toBe(401)
    expect(writtenBy(forged)).toBe('node')

    const boss = await new Client(node).signUp('boss@test.dev', 'Boss')
    expect((await boss.post('/api/auth/admin/impersonate-user', { userId })).status).toBe(200)
    const before = await stored()
    const denied = await put(rust.port, { provider: CUSTOM }, boss.header())
    expect(denied.status).toBe(403)
    expect(writtenBy(denied)).toBe('node')
    expect(await stored()).toEqual(before)

    // a session past a day that is remembered: better-auth moves its end
    await database.pg.query('update "session" set expires_at = now() + interval \'5 days\'')
    const extended = await put(rust.port, { provider: CUSTOM }, user.header())
    expect(extended.status).toBe(200)
    expect(writtenBy(extended)).toBe('node')
    expect((await stored())?.provider).toBe(CUSTOM)
  })
})

describe.skipIf(!binary)("with Rust in front, the default connection is Rust's", () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server
  let pids: string
  let broken: string
  let user: Client

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-default-front-'))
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
        BETTER_AUTH_SECRET: 'front-secret-front-secret-front-secret',
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      },
      undefined,
      inject('templateDir'),
    )
    user = await new Client(server).signUp('front-default@test.dev', 'Front')
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes through Rust, then answers 503 from Node, which still lists the accounts', async () => {
    expect((await user.put('/api/local-agent', { enabled: true, model: 'opus' })).status).toBe(200)
    const written = await user.put(URL, { provider: 'claude-local' })
    expect(written.status).toBe(200)
    expect(written.headers.get('x-powered-by')).toBeNull()
    expect(await written.json()).toMatchObject({ accounts: [], default: 'claude-local' })

    writeFileSync(broken, '')
    process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    const away = await until(async () => {
      const res = await user.put(URL, { provider: 'claude-local' }).catch(() => undefined)
      return res?.status === 503 ? res : undefined
    }, 'Node answers 503')
    expect(await away.json()).toEqual(AWAY)
    const settings = await user.get('/api/model-account')
    expect(settings.status).toBe(200)
    expect(await settings.json()).toMatchObject({ default: 'claude-local' })
  })
})
