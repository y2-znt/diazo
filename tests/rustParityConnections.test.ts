/*
 * Connections with other services, read from Rust (ADR 0017): the
 * integrations status, the start of the Meta OAuth round trip, the desktop
 * OAuth relay, the GitHub App status and the list of outbound webhooks.
 * Node keeps the other routes and every table; a doubt goes back to Node.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, type Server } from './harness.ts'
import {
  differences,
  rustBinary,
  send,
  startMiddle,
  startRust,
  writtenBy,
  type Answer,
  type Middle,
  type RustServer,
} from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const SECRET = 'parity-secret-parity-secret-parity'

vi.setConfig({ testTimeout: 120_000 })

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

const json = (body: unknown) => JSON.stringify(body)
/** `ask` reads bytes as latin1, so decode UTF-8 before parsing. */
const bodyJson = <T = unknown>(answer: Answer): T =>
  JSON.parse(Buffer.from(answer.body, 'latin1').toString('utf8')) as T

describe.skipIf(!binary)('Node and Rust read the same service connections', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let owner: Client
  let other: Client
  let ownerId: string
  let otherId: string
  let env: Record<string, string>

  const same = async (
    url: string,
    client?: Client,
    headers: OutgoingHttpHeaders = {},
    method = 'GET',
    body?: string,
  ) => {
    const requestHeaders = { ...(client ? { cookie: client.header() } : {}), ...headers }
    const byNode = await ask(node.port, method, url, requestHeaders, body)
    const byRust = await ask(rust.port, method, url, requestHeaders, body)
    expect(differences(byNode, byRust), url).toEqual(['header:x-powered-by'])
    return { byNode, byRust }
  }

  /** The signed state Meta receives, checked as Node signs it. */
  const signedState = (url: string, userId: string) => {
    const raw = new URL(url).searchParams.get('state') ?? ''
    const desktop = raw.startsWith('desktop~')
    const state = desktop ? raw.slice('desktop~'.length) : raw
    const parts = state.split('.')
    expect(parts).toHaveLength(4)
    expect(parts[0]).toBe('meta-state')
    expect(parts[1]).toBe(userId)
    const expiry = Number(parts[2])
    expect(expiry).toBeGreaterThan(Date.now() + 14 * 60_000)
    expect(expiry).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 2_000)
    const expected = createHmac('sha256', SECRET).update(parts.slice(0, 3).join('.')).digest('base64url')
    expect(parts[3]).toBe(expected)
    return { desktop, state }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-connections-'))
    database = await startDatabase()
    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET,
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      META_APP_ID: 'meta-app-id',
      META_APP_SECRET: 'meta-app-secret',
      LINEAR_CLIENT_ID: 'linear-client',
      LINEAR_CLIENT_SECRET: 'linear-secret',
      LINEAR_WEBHOOK_SECRET: 'linear-webhook',
      SLACK_CLIENT_ID: 'slack-client',
      SLACK_CLIENT_SECRET: 'slack-secret',
      SLACK_SIGNING_SECRET: 'slack-signing',
      GITHUB_APP_ID: '1234',
      GITHUB_APP_SLUG: 'diazo-test-app',
      GITHUB_APP_CLIENT_ID: 'github-client',
      GITHUB_APP_CLIENT_SECRET: 'github-secret',
      GITHUB_APP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----',
      WEBHOOK_ALLOW_PRIVATE_URLS: 'true',
      ADMIN_EMAILS: 'boss@test.dev',
    }
    node = await boot(env, undefined, inject('templateDir'))
    owner = await new Client(node).signUp('connections-owner@test.dev', 'Connections Owner')
    other = await new Client(node).signUp('connections-other@test.dev', 'Other Owner')
    ownerId = ((await (await owner.get('/api/me')).json()) as { id: string }).id
    otherId = ((await (await other.get('/api/me')).json()) as { id: string }).id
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

  it('reports the same integrations status for an empty account and gates the same', async () => {
    const anonymous = await new Client(node).signUp('connections-empty@test.dev', 'Empty')
    const { byRust } = await same('/api/integrations', anonymous)
    expect(writtenBy(byRust)).toBe('rust')
    expect(bodyJson(byRust)).toEqual({
      meta: { enabled: true, connected: false },
      linear: {
        connected: false,
        personalConnected: false,
        agentConfigured: true,
        agent: { connected: false },
      },
      slack: { connected: false, agentConfigured: true },
    })

    const signedOutNode = await ask(node.port, 'GET', '/api/integrations')
    const signedOutRust = await ask(rust.port, 'GET', '/api/integrations')
    expect(differences(signedOutNode, signedOutRust)).toEqual([])
    expect(writtenBy(signedOutRust)).toBe('node')
    expect(signedOutNode.status).toBe(401)

    const etag = byRust.headers.etag as string
    const fresh = await same('/api/integrations', anonymous, { 'if-none-match': etag })
    expect(fresh.byRust.status).toBe(304)
    expect(writtenBy(fresh.byRust)).toBe('rust')
  })

  it('reports the same connections from the database, and null fields as Node does', async () => {
    await database.pg.query(
      `insert into integrations (id, user_id, provider, access_token, expires_at, account_name, accounts, connected_at, updated_at)
       values ('i-meta', $1, 'meta', 'plain-token', 1767200000000, 'Yoni Ads', '[{"id":"act_1","name":"Primary"},{"id":"act_2","name":"Second"}]'::jsonb, 1767000000000, 1767000000000)`,
      [ownerId],
    )
    await database.pg.query(
      `insert into integrations (id, user_id, provider, access_token, expires_at, account_name, accounts, connected_at, updated_at)
       values ('i-linear', $1, 'linear', 'plain-token', null, 'Yoni · Studio', '[]'::jsonb, 1767000000100, 1767000000100)`,
      [ownerId],
    )
    await database.pg.query(
      `insert into linear_installations (organization_id, user_id, app_user_id, name, access_token, refresh_token, expires_at, connected_at)
       values ('org-1', $1, 'app-user-1', 'Studio', 'plain-token', 'plain-refresh', 1767300000000, 1767000000200)`,
      [ownerId],
    )
    await database.pg.query(
      `insert into slack_installations (team_id, user_id, bot_user_id, name, bot_token, connected_at)
       values ('team-1', $1, 'bot-1', 'Atelier', 'plain-token', 1767000000300)`,
      [ownerId],
    )
    await database.pg.query(
      `insert into integrations (id, user_id, provider, access_token, expires_at, account_name, accounts, connected_at, updated_at)
       values ('i-linear-other', $1, 'linear', 'plain-token', null, null, '[]'::jsonb, 1767000000400, 1767000000400)`,
      [otherId],
    )

    const { byRust } = await same('/api/integrations', owner)
    expect(writtenBy(byRust)).toBe('rust')
    expect(bodyJson(byRust)).toEqual({
      meta: {
        enabled: true,
        connected: true,
        accountName: 'Yoni Ads',
        accounts: [
          { id: 'act_1', name: 'Primary' },
          { id: 'act_2', name: 'Second' },
        ],
        connectedAt: 1767000000000,
        expiresAt: 1767200000000,
      },
      linear: {
        connected: true,
        accountName: 'Yoni · Studio',
        connectedAt: 1767000000100,
        personalConnected: true,
        agentConfigured: true,
        agent: { connected: true, workspaceName: 'Studio', connectedAt: 1767000000200 },
      },
      slack: { connected: true, agentConfigured: true, workspaceName: 'Atelier', connectedAt: 1767000000300 },
    })

    const second = await same('/api/integrations', other)
    expect(writtenBy(second.byRust)).toBe('rust')
    expect(bodyJson(second.byRust)).toEqual({
      meta: { enabled: true, connected: false },
      linear: {
        connected: true,
        accountName: null,
        connectedAt: 1767000000400,
        personalConnected: true,
        agentConfigured: true,
        agent: { connected: false },
      },
      slack: { connected: false, agentConfigured: true },
    })
  })

  it('starts the Meta round trip with a state bound to the user, marked only for the desktop app', async () => {
    const headers = { cookie: owner.header(), 'content-type': 'application/json' }
    const starts = async (body?: string) => {
      const byNode = await ask(node.port, 'POST', '/api/integrations/meta/start', headers, body)
      const byRust = await ask(rust.port, 'POST', '/api/integrations/meta/start', headers, body)
      expect(byNode.status).toBe(200)
      expect(byRust.status).toBe(200)
      expect(writtenBy(byRust)).toBe('rust')
      expect(byRust.headers['content-type']).toBe(byNode.headers['content-type'])
      const urlNode = bodyJson<{ url: string }>(byNode).url
      const urlRust = bodyJson<{ url: string }>(byRust).url
      expect(urlRust.match(/^[^?]+\?/)?.[0]).toBe(urlNode.match(/^[^?]+\?/)?.[0])
      expect(urlRust.replace(/state=[^&]+/, 'state=STATE')).toBe(urlNode.replace(/state=[^&]+/, 'state=STATE'))
      return { urlNode, urlRust }
    }
    for (const body of [undefined, json({}), json({ desktop: false })]) {
      const { urlNode, urlRust } = await starts(body)
      expect(urlRust).toMatch(/^https:\/\/www\.facebook\.com\/v21\.0\/dialog\/oauth\?/)
      expect(signedState(urlRust, ownerId).desktop).toBe(false)
      expect(signedState(urlNode, ownerId).desktop).toBe(false)
    }
    const { urlNode, urlRust } = await starts(json({ desktop: true }))
    expect(urlRust).toContain('state=desktop~meta-state.')
    expect(signedState(urlRust, ownerId).desktop).toBe(true)
    expect(signedState(urlNode, ownerId).desktop).toBe(true)
  })

  it('leaves a malformed JSON body to Node, and refuses a signed-out start as Node does', async () => {
    const malformed = await ask(
      node.port,
      'POST',
      '/api/integrations/meta/start',
      { cookie: owner.header(), 'content-type': 'application/json' },
      '{bad',
    )
    const forwards = await ask(
      rust.port,
      'POST',
      '/api/integrations/meta/start',
      { cookie: owner.header(), 'content-type': 'application/json' },
      '{bad',
    )
    expect(writtenBy(forwards)).toBe('node')
    expect(forwards.status).toBe(400)
    expect(forwards.body).toBe(malformed.body)

    const signedOutNode = await ask(
      node.port,
      'POST',
      '/api/integrations/meta/start',
      { 'content-type': 'application/json' },
      '{}',
    )
    const signedOutRust = await ask(
      rust.port,
      'POST',
      '/api/integrations/meta/start',
      { 'content-type': 'application/json' },
      '{}',
    )
    expect(differences(signedOutNode, signedOutRust)).toEqual([])
    expect(writtenBy(signedOutRust)).toBe('node')
    expect(signedOutNode.status).toBe(401)
  })

  it('reads the body as express.json does: ignored types, charsets and encodings left to Node', async () => {
    const post = (port: number, headers: OutgoingHttpHeaders, body?: string | Buffer) =>
      ask(port, 'POST', '/api/integrations/meta/start', { cookie: owner.header(), ...headers }, body)
    const ignored = await post(node.port, { 'content-type': 'application/merge-patch+json' }, '{"desktop":true}')
    const ignoredRust = await post(rust.port, { 'content-type': 'application/merge-patch+json' }, '{"desktop":true}')
    expect(writtenBy(ignoredRust)).toBe('rust')
    expect(ignoredRust.status).toBe(200)
    const ignoredUrl = bodyJson<{ url: string }>(ignoredRust).url
    expect(signedState(ignoredUrl, ownerId).desktop).toBe(false)
    expect(ignoredUrl.replace(/state=[^&]+/, 'state=STATE')).toBe(
      bodyJson<{ url: string }>(ignored).url.replace(/state=[^&]+/, 'state=STATE'),
    )

    for (const [contentType, body, status] of [
      ['application/json; charset=latin1', '{}', 415],
      ['application/json; charset=UTF-16', '{}', 400],
    ] as const) {
      const byNode = await post(node.port, { 'content-type': contentType }, body)
      const byRust = await post(rust.port, { 'content-type': contentType }, body)
      expect(writtenBy(byRust), contentType).toBe('node')
      expect(byRust.status, contentType).toBe(status)
      expect(differences(byNode, byRust), contentType).toEqual([])
    }

    const utf16Node = await post(node.port, { 'content-type': 'application/json; charset=UTF-16' }, '')
    const utf16Rust = await post(rust.port, { 'content-type': 'application/json; charset=UTF-16' }, '')
    expect(writtenBy(utf16Rust)).toBe('rust')
    expect(utf16Rust.status).toBe(200)
    expect(signedState(bodyJson<{ url: string }>(utf16Rust).url, ownerId).desktop).toBe(false)
    expect(bodyJson<{ url: string }>(utf16Rust).url.replace(/state=[^&]+/, 'state=STATE')).toBe(
      bodyJson<{ url: string }>(utf16Node).url.replace(/state=[^&]+/, 'state=STATE'),
    )

    const zipped = gzipSync(json({ desktop: true }))
    const gzipNode = await post(node.port, { 'content-type': 'application/json', 'content-encoding': 'gzip' }, zipped)
    const gzipRust = await post(rust.port, { 'content-type': 'application/json', 'content-encoding': 'gzip' }, zipped)
    expect(writtenBy(gzipRust)).toBe('node')
    expect(gzipRust.status).toBe(200)
    const gzipRustUrl = bodyJson<{ url: string }>(gzipRust).url
    expect(signedState(gzipRustUrl, ownerId).desktop).toBe(true)
    expect(gzipRustUrl.replace(/state=[^&]+/, 'state=STATE')).toBe(
      bodyJson<{ url: string }>(gzipNode).url.replace(/state=[^&]+/, 'state=STATE'),
    )
  })

  it('leaves an impersonated session to Node', async () => {
    const boss = await new Client(node).signUp('boss@test.dev', 'Boss')
    expect((await boss.post('/api/auth/admin/impersonate-user', { userId: ownerId })).status).toBe(200)
    const nodeStatus = await ask(node.port, 'GET', '/api/integrations', { cookie: boss.header() })
    const rustStatus = await ask(rust.port, 'GET', '/api/integrations', { cookie: boss.header() })
    expect(writtenBy(rustStatus)).toBe('node')
    expect(rustStatus.status).toBe(200)
    expect(differences(nodeStatus, rustStatus)).toEqual([])

    const nodeStart = await ask(
      node.port,
      'POST',
      '/api/integrations/meta/start',
      { cookie: boss.header(), 'content-type': 'application/json' },
      '{}',
    )
    const rustStart = await ask(
      rust.port,
      'POST',
      '/api/integrations/meta/start',
      { cookie: boss.header(), 'content-type': 'application/json' },
      '{}',
    )
    expect(writtenBy(rustStart)).toBe('node')
    expect(rustStart.status).toBe(403)
    expect(differences(nodeStart, rustStart)).toEqual([])
    expect(bodyJson(rustStart)).toEqual({ error: 'viewing as another user — read only' })
    expect((await boss.post('/api/auth/admin/stop-impersonating', {})).status).toBe(200)
  })

  it('relays a desktop OAuth callback to the app, with the format Express picks', async () => {
    const cases: [string, OutgoingHttpHeaders, string][] = [
      [
        '/api/integrations/meta/callback?state=desktop~abc&code=good%20code&error_description=caf%C3%A9',
        {},
        'Found. Redirecting to ',
      ],
      [
        '/api/integrations/slack/callback?provider=evil&state=desktop~s%2B1&code=x',
        { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
        '<p>Found. Redirecting to ',
      ],
      ['/api/integrations/linear/callback?state=desktop~l&code=x', { accept: 'application/json' }, ''],
      [
        '/api/integrations/meta/callback?state=desktop~a&code=x',
        { accept: 'text/html, text/plain' },
        '<p>Found. Redirecting to ',
      ],
      [
        '/api/integrations/meta/callback?state=desktop~b&code=x',
        { accept: 'text/plain, text/html' },
        'Found. Redirecting to ',
      ],
      [
        '/api/integrations/meta/callback?state=desktop~q&code=x',
        { accept: 'text/html;q=0.5, text/html;q=0.9, text/plain;q=0.8' },
        '<p>Found. Redirecting to ',
      ],
    ]
    for (const [url, headers, prefix] of cases) {
      const byNode = await send(node.port, 'GET', url, headers)
      const byRust = await send(rust.port, 'GET', url, headers)
      expect(differences(byNode, byRust), url).toEqual(['header:x-powered-by'])
      expect(writtenBy(byRust)).toBe('rust')
      expect(byRust.status).toBe(302)
      expect(byRust.headers['cache-control']).toBe('no-store')
      expect(byRust.headers.vary).toBe('Accept')
      expect(byRust.body.startsWith(prefix)).toBe(true)
    }
    const [metaUrl, htmlUrl, jsonUrl] = cases.map(([url]) => url)
    const first = await send(rust.port, 'GET', metaUrl ?? '')
    expect(first.headers.location).toBe(
      '/desktop/connect?state=desktop%7Eabc&code=good+code&error_description=caf%C3%A9&provider=meta',
    )
    expect(first.headers['content-type']).toBe('text/plain; charset=utf-8')
    const browser = await send(rust.port, 'GET', htmlUrl ?? '', {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    })
    expect(browser.body).toContain('&amp;state=desktop%7Es%2B1')
    expect(browser.headers['content-type']).toBe('text/html; charset=utf-8')
    const jsonFormat = await send(rust.port, 'GET', jsonUrl ?? '', { accept: 'application/json' })
    expect(jsonFormat.headers['content-type']).toBeUndefined()
    expect(jsonFormat.body).toBe('')
  })

  it('does not relay a callback without a desktop state or an unknown provider', async () => {
    for (const url of [
      '/api/integrations/slack/callback?state=plain&code=x',
      '/api/integrations/slack/callback?state=desktop~a&state=desktop~b',
      '/api/integrations/meta/callback?state=desktop~a&state[b]=x',
      '/api/integrations/meta/callback?state[b]=x&state=desktop~a',
      '/api/integrations/nope/callback?state=desktop~a',
    ]) {
      const byNode = await send(node.port, 'GET', url)
      const byRust = await send(rust.port, 'GET', url)
      expect(differences(byNode, byRust), url).toEqual([])
      expect(writtenBy(byRust)).toBe('node')
      expect(byRust.status).toBe(401)
    }
  })

  it('reports the GitHub App settings and leaves the webhook list to Node', async () => {
    const app = await same('/api/github/app', owner)
    expect(writtenBy(app.byRust)).toBe('rust')
    expect(bodyJson(app.byRust)).toEqual({ enabled: true, slug: 'diazo-test-app' })
    const signedOutNode = await ask(node.port, 'GET', '/api/github/app')
    const signedOutRust = await ask(rust.port, 'GET', '/api/github/app')
    expect(differences(signedOutNode, signedOutRust)).toEqual([])
    expect(writtenBy(signedOutRust)).toBe('node')
    expect(signedOutNode.status).toBe(401)

    const hooksNode = await ask(node.port, 'GET', '/api/webhooks', { cookie: owner.header() })
    const hooksRust = await ask(rust.port, 'GET', '/api/webhooks', { cookie: owner.header() })
    expect(differences(hooksNode, hooksRust)).toEqual([])
    expect(writtenBy(hooksRust)).toBe('node')
    expect(hooksNode.status).toBe(200)
  })

  it('normalizes a trailing slash in the origin and reads a base64url GitHub key', async () => {
    const pem = Buffer.concat([Buffer.from('-----BEGIN '), Buffer.from([0xfb, 0xff]), Buffer.from(' KEY-----')])
    const key = pem.toString('base64url')
    expect(key).toMatch(/[-_]/)
    const extra = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: `${node.base}/`, GITHUB_APP_PRIVATE_KEY: key, NODE_SERVER_URL: middle.url },
    })
    try {
      const start = await ask(
        extra.port,
        'POST',
        '/api/integrations/meta/start',
        { cookie: owner.header(), 'content-type': 'application/json' },
        '{}',
      )
      expect(writtenBy(start)).toBe('rust')
      expect(start.status).toBe(200)
      const url = new URL(bodyJson<{ url: string }>(start).url)
      expect(url.searchParams.get('redirect_uri')).toBe(`${node.base}/api/integrations/meta/callback`)

      const app = await ask(extra.port, 'GET', '/api/github/app', { cookie: owner.header() })
      expect(writtenBy(app)).toBe('rust')
      expect(bodyJson(app)).toEqual({ enabled: true, slug: 'diazo-test-app' })
    } finally {
      extra.child.kill()
      await once(extra.child, 'exit')
    }
  })
})

