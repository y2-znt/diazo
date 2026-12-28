/*
 * The bearer keys of agents without a browser, written by Rust (ADR 0019): the
 * same answers and rows as Node, which still checks each key and tells Rust
 * when one is used.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { differences, rustBinary, startRust, writtenBy, type Answer, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()

/* waiting for Rust to come back and for Node to take the port */
vi.setConfig({ testTimeout: 60_000 })

const URL = '/api/agent-keys'
const AWAY = { error: 'the server is not available, try again' }
const FULL = { error: 'agent key limit reached — revoke one you no longer use' }
const ONLY_EXPRESS = ['header:x-powered-by']

interface Key {
  id: string
  name: string
  start: string
  createdAt: number
  lastUsedAt: number | null
  secret?: string
}

interface Row {
  id: string
  secret_hash: string
  user_id: string
  name: string
  start: string
  created_at: number
  last_used_at: number | null
}

type Database = Awaited<ReturnType<typeof startDatabase>>

function ask(
  port: number,
  method: string,
  url: string,
  cookie: string,
  body?: unknown,
  headers: OutgoingHttpHeaders = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: url,
        headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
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
    outgoing.end(body === undefined || typeof body === 'string' ? body : JSON.stringify(body))
  })
}

const json = <T>(answer: Answer) => JSON.parse(Buffer.from(answer.body, 'latin1').toString()) as T
const sha256 = (secret: string) => createHash('sha256').update(secret).digest('hex')
const idOf = async (client: Client) => ((await (await client.get('/api/me')).json()) as { id: string }).id

const rowsOf = (database: Database, userId: string) =>
  database.pg.query<Row>('select * from agent_keys where user_id = $1 order by created_at desc', [userId])

/** An MCP client that has only this key. */
const connect = (base: string, secret: string) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'parity', version: '1.0.0' } },
    }),
  })

