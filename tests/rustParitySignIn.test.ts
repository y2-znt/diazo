import { once } from 'node:events'
import { mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest'
import { startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import { boot, Client, type Server } from './harness.ts'
import { differences, rustBinary, send, startRust, writtenBy, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const agentKeys = '/api/agent-keys'
const email = 'sign-in-parity@test.dev'

async function signInDatabase(dir: string) {
  const bin = process.env.EMBEDDED_POSTGRES_BIN
  if (!bin) {
    const database = await startDatabase()
    return { url: database.pg.url, query: database.pg.query, remove: database.remove }
  }
  const url = await startEmbedded(bin, dir, async () => {})
  const client = new pg.Client(url)
  const remove = async () => {
    await client.end()
    await stopEmbedded()
  }
  try {
    await client.connect()
    return {
      url,
      query: async <Row extends pg.QueryResultRow>(sql: string, values?: unknown[]) =>
        (await client.query<Row>(sql, values)).rows,
      remove,
    }
  } catch (error) {
    await remove()
    throw error
  }
}

describe.skipIf(!binary)('email sessions with Rust in front', () => {
  let dir: string
  let workerBin: string
  let database: Awaited<ReturnType<typeof signInDatabase>>
  let node: Server
  let workerNode: Server
  let rust: RustServer
  let baseline: RustServer

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-sign-in-parity-'))
    database = await signInDatabase(dir)
    const env = {
      DATABASE_URL: database.url,
      EMBEDDED_POSTGRES_BIN: '',
      SMTP_HOST: '',
      BETTER_AUTH_SECRET: 'sign-in-parity-test-secret-no-production',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    }
    node = await boot(env, undefined, inject('templateDir'))
    workerBin = path.join(dir, 'password-worker')
    symlinkSync(path.resolve(binary!), workerBin)
    workerNode = await boot(
      { ...env, DIAZO_TEST_PASSWORD_BIN: workerBin, AUTH_IP_HEADERS: 'fly-client-ip' },
      undefined,
      inject('templateDir'),
    )
    const front = { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: `http://127.0.0.1:${node.port}` }
    baseline = await startRust(binary!, { env: front })
    rust = await startRust(binary!, { env: { ...front, DIAZO_TEST_SESSION_PREVIEW: '1' } })
  }, 70_000)

  afterAll(async () => {
    for (const front of [rust, baseline]) {
      if (front?.child.kill()) await once(front.child, 'exit')
    }
    node?.stop()
    workerNode?.stop()
    await Promise.all([node?.stopped, workerNode?.stopped])
    await database?.remove()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('signs in across both password implementations and refuses a bad password', async () => {
    const password = 'Café-Ｆ-rover-1234'
    const normalized = password.normalize('NFKC')
    for (const [signupOn, loginOn, email] of [
      [node, workerNode, 'node-password-parity@test.dev'],
      [workerNode, node, 'rust-password-parity@test.dev'],
    ] as const) {
      const headers = { 'fly-client-ip': signupOn === node ? '203.0.113.31' : '203.0.113.32' }
      const signup = await new Client(signupOn).req('/api/auth/sign-up/email', {
        method: 'POST',
        headers,
        body: JSON.stringify({ email, password, name: 'Password parity' }),
      })
      expect(signup.status).toBe(200)
      const person = new Client(loginOn)
      const signIn = (candidate: string) =>
        person.req('/api/auth/sign-in/email', {
          method: 'POST',
          headers,
          body: JSON.stringify({ email, password: candidate }),
        })
      const refused = await signIn('wrong-password-1234')
      expect(refused.status).toBe(401)
      expect(refused.headers.getSetCookie()).toEqual([])
      expect((await signIn(normalized)).status).toBe(200)

      const session = await send(rust.port, 'GET', '/api/auth/get-session', { cookie: person.header() })
      expect(writtenBy(session)).toBe('rust')
      expect(JSON.parse(Buffer.from(session.body, 'latin1').toString())).toMatchObject({ user: { email } })
    }
  }, 30_000)

  it('retries a reset after worker and database failures and consumes it once across concurrent requests', async () => {
    const email = 'password-reset-parity@test.dev'
    await new Client(node).signUp(email, 'Password reset')
    const person = new Client(workerNode)
    expect((await person.post('/api/auth/request-password-reset', { email })).status).toBe(200)
    const rows = await database.query<{ identifier: string }>(
      `select identifier from verification
       where identifier like 'reset-password:%'
         and value = (select id from "user" where email = $1)`,
      [email],
    )
    expect(rows).toHaveLength(1)
    const token = rows[0]!.identifier.slice('reset-password:'.length)
    const newPassword = 'reset-parity-password-1234'
    const competingPassword = 'reset-parity-password-5678'
    const reset = (password = newPassword, resetToken = token) =>
      person.post('/api/auth/reset-password', { token: resetToken, newPassword: password })
    const direct = new Client(node)
    const signIn = (password: string) => direct.post('/api/auth/sign-in/email', { email, password })

    const linkCount = async () =>
      (await database.query('select 1 from verification where identifier = $1', [rows[0]!.identifier])).length

    expect((await reset(newPassword, '')).status).toBe(400)
    expect((await reset('short')).status).toBe(400)
    renameSync(workerBin, workerBin + '.offline')
    try {
      const failed = await reset()
      expect(failed.status).toBe(500)
      expect(await failed.json()).toMatchObject({ message: 'Password calculation failed' })
      expect(await linkCount()).toBe(1)
      expect((await signIn('password12345')).status).toBe(200)
    } finally {
      renameSync(workerBin + '.offline', workerBin)
    }

    await database.query(
      `create function refuse_test_password_write() returns trigger language plpgsql as
       $$ begin raise exception 'test: password write unavailable'; end $$`,
    )
    await database.query(
      'create trigger refuse_test_password_write before update of password on account ' +
        'for each row execute function refuse_test_password_write()',
    )
    try {
      const failed = await reset()
      expect(failed.status).toBe(500)
      expect(await failed.json()).toMatchObject({ message: 'Password reset failed' })
      expect(await linkCount()).toBe(1)
      expect((await signIn('password12345')).status).toBe(200)
    } finally {
      await database.query('drop trigger refuse_test_password_write on account')
      await database.query('drop function refuse_test_password_write()')
    }

    const passwords = [newPassword, competingPassword]
    const results = await Promise.all(passwords.map((password) => reset(password)))
    expect(results.map((response) => response.status).sort()).toEqual([200, 400])
    const winner = results.findIndex((response) => response.status === 200)
    expect(await results[winner]!.json()).toEqual({ status: true })
    expect(await results[1 - winner]!.json()).toEqual({ code: 'INVALID_TOKEN', message: 'Invalid token' })
    expect((await reset()).status).toBe(400)
    expect(await linkCount()).toBe(0)
    expect((await signIn('password12345')).status).toBe(401)
    expect((await signIn(passwords[1 - winner]!)).status).toBe(401)
    expect((await signIn(passwords[winner]!)).status).toBe(200)
  }, 30_000)

  it('keeps the Better Auth limit on repeated attempts through the Rust worker', async () => {
    const signIn = (ip: string) =>
      new Client(workerNode).req('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'fly-client-ip': ip },
        body: JSON.stringify({ email: 'node-password-parity@test.dev', password: 'wrong-password-1234' }),
      })
    const results: number[] = []
    for (let attempt = 0; attempt < 5; attempt++) {
      results.push((await signIn('203.0.113.42')).status)
    }
    expect(results).toContain(401)
    expect(results.at(-1)).toBe(429)
    expect((await signIn('203.0.113.43')).status).toBe(401)
  }, 30_000)

  it('queues concurrent password checks instead of refusing valid sign-ins', async () => {
    const password = 'Café-Ｆ-rover-1234'.normalize('NFKC')
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        new Client(workerNode).req('/api/auth/sign-in/email', {
          method: 'POST',
          headers: { 'fly-client-ip': `203.0.113.${60 + index}` },
          body: JSON.stringify({ email: 'node-password-parity@test.dev', password }),
        }),
      ),
    )
    expect(results.map((response) => response.status)).toEqual([200, 200, 200, 200, 200, 200])
  }, 30_000)

  it('answers a stable session natively only with the preview enabled', async () => {
    const direct = await new Client(node).signUp('session-preview@test.dev', 'Session café "preview"')
    const cookie = direct.header()
    const uri = '/api/auth/get-session'
    const read = (port: number, path = uri, method = 'GET', headers = { cookie }) => send(port, method, path, headers)
    const expected = await read(node.port)
    expect(expected.status).toBe(200)
    expect(differences(expected, await read(baseline.port))).toEqual([])

    for (const suffix of ['', '?disableCookieCache=true', '?disableRefresh=true&disableCookieCache=true']) {
      const expected = await read(node.port, uri + suffix)
      const actual = await read(rust.port, uri + suffix)
      expect(writtenBy(actual)).toBe('rust')
      expect(actual.headers['cache-control']).toBe('no-store')
      // Express streams Better Auth's body; the preview already knows its length.
      expect(differences(expected, actual)).toEqual([
        'header:content-length',
        'header:transfer-encoding',
        'header:x-powered-by',
      ])
    }

    for (const [path, method, headers] of [
      [uri, 'HEAD', { cookie }],
      [uri, 'OPTIONS', { cookie }],
      [uri + '?disableRefresh=false', 'GET', { cookie }],
      [uri + '/', 'GET', { cookie }],
      [uri.toUpperCase(), 'GET', { cookie }],
      [uri, 'GET', { cookie: cookie + '; better-auth.session_data.0=unexpected' }],
      [uri, 'GET', { cookie: '' }],
      [uri, 'GET', { cookie: 'better-auth.session_token=invalid' }],
    ] as const) {
      const expected = await read(baseline.port, path, method, headers)
      const forwarded = await read(rust.port, path, method, headers)
      expect(writtenBy(forwarded)).toBe('node')
      expect(differences(expected, forwarded)).toEqual([])
    }
  })

  it('returns an anonymous session without issuing or clearing cookies', async () => {
    for (const uri of ['/api/auth/get-session', '/api/auth/get-session?disableRefresh=true']) {
      const expected = await send(node.port, 'GET', uri)
      const actual = await send(rust.port, 'GET', uri)
      expect(writtenBy(actual)).toBe('rust')
      expect(actual.status).toBe(200)
      expect(actual.body).toBe('null')
      expect(actual.headers['set-cookie']).toBeUndefined()
      expect(differences(expected, actual)).toEqual([
        'header:content-length',
        'header:transfer-encoding',
        'header:x-powered-by',
      ])
    }
  })

  it('leaves session renewal and expiry to Better Auth', async () => {
    const email = 'session-preview-lifecycle@test.dev'
    const person = await new Client(node).signUp(email, 'Session lifecycle')
    const updateExpiry = (offsetMs: number) =>
      database.query(`update "session" set expires_at = $1 where user_id = (select id from "user" where email = $2)`, [
        new Date(Date.now() + offsetMs).toISOString(),
        email,
      ])
    const request = () => send(rust.port, 'GET', '/api/auth/get-session', { cookie: person.header() })

    await updateExpiry(60 * 60 * 1000)
    const noRefresh = '/api/auth/get-session?disableRefresh=true'
    const headers = { cookie: person.header() }
    const before = await send(node.port, 'GET', noRefresh, headers)
    const retained = await send(rust.port, 'GET', noRefresh, headers)
    expect(retained.status).toBe(200)
    expect(writtenBy(retained)).toBe('rust')
    expect(retained.headers['set-cookie']).toBeUndefined()
    expect(differences(before, retained)).toEqual([
      'header:content-length',
      'header:transfer-encoding',
      'header:x-powered-by',
    ])
    const renewed = await request()
    expect(writtenBy(renewed)).toBe('node')
    expect(renewed.status).toBe(200)
    expect(renewed.headers['set-cookie']).toBeDefined()

    await updateExpiry(-60 * 60 * 1000)
    const expired = await request()
    expect(writtenBy(expired)).toBe('node')
    expect(expired.status).toBe(200)
    expect(expired.body).toBe('null')
    expect(expired.headers['set-cookie']).toBeDefined()
  })

  it('accepts an existing session, signs in through the front, then refuses the signed-out session', async () => {
    const direct = await new Client(node).signUp(email, 'Sign-in parity')
    const front = new Client({ ...node, base: `http://127.0.0.1:${rust.port}`, port: rust.port })

    const check = async (cookie: string, status: number, writer: 'rust' | 'node') => {
      const expected = await send(node.port, 'GET', agentKeys, { cookie })
      const actual = await send(rust.port, 'GET', agentKeys, { cookie })
      expect(actual.status).toBe(status)
      expect(writtenBy(actual)).toBe(writer)
      expect(differences(expected, actual)).toEqual(writer === 'rust' ? ['header:x-powered-by'] : [])
    }

    await check(direct.header(), 200, 'rust')

    const refused = await front.post('/api/auth/sign-in/email', { email, password: 'wrong-password' })
    expect(refused.status).toBe(401)
    expect(refused.headers.getSetCookie()).toEqual([])
    await check(front.header(), 401, 'node')

    const signedIn = await front.post('/api/auth/sign-in/email', { email, password: 'password12345' })
    expect(signedIn.status).toBe(200)
    const cookie = front.header()
    expect(cookie).toContain('better-auth.session_token=')
    expect(cookie).not.toBe(direct.header())
    await check(cookie, 200, 'rust')

    const signedOut = await front.post('/api/auth/sign-out')
    expect(signedOut.status).toBe(200)
    await check(cookie, 401, 'node')
    await check(direct.header(), 200, 'rust')
  })
})
