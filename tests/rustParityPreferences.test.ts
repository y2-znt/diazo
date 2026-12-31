/*
 * The person's own model menu, written by Rust (ADR 0019): Node and Rust give
 * the same answers and write the same rows, and a refused or broken request
 * writes nothing. With Rust in front, Rust owns the table: Node answers 503
 * while it holds the port itself, and the account purge goes through Rust.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { RUNNER_PROVIDERS } from '../shared/agentRunner.ts'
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

/** With a body, which `send` in the rig does not carry. */
function ask(
  port: number,
  method: string,
  url: string,
  headers: OutgoingHttpHeaders = {},
  body?: string | Buffer,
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

const json = (body: unknown) => (typeof body === 'string' ? body : JSON.stringify(body))

interface Row {
  favorites: unknown
  last_pick: unknown
  updated_at: number
}

describe.skipIf(!binary)('Node and Rust write the same model preferences', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let user: Client
  let userId: string

  /** The verified row, its generated `updated_at` left out. */
  async function rowOf(id: string): Promise<Row | undefined> {
    const rows = await database.pg.query<{ favorites: string; last_pick: string | null; updated_at: string }>(
      'select favorites::text as favorites, last_pick::text as last_pick, updated_at::text as updated_at from agent_preferences where user_id = $1',
      [id],
    )
    const first = rows[0]
    if (!first) return undefined
    return {
      favorites: JSON.parse(first.favorites),
      last_pick: first.last_pick === null ? null : JSON.parse(first.last_pick),
      updated_at: Number(first.updated_at),
    }
  }
  /** Everything a refused request must leave untouched, timestamp included. */
  const untouched = (id: string) =>
    database.pg.query(
      'select favorites::text, last_pick::text, updated_at::text from agent_preferences where user_id = $1',
      [id],
    )

  const get = (port: number, url: string, cookie?: string, headers: OutgoingHttpHeaders = {}) =>
    ask(port, 'GET', url, { ...(cookie ? { cookie } : {}), ...headers })
  const put = (
    port: number,
    url: string,
    cookie: string | undefined,
    body: unknown,
    headers: OutgoingHttpHeaders = {},
  ) =>
    ask(port, 'PUT', url, { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, json(body))

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-prefs-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
    }
    node = await boot(env, undefined, inject('templateDir'))
    user = await new Client(node).signUp('prefs@test.dev', 'Prefs')
    const me = (await (await user.get('/api/me')).json()) as { id: string }
    userId = me.id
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

  it('gives the same answers and writes the same row as Node', async () => {
    const favorites = {
      favorites: [
        { provider: 'chatgpt', model: ' gpt-5 ' },
        { provider: 'custom:abcd1234', model: 'my-model' },
        { provider: 'chatgpt', model: 'gpt-5' },
      ],
    }
    const favUrl = '/api/agent-preferences/favorites'

    const byNode = await put(node.port, favUrl, user.header(), favorites)
    expect(byNode.status).toBe(200)
    const rowAfterNode = await rowOf(userId)
    const byRust = await put(rust.port, favUrl, user.header(), favorites)
    expect(writtenBy(byRust)).toBe('rust')
    expect(differences(byNode, byRust)).toEqual(['header:x-powered-by'])
    const rowAfterRust = await rowOf(userId)
    expect(rowAfterRust).toBeDefined()
    expect({ ...rowAfterRust, updated_at: 0 }).toEqual({ ...rowAfterNode, updated_at: 0 })
    expect(rowAfterRust!.updated_at).toBeGreaterThanOrEqual(rowAfterNode!.updated_at)
    expect(rowAfterRust!.favorites).toEqual([
      { provider: 'chatgpt', model: 'gpt-5' },
      { provider: 'custom:abcd1234', model: 'my-model' },
    ])

    const readNode = await get(node.port, '/api/agent-preferences', user.header())
    const readRust = await get(rust.port, '/api/agent-preferences', user.header())
    expect(writtenBy(readRust)).toBe('rust')
    expect(differences(readNode, readRust)).toEqual(['header:x-powered-by'])
    expect(JSON.parse(readRust.body)).toEqual({
      favorites: [
        { provider: 'chatgpt', model: 'gpt-5' },
        { provider: 'custom:abcd1234', model: 'my-model' },
      ],
    })

    const pick = { pick: { provider: 'claude-local', model: 'claude-4', effort: 'xhigh' } }
    const pickUrl = '/api/agent-preferences/last-pick'
    const pickRust = await put(rust.port, pickUrl, user.header(), pick)
    expect(writtenBy(pickRust)).toBe('rust')
    expect(JSON.parse(pickRust.body)).toEqual({
      favorites: [
        { provider: 'chatgpt', model: 'gpt-5' },
        { provider: 'custom:abcd1234', model: 'my-model' },
      ],
      lastPick: { provider: 'claude-local', model: 'claude-4', effort: 'max' },
    })
    const pickNodeSame = await put(node.port, pickUrl, user.header(), pick)
    expect(differences(pickRust, pickNodeSame)).toEqual(['header:x-powered-by'])
    const pickNode = await put(node.port, pickUrl, user.header(), { pick: { provider: 'chatgpt', model: 'gpt-5' } })
    expect(pickNode.status).toBe(200)
    // what Node wrote, Rust reads back
    const afterNode = await get(rust.port, '/api/agent-preferences', user.header())
    expect(JSON.parse(afterNode.body)).toEqual({
      favorites: [
        { provider: 'chatgpt', model: 'gpt-5' },
        { provider: 'custom:abcd1234', model: 'my-model' },
      ],
      lastPick: { provider: 'chatgpt', model: 'gpt-5' },
    })
  })

  it('refuses a bad body the same way and writes nothing', async () => {
    const favUrl = '/api/agent-preferences/favorites'
    const pickUrl = '/api/agent-preferences/last-pick'
    await put(rust.port, pickUrl, user.header(), { pick: { provider: 'chatgpt', model: 'gpt-5' } })
    const before = await untouched(userId)

    const bad: [string, unknown, string][] = [
      [favUrl, {}, 'favorites must be a list'],
      [favUrl, { favorites: 'x' }, 'favorites must be a list'],
      [favUrl, { favorites: [{ provider: 'nope', model: 'm' }] }, 'each favourite names a connection and a model'],
      [favUrl, { favorites: [{ provider: 'chatgpt', model: '  ' }] }, 'each favourite names a connection and a model'],
      [
        favUrl,
        { favorites: Array.from({ length: 31 }, (_, i) => ({ provider: 'chatgpt', model: `m${i}` })) },
        'at most 30 favourites',
      ],
      [pickUrl, { pick: { provider: 'chatgpt' } }, 'a pick names a connection and a model'],
      [pickUrl, {}, 'a pick names a connection and a model'],
    ]
    for (const [url, body, error] of bad) {
      const byNode = await put(node.port, url, user.header(), body)
      const byRust = await put(rust.port, url, user.header(), body)
      expect(byRust.status, `${url} ${JSON.stringify(body)}`).toBe(400)
      expect(differences(byNode, byRust)).toEqual(['header:x-powered-by'])
      expect(JSON.parse(byRust.body)).toEqual({ error })
    }

    // a content type that is not JSON: Node reads no body at all
    const plain = await ask(
      rust.port,
      'PUT',
      favUrl,
      { 'content-type': 'text/plain', cookie: user.header() },
      '{"favorites":[]}',
    )
    const plainNode = await ask(
      node.port,
      'PUT',
      favUrl,
      { 'content-type': 'text/plain', cookie: user.header() },
      '{"favorites":[]}',
    )
    expect(plain.status).toBe(400)
    expect(differences(plainNode, plain)).toEqual(['header:x-powered-by'])
    expect(JSON.parse(plain.body)).toEqual({ error: 'favorites must be a list' })

    // express.json() reads application/json only, not +json suffixes
    for (const type of ['application/vnd.api+json', 'application/merge-patch+json']) {
      const vendor = await put(rust.port, favUrl, user.header(), { favorites: [] }, { 'content-type': type })
      const vendorNode = await put(node.port, favUrl, user.header(), { favorites: [] }, { 'content-type': type })
      expect(vendorNode.status).toBe(400)
      expect(vendor.status).toBe(400)
      expect(differences(vendorNode, vendor)).toEqual(['header:x-powered-by'])
      expect(JSON.parse(vendor.body)).toEqual({ error: 'favorites must be a list' })
    }

    // broken JSON: both refuse it; Express answers with its own error page
    const broken = await put(rust.port, favUrl, user.header(), '{"favorites": [')
    const brokenNode = await put(node.port, favUrl, user.header(), '{"favorites": [')
    expect(brokenNode.status).toBe(400)
    expect(broken.status).toBe(400)

    expect(await untouched(userId)).toEqual(before)
  })

  it('reads or refuses an odd body as Express does', async () => {
    const favUrl = '/api/agent-preferences/favorites'
    const type = 'application/json'
    const favorites = (model: string) => JSON.stringify({ favorites: [{ provider: 'chatgpt', model }] })
    const cases: [string, number, OutgoingHttpHeaders, string | Buffer][] = [
      ['a quoted charset', 200, { 'content-type': `${type}; charset="UTF-8"` }, favorites('quoted')],
      ['identity', 200, { 'content-type': type, 'content-encoding': 'Identity' }, favorites('identity')],
      ['a byte order mark', 200, { 'content-type': type }, `\ufeff${favorites('bom')}`],
      ['broken UTF-8', 200, { 'content-type': type }, Buffer.from(favorites('caf\xe9'), 'latin1')],
      ['another charset', 415, { 'content-type': `${type}; charset=iso-8859-1` }, favorites('latin1')],
      ['an unknown charset', 415, { 'content-type': `${type}; charset=utf-9` }, favorites('utf-9')],
      ['an unknown encoding', 415, { 'content-type': type, 'content-encoding': 'zstd' }, favorites('zstd')],
      ['two byte order marks', 400, { 'content-type': type }, `\ufeff\ufeff${favorites('two')}`],
      ['only spaces', 400, { 'content-type': type }, '  '],
      ['an empty charset', 200, { 'content-type': `${type}; charset=""` }, favorites('empty')],
      ['the last charset', 200, { 'content-type': `${type}; charset=latin1; charset=utf-8` }, favorites('last')],
      ['an escaped charset', 200, { 'content-type': `${type}; charset="utf\\-8"` }, favorites('escaped')],
      ['a charset inside a value', 200, { 'content-type': `${type}; x="a;charset=latin1"` }, favorites('inside')],
      ['a value past ASCII', 200, { 'content-type': `${type}; x="é"` }, favorites('past')],
      ['an empty encoding', 200, { 'content-type': type, 'content-encoding': '' }, favorites('no-encoding')],
      ['two encodings', 415, { 'content-type': type, 'Content-Encoding': ['identity', 'gzip'] }, favorites('both')],
      ['a last semicolon', 400, { 'content-type': `${type};` }, favorites('semicolon')],
      ['a charset without a value', 400, { 'content-type': `${type}; charset=` }, favorites('no-value')],
      ['a tab after the type', 400, { 'content-type': `${type}\t; charset=utf-8` }, favorites('tab')],
      ['no body in latin1', 415, { 'content-type': `${type}; charset=latin1`, 'content-length': '0' }, ''],
      ['no body', 400, { 'content-type': type, 'content-length': '0' }, ''],
    ]
    for (const [name, status, headers, body] of cases) {
      const seen = []
      for (const [server, port] of [
        ['node', node.port],
        ['rust', rust.port],
      ] as const) {
        await put(node.port, favUrl, user.header(), { favorites: [] })
        const answer = await ask(port, 'PUT', favUrl, { cookie: user.header(), ...headers }, body)
        expect(answer.status, `${name}, ${server}`).toBe(status)
        expect(writtenBy(answer), name).toBe(server)
        seen.push((await rowOf(userId))?.favorites)
      }
      expect(seen[1], name).toEqual(seen[0])
      expect(seen[0], name).toHaveLength(status === 200 ? 1 : 0)
    }
  })

  it('lets Node answer who has no session, or a session Node would extend', async () => {
    const favUrl = '/api/agent-preferences/favorites'
    for (const cookie of [undefined, 'better-auth.session_token=forged']) {
      const byNode = await put(node.port, favUrl, cookie, { favorites: [] })
      const byRust = await put(rust.port, favUrl, cookie, { favorites: [] })
      expect(differences(byNode, byRust)).toEqual([])
      expect(byRust.status).toBe(401)
      expect(JSON.parse(byRust.body)).toEqual({ error: 'unauthorized' })
      expect(writtenBy(byRust)).toBe('node')
    }

    // a session past a day that is remembered: better-auth moves its end
    await database.pg.query('update "session" set expires_at = now() + interval \'5 days\'')
    const byRust = await put(rust.port, favUrl, user.header(), { favorites: [{ provider: 'chatgpt', model: 'gpt-5' }] })
    expect(byRust.status).toBe(200)
    expect(writtenBy(byRust)).toBe('node')
    expect(await rowOf(userId)).toBeDefined()
  })

  it('leaves a view as someone else to Node, and takes every connection it names', async () => {
    const favUrl = '/api/agent-preferences/favorites'
    const boss = await new Client(node).signUp('boss@test.dev', 'Boss')
    expect((await boss.post('/api/auth/admin/impersonate-user', { userId })).status).toBe(200)

    const before = await untouched(userId)
    const putNode = await put(node.port, favUrl, boss.header(), { favorites: [] })
    const putRust = await put(rust.port, favUrl, boss.header(), { favorites: [] })
    expect(putNode.status).toBe(403)
    expect(differences(putNode, putRust)).toEqual([])
    expect(writtenBy(putRust)).toBe('node')
    expect(await untouched(userId)).toEqual(before)

    const readNode = await get(node.port, '/api/agent-preferences', boss.header())
    const readRust = await get(rust.port, '/api/agent-preferences', boss.header())
    expect(readRust.status).toBe(200)
    expect(differences(readNode, readRust)).toEqual([])
    await boss.post('/api/auth/admin/stop-impersonating')

    // the list of connections Rust knows follows shared/agentRunner.ts
    const favorites = [...RUNNER_PROVIDERS, 'custom:abcd1234'].map((provider) => ({ provider, model: 'm' }))
    const all = await put(rust.port, favUrl, user.header(), { favorites })
    expect(all.status).toBe(200)
    expect(JSON.parse(all.body).favorites).toEqual(favorites)
  })

  it('answers 304 to a GET that already has the answer, and never to a PUT', async () => {
    const read = await get(rust.port, '/api/agent-preferences', user.header())
    const tag = read.headers.etag
    expect(tag).toBeTruthy()
    const nodeAgain = await get(node.port, '/api/agent-preferences', user.header(), { 'if-none-match': String(tag) })
    const rustAgain = await get(rust.port, '/api/agent-preferences', user.header(), { 'if-none-match': String(tag) })
    expect(nodeAgain.status).toBe(304)
    expect(rustAgain.status).toBe(304)
    expect(rustAgain.body).toBe('')

    const putRust = await put(
      rust.port,
      '/api/agent-preferences/last-pick',
      user.header(),
      { pick: { provider: 'chatgpt', model: 'gpt-5' } },
      { 'if-none-match': String(tag) },
    )
    expect(putRust.status).toBe(200)
    expect(JSON.parse(putRust.body).lastPick).toEqual({ provider: 'chatgpt', model: 'gpt-5' })
  })
})

