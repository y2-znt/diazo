import { createDecipheriv } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { freePort } from './freePort.ts'
import { HandWorker } from './handWorker.ts'
import { boot, Client, until, type Server } from './harness.ts'
import { RunBoard } from './runRig.ts'
import { rustBinary } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const API = '/api/model-account'
const CUSTOM = '/api/custom-providers'
const KEYS = { node: Buffer.alloc(32, 83), rust: Buffer.alloc(32, 27) }
const KEY = 'sk-or-test-catalog-never-sent'
const PROVIDER_KEY = 'test-key-for-local-provider'
const TENANT = 'test-tenant-for-local-provider'
const REFRESH = 'test-oauth-refresh'
const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'test-account' } }

function open(value: string | null) {
  if (value === null) return null
  const match = /^enc:v1:(node|rust):(.+)$/.exec(value)
  expect(match).not.toBeNull()
  const key = KEYS[match![1] as keyof typeof KEYS]
  const bytes = Buffer.from(match![2]!, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(-16))
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8')
}

function keyList(first: keyof typeof KEYS, other: keyof typeof KEYS) {
  return [first, other].map((id) => `${id}:${KEYS[id].toString('base64')}`).join(',')
}

interface Row {
  kind: string
  model: string | null
  reasoning_effort: string | null
  custom: unknown
  api_key: string | null
  custom_headers: string | null
  access_token: string | null
  refresh_token: string | null
  connected_at: number
  updated_at: number
  expires_at: number | null
}

