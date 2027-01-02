/*
 * Outgoing webhooks in Rust (DIA-65): URL screening (syntax, private
 * addresses, DNS) and the signed POST move to Rust when it stands in front
 * of Node. Node keeps the registry, retries, health and routes; these cases
 * compare the answers and the requests each side sends.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const SECRET = 'parity-secret-parity-secret-parity'
const PRIVATE_MSG =
  'that address is private to the server’s own network — the operator can allow it with WEBHOOK_ALLOW_PRIVATE_URLS=true'

vi.setConfig({ testTimeout: 120_000 })

interface Captured {
  path: string
  method: string
  headers: IncomingHttpHeaders
  body: string
}

describe.skipIf(!binary)('Node and Rust screen and send outgoing webhooks the same way', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let receiver: ReturnType<typeof createServer>
  let receiverBase: string
  let node: Server
  let nodeFront: Server
  const captured: Captured[] = []

  const clientFor = (server: Server, email: string) => new Client(server).signUp(email, 'Owner')

  const createHook = async (client: Client, url: string) => {
    const response = await client.post('/api/webhooks', { url, events: ['comment.created'] })
    expect(response.status).toBe(200)
    return (await response.json()) as { id: string; secret: string; url: string }
  }

  const testHook = async (client: Client, id: string) => {
    const response = await client.post(`/api/webhooks/${id}/test`)
    expect(response.status).toBe(200)
    return (await response.json()) as { ok: boolean; status: number | null; error?: string }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-webhooks-'))
    database = await startDatabase()
    receiver = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        const pathname = req.url ?? '/'
        captured.push({ path: pathname, method: req.method ?? '', headers: req.headers, body: raw })
        if (pathname.includes('redirect')) {
          res.writeHead(302, { location: '/followed' })
          return res.end()
        }
        if (pathname.includes('error')) {
          res.writeHead(500, { 'content-type': 'application/json' })
          return res.end('{"error":"boom"}')
        }
        if (pathname.includes('slow')) {
          const timer = setTimeout(() => {
            if (res.writableEnded) return
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('{"ok":true}')
          }, 3_000)
          res.on('close', () => clearTimeout(timer))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      })
    })
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
    receiverBase = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET,
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
      WEBHOOK_ALLOW_PRIVATE_URLS: 'true',
    }
    node = await boot(env, undefined, inject('templateDir'))
    nodeFront = await boot(
      { ...env, RUST_SERVER_BIN: path.resolve(binary as string) },
      undefined,
      inject('templateDir'),
    )
  }, 240_000)

  afterAll(async () => {
    node?.stop()
    nodeFront?.stop()
    await node?.stopped
    await nodeFront?.stopped
    await database?.remove()
    receiver?.close()
    receiver?.closeAllConnections?.()
    rmSync(dir, { recursive: true, force: true })
  })

  it('sends the same signed test ping, redirect, error and unreachable results', async () => {
    const results: Record<string, unknown>[] = []
    for (const [server, side] of [
      [node, 'node'],
      [nodeFront, 'rust'],
    ] as const) {
      const client = await clientFor(server, `webhooks-${side}@test.dev`)
      const path = `/hook-${side}`
      const hook = await createHook(client, `${receiverBase}${path}`)
      const ok = await testHook(client, hook.id)
      expect(ok).toEqual({ ok: true, status: 200 })
      const sent = captured.find((entry) => entry.path === path)
      expect(sent, `${side} receiver`).toBeDefined()
      expect(sent!.method).toBe('POST')
      expect(sent!.headers['content-type']).toBe('application/json')
      expect(sent!.headers['user-agent']).toBe('doop-webhooks/1')
      expect(sent!.headers['x-doop-event']).toBe('ping')
      const payload = JSON.parse(sent!.body) as { id: string; type: string; message: string }
      expect(payload.type).toBe('ping')
      expect(payload.message).toContain('this webhook is wired up')
      expect(sent!.headers['x-doop-delivery']).toBe(payload.id)
      const timestamp = String(sent!.headers['x-doop-timestamp'])
      expect(timestamp).toMatch(/^\d+$/)
      const expected = 'sha256=' + createHmac('sha256', hook.secret).update(`${timestamp}.${sent!.body}`).digest('hex')
      expect(sent!.headers['x-doop-signature']).toBe(expected)

      const redirect = await createHook(client, `${receiverBase}/redirect-${side}`)
      const redirected = await testHook(client, redirect.id)
      expect(redirected).toEqual({ ok: false, status: 302, error: 'redirects are not followed' })
      const error = await createHook(client, `${receiverBase}/error-${side}`)
      const failed = await testHook(client, error.id)
      expect(failed).toEqual({ ok: false, status: 500, error: 'HTTP 500' })
      const closed = await createHook(client, 'http://127.0.0.1:1/hook')
      const unreachable = await testHook(client, closed.id)
      expect(unreachable).toEqual({ ok: false, status: null, error: 'fetch failed' })
      results.push({
        client: side,
        ok,
        redirected,
        failed,
        unreachable,
        hook,
      })
    }
    expect(captured.filter((entry) => entry.path === '/followed' || entry.path.startsWith('/followed'))).toEqual([])
    const [byNode, byRust] = results as { ok: unknown; redirected: unknown; failed: unknown; unreachable: unknown }[]
    expect(byRust!.ok).toEqual(byNode!.ok)
    expect(byRust!.redirected).toEqual(byNode!.redirected)
    expect(byRust!.failed).toEqual(byNode!.failed)
    expect(byRust!.unreachable).toEqual(byNode!.unreachable)
  })

  it('reaches the same address and path for a URL that new URL() rewrites', async () => {
    const port = (receiver.address() as AddressInfo).port
    const seen: Record<string, string[]> = {}
    for (const [server, side] of [
      [node, 'node'],
      [nodeFront, 'rust'],
    ] as const) {
      const client = await clientFor(server, `webhooks-odd-${side}@test.dev`)
      const from = captured.length
      const answers: string[] = []
      for (const url of [
        `${receiverBase}/h\u00e9llo`,
        `${receiverBase}/q?x=<y>`,
        `${receiverBase}/q?x=a\\b`,
        `${receiverBase}/a/../b`,
        `http://127\u30020\u30020\u30021:${port}/idn`,
        `${receiverBase}/${'\u00e9'.repeat(1200)}`,
      ]) {
        const response = await client.post('/api/webhooks', { url, events: ['comment.created'] })
        if (response.status !== 200) {
          answers.push(await response.text())
          continue
        }
        const hook = (await response.json()) as { id: string }
        answers.push(JSON.stringify(await testHook(client, hook.id)))
      }
      seen[side] = [...answers, ...captured.slice(from).map((entry) => entry.path)]
    }
    expect(seen.rust).toEqual(seen.node)
  })

  it('refuses the same URLs when private addresses are not allowed', async () => {
    const plainEnv = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET,
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
    }
    const plainNode = await boot(plainEnv, undefined, inject('templateDir'))
    const plainFront = await boot(
      { ...plainEnv, RUST_SERVER_BIN: path.resolve(binary as string) },
      undefined,
      inject('templateDir'),
    )
    try {
      const nodeClient = await clientFor(plainNode, 'webhooks-screen-node@test.dev')
      const frontClient = await clientFor(plainFront, 'webhooks-screen-rust@test.dev')
      const cases: [string, string][] = [
        ['ftp://x.example.com/', 'the URL must start with https:// or http://'],
        ['https://user:pw@x.example.com/', 'credentials in the URL are not supported — use a secret path or header'],
        ['http://localhost:5678/hook', PRIVATE_MSG],
        ['http://n8n.localhost/hook', PRIVATE_MSG],
        ['http://127.0.0.1/', PRIVATE_MSG],
        ['http://[::1]/', PRIVATE_MSG],
        ['http://[::ffff:127.0.0.1]/', PRIVATE_MSG],
        ['http://[::ffff:7f00:1]/', PRIVATE_MSG],
        ['http://2130706433/', PRIVATE_MSG],
        ['nope', 'that is not a valid URL'],
        [`https://example.com/${'a'.repeat(2000)}`, 'that URL is too long'],
        ['https://gone.invalid/hook', 'that host name does not resolve'],
      ]
      for (const [url, message] of cases) {
        const byNode = await nodeClient.post('/api/webhooks', { url, events: ['comment.created'] })
        const byRust = await frontClient.post('/api/webhooks', { url, events: ['comment.created'] })
        expect(byNode.status, url).toBe(400)
        expect(byRust.status, url).toBe(400)
        expect(await byNode.json(), url).toEqual({ error: message })
        expect(await byRust.json(), url).toEqual({ error: message })
      }
      const nodeOk = await nodeClient.post('/api/webhooks', {
        url: 'https://1.1.1.1/doop',
        events: ['comment.created'],
      })
      const rustOk = await frontClient.post('/api/webhooks', {
        url: 'https://1.1.1.1/doop',
        events: ['comment.created'],
      })
      expect(nodeOk.status).toBe(200)
      expect(rustOk.status).toBe(200)
    } finally {
      plainNode.stop()
      plainFront.stop()
      await plainNode.stopped
      await plainFront.stopped
    }
  }, 120_000)

  it('keeps the two internal webhook calls behind the shared secret', async () => {
    const secret = readFileSync(path.join(dir, 'versions')).subarray(8, 72).toString('latin1')
    const ask = (headers: Record<string, string>, body: unknown) =>
      fetch(`${nodeFront.base}/internal/webhooks/screen`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      })
    const wrong = 'the URL must start with https:// or http://'
    expect((await ask({}, { url: 'ftp://x.example.com/' })).status).toBe(404)
    expect((await ask({ 'x-diazo-secret': 'wrong' }, { url: 'ftp://x.example.com/' })).status).toBe(404)
    const answer = await ask({ 'x-diazo-secret': secret }, { url: 'ftp://x.example.com/' })
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual({ problem: wrong })
    const postBody = JSON.stringify({ url: 'ftp://x.example.com/', headers: {}, body: '{}', timeoutMs: 1000 })
    const unauthenticated = await fetch(`${nodeFront.base}/internal/webhooks/post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: postBody,
    })
    expect(unauthenticated.status).toBe(404)
    const post = await fetch(`${nodeFront.base}/internal/webhooks/post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-diazo-secret': secret },
      body: postBody,
    })
    expect(post.status).toBe(200)
    expect(await post.json()).toEqual({ ok: false, status: null, error: wrong })
    const slow = await fetch(`${nodeFront.base}/internal/webhooks/post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-diazo-secret': secret },
      body: JSON.stringify({
        url: `${receiverBase}/slow-internal`,
        headers: {},
        body: '{}',
        timeoutMs: 1000,
      }),
    })
    expect(slow.status).toBe(200)
    expect(await slow.json()).toEqual({ ok: false, status: null, error: 'no response within 1s' })
  })
})
