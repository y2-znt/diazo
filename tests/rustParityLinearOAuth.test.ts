/*
 * Linear agent OAuth in Rust (DIA-65): PKCE install handoff kept in
 * `linear_oauth_states`, the token exchange and identity lookup with Linear,
 * the installation row Node owns (via the internal route), desktop
 * completion and disconnect. Node and Rust share one Postgres and a local
 * Linear stub.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const CLIENT_ID = 'linear-client'
const CLIENT_SECRET = 'linear-secret'
const WEBHOOK_SECRET = 'linear-webhook'
const SCOPE = 'read,write,app:assignable'
const DESKTOP_PREFIX = 'desktop~'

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
    if (body !== undefined) outgoing.write(body)
    outgoing.end()
  })
}

const postJson = (port: number, url: string, cookie: string, body?: unknown) =>
  ask(
    port,
    'POST',
    url,
    { cookie, 'content-type': 'application/json' },
    body === undefined ? undefined : JSON.stringify(body),
  )

const bodyJson = <T = unknown>(answer: Answer): T =>
  JSON.parse(Buffer.from(answer.body, 'latin1').toString('utf8')) as T

const hash = (value: string) => createHash('sha256').update(value).digest('base64url')
const stateOf = (url: string) => new URL(url).searchParams.get('state') ?? ''
const normalizedStart = (url: string) =>
  url.replace(/state=[^&]+/, 'state=STATE').replace(/code_challenge=[^&]+/, 'code_challenge=CHALLENGE')

interface Captured {
  authorization: string | undefined
  body: string
}

describe.skipIf(!binary)('Node and Rust run the same Linear agent OAuth', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let linear: ReturnType<typeof createServer>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let env: Record<string, string>
  const tokenRequests: Captured[] = []
  const graphqlRequests: Captured[] = []
  const orgNames = new Map<string, string>()

  const person = async (email: string) => {
    const client = await new Client(node).signUp(email, 'Owner')
    const id = ((await (await client.get('/api/me')).json()) as { id: string }).id
    return { client, id }
  }

  const start = async (port: number, client: Client, desktop = false) => {
    const answer = await postJson(
      port,
      '/api/integrations/linear/start',
      client.header(),
      desktop ? { desktop: true } : undefined,
    )
    expect(answer.status).toBe(200)
    const url = bodyJson<{ url: string }>(answer).url
    return { answer, url, state: stateOf(url) }
  }

  const callback = (port: number, client: Client | undefined, state: string, code?: string) => {
    const query = new URLSearchParams({ state })
    if (code !== undefined) query.set('code', code)
    return ask(port, 'GET', `/api/integrations/linear/callback?${query}`, client ? { cookie: client.header() } : {})
  }

  const complete = (port: number, client: Client, query: Record<string, unknown>) =>
    postJson(port, '/api/integrations/linear/complete', client.header(), { query })

  const errorLocation = (message: string) => `/integrations?linearError=${encodeURIComponent(message)}`

  const install = async (port: number, client: Client, code: string) => {
    const { state } = await start(port, client)
    return callback(port, client, state, code)
  }

  const stateRow = async (state: string) => {
    const rows = await database.pg.query<{ user_id: string; verifier: string; expires_at: string }>(
      'select user_id, verifier, expires_at from linear_oauth_states where hash = $1',
      [hash(state)],
    )
    return rows[0]
  }

  const installation = async (userId: string) => {
    const rows = await database.pg.query<{
      organization_id: string
      user_id: string
      app_user_id: string
      name: string
      access_token: string
      refresh_token: string
      expires_at: string
      connected_at: string
    }>(
      'select organization_id, user_id, app_user_id, name, access_token, refresh_token, expires_at, connected_at from linear_installations where user_id = $1',
      [userId],
    )
    return rows[0]
  }

  const linearStatus = async (port: number, client: Client) => {
    const answer = await ask(port, 'GET', '/api/integrations', { cookie: client.header() })
    expect(answer.status).toBe(200)
    return bodyJson<{ linear: Record<string, unknown> }>(answer).linear
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-linear-oauth-'))
    database = await startDatabase()
    linear = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        const reply = (status: number, value: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(value))
        }
        const authorization = req.headers.authorization
        if (req.url === '/oauth/token' && req.method === 'POST') {
          tokenRequests.push({ authorization, body: raw })
          const form = new URLSearchParams(raw)
          const code = form.get('code') ?? ''
          const [kind = '', orgId = '', ...rest] = code.split(':')
          const orgName = rest.join(':')
          if (kind === 'drop') {
            req.socket.destroy()
            return
          }
          if (kind === 'bad-json') {
            res.writeHead(200, { 'content-type': 'text/plain' })
            return res.end('not json')
          }
          if (kind === 'http-500') return reply(500, { error: 'boom' })
          if (kind === 'reject') return reply(200, { error: 'invalid_grant' })
          if (kind === 'bad-shape') {
            return reply(200, { access_token: '', refresh_token: 'r', expires_in: 60 })
          }
          if (kind === 'zero-expiry') {
            return reply(200, { access_token: 'a', refresh_token: 'r', expires_in: 0 })
          }
          if (kind === 'string-expiry') {
            return reply(200, { access_token: 'a', refresh_token: 'r', expires_in: '3600' })
          }
          if (kind === 'huge-expiry') {
            return reply(200, {
              access_token: `access:${kind}:${orgId}`,
              refresh_token: 'refresh',
              expires_in: 1e300,
            })
          }
          orgNames.set(orgId, orgName)
          if (kind === 'gone') {
            void database.pg
              .query('delete from "user" where email = $1', [orgName])
              .then(() => reply(200, { access_token: `access:ok:${orgId}`, refresh_token: 'r', expires_in: 60 }))
            return
          }
          return reply(200, {
            access_token: `access:${kind}:${orgId}`,
            refresh_token: `refresh:${kind}:${orgId}`,
            expires_in: 3600,
            scope: 'read write',
          })
        }
        if (req.url === '/graphql' && req.method === 'POST') {
          graphqlRequests.push({ authorization, body: raw })
          const match = /^Bearer access:([^:]+):(.+)$/.exec(authorization ?? '')
          const kind = match?.[1] ?? ''
          const orgId = match?.[2] ?? ''
          if (kind === 'gdrop') {
            req.socket.destroy()
            return
          }
          if (kind === 'g401') return reply(401, { errors: [] })
          if (kind === 'g403') return reply(403, { errors: [] })
          if (kind === 'g429') return reply(429, { errors: [] })
          if (kind === 'gbadjson') {
            res.writeHead(200, { 'content-type': 'text/plain' })
            return res.end('<html>nope</html>')
          }
          if (kind === 'gauth') {
            return reply(200, { errors: [{ extensions: { code: 'AUTHENTICATION_ERROR' } }] })
          }
          if (kind === 'gforbidden') {
            return reply(200, { errors: [{ extensions: { code: 'FORBIDDEN' } }] })
          }
          if (kind === 'grate') {
            return reply(200, { errors: [{ extensions: { code: 'RATELIMITED' } }] })
          }
          if (kind === 'gerrors') return reply(200, { errors: [{}] })
          if (kind === 'gbadschema') {
            return reply(200, {
              data: { viewer: { id: 123, name: 'Viewer' }, organization: { id: orgId, name: 'N' } },
            })
          }
          if (kind === 'gmissing') return reply(200, { data: { viewer: { id: 'v', name: 'V' } } })
          return reply(200, {
            data: {
              viewer: { id: `viewer-${orgId}`, name: 'Viewer' },
              organization: { id: orgId, name: orgNames.get(orgId) ?? '' },
            },
          })
        }
        reply(404, { error: 'not found' })
      })
    })
    await new Promise<void>((resolve) => linear.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(linear.address() as AddressInfo).port}`
    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET,
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
      LINEAR_CLIENT_ID: CLIENT_ID,
      LINEAR_CLIENT_SECRET: CLIENT_SECRET,
      LINEAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
      LINEAR_API_URL: `${base}/graphql`,
      LINEAR_TOKEN_URL: `${base}/oauth/token`,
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
    linear?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts with PKCE state, prunes expired ones and marks desktop state like Node', async () => {
    const owner = await person('linear-start@test.dev')
    const nodeStart = await start(node.port, owner.client)
    const rustStart = await start(rust.port, owner.client)
    expect(writtenBy(rustStart.answer)).toBe('rust')
    expect(normalizedStart(rustStart.url)).toBe(normalizedStart(nodeStart.url))
    expect(rustStart.answer.headers['content-type']).toBe(nodeStart.answer.headers['content-type'])
    const url = new URL(rustStart.url)
    expect(url.origin + url.pathname).toBe('https://linear.app/oauth/authorize')
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID)
    expect(url.searchParams.get('redirect_uri')).toBe(`${node.base}/api/integrations/linear/callback`)
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('actor')).toBe('app')
    expect(url.searchParams.get('scope')).toBe(SCOPE)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(rustStart.state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(nodeStart.state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(rustStart.state).not.toBe(nodeStart.state)

    for (const [state, challenge] of [
      [nodeStart.state, new URL(nodeStart.url).searchParams.get('code_challenge')],
      [rustStart.state, url.searchParams.get('code_challenge')],
    ] as const) {
      const row = await stateRow(state)
      expect(row?.user_id).toBe(owner.id)
      expect(row?.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(hash(row?.verifier ?? '')).toBe(challenge)
      expect(Number(row?.expires_at)).toBeGreaterThan(Date.now() + 9 * 60_000)
      expect(Number(row?.expires_at)).toBeLessThan(Date.now() + 11 * 60_000)
    }

    await database.pg.query(
      'insert into linear_oauth_states (hash, user_id, verifier, expires_at) values ($1, $2, $3, 1)',
      ['expired-state', owner.id, 'verifier'],
    )
    await start(rust.port, owner.client)
    const pruned = await database.pg.query('select 1 from linear_oauth_states where hash = $1', ['expired-state'])
    expect(pruned).toHaveLength(0)

    const nodeDesktop = await start(node.port, owner.client, true)
    const rustDesktop = await start(rust.port, owner.client, true)
    expect(nodeDesktop.state.startsWith(DESKTOP_PREFIX)).toBe(true)
    expect(rustDesktop.state.startsWith(DESKTOP_PREFIX)).toBe(true)
    expect(normalizedStart(rustDesktop.url)).toBe(normalizedStart(nodeDesktop.url))
    expect(await stateRow(rustDesktop.state.slice(DESKTOP_PREFIX.length))).toBeDefined()

    for (const [method, route] of [
      ['POST', '/api/integrations/linear/start'],
      ['GET', '/api/integrations/linear/callback?state=x&code=y'],
      ['POST', '/api/integrations/linear/complete'],
      ['DELETE', '/api/integrations/linear'],
    ] as const) {
      const byNode = await ask(node.port, method, route)
      const byRust = await ask(rust.port, method, route)
      expect(differences(byNode, byRust), route).toEqual([])
      expect(byRust.status, route).toBe(401)
      expect(writtenBy(byRust), route).toBe('node')
    }
  })

  it('finishes the callback once, installs with PKCE and hides the tokens', async () => {
    const owner = await person('linear-callback@test.dev')
    const nodeStart = await start(node.port, owner.client)
    const nodeVerifier = (await stateRow(nodeStart.state))?.verifier
    const nodeDone = await callback(node.port, owner.client, nodeStart.state, 'ok:org-cb:Workspace CB')
    expect(nodeDone.status).toBe(302)
    expect(nodeDone.headers.location).toBe('/integrations?linear=connected')
    expect(writtenBy(nodeDone)).toBe('node')
    const nodeReplay = await callback(node.port, owner.client, nodeStart.state, 'ok:org-cb:Workspace CB')
    expect(nodeReplay.headers.location).toBe(errorLocation('The Linear handoff expired. Start the installation again.'))

    const rustStart = await start(rust.port, owner.client)
    const rustVerifier = (await stateRow(rustStart.state))?.verifier
    const rustDone = await callback(rust.port, owner.client, rustStart.state, 'ok:org-cb:Workspace CB')
    expect(rustDone.status).toBe(302)
    expect(rustDone.headers.location).toBe('/integrations?linear=connected')
    expect(writtenBy(rustDone)).toBe('rust')
    const rustReplay = await callback(rust.port, owner.client, rustStart.state, 'ok:org-cb:Workspace CB')
    expect(rustReplay.headers.location).toBe(nodeReplay.headers.location)
    expect(rustReplay.headers['content-type']).toBe(nodeReplay.headers['content-type'])

    const row = await installation(owner.id)
    expect(row).toMatchObject({
      organization_id: 'org-cb',
      user_id: owner.id,
      app_user_id: 'viewer-org-cb',
      name: 'Workspace CB',
    })
    expect(row?.access_token.startsWith('enc:v1:')).toBe(true)
    expect(row?.refresh_token.startsWith('enc:v1:')).toBe(true)
    expect(row?.access_token).not.toContain('access:')
    expect(row?.refresh_token).not.toContain('refresh:')
    const expires = Number(row?.expires_at)
    expect(expires).toBeGreaterThan(Date.now() + 50 * 60_000)
    expect(expires).toBeLessThan(Date.now() + 70 * 60_000)
    expect(Number(row?.connected_at)).toBeGreaterThan(Date.now() - 60_000)

    const rustStatus = await linearStatus(rust.port, owner.client)
    expect(rustStatus).toMatchObject({
      personalConnected: false,
      agentConfigured: true,
      agent: { connected: true, workspaceName: 'Workspace CB' },
    })
    const nodeStatus = await linearStatus(node.port, owner.client)
    expect(Object.keys(rustStatus).sort()).toEqual(Object.keys(nodeStatus).sort())
    expect(JSON.stringify(rustStatus)).not.toContain('access:')
    expect(JSON.stringify(rustStatus)).not.toContain('refresh:')

    const exchanges = tokenRequests.filter((request) => request.body.includes('org-cb'))
    expect(exchanges).toHaveLength(2)
    for (const request of exchanges) {
      const form = new URLSearchParams(request.body)
      expect(form.get('client_id')).toBe(CLIENT_ID)
      expect(form.get('client_secret')).toBe(CLIENT_SECRET)
      expect(form.get('code')).toBe('ok:org-cb:Workspace CB')
      expect(form.get('grant_type')).toBe('authorization_code')
      expect(form.get('redirect_uri')).toBe(`${node.base}/api/integrations/linear/callback`)
      expect(form.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    }
    expect(new URLSearchParams(exchanges[0]!.body).get('code_verifier')).toBe(nodeVerifier)
    expect(new URLSearchParams(exchanges[1]!.body).get('code_verifier')).toBe(rustVerifier)
    const shape = (body: string) => {
      const form = new URLSearchParams(body)
      return (
        form.get('client_id') +
        '|' +
        form.get('client_secret') +
        '|' +
        form.get('code') +
        '|' +
        form.get('grant_type') +
        '|' +
        form.get('redirect_uri')
      )
    }
    expect(shape(exchanges[0]!.body)).toBe(shape(exchanges[1]!.body))
    expect(tokenRequests.find((request) => request.body.includes('org-cb'))?.authorization).toBeUndefined()

    const identities = graphqlRequests.filter((request) => request.authorization === 'Bearer access:ok:org-cb')
    expect(identities).toHaveLength(2)
    expect(identities[0]!.body).toBe(identities[1]!.body)
    expect(JSON.parse(identities[0]!.body)).toEqual({
      query: 'query DoopAgentIdentity { viewer { id name } organization { id name } }',
      variables: {},
    })
  })

  it('consumes an empty code state, keeps a stranger from stealing a state and stores an empty name', async () => {
    const owner = await person('linear-state@test.dev')
    const empty = await start(rust.port, owner.client)
    const emptyAnswer = await callback(rust.port, owner.client, empty.state)
    expect(emptyAnswer.headers.location).toBe(
      errorLocation('The Linear handoff expired. Start the installation again.'),
    )
    const afterEmpty = await callback(rust.port, owner.client, empty.state, 'ok:org-empty:Empty')
    expect(afterEmpty.headers.location).toBe(errorLocation('The Linear handoff expired. Start the installation again.'))
    expect(await installation(owner.id)).toBeUndefined()

    for (const [port, orgId, suffix] of [
      [node.port, 'org-steal-node', 'node'],
      [rust.port, 'org-steal-rust', 'rust'],
    ] as const) {
      const owner = await person(`linear-steal-${suffix}@test.dev`)
      const stranger = await person(`linear-steal-${suffix}-stranger@test.dev`)
      const started = await start(port, owner.client)
      const stolen = await callback(port, stranger.client, started.state, `ok:${orgId}:Stolen`)
      expect(stolen.status).toBe(302)
      expect(stolen.headers.location).toBe(errorLocation('The Linear handoff expired. Start the installation again.'))
      expect(await installation(stranger.id)).toBeUndefined()
      const real = await callback(port, owner.client, started.state, `ok:${orgId}:Real`)
      expect(real.headers.location).toBe('/integrations?linear=connected')
      expect(await installation(owner.id)).toMatchObject({
        organization_id: orgId,
        app_user_id: `viewer-${orgId}`,
        name: 'Real',
      })
    }

    for (const [port, orgId, suffix] of [
      [node.port, 'org-empty-node', 'node'],
      [rust.port, 'org-empty-rust', 'rust'],
    ] as const) {
      const emptyName = await person(`linear-empty-${suffix}@test.dev`)
      const answer = await install(port, emptyName.client, `ok:${orgId}:`)
      expect(answer.headers.location).toBe('/integrations?linear=connected')
      expect(await installation(emptyName.id)).toMatchObject({ organization_id: orgId, name: '' })
    }
  })

  it('refuses a second workspace and a second installer with the same reasons', async () => {
    const owner = await person('linear-conflict@test.dev')
    const first = await install(node.port, owner.client, 'ok:org-cf-1:First')
    expect(first.headers.location).toBe('/integrations?linear=connected')

    const secondMessage = errorLocation('Disconnect your current Linear agent workspace before installing another.')
    for (const port of [node.port, rust.port]) {
      const started = await start(port, owner.client)
      const refused = await callback(port, owner.client, started.state, 'ok:org-cf-2:Second')
      expect(refused.status).toBe(302)
      expect(refused.headers.location).toBe(secondMessage)
      expect(writtenBy(refused)).toBe(port === rust.port ? 'rust' : 'node')
    }
    expect(await installation(owner.id)).toMatchObject({ organization_id: 'org-cf-1', name: 'First' })
    const sameWorkspace = await install(rust.port, owner.client, 'ok:org-cf-1:Renamed')
    expect(sameWorkspace.headers.location).toBe('/integrations?linear=connected')
    expect(await installation(owner.id)).toMatchObject({ organization_id: 'org-cf-1', name: 'Renamed' })

    for (const [orgId, suffix] of [
      ['org-shared-node', 'node'],
      ['org-shared-rust', 'rust'],
    ] as const) {
      const installer = await person(`linear-shared-${suffix}@test.dev`)
      expect((await install(rust.port, installer.client, `ok:${orgId}:Shared`)).headers.location).toBe(
        '/integrations?linear=connected',
      )
      const other = await person(`linear-shared-${suffix}-other@test.dev`)
      const takenMessage = errorLocation(
        'This Linear workspace already has a Diazo installer. Ask them to disconnect it first.',
      )
      for (const port of [node.port, rust.port]) {
        const started = await start(port, other.client)
        const refused = await callback(port, other.client, started.state, `ok:${orgId}:Other`)
        expect(refused.status).toBe(302)
        expect(refused.headers.location).toBe(takenMessage)
        expect(writtenBy(refused)).toBe(port === rust.port ? 'rust' : 'node')
      }
      expect(await installation(other.id)).toBeUndefined()
      expect(await installation(installer.id)).toMatchObject({ organization_id: orgId })
    }
  })

  it('maps token, GraphQL and save refusals to the same redirect reason', async () => {
    const owner = await person('linear-refuse@test.dev')
    const cases: [string, string][] = [
      ['reject:org-err:Err', 'Linear authorization expired or was rejected. Reinstall the agent.'],
      ['http-500:org-err:Err', 'Linear authorization expired or was rejected. Reinstall the agent.'],
      ['bad-json:org-err:Err', 'Linear authorization expired or was rejected. Reinstall the agent.'],
      ['bad-shape:org-err:Err', 'Linear authorization expired or was rejected. Reinstall the agent.'],
      ['zero-expiry:org-err:Err', 'Linear authorization expired or was rejected. Reinstall the agent.'],
      ['string-expiry:org-err:Err', 'Linear authorization expired or was rejected. Reinstall the agent.'],
      ['drop:org-err:Err', 'Could not reach Linear. Try connecting again.'],
      ['huge-expiry:org-err:Err', 'Could not install the Linear agent.'],
      ['g401:org-err:Err', 'Linear rejected this key. Reconnect with a valid key that has read access.'],
      ['g403:org-err:Err', 'Linear rejected this key. Reconnect with a valid key that has read access.'],
      ['gauth:org-err:Err', 'Linear rejected this key. Reconnect with a valid key that has read access.'],
      ['gforbidden:org-err:Err', 'Linear rejected this key. Reconnect with a valid key that has read access.'],
      ['g429:org-err:Err', 'Linear rate limit reached. Try again later.'],
      ['grate:org-err:Err', 'Linear rate limit reached. Try again later.'],
      ['gerrors:org-err:Err', 'Linear could not complete this request.'],
      ['gbadjson:org-err:Err', 'Linear could not complete this request.'],
      ['gbadschema:org-err:Err', 'Linear returned an unexpected response.'],
      ['gmissing:org-err:Err', 'Linear returned an unexpected response.'],
      ['gdrop:org-err:Err', 'Could not reach Linear. Try again.'],
    ]
    for (const [code, message] of cases) {
      const nodeAnswer = await install(node.port, owner.client, code)
      const rustAnswer = await install(rust.port, owner.client, code)
      expect(rustAnswer.status, code).toBe(302)
      expect(nodeAnswer.status, code).toBe(302)
      expect(rustAnswer.headers.location, code).toBe(errorLocation(message))
      expect(nodeAnswer.headers.location, code).toBe(errorLocation(message))
      expect(writtenBy(rustAnswer), code).toBe('rust')
    }
    expect(await installation(owner.id)).toBeUndefined()
  })

  it('refuses an expired state and keeps nothing for an account deleted meanwhile', async () => {
    for (const [port, side] of [
      [node.port, 'node'],
      [rust.port, 'rust'],
    ] as const) {
      const late = await person(`linear-late-${side}@test.dev`)
      const { state } = await start(port, late.client)
      await database.pg.query('update linear_oauth_states set expires_at = 1 where hash = $1', [hash(state)])
      const expired = await callback(port, late.client, state, `ok:org-late-${side}:Late`)
      expect(expired.headers.location).toBe(errorLocation('The Linear handoff expired. Start the installation again.'))
      expect(await installation(late.id)).toBeUndefined()

      const email = `linear-gone-${side}@test.dev`
      const gone = await person(email)
      const answer = await install(port, gone.client, `gone:org-gone-${side}:${email}`)
      expect(answer.headers.location).toBe(errorLocation('Could not install the Linear agent.'))
      expect(await installation(gone.id)).toBeUndefined()
    }
  })

  it('completes a desktop round trip under its own session and refuses another account', async () => {
    for (const [port, orgId, suffix] of [
      [node.port, 'org-desk-node', 'node'],
      [rust.port, 'org-desk-rust', 'rust'],
    ] as const) {
      const app = await person(`linear-desktop-app-${suffix}@test.dev`)
      const other = await person(`linear-desktop-other-${suffix}@test.dev`)
      const started = await start(port, app.client, true)
      expect(started.state.startsWith(DESKTOP_PREFIX)).toBe(true)
      const stolen = await complete(port, other.client, {
        state: started.state,
        code: `ok:${orgId}:Desktop`,
      })
      expect(stolen.status).toBe(200)
      expect(bodyJson<{ to: string }>(stolen).to).toBe(
        errorLocation('The Linear handoff expired. Start the installation again.'),
      )
      expect(await installation(other.id)).toBeUndefined()

      const finished = await complete(port, app.client, {
        state: started.state,
        code: `ok:${orgId}:Desktop`,
      })
      expect(finished.status).toBe(200)
      expect(bodyJson(finished)).toEqual({ to: '/integrations?linear=connected' })
      expect(finished.headers['cache-control']).toBe('no-store')
      expect(writtenBy(finished)).toBe(port === rust.port ? 'rust' : 'node')
      expect(await installation(app.id)).toMatchObject({ organization_id: orgId, name: 'Desktop' })

      const replay = await complete(port, app.client, {
        state: started.state,
        code: `ok:${orgId}:Desktop`,
      })
      expect(replay.status).toBe(200)
      expect(bodyJson<{ to: string }>(replay).to).toBe(
        errorLocation('The Linear handoff expired. Start the installation again.'),
      )
    }
  })

  it('disconnects like Node, isolated by user and idempotent', async () => {
    const owner = await person('linear-disconnect@test.dev')
    const stranger = await person('linear-disconnect-stranger@test.dev')
    await install(rust.port, owner.client, 'ok:org-disconnect:Disconnect')

    expect(
      (await ask(rust.port, 'DELETE', '/api/integrations/linear', { cookie: stranger.client.header() })).status,
    ).toBe(200)
    expect(await installation(owner.id)).toMatchObject({ organization_id: 'org-disconnect' })

    const byNode = await ask(node.port, 'DELETE', '/api/integrations/linear', { cookie: owner.client.header() })
    expect(byNode.status).toBe(200)
    expect(bodyJson<{ linear: { connected: boolean } }>(byNode).linear.connected).toBe(false)
    expect(await installation(owner.id)).toBeUndefined()

    await install(rust.port, owner.client, 'ok:org-disconnect:Disconnect')
    const byRust = await ask(rust.port, 'DELETE', '/api/integrations/linear', { cookie: owner.client.header() })
    expect(byRust.status).toBe(200)
    expect(differences(byNode, byRust)).toEqual(['header:x-powered-by'])
    expect(writtenBy(byRust)).toBe('rust')
    expect(await installation(owner.id)).toBeUndefined()

    const again = await ask(rust.port, 'DELETE', '/api/integrations/linear', { cookie: owner.client.header() })
    expect(again.status).toBe(200)
    expect(bodyJson<{ linear: { connected: boolean } }>(again).linear.connected).toBe(false)
  })

  it('reports the disabled app and refuses like Node when Linear is not configured', async () => {
    const unconfigured = await boot(
      {
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: SECRET,
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions-off'),
        ADMIN_EMAILS: 'boss@test.dev',
      },
      undefined,
      inject('templateDir'),
    )
    const mid = await startMiddle(() => unconfigured.port)
    const front = await startRust(binary as string, {
      env: {
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: SECRET,
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions-off'),
        ADMIN_EMAILS: 'boss@test.dev',
        BETTER_AUTH_URL: unconfigured.base,
        NODE_SERVER_URL: mid.url,
      },
    })
    try {
      const owner = await new Client(unconfigured).signUp('linear-off@test.dev', 'Owner')
      await until(async () => {
        const rows = await database.pg.query('select 1 from "user" where email = $1', ['linear-off@test.dev'])
        return rows.length > 0
      }, 'the unconfigured owner in Postgres')
      const nodeStatus = await ask(unconfigured.port, 'GET', '/api/integrations', { cookie: owner.header() })
      const rustStatus = await ask(front.port, 'GET', '/api/integrations', { cookie: owner.header() })
      expect(differences(nodeStatus, rustStatus)).toEqual(['header:x-powered-by'])
      expect(bodyJson<{ linear: Record<string, unknown> }>(rustStatus).linear).toMatchObject({
        connected: false,
        agentConfigured: false,
        agent: { connected: false },
      })

      const nodeStart = await ask(unconfigured.port, 'POST', '/api/integrations/linear/start', {
        cookie: owner.header(),
      })
      const rustStart = await ask(front.port, 'POST', '/api/integrations/linear/start', {
        cookie: owner.header(),
      })
      expect(differences(nodeStart, rustStart)).toEqual(['header:x-powered-by'])
      expect(rustStart.status).toBe(400)
      expect(bodyJson(rustStart)).toEqual({ error: 'The Linear agent is not configured on this server.' })
      expect(writtenBy(rustStart)).toBe('rust')

      const message = 'The Linear agent is not configured.'
      const nodeCallback = await ask(unconfigured.port, 'GET', '/api/integrations/linear/callback?state=x&code=y', {
        cookie: owner.header(),
      })
      const rustCallback = await ask(front.port, 'GET', '/api/integrations/linear/callback?state=x&code=y', {
        cookie: owner.header(),
      })
      expect(differences(nodeCallback, rustCallback)).toEqual(['header:x-powered-by'])
      expect(rustCallback.headers.location).toBe(errorLocation(message))

      const nodeComplete = await postJson(unconfigured.port, '/api/integrations/linear/complete', owner.header(), {
        query: { state: 'x', code: 'y' },
      })
      const rustComplete = await postJson(front.port, '/api/integrations/linear/complete', owner.header(), {
        query: { state: 'x', code: 'y' },
      })
      expect(differences(nodeComplete, rustComplete)).toEqual(['header:x-powered-by'])
      expect(bodyJson(rustComplete)).toEqual({ to: errorLocation(message) })
      expect(writtenBy(rustComplete)).toBe('rust')
    } finally {
      front.child.kill()
      mid.close()
      unconfigured.stop()
      await unconfigured.stopped
    }
  })
})

describe.skipIf(!binary)('with Rust in front, Linear OAuth is Rust and answers 503 when Rust is away', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server
  let pids: string
  let broken: string
  let user: Client

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-linear-front-'))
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
        LINEAR_CLIENT_ID: CLIENT_ID,
        LINEAR_CLIENT_SECRET: CLIENT_SECRET,
        LINEAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
        LINEAR_API_URL: 'http://127.0.0.1:9/graphql',
        LINEAR_TOKEN_URL: 'http://127.0.0.1:9/oauth/token',
        REQUIRE_EMAIL_VERIFICATION: 'false',
      },
      undefined,
      inject('templateDir'),
    )
    user = await new Client(server).signUp('front-linear@test.dev', 'Front')
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes state through Rust, then leaves Linear OAuth to 503 from Node when Rust is killed', async () => {
    const started = await user.post('/api/integrations/linear/start')
    expect(started.status).toBe(200)
    expect(started.headers.get('x-powered-by')).toBeNull()
    const url = new URL(((await started.json()) as { url: string }).url)
    expect(url.origin + url.pathname).toBe('https://linear.app/oauth/authorize')
    const states = async () =>
      (await database.pg.query<{ n: number }>('select count(*)::int as n from linear_oauth_states'))[0]!.n
    expect(await states()).toBe(1)

    writeFileSync(broken, '')
    process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    await until(async () => {
      const res = await user.get('/api/integrations').catch(() => undefined)
      return res && res.headers.get('x-powered-by') ? res : undefined
    }, 'Node holds the public port')

    const error = { error: 'the server is not available, try again' }
    const offlineStart = await user.post('/api/integrations/linear/start')
    expect(offlineStart.status).toBe(503)
    expect(await offlineStart.json()).toEqual(error)
    const offlineCallback = await user.get('/api/integrations/linear/callback?state=x&code=y')
    expect(offlineCallback.status).toBe(503)
    expect(await offlineCallback.json()).toEqual(error)
    const offlineComplete = await user.post('/api/integrations/linear/complete', {
      query: { state: 'x', code: 'y' },
    })
    expect(offlineComplete.status).toBe(503)
    expect(await offlineComplete.json()).toEqual(error)
    const offlineDelete = await user.delete('/api/integrations/linear')
    expect(offlineDelete.status).toBe(503)
    expect(await offlineDelete.json()).toEqual(error)
    expect(await states()).toBe(1)
  })
})
