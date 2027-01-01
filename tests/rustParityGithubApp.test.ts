/*
 * GitHub App install flow in Rust (DIA-65): signed start/install/oauth
 * states, the setup callback that proves which installations the GitHub
 * user may reach, the in-memory install pass and the repo picker. Node and
 * Rust share one Postgres and a local GitHub stub; responses, redirects and
 * the grants they hand out must match.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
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
const CLIENT_ID = 'Iv1.test'
const CLIENT_SECRET = 'github-secret'
const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----'

vi.setConfig({ testTimeout: 120_000 })

function ask(port: number, method: string, url: string, headers: OutgoingHttpHeaders = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let text = ''
      res.setEncoding('latin1')
      res.on('data', (chunk: string) => (text += chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
    })
    outgoing.on('error', reject)
    outgoing.end()
  })
}

const bodyJson = <T = unknown>(answer: Answer): T =>
  JSON.parse(Buffer.from(answer.body, 'latin1').toString('utf8')) as T

interface Unpacked {
  kind: string
  fields: string[]
  expiry: number
}

function unpack(value: string, kind: string): Unpacked | null {
  const parts = value.split('.')
  if (parts.length !== 5 || parts[0] !== kind) return null
  const mac = parts.pop()!
  const payload = parts.join('.')
  const expected = createHmac('sha256', SECRET).update(payload).digest('base64url')
  if (mac !== expected) return null
  const expiry = Number(parts[3])
  if (!(expiry > Date.now())) return null
  return { kind, fields: parts.slice(1, 3), expiry }
}

function normalizedLocation(location: string, kinds: string[]) {
  const url = new URL(location, 'http://placeholder')
  const entries = [...url.searchParams.entries()]
  for (const [key, value] of entries) {
    if (key === 'state' || key === 'ghInstall') {
      const kind = key === 'state' ? kinds[0] : 'gh-pass'
      expect(unpack(value, kind!), `${key} must be a signed ${kind}`).not.toBeNull()
      url.searchParams.set(key, `<${kind}>`)
    }
  }
  return `${url.pathname}${url.search}`
}

describe.skipIf(!binary)('Node and Rust run the same GitHub App install flow', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let github: ReturnType<typeof createServer>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let env: Record<string, string>

  const createCanvas = async (client: Client) => {
    const response = await client.post('/api/canvases', { name: 'GitHub' })
    expect(response.status).toBe(200)
    const canvas = (await response.json()) as { id: string }
    await until(async () => {
      const rows = await database.pg.query('select 1 from canvases where id = $1', [canvas.id])
      return rows.length > 0
    }, `canvas ${canvas.id} in Postgres`)
    return canvas.id
  }

  const person = async (email: string) => {
    const client = await new Client(node).signUp(email, 'Owner')
    const id = ((await (await client.get('/api/me')).json()) as { id: string }).id
    return { client, id }
  }

  const startState = async (port: number, client: Client, canvasId: string) => {
    const answer = await ask(port, 'POST', `/api/canvases/${canvasId}/github/app/start`, {
      cookie: client.header(),
    })
    expect(answer.status).toBe(200)
    const url = bodyJson<{ url: string }>(answer).url
    return { answer, url }
  }

  const setup = (port: number, client: Client | undefined, query: Record<string, string>) => {
    const params = new URLSearchParams(query)
    return ask(port, 'GET', `/api/github/app/setup?${params}`, client ? { cookie: client.header() } : {})
  }

  const repos = (port: number, client: Client, canvasId: string, pass: string) =>
    ask(port, 'GET', `/api/canvases/${canvasId}/github/app/repos?pass=${encodeURIComponent(pass)}`, {
      cookie: client.header(),
    })

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-github-app-'))
    database = await startDatabase()
    github = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://fake')
        const reply = (status: number, body: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        }
        const auth = req.headers.authorization ?? ''
        if (url.pathname === '/login/oauth/access_token') {
          const code = (JSON.parse(raw) as { code?: string }).code ?? ''
          const tokens: Record<string, string> = {
            has: 'ghu_has',
            multi: 'ghu_multi',
            none: 'ghu_none',
            partial: 'ghu_partial',
            'all-fail': 'ghu_allfail',
            paged: 'ghu_paged',
          }
          if (code === 'fail-auth') return reply(401, { error: 'bad_code' })
          if (code === 'no-token') return reply(200, {})
          if (code === 'bad-json') {
            res.writeHead(200, { 'content-type': 'text/plain' })
            return res.end('not json')
          }
          const token = tokens[code]
          return reply(200, token ? { access_token: token } : { error: 'bad_code' })
        }
        const installations: Record<string, number[]> = {
          'Bearer ghu_has': [555],
          'Bearer ghu_multi': [555, 777],
          'Bearer ghu_none': [],
          'Bearer ghu_partial': [555, 888],
          'Bearer ghu_allfail': [888],
        }
        if (url.pathname === '/user/installations') {
          const ids = installations[auth]
          if (!ids) return reply(401, { error: 'bad' })
          return reply(200, { installations: ids.map((id) => ({ id })) })
        }
        const repoMatch = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname)
        if (repoMatch) {
          const id = repoMatch[1]
          if (id === '555' && ['Bearer ghu_has', 'Bearer ghu_multi', 'Bearer ghu_partial'].includes(auth)) {
            return reply(200, {
              repositories: [
                { full_name: 'me/site', private: true },
                { full_name: 'org/app', private: true },
              ],
            })
          }
          if (id === '777' && auth === 'Bearer ghu_multi') {
            return reply(200, {
              repositories: [
                { full_name: 'Me/Site', private: false },
                { full_name: 'org/other', private: true },
              ],
            })
          }
          return reply(404, { error: 'not found' })
        }
        reply(404, { error: 'not found' })
      })
    })
    await new Promise<void>((resolve) => github.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(github.address() as AddressInfo).port}`
    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET,
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
      GITHUB_API_URL: base,
      GITHUB_OAUTH_TOKEN_URL: `${base}/login/oauth/access_token`,
      GITHUB_APP_ID: '123',
      GITHUB_APP_SLUG: 'doop-import',
      GITHUB_APP_CLIENT_ID: CLIENT_ID,
      GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
      GITHUB_APP_PRIVATE_KEY: PRIVATE_KEY,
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
    github?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts and links the install screen with matching signed states and refusals', async () => {
    const owner = await person('gh-start@test.dev')
    const canvasId = await createCanvas(owner.client)
    const nodeStart = await startState(node.port, owner.client, canvasId)
    const rustStart = await startState(rust.port, owner.client, canvasId)
    expect(writtenBy(rustStart.answer)).toBe('rust')
    expect(differences(nodeStart.answer, rustStart.answer)).toEqual(expect.arrayContaining(['body']))
    expect(nodeStart.answer.headers['content-type']).toBe(rustStart.answer.headers['content-type'])
    const nodeUrl = new URL(nodeStart.url)
    const rustUrl = new URL(rustStart.url)
    expect(rustUrl.origin + rustUrl.pathname).toBe('https://github.com/login/oauth/authorize')
    expect(rustUrl.searchParams.get('client_id')).toBe(CLIENT_ID)
    expect(rustUrl.searchParams.get('redirect_uri')).toBe(`${node.base}/api/github/app/setup`)
    expect(rustUrl.searchParams.get('client_id')).toBe(nodeUrl.searchParams.get('client_id'))
    expect(nodeUrl.searchParams.get('redirect_uri')).toBe(`${node.base}/api/github/app/setup`)
    expect(nodeStart.url.replace(/state=[^&]+/, 'state=STATE')).toBe(
      rustStart.url.replace(/state=[^&]+/, 'state=STATE'),
    )
    const nodeLookup = unpack(nodeUrl.searchParams.get('state') ?? '', 'gh-find')
    const rustLookup = unpack(rustUrl.searchParams.get('state') ?? '', 'gh-find')
    expect(nodeLookup?.fields).toEqual([canvasId, owner.id])
    expect(rustLookup?.fields).toEqual([canvasId, owner.id])

    for (const port of [node.port, rust.port]) {
      const install = await ask(port, 'GET', `/api/canvases/${canvasId}/github/app/install`, {
        cookie: owner.client.header(),
      })
      expect(install.status).toBe(302)
      const location = new URL(install.headers.location as string)
      expect(location.origin + location.pathname).toBe('https://github.com/apps/doop-import/installations/new')
      expect(unpack(location.searchParams.get('state') ?? '', 'gh-state')?.fields).toEqual([canvasId, owner.id])
      if (port === rust.port) expect(writtenBy(install)).toBe('rust')
    }

    const stranger = await person('gh-stranger@test.dev')
    for (const [method, route] of [
      ['POST', `/api/canvases/${canvasId}/github/app/start`],
      ['GET', `/api/canvases/${canvasId}/github/app/install`],
      ['GET', `/api/canvases/${canvasId}/github/app/repos?pass=x`],
    ] as const) {
      const byNode = await ask(node.port, method, route, { cookie: stranger.client.header() })
      const byRust = await ask(rust.port, method, route, { cookie: stranger.client.header() })
      expect(differences(byNode, byRust), route).toEqual(['header:x-powered-by'])
      expect(byRust.status).toBe(403)
      expect(bodyJson(byRust)).toEqual({
        error: 'this canvas is private — ask the owner for access',
      })
      expect(writtenBy(byRust)).toBe('rust')
    }

    for (const [method, route] of [
      ['POST', '/api/canvases/missing-canvas/github/app/start'],
      ['GET', '/api/canvases/missing-canvas/github/app/install'],
      ['GET', '/api/canvases/missing-canvas/github/app/repos?pass=x'],
    ] as const) {
      const byNode = await ask(node.port, method, route, { cookie: owner.client.header() })
      const byRust = await ask(rust.port, method, route, { cookie: owner.client.header() })
      expect(differences(byNode, byRust), route).toEqual(['header:x-powered-by'])
      expect(byRust.status).toBe(404)
      expect(bodyJson(byRust)).toEqual({ error: 'not found' })
    }

    for (const [method, route] of [
      ['POST', `/api/canvases/${canvasId}/github/app/start`],
      ['GET', `/api/canvases/${canvasId}/github/app/install`],
      ['GET', `/api/canvases/${canvasId}/github/app/repos?pass=x`],
      ['GET', '/api/github/app/setup?state=x'],
    ] as const) {
      const byNode = await ask(node.port, method, route)
      const byRust = await ask(rust.port, method, route)
      expect(differences(byNode, byRust), route).toEqual([])
      expect(byRust.status).toBe(401)
      expect(writtenBy(byRust)).toBe('node')
    }
    const shared = await owner.client.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })
    expect(shared.status).toBe(200)
    await until(async () => {
      const rows = await database.pg.query<{ link_access: string }>('select link_access from canvases where id = $1', [
        canvasId,
      ])
      return rows[0]?.link_access === 'view'
    }, 'the share link to be stored')
    for (const [method, route] of [
      ['POST', `/api/canvases/${canvasId}/github/app/start`],
      ['GET', `/api/canvases/${canvasId}/github/app/install`],
      ['GET', `/api/canvases/${canvasId}/github/app/repos?pass=x`],
    ] as const) {
      const byNode = await ask(node.port, method, route, { cookie: stranger.client.header() })
      const byRust = await ask(rust.port, method, route, { cookie: stranger.client.header() })
      expect(differences(byNode, byRust), route).toEqual(['header:x-powered-by'])
      expect(byRust.status).toBe(403)
      expect(bodyJson(byRust)).toEqual({
        error: 'sync keys are managed by the owner and invited members',
      })
      expect(writtenBy(byRust)).toBe('rust')
    }
  })

  it('runs the setup callback, issues a pass and lists the repos GitHub lets the user see', async () => {
    const owner = await person('gh-setup@test.dev')
    const canvasId = await createCanvas(owner.client)

    const run = async (port: number) => {
      const { url } = await startState(port, owner.client, canvasId)
      const state = new URL(url).searchParams.get('state') ?? ''
      const answer = await setup(port, owner.client, { code: 'multi', state })
      expect(answer.status).toBe(302)
      const location = new URL(answer.headers.location as string, 'http://placeholder')
      expect(location.pathname).toBe(`/c/${canvasId}`)
      const pass = location.searchParams.get('ghInstall') ?? ''
      const fields = pass.split('.')
      expect(fields.slice(0, 2)).toEqual(['gh-pass', canvasId])
      expect(fields).not.toContain('555')
      expect(unpack(pass, 'gh-pass')?.fields[0]).toBe(canvasId)
      if (port === node.port) expect(writtenBy(answer)).toBe('node')
      else expect(writtenBy(answer)).toBe('rust')
      const listed = await repos(port, owner.client, canvasId, pass)
      expect(listed.status).toBe(200)
      return { answer, pass, listed }
    }

    const byNode = await run(node.port)
    const byRust = await run(rust.port)
    expect(differences(byNode.listed, byRust.listed)).toEqual(['header:x-powered-by'])
    expect(bodyJson(byRust.listed)).toEqual([
      { fullName: 'me/site', private: true },
      { fullName: 'org/app', private: true },
      { fullName: 'org/other', private: true },
    ])
    expect(bodyJson(byRust.listed)).toEqual(bodyJson(byNode.listed))
    expect(normalizedLocation(byRust.answer.headers.location as string, ['gh-pass'])).toBe(
      normalizedLocation(byNode.answer.headers.location as string, ['gh-pass']),
    )

    const otherCanvas = await createCanvas(owner.client)
    for (const [port, pass] of [
      [node.port, byNode.pass],
      [rust.port, byRust.pass],
    ] as const) {
      const tampered = `${pass.slice(0, -2)}xx`
      for (const [urlPass, canvas] of [
        [tampered, canvasId],
        [pass, otherCanvas],
        ['forged', canvasId],
      ] as const) {
        const answer = await repos(port, owner.client, canvas, urlPass)
        expect(answer.status).toBe(400)
        expect(bodyJson(answer)).toEqual({
          error: 'the GitHub install handoff expired — connect again',
        })
        expect(writtenBy(answer)).toBe(port === rust.port ? 'rust' : 'node')
      }
    }
  })

  it('handles no installation, partial failures and GitHub refusals like Node', async () => {
    const owner = await person('gh-branches@test.dev')
    const canvasId = await createCanvas(owner.client)
    const stateFor = async (port: number) =>
      new URL((await startState(port, owner.client, canvasId)).url).searchParams.get('state') ?? ''

    const failAccount = `/c/${canvasId}?ghError=GitHub%20couldn%E2%80%99t%20confirm%20your%20account%20%E2%80%94%20try%20connecting%20again`
    for (const code of ['fail-auth', 'no-token', 'bad-json']) {
      const byNode = await setup(node.port, owner.client, { state: await stateFor(node.port), code })
      const byRust = await setup(rust.port, owner.client, { state: await stateFor(rust.port), code })
      expect(differences(byNode, byRust), code).toEqual(['header:x-powered-by'])
      expect(byRust.status).toBe(302)
      expect(byRust.headers.location).toBe(failAccount)
      expect(writtenBy(byRust)).toBe('rust')
    }

    for (const port of [node.port, rust.port]) {
      const missingCode = await setup(port, owner.client, { state: await stateFor(port) })
      expect(missingCode.status).toBe(302)
      expect(missingCode.headers.location).toBe(
        `/c/${canvasId}?ghError=GitHub%20authorization%20was%20cancelled%20%E2%80%94%20connect%20again%20when%20you%E2%80%99re%20ready`,
      )

      const none = await setup(port, owner.client, { state: await stateFor(port), code: 'none' })
      expect(none.status).toBe(302)
      const install = new URL(none.headers.location as string)
      expect(install.origin + install.pathname).toBe('https://github.com/apps/doop-import/installations/new')
      expect(unpack(install.searchParams.get('state') ?? '', 'gh-state')?.fields).toEqual([canvasId, owner.id])

      const partial = await setup(port, owner.client, {
        state: await stateFor(port),
        code: 'partial',
      })
      expect(partial.status).toBe(302)
      const location = new URL(partial.headers.location as string, 'http://placeholder')
      const pass = location.searchParams.get('ghInstall') ?? ''
      const listed = await repos(port, owner.client, canvasId, pass)
      expect(bodyJson(listed)).toEqual([
        { fullName: 'me/site', private: true },
        { fullName: 'org/app', private: true },
      ])
    }
  })

  it('bounces an already-installed app through OAuth and limits the pass to that installation', async () => {
    const owner = await person('gh-bounce@test.dev')
    const canvasId = await createCanvas(owner.client)
    const install = await ask(rust.port, 'GET', `/api/canvases/${canvasId}/github/app/install`, {
      cookie: owner.client.header(),
    })
    const installState = new URL(install.headers.location as string).searchParams.get('state') ?? ''

    const bounce = async (port: number) => {
      const answer = await setup(port, owner.client, {
        state: installState,
        installation_id: '555',
        error: 'access_denied',
      })
      expect(answer.status).toBe(302)
      const location = new URL(answer.headers.location as string)
      expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize')
      const oauthState = location.searchParams.get('state') ?? ''
      expect(unpack(oauthState, 'gh-oauth')?.fields).toEqual([canvasId, '555'])
      expect(location.searchParams.get('client_id')).toBe(CLIENT_ID)
      expect(location.searchParams.get('redirect_uri')).toBe(`${node.base}/api/github/app/setup`)
      const done = await setup(port, owner.client, { state: oauthState, code: 'multi' })
      expect(done.status).toBe(302)
      const back = new URL(done.headers.location as string, 'http://placeholder')
      expect(back.pathname).toBe(`/c/${canvasId}`)
      const pass = back.searchParams.get('ghInstall') ?? ''
      const listed = await repos(port, owner.client, canvasId, pass)
      expect(bodyJson(listed)).toEqual([
        { fullName: 'me/site', private: true },
        { fullName: 'org/app', private: true },
      ])
      return { bounce: answer, done }
    }

    const byNode = await bounce(node.port)
    const byRust = await bounce(rust.port)
    expect(normalizedLocation(byNode.bounce.headers.location as string, ['gh-oauth'])).toBe(
      normalizedLocation(byRust.bounce.headers.location as string, ['gh-oauth']),
    )
    expect(normalizedLocation(byNode.done.headers.location as string, ['gh-pass'])).toBe(
      normalizedLocation(byRust.done.headers.location as string, ['gh-pass']),
    )
    expect(writtenBy(byRust.bounce)).toBe('rust')
    expect(writtenBy(byRust.done)).toBe('rust')
  })

  it('reports the same failures for bad installation ids, unowned installs and unknown states', async () => {
    const owner = await person('gh-fail@test.dev')
    const canvasId = await createCanvas(owner.client)
    const install = await ask(node.port, 'GET', `/api/canvases/${canvasId}/github/app/install`, {
      cookie: owner.client.header(),
    })
    const installState = new URL(install.headers.location as string).searchParams.get('state') ?? ''
    const failOwn = `/c/${canvasId}?ghError=GitHub%20couldn%E2%80%99t%20confirm%20you%20own%20that%20installation%20%E2%80%94%20try%20connecting%20again`

    for (const [query, expected, status] of [
      [
        { state: installState, installation_id: 'abc', code: 'multi' },
        `/c/${canvasId}?ghError=GitHub%20sent%20no%20installation%20back%20%E2%80%94%20try%20connecting%20again`,
        302,
      ],
      [
        { state: installState, code: 'multi' },
        `/c/${canvasId}?ghError=GitHub%20sent%20no%20installation%20back%20%E2%80%94%20try%20connecting%20again`,
        302,
      ],
      [{ state: installState, installation_id: '888', code: 'partial' }, failOwn, 302],
      [{ state: installState, installation_id: '555', code: 'fail-auth' }, failOwn, 302],
      [{ state: installState, installation_id: '555', code: 'no-token' }, failOwn, 302],
      [{ state: 'junk', installation_id: '555', code: 'multi' }, '/', 302],
    ] as const) {
      const byNode = await setup(node.port, owner.client, query as Record<string, string>)
      const byRust = await setup(rust.port, owner.client, query as Record<string, string>)
      expect(differences(byNode, byRust), JSON.stringify(query)).toEqual(['header:x-powered-by'])
      expect(byRust.status, JSON.stringify(query)).toBe(status)
      expect(byRust.headers.location, JSON.stringify(query)).toBe(expected)
      expect(writtenBy(byRust)).toBe('rust')
    }

    const oauth = await setup(rust.port, owner.client, {
      state: installState,
      installation_id: '555',
    })
    const oauthState = new URL(oauth.headers.location as string).searchParams.get('state') ?? ''
    for (const code of ['fail-auth', 'none', 'no-token']) {
      const byNode = await setup(node.port, owner.client, { state: oauthState, code })
      const byRust = await setup(rust.port, owner.client, { state: oauthState, code })
      expect(differences(byNode, byRust), code).toEqual(['header:x-powered-by'])
      expect(byRust.headers.location, code).toBe(failOwn)
    }
  })
})

describe.skipIf(!binary)('without GitHub App settings, Node and Rust refuse the same way', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-github-off-'))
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

  it('reports the app disabled and refuses start, install and repos like Node', async () => {
    const owner = await new Client(node).signUp('gh-off@test.dev', 'Owner')
    const created = await owner.post('/api/canvases', { name: 'Off' })
    const canvasId = ((await created.json()) as { id: string }).id
    await until(async () => {
      const rows = await database.pg.query('select 1 from canvases where id = $1', [canvasId])
      return rows.length > 0
    }, `canvas ${canvasId} in Postgres`)

    const status = async () => {
      const byNode = await ask(node.port, 'GET', '/api/github/app', { cookie: owner.header() })
      const byRust = await ask(rust.port, 'GET', '/api/github/app', { cookie: owner.header() })
      expect(differences(byNode, byRust)).toEqual(['header:x-powered-by'])
      expect(bodyJson(byRust)).toEqual({ enabled: false, slug: '' })
    }
    await status()

    for (const [method, route, expected] of [
      ['POST', `/api/canvases/${canvasId}/github/app/start`, { error: 'the GitHub App is not configured' }],
      ['GET', `/api/canvases/${canvasId}/github/app/install`, { error: 'the GitHub App is not configured' }],
      [
        'GET',
        `/api/canvases/${canvasId}/github/app/repos?pass=forged`,
        { error: 'the GitHub install handoff expired — connect again' },
      ],
    ] as const) {
      const byNode = await ask(node.port, method, route, { cookie: owner.header() })
      const byRust = await ask(rust.port, method, route, { cookie: owner.header() })
      expect(differences(byNode, byRust), route).toEqual(['header:x-powered-by'])
      expect(byRust.status).toBe(400)
      expect(bodyJson(byRust)).toEqual(expected)
      expect(writtenBy(byRust)).toBe('rust')
    }

    const setup = await ask(rust.port, 'GET', '/api/github/app/setup?installation_id=1&state=junk', {
      cookie: owner.header(),
    })
    expect(setup.status).toBe(302)
    expect(setup.headers.location).toBe('/')
    expect(writtenBy(setup)).toBe('rust')
  })
})
