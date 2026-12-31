import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MCP_REFRESH_GRACE_MS, MCP_REFRESH_TOKEN_TTL_S } from '../server/mcpTokens.ts'
import { Client, startServer, type Server } from './harness.ts'
import { MCP_CALLBACK, connect, mcpPing, refresh, register, type Tokens } from './rustParityMcpRig.ts'

/* People could not see or sign out the MCP clients they approved over OAuth,
   and a refresh token stayed valid for its 30 days after the client had
   traded it for a new one, so a copied token file outlived any refresh. */

let server: Server

beforeAll(async () => {
  server = await startServer()
}, 70_000)

afterAll(() => server?.stop())

interface Connection {
  clientId: string
  name: string
  connectedAt: number
  lastUsedAt: number
}

async function connections(person: Client): Promise<Connection[]> {
  const res = await person.get('/api/mcp-connections')
  expect(res.status).toBe(200)
  return (await res.json()) as Connection[]
}

describe('connected agents', () => {
  it('lists the clients a person approved, with when each last called /mcp', async () => {
    const person = await new Client(server).signUp('connected-list@test.dev', 'Lister')
    const claude = await register(server, 'Diazo for Claude Desktop')
    const cursor = await register(server, 'Cursor')
    const tokens = await connect(server, person, claude)
    await connect(server, person, cursor)

    const before = await connections(person)
    expect(before.map((c) => c.name).sort()).toEqual(['Cursor', 'Diazo for Claude Desktop'])

    expect((await mcpPing(server, tokens.access_token)).status).toBe(200)
    await expect
      .poll(async () => (await connections(person)).find((c) => c.clientId === claude)!.lastUsedAt)
      .toBeGreaterThan(before.find((c) => c.clientId === claude)!.lastUsedAt)

    /* nobody else sees them */
    const stranger = await new Client(server).signUp('connected-stranger@test.dev', 'Stranger')
    expect(await connections(stranger)).toEqual([])
  })

  it('disconnecting signs the client out at once and asks for consent again', async () => {
    const person = await new Client(server).signUp('connected-cut@test.dev', 'Cutter')
    const other = await new Client(server).signUp('connected-keep@test.dev', 'Keeper')
    const clientId = await register(server, 'Leaky Agent')
    const tokens = await connect(server, person, clientId)
    const othersTokens = await connect(server, other, clientId)
    expect((await mcpPing(server, tokens.access_token)).status).toBe(200)

    expect((await person.delete(`/api/mcp-connections/${encodeURIComponent(clientId)}`)).status).toBe(200)

    expect((await mcpPing(server, tokens.access_token)).status).toBe(401)
    expect((await refresh(server, clientId, tokens.refresh_token)).status).toBe(401)
    expect(await connections(person)).toEqual([])
    /* the same client on someone else's account keeps working */
    expect((await mcpPing(server, othersTokens.access_token)).status).toBe(200)

    /* a second disconnect finds nothing; reconnecting shows the consent page */
    expect((await person.delete(`/api/mcp-connections/${encodeURIComponent(clientId)}`)).status).toBe(404)
    const query = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: MCP_CALLBACK,
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256',
      scope: 'openid offline_access',
    })
    const again = await person.get(`/api/auth/mcp/authorize?${query}`)
    expect(new URL(again.headers.get('location') ?? '', server.base).pathname).toBe('/oauth/consent')
  })

  it("will not disconnect another person's client", async () => {
    const owner = await new Client(server).signUp('connected-owner@test.dev', 'Owner')
    const intruder = await new Client(server).signUp('connected-intruder@test.dev', 'Intruder')
    const clientId = await register(server, 'Owned Agent')
    const tokens = await connect(server, owner, clientId)

    expect((await intruder.delete(`/api/mcp-connections/${encodeURIComponent(clientId)}`)).status).toBe(404)
    expect((await mcpPing(server, tokens.access_token)).status).toBe(200)
  })
})

describe('refresh token rotation', () => {
  /* its own server: the database is read once the server has stopped */
  let own: Server | undefined
  afterAll(() => own?.stop())

  it('issues a new refresh token and retires the traded one after a short grace', async () => {
    own = await startServer()
    const person = await new Client(own).signUp('connected-rotate@test.dev', 'Rotator')
    const clientId = await register(own, 'Rotating Agent')
    const first = await connect(own, person, clientId)

    const second = await refresh(own, clientId, first.refresh_token)
    expect(second.status).toBe(200)
    const next = (await second.json()) as Tokens
    expect(next.refresh_token).not.toBe(first.refresh_token)

    /* a client refreshing twice at once (two processes, one token file) is not signed out */
    expect((await refresh(own, clientId, first.refresh_token)).status).toBe(200)

    /* what the token endpoint left in the table: the traded token expires at
       the end of its grace, after which the plugin refuses it as expired; the
       token it was traded for keeps its full lifetime */
    own.stop({ keepData: true })
    await own.stopped
    const pg = new PGlite(path.join(own.dataDir, 'data', 'pg'))
    try {
      /** seconds from the row's creation to its refresh token's expiry */
      const lifetime = async (token: string) => {
        const { rows } = await pg.query<{ seconds: number }>(
          `select extract(epoch from refresh_token_expires_at - created_at)::float8 as seconds
             from oauth_access_token where refresh_token = $1`,
          [token],
        )
        return rows[0]!.seconds
      }
      const traded = await lifetime(first.refresh_token)
      expect(traded).toBeGreaterThanOrEqual(MCP_REFRESH_GRACE_MS / 1000)
      expect(traded).toBeLessThan(MCP_REFRESH_GRACE_MS / 1000 + 30)
      expect(await lifetime(next.refresh_token)).toBeCloseTo(MCP_REFRESH_TOKEN_TTL_S, -1)
    } finally {
      await pg.close()
    }
  }, 70_000)
})