describe.skipIf(!binary)('without provider settings, the same statuses and refusals', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-connections-off-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET,
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
    }
    node = await boot(env, undefined, inject('templateDir'))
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

  it('reports every provider as disabled and refuses a Meta start', async () => {
    const user = await new Client(node).signUp('connections-off@test.dev', 'Off')
    const statusNode = await send(node.port, 'GET', '/api/integrations', { cookie: user.header() })
    const statusRust = await send(rust.port, 'GET', '/api/integrations', { cookie: user.header() })
    expect(differences(statusNode, statusRust)).toEqual(['header:x-powered-by'])
    expect(writtenBy(statusRust)).toBe('rust')
    expect(bodyJson(statusRust)).toEqual({
      meta: { enabled: false, connected: false },
      linear: {
        connected: false,
        personalConnected: false,
        agentConfigured: false,
        agent: { connected: false },
      },
      slack: { connected: false, agentConfigured: false },
    })

    const appNode = await send(node.port, 'GET', '/api/github/app', { cookie: user.header() })
    const appRust = await send(rust.port, 'GET', '/api/github/app', { cookie: user.header() })
    expect(differences(appNode, appRust)).toEqual(['header:x-powered-by'])
    expect(appRust.body).toBe('{"enabled":false,"slug":""}')

    const start = await ask(
      rust.port,
      'POST',
      '/api/integrations/meta/start',
      { cookie: user.header(), 'content-type': 'application/json' },
      '{}',
    )
    expect(writtenBy(start)).toBe('rust')
    expect(start.status).toBe(400)
    expect(bodyJson(start)).toEqual({ error: 'the Meta app is not configured on this server' })
  })
})
