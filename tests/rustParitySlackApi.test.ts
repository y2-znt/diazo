/*
 * Outbound Slack Web API calls (DIA-65): Node sends them itself when it runs
 * alone; with Rust in front, Node asks Rust's `/internal/slack/api` and
 * `/internal/slack/response` and Rust makes the HTTP request. Both sides
 * reach a local Slack stub with the same method, path, headers and body, and
 * map the same answers and failures.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import { openCanvasVersions, versionsSecret } from '../server/canvasVersions.ts'
import { listenBehindRust, stopRust } from '../server/rustFront.ts'
import { postedMessage, postToResponseUrl, slackApi, SlackError } from '../server/slack/client.ts'
import { freePort } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'

const binary = rustBinary()
const SECRET = 'parity-secret-parity-secret-parity'

vi.setConfig({ testTimeout: 120_000 })

interface Captured {
  path: string
  method: string
  authorization: string
  contentType: string
  body: string
}

const selected = (headers: IncomingHttpHeaders) => ({
  authorization: headers.authorization ?? '',
  contentType: headers['content-type'] ?? '',
})

const errorOf = (error: unknown) =>
  error instanceof SlackError
    ? { message: error.message, status: error.status, code: error.code ?? null }
    : { message: error instanceof Error ? error.message : String(error), status: null, code: null }

type Observation = {
  requests: Captured[]
  results: unknown
  errors: unknown
  responseErrors: unknown
}

describe.skipIf(!binary)('Node and Rust send the same Slack Web API requests', () => {
  let dir: string
  let receiver: ReturnType<typeof createServer>
  let receiverBase: string
  let apiUrl: string
  let versionsFile: string
  let frontServer: ReturnType<typeof createServer>
  let frontPort = 0
  const captured: Captured[] = []
  /** Node's `fetch` names itself; Rust's client sends no user agent. */
  const agents: (string | undefined)[] = []
  const both: Record<'node' | 'rust', Observation | undefined> = {
    node: undefined,
    rust: undefined,
  }

  async function observe(): Promise<Observation> {
    const from = captured.length
    const posted = await slackApi(
      'xoxb-secret',
      'chat.postMessage',
      {
        channel: 'C0DESIGN',
        text: 'Prêt · café ☕',
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '*bold* <https://example.com|link>' } }],
      },
      postedMessage,
    )
    const updated = await slackApi(
      'xoxb-secret',
      'chat.update',
      { channel: 'C0DESIGN', ts: '1700000000.000100', text: 'updated' },
      z.object({ ts: z.string() }),
    )
    await postToResponseUrl(`${receiverBase}/respond`, {
      response_type: 'in_channel',
      text: 'Reply via response_url',
    })
    const cases: [string, Record<string, unknown>, z.ZodType<unknown>][] = [
      ['rate', { channel: 'C1' }, postedMessage],
      ['rate-ok', { channel: 'C1' }, postedMessage],
      ['revoked', { channel: 'C1' }, postedMessage],
      ['failed', { channel: 'C1' }, postedMessage],
      ['server', { channel: 'C1' }, postedMessage],
      ['badjson', { channel: 'C1' }, postedMessage],
      ['unexpected', { channel: 'C1' }, postedMessage],
      ['boom', { channel: 'C1' }, postedMessage],
    ]
    const errors: unknown[] = []
    for (const [method, payload, schema] of cases) {
      try {
        errors.push(await slackApi('xoxb-secret', method, payload, schema))
      } catch (error) {
        errors.push(errorOf(error))
      }
    }
    const responseErrors: unknown[] = []
    for (const url of [`${receiverBase}/respond-fail`, `${receiverBase}/respond-boom`]) {
      try {
        await postToResponseUrl(url, { text: 'fail' })
        responseErrors.push('ok')
      } catch (error) {
        responseErrors.push(errorOf(error))
      }
    }
    return { requests: captured.slice(from), results: { posted, updated }, errors, responseErrors }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-slack-api-'))
    versionsFile = path.join(dir, 'versions')
    openCanvasVersions(versionsFile)
    receiver = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        const pathname = req.url ?? '/'
        agents.push(req.headers['user-agent'])
        captured.push({
          path: pathname,
          method: req.method ?? '',
          ...selected(req.headers),
          body,
        })
        const json = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }
        if (pathname === '/api/boom' || pathname === '/respond-boom') return void req.socket.destroy()
        if (pathname === '/api/rate') return json(429, { ok: false, error: 'ratelimited' })
        if (pathname === '/api/rate-ok') return json(200, { ok: false, error: 'ratelimited' })
        if (pathname === '/api/revoked') return json(200, { ok: false, error: 'invalid_auth' })
        if (pathname === '/api/failed') return json(200, { ok: false, error: 'not_in_channel' })
        if (pathname === '/api/server') return json(500, { ok: false, error: 'internal_error' })
        if (pathname === '/api/badjson') {
          res.writeHead(200, { 'content-type': 'application/json' })
          return void res.end('not json')
        }
        if (pathname === '/api/unexpected') return json(200, { ok: true, ts: '1' })
        if (pathname === '/respond-fail') return json(500, { ok: false })
        if (pathname === '/api/chat.postMessage')
          return json(200, { ok: true, ts: '1700000000.000200', channel: 'C0DESIGN' })
        if (pathname === '/api/chat.update') return json(200, { ok: true, ts: '1700000000.000100' })
        return json(200, { ok: true })
      })
    })
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
    receiverBase = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`
    apiUrl = `${receiverBase}/api`
    stubEnv('SLACK_API_URL', apiUrl)
    both.node = await observe()

    frontPort = await freePort()
    stubEnv('PORT', String(frontPort))
    frontServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise<void>((resolve) => {
      listenBehindRust(
        frontServer,
        {
          bin: path.resolve(binary as string),
          port: frontPort,
          env: {
            BETTER_AUTH_URL: `http://localhost:${frontPort}`,
            CANVAS_VERSIONS_FILE: versionsFile,
            SLACK_API_URL: apiUrl,
            BETTER_AUTH_SECRET: SECRET,
          },
        },
        resolve,
      )
    })
    both.rust = await observe()
  }, 240_000)

  afterAll(async () => {
    await stopRust()
    frontServer?.close()
    receiver?.close()
    receiver?.closeAllConnections?.()
    unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  })

  it('sends the same method, path, headers and body from Node and Rust', () => {
    expect(both.node?.results).toEqual({
      posted: { ts: '1700000000.000200', channel: 'C0DESIGN' },
      updated: { ts: '1700000000.000100' },
    })
    expect(both.rust?.results).toEqual(both.node?.results)
    expect(both.rust?.requests).toEqual(both.node?.requests)
    expect(both.node?.requests.map((entry) => [entry.method, entry.path])).toEqual([
      ['POST', '/api/chat.postMessage'],
      ['POST', '/api/chat.update'],
      ['POST', '/respond'],
      ['POST', '/api/rate'],
      ['POST', '/api/rate-ok'],
      ['POST', '/api/revoked'],
      ['POST', '/api/failed'],
      ['POST', '/api/server'],
      ['POST', '/api/badjson'],
      ['POST', '/api/unexpected'],
      ['POST', '/api/boom'],
      ['POST', '/respond-fail'],
      ['POST', '/respond-boom'],
    ])
    const sentByNode = both.node!.requests.length
    expect(agents.slice(0, sentByNode)).toEqual(Array(sentByNode).fill('node'))
    expect(agents.slice(sentByNode)).toEqual(Array(sentByNode).fill(undefined))
    const posted = both.node!.requests[0]!
    expect(posted.authorization).toBe('Bearer xoxb-secret')
    expect(posted.contentType).toBe('application/json; charset=utf-8')
    expect(posted.body).toContain('Prêt · café ☕')
    const responded = both.node!.requests[2]!
    expect(responded.authorization).toBe('')
    expect(responded.contentType).toBe('application/json; charset=utf-8')
  })

  it('maps the same Slack answers and failures', () => {
    expect(both.rust?.errors).toEqual(both.node?.errors)
    expect(both.node?.errors).toEqual([
      { message: 'Slack rate limit reached. Try again later.', status: 429, code: 'ratelimited' },
      { message: 'Slack rate limit reached. Try again later.', status: 429, code: 'ratelimited' },
      { message: 'Slack revoked Diazo’s access. Reinstall Diazo in Slack.', status: 409, code: 'invalid_auth' },
      { message: 'Slack could not complete this request.', status: 502, code: 'not_in_channel' },
      { message: 'Slack could not complete this request.', status: 502, code: null },
      { message: 'Slack could not complete this request.', status: 502, code: null },
      { message: 'Slack returned an unexpected response.', status: 502, code: null },
      { message: 'Could not reach Slack. Try again.', status: 502, code: null },
    ])
    expect(both.rust?.responseErrors).toEqual(both.node?.responseErrors)
    expect(both.node?.responseErrors).toEqual([
      { message: 'Slack could not complete this request.', status: 502, code: null },
      { message: 'Could not reach Slack. Try again.', status: 502, code: null },
    ])
  })

  it('protects the internal Slack routes with the versions secret', async () => {
    for (const pathname of ['/internal/slack/api', '/internal/slack/response']) {
      const anonymous = await fetch(`http://127.0.0.1:${frontPort}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(anonymous.status).toBe(404)
      const wrong = await fetch(`http://127.0.0.1:${frontPort}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-diazo-secret': 'wrong-secret' },
        body: JSON.stringify({}),
      })
      expect(wrong.status).toBe(404)
      const invalid = await fetch(`http://127.0.0.1:${frontPort}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-diazo-secret': versionsSecret() ?? '' },
        body: JSON.stringify({}),
      })
      expect(invalid.status).toBe(400)
    }
  })
})
