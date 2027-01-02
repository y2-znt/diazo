/*
 * A session closed while the body of a request is still on its way writes
 * nothing: Node reads the session once the body is there, and Rust must refuse
 * the same request on every route it writes itself (ADR 0019).
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, type Server } from './harness.ts'
import { rustBinary, startRust, writtenBy, type Answer, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()

vi.setConfig({ testTimeout: 30_000 })

const PASSWORD = 'password12345'

type Route = readonly [method: string, url: string, body: unknown, table: string]

const ROUTES: Route[] = [
  ['POST', '/api/agent-keys', { name: 'late' }, 'agent_keys'],
  [
    'PUT',
    '/api/agent-preferences/favorites',
    { favorites: [{ provider: 'chatgpt', model: 'm' }] },
    'agent_preferences',
  ],
  ['PUT', '/api/agent-preferences/last-pick', { pick: { provider: 'chatgpt', model: 'm' } }, 'agent_preferences'],
  ['PUT', '/api/notifications', { commentEmails: false }, 'notification_prefs'],
  ['PUT', '/api/local-agent', { enabled: true, model: 'opus' }, 'local_agent_preferences'],
  ['PUT', '/api/local-agent/acp/grok', { enabled: true, model: 'default' }, 'acp_agent_preferences'],
  ['PUT', '/api/agent-runners/default', { provider: 'openai-key' }, 'agent_defaults'],
]

/** Sends half of the body, runs `meanwhile`, then sends the rest. The server
 *  says `100 Continue` when it starts to read the body: Rust has let the
 *  session in by then. */
function inTwoHalves(
  port: number,
  method: string,
  url: string,
  cookie: string,
  body: unknown,
  meanwhile: () => Promise<void>,
): Promise<Answer> {
  const text = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: url,
        headers: {
          cookie,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(text),
          expect: '100-continue',
        },
      },
      (res) => {
        let answer = ''
        res.setEncoding('latin1')
        res.on('data', (chunk: string) => (answer += chunk))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: answer }))
      },
    )
    outgoing.on('error', reject)
    outgoing.once('continue', () => {
      outgoing.write(text.slice(0, 5))
      meanwhile().then(() => outgoing.end(text.slice(5)), reject)
    })
    outgoing.flushHeaders()
  })
}

describe.skipIf(!binary)('a session closed before the end of the body', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let people = 0

  /** Someone new, with a connection they can make their default. */
  const someone = async () => {
    const email = `late-${(people += 1)}@test.dev`
    const client = await new Client(node).signUp(email, 'Late')
    const { id } = (await (await client.get('/api/me')).json()) as { id: string }
    await database.pg.query(
      `insert into model_accounts (user_id, kind, enabled, email, connected_at, updated_at)
       values ($1, 'openai-key', true, $2, 1, 1)`,
      [id, email],
    )
    return { client, email, id }
  }
  type Person = Awaited<ReturnType<typeof someone>>

  const signOut = async ({ client }: Person) => {
    expect((await client.post('/api/auth/sign-out', {})).status).toBe(200)
  }
  /** From another browser, as the account settings do it. */
  const changePassword = async ({ email }: Person) => {
    const other = new Client(node)
    expect((await other.post('/api/auth/sign-in/email', { email, password: PASSWORD })).status).toBe(200)
    const change = { currentPassword: PASSWORD, newPassword: `${PASSWORD}-new`, revokeOtherSessions: true }
    expect((await other.post('/api/auth/change-password', change)).status).toBe(200)
  }
  const nothing = () => Promise.resolve()

  const outcome = async (
    port: number,
    [method, url, body, table]: Route,
    meanwhile: (person: Person) => Promise<void>,
  ) => {
    const person = await someone()
    // Read now: signing out empties the client's own cookies.
    const cookie = person.client.header()
    const answer = await inTwoHalves(port, method, url, cookie, body, () => meanwhile(person))
    const rows = await database.pg.query(`select user_id from ${table} where user_id = $1`, [person.id])
    return { answer, seen: { status: answer.status, rows: rows.length } }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-session-closed-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    }
    node = await boot(env, undefined, inject('templateDir'))
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: node.base },
    })
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  describe.each(ROUTES)('%s %s', (...route) => {
    it('is written by Rust while the session is open', async () => {
      const { answer, seen } = await outcome(rust.port, route, nothing)
      expect(writtenBy(answer)).toBe('rust')
      expect(seen).toEqual({ status: 200, rows: 1 })
    })

    it.each([
      ['a sign-out', signOut],
      ['a password change elsewhere', changePassword],
    ])('writes nothing after %s', async (_, close) => {
      const byNode = await outcome(node.port, route, close)
      expect(byNode.seen, 'node').toEqual({ status: 401, rows: 0 })
      const byRust = await outcome(rust.port, route, close)
      expect(byRust.seen, 'rust').toEqual({ status: 401, rows: 0 })
    })
  })

  // The second reading of the session gives nothing for another reason than a
  // closed one: Node is asked, so Rust refuses nothing Node would accept.
  it.each(ROUTES)('%s %s is left to Node when its session comes due for extension', async (...route) => {
    const comeDue = async ({ id }: Person) => {
      const inFiveDays = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)
      await database.pg.query('update "session" set expires_at = $2 where user_id = $1', [id, inFiveDays])
    }
    const { answer, seen } = await outcome(rust.port, route, comeDue)
    expect(writtenBy(answer)).toBe('node')
    expect(seen).toEqual({ status: 200, rows: 1 })
  })

  it('writes nothing for the first person when the session becomes another one', async () => {
    const other = await someone()
    const [, , , table] = ROUTES[0]!
    const { seen } = await outcome(rust.port, ROUTES[0]!, async ({ id }) => {
      await database.pg.query('update "session" set user_id = $2 where user_id = $1', [id, other.id])
    })
    expect(seen.rows).toBe(0)
    const theirs = await database.pg.query(`select user_id from ${table} where user_id = $1`, [other.id])
    expect(theirs).toHaveLength(1)
  })

  it('gives no key that opens /mcp after a sign-out', async () => {
    const { answer } = await outcome(rust.port, ROUTES[0]!, signOut)
    const { secret } = JSON.parse(answer.body) as { secret?: string }
    const opened =
      secret &&
      (await fetch(`${node.base}/mcp`, {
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
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'late', version: '1.0.0' } },
        }),
      }))
    expect(opened ? opened.status : 'no key').toBe('no key')
  })
})
