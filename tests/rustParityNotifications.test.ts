/*
 * A person's notification switches, written by Rust (ADR 0019): the same
 * answers and rows as Node, a refused request writes nothing, and with Rust
 * in front Node answers 503 while it holds the port itself.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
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

const json = (body: unknown) => (typeof body === 'string' ? body : JSON.stringify(body))

describe.skipIf(!binary)('Node and Rust write the same notification switches', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let user: Client
  let userId: string

  const row = async (id: string) =>
    database.pg.query<{ comment_emails: boolean; updated_at: string }>(
      'select comment_emails, updated_at::text as updated_at from notification_prefs where user_id = $1',
      [id],
    )
  /** Everything a refused request must leave untouched, timestamp included. */
  const untouched = (id: string) =>
    database.pg.query(
      'select comment_emails, updated_at::text as updated_at from notification_prefs where user_id = $1',
      [id],
    )
  const get = (port: number, cookie?: string, headers: OutgoingHttpHeaders = {}) =>
    ask(port, 'GET', '/api/notifications', { ...(cookie ? { cookie } : {}), ...headers })
  const put = (port: number, cookie: string | undefined, body: unknown, headers: OutgoingHttpHeaders = {}) =>
    ask(
      port,
      'PUT',
      '/api/notifications',
      { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      json(body),
    )

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-notifs-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      SMTP_HOST: '',
      ADMIN_EMAILS: 'boss@test.dev',
    }
    node = await boot(env, undefined, inject('templateDir'))
    user = await new Client(node).signUp('notifs@test.dev', 'Notifs')
    userId = ((await (await user.get('/api/me')).json()) as { id: string }).id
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
    const initialNode = await get(node.port, user.header())
    const initialRust = await get(rust.port, user.header())
    expect(writtenBy(initialRust)).toBe('rust')
    expect(differences(initialNode, initialRust)).toEqual(['header:x-powered-by'])
    expect(JSON.parse(initialRust.body)).toEqual({ commentEmails: true, emailConfigured: false })

    const offNode = await put(node.port, user.header(), { commentEmails: false })
    const rowAfterNode = await row(userId)
    const offRust = await put(rust.port, user.header(), { commentEmails: false })
    expect(writtenBy(offRust)).toBe('rust')
    expect(differences(offNode, offRust)).toEqual(['header:x-powered-by'])
    expect(JSON.parse(offRust.body)).toEqual({ commentEmails: false, emailConfigured: false })
    const rowAfterRust = await row(userId)
    expect(rowAfterRust[0]?.comment_emails).toBe(false)
    expect(rowAfterNode[0]?.comment_emails).toBe(false)
    expect(Number(rowAfterRust[0]?.updated_at)).toBeGreaterThanOrEqual(Number(rowAfterNode[0]?.updated_at))

    // what Node wrote, Rust reads back; and the other way round
    const onNode = await put(node.port, user.header(), { commentEmails: true, extra: 1 })
    expect(onNode.status).toBe(200)
    const readRust = await get(rust.port, user.header())
    expect(writtenBy(readRust)).toBe('rust')
    expect(JSON.parse(readRust.body)).toEqual({ commentEmails: true, emailConfigured: false })
    const offRustAgain = await put(rust.port, user.header(), { commentEmails: false })
    expect(JSON.parse(offRustAgain.body)).toEqual({ commentEmails: false, emailConfigured: false })
    expect(JSON.parse((await get(node.port, user.header())).body)).toEqual({
      commentEmails: false,
      emailConfigured: false,
    })
  })

  it('refuses a bad body the same way and writes nothing', async () => {
    await put(node.port, user.header(), { commentEmails: true })
    const before = await untouched(userId)
    for (const body of [{}, { commentEmails: 'true' }, { commentEmails: 1 }, { commentEmails: null }, [true]]) {
      const byNode = await put(node.port, user.header(), body)
      const byRust = await put(rust.port, user.header(), body)
      expect(byRust.status, JSON.stringify(body)).toBe(400)
      expect(byNode.status).toBe(400)
      expect(differences(byNode, byRust)).toEqual(['header:x-powered-by'])
      expect(JSON.parse(byRust.body)).toEqual({ error: 'Invalid notification preference' })
    }
    // a content type that is not JSON: Node reads no body at all
    const plain = await ask(
      rust.port,
      'PUT',
      '/api/notifications',
      { 'content-type': 'text/plain', cookie: user.header() },
      '{"commentEmails":false}',
    )
    expect(plain.status).toBe(400)
    expect(JSON.parse(plain.body)).toEqual({ error: 'Invalid notification preference' })
    // broken JSON: both refuse it; Express answers with its own error page
    const broken = await put(rust.port, user.header(), '{"commentEmails":')
    expect((await put(node.port, user.header(), '{"commentEmails":')).status).toBe(400)
    expect(broken.status).toBe(400)
    expect(await untouched(userId)).toEqual(before)
  })

  it('lets Node answer who has no session, would be extended, or views as someone else', async () => {
    for (const cookie of [undefined, 'better-auth.session_token=forged']) {
      const byRust = await put(rust.port, cookie, { commentEmails: false })
      expect(byRust.status).toBe(401)
      expect(writtenBy(byRust)).toBe('node')
    }

    const boss = await new Client(node).signUp('boss@test.dev', 'Boss')
    expect((await boss.post('/api/auth/admin/impersonate-user', { userId })).status).toBe(200)
    const before = await untouched(userId)
    const denied = await put(rust.port, boss.header(), { commentEmails: false })
    expect(denied.status).toBe(403)
    expect(writtenBy(denied)).toBe('node')
    expect(await untouched(userId)).toEqual(before)
    expect((await get(rust.port, boss.header())).status).toBe(200)
    await boss.post('/api/auth/admin/stop-impersonating')

    // a session past a day that is remembered: better-auth moves its end
    await database.pg.query('update "session" set expires_at = now() + interval \'5 days\'')
    const byRust = await put(rust.port, user.header(), { commentEmails: false })
    expect(byRust.status).toBe(200)
    expect(writtenBy(byRust)).toBe('node')
    expect((await row(userId))[0]?.comment_emails).toBe(false)
  })

  it('says email is configured when SMTP_HOST is set', async () => {
    const stored = JSON.parse((await get(node.port, user.header())).body) as { commentEmails: boolean }
    const withMail = await startRust(binary as string, {
      env: {
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
        SMTP_HOST: 'smtp.test.dev',
        BETTER_AUTH_URL: node.base,
        NODE_SERVER_URL: middle.url,
      },
    })
    try {
      const answer = await get(withMail.port, user.header())
      expect(writtenBy(answer)).toBe('rust')
      expect(answer.status).toBe(200)
      expect(JSON.parse(answer.body)).toEqual({ commentEmails: stored.commentEmails, emailConfigured: true })
    } finally {
      withMail.child.kill()
    }
  })

  it('answers 304 to a GET that already has the answer, and never to a PUT', async () => {
    const read = await get(rust.port, user.header())
    const tag = read.headers.etag
    expect(tag).toBeTruthy()
    expect((await get(rust.port, user.header(), { 'if-none-match': String(tag) })).status).toBe(304)
    expect((await get(node.port, user.header(), { 'if-none-match': String(tag) })).status).toBe(304)
    const putRust = await put(rust.port, user.header(), { commentEmails: true }, { 'if-none-match': String(tag) })
    expect(putRust.status).toBe(200)
    expect(JSON.parse(putRust.body).commentEmails).toBe(true)
  })
})

