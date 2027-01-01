/*
 * Connections with other services, written by Rust (DIA-65): the end of the
 * Meta OAuth round trip, Meta disconnect, and the Linear personal key and its
 * disconnect. Outbound calls go to a local stub through META_API_URL and
 * LINEAR_API_URL; the integrations table belongs to Rust from this slice on.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type OutgoingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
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
const SECRET = 'parity-secret-parity-secret-parity'
const KEY_NEW = Buffer.alloc(32, 42)
const KEY_OLD = Buffer.alloc(32, 41)
const KEYS = `new:${KEY_NEW.toString('base64')},old:${KEY_OLD.toString('base64')}`
const TOKEN = 'lin_api_' + 'a'.repeat(40)
const REJECTED = 'lin_api_' + 'b'.repeat(40)
const RATE = 'lin_api_' + 'c'.repeat(40)
const AUTH_CODE = 'lin_api_' + 'd'.repeat(40)
const FORBIDDEN_CODE = 'lin_api_' + 'e'.repeat(40)
const RATELIMIT_CODE = 'lin_api_' + 'f'.repeat(40)
const BROKEN = 'lin_api_' + 'g'.repeat(40)
const SHAPE = 'lin_api_' + 'h'.repeat(40)
const EMPTY_ERRORS = 'lin_api_' + 'i'.repeat(40)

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
const bodyJson = <T = unknown>(answer: Answer): T =>
  JSON.parse(Buffer.from(answer.body, 'latin1').toString('utf8')) as T

function sealWith(key: Buffer, id: string, plaintext: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([iv, cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()])
  return `enc:v1:${id}:${body.toString('base64url')}`
}

function openSealed(stored: string): string {
  const match = /^enc:v1:(new|old):(.+)$/.exec(stored)
  expect(match, stored.slice(0, 24)).not.toBeNull()
  const key = match![1] === 'new' ? KEY_NEW : KEY_OLD
  const bytes = Buffer.from(match![2]!, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(-16))
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8')
}

function metaState(userId: string, expires: number, secret = SECRET) {
  const payload = `meta-state.${userId}.${expires}`
  const mac = createHmac('sha256', secret).update(payload).digest('base64url')
  return `${payload}.${mac}`
}

describe.skipIf(!binary)('Node and Rust write the same service connections', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let upstream: ReturnType<typeof createServer>
  let env: Record<string, string>

  const people: Record<string, { client: Client; id: string }> = {}
  const linearCalls: { authorization?: string; body: { query?: string; variables?: unknown } }[] = []
  const metaCalls: string[] = []

  const person = async (name: string) => {
    const client = await new Client(node).signUp(`${name}@test.dev`, name)
    const id = ((await (await client.get('/api/me')).json()) as { id: string }).id
    people[name] = { client, id }
    return people[name]
  }

  const integrationRow = async (userId: string, provider: string) => {
    const rows = await database.pg.query<{
      id: string
      user_id: string
      provider: string
      access_token: string
      expires_at: string | null
      account_name: string | null
      accounts: unknown
      connected_at: string
      updated_at: string
    }>(
      `select id, user_id, provider, access_token, expires_at, account_name, accounts::text as accounts,
              connected_at, updated_at
       from integrations where user_id = $1 and provider = $2`,
      [userId, provider],
    )
    return rows[0]
  }

  /** Send the same request to Node and Rust in front; expect Node's answer minus Express. */
  const both = async (
    method: string,
    url: string,
    client: Client | undefined,
    body?: string,
    headers: OutgoingHttpHeaders = {},
  ) => {
    const cookie = client ? { cookie: client.header() } : {}
    const byNode = await ask(node.port, method, url, { ...cookie, ...headers }, body)
    const byRust = await ask(rust.port, method, url, { ...cookie, ...headers }, body)
    expect(differences(byNode, byRust), `${method} ${url}`).toEqual(['header:x-powered-by'])
    expect(writtenBy(byRust), `${method} ${url}`).toBe('rust')
    return { byNode, byRust }
  }

  const rustOnly = async (
    method: string,
    url: string,
    client: Client,
    body?: string,
    headers: OutgoingHttpHeaders = {},
  ) => {
    const answer = await ask(rust.port, method, url, { cookie: client.header(), ...headers }, body)
    expect(writtenBy(answer), `${method} ${url}`).toBe('rust')
    return answer
  }

  const metaStartState = async (client: Client, desktop = false) => {
    const answer = await ask(
      node.port,
      'POST',
      '/api/integrations/meta/start',
      { cookie: client.header(), 'content-type': 'application/json' },
      json({ desktop }),
    )
    expect(answer.status).toBe(200)
    const url = new URL(bodyJson<{ url: string }>(answer).url)
    return url.searchParams.get('state') ?? ''
  }

  const metaCallback = (state: string, extra: Record<string, string>) => {
    const params = new URLSearchParams({ state, ...extra })
    return `/api/integrations/meta/callback?${params}`
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-connection-writes-'))
    database = await startDatabase()
    upstream = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }
        if (url.pathname === '/meta/oauth/access_token') {
          metaCalls.push(url.pathname + '?' + url.search)
          const grant = url.searchParams.get('grant_type')
          if (!grant) {
            const code = url.searchParams.get('code') ?? ''
            if (['good-code', 'unnamed-code', 'pages-code', 'no-token-code', 'null-account-code'].includes(code)) {
              return send(200, { access_token: `short:${code}` })
            }
            if (code === 'oauth-error') {
              return send(400, {
                error: { message: 'Session has expired', code: 190, type: 'OAuthException' },
              })
            }
            if (code === 'server-error') {
              res.writeHead(500, { 'content-type': 'text/plain' })
              res.end('oops')
              return
            }
            return send(400, {
              error: { message: 'Error validating verification code.', code: 100 },
            })
          }
          const short = url.searchParams.get('fb_exchange_token') ?? ''
          if (grant === 'fb_exchange_token' && short === 'short:no-token-code') {
            return send(200, {})
          }
          if (grant === 'fb_exchange_token' && short.startsWith('short:')) {
            return send(200, { access_token: `long:${short.slice('short:'.length)}`, expires_in: 3600 })
          }
          return send(400, { error: { message: 'Invalid exchange' } })
        }
        if (url.pathname === '/meta/me') {
          metaCalls.push(url.pathname + '?fields=' + url.searchParams.get('fields'))
          const token = url.searchParams.get('access_token')
          if (token === 'long:unnamed-code') return send(200, {})
          return send(200, { name: 'Yoni Ads' })
        }
        if (url.pathname === '/meta/me/adaccounts') {
          metaCalls.push(url.pathname)
          const token = url.searchParams.get('access_token') ?? ''
          if (token === 'long:unnamed-code') return send(200, { data: [], paging: {} })
          if (token === 'long:null-account-code') return send(200, { data: [null], paging: {} })
          if (url.searchParams.get('after') === 'page-2') {
            return send(200, {
              data: [{ id: 'act_3', name: 'Third', account_id: '3' }],
              paging: { cursors: { after: 'page-3' } },
            })
          }
          return send(200, {
            data: [
              { id: 'act_1', name: 'Primary', account_id: '1' },
              { id: 'act_2', name: '', account_id: '2' },
            ],
            paging: { next: 'https://example.invalid/next', cursors: { after: 'page-2' } },
          })
        }
        if (url.pathname === '/linear') {
          let parsed: { query?: string; variables?: unknown } = {}
          try {
            parsed = JSON.parse(raw) as { query?: string; variables?: unknown }
          } catch {
            return send(400, { errors: [{ message: 'not json' }] })
          }
          linearCalls.push({ authorization: req.headers.authorization, body: parsed })
          const auth = req.headers.authorization
          if (auth === TOKEN || auth === EMPTY_ERRORS) {
            return send(200, {
              data:
                auth === EMPTY_ERRORS
                  ? { viewer: { id: 'v2', name: 'Viewer Name' }, organization: { id: 'o2', name: 'Org Name' } }
                  : {
                      viewer: { id: 'viewer', name: 'Test User' },
                      organization: { id: 'org', name: 'Test Workspace' },
                    },
              ...(auth === EMPTY_ERRORS ? { errors: [] } : {}),
            })
          }
          if (auth === REJECTED) return send(401, { errors: [{ message: 'Authentication required' }] })
          if (auth === RATE) return send(429, { errors: [{ message: 'Rate limited' }] })
          if (auth === AUTH_CODE) return send(200, { errors: [{ extensions: { code: 'AUTHENTICATION_ERROR' } }] })
          if (auth === FORBIDDEN_CODE) return send(200, { errors: [{ extensions: { code: 'FORBIDDEN' } }] })
          if (auth === RATELIMIT_CODE) return send(200, { errors: [{ extensions: { code: 'RATELIMITED' } }] })
          if (auth === SHAPE) {
            return send(200, {
              data: { viewer: { id: 1, name: 'bad' }, organization: { id: 'org', name: 'Org' } },
            })
          }
          if (auth === BROKEN) {
            res.writeHead(500, { 'content-type': 'text/plain' })
            res.end('oops')
            return
          }
          return send(401, { errors: [{ message: 'unknown key' }] })
        }
        send(404, { error: 'unknown' })
      })
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET,
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      META_APP_ID: 'meta-app-id',
      META_APP_SECRET: 'meta-app-secret',
      META_API_URL: `${upstreamBase}/meta`,
      LINEAR_API_URL: `${upstreamBase}/linear`,
      SECRETS_ENCRYPTION_KEYS: KEYS,
      ADMIN_EMAILS: 'boss@test.dev',
    }
    node = await boot(env, undefined, inject('templateDir'))
    for (const name of [
      'owner',
      'other',
      'metaRust',
      'metaUnnamed',
      'metaDesktop',
      'linearRust',
      'linearTrim',
      'linearErrors',
      'linearDisconnectNode',
      'linearDisconnectRust',
      'resealPlain',
      'resealOld',
    ]) {
      await person(name)
    }
    await database.pg.query(
      `insert into integrations (id, user_id, provider, access_token, expires_at, account_name, accounts, connected_at, updated_at)
       values ('reseal-plain', $1, 'meta', 'plain-token', null, 'Plain', '[]'::jsonb, 1767000000000, 1767000000000)`,
      [people.resealPlain!.id],
    )
    await database.pg.query(
      `insert into integrations (id, user_id, provider, access_token, expires_at, account_name, accounts, connected_at, updated_at)
       values ('reseal-old', $1, 'meta', $2, null, 'Old', '[]'::jsonb, 1767000000000, 1767000000000)`,
      [people.resealOld!.id, sealWith(KEY_OLD, 'old', 'old-token')],
    )
    middle = await startMiddle(() => node.port)
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: middle.url },
    })
    await until(async () => {
      const plain = await integrationRow(people.resealPlain!.id, 'meta')
      const old = await integrationRow(people.resealOld!.id, 'meta')
      return (
        plain?.access_token.startsWith('enc:v1:new:') === true && old?.access_token.startsWith('enc:v1:new:') === true
      )
    }, 'Rust to reseal the integration tokens')
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    middle?.close()
    node?.stop()
    await node?.stopped
    await database?.remove()
    upstream?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reseals plain and old-key integration tokens with its active key', async () => {
    const plain = await integrationRow(people.resealPlain!.id, 'meta')
    const old = await integrationRow(people.resealOld!.id, 'meta')
    expect(openSealed(plain!.access_token)).toBe('plain-token')
    expect(openSealed(old!.access_token)).toBe('old-token')
  })

  it('finishes the Meta OAuth round trip as Node does, paging the ad accounts', async () => {
    const owner = people.owner!
    const state = await metaStartState(owner.client)
    const url = metaCallback(state, { code: 'good-code' })
    const { byNode, byRust } = await both('GET', url, owner.client)
    expect(byNode.status).toBe(302)
    expect(byRust.headers.location).toBe('/integrations?meta=connected')

    const row = await integrationRow(owner.id, 'meta')
    expect(row).toBeDefined()
    expect(row!.access_token.startsWith('enc:v1:new:')).toBe(true)
    expect(openSealed(row!.access_token)).toBe('long:good-code')
    expect(row!.account_name).toBe('Yoni Ads')
    expect(JSON.parse(row!.accounts as string)).toEqual([
      { id: 'act_1', name: 'Primary' },
      { id: 'act_2', name: 'Account 2' },
      { id: 'act_3', name: 'Third' },
    ])
    expect(Number(row!.expires_at)).toBeGreaterThan(Date.now())
    expect(Number(row!.expires_at)).toBeLessThanOrEqual(Date.now() + 3_600_000 + 5_000)
    expect(metaCalls.filter((call) => call === '/meta/me/adaccounts').length).toBeGreaterThanOrEqual(4)

    const listed = await ask(node.port, 'GET', '/api/integrations', { cookie: owner.client.header() })
    expect(bodyJson<{ meta: Record<string, unknown> }>(listed).meta).toMatchObject({
      connected: true,
      accountName: 'Yoni Ads',
      accounts: [
        { id: 'act_1', name: 'Primary' },
        { id: 'act_2', name: 'Account 2' },
        { id: 'act_3', name: 'Third' },
      ],
    })
  })

  it('creates a fresh Meta connection from Rust that Node reads, and keeps connectedAt on reconnect', async () => {
    const owner = people.metaRust!
    const state = await metaStartState(owner.client)
    const answer = await rustOnly('GET', metaCallback(state, { code: 'good-code' }), owner.client)
    expect(answer.status).toBe(302)
    expect(answer.headers.location).toBe('/integrations?meta=connected')
    const row = await integrationRow(owner.id, 'meta')
    expect(row!.id).toHaveLength(8)
    expect(row!.account_name).toBe('Yoni Ads')
    expect(openSealed(row!.access_token)).toBe('long:good-code')
    const connectedAt = Number(row!.connected_at)

    const listed = await ask(node.port, 'GET', '/api/integrations', { cookie: owner.client.header() })
    expect(bodyJson<{ meta: Record<string, unknown> }>(listed).meta).toMatchObject({
      connected: true,
      accountName: 'Yoni Ads',
      connectedAt,
    })

    const unnamed = people.metaUnnamed!
    const state2 = await metaStartState(unnamed.client)
    const viaRust = await rustOnly('GET', metaCallback(state2, { code: 'unnamed-code' }), unnamed.client)
    expect(viaRust.headers.location).toBe('/integrations?meta=connected')
    const unnamedRow = await integrationRow(unnamed.id, 'meta')
    expect(unnamedRow!.account_name).toBe('Meta account')
    expect(JSON.parse(unnamedRow!.accounts as string)).toEqual([])

    const again = await metaStartState(owner.client)
    await sleep(5)
    const reconnected = await both('GET', metaCallback(again, { code: 'good-code' }), owner.client)
    expect(reconnected.byRust.headers.location).toBe('/integrations?meta=connected')
    const after = await integrationRow(owner.id, 'meta')
    expect(after!.id).toBe(row!.id)
    expect(Number(after!.connected_at)).toBe(connectedAt)
    expect(Number(after!.updated_at)).toBeGreaterThanOrEqual(Number(row!.updated_at))
  })

  it('fails safely when Meta sends no long token or a null ad account, keeping the working row', async () => {
    const owner = people.owner!
    const before = await integrationRow(owner.id, 'meta')
    for (const [code, sameMessage] of [
      ['no-token-code', false],
      ['null-account-code', true],
    ] as const) {
      const state = await metaStartState(owner.client)
      const byNode = await ask(node.port, 'GET', metaCallback(state, { code }), {
        cookie: owner.client.header(),
      })
      const byRust = await ask(rust.port, 'GET', metaCallback(state, { code }), {
        cookie: owner.client.header(),
      })
      expect(byNode.status, code).toBe(302)
      expect(byRust.status, code).toBe(302)
      expect(byNode.headers.location, code).toMatch(/^\/integrations\?metaError=/)
      expect(byRust.headers.location, code).toMatch(/^\/integrations\?metaError=/)
      if (sameMessage) expect(byRust.headers.location, code).toBe(byNode.headers.location)
      const after = await integrationRow(owner.id, 'meta')
      expect(after?.id, code).toBe(before?.id)
      expect(openSealed(after!.access_token), code).toBe(openSealed(before!.access_token))
    }
  })

  it('reports the same Meta OAuth errors and accepts only a valid signed state', async () => {
    const owner = people.owner!
    for (const [code, location] of [
      ['bad-code', '/integrations?metaError=Error%20validating%20verification%20code.'],
      ['oauth-error', '/integrations?metaError=Session%20has%20expired'],
      ['server-error', '/integrations?metaError=Meta%20responded%20500'],
    ] as const) {
      const state = await metaStartState(owner.client)
      const { byRust } = await both('GET', metaCallback(state, { code }), owner.client)
      expect(byRust.status).toBe(302)
      expect(byRust.headers.location).toBe(location)
    }
    const before = await integrationRow(owner.id, 'meta')
    const state = await metaStartState(owner.client)
    await both('GET', metaCallback(state, { error_description: 'user denied' }), owner.client)
    const denied = await ask(node.port, 'GET', metaCallback(state, { error_description: 'user denied' }), {
      cookie: owner.client.header(),
    })
    const deniedRust = await rustOnly('GET', metaCallback(state, { error_description: 'user denied' }), owner.client)
    expect(deniedRust.headers.location).toBe(denied.headers.location)
    expect(deniedRust.headers.location).toBe('/integrations?metaError=user%20denied')

    const invalid = [
      'nope',
      metaState(owner.id, Date.now() - 1_000),
      metaState(people.other!.id, Date.now() + 60_000),
      `${metaState(owner.id, Date.now() + 60_000)}x`,
    ]
    for (const bad of invalid) {
      const { byRust } = await both('GET', metaCallback(bad, { code: 'good-code' }), owner.client)
      expect(byRust.status).toBe(302)
      expect(byRust.headers.location).toBe(
        '/integrations?metaError=the%20Meta%20handoff%20expired%20%E2%80%94%20try%20connecting%20again',
      )
    }
    expect(await integrationRow(owner.id, 'meta')).toEqual(before)
  })

  it('keeps the Meta callback redirect format and vary for each accept type', async () => {
    const owner = people.other!
    const url = metaCallback('nope', { code: 'x' })
    for (const accept of [
      undefined,
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'text/plain',
      'application/json',
    ]) {
      const headers = accept ? { accept } : {}
      const byNode = await ask(node.port, 'GET', url, { cookie: owner.client.header(), ...headers })
      const byRust = await ask(rust.port, 'GET', url, { cookie: owner.client.header(), ...headers })
      expect(differences(byNode, byRust), String(accept)).toEqual(['header:x-powered-by'])
      expect(writtenBy(byRust)).toBe('rust')
      expect(byRust.status).toBe(302)
      expect(byRust.headers.vary).toBe(byNode.headers.vary)
    }
  })

  it('completes the desktop Meta round trip with the same JSON and cache header', async () => {
    const desktop = people.metaDesktop!
    const state = await metaStartState(desktop.client, true)
    expect(state.startsWith('desktop~')).toBe(true)
    const body = json({ query: { state, code: 'good-code', extra: 1 } })
    const headers = { 'content-type': 'application/json' }
    const byNode = await ask(
      node.port,
      'POST',
      '/api/integrations/meta/complete',
      { cookie: desktop.client.header(), ...headers },
      body,
    )
    const byRust = await rustOnly('POST', '/api/integrations/meta/complete', desktop.client, body, headers)
    expect(differences(byNode, byRust)).toEqual(['header:x-powered-by'])
    expect(byRust.status).toBe(200)
    expect(bodyJson(byRust)).toEqual({ to: '/integrations?meta=connected' })
    expect(byRust.headers['cache-control']).toBe('no-store')
    expect(byRust.headers['content-type']).toBe('application/json; charset=utf-8')
    expect((await integrationRow(desktop.id, 'meta'))?.account_name).toBe('Yoni Ads')

    const noCode = json({ query: { state, error: 'access_denied' } })
    const deniedNode = await ask(
      node.port,
      'POST',
      '/api/integrations/meta/complete',
      { cookie: desktop.client.header(), ...headers },
      noCode,
    )
    const deniedRust = await rustOnly('POST', '/api/integrations/meta/complete', desktop.client, noCode, headers)
    expect(differences(deniedNode, deniedRust)).toEqual(['header:x-powered-by'])
    expect(bodyJson(deniedRust)).toEqual({ to: '/integrations?metaError=access_denied' })

    const malformed = await ask(
      rust.port,
      'POST',
      '/api/integrations/meta/complete',
      { cookie: desktop.client.header(), ...headers },
      '{bad',
    )
    expect(writtenBy(malformed)).toBe('node')
    expect(malformed.status).toBe(400)
  })

  it('disconnects Meta from Rust and answers the whole integrations status', async () => {
    const nodeSide = people.metaUnnamed!
    const state = await metaStartState(nodeSide.client)
    await rustOnly('GET', metaCallback(state, { code: 'unnamed-code' }), nodeSide.client)
    const deleted = await both('DELETE', '/api/integrations/meta', nodeSide.client)
    expect(deleted.byRust.status).toBe(200)
    expect(bodyJson<{ meta: unknown }>(deleted.byRust).meta).toEqual({ enabled: true, connected: false })
    expect(await integrationRow(nodeSide.id, 'meta')).toBeUndefined()

    const rustSide = people.metaRust!
    const state2 = await metaStartState(rustSide.client)
    await rustOnly('GET', metaCallback(state2, { code: 'good-code' }), rustSide.client)
    expect((await integrationRow(rustSide.id, 'meta'))?.account_name).toBe('Yoni Ads')
    const gone = await rustOnly('DELETE', '/api/integrations/meta', rustSide.client)
    expect(gone.status).toBe(200)
    expect(bodyJson<{ meta: unknown }>(gone).meta).toEqual({ enabled: true, connected: false })
    expect(await integrationRow(rustSide.id, 'meta')).toBeUndefined()
    const again = await rustOnly('DELETE', '/api/integrations/meta', rustSide.client)
    expect(again.status).toBe(200)
  })

  it('connects a Linear personal key from Rust, sealed, trimmed and accepted by Node', async () => {
    const owner = people.linearRust!
    const body = json({ token: `  ${TOKEN}  ` })
    const headers = { 'content-type': 'application/json' }
    const before = Date.now()
    const answer = await rustOnly('POST', '/api/integrations/linear/token', owner.client, body, headers)
    expect(answer.status).toBe(200)
    const payload = bodyJson<{ linear: Record<string, unknown> }>(answer).linear
    expect(payload).toMatchObject({
      connected: true,
      personalConnected: true,
      accountName: 'Test User · Test Workspace',
    })
    expect(JSON.stringify(payload)).not.toContain(TOKEN)
    const row = await integrationRow(owner.id, 'linear')
    expect(row!.id).toHaveLength(8)
    expect(row!.access_token.startsWith('enc:v1:new:')).toBe(true)
    expect(openSealed(row!.access_token)).toBe(TOKEN)
    expect(row!.account_name).toBe('Test User · Test Workspace')
    expect(JSON.parse(row!.accounts as string)).toEqual([])
    expect(row!.expires_at).toBeNull()
    expect(Number(row!.connected_at)).toBeGreaterThanOrEqual(before)
    expect(Number(row!.updated_at)).toBe(Number(row!.connected_at))
    expect(payload.connectedAt).toBe(Number(row!.connected_at))
    expect(linearCalls.some((call) => call.authorization === TOKEN)).toBe(true)
    expect(linearCalls.at(-1)?.body.query).toContain('DoopConnection')

    const listed = await ask(node.port, 'GET', '/api/integrations', { cookie: owner.client.header() })
    expect(bodyJson<{ linear: Record<string, unknown> }>(listed).linear).toMatchObject({
      connected: true,
      personalConnected: true,
      accountName: 'Test User · Test Workspace',
    })

    const nodeSide = people.linearTrim!
    const viaNode = await ask(
      node.port,
      'POST',
      '/api/integrations/linear/token',
      { cookie: nodeSide.client.header(), ...headers },
      json({ token: TOKEN }),
    )
    expect(viaNode.status).toBe(200)
    const viaRust = await rustOnly(
      'POST',
      '/api/integrations/linear/token',
      nodeSide.client,
      json({ token: TOKEN }),
      headers,
    )
    expect(viaRust.status).toBe(200)
    const strip = (value: unknown) => {
      const linear = { ...(value as { linear: Record<string, unknown> }).linear }
      expect(typeof linear.connectedAt).toBe('number')
      delete linear.connectedAt
      return { ...(value as Record<string, unknown>), linear }
    }
    expect(strip(bodyJson(viaRust))).toEqual(strip(bodyJson(viaNode)))

    const emptyErrors = people.linearErrors!
    const accepted = await rustOnly(
      'POST',
      '/api/integrations/linear/token',
      emptyErrors.client,
      json({ token: EMPTY_ERRORS }),
      headers,
    )
    expect(accepted.status).toBe(200)
    expect(bodyJson<{ linear: Record<string, unknown> }>(accepted).linear).toMatchObject({
      accountName: 'Viewer Name · Org Name',
    })
  })

  it('keeps the exact Linear validation and upstream errors, without losing the working key', async () => {
    const owner = people.linearRust!
    const headers = { 'content-type': 'application/json' }
    for (const [body, status, message] of [
      [json({ token: 42 }), 400, 'Enter a Linear personal API key.'],
      [json({ token: 'no' }), 400, 'Enter a valid Linear personal API key.'],
      [json([]), 400, 'Enter a Linear personal API key.'],
      ['not json', 400, 'Request body is not valid JSON'],
    ] as const) {
      if (body === 'not json') {
        const byNode = await ask(
          node.port,
          'POST',
          '/api/integrations/linear/token',
          { cookie: owner.client.header(), ...headers },
          body,
        )
        const byRust = await ask(
          rust.port,
          'POST',
          '/api/integrations/linear/token',
          { cookie: owner.client.header(), ...headers },
          body,
        )
        expect(differences(byNode, byRust)).toEqual([])
        expect(writtenBy(byRust)).toBe('node')
        expect(byRust.status).toBe(400)
        continue
      }
      const { byNode, byRust } = await both('POST', '/api/integrations/linear/token', owner.client, body, headers)
      expect(byRust.status).toBe(status)
      expect(bodyJson(byRust)).toEqual({ error: message })
      expect(bodyJson(byNode)).toEqual(bodyJson(byRust))
    }
    for (const [token, status] of [
      [REJECTED, 409],
      [AUTH_CODE, 409],
      [FORBIDDEN_CODE, 409],
      [RATE, 429],
      [RATELIMIT_CODE, 429],
      [BROKEN, 502],
      [SHAPE, 502],
    ] as const) {
      const { byRust } = await both('POST', '/api/integrations/linear/token', owner.client, json({ token }), headers)
      expect(byRust.status, token).toBe(status)
      expect(byRust.headers['content-type']).toBe('application/json; charset=utf-8')
    }
    const row = await integrationRow(owner.id, 'linear')
    expect(openSealed(row!.access_token)).toBe(TOKEN)
    expect(row!.account_name).toBe('Test User · Test Workspace')

    const signedOut = await ask(
      rust.port,
      'POST',
      '/api/integrations/linear/token',
      { ...headers },
      json({ token: TOKEN }),
    )
    expect(signedOut.status).toBe(401)
    expect(writtenBy(signedOut)).toBe('node')
  })

  it('disconnects the Linear personal key and agent from Rust, asking Node for the agent rows', async () => {
    const nodeSide = people.linearDisconnectNode!
    const rustSide = people.linearDisconnectRust!
    for (const who of [nodeSide, rustSide]) {
      const personal = await ask(
        node.port,
        'POST',
        '/api/integrations/linear/token',
        { cookie: who.client.header(), 'content-type': 'application/json' },
        json({ token: TOKEN }),
      )
      expect(personal.status).toBe(200)
      await database.pg.query(
        `insert into linear_installations (organization_id, user_id, app_user_id, name, access_token, refresh_token, expires_at, connected_at)
         values ($1, $2, 'bot-user', 'Linear workspace', 'lin-token', 'lin-refresh', 4102444800000, 1767000000000)`,
        [`org-${who.id}`, who.id],
      )
    }
    const byNode = await ask(node.port, 'DELETE', '/api/integrations/linear', { cookie: nodeSide.client.header() })
    const byRust = await rustOnly('DELETE', '/api/integrations/linear', rustSide.client)
    expect(differences(byNode, byRust)).toEqual(['header:x-powered-by'])
    expect(byRust.status).toBe(200)
    expect(bodyJson(byRust)).toEqual(bodyJson(byNode))
    expect(bodyJson<{ linear: Record<string, unknown> }>(byRust).linear.connected).toBe(false)
    expect(await integrationRow(rustSide.id, 'linear')).toBeUndefined()
    const installations = await database.pg.query<{ user_id: string }>(
      'select user_id from linear_installations where user_id = any($1)',
      [[nodeSide.id, rustSide.id]],
    )
    expect(installations).toEqual([])
    expect(middle.asked).toContain(`/internal/users/${rustSide.id}/linear-agent/disconnect`)

    const again = await rustOnly('DELETE', '/api/integrations/linear', rustSide.client)
    expect(again.status).toBe(200)
    expect(bodyJson<{ linear: Record<string, unknown> }>(again).linear.connected).toBe(false)
  })

  it('keeps the Linear connection when Node cannot disconnect the agent', async () => {
    const who = people.linearRust!
    await database.pg.query(
      `insert into linear_installations (organization_id, user_id, app_user_id, name, access_token, refresh_token, expires_at, connected_at)
       values ($1, $2, 'bot-user', 'Linear workspace', 'lin-token', 'lin-refresh', 4102444800000, 1767000000000)`,
      [`org-fail-${who.id}`, who.id],
    )
    try {
      middle.failsWith = 500
      const answer = await rustOnly('DELETE', '/api/integrations/linear', who.client)
      expect(answer.status).toBe(503)
      expect(bodyJson(answer)).toEqual({ error: 'the server is not available, try again' })
      expect(await integrationRow(who.id, 'linear')).toBeDefined()
      const rows = await database.pg.query<{ user_id: string }>(
        'select user_id from linear_installations where user_id = $1',
        [who.id],
      )
      expect(rows).toHaveLength(1)
    } finally {
      middle.failsWith = undefined
      await database.pg.query('delete from linear_installations where user_id = $1', [who.id])
    }
  })

  it('answers 503 on the connection writes while Rust is configured but away', async () => {
    const launcher = path.join(dir, 'missing-rust.sh')
    writeFileSync(launcher, '#!/bin/sh\nexit 1\n')
    chmodSync(launcher, 0o755)
    const front = await boot({ ...env, RUST_SERVER_BIN: launcher }, undefined, inject('templateDir'))
    try {
      const client = await new Client(front).signUp('guard@test.dev', 'Guard')
      const jsonHeaders = { 'content-type': 'application/json' }
      const requests: [string, string, string | undefined][] = [
        ['GET', '/api/integrations/meta/callback?state=x&code=y', undefined],
        ['POST', '/api/integrations/meta/complete', '{}'],
        ['DELETE', '/api/integrations/meta', undefined],
        ['POST', '/api/integrations/linear/token', json({ token: TOKEN })],
        ['DELETE', '/api/integrations/linear', undefined],
      ]
      for (const [method, url, body] of requests) {
        const headers = body === undefined ? { cookie: client.header() } : { cookie: client.header(), ...jsonHeaders }
        const answer = await ask(front.port, method, url, headers, body)
        expect(answer.status, `${method} ${url}`).toBe(503)
        expect(bodyJson(answer), `${method} ${url}`).toEqual({
          error: 'the server is not available, try again',
        })
      }
    } finally {
      front.stop()
      await front.stopped
    }
  })
})

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
