/*
 * Whether a person's desktop agents take work, written by Rust (ADR 0019): the
 * same answers and rows as Node, whose memory keeps the runs. Rust has them
 * stopped before it writes an agent off, and has the waiting work looked at.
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

const AWAY = { error: 'the server is not available, try again' }
const DEVICE = '12345678-1234-4234-8234-123456789abc'
const CLAUDE = { agent: 'claude', url: '/api/local-agent', model: 'claude-opus-5-6', unset: 'sonnet' }
const AGENTS = [
  CLAUDE,
  { agent: 'devin', url: '/api/local-agent/acp/devin', model: 'swe-2-1', unset: 'default' },
  { agent: 'grok', url: '/api/local-agent/acp/grok', model: 'grok-5', unset: 'default' },
]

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

describe.skipIf(!binary)('Node and Rust write the same local agent preferences', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let user: Client
  let userId: string

  interface Row {
    agent: string
    enabled: boolean
    model: string
    effort: string | null
  }
  const rows = async (id = userId) => [
    ...(await database.pg.query<Row>(
      "select 'claude' as agent, enabled, model, effort from local_agent_preferences where user_id = $1",
      [id],
    )),
    ...(await database.pg.query<Row>(
      'select agent, enabled, model, effort from acp_agent_preferences where user_id = $1 order by agent',
      [id],
    )),
  ]
  const get = (port: number, url: string, cookie = user.header(), headers: OutgoingHttpHeaders = {}) =>
    ask(port, 'GET', url, { cookie, ...headers })
  const put = (port: number, url: string, body: unknown, cookie = user.header(), headers: OutgoingHttpHeaders = {}) =>
    ask(
      port,
      'PUT',
      url,
      { 'content-type': 'application/json', cookie, ...headers },
      typeof body === 'string' ? body : JSON.stringify(body),
    )
  const online = async (url: string) => (JSON.parse((await get(node.port, url)).body) as { online: boolean }).online
  /** With the models it lists: Devin is online only once it has said them. */
  const desktopPolls = async (url: string) => {
    const polled = await user.post(`${url}/poll`, { deviceId: DEVICE, catalog: [] })
    expect(polled.status).toBe(200)
  }
  /** A wake is sent in the background: one may still come from the test before. */
  const stops = () => middle.asked.filter((url) => url.endsWith('/stop'))
  const stopped = (agent: string) => `/internal/users/${userId}/local-agents/${agent}/stop`

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-agents-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
    }
    node = await boot(env, undefined, inject('templateDir'))
    user = await new Client(node).signUp('agents@test.dev', 'Agents')
    userId = ((await (await user.get('/api/me')).json()) as { id: string }).id
    middle = await startMiddle(() => node.port)
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: middle.url },
    })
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

  it.each(AGENTS)('gives the same answers and writes the same row for $agent', async ({ agent, url, model, unset }) => {
    const own = async () => (await rows()).filter((row) => row.agent === agent)
    const initial = await get(rust.port, url)
    expect(writtenBy(initial)).toBe('rust')
    expect(differences(await get(node.port, url), initial)).toEqual(['header:x-powered-by'])
    expect(JSON.parse(initial.body)).toEqual({ enabled: false, model: unset, online: false })

    for (const body of [
      { enabled: true, model, effort: 'high', extra: 1 },
      { effort: 'low', model: 'default', enabled: true },
      { enabled: false, model },
    ]) {
      const byNode = await put(node.port, url, body)
      const nodeRow = await own()
      await (agent === 'claude'
        ? database.pg.query('delete from local_agent_preferences where user_id = $1', [userId])
        : database.pg.query('delete from acp_agent_preferences where user_id = $1 and agent = $2', [userId, agent]))
      for (const time of ['created', 'updated']) {
        const byRust = await put(rust.port, url, body)
        expect(byRust.status, time).toBe(200)
        expect(writtenBy(byRust)).toBe('rust')
        expect(differences(byNode, byRust), time).toEqual(['header:x-powered-by'])
        expect(await own(), time).toEqual(nodeRow)
      }
      expect(differences(await get(node.port, url), await get(rust.port, url))).toEqual(['header:x-powered-by'])
    }
  })

  it.each(AGENTS)('reads an old $agent row as Node does', async ({ agent, url }) => {
    if (agent === 'claude')
      await database.pg.query(
        "update local_agent_preferences set model = 'Old Model', effort = 'ultra' where user_id = $1",
        [userId],
      )
    else
      await database.pg.query(
        "update acp_agent_preferences set model = 'Old Model', effort = 'ultra' where user_id = $1 and agent = $2",
        [userId, agent],
      )
    const byRust = await get(rust.port, url)
    expect(byRust.status).toBe(200)
    expect(differences(await get(node.port, url), byRust)).toEqual(['header:x-powered-by'])
  })

  it.each(AGENTS)(
    'stops the runs of $agent switched off, and wakes the waiting work',
    async ({ agent, url, model }) => {
      await put(rust.port, url, { enabled: true, model })
      const wake = `/internal/users/${userId}/wake`
      await until(async () => middle.asked.includes(wake) || undefined, 'Rust wakes the work')
      expect(stops()).toEqual([])

      await desktopPolls(url)
      expect(await online(url)).toBe(true)
      const seen = await get(rust.port, url)
      expect(JSON.parse(seen.body)).toMatchObject({ online: true })
      expect(differences(await get(node.port, url), seen)).toEqual(['header:x-powered-by'])

      middle.asked.length = 0
      expect((await put(rust.port, url, { enabled: false, model })).status).toBe(200)
      expect(await online(url)).toBe(false)
      expect(stops()).toEqual([stopped(agent)])
      await until(
        async () => middle.asked.lastIndexOf(wake) > middle.asked.indexOf(stopped(agent)) || undefined,
        'Rust wakes the work after the stop',
      )
    },
  )

  it('writes nothing when Node could not stop the runs', async () => {
    const { url, model } = CLAUDE
    await put(rust.port, url, { enabled: true, model })
    const before = await rows()
    middle.failsWith = 500
    const refused = await put(rust.port, url, { enabled: false, model })
    expect(refused.status).toBe(503)
    expect(JSON.parse(refused.body)).toEqual(AWAY)
    expect(await rows()).toEqual(before)
    // it cannot say who is online either
    const read = await get(rust.port, url)
    expect(read.status).toBe(503)
    expect(JSON.parse(read.body)).toEqual(AWAY)
    // waking the work is no reason to refuse
    const saved = await put(rust.port, url, { enabled: true, model: 'opus' })
    expect(saved.status).toBe(200)
    expect((await rows())[0]).toMatchObject({ enabled: true, model: 'opus' })
  })

  it('answers 503 when Node takes too long to say who is online', async () => {
    let release = () => {}
    middle.holds = [{ match: /\/local-agents\/claude$/, release: new Promise((resolve) => (release = resolve)) }]
    const read = await get(rust.port, CLAUDE.url)
    release()
    expect(read.status).toBe(503)
    expect(JSON.parse(read.body)).toEqual(AWAY)
    expect(rust.log()).toContain('desktop not known, node did not answer')
  })

  it('finishes switching off for a browser that left', async () => {
    const { agent, url, model } = CLAUDE
    await put(rust.port, url, { enabled: true, model })
    let release = () => {}
    middle.holds = [{ match: /\/stop$/, release: new Promise((resolve) => (release = resolve)) }]
    const leaving = request({
      host: '127.0.0.1',
      port: rust.port,
      method: 'PUT',
      path: url,
      headers: { 'content-type': 'application/json', cookie: user.header() },
    })
    leaving.on('error', () => {})
    leaving.end(JSON.stringify({ enabled: false, model }))
    await until(async () => middle.asked.includes(stopped(agent)) || undefined, 'Rust asks to stop the runs')
    expect((await rows())[0]).toMatchObject({ enabled: true })
    leaving.destroy()
    await new Promise((resolve) => setTimeout(resolve, 200))
    release()
    await until(async () => (await rows())[0]?.enabled === false || undefined, 'the agent is off')
  })

  it.each(AGENTS)('refuses a bad $agent body the same way and writes nothing', async ({ url, agent }) => {
    const before = await rows()
    for (const body of [
      {},
      [],
      { enabled: true },
      { enabled: 'true', model: 'default' },
      { enabled: true, model: 'Bad Model' },
      { enabled: true, model: 'default\n' },
      { enabled: true, model: 'default', effort: null },
      { enabled: true, model: 'default', effort: 'none' },
      ...(agent === 'grok' ? [{ enabled: true, model: 'default', effort: 'max' }] : []),
    ]) {
      const byRust = await put(rust.port, url, body)
      expect(byRust.status, JSON.stringify(body)).toBe(400)
      expect(writtenBy(byRust)).toBe('rust')
      expect(differences(await put(node.port, url, body), byRust)).toEqual(['header:x-powered-by'])
    }
    expect((await put(rust.port, url, '{"enabled":')).status).toBe(400)
    expect(await rows()).toEqual(before)
    expect(stops()).toEqual([])
  })

  it('leaves the other addresses to Node, and its internal ones to who has the secret', async () => {
    const unknown = await get(rust.port, '/api/local-agent/acp/other')
    expect(unknown.status).toBe(404)
    expect(writtenBy(unknown)).toBe('node')
    const polled = await ask(
      rust.port,
      'POST',
      '/api/local-agent/poll',
      { 'content-type': 'application/json', cookie: user.header() },
      JSON.stringify({ deviceId: DEVICE }),
    )
    expect(polled.status).toBe(200)
    expect(writtenBy(polled)).toBe('node')

    const secret = { 'x-diazo-secret': 'guess' }
    for (const [method, url] of [
      ['GET', `/internal/users/${userId}/local-agents/claude`],
      ['POST', stopped('claude')],
      ['POST', `/internal/users/${userId}/wake`],
    ] as const) {
      expect((await ask(node.port, method, url, { cookie: user.header() })).status, url).toBe(404)
      expect((await ask(node.port, method, url, secret)).status, url).toBe(404)
    }
  })

  it('answers 304 to a GET that already has the answer, and never to a PUT', async () => {
    const { url } = CLAUDE
    const tag = { 'if-none-match': String((await get(rust.port, url)).headers.etag) }
    expect((await get(rust.port, url, user.header(), tag)).status).toBe(304)
    expect((await get(node.port, url, user.header(), tag)).status).toBe(304)
    expect((await put(rust.port, url, { enabled: true, model: 'opus' }, user.header(), tag)).status).toBe(200)
  })

  it('lets Node answer who has no session, would be extended, or views as someone else', async () => {
    const { url } = CLAUDE
    const wanted = { enabled: true, model: 'haiku' }
    const forged = await put(rust.port, url, wanted, 'better-auth.session_token=forged')
    expect(forged.status).toBe(401)
    expect(writtenBy(forged)).toBe('node')

    const boss = await new Client(node).signUp('boss@test.dev', 'Boss')
    expect((await boss.post('/api/auth/admin/impersonate-user', { userId })).status).toBe(200)
    const before = await rows()
    const denied = await put(rust.port, url, wanted, boss.header())
    expect(denied.status).toBe(403)
    expect(writtenBy(denied)).toBe('node')
    expect(await rows()).toEqual(before)

    // a session past a day that is remembered: better-auth moves its end
    await database.pg.query('update "session" set expires_at = now() + interval \'5 days\'')
    const extended = await put(rust.port, url, wanted)
    expect(extended.status).toBe(200)
    expect(writtenBy(extended)).toBe('node')
    expect((await rows())[0]).toMatchObject(wanted)
  })
})

describe.skipIf(!binary)("with Rust in front, local agent preferences are Rust's", () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server
  let pids: string
  let broken: string
  let user: Client

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-agents-front-'))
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
    user = await new Client(server).signUp('front-agents@test.dev', 'Front')
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes through Rust, then answers 503 from Node, which still takes the polls', async () => {
    for (const { url, model } of AGENTS) {
      const written = await user.put(url, { enabled: true, model })
      expect(written.status).toBe(200)
      expect(written.headers.get('x-powered-by')).toBeNull()
      expect(await written.json()).toEqual({ enabled: true, model })
    }

    writeFileSync(broken, '')
    process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    for (const { url, model } of AGENTS) {
      const away = await until(async () => {
        const res = await user.get(url).catch(() => undefined)
        return res?.status === 503 ? res : undefined
      }, `Node answers 503 for ${url}`)
      expect(await away.json()).toEqual(AWAY)
      expect((await user.put(url, { enabled: false, model })).status).toBe(503)
      const polled = await user.post(`${url}/poll`, { deviceId: DEVICE })
      expect(polled.status).toBe(200)
      expect(await polled.json()).toMatchObject({ enabled: true })
    }
    expect((await user.get('/api/local-agent/acp/other')).status).toBe(404)
  })
})
