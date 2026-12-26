/*
 * RUST_SERVER_URL passes /healthz to another server (server/rustForward.ts).
 * A stand-in plays that server here, so no Rust toolchain is needed.
 */
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startServer, type Server } from './harness.ts'

vi.setConfig({ testTimeout: 30_000 })

describe('forwarding /healthz to the Rust server', () => {
  const seen: string[] = []
  let encoding: string | undefined
  let status = 200
  let hangs = false
  let standIn: HttpServer
  let off: Server
  let on: Server

  const health = async (server: Server, url = '/healthz') =>
    (await (await fetch(server.base + url)).json()) as { ok: boolean; from?: string; runner?: unknown }

  beforeAll(async () => {
    standIn = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`)
      encoding = req.headers['accept-encoding']
      if (hangs) return
      res.writeHead(status, { 'content-type': 'application/json' }).end('{"ok":true,"from":"rust"}')
    })
    await new Promise<void>((resolve) => standIn.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}`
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
    expect(encoding).toBe('identity')
  })

  it('forwards no other route', async () => {
    seen.length = 0
    expect((await health(on, '/HEALTHZ')).runner).toBeDefined()
    expect((await fetch(`${on.base}/healthz/store`)).ok).toBe(true)
    expect((await fetch(`${on.base}/api/version`)).ok).toBe(true)
    expect(seen).toEqual([])
  })

  it('answers from Node when the other server fails', async () => {
    seen.length = 0
    status = 500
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
