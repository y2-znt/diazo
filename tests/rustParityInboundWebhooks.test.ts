/*
 * Inbound Slack and Linear webhooks, checked by Rust (DIA-65): Rust verifies
 * the signature, freshness and shape and answers the provider; Node keeps the
 * durable inbox and its workers through `/internal/webhooks/...`.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, type Server } from './harness.ts'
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
const SLACK_SECRET = 'slack-signing-secret'
const LINEAR_SECRET = 'linear-webhook-secret'
const LINEAR_CLIENT = 'linear-client'
const FAR_FUTURE = 4_102_444_800_000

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

const bodyJson = <T = unknown>(answer: Answer): T =>
  JSON.parse(Buffer.from(answer.body, 'latin1').toString('utf8')) as T

function askChunked(
  port: number,
  url: string,
  headers: OutgoingHttpHeaders,
  chunks: (string | Buffer)[],
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, method: 'POST', path: url, headers }, (res) => {
      let text = ''
      res.setEncoding('latin1')
      res.on('data', (chunk: string) => (text += chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
    })
    outgoing.on('error', reject)
    for (const chunk of chunks) outgoing.write(chunk)
    outgoing.end()
  })
}

function slackHeaders(
  raw: string | Buffer,
  {
    timestamp = Math.floor(Date.now() / 1000),
    secret = SLACK_SECRET,
    signature,
    contentType = 'application/json',
  }: { timestamp?: number; secret?: string; signature?: string; contentType?: string } = {},
): Record<string, string> {
  const tag = signature ?? 'v0=' + createHmac('sha256', secret).update(`v0:${timestamp}:`).update(raw).digest('hex')
  return {
    'content-type': contentType,
    'x-slack-request-timestamp': String(timestamp),
    'x-slack-signature': tag,
  }
}

function linearHeaders(
  raw: string | Buffer,
  { secret = LINEAR_SECRET, signature }: { secret?: string; signature?: string } = {},
): Record<string, string> {
  return {
    'content-type': 'application/json',
    'linear-signature': signature ?? createHmac('sha256', secret).update(raw).digest('hex'),
  }
}

const slackEvent = (event: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'event_callback',
    team_id: 'T',
    event_id: 'E',
    api_app_id: 'A1',
    event,
    ...overrides,
  })

const linearEvent = (fields: Record<string, unknown>) =>
  JSON.stringify({
    webhookTimestamp: Date.now(),
    oauthClientId: LINEAR_CLIENT,
    ...fields,
  })

describe.skipIf(!binary)('Node and Rust verify the same Slack and Linear webhooks', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let people: Client[]
  let ids: string[]
  const env = (): Record<string, string> => ({
    DATABASE_URL: database.pg.url,
    BETTER_AUTH_SECRET: SECRET,
    CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    ADMIN_EMAILS: 'boss@test.dev',
    SLACK_CLIENT_ID: 'slack-client',
    SLACK_CLIENT_SECRET: 'slack-secret',
    SLACK_SIGNING_SECRET: SLACK_SECRET,
    SLACK_API_URL: 'http://127.0.0.1:9',
    LINEAR_CLIENT_ID: LINEAR_CLIENT,
    LINEAR_CLIENT_SECRET: 'linear-secret',
    LINEAR_WEBHOOK_SECRET: LINEAR_SECRET,
    LINEAR_API_URL: 'http://127.0.0.1:9',
    LINEAR_TOKEN_URL: 'http://127.0.0.1:9',
  })

  /** Send the same request to both ports and expect Node's answer minus Express. */
  const both = async (url: string, headers: OutgoingHttpHeaders, body?: string | Buffer, expectRust = true) => {
    const byNode = await ask(node.port, 'POST', url, headers, body)
    const byRust = await ask(rust.port, 'POST', url, headers, body)
    expect(differences(byNode, byRust), url).toEqual(expectRust ? ['header:x-powered-by'] : [])
    if (expectRust) expect(writtenBy(byRust)).toBe('rust')
    return { byNode, byRust }
  }
  const rustOnly = async (url: string, headers: OutgoingHttpHeaders, body?: string | Buffer) => {
    const answer = await ask(rust.port, 'POST', url, headers, body)
    expect(writtenBy(answer), url).toBe('rust')
    return answer
  }
  const nodeOnly = (url: string, headers: OutgoingHttpHeaders, body?: string | Buffer) =>
    ask(node.port, 'POST', url, headers, body)

  const slackInstall = async (teamId: string, userId: string, botUserId = 'U0BOT') => {
    await database.pg.query(
      `insert into slack_installations (team_id, user_id, bot_user_id, name, bot_token, connected_at)
       values ($1, $2, $3, 'Test workspace', 'xoxb-token', 1767000000000)`,
      [teamId, userId, botUserId],
    )
  }
  const linearInstall = async (organizationId: string, userId: string, appUserId = 'bot-user') => {
    await database.pg.query(
      `insert into linear_installations (organization_id, user_id, app_user_id, name, access_token, refresh_token, expires_at, connected_at)
       values ($1, $2, $3, 'Linear workspace', 'lin-token', 'lin-refresh', $4, 1767000000000)`,
      [organizationId, userId, appUserId, FAR_FUTURE],
    )
  }
  const slackRow = async (id: string) => {
    const rows = await database.pg.query<Record<string, unknown>>(
      `select channel_id, requester_id, thread_ts, response_url, title, prompt, canvas_id, follow_up,
              status, error, acknowledged, linked, reported
       from slack_sessions where id = $1`,
      [id],
    )
    return rows[0]
  }
  const linearRow = async (id: string) => {
    const rows = await database.pg.query<Record<string, unknown>>(
      `select issue_id, title, prompt, canvas_id, task_id, status, error, linked, acknowledged, reported
       from linear_sessions where id = $1`,
      [id],
    )
    return rows[0]
  }
  const insertSession = async (id: string, teamId: string, userId: string) => {
    await database.pg.query(
      `insert into slack_sessions (id, team_id, user_id, channel_id, thread_ts, requester_id, title, prompt, status, created_at, updated_at)
       values ($1, $2, $3, 'C1', '1.1', 'U1', 'Slack: brief', 'prompt', 'pending', 1767000000000, 1767000000000)`,
      [id, teamId, userId],
    )
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-webhooks-'))
    database = await startDatabase()
    const base = env()
    node = await boot(base, undefined, inject('templateDir'))
    people = []
    ids = []
    for (let index = 0; index < 6; index++) {
      const person = await new Client(node).signUp(`hooks-${index}@test.dev`, `Hooks ${index}`)
      people.push(person)
      ids.push(((await (await person.get('/api/me')).json()) as { id: string }).id)
    }
    middle = await startMiddle(() => node.port)
    rust = await startRust(binary as string, {
      env: { ...base, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: middle.url },
    })
    const [first, second, third, fourth, fifth, sixth] = ids as [string, string, string, string, string, string]
    await slackInstall('T-NODE', first)
    await slackInstall('T-RUST', second)
    await slackInstall('T-CMD-NODE', third)
    await slackInstall('T-CMD-RUST', fourth)
    await slackInstall('T-UN-NODE', fifth)
    await slackInstall('T-UN-RUST', sixth)
    await linearInstall('O-NODE', first)
    await linearInstall('O-RUST', second)
    await linearInstall('O-REV-NODE', fifth)
    await linearInstall('O-REV-RUST', sixth)
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    middle?.close()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('answers Slack signature and body errors with the same no-retry header', async () => {
    const empty = await both('/webhooks/slack', {})
    expect(empty.byNode.status).toBe(401)
    expect(empty.byNode.headers['x-slack-no-retry']).toBe('1')
    expect(bodyJson(empty.byRust)).toEqual({ error: 'Invalid Slack signature.' })

    const badFormat = await both('/webhooks/slack', slackHeaders('{}', { signature: 'v0=abc' }), '{}')
    expect(badFormat.byNode.status).toBe(401)
    expect(badFormat.byNode.headers['x-slack-no-retry']).toBe('1')

    const wrongSecret = await both('/webhooks/slack', slackHeaders('{}', { secret: 'other' }), '{}')
    expect(wrongSecret.byNode.status).toBe(401)

    const stale = await both(
      '/webhooks/slack',
      slackHeaders('{}', { timestamp: Math.floor(Date.now() / 1000) - 301 }),
      '{}',
    )
    expect(stale.byNode.status).toBe(401)

    const badJson = await both('/webhooks/slack', slackHeaders('{bad'), '{bad', false)
    expect(writtenBy(badJson.byRust)).toBe('node')
    expect(badJson.byNode.status).toBe(400)
    expect(bodyJson(badJson.byRust)).toEqual({ error: 'Invalid JSON.' })
    expect(badJson.byNode.headers['x-slack-no-retry']).toBe('1')

    for (const payload of [
      '{"type":"nope"}',
      '{"type":"url_verification","challenge":""}',
      '{"type":"event_callback","team_id":"T","event_id":"E","event":{"type":"message"}}',
      '{"type":"event_callback","team_id":"T","event_id":"E","event":{"type":"app_mention","user":null,"channel":"C","ts":"1"}}',
      '{"type":"event_callback","event_id":"E","event":{"type":"app_uninstalled"}}',
    ]) {
      const answer = await both('/webhooks/slack', slackHeaders(payload), payload)
      expect(answer.byNode.status, payload).toBe(400)
      expect(bodyJson(answer.byRust), payload).toEqual({ error: 'Invalid Slack event.' })
      expect(answer.byRust.headers['x-slack-no-retry']).toBe('1')
    }
  })

  it('answers the Slack URL verification challenge as text, including chunked bodies', async () => {
    const raw = JSON.stringify({ type: 'url_verification', challenge: 'challenge-123' })
    const { byRust } = await both('/webhooks/slack', slackHeaders(raw), raw)
    expect(byRust.status).toBe(200)
    expect(byRust.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(byRust.headers['x-slack-no-retry']).toBe('1')
    expect(byRust.body).toBe('challenge-123')

    const byNode = await askChunked(node.port, '/webhooks/slack', slackHeaders(raw), [raw.slice(0, 12), raw.slice(12)])
    const rustAnswer = await askChunked(rust.port, '/webhooks/slack', slackHeaders(raw), [
      raw.slice(0, 12),
      raw.slice(12),
    ])
    expect(differences(byNode, rustAnswer)).toEqual(['header:x-powered-by'])
    expect(writtenBy(rustAnswer)).toBe('rust')
    expect(rustAnswer.body).toBe('challenge-123')
  })

  it('hands to Node JSON and bodies Express reads differently', async () => {
    const loneSurrogate = '{"type":"url_verification","challenge":"ok","pad":"\\ud83d"}'
    const hugeExponent = '{"type":"url_verification","challenge":"ok","pad":1e400}'
    const deep = `{"type":"url_verification","challenge":"ok","pad":${'['.repeat(200)}0${']'.repeat(200)}}`
    for (const raw of [loneSurrogate, hugeExponent, deep]) {
      const answer = await both('/webhooks/slack', slackHeaders(raw), raw, false)
      expect(writtenBy(answer.byRust), raw.slice(0, 60)).toBe('node')
      expect(answer.byNode.status, raw.slice(0, 60)).toBe(200)
      expect(answer.byRust.body, raw.slice(0, 60)).toBe('ok')
    }

    for (const contentType of [undefined, 'nope']) {
      const headers: OutgoingHttpHeaders = { ...slackHeaders('{}') }
      if (contentType === undefined) delete headers['content-type']
      else headers['content-type'] = contentType
      const answer = await both('/webhooks/slack', headers, '{}', false)
      expect(writtenBy(answer.byRust), String(contentType)).toBe('node')
      expect(answer.byNode.status, String(contentType)).toBe(401)
    }

    const gzipRaw = '{"type":"url_verification","challenge":"gz"}'
    const gzipHeaders = { ...slackHeaders(gzipRaw), 'content-encoding': 'gzip' }
    const gzip = await both('/webhooks/slack', gzipHeaders, gzipSync(gzipRaw), false)
    expect(writtenBy(gzip.byRust)).toBe('node')
    expect(gzip.byNode.status).toBe(200)
    expect(gzip.byRust.body).toBe('gz')

    const linearHuge = '{"type":"Issue","action":"create","webhookTimestamp":1e400}'
    const linear = await both('/webhooks/linear', linearHeaders(linearHuge), linearHuge, false)
    expect(writtenBy(linear.byRust)).toBe('node')
    expect(linear.byNode.status).toBe(400)
    expect(bodyJson(linear.byRust)).toEqual({ error: 'Invalid or expired Linear event.' })
  })

  it('falls back to the Node route when the internal inbox call fails', async () => {
    middle.failsWith = 500
    try {
      const raw = slackEvent(
        {
          type: 'app_mention',
          user: 'U1',
          channel: 'C1',
          ts: '1700000000.000555',
          text: '<@U0BOT> fallback brief',
        },
        { event_id: 'E-FALLBACK', team_id: 'T-RUST' },
      )
      const answer = await ask(rust.port, 'POST', '/webhooks/slack', slackHeaders(raw), raw)
      expect(answer.status).toBe(200)
      expect(bodyJson(answer)).toEqual({ ok: true })
      expect(writtenBy(answer)).toBe('node')
      const rows = await database.pg.query<{ status: string }>('select status from slack_sessions where id = $1', [
        'E-FALLBACK',
      ])
      expect(rows).toHaveLength(1)
      expect(rows[0]?.status).toBe('pending')
    } finally {
      middle.failsWith = undefined
    }
  })

  it('writes the same Slack mention once, through the Node inbox', async () => {
    const event = (id: string, team: string) =>
      slackEvent(
        {
          type: 'app_mention',
          user: 'U1',
          channel: 'C1',
          ts: '1700000000.000100',
          text: '<@U0BOT> design a pricing page for a note-taking app',
        },
        { event_id: id, team_id: team },
      )
    const nodeRaw = event('E-NODE', 'T-NODE')
    const rustRaw = event('E-RUST', 'T-RUST')
    const nodeAnswer = await nodeOnly('/webhooks/slack', slackHeaders(nodeRaw), nodeRaw)
    const rustAnswer = await rustOnly('/webhooks/slack', slackHeaders(rustRaw), rustRaw)
    expect(bodyJson(nodeAnswer)).toEqual({ ok: true })
    expect(bodyJson(rustAnswer)).toEqual({ ok: true })

    expect(await slackRow('E-RUST')).toEqual(await slackRow('E-NODE'))
    expect(await slackRow('E-RUST')).toMatchObject({
      channel_id: 'C1',
      requester_id: 'U1',
      status: 'pending',
      canvas_id: null,
      follow_up: false,
    })

    const duplicate = await rustOnly('/webhooks/slack', slackHeaders(rustRaw), rustRaw)
    expect(bodyJson(duplicate)).toEqual({ ok: true })
    const rows = await database.pg.query<{ count: string }>(
      'select count(*)::text as count from slack_sessions where id = $1',
      ['E-RUST'],
    )
    expect(rows[0]?.count).toBe('1')

    const ignored = slackEvent(
      { type: 'app_mention', user: 'U1', bot_id: 'B1', channel: 'C1', ts: '1', text: 'hi' },
      { event_id: 'E-IGNORED', team_id: 'T-RUST' },
    )
    const code = await rustOnly('/webhooks/slack', slackHeaders(ignored), ignored)
    expect(bodyJson(code)).toEqual({ ok: true })
    const ignoredRows = await database.pg.query<{ count: string }>(
      'select count(*)::text as count from slack_sessions where id = $1',
      ['E-IGNORED'],
    )
    expect(ignoredRows[0]?.count).toBe('0')
  })

  it('writes the same Slack slash command once, and answers hints and interactivity', async () => {
    const form = (team: string, trigger: string, text: string) =>
      new URLSearchParams({
        command: '/doop',
        text,
        team_id: team,
        channel_id: 'C1',
        user_id: 'U1',
        trigger_id: trigger,
        response_url: 'https://hooks.slack.com/commands/T/1/2',
      }).toString()
    const nodeRaw = form('T-CMD-NODE', 'TR-NODE', 'design a pricing page')
    const rustRaw = form('T-CMD-RUST', 'TR-RUST', 'design a pricing page')
    const headers = (raw: string) => slackHeaders(raw, { contentType: 'application/x-www-form-urlencoded' })
    await nodeOnly('/webhooks/slack', headers(nodeRaw), nodeRaw)
    const rustAnswer = await rustOnly('/webhooks/slack', headers(rustRaw), rustRaw)
    expect(bodyJson(rustAnswer)).toEqual({
      response_type: 'in_channel',
      text: 'Diazo is on it — designing from your brief.',
    })
    expect(await slackRow('cmd:TR-RUST')).toEqual(await slackRow('cmd:TR-NODE'))
    expect(await slackRow('cmd:TR-RUST')).toMatchObject({
      channel_id: 'C1',
      requester_id: 'U1',
      response_url: 'https://hooks.slack.com/commands/T/1/2',
      status: 'pending',
    })

    await rustOnly('/webhooks/slack', headers(rustRaw), rustRaw)
    const count = await database.pg.query<{ count: string }>(
      'select count(*)::text as count from slack_sessions where id = $1',
      ['cmd:TR-RUST'],
    )
    expect(count[0]?.count).toBe('1')

    const hintRaw = form('T-CMD-NODE', 'TR-HINT', '   ')
    const hint = await both('/webhooks/slack', headers(hintRaw), hintRaw)
    expect(bodyJson(hint.byRust)).toEqual({
      response_type: 'ephemeral',
      text: 'Add a design brief, for example `/doop design a pricing page for a note-taking app`.',
    })

    for (const [payloadRaw, status, body] of [
      ['payload=%7B%22type%22%3A%22block_actions%22%7D&team_id=T', 200, ''],
      ['?payload=1&team_id=T', 200, ''],
    ] as const) {
      const payload = await both('/webhooks/slack', headers(payloadRaw), payloadRaw)
      expect(payload.byRust.status, payloadRaw).toBe(status)
      expect(payload.byRust.body, payloadRaw).toBe(body)
      expect(payload.byRust.headers['x-slack-no-retry'], payloadRaw).toBe('1')
    }

    const bomRaw = `command=%2Fdoop&text=%EF%BB%BF&team_id=T-CMD-NODE&channel_id=C&user_id=U&trigger_id=TR-BOM`
    const bom = await both('/webhooks/slack', headers(bomRaw), bomRaw)
    expect(bodyJson(bom.byRust)).toMatchObject({ response_type: 'ephemeral' })

    const oddUrl = (url: string, trigger: string) =>
      new URLSearchParams({
        command: '/doop',
        text: 'brief',
        team_id: 'T-CMD-NODE',
        channel_id: 'C',
        user_id: 'U',
        trigger_id: trigger,
        response_url: url,
      }).toString()
    for (const [raw, status, type] of [
      [oddUrl('foo:', 'TR-FOO'), 200, 'in_channel'],
      [oddUrl('https://a:99999/', 'TR-PORT'), 400, 'error'],
      [oddUrl('https://[::1', 'TR-IPV6'), 400, 'error'],
    ] as const) {
      const answer = await both('/webhooks/slack', headers(raw), raw)
      expect(answer.byNode.status, raw).toBe(status)
      if (type === 'error') {
        expect(bodyJson(answer.byRust), raw).toEqual({ error: 'Invalid Slack command.' })
      } else {
        expect(bodyJson(answer.byRust), raw).toMatchObject({ response_type: type })
      }
    }

    for (const bad of [
      'command=%2Fdoop&team_id=T&channel_id=C&user_id=U',
      form('T-CMD-NODE', 'TR-BAD', 'brief').replace(
        encodeURIComponent('https://hooks.slack.com/commands/T/1/2'),
        'not-a-url',
      ),
    ]) {
      const answer = await both('/webhooks/slack', headers(bad), bad)
      expect(answer.byNode.status, bad).toBe(400)
      expect(bodyJson(answer.byRust), bad).toEqual({ error: 'Invalid Slack command.' })
    }
  })

  it('uninstalls a Slack team like Node and cancels its queued requests', async () => {
    const [, , , , fifth, sixth] = ids as [string, string, string, string, string, string]
    await insertSession('E-UN-NODE', 'T-UN-NODE', fifth)
    await insertSession('E-UN-RUST', 'T-UN-RUST', sixth)
    const uninstall = (team: string) =>
      slackEvent({ type: 'app_uninstalled' }, { event_id: `UN-${team}`, team_id: team })
    const nodeRaw = uninstall('T-UN-NODE')
    const rustRaw = uninstall('T-UN-RUST')
    await nodeOnly('/webhooks/slack', slackHeaders(nodeRaw), nodeRaw)
    const answer = await rustOnly('/webhooks/slack', slackHeaders(rustRaw), rustRaw)
    expect(bodyJson(answer)).toEqual({ ok: true })

    const nodeRow = await slackRow('E-UN-NODE')
    const rustRow = await slackRow('E-UN-RUST')
    expect(rustRow).toEqual(nodeRow)
    expect(rustRow).toMatchObject({
      status: 'canceled',
      error: 'The Slack agent was disconnected.',
      reported: true,
    })
    const left = await database.pg.query<{ team_id: string }>(
      'select team_id from slack_installations where team_id in ($1, $2)',
      ['T-UN-NODE', 'T-UN-RUST'],
    )
    expect(left).toEqual([])

    const tokens = slackEvent({ type: 'tokens_revoked' }, { event_id: 'TOKENS', team_id: 'T-CMD-RUST' })
    const revoked = await rustOnly('/webhooks/slack', slackHeaders(tokens), tokens)
    expect(bodyJson(revoked)).toEqual({ ok: true })
    const gone = await database.pg.query<{ count: string }>(
      'select count(*)::text as count from slack_installations where team_id = $1',
      ['T-CMD-RUST'],
    )
    expect(gone[0]?.count).toBe('0')
  })

  it('leaves oversized Slack bodies and other methods to Node', async () => {
    const huge = JSON.stringify({ type: 'url_verification', challenge: 'x', pad: 'a'.repeat(300_000) })
    const byNode = await ask(node.port, 'POST', '/webhooks/slack', slackHeaders(huge), huge)
    const byRust = await ask(rust.port, 'POST', '/webhooks/slack', slackHeaders(huge), huge)
    expect(writtenBy(byRust)).toBe('node')
    expect(byNode.status).toBe(413)
    expect(differences(byNode, byRust)).toEqual([])

    const readNode = await ask(node.port, 'GET', '/webhooks/slack')
    const readRust = await ask(rust.port, 'GET', '/webhooks/slack')
    expect(writtenBy(readRust)).toBe('node')
    expect(differences(readNode, readRust)).toEqual([])
  })

  it('answers Linear signature, JSON, envelope and freshness errors like Node', async () => {
    const empty = await both('/webhooks/linear', {})
    expect(empty.byNode.status).toBe(401)
    expect(bodyJson(empty.byRust)).toEqual({ error: 'Invalid Linear signature.' })

    const badFormat = await both('/webhooks/linear', linearHeaders('{}', { signature: 'abc' }), '{}')
    expect(badFormat.byNode.status).toBe(401)

    const wrongSecret = await both('/webhooks/linear', linearHeaders('{}', { secret: 'other' }), '{}')
    expect(wrongSecret.byNode.status).toBe(401)

    const badJson = await both('/webhooks/linear', linearHeaders('{bad'), '{bad', false)
    expect(writtenBy(badJson.byRust)).toBe('node')
    expect(badJson.byNode.status).toBe(400)
    expect(bodyJson(badJson.byRust)).toEqual({ error: 'Invalid JSON.' })

    for (const payload of [
      JSON.stringify({ webhookTimestamp: Date.now() }),
      JSON.stringify({ type: 'Issue', action: 'create', webhookTimestamp: String(Date.now()) }),
      JSON.stringify({
        type: 'Issue',
        action: 'create',
        webhookTimestamp: Date.now(),
        oauthClientId: null,
      }),
      linearEvent({ type: 'Issue', action: 'create', webhookTimestamp: Date.now() - 61_000 }),
      linearEvent({ type: 'Issue', action: 'create', webhookTimestamp: Date.now() + 61_000 }),
    ]) {
      const answer = await both('/webhooks/linear', linearHeaders(payload), payload)
      expect(answer.byNode.status, payload).toBe(400)
      expect(bodyJson(answer.byRust), payload).toEqual({ error: 'Invalid or expired Linear event.' })
    }

    const other = linearEvent({ type: 'Issue', action: 'create' })
    const ignored = await both('/webhooks/linear', linearHeaders(other), other)
    expect(bodyJson(ignored.byRust)).toEqual({ ok: true })
  })

  it('writes the same Linear agent session once, and cancels a stopped one', async () => {
    const session = (id: string, organization: string, action: string, extra = {}) =>
      linearEvent({
        type: 'AgentSessionEvent',
        action,
        organizationId: organization,
        appUserId: 'bot-user',
        promptContext: 'Design a pricing page',
        agentSession: {
          id,
          appUserId: 'bot-user',
          organizationId: organization,
          issueId: 'issue-1',
          issue: { id: 'iss-1', identifier: 'DIA-1', title: 'Pricing page', description: 'Make it' },
        },
        ...extra,
      })
    const nodeRaw = session('S-NODE', 'O-NODE', 'created')
    const rustRaw = session('S-RUST', 'O-RUST', 'created')
    const nodeAnswer = await nodeOnly('/webhooks/linear', linearHeaders(nodeRaw), nodeRaw)
    const rustAnswer = await rustOnly('/webhooks/linear', linearHeaders(rustRaw), rustRaw)
    expect(bodyJson(nodeAnswer)).toEqual({ ok: true })
    expect(bodyJson(rustAnswer)).toEqual({ ok: true })
    expect(await linearRow('S-RUST')).toEqual(await linearRow('S-NODE'))
    expect(await linearRow('S-RUST')).toMatchObject({
      issue_id: 'iss-1',
      title: 'DIA-1: Pricing page',
      status: 'pending',
      error: null,
      linked: false,
    })

    await rustOnly('/webhooks/linear', linearHeaders(rustRaw), rustRaw)
    const count = await database.pg.query<{ count: string }>(
      'select count(*)::text as count from linear_sessions where id = $1',
      ['S-RUST'],
    )
    expect(count[0]?.count).toBe('1')

    const stop = (id: string, organization: string) =>
      session(id, organization, 'prompted', {
        agentActivity: {
          id: 'activity-1',
          agentSessionId: id,
          signal: 'stop',
          content: { body: '' },
        },
      })
    const stopNode = stop('S-NODE', 'O-NODE')
    const stopRust = stop('S-RUST', 'O-RUST')
    await nodeOnly('/webhooks/linear', linearHeaders(stopNode), stopNode)
    const stopped = await rustOnly('/webhooks/linear', linearHeaders(stopRust), stopRust)
    expect(bodyJson(stopped)).toEqual({ ok: true })
    expect(await linearRow('S-RUST')).toEqual(await linearRow('S-NODE'))
    expect(await linearRow('S-RUST')).toMatchObject({
      status: 'canceled',
      error: 'Stopped from Linear.',
    })
    await rustOnly('/webhooks/linear', linearHeaders(stopRust), stopRust)
    const after = await database.pg.query<{ count: string }>(
      'select count(*)::text as count from linear_sessions where id = $1',
      ['S-RUST'],
    )
    expect(after[0]?.count).toBe('1')
  })

  it('rejects invalid Linear agent events and ignores another client', async () => {
    for (const payload of [
      linearEvent({
        type: 'AgentSessionEvent',
        action: 'created',
        organizationId: 'O-RUST',
        oauthClientId: LINEAR_CLIENT,
        appUserId: 'bot-user',
        agentSession: { appUserId: 'bot-user', organizationId: 'O-RUST' },
      }),
      linearEvent({
        type: 'AgentSessionEvent',
        action: 'created',
        organizationId: 'O-RUST',
        oauthClientId: LINEAR_CLIENT,
        appUserId: 'bot-user',
        agentSession: { id: 'S-BAD', appUserId: 'bot-user', organizationId: 'O-RUST' },
        agentActivity: { id: 'a', agentSessionId: 'S-BAD', content: null },
      }),
    ]) {
      const answer = await both('/webhooks/linear', linearHeaders(payload), payload)
      expect(answer.byNode.status, payload).toBe(400)
      expect(bodyJson(answer.byRust), payload).toEqual({ error: 'Invalid Linear agent event.' })
    }

    const otherClient = linearEvent({
      type: 'AgentSessionEvent',
      action: 'created',
      organizationId: 'O-RUST',
      oauthClientId: 'another-client',
      appUserId: 'bot-user',
      agentSession: { id: 'S-OTHER', appUserId: 'bot-user', organizationId: 'O-RUST' },
    })
    const answer = await both('/webhooks/linear', linearHeaders(otherClient), otherClient)
    expect(bodyJson(answer.byRust)).toEqual({ ok: true })
    const rows = await database.pg.query<{ count: string }>(
      'select count(*)::text as count from linear_sessions where id = $1',
      ['S-OTHER'],
    )
    expect(rows[0]?.count).toBe('0')
  })

  it('revokes a Linear installation on OAuthApp revoked', async () => {
    const revoke = (organization: string, client = LINEAR_CLIENT) =>
      linearEvent({
        type: 'OAuthApp',
        action: 'revoked',
        oauthClientId: client,
        organizationId: organization,
      })
    const otherClient = revoke('O-REV-NODE', 'another-client')
    await both('/webhooks/linear', linearHeaders(otherClient), otherClient)
    const kept = await database.pg.query<{ count: string }>(
      'select count(*)::text as count from linear_installations where organization_id = $1',
      ['O-REV-NODE'],
    )
    expect(kept[0]?.count).toBe('1')

    const nodeRaw = revoke('O-REV-NODE')
    const rustRaw = revoke('O-REV-RUST')
    await nodeOnly('/webhooks/linear', linearHeaders(nodeRaw), nodeRaw)
    const answer = await rustOnly('/webhooks/linear', linearHeaders(rustRaw), rustRaw)
    expect(bodyJson(answer)).toEqual({ ok: true })
    const left = await database.pg.query<{ organization_id: string }>(
      'select organization_id from linear_installations where organization_id in ($1, $2)',
      ['O-REV-NODE', 'O-REV-RUST'],
    )
    expect(left).toEqual([])
  })
})

