/*
 * RUST_SERVER_URL passes some routes to another server (server/rustForward.ts).
 * A stand-in plays that server here, so no Rust toolchain is needed.
 */
import { createServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startServer, type Server } from './harness.ts'

vi.setConfig({ testTimeout: 30_000 })

describe('forwarding to the Rust server', () => {
  const seen: string[] = []
  let received: IncomingHttpHeaders = {}
  let status = 200
  let hangs = false
  let standIn: HttpServer
  let url: string
  let off: Server
  let on: Server

  const health = async (server: Server, url = '/healthz') =>
    (await (await fetch(server.base + url)).json()) as { ok: boolean; from?: string; runner?: unknown }

  beforeAll(async () => {
    standIn = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`)
      received = req.headers
      if (hangs) return
      if (req.url?.startsWith('/bg/')) {
        const cached = req.headers['if-none-match'] === '"rust"'
        res.writeHead(status === 200 && cached ? 304 : status, { etag: '"rust"', 'x-internal': 'yes' })
        return res.end(cached ? undefined : 'image')
      }
      const location = status === 302 ? { location: '/elsewhere' } : {}
      res
        .writeHead(req.url === '/elsewhere' ? 200 : status, { 'content-type': 'application/json', ...location })
        .end('{"ok":true,"from":"rust"}')
    })
    await new Promise<void>((resolve) => standIn.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}`
    off = await startServer()
    on = await startServer({ RUST_SERVER_URL: url })
  }, 120_000)

  afterAll(() => {
    off?.stop()
    on?.stop()
    standIn?.close()
  })

  it('answers from Node when the setting is unset', async () => {
    seen.length = 0
    expect((await health(off)).runner).toBeDefined()
    expect(seen).toEqual([])
  })

  it('answers from the other server when it is set', async () => {
    seen.length = 0
    expect(await health(on, '/healthz?probe=1')).toEqual({ ok: true, from: 'rust' })
    expect(await health(on, '/healthz/')).toEqual({ ok: true, from: 'rust' })
    expect((await fetch(`${on.base}/healthz`, { method: 'HEAD' })).status).toBe(200)
    expect(seen).toEqual(['GET /healthz?probe=1', 'GET /healthz/', 'HEAD /healthz'])
    expect(received['accept-encoding']).toBe('identity')
  })

  it('forwards a background image, and the copy the browser already has', async () => {
    seen.length = 0
    const image = await fetch(`${on.base}/bg/dawn_2-x.webp`, { headers: { cookie: 'session=secret' } })
    expect([image.status, image.headers.get('etag'), await image.text()]).toEqual([200, '"rust"', 'image'])
    expect(image.headers.has('x-internal')).toBe(false)
    expect(received.cookie).toBeUndefined()

    const copy = { 'if-none-match': '"rust"', 'cache-control': 'max-age=0' }
    expect((await fetch(`${on.base}/bg/dawn_2-x.webp`, { headers: copy })).status).toBe(304)
    expect(received).toMatchObject(copy)
    expect(seen).toEqual(['GET /bg/dawn_2-x.webp', 'GET /bg/dawn_2-x.webp'])
  })

  it('leaves the images to Node when they are in a bucket', async () => {
    const inBucket = await startServer({ RUST_SERVER_URL: url, BUCKET: 'images', ENDPOINT: 'http://127.0.0.1:1' })
    try {
      seen.length = 0
      await fetch(`${inBucket.base}/bg/dawn_2-x.webp`)
      expect(seen).toEqual([])
      expect(await health(inBucket)).toEqual({ ok: true, from: 'rust' })
    } finally {
      inBucket.stop()
    }
  })

  it('forwards no other route', async () => {
    seen.length = 0
    expect((await health(on, '/HEALTHZ')).runner).toBeDefined()
    expect((await fetch(`${on.base}/healthz/store`)).ok).toBe(true)
    expect((await fetch(`${on.base}/api/version`)).ok).toBe(true)
    for (const name of ['dawn.png', '%64awn.webp', '..%2Fprivate.webp', '.webp', 'dawn%0A.webp'])
      expect((await fetch(`${on.base}/bg/${name}`)).status, name).toBe(404)
    expect(seen).toEqual([])
  })

  it.each([500, 302, 404])('answers from Node when the other server answers %i', async (failure) => {
    seen.length = 0
    status = failure
    try {
      expect((await health(on)).runner).toBeDefined()
      expect(seen).toEqual(['GET /healthz'])
    } finally {
      status = 200
    }
  })

  it('answers from Node before a one-second probe gives up when the other server hangs', async () => {
    seen.length = 0
    hangs = true
    try {
      const res = await fetch(`${on.base}/healthz`, { signal: AbortSignal.timeout(1_000) })
      expect(((await res.json()) as { runner?: unknown }).runner).toBeDefined()
      expect(seen).toEqual(['GET /healthz'])
    } finally {
      hangs = false
    }
  })

  it('answers from Node when the other server is down', async () => {
    standIn.closeAllConnections()
    await new Promise((resolve) => standIn.close(resolve))
    expect((await health(on)).runner).toBeDefined()
  })
})