describe.skipIf(!binary)('Node and Rust persist compatible model accounts', () => {
  let temp: string
  let node: Server
  let front: Server
  let fixture: HttpServer
  let database: Awaited<ReturnType<typeof startDatabase>>
  let env: Record<string, string>
  let user: Client
  let userId: string
  let variant: string
  let provider: { name: string; apiType: string; baseUrl: string; models: { id: string; vision: boolean }[] }
  const access: { path: string; bearer?: string; tenant?: string }[] = []
  const grants: string[] = []

  const rows = () => database.pg.query<Row>('select * from model_accounts where user_id = $1 order by kind', [userId])
  const configRow = async (kind: string) => (await rows()).find((row) => row.kind === kind)!
  const request = (server: Server, method: string, route: string, body?: unknown, cookie = user.header()) =>
    fetch(server.base + route, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    })
  const stableHeaders = (response: Response) =>
    [...response.headers].filter(([name]) => !['date', 'connection', 'keep-alive'].includes(name))

  beforeAll(async () => {
    temp = mkdtempSync(path.join(tmpdir(), 'diazo-model-accounts-'))
    database = await startDatabase()
    fixture = createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/oauth/token') {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        const form = new URLSearchParams(Buffer.concat(chunks).toString())
        const grant = form.get('grant_type') ?? ''
        grants.push(grant)
        if (grant === 'refresh_token') {
          if (form.get('refresh_token') !== REFRESH) {
            res.statusCode = 400
            return res.end(JSON.stringify({ error: 'invalid_grant' }))
          }
          return res.end(JSON.stringify({ access_token: 'fresh-access', refresh_token: 'fresh-refresh' }))
        }
        return res.end(
          JSON.stringify({
            access_token: 'node-access',
            refresh_token: REFRESH,
            id_token: `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`,
          }),
        )
      }
      access.push({
        path: req.url ?? '',
        bearer: req.headers.authorization,
        tenant: req.headers['x-tenant'] as string | undefined,
      })
      return res.end(JSON.stringify(req.url?.startsWith('/codex') ? { models: [] } : { data: [{ id: 'm1' }] }))
    })
    const port = await freePort()
    await new Promise<void>((resolve, reject) => fixture.once('error', reject).listen(port, '127.0.0.1', resolve))
    const local = `http://127.0.0.1:${port}`
    provider = {
      name: 'Local test provider',
      apiType: 'openai-chat',
      baseUrl: `${local}/v1`,
      models: [{ id: 'm1', vision: true }],
    }

    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      SECRETS_ENCRYPTION_KEYS: keyList('node', 'rust'),
      DOOP_CUSTOM_PROVIDER_PRIVATE_HOSTS: 'true',
      CHATGPT_OAUTH_ISSUER: local,
      CHATGPT_MODELS_URL: `${local}/codex`,
      RUST_SERVER_BIN: '',
    }
    node = await boot(env, undefined, inject('templateDir'))
    user = await new Client(node).signUp('model-parity@example.test', 'Model Parity')
    userId = ((await (await user.get('/api/me')).json()) as { id: string }).id
    const saved = await request(node, 'POST', CUSTOM, {
      ...provider,
      apiKey: PROVIDER_KEY,
      headers: { 'X-Tenant': TENANT },
    })
    expect(saved.status).toBe(200)
    const account = (await rows()).find((row) => row.kind.startsWith('custom:'))!
    variant = account.kind
    expect(account.api_key).toMatch(/^enc:v1:node:/)
    expect(account.custom_headers).toMatch(/^enc:v1:node:/)
    const authorize = await fetch(node.base + API + '/chatgpt/authorize', {
      method: 'POST',
      headers: { cookie: user.header(), forwarded: 'for=127.0.0.1' },
    })
    expect(authorize.status).toBe(200)
    expect((await request(node, 'POST', API + '/chatgpt', { redirect: 'test-code' })).status).toBe(200)
    expect((await configRow('chatgpt')).refresh_token).toMatch(/^enc:v1:node:/)
    const launcher = path.join(temp, 'rust')
    writeFileSync(
      launcher,
      `#!/bin/sh\n[ -e '${path.join(temp, 'stopped')}' ] && exit 1\necho $$ > '${path.join(temp, 'pid')}'\nexport SECRETS_ENCRYPTION_KEYS='${keyList('rust', 'node')}'\nexec '${path.resolve(binary!)}'\n`,
    )
    chmodSync(launcher, 0o755)
    front = await boot(
      { ...env, RUST_SERVER_BIN: launcher, DOOP_AGENT_RUNNER: 'separate' },
      undefined,
      inject('templateDir'),
    )
    await until(async () => (await configRow(variant)).api_key?.startsWith('enc:v1:rust:'), 'Rust reseal')
  }, 120_000)

  afterAll(async () => {
    front?.stop()
    node?.stop()
    await Promise.all([front?.stopped, node?.stopped])
    if (fixture?.listening) await new Promise<void>((resolve) => fixture.close(() => resolve()))
    await database?.remove()
    if (temp) rmSync(temp, { recursive: true, force: true })
  })

  it('opens Node credentials in Rust and lets Node use the Rust-sealed key and headers', async () => {
    const row = await configRow(variant)
    expect(open(row.api_key)).toBe(PROVIDER_KEY)
    expect(row.custom_headers).toMatch(/^enc:v1:rust:/)
    expect(JSON.parse(open(row.custom_headers)!)).toEqual({ 'X-Tenant': TENANT })
    const body = { kind: variant, apiType: provider.apiType, baseUrl: provider.baseUrl }
    const byNode = await request(node, 'POST', CUSTOM + '/models', body)
    const byFront = await request(front, 'POST', CUSTOM + '/models', body)
    expect(byNode.status).toBe(200)
    expect(byFront.status).toBe(byNode.status)
    expect(await byFront.json()).toEqual(await byNode.json())
    expect(access.slice(-2)).toEqual(
      Array(2).fill({ path: '/v1/models', bearer: `Bearer ${PROVIDER_KEY}`, tenant: TENANT }),
    )
  })

  it('keeps the HTTP response and matching rules of the Settings view', async () => {
    const tag = (await request(node, 'GET', API)).headers.get('etag')!
    for (const [method, route, headers] of [
      ['GET', API + '?from=settings', {}],
      ['GET', API + '/', {}],
      ['GET', '/API/Model-Account', {}],
      ['HEAD', API, {}],
      ['OPTIONS', API, {}],
      ['GET', API, { 'if-none-match': tag }],
    ] as const) {
      const read = (server: Server) =>
        fetch(server.base + route, { method, headers: { cookie: user.header(), ...headers } })
      const [byNode, byFront] = await Promise.all([read(node), read(front)])
      expect(byFront.status, route).toBe(byNode.status)
      expect(stableHeaders(byFront), route).toEqual(stableHeaders(byNode))
      expect(await byFront.text(), route).toBe(await byNode.text())
    }
  })

  it('writes equivalent rows for key connection, settings and custom edits, and rolls back to Node', async () => {
    const route = API + '/openrouter-key'
    const byNode = await request(node, 'POST', route, { apiKey: KEY })
    expect(byNode.status).toBe(200)
    const original = await configRow('openrouter-key')
    expect(original.api_key).toMatch(/^enc:v1:node:/)
    const byFront = await request(front, 'POST', route, { apiKey: KEY })
    expect(byFront.status).toBe(byNode.status)
    expect(await byFront.text()).toBe(await byNode.text())
    expect(stableHeaders(byFront)).toEqual(stableHeaders(byNode))
    const stored = await configRow('openrouter-key')
    expect(stored.api_key).toMatch(/^enc:v1:rust:/)
    expect({ ...stored, api_key: open(stored.api_key), updated_at: original.updated_at }).toEqual({
      ...original,
      api_key: open(original.api_key),
    })
    expect((await request(front, 'PATCH', route, { enabled: false })).status).toBe(200)
    expect(await (await request(node, 'GET', API)).json()).toMatchObject({
      accounts: expect.arrayContaining([expect.objectContaining({ kind: 'openrouter-key', enabled: false })]),
    })

    const prior = await configRow(variant)
    const edited = await request(front, 'PUT', CUSTOM + '/' + variant, { ...provider, name: 'Renamed' })
    expect(edited.status).toBe(200)
    expect(await edited.text()).not.toContain(PROVIDER_KEY)
    expect(await configRow(variant)).toMatchObject({
      custom: { name: 'Renamed' },
      api_key: prior.api_key,
      custom_headers: prior.custom_headers,
    })
    const newKey = 'sk-replacement-provider-key'
    const newHeaders = { 'X-Tenant': 'replacement-tenant' }
    const editedSecrets = await request(front, 'PUT', CUSTOM + '/' + variant, {
      ...provider,
      apiKey: newKey,
      headers: newHeaders,
    })
    expect(editedSecrets.status).toBe(200)
    const updated = await configRow(variant)
    expect(open(updated.api_key)).toBe(newKey)
    expect(open(updated.custom_headers)).toBe(JSON.stringify(newHeaders))

    const openai = API + '/openai-key'
    expect((await request(front, 'POST', openai, { apiKey: 'sk-effort-test' })).status).toBe(200)
    expect((await request(front, 'PATCH', openai, { model: 'gpt-6-astra' })).status).toBe(200)
    expect((await request(front, 'PATCH', openai, { effort: 'high' })).status).toBe(200)
    const pick = await configRow('openai-key')
    expect(pick.model).toBe('gpt-6-astra')
    expect(pick.reasoning_effort).toBe('high')
    expect((await request(front, 'DELETE', openai)).status).toBe(200)

    const created = await request(front, 'POST', CUSTOM, {
      ...provider,
      name: 'Rust provider',
      apiKey: PROVIDER_KEY,
      headers: { 'X-Tenant': TENANT },
    })
    expect(created.status).toBe(200)
    const providers = (await rows()).filter((row) => row.kind.startsWith('custom:'))
    expect(providers).toHaveLength(2)
    const rustProvider = providers.find((row) => row.kind !== variant)!
    expect(rustProvider.api_key).toMatch(/^enc:v1:rust:/)
    expect(open(rustProvider.api_key)).toBe(PROVIDER_KEY)
    expect(rustProvider.custom).toMatchObject({ name: 'Rust provider' })
    expect(rustProvider.model).toBe('m1')
    expect(open(rustProvider.custom_headers)).toBe(JSON.stringify({ 'X-Tenant': TENANT }))
    expect((await request(node, 'DELETE', API + '/' + rustProvider.kind)).status).toBe(200)
    expect((await request(front, 'DELETE', route)).status).toBe(200)
    expect(await rows()).toEqual(expect.not.arrayContaining([expect.objectContaining({ kind: 'openrouter-key' })]))
  })

  it('leaves whole rows alone on refusal, malformed JSON or a failed SQL write', async () => {
    const before = await rows()
    const route = API + '/openrouter-key'
    expect((await request(front, 'POST', route, { apiKey: KEY }, '')).status).toBe(401)
    const invalid = await request(front, 'POST', route, { apiKey: 'invalid' })
    const invalidNode = await request(node, 'POST', route, { apiKey: 'invalid' })
    expect(invalid.status).toBe(400)
    expect(await invalid.text()).toBe(await invalidNode.text())
    expect((await request(front, 'POST', route, '{"apiKey":')).status).toBe(400)
    expect((await request(front, 'PUT', CUSTOM + '/' + variant, { ...provider, apiType: 'invalid' })).status).toBe(400)
    expect(
      (await request(front, 'POST', '/internal/model-accounts/' + userId, { op: 'disconnect', kind: variant })).status,
    ).toBe(404)
    await database.pg.query(
      "alter table model_accounts add constraint no_openrouter_test check (kind <> 'openrouter-key')",
    )
    try {
      expect((await request(front, 'POST', route, { apiKey: KEY })).status).toBe(503)
      expect(await rows()).toEqual(before)
    } finally {
      await database.pg.query('alter table model_accounts drop constraint no_openrouter_test')
    }
  })

  it('holds the custom provider limit under concurrent writes', async () => {
    const owner = await new Client(front).signUp('provider-limit@example.test', 'Provider Limit')
    const { id } = (await (await owner.get('/api/me')).json()) as { id: string }
    const attempts = await Promise.all(
      Array.from({ length: 12 }, () => request(front, 'POST', CUSTOM, provider, owner.header())),
    )
    expect(attempts.filter(({ status }) => status === 200)).toHaveLength(10)
    const denied = attempts.filter(({ status }) => status === 400)
    expect(denied).toHaveLength(2)
    const byNode = await request(node, 'POST', CUSTOM, provider, owner.header())
    expect(byNode.status).toBe(400)
    const message = await byNode.text()
    for (const answer of denied) expect(await answer.text()).toBe(message)
    expect(await database.pg.query('select kind from model_accounts where user_id = $1', [id])).toHaveLength(10)
  })

  it('refreshes a Node-issued token once for a worker and a browser, and Node uses the refreshed token', async () => {
    const client = new Client(front)
    client.cookies = new Map(user.cookies)
    const board = await RunBoard.open(client)
    const worker = await HandWorker.take(
      { pg: database.pg, web: front },
      await board.runOf(await board.queueCard('Test'), 'queued'),
    )
    expect((await worker.open()).status).toBe('job')
    await database.pg.query("update model_accounts set expires_at = 0 where user_id = $1 and kind = 'chatgpt'", [
      userId,
    ])
    const route = API + '/models?kind=chatgpt'
    expect((await worker.post('refresh-chatgpt', {}, 'incorrect-token')).status).toBe(401)
    expect(grants).toEqual(['authorization_code'])
    const [result, refresh] = await Promise.all([request(front, 'GET', route), worker.post('refresh-chatgpt')])
    expect(result.status).toBe(200)
    expect(refresh).toEqual({ status: 200, body: { result: null } })
    expect(grants).toEqual(['authorization_code', 'refresh_token'])
    const row = await configRow('chatgpt')
    expect(row.refresh_token).toMatch(/^enc:v1:rust:/)
    expect(open(row.refresh_token)).toBe('fresh-refresh')
    expect(open(row.access_token)).toBe('fresh-access')
    expect((await request(node, 'GET', route)).status).toBe(200)
    expect(access.at(-1)?.bearer).toBe('Bearer fresh-access')
    expect(grants).toHaveLength(2)
    expect((await worker.finish('Done.')).status).toBe(200)
  })

  it('refuses writes while Rust is down and restarts in Node mode on the same rows', async () => {
    const before = await rows()
    const route = API + '/' + variant
    const pid = Number(readFileSync(path.join(temp, 'pid'), 'utf8'))
    writeFileSync(path.join(temp, 'stopped'), '')
    process.kill(pid, 'SIGKILL')
    await until(
      async () => (await request(front, 'PATCH', route, { model: '' }).catch(() => undefined))?.status === 503,
      'Node refusing requests',
    )
    expect((await request(front, 'PATCH', route, { enabled: false })).status).toBe(503)
    expect((await request(front, 'GET', API)).status).toBe(200)
    expect(await rows()).toEqual(before)

    front.stop({ keepData: true })
    await front.stopped
    front = await boot({ ...env, SECRETS_ENCRYPTION_KEYS: keyList('rust', 'node') }, front.dataDir)
    const view = await request(front, 'GET', API)
    expect(view.status).toBe(200)
    expect(await view.json()).toMatchObject({
      accounts: expect.arrayContaining([expect.objectContaining({ kind: variant, enabled: true })]),
    })
    expect(await rows()).toEqual(before)
    expect((await request(front, 'PATCH', route, { enabled: false })).status).toBe(200)
  }, 20_000)
})
