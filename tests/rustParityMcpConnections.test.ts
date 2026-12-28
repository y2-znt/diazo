import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'
import { startDatabase } from './workerRig.ts'
import { authorizeMcp, connect, mcpPing, refresh, register, type Tokens } from './rustParityMcpRig.ts'
import { differences, rustBinary, send, startRust, writtenBy, type RustServer } from './rustParityRig.ts'

const binary = rustBinary()

describe.skipIf(!binary)('MCP connections with Rust in front (OAuth still on Node)', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-mcp-connections-'))
    database = await startDatabase()
    const auth = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'mcp-parity-test-secret-no-production',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    }
    node = await startServer(auth)
    rust = await startRust(binary!, {
      env: {
        ...auth,
        DIAZO_TEST_MCP_CONNECTIONS: '1',
        NODE_SERVER_URL: `http://127.0.0.1:${node.port}`,
        BETTER_AUTH_URL: node.base,
        DIAZO_TEST_MCP_METADATA: '1',
      },
    })
  }, 70_000)

  afterAll(async () => {
    if (rust?.child.kill()) await once(rust.child, 'exit')
    node?.stop()
    await node?.stopped
    await database?.remove()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('serves the same discovery for the protected resource and its canonical issuer', async () => {
    const headers = { host: 'diazo.test:7443', 'x-forwarded-proto': 'https, http' }
    for (const [path, content] of [
      ['/.well-known/oauth-protected-resource', 'resource'],
      ['/.well-known/oauth-protected-resource/mcp', 'resource'],
      ['/.well-known/oauth-authorization-server', 'issuer'],
      ['/.well-known/openid-configuration', 'issuer'],
    ] as const) {
      const expected = await send(node.port, 'GET', path, headers)
      expect(expected.status).toBe(200)
      expect(JSON.parse(expected.body)).toMatchObject(
        content === 'resource'
          ? {
              resource: 'https://diazo.test:7443/mcp',
              authorization_servers: [node.base],
              jwks_uri: node.base + '/api/auth/mcp/jwks',
            }
          : {
              issuer: node.base,
              authorization_endpoint: node.base + '/api/auth/mcp/authorize',
              token_endpoint: node.base + '/api/auth/mcp/token',
              userinfo_endpoint: node.base + '/api/auth/mcp/userinfo',
              registration_endpoint: node.base + '/api/auth/mcp/register',
              jwks_uri: node.base + '/api/auth/mcp/jwks',
            },
      )
      for (const [url, method, requestHeaders, status] of [
        [path, 'GET', headers, 200],
        [path + '?client=desktop', 'GET', headers, 200],
        [path, 'HEAD', headers, 200],
        [path, 'GET', { ...headers, 'if-none-match': expected.headers.etag }, 304],
      ] as const) {
        const direct = await send(node.port, method, url, requestHeaders)
        const native = await send(rust.port, method, url, requestHeaders)
        expect(writtenBy(native)).toBe('rust')
        expect(native.status).toBe(status)
        expect(differences(direct, native)).toEqual(['header:x-powered-by'])
      }

      for (const [url, method] of [
        [path + '/', 'GET'],
        [path.toUpperCase(), 'GET'],
        [path, 'OPTIONS'],
      ] as const) {
        const answer = await send(rust.port, method, url, headers)
        expect(writtenBy(answer)).toBe('node')
        expect(differences(await send(node.port, method, url, headers), answer)).toEqual([])
      }
    }
  })

  it('shows a pending application only to its owner and stops showing it after denial', async () => {
    const front = { ...node, base: `http://127.0.0.1:${rust.port}`, port: rust.port }
    const owner = await new Client(front).signUp('mcp-consent-owner@test.dev', 'Consent owner')
    const other = await new Client(front).signUp('mcp-consent-other@test.dev', 'Another person')
    const clientId = await register(front, 'Pending client')
    const { callback } = await authorizeMcp(front, owner, clientId)
    expect(callback.pathname).toBe('/oauth/consent')
    const path = `/api/mcp-consent/${callback.searchParams.get('consent_code')}`

    const check = async (person: Client, status: number, body: unknown) => {
      const headers = { cookie: person.header() }
      const expected = await send(node.port, 'GET', path, headers)
      const native = await send(front.port, 'GET', path, headers)
      expect(writtenBy(native)).toBe('rust')
      expect(native.status).toBe(status)
      expect(native.headers['cache-control']).toBe('no-store')
      expect(JSON.parse(native.body)).toEqual(body)
      expect(differences(expected, native)).toEqual(['header:x-powered-by'])
    }
    const missing = { error: 'This connection request has expired. Start again from your agent.' }
    await check(owner, 200, { name: 'Pending client' })
    await check(other, 404, missing)
    const code = callback.searchParams.get('consent_code')
    await database.pg.query('update oauth_application set disabled = true where client_id = $1', [clientId])
    await check(owner, 404, missing)
    await database.pg.query('update oauth_application set disabled = false where client_id = $1', [clientId])
    const expire = (offset: number) =>
      database.pg.query('update verification set expires_at = $1 where identifier = $2', [
        new Date(Date.now() + offset).toISOString(),
        code,
      ])
    await expire(-60_000)
    await check(owner, 404, missing)
    await expire(60_000)
    expect((await owner.post(path, { accept: false })).status).toBe(200)
    await check(owner, 404, missing)
  })

  it('uses a connection across the front, then revokes access and refresh from both ports', async () => {
    const front = { ...node, base: `http://127.0.0.1:${rust.port}`, port: rust.port }
    const owner = await new Client(node).signUp('mcp-parity-owner@test.dev', 'MCP connection owner')
    const directId = await register(node, 'Direct connection')
    const frontId = await register(front, 'Front connection')
    const existing = await connect(node, owner, directId)
    expect((await mcpPing(front, existing.access_token)).status).toBe(200)

    const viaFront = new Client(front)
    viaFront.cookies = owner.cookies
    const throughFront = await connect(front, viaFront, frontId)
    expect((await mcpPing(node, throughFront.access_token)).status).toBe(200)

    const list = '/api/mcp-connections'
    const headers = { cookie: owner.header() }
    const directList = await send(node.port, 'GET', list, headers)
    expect(directList.status).toBe(200)
    expect(JSON.parse(directList.body)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ clientId: directId }),
        expect.objectContaining({ clientId: frontId }),
      ]),
    )
    const preview = await send(front.port, 'GET', list, headers)
    expect(writtenBy(preview)).toBe('rust')
    expect(differences(directList, preview)).toEqual(['header:x-powered-by'])

    const stranger = await new Client(front).signUp('mcp-parity-other@test.dev', 'Another person')
    const privateList = await send(front.port, 'GET', list, { cookie: stranger.header() })
    expect(writtenBy(privateList)).toBe('rust')
    expect(privateList.status).toBe(200)
    expect(privateList.body).toBe('[]')
    expect((await stranger.delete(`${list}/${encodeURIComponent(directId)}`)).status).toBe(404)
    const signedOut = await send(front.port, 'GET', list)
    expect(writtenBy(signedOut)).toBe('node')
    expect(signedOut.status).toBe(401)

    const refreshed = await refresh(front, directId, existing.refresh_token)
    expect(refreshed.status).toBe(200)
    const next = (await refreshed.json()) as Tokens
    expect(next.refresh_token).not.toBe(existing.refresh_token)
    expect((await mcpPing(node, next.access_token)).status).toBe(200)

    expect((await viaFront.delete(`${list}/${encodeURIComponent(directId)}`)).status).toBe(200)
    const afterRevocation = await send(front.port, 'GET', list, headers)
    expect(writtenBy(afterRevocation)).toBe('rust')
    expect(JSON.parse(afterRevocation.body)).toEqual([expect.objectContaining({ clientId: frontId })])
    for (const endpoint of [node, front]) {
      expect((await mcpPing(endpoint, next.access_token)).status).toBe(401)
      expect((await refresh(endpoint, directId, next.refresh_token)).status).toBe(401)
      expect((await mcpPing(endpoint, throughFront.access_token)).status).toBe(200)
    }
  })
})