describe.skipIf(!binary)("with Rust in front, notifications are Rust's", () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server
  let pids: string
  let broken: string
  let user: Client

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-notifs-front-'))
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
        // Node must hand it to Rust, which says whether email is set up
        SMTP_HOST: 'smtp.invalid.test',
        REQUIRE_EMAIL_VERIFICATION: 'false',
      },
      undefined,
      inject('templateDir'),
    )
    user = await new Client(server).signUp('front-notifs@test.dev', 'Front')
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('says email is set up when Node has SMTP_HOST', async () => {
    const read = await user.get('/api/notifications')
    expect(read.status).toBe(200)
    expect(read.headers.get('x-powered-by')).toBeNull()
    expect(await read.json()).toEqual({ commentEmails: true, emailConfigured: true })
  })

  it('writes through Rust, then answers 503 from Node when Rust is away', async () => {
    const written = await user.put('/api/notifications', { commentEmails: false })
    expect(written.status).toBe(200)
    expect(written.headers.get('x-powered-by')).toBeNull()
    expect(await written.json()).toEqual({ commentEmails: false, emailConfigured: true })

    writeFileSync(broken, '')
    process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    const away = await until(async () => {
      const res = await user.get('/api/notifications').catch(() => undefined)
      return res?.status === 503 ? res : undefined
    }, 'Node answers 503 for the notifications')
    expect(await away.json()).toEqual({ error: 'the server is not available, try again' })
  })
})