describe.skipIf(!binary)('without webhook secrets, both report not configured', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-webhooks-off-'))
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

  it('answers 503 with each provider message and no Slack no-retry header', async () => {
    for (const [url, message] of [
      ['/webhooks/slack', 'Slack webhooks are not configured.'],
      ['/webhooks/linear', 'Linear webhooks are not configured.'],
    ] as const) {
      const headers = { 'content-type': 'application/json' }
      const byNode = await ask(node.port, 'POST', url, headers, '{}')
      const byRust = await ask(rust.port, 'POST', url, headers, '{}')
      expect(differences(byNode, byRust), url).toEqual(['header:x-powered-by'])
      expect(writtenBy(byRust)).toBe('rust')
      expect(byRust.status).toBe(503)
      expect(byRust.headers['x-slack-no-retry']).toBeUndefined()
      expect(bodyJson(byRust)).toEqual({ error: message })
    }
  })
})

describe.skipIf(!binary)('started by Node itself (RUST_SERVER_BIN), Rust gets its secrets', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-webhooks-launch-'))
    database = await startDatabase()
    server = await boot(
      {
        RUST_SERVER_BIN: path.resolve(binary as string),
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: SECRET,
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
        ADMIN_EMAILS: 'boss@test.dev',
        META_APP_ID: 'meta-app',
        META_APP_SECRET: 'meta-secret',
        LINEAR_CLIENT_ID: LINEAR_CLIENT,
        LINEAR_CLIENT_SECRET: 'linear-secret',
        LINEAR_WEBHOOK_SECRET: LINEAR_SECRET,
        LINEAR_API_URL: 'http://127.0.0.1:9',
        LINEAR_TOKEN_URL: 'http://127.0.0.1:9',
        SLACK_CLIENT_ID: 'slack-client',
        SLACK_CLIENT_SECRET: 'slack-secret',
        SLACK_SIGNING_SECRET: SLACK_SECRET,
        SLACK_API_URL: 'http://127.0.0.1:9',
        GITHUB_APP_ID: '1',
        GITHUB_APP_SLUG: 'diazo-test-app',
        GITHUB_APP_CLIENT_ID: 'github-client',
        GITHUB_APP_CLIENT_SECRET: 'github-secret',
        GITHUB_APP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----',
      },
      undefined,
      inject('templateDir'),
    )
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('answers webhooks and provider statuses from Rust with the settings Node has', async () => {
    const user = await new Client(server).signUp('launch@test.dev', 'Launch')
    const status = await user.get('/api/integrations')
    expect(status.headers.get('x-powered-by')).toBeNull()
    expect(await status.json()).toMatchObject({
      meta: { enabled: true, connected: false },
      linear: { agentConfigured: true },
      slack: { agentConfigured: true },
    })
    const app = await user.get('/api/github/app')
    expect(app.headers.get('x-powered-by')).toBeNull()
    expect(await app.json()).toEqual({ enabled: true, slug: 'diazo-test-app' })

    const slackRaw = JSON.stringify({ type: 'url_verification', challenge: 'launch-ok' })
    const slack = await fetch(`${server.base}/webhooks/slack`, {
      method: 'POST',
      headers: slackHeaders(slackRaw),
      body: slackRaw,
    })
    expect(slack.status).toBe(200)
    expect(slack.headers.get('x-powered-by')).toBeNull()
    expect(await slack.text()).toBe('launch-ok')

    const linearRaw = linearEvent({ type: 'Issue', action: 'create' })
    const linear = await fetch(`${server.base}/webhooks/linear`, {
      method: 'POST',
      headers: linearHeaders(linearRaw),
      body: linearRaw,
    })
    expect(linear.status).toBe(200)
    expect(linear.headers.get('x-powered-by')).toBeNull()
    expect(await linear.json()).toEqual({ ok: true })
  })
})