describe.skipIf(!binary)("with Rust in front, preferences are Rust's", () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server
  let pids: string
  let broken: string
  let user: Client
  let userId: string

  const rows = async (id: string) =>
    database.pg.query<{ n: number }>('select count(*)::int as n from agent_preferences where user_id = $1', [id])
  const users = async (id: string) =>
    database.pg.query<{ n: number }>('select count(*)::int as n from "user" where id = $1', [id])
  const canvasRows = async (id: string) =>
    database.pg.query<{ n: number }>('select count(*)::int as n from canvases where id = $1', [id])
  /** A new connection each time: one kept open to Node while Rust was away stays with Node. */
  const get = (url: string) => ask(server.port, 'GET', url, { cookie: user.header(), connection: 'close' })
  const post = (url: string, body: unknown) =>
    ask(
      server.port,
      'POST',
      url,
      { cookie: user.header(), 'content-type': 'application/json', connection: 'close' },
      JSON.stringify(body),
    )
  const put = (url: string, body: unknown) =>
    ask(
      server.port,
      'PUT',
      url,
      { cookie: user.header(), 'content-type': 'application/json', connection: 'close' },
      JSON.stringify(body),
    )

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-prefs-front-'))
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
    user = await new Client(server).signUp('front@test.dev', 'Front')
    const me = (await (await user.get('/api/me')).json()) as { id: string }
    userId = me.id
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('forgets the settings of a person only for who holds the secret', async () => {
    const forget = (headers: OutgoingHttpHeaders) =>
      ask(server.port, 'DELETE', `/internal/users/${userId}/settings`, headers)
    const secret = readFileSync(path.join(dir, 'versions')).toString('latin1', 8, 72)
    const saved = await put('/api/agent-preferences/favorites', { favorites: [] })
    expect(saved.status).toBe(200)
    expect((await rows(userId))[0]?.n).toBe(1)

    for (const headers of [
      {},
      { cookie: user.header() },
      { 'x-diazo-secret': '' },
      { 'x-diazo-secret': '0'.repeat(secret.length) },
      { 'x-diazo-secret': secret.slice(0, -1) },
    ]) {
      expect((await forget(headers)).status, JSON.stringify(Object.keys(headers))).toBe(404)
      expect((await rows(userId))[0]?.n).toBe(1)
    }

    expect((await forget({ 'x-diazo-secret': secret })).status).toBe(200)
    expect((await rows(userId))[0]?.n).toBe(0)
  })

  it('writes through Rust, answers 503 when Rust is away, and purges through Rust', async () => {
    const favUrl = '/api/agent-preferences/favorites'
    const written = await put(favUrl, { favorites: [{ provider: 'chatgpt', model: 'gpt-5' }] })
    expect(written.status).toBe(200)
    expect(written.headers['x-powered-by']).toBeUndefined()
    expect((await rows(userId))[0]?.n).toBe(1)
    const canvas = await user.post('/api/canvases', { name: 'Keep me' })
    expect(canvas.status).toBe(200)
    const kept = ((await canvas.json()) as { id: string }).id
    // the canvas row is saved in the background
    await until(async () => (await canvasRows(kept))[0]?.n === 1, 'the canvas saved')

    // Rust dies and cannot come back until the marker is removed
    writeFileSync(broken, '')
    const rustPid = Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1))
    process.kill(rustPid, 'SIGKILL')
    const away = await until(async () => {
      const answer = await get('/api/agent-preferences').catch(() => undefined)
      return answer?.status === 503 ? answer : undefined
    }, 'Node answers 503 for the preferences')
    expect(JSON.parse(away.body)).toEqual({ error: 'the server is not available, try again' })
    expect(away.headers['x-powered-by']).toBe('Express')
    // the purge cannot run while Rust is away: the account stays
    const refused = await post('/api/auth/delete-user', { password: 'password12345' })
    expect(refused.status).toBeGreaterThanOrEqual(500)
    expect((await users(userId))[0]?.n).toBe(1)
    expect((await rows(userId))[0]?.n).toBe(1)
    expect((await canvasRows(kept))[0]?.n).toBe(1)

    // Rust comes back in front
    rmSync(broken)
    const back = await until(
      async () => {
        const answer = await get('/api/agent-preferences').catch(() => undefined)
        return answer?.status === 200 && answer.headers['x-powered-by'] === undefined ? answer : undefined
      },
      'Rust answers the preferences again',
      60_000,
    )
    expect(JSON.parse(back.body)).toEqual({ favorites: [{ provider: 'chatgpt', model: 'gpt-5' }] })

    // the account goes, and its preferences leave the table through Rust
    const deleted = await post('/api/auth/delete-user', { password: 'password12345' })
    expect(deleted.status).toBe(200)
    expect((await users(userId))[0]?.n).toBe(0)
    expect((await rows(userId))[0]?.n).toBe(0)
    // the canvas goes through the usual queued delete
    await until(async () => (await canvasRows(kept))[0]?.n === 0, 'the canvas gone')
  })
})
