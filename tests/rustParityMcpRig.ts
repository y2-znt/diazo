import { createHash, randomBytes } from 'node:crypto'
import { expect } from 'vitest'
import { Client, type Server } from './harness.ts'

export const MCP_CALLBACK = 'http://127.0.0.1:9/cb'

export interface Tokens {
  access_token: string
  refresh_token: string
}

export async function register(on: Server, name: string): Promise<string> {
  const res = await new Client(on).post('/api/auth/mcp/register', {
    client_name: name,
    redirect_uris: [MCP_CALLBACK],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { client_id: string }).client_id
}

export async function authorizeMcp(on: Server, person: Client, clientId: string) {
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: MCP_CALLBACK,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'openid offline_access',
    state: 'st',
  })
  const authorize = await person.get(`/api/auth/mcp/authorize?${query}`)
  return { callback: new URL(authorize.headers.get('location') ?? '', on.base), verifier }
}

/** Runs the whole browser flow for `person`: authorize, approve, trade the code. */
export async function connect(on: Server, person: Client, clientId: string): Promise<Tokens> {
  const request = await authorizeMcp(on, person, clientId)
  let { callback } = request
  if (callback.pathname === '/oauth/consent') {
    const res = await person.post(`/api/mcp-consent/${callback.searchParams.get('consent_code')}`, { accept: true })
    callback = new URL(((await res.json()) as { redirectURI: string }).redirectURI)
  }
  const code = callback.searchParams.get('code')
  expect(code).toBeTruthy()
  const res = await tokenRequest(on, {
    grant_type: 'authorization_code',
    code: code!,
    client_id: clientId,
    redirect_uri: MCP_CALLBACK,
    code_verifier: request.verifier,
  })
  expect(res.status).toBe(200)
  return (await res.json()) as Tokens
}

function tokenRequest(on: Server, form: Record<string, string>) {
  return fetch(`${on.base}/api/auth/mcp/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  })
}

export function refresh(on: Server, clientId: string, refreshToken: string) {
  return tokenRequest(on, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId })
}

export function mcpPing(server: Server, accessToken: string) {
  return fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
}