describe.skipIf(!binary)('Node and Rust write the same agent keys', () => {
  let dir: string
  let database: Database
  let node: Server
  let rust: RustServer
  let user: Client
  let userId: string

  const seed = (id: string, createdAt: number, lastUsedAt: number | null = null, owner = userId) =>
    database.pg.query(
      `insert into agent_keys (id, secret_hash, user_id, name, start, created_at, last_used_at)
       values ($1, $2, $3, $4, 'dpk_abcd', $5, $6)`,
      [id, `hash-${id}`, owner, `Clé ${id} ✓`, createdAt, lastUsedAt],
    )

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-agent-keys-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
    }
    node = await boot(env, undefined, inject('templateDir'))
    user = await new Client(node).signUp('keys@test.dev', 'Keys')
    userId = await idOf(user)
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: node.base },
    })
  }, 240_000)

  beforeEach(() => database.pg.query('delete from agent_keys'))

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('lists the same keys, the newest first, packed and not', async () => {
    const both = async (headers: OutgoingHttpHeaders = {}) => {
      const [byNode, byRust] = await Promise.all(
        [node.port, rust.port].map((port) => ask(port, 'GET', URL, user.header(), undefined, headers)),
      )
      expect(writtenBy(byRust!)).toBe('rust')
      return [byNode!, byRust!] as const
    }
    const [none, noneByRust] = await both()
    expect(json(noneByRust)).toEqual([])
    expect(differences(none, noneByRust)).toEqual(ONLY_EXPRESS)

    await seed('old', 1_000)
    await seed('new', 1_766_700_000_000, 1_766_700_000_001)
    for (let n = 0; n < 12; n += 1) await seed(`middle-${n}`, 2_000 + n)
    await seed('theirs', 3_000, null, 'someone-else')
    const [byNode, byRust] = await both()
    expect(differences(byNode, byRust)).toEqual(ONLY_EXPRESS)
    const keys = json<Key[]>(byRust)
    expect(keys).toHaveLength(14)
    expect(keys[0]).toEqual({
      id: 'new',
      name: 'Clé new ✓',
      start: 'dpk_abcd',
      createdAt: 1_766_700_000_000,
      lastUsedAt: 1_766_700_000_001,
    })
    expect(keys.at(-1)).toMatchObject({ id: 'old', lastUsedAt: null })

    const [packed, packedByRust] = await both({ 'accept-encoding': 'gzip' })
    expect(packed.headers['content-encoding']).toBe('gzip')
    expect(packedByRust.headers['content-encoding']).toBe('gzip')
    expect(packedByRust.headers.etag).toBe(packed.headers.etag)
    const [known, knownByRust] = await both({ 'if-none-match': byNode.headers.etag })
    expect(knownByRust.status).toBe(304)
    expect(differences(known, knownByRust)).toEqual(ONLY_EXPRESS)
  })

  it.each([
    ['a name', { name: 'mastra-prod' }, 'mastra-prod'],
    ['a name with spaces round it', { name: '\ufeff  Clé ✓ \n' }, 'Clé ✓'],
    ['a name too long', { name: `${'é'.repeat(59)} et plus` }, `${'é'.repeat(59)} `],
    ['a name of emojis', { name: '🔑'.repeat(40) }, '🔑'.repeat(30)],
    ['an empty name', { name: '   ' }, 'Agent key'],
    ['no name', {}, 'Agent key'],
    ['a null name', { name: null }, 'Agent key'],
    ['a list', [], 'Agent key'],
    ['no body', undefined, 'Agent key'],
  ])('creates the same key with %s', async (_, body, name) => {
    for (const [server, port] of [
      ['node', node.port],
      ['rust', rust.port],
    ] as const) {
      await database.pg.query('delete from agent_keys')
      const before = Date.now()
      const created = await ask(port, 'POST', URL, user.header(), body)
      expect(created.status, server).toBe(200)
      expect(writtenBy(created)).toBe(server)
      const { secret = '', ...key } = json<Key>(created)
      expect(Object.keys(json<Key>(created))).toEqual(['id', 'name', 'start', 'createdAt', 'lastUsedAt', 'secret'])
      expect(secret).toMatch(/^dpk_[\w-]{32}$/)
      expect(key.id).toMatch(/^[\w-]{8}$/)
      expect(key).toMatchObject({ name, start: secret.slice(0, 8), lastUsedAt: null })
      expect(key.createdAt).toBeGreaterThanOrEqual(before)
      expect(key.createdAt).toBeLessThanOrEqual(Date.now())
      expect(await rowsOf(database, userId), server).toEqual([
        {
          id: key.id,
          secret_hash: sha256(secret),
          user_id: userId,
          name,
          start: key.start,
          created_at: key.createdAt,
          last_used_at: null,
        },
      ])
      const byNode = await ask(node.port, 'GET', URL, user.header())
      const byRust = await ask(rust.port, 'GET', URL, user.header())
      expect(writtenBy(byRust)).toBe('rust')
      expect(json(byRust)).toEqual([key])
      expect(differences(byNode, byRust)).toEqual(ONLY_EXPRESS)
      expect((await connect(node.base, secret)).status, server).toBe(200)
    }
  })

  it('creates nothing from a body that is not JSON', async () => {
    expect((await ask(rust.port, 'POST', URL, user.header(), '{"name":')).status).toBe(400)
    expect(await rowsOf(database, userId)).toEqual([])
  })

  it('stops at 25 keys, whichever server the requests reach', async () => {
    const answers = await Promise.all(
      Array.from({ length: 40 }, (_, n) =>
        ask(n % 2 ? node.port : rust.port, 'POST', URL, user.header(), { name: `key ${n}` }),
      ),
    )
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(25)
    expect(await rowsOf(database, userId)).toHaveLength(25)
    const byRust = await ask(rust.port, 'POST', URL, user.header(), {})
    expect(byRust.status).toBe(400)
    expect(writtenBy(byRust)).toBe('rust')
    expect(json(byRust)).toEqual(FULL)
    expect(differences(await ask(node.port, 'POST', URL, user.header(), {}), byRust)).toEqual(ONLY_EXPRESS)

    const [first] = await rowsOf(database, userId)
    expect((await ask(rust.port, 'DELETE', `${URL}/${first!.id}`, user.header())).status).toBe(200)
    expect((await ask(rust.port, 'POST', URL, user.header(), {})).status).toBe(200)
  })

  it('deletes a key once, and never the key of someone else', async () => {
    await seed('by-node', 1)
    await seed('by-rust', 2)
    await seed('theirs', 3, null, 'someone-else')
    const remove = (port: number, id: string) => ask(port, 'DELETE', `${URL}/${id}`, user.header())
    const gone = await remove(rust.port, 'by-rust')
    expect(gone.status).toBe(200)
    expect(writtenBy(gone)).toBe('rust')
    expect(differences(await remove(node.port, 'by-node'), gone)).toEqual(ONLY_EXPRESS)
    for (const id of ['by-rust', 'theirs', 'unknown']) {
      const refused = await remove(rust.port, id)
      expect(refused.status, id).toBe(404)
      expect(differences(await remove(node.port, id), refused), id).toEqual(ONLY_EXPRESS)
    }
    expect(await rowsOf(database, userId)).toEqual([])
    expect(await rowsOf(database, 'someone-else')).toHaveLength(1)
  })

  it('notes that a key was used, only for who has the secret', async () => {
    await seed('used', 1)
    await seed('other', 2)
    const used = (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${rust.port}/internal/agent-keys/used/used`, { method: 'POST', headers })
    const lastUse = async () => (await rowsOf(database, userId)).map(({ id, last_used_at }) => [id, last_used_at])
    for (const headers of [{ cookie: user.header() }, { 'x-diazo-secret': 'guess' }] as Record<string, string>[]) {
      expect((await used(headers)).status).toBe(404)
    }
    expect(await lastUse()).toEqual([
      ['other', null],
      ['used', null],
    ])
    const secret = readFileSync(path.join(dir, 'versions')).toString('latin1', 8, 72)
    const before = Date.now()
    expect((await used({ 'x-diazo-secret': secret })).status).toBe(204)
    const [other, noted] = await lastUse()
    expect(other).toEqual(['other', null])
    expect(Number(noted![1])).toBeGreaterThanOrEqual(before)
  })

  it('answers 500 when the table cannot be used', async () => {
    await database.pg.query('alter table agent_keys rename to agent_keys_away')
    try {
      for (const [method, url, error] of [
        ['GET', URL, 'could not read the agent keys'],
        ['POST', URL, 'could not create the agent key'],
        ['DELETE', `${URL}/abc`, 'could not delete the agent key'],
      ] as const) {
        const refused = await ask(rust.port, method, url, user.header())
        expect(refused.status, method).toBe(500)
        expect(json(refused), method).toEqual({ error })
      }
    } finally {
      await database.pg.query('alter table agent_keys_away rename to agent_keys')
    }
    // the connection of a transaction that failed serves the next one
    for (let n = 0; n < 6; n += 1) expect((await ask(rust.port, 'POST', URL, user.header(), {})).status).toBe(200)
  })

  it('lets Node answer who has no session, would be extended, or views as someone else', async () => {
    const forged = await ask(rust.port, 'POST', URL, 'better-auth.session_token=forged', {})
    expect(forged.status).toBe(401)
    expect(writtenBy(forged)).toBe('node')

    await seed('mine', 1)
    const boss = await new Client(node).signUp('boss@test.dev', 'Boss')
    expect((await boss.post('/api/auth/admin/impersonate-user', { userId })).status).toBe(200)
    const seen = await ask(rust.port, 'GET', URL, boss.header())
    expect(json<Key[]>(seen).map(({ id }) => id)).toEqual(['mine'])
    expect(writtenBy(seen)).toBe('node')
    for (const [method, url] of [
      ['POST', URL],
      ['DELETE', `${URL}/mine`],
    ] as const) {
      const denied = await ask(rust.port, method, url, boss.header())
      expect(denied.status, method).toBe(403)
      expect(writtenBy(denied), method).toBe('node')
    }
    expect(await rowsOf(database, userId)).toHaveLength(1)

    // a session past a day that is remembered: better-auth moves its end
    await database.pg.query('update "session" set expires_at = now() + interval \'5 days\'')
    const extended = await ask(rust.port, 'POST', URL, user.header(), {})
    expect(extended.status).toBe(200)
    expect(writtenBy(extended)).toBe('node')
  })
})

describe.skipIf(!binary)("with Rust in front, the agent keys are Rust's", () => {
  let dir: string
  let database: Database
  let server: Server
  let pids: string
  let broken: string
  let user: Client
  let userId: string

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-agent-keys-front-'))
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
    user = await new Client(server).signUp('front-keys@test.dev', 'Front')
    userId = await idOf(user)
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('notes the use of a key through Rust, and answers 503 without it while the key still works', async () => {
    const create = async (name: string) => {
      const res = await user.post(URL, { name })
      expect(res.status).toBe(200)
      expect(res.headers.get('x-powered-by')).toBeNull()
      return (await res.json()) as Required<Key>
    }
    const used = await create('used')
    const unused = await create('unused')
    const revoked = await create('revoked')
    const lastUse = async (id: string) => (await rowsOf(database, userId)).find((row) => row.id === id)?.last_used_at

    expect((await connect(server.base, used.secret)).status).toBe(200)
    await until(async () => (await lastUse(used.id)) ?? undefined, 'the use of the key is noted')
    expect(await lastUse(unused.id)).toBeNull()

    expect((await user.delete(`${URL}/${revoked.id}`)).status).toBe(200)
    expect((await connect(server.base, revoked.secret)).status).toBe(401)

    writeFileSync(broken, '')
    process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    const away = await until(async () => {
      const res = await user.get(URL).catch(() => undefined)
      return res?.status === 503 ? res : undefined
    }, 'Node answers 503')
    expect(await away.json()).toEqual(AWAY)
    expect((await user.post(URL, { name: 'late' })).status).toBe(503)
    expect((await user.delete(`${URL}/${used.id}`)).status).toBe(503)
    expect(await rowsOf(database, userId)).toHaveLength(2)
    expect((await connect(server.base, unused.secret)).status).toBe(200)
    expect(await lastUse(unused.id)).toBeNull()
  })
})
