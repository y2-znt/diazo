/*
 * Slack agent OAuth in Rust (DIA-65): signed install handoff kept in
 * `slack_oauth_states`, the code exchange with Slack, the installation row
 * Node owns (via the internal route), desktop completion and disconnect.
 * Node and Rust share one Postgres and a local Slack stub.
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
const CLIENT_ID = 'slack-client'
const CLIENT_SECRET = 'slack-secret'
const SIGNING_SECRET = 'signing-secret'
const SCOPES =
  'app_mentions:read,chat:write,commands,files:write,channels:history,groups:history,im:history,mpim:history'
const DESKTOP_PREFIX = 'desktop~'

vi.setConfig({ testTimeout: 120_000 })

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

const hashState = (value: string) => createHash('sha256').update(value).digest('base64url')

const stateOf = (url: string) => new URL(url).searchParams.get('state') ?? ''

const normalizedStart = (url: string) => url.replace(/state=[^&]+/, 'state=STATE')

interface SlackRequest {
  method: string
  url: string
  contentType: string | undefined
  body: URLSearchParams
}

describe.skipIf(!binary)('Node and Rust run the same Slack agent OAuth', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let slack: ReturnType<typeof createServer>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let env: Record<string, string>
  const requests: SlackRequest[] = []

  const person = async (email: string) => {
    const client = await new Client(node).signUp(email, 'Owner')
    const id = ((await (await client.get('/api/me')).json()) as { id: string }).id
    return { client, id }
  }

  const start = async (port: number, client: Client, desktop = false) => {
    const answer = await postJson(
      port,
      '/api/integrations/slack/start',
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
    return ask(port, 'GET', `/api/integrations/slack/callback?${query}`, client ? { cookie: client.header() } : {})
  }

  const complete = (port: number, client: Client, query: Record<string, unknown>) =>
    postJson(port, '/api/integrations/slack/complete', client.header(), { query })

  const errorLocation = (message: string) => `/integrations?slackError=${encodeURIComponent(message)}`

  const install = async (port: number, client: Client, team: string, name: string) => {
    const { state } = await start(port, client)
    return callback(port, client, state, `good:${team}:${name}`)
  }

  const installation = async (userId: string) => {
    const rows = await database.pg.query<{
      team_id: string
      user_id: string
      bot_user_id: string
      name: string
      bot_token: string
      connected_at: number
    }>(
      'select team_id, user_id, bot_user_id, name, bot_token, connected_at from slack_installations where user_id = $1',
      [userId],
    )
    return rows[0]
  }

  const slackStatus = async (port: number, client: Client) => {
    const answer = await ask(port, 'GET', '/api/integrations', { cookie: client.header() })
    expect(answer.status).toBe(200)
    return bodyJson<{ slack: Record<string, unknown> }>(answer).slack
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-slack-oauth-'))
    database = await startDatabase()
    slack = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        const body = new URLSearchParams(raw)
        requests.push({
          method: req.method ?? '',
          url: req.url ?? '',
          contentType: req.headers['content-type'],
          body,
        })
        const reply = (status: number, value: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(value))
        }
        if (req.url !== '/oauth.v2.access' || req.method !== 'POST') {
          return reply(404, { ok: false, error: 'unknown_method' })
        }
        const code = body.get('code') ?? ''
        if (code.startsWith('bom:') || code.startsWith('sur:')) {
          const team = code.slice(4)
          const payload = code.startsWith('bom:')
            ? JSON.stringify({
                ok: true,
                access_token: `xoxb-${team}`,
                token_type: 'bot',
                bot_user_id: `U-${team}`,
                team: { id: team, name: 'Bom' },
              })
            : `{"ok":true,"access_token":"xoxb-${team}","token_type":"bot","bot_user_id":"U-${team}","team":{"id":"${team}","name":"Sur\\ud800"}}`
          res.writeHead(200, { 'content-type': 'application/json' })
          return res.end((code.startsWith('bom:') ? '\ufeff' : '') + payload)
        }
        if (code === 'drop') {
          req.socket.destroy()
          return
        }
        if (code === 'bad-json') {
          res.writeHead(200, { 'content-type': 'text/plain' })
          return res.end('not json')
        }
        if (code === 'http-500') return reply(500, { ok: false, error: 'boom' })
        if (code === 'reject') return reply(200, { ok: false, error: 'invalid_code' })
        if (code === 'wrong-type') {
          return reply(200, {
            ok: true,
            access_token: 'xoxb-wrong',
            token_type: 'user',
            bot_user_id: 'U0BOT',
            team: { id: 'T-wrong', name: 'Wrong' },
          })
        }
        if (code === 'empty-token') {
          return reply(200, {
            ok: true,
            access_token: '',
            token_type: 'bot',
            bot_user_id: 'U0BOT',
            team: { id: 'T-empty', name: 'Empty' },
          })
        }
        if (code.startsWith('good:')) {
          const [, teamId = '', ...rest] = code.split(':')
          const teamName = rest.join(':')
          return reply(200, {
            ok: true,
            access_token: `xoxb-${teamId}`,
            token_type: 'bot',
            bot_user_id: `U-${teamId}`,
            team: { id: teamId, name: teamName },
          })
        }
        reply(200, { ok: false, error: 'invalid_code' })
      })
    })
    await new Promise<void>((resolve) => slack.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(slack.address() as AddressInfo).port}`
    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET,
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
      SLACK_CLIENT_ID: CLIENT_ID,
      SLACK_CLIENT_SECRET: CLIENT_SECRET,
      SLACK_SIGNING_SECRET: SIGNING_SECRET,
      SLACK_API_URL: base,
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
    slack?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts with one-time state, prunes expired ones and marks desktop state like Node', async () => {
    const owner = await person('slack-start@test.dev')
    const nodeStart = await start(node.port, owner.client)
    const rustStart = await start(rust.port, owner.client)
    expect(writtenBy(rustStart.answer)).toBe('rust')
    expect(normalizedStart(rustStart.url)).toBe(normalizedStart(nodeStart.url))
    expect(rustStart.answer.headers['content-type']).toBe(nodeStart.answer.headers['content-type'])
    const url = new URL(rustStart.url)
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize')
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID)
    expect(url.searchParams.get('scope')).toBe(SCOPES)
    expect(url.searchParams.get('redirect_uri')).toBe(`${node.base}/api/integrations/slack/callback`)
    expect(rustStart.state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(nodeStart.state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(rustStart.state).not.toBe(nodeStart.state)

    for (const [state, server] of [
      [nodeStart.state, 'node'],
      [rustStart.state, 'rust'],
    ] as const) {
      const rows = await database.pg.query<{ user_id: string; expires_at: string }>(
        'select user_id, expires_at from slack_oauth_states where hash = $1',
        [hashState(state)],
      )
      expect(rows, server).toHaveLength(1)
      expect(rows[0]!.user_id).toBe(owner.id)
      expect(Number(rows[0]!.expires_at)).toBeGreaterThan(Date.now() + 9 * 60_000)
      expect(Number(rows[0]!.expires_at)).toBeLessThan(Date.now() + 11 * 60_000)
    }

    await database.pg.query('insert into slack_oauth_states (hash, user_id, expires_at) values ($1, $2, 1)', [
      'expired-state',
      owner.id,
    ])
    await start(rust.port, owner.client)
    const pruned = await database.pg.query('select 1 from slack_oauth_states where hash = $1', ['expired-state'])
    expect(pruned).toHaveLength(0)

    const nodeDesktop = await start(node.port, owner.client, true)
    const rustDesktop = await start(rust.port, owner.client, true)
    expect(rustDesktop.state.startsWith(DESKTOP_PREFIX)).toBe(true)
    expect(nodeDesktop.state.startsWith(DESKTOP_PREFIX)).toBe(true)
    expect(normalizedStart(rustDesktop.url)).toBe(normalizedStart(nodeDesktop.url))
    const plain = rustDesktop.state.slice(DESKTOP_PREFIX.length)
    const stored = await database.pg.query('select user_id from slack_oauth_states where hash = $1', [hashState(plain)])
    expect(stored).toHaveLength(1)

    for (const [method, route] of [
      ['POST', '/api/integrations/slack/start'],
      ['GET', '/api/integrations/slack/callback?state=x&code=y'],
      ['POST', '/api/integrations/slack/complete'],
      ['DELETE', '/api/integrations/slack'],
    ] as const) {
      const byNode = await ask(node.port, method, route)
      const byRust = await ask(rust.port, method, route)
      expect(differences(byNode, byRust), route).toEqual([])
      expect(byRust.status, route).toBe(401)
      expect(writtenBy(byRust), route).toBe('node')
    }
  })

  it('finishes the callback once, stores the installation and hides its token', async () => {
    const owner = await person('slack-callback@test.dev')
    const nodeStart = await start(node.port, owner.client)
    const nodeDone = await callback(node.port, owner.client, nodeStart.state, 'good:T-cb1:Test Workspace')
    expect(nodeDone.status).toBe(302)
    expect(nodeDone.headers.location).toBe('/integrations?slack=connected')
    expect(writtenBy(nodeDone)).toBe('node')
    const nodeReplay = await callback(node.port, owner.client, nodeStart.state, 'good:T-cb1:Test Workspace')
    expect(nodeReplay.headers.location).toBe(errorLocation('The Slack handoff expired. Start the installation again.'))

    const rustStart = await start(rust.port, owner.client)
    const rustDone = await callback(rust.port, owner.client, rustStart.state, 'good:T-cb1:Test Workspace')
    expect(rustDone.status).toBe(302)
    expect(rustDone.headers.location).toBe('/integrations?slack=connected')
    expect(writtenBy(rustDone)).toBe('rust')
    const rustReplay = await callback(rust.port, owner.client, rustStart.state, 'good:T-cb1:Test Workspace')
    expect(rustReplay.headers.location).toBe(nodeReplay.headers.location)
    expect(rustReplay.headers['content-type']).toBe(nodeReplay.headers['content-type'])

    const row = await installation(owner.id)
    expect(row).toMatchObject({
      team_id: 'T-cb1',
      user_id: owner.id,
      bot_user_id: 'U-T-cb1',
      name: 'Test Workspace',
    })
    expect(row?.bot_token.startsWith('enc:v1:')).toBe(true)
    expect(row?.bot_token).not.toContain('xoxb-T-cb1')
    expect(typeof row?.connected_at).toBe('number')

    const rustStatus = await slackStatus(rust.port, owner.client)
    expect(rustStatus).toMatchObject({ connected: true, agentConfigured: true, workspaceName: 'Test Workspace' })
    expect(JSON.stringify(rustStatus)).not.toContain('xoxb-T-cb1')
    const nodeStatus = await slackStatus(node.port, owner.client)
    expect(Object.keys(rustStatus).sort()).toEqual(Object.keys(nodeStatus).sort())

    for (const request of requests.filter((entry) => entry.body.get('code') === 'good:T-cb1:Test Workspace')) {
      expect(request.contentType).toBe('application/x-www-form-urlencoded')
      expect(request.body.get('client_id')).toBe(CLIENT_ID)
      expect(request.body.get('client_secret')).toBe(CLIENT_SECRET)
      expect(request.body.get('redirect_uri')).toBe(`${node.base}/api/integrations/slack/callback`)
    }
    const exchangeBodies = new Set(
      requests
        .filter((entry) => entry.body.get('code') === 'good:T-cb1:Test Workspace')
        .map((entry) => entry.body.toString()),
    )
    expect(exchangeBodies.size).toBe(1)
  })

  it('consumes an empty code state, keeps a stranger from stealing a state and stores default names', async () => {
    const owner = await person('slack-state@test.dev')

    const empty = await start(rust.port, owner.client)
    const emptyAnswer = await callback(rust.port, owner.client, empty.state)
    expect(emptyAnswer.headers.location).toBe(errorLocation('The Slack handoff expired. Start the installation again.'))
    const afterEmpty = await callback(rust.port, owner.client, empty.state, 'good:T-state:Rust')
    expect(afterEmpty.headers.location).toBe(errorLocation('The Slack handoff expired. Start the installation again.'))
    expect(await installation(owner.id)).toBeUndefined()

    for (const [port, team, suffix] of [
      [node.port, 'T-steal-node', 'node'],
      [rust.port, 'T-steal-rust', 'rust'],
    ] as const) {
      const owner = await person(`slack-steal-${suffix}@test.dev`)
      const stranger = await person(`slack-steal-${suffix}-stranger@test.dev`)
      const started = await start(port, owner.client)
      const stolen = await callback(port, stranger.client, started.state, `good:${team}:Stolen`)
      expect(stolen.status).toBe(302)
      expect(stolen.headers.location).toBe(errorLocation('The Slack handoff expired. Start the installation again.'))
      expect(await installation(stranger.id)).toBeUndefined()
      const real = await callback(port, owner.client, started.state, `good:${team}:Real`)
      expect(real.headers.location).toBe('/integrations?slack=connected')
      expect(await installation(owner.id)).toMatchObject({ team_id: team, name: 'Real' })
    }

    const nameless = await person('slack-nameless@test.dev')
    const nodeStart = await start(node.port, nameless.client)
    const nodeNamed = await callback(node.port, nameless.client, nodeStart.state, 'good:T-nameless:')
    expect(nodeNamed.headers.location).toBe('/integrations?slack=connected')
    expect(await installation(nameless.id)).toMatchObject({ team_id: 'T-nameless', name: 'Slack workspace' })
    const rustStart = await start(rust.port, nameless.client)
    const rustNamed = await callback(rust.port, nameless.client, rustStart.state, 'good:T-nameless:')
    expect(rustNamed.headers.location).toBe(nodeNamed.headers.location)
    expect(await installation(nameless.id)).toMatchObject({ team_id: 'T-nameless', name: 'Slack workspace' })
  })

  it('refuses a second workspace and a second installer with the same reasons', async () => {
    const owner = await person('slack-conflict@test.dev')
    const first = await install(node.port, owner.client, 'T-conflict-1', 'First')
    expect(first.headers.location).toBe('/integrations?slack=connected')

    const secondMessage = errorLocation('Disconnect your current Slack workspace before installing another.')
    for (const port of [node.port, rust.port]) {
      const started = await start(port, owner.client)
      const refused = await callback(port, owner.client, started.state, 'good:T-conflict-2:Second')
      expect(refused.status).toBe(302)
      expect(refused.headers.location).toBe(secondMessage)
      expect(writtenBy(refused)).toBe(port === rust.port ? 'rust' : 'node')
    }
    expect(await installation(owner.id)).toMatchObject({ team_id: 'T-conflict-1', name: 'First' })
    const replayState = await callback(
      rust.port,
      owner.client,
      (await start(rust.port, owner.client)).state,
      'good:T-conflict-1:First',
    )
    expect(replayState.headers.location).toBe('/integrations?slack=connected')

    for (const [email, team] of [
      ['slack-shared-node@test.dev', 'T-shared-node'],
      ['slack-shared-rust@test.dev', 'T-shared-rust'],
    ] as const) {
      const installer = await person(email)
      const done = await install(rust.port, installer.client, team, 'Shared')
      expect(done.headers.location).toBe('/integrations?slack=connected')
      const other = await person(`${team}-other@test.dev`)
      const takenMessage = errorLocation(
        'This Slack workspace already has a Diazo installer. Ask them to disconnect it first.',
      )
      for (const port of [node.port, rust.port]) {
        const started = await start(port, other.client)
        const refused = await callback(port, other.client, started.state, `good:${team}:Other`)
        expect(refused.status).toBe(302)
        expect(refused.headers.location).toBe(takenMessage)
        expect(writtenBy(refused)).toBe(port === rust.port ? 'rust' : 'node')
      }
      expect(await installation(other.id)).toBeUndefined()
      expect(await installation(installer.id)).toMatchObject({ team_id: team })
    }
  })

  it('maps Slack refusals and broken exchanges to the same redirect reason', async () => {
    const owner = await person('slack-refuse@test.dev')
    const rejected = errorLocation('Slack authorization expired or was rejected. Install Diazo again.')
    for (const code of ['reject', 'http-500', 'bad-json', 'wrong-type', 'empty-token']) {
      const nodeState = await start(node.port, owner.client)
      const nodeAnswer = await callback(node.port, owner.client, nodeState.state, code)
      const rustState = await start(rust.port, owner.client)
      const rustAnswer = await callback(rust.port, owner.client, rustState.state, code)
      expect(nodeAnswer.status, code).toBe(302)
      expect(rustAnswer.status, code).toBe(302)
      expect(rustAnswer.headers.location, code).toBe(rejected)
      expect(nodeAnswer.headers.location, code).toBe(rejected)
      expect(writtenBy(rustAnswer), code).toBe('rust')
    }
    expect(await installation(owner.id)).toBeUndefined()

    const unreachable = errorLocation('Could not reach Slack. Try installing again.')
    for (const port of [node.port, rust.port]) {
      const started = await start(port, owner.client)
      const answer = await callback(port, owner.client, started.state, 'drop')
      expect(answer.status).toBe(302)
      expect(answer.headers.location).toBe(unreachable)
      expect(writtenBy(answer)).toBe(port === rust.port ? 'rust' : 'node')
    }
  })

  it('reads BOM and lone-surrogate Slack responses like Node', async () => {
    for (const [port, suffix] of [
      [node.port, 'node'],
      [rust.port, 'rust'],
    ] as const) {
      for (const prefix of ['bom', 'sur'] as const) {
        const who = await person(`slack-${prefix}-${suffix}@test.dev`)
        const team = `T-${prefix}-${suffix}`
        const started = await start(port, who.client)
        const answer = await callback(port, who.client, started.state, `${prefix}:${team}`)
        expect(answer.status).toBe(302)
        expect(answer.headers.location).toBe('/integrations?slack=connected')
        expect(writtenBy(answer)).toBe(port === rust.port ? 'rust' : 'node')
        const row = await installation(who.id)
        expect(row).toMatchObject({ team_id: team })
        expect(row?.name).toBe(prefix === 'bom' ? 'Bom' : 'Sur\ufffd')
      }
    }
  })

  it('completes a desktop round trip under its own session and refuses another account', async () => {
    for (const [port, team, suffix] of [
      [node.port, 'T-desk-node', 'node'],
      [rust.port, 'T-desk-rust', 'rust'],
    ] as const) {
      const app = await person(`slack-desktop-app-${suffix}@test.dev`)
      const other = await person(`slack-desktop-other-${suffix}@test.dev`)
      const started = await start(port, app.client, true)
      expect(started.state.startsWith(DESKTOP_PREFIX)).toBe(true)
      const stolen = await complete(port, other.client, { state: started.state, code: `good:${team}:Desktop` })
      expect(stolen.status).toBe(200)
      expect(bodyJson<{ to: string }>(stolen).to).toBe(
        errorLocation('The Slack handoff expired. Start the installation again.'),
      )
      expect(await installation(other.id)).toBeUndefined()

      const finished = await complete(port, app.client, { state: started.state, code: `good:${team}:Desktop` })
      expect(finished.status).toBe(200)
      expect(bodyJson(finished)).toEqual({ to: '/integrations?slack=connected' })
      expect(finished.headers['cache-control']).toBe('no-store')
      expect(writtenBy(finished)).toBe(port === rust.port ? 'rust' : 'node')
      expect(await installation(app.id)).toMatchObject({ team_id: team, name: 'Desktop' })

      const replay = await complete(port, app.client, { state: started.state, code: `good:${team}:Desktop` })
      expect(replay.status).toBe(200)
      expect(bodyJson<{ to: string }>(replay).to).toBe(
        errorLocation('The Slack handoff expired. Start the installation again.'),
      )
    }
  })

  it('disconnects like Node, isolated by user and idempotent', async () => {
    const owner = await person('slack-disconnect@test.dev')
    const stranger = await person('slack-disconnect-stranger@test.dev')
    await install(rust.port, owner.client, 'T-disconnect', 'Disconnect')

    expect(
      (await ask(rust.port, 'DELETE', '/api/integrations/slack', { cookie: stranger.client.header() })).status,
    ).toBe(200)
    expect(await installation(owner.id)).toMatchObject({ team_id: 'T-disconnect' })

    const byNode = await ask(node.port, 'DELETE', '/api/integrations/slack', { cookie: owner.client.header() })
    expect(byNode.status).toBe(200)
    expect(bodyJson<{ slack: { connected: boolean } }>(byNode).slack.connected).toBe(false)
    expect(await installation(owner.id)).toBeUndefined()

    await install(rust.port, owner.client, 'T-disconnect', 'Disconnect')
    const byRust = await ask(rust.port, 'DELETE', '/api/integrations/slack', { cookie: owner.client.header() })
    expect(byRust.status).toBe(200)
    expect(differences(byNode, byRust)).toEqual(['header:x-powered-by'])
    expect(writtenBy(byRust)).toBe('rust')
    expect(await installation(owner.id)).toBeUndefined()

    const again = await ask(rust.port, 'DELETE', '/api/integrations/slack', { cookie: owner.client.header() })
    expect(again.status).toBe(200)
    expect(bodyJson<{ slack: { connected: boolean } }>(again).slack.connected).toBe(false)
  })

  it('reports the disabled app and refuses like Node when Slack is not configured', async () => {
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
      const owner = await new Client(unconfigured).signUp('slack-off@test.dev', 'Owner')
      await until(async () => {
        const rows = await database.pg.query('select 1 from "user" where email = $1', ['slack-off@test.dev'])
        return rows.length > 0
      }, 'the unconfigured owner in Postgres')
      const nodeStatus = await ask(unconfigured.port, 'GET', '/api/integrations', { cookie: owner.header() })
      const rustStatus = await ask(front.port, 'GET', '/api/integrations', { cookie: owner.header() })
      expect(differences(nodeStatus, rustStatus)).toEqual(['header:x-powered-by'])
      expect(bodyJson<{ slack: unknown }>(rustStatus).slack).toEqual({ connected: false, agentConfigured: false })

      const nodeStart = await ask(unconfigured.port, 'POST', '/api/integrations/slack/start', {
        cookie: owner.header(),
      })
      const rustStart = await ask(front.port, 'POST', '/api/integrations/slack/start', { cookie: owner.header() })
      expect(differences(nodeStart, rustStart)).toEqual(['header:x-powered-by'])
      expect(rustStart.status).toBe(400)
      expect(bodyJson(rustStart)).toEqual({ error: 'The Slack agent is not configured on this server.' })
      expect(writtenBy(rustStart)).toBe('rust')

      const message = 'The Slack agent is not configured.'
      const nodeCallback = await ask(unconfigured.port, 'GET', '/api/integrations/slack/callback?state=x&code=y', {
        cookie: owner.header(),
      })
      const rustCallback = await ask(front.port, 'GET', '/api/integrations/slack/callback?state=x&code=y', {
        cookie: owner.header(),
      })
      expect(differences(nodeCallback, rustCallback)).toEqual(['header:x-powered-by'])
      expect(rustCallback.headers.location).toBe(errorLocation(message))

      const nodeComplete = await postJson(unconfigured.port, '/api/integrations/slack/complete', owner.header(), {
        query: { state: 'x', code: 'y' },
      })
      const rustComplete = await postJson(front.port, '/api/integrations/slack/complete', owner.header(), {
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

describe.skipIf(!binary)('with Rust in front, Slack OAuth is Rust and answers 503 when Rust is away', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server
  let pids: string
  let broken: string
  let user: Client

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-slack-front-'))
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
        SLACK_CLIENT_ID: CLIENT_ID,
        SLACK_CLIENT_SECRET: CLIENT_SECRET,
        SLACK_SIGNING_SECRET: SIGNING_SECRET,
        SLACK_API_URL: 'http://127.0.0.1:9',
        REQUIRE_EMAIL_VERIFICATION: 'false',
      },
      undefined,
      inject('templateDir'),
    )
    user = await new Client(server).signUp('front-slack@test.dev', 'Front')
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes state through Rust, then leaves Slack OAuth to 503 from Node when Rust is killed', async () => {
    const started = await user.post('/api/integrations/slack/start')
    expect(started.status).toBe(200)
    expect(started.headers.get('x-powered-by')).toBeNull()
    const url = new URL(((await started.json()) as { url: string }).url)
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize')
    const states = async () =>
      (await database.pg.query<{ n: number }>('select count(*)::int as n from slack_oauth_states'))[0]!.n
    expect(await states()).toBe(1)

    writeFileSync(broken, '')
    process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    await until(async () => {
      const res = await user.get('/api/integrations').catch(() => undefined)
      return res && res.headers.get('x-powered-by') ? res : undefined
    }, 'Node holds the public port')

    const error = { error: 'the server is not available, try again' }
    const offlineStart = await user.post('/api/integrations/slack/start')
    expect(offlineStart.status).toBe(503)
    expect(await offlineStart.json()).toEqual(error)
    const offlineCallback = await user.get('/api/integrations/slack/callback?state=x&code=y')
    expect(offlineCallback.status).toBe(503)
    expect(await offlineCallback.json()).toEqual(error)
    const offlineComplete = await user.post('/api/integrations/slack/complete', {
      query: { state: 'x', code: 'y' },
    })
    expect(offlineComplete.status).toBe(503)
    expect(await offlineComplete.json()).toEqual(error)
    const offlineDelete = await user.delete('/api/integrations/slack')
    expect(offlineDelete.status).toBe(503)
    expect(await offlineDelete.json()).toEqual(error)
    expect(await states()).toBe(1)
  })
})
