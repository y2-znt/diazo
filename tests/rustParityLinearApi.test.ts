/*
 * Outbound Linear GraphQL calls (DIA-65): Node sends them itself when it
 * runs alone; with Rust in front, Node asks Rust's `/internal/linear/query`
 * and Rust makes the HTTP request. Both sides reach a local Linear stub with
 * the same method, path, headers and body, and map the same answers and
 * failures.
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
import { LinearError, linearQuery } from '../server/linear/client.ts'
import { listenBehindRust, stopRust } from '../server/rustFront.ts'
import { freePort } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'

const binary = rustBinary()

vi.setConfig({ testTimeout: 120_000 })

interface Captured {
  path: string
  method: string
  authorization: string
  contentType: string
  body: string
}

type Observation = {
  requests: Captured[]
  result: unknown
  errors: unknown
}

const selected = (headers: IncomingHttpHeaders) => ({
  authorization: headers.authorization ?? '',
  contentType: headers['content-type'] ?? '',
})

const errorOf = (error: unknown) =>
  error instanceof LinearError
    ? { message: error.message, status: error.status }
    : { message: error instanceof Error ? error.message : String(error), status: null }

describe.skipIf(!binary)('Node and Rust send the same Linear GraphQL requests', () => {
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
    const schema = z.object({ ok: z.object({ id: z.string(), name: z.string() }) })
    const result = await linearQuery(
      'lin_secret',
      'query Doop { ok { id name } }',
      { note: 'café ☕', filter: { team: { key: { eq: 'ENG' } } } },
      schema,
    )
    const cases = [
      '401',
      'AUTHENTICATION_ERROR',
      'FORBIDDEN',
      '429',
      'RATELIMITED',
      'errors-data',
      '500',
      'badjson',
      'unexpected',
      'boom',
    ]
    const errors: unknown[] = []
    for (const marker of cases) {
      try {
        errors.push(await linearQuery('lin_secret', `query ${marker} { ok }`, { marker }, schema))
      } catch (error) {
        errors.push(errorOf(error))
      }
    }
    return { requests: captured.slice(from), result, errors }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-linear-api-'))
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
        const query = (JSON.parse(body) as { query?: string }).query ?? ''
        if (query.includes('boom')) return void req.socket.destroy()
        if (query.includes('401')) return json(401, {})
        if (query.includes('AUTHENTICATION_ERROR')) {
          return json(200, {
            errors: [{ message: 'secret', extensions: { code: 'AUTHENTICATION_ERROR' } }],
          })
        }
        if (query.includes('FORBIDDEN')) {
          return json(200, { errors: [{ message: 'secret', extensions: { code: 'FORBIDDEN' } }] })
        }
        if (query.includes('429')) return json(429, {})
        if (query.includes('RATELIMITED')) {
          return json(200, { errors: [{ message: 'secret', extensions: { code: 'RATELIMITED' } }] })
        }
        if (query.includes('errors-data')) {
          return json(200, { data: { ok: true }, errors: [{ message: 'secret' }] })
        }
        if (query.includes('500')) return json(500, {})
        if (query.includes('badjson')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          return void res.end('not json')
        }
        if (query.includes('unexpected')) return json(200, { data: { ok: false } })
        return json(200, { data: { ok: { id: 'Équipe-1', name: 'Design ☕' } } })
      })
    })
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
    receiverBase = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`
    apiUrl = `${receiverBase}/graphql`
    stubEnv('LINEAR_API_URL', apiUrl)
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
            LINEAR_API_URL: apiUrl,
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
    expect(both.node?.result).toEqual({ ok: { id: 'Équipe-1', name: 'Design ☕' } })
    expect(both.rust?.result).toEqual(both.node?.result)
    expect(both.rust?.requests).toEqual(both.node?.requests)
    expect(both.node?.requests).toHaveLength(11)
    const sentByNode = both.node!.requests.length
    expect(agents.slice(0, sentByNode)).toEqual(Array(sentByNode).fill('node'))
    expect(agents.slice(sentByNode)).toEqual(Array(sentByNode).fill(undefined))
    const first = both.node!.requests[0]!
    expect(first.method).toBe('POST')
    expect(first.path).toBe('/graphql')
    expect(first.authorization).toBe('lin_secret')
    expect(first.contentType).toBe('application/json')
    expect(first.body).toContain('café ☕')
    expect(JSON.parse(first.body).variables).toEqual({
      note: 'café ☕',
      filter: { team: { key: { eq: 'ENG' } } },
    })
  })

  it('maps the same Linear answers and failures', () => {
    expect(both.rust?.errors).toEqual(both.node?.errors)
    expect(both.node?.errors).toEqual([
      {
        message: 'Linear rejected this key. Reconnect with a valid key that has read access.',
        status: 409,
      },
      {
        message: 'Linear rejected this key. Reconnect with a valid key that has read access.',
        status: 409,
      },
      {
        message: 'Linear rejected this key. Reconnect with a valid key that has read access.',
        status: 409,
      },
      { message: 'Linear rate limit reached. Try again later.', status: 429 },
      { message: 'Linear rate limit reached. Try again later.', status: 429 },
      { message: 'Linear could not complete this request.', status: 502 },
      { message: 'Linear could not complete this request.', status: 502 },
      { message: 'Linear could not complete this request.', status: 502 },
      { message: 'Linear returned an unexpected response.', status: 502 },
      { message: 'Could not reach Linear. Try again.', status: 502 },
    ])
  })

  it('protects the internal Linear route with the versions secret', async () => {
    const pathname = '/internal/linear/query'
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
  })
})
