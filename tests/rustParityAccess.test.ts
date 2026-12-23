/*
 * Who may open a canvas, asked to the Node server and to the Rust module that
 * decides it from the same Postgres (ADR 0017). Rust must give the same role or
 * the same refusal, or say "ask Node" where this file says it does.
 *
 * Needs the Rust toolchain, and is skipped without DIAZO_SERVER_BIN.
 */
import { createHmac } from 'node:crypto'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { startPgServer, type PgServer } from './pgliteServer.ts'
import { rustBinary, rustExample, send, startRust, type RustServer } from './rustParityRig.ts'

const SECRET = 'parity-secret-parity-secret-parity'
const SESSION_COOKIE = 'better-auth.session_token'
const DAY = 24 * 60 * 60 * 1000
const ASK_NODE = 'ask node'

const PEOPLE = ['owner', 'invited', 'member', 'admin', 'guest', 'stranger', 'boss'] as const
type Person = (typeof PEOPLE)[number]

interface CanvasRow {
  id: string
  owner: 'owner' | null | ''
  link: string | null
  workspace?: string
}

const CANVASES: CanvasRow[] = [
  { id: 'private', owner: 'owner', link: null },
  { id: 'link-none', owner: 'owner', link: 'none' },
  { id: 'link-view', owner: 'owner', link: 'view' },
  { id: 'link-comment', owner: 'owner', link: 'comment' },
  { id: 'link-edit', owner: 'owner', link: 'edit' },
  { id: 'link-unknown', owner: 'owner', link: 'EDIT' },
  { id: 'ownerless', owner: null, link: null },
  { id: 'empty-owner', owner: '', link: null },
  { id: 'team', owner: 'owner', link: null, workspace: 'ws' },
  { id: 'team-linked', owner: 'owner', link: 'view', workspace: 'ws' },
  { id: 'team-gone', owner: 'owner', link: null, workspace: 'gone' },
  { id: 'other-team', owner: 'owner', link: null, workspace: 'other' },
]
const ASKED = [...CANVASES.map(({ id }) => id), 'missing', 'Private', '%20private', "x'--"]

const sign = (value: string, secret = SECRET) =>
  encodeURIComponent(`${value}.${createHmac('sha256', secret).update(value).digest('base64')}`)

describe.skipIf(!rustBinary())('Node and Rust open a canvas to the same people', () => {
  let dir: string
  let pg: PgServer
  let node: Server
  let rust: RustServer
  let env: Record<string, string>
  const people = {} as Record<Person, Client>
  const ids = {} as Record<Person, string>

  /** The role, or the status and body of the refusal. */
  async function ask(port: number, id: string, cookie?: string, method = 'GET', headers = {}) {
    const answer = await send(port, method, `/api/canvases/${id}`, { ...(cookie ? { cookie } : {}), ...headers })
    if (port === rust.port && answer.status === 503) return ASK_NODE
    if (answer.status !== 200) return `${answer.status} ${Buffer.from(answer.body, 'latin1').toString()}`
    return method === 'HEAD' ? '200' : (JSON.parse(answer.body) as { role: string }).role
  }
  /** Rust first: Node may delete or renew the session it reads. */
  async function both(id: string, cookie?: string, method?: string, headers?: Record<string, string>) {
    const fromRust = await ask(rust.port, id, cookie, method, headers)
    return { rust: fromRust, node: await ask(node.port, id, cookie, method, headers) }
  }
  const settled = (id: string, cookie: string, expected: string) =>
    until(async () => {
      const answers = await both(id, cookie)
      return answers.rust === expected && answers.node === expected
    }, `both to answer ${expected} for ${id}`)

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-pg-'))
    cpSync(path.join(inject('templateDir'), 'data', 'pg'), dir, { recursive: true })
    pg = await startPgServer(dir)
    env = { DATABASE_URL: pg.url, BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: 'boss@test.dev' }
    node = await boot(env, undefined, inject('templateDir'))
    for (const name of PEOPLE) {
      people[name] = await new Client(node).signUp(`${name}@test.dev`, name)
      ids[name] = ((await (await people[name].get('/api/me')).json()) as { id: string }).id
    }

    for (const id of ['ws', 'other'])
      await pg.query('insert into workspaces (id, name, owner_id, created_at, updated_at) values ($1, $1, $2, 1, 1)', [
        id,
        ids.owner,
      ])
    const join = (workspace: string, person: Person, role: string) =>
      pg.query(
        'insert into workspace_members (workspace_id, user_id, role, added_by, added_at) values ($1, $2, $3, $4, 1)',
        [workspace, ids[person], role, ids.owner],
      )
    await join('ws', 'member', 'member')
    await join('ws', 'admin', 'admin')
    await join('ws', 'guest', 'guest') // not a role Node knows
    await join('gone', 'member', 'member') // no such workspace
    for (const { id, owner, link, workspace } of CANVASES) {
      await pg.query(
        `insert into canvases (id, name, owner_id, link_access, workspace_id, created_at, updated_at)
         values ($1, $1, $2, $3, $4, 1, 1)`,
        [id, owner === 'owner' ? ids.owner : owner, link, workspace ?? null],
      )
      await pg.query('insert into canvas_members (canvas_id, user_id, added_by, added_at) values ($1, $2, $3, 1)', [
        id,
        ids.invited,
        ids.owner,
      ])
    }
    /* Node reads canvases and members once, when it starts */
    node.stop({ keepData: true })
    node = await boot(env, node.dataDir)
    rust = await startRust(rustExample('access'), { env: { ...env, BETTER_AUTH_URL: node.base } })
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    await pg?.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  describe.each([...PEOPLE, 'nobody'] as const)('%s', (person) => {
    it.each(ASKED)('on %s', async (id) => {
      const answers = await both(id, person === 'nobody' ? undefined : people[person].header())
      expect(answers.rust).toBe(answers.node)
    })
  })

  it('covers every role and every refusal', async () => {
    const seen = new Set<string>()
    for (const person of PEOPLE) for (const id of ASKED) seen.add(await ask(rust.port, id, people[person].header()))
    seen.add(await ask(rust.port, 'private'))
    expect([...seen].map((answer) => answer.slice(0, 7)).sort()).toEqual(
      ['401 {"e', '403 {"e', '404 {"e', 'comment', 'edit', 'view'].sort(),
    )
  })

  describe('reads the session cookie alike', () => {
    const token = () => decodeURIComponent(people.owner.cookies.get(SESSION_COOKIE)!)
    const value = () => token().slice(0, token().lastIndexOf('.'))
    const IN = 'edit'
    const OUT = '401 {"error":"unauthorized"}'
    const cases: Record<string, [() => string, string]> = {
      'as a browser sends it': [() => `${SESSION_COOKIE}=${encodeURIComponent(token())}`, IN],
      'not encoded': [() => `${SESSION_COOKIE}=${token()}`, IN],
      'in quotes': [() => `${SESSION_COOKIE}="${encodeURIComponent(token())}"`, IN],
      'after other cookies': [() => `a=1; alone; b="x;${SESSION_COOKIE}=${token()}`, IN],
      'the first of two': [() => `${SESSION_COOKIE}=${token()}; ${SESSION_COOKIE}=x`, IN],
      'the second of two': [() => `${SESSION_COOKIE}=x; ${SESSION_COOKIE}=${token()}`, OUT],
      'without its signature': [() => `${SESSION_COOKIE}=${value()}`, OUT],
      'with an empty signature': [() => `${SESSION_COOKIE}=${value()}.`, OUT],
      'signed with another secret': [() => `${SESSION_COOKIE}=${sign(value(), 'other')}`, OUT],
      'with one letter changed': [() => `${SESSION_COOKIE}=x${token().slice(1)}`, OUT],
      'with a broken escape': [() => `${SESSION_COOKIE}=%zz${token()}`, OUT],
      'well signed for no session': [() => `${SESSION_COOKIE}=${sign('nobody')}`, OUT],
      'under its https name': [() => `__Secure-${SESSION_COOKIE}=${token()}`, OUT],
      'in capitals': [() => `${SESSION_COOKIE.toUpperCase()}=${token()}`, OUT],
      empty: [() => `${SESSION_COOKIE}=`, OUT],
    }
    it.each(Object.keys(cases))('%s', async (name) => {
      const [cookie, expected] = cases[name]!
      expect(await both('private', cookie())).toEqual({ rust: expected, node: expected })
    })

    it('and takes nothing else for one', async () => {
      const headers = { authorization: `Bearer ${value()}`, 'x-user-id': ids.owner }
      expect(await both('private', undefined, 'GET', headers)).toEqual({ rust: OUT, node: OUT })
    })
  })

  describe('leaves to Node', () => {
    /** a session of the owner's, written as a sign-in would */
    async function session(token: string, endsIn: number, impersonatedBy: string | null = null) {
      await pg.query(
        `insert into session (id, token, user_id, expires_at, impersonated_by) values ($1, $1, $2, $3::timestamp, $4)`,
        [token, ids.owner, new Date(Date.now() + endsIn).toISOString().replace('Z', ''), impersonatedBy],
      )
      return `${SESSION_COOKIE}=${sign(token)}`
    }
    const notRemembered = `better-auth.dont_remember=${sign('true')}`

    it('a session to renew, and not one that will not be', async () => {
      const cookie = await session('old', 5 * DAY)
      expect(await ask(rust.port, 'private', `${cookie}; ${notRemembered}`)).toBe('edit')
      expect(await both('private', `${cookie}; better-auth.dont_remember=true`)).toEqual({
        rust: ASK_NODE,
        node: 'edit',
      })
      expect(await both('private', cookie)).toEqual({ rust: 'edit', node: 'edit' }) // Node has renewed it
    })

    it('an expired one, which Node deletes', async () => {
      const cookie = await session('expired', -1000)
      expect(await both('private', cookie)).toEqual({ rust: ASK_NODE, node: '401 {"error":"unauthorized"}' })
      expect(await pg.query('select id from session where id = $1', ['expired'])).toEqual([])
      expect(await ask(rust.port, 'private', cookie)).toBe('401 {"error":"unauthorized"}')
    })

    it('every method but GET, view-as included', async () => {
      const viewAs = `${await session('view-as', DAY / 96, ids.boss)}; ${notRemembered}`
      expect(await both('private', viewAs)).toEqual({ rust: 'edit', node: 'edit' })
      const refusal = '403 {"error":"viewing as another user — read only"}'
      expect(await both('private', viewAs, 'PATCH')).toEqual({ rust: ASK_NODE, node: refusal })
      expect(await ask(rust.port, 'private', viewAs, 'HEAD')).toBe(ASK_NODE)
    })

    it('a server render', async () => {
      for (const name of ['doop_render_token', '__Secure-doop_render_token'])
        expect(await ask(rust.port, 'private', `${name}=x; ${people.owner.header()}`)).toBe(ASK_NODE)
    })
  })

  it('follows a real "view as", and a ban as Node does', async () => {
    expect((await people.boss.post('/api/auth/admin/impersonate-user', { userId: ids.owner })).status).toBe(200)
    expect(await both('private', people.boss.header())).toEqual({ rust: 'edit', node: 'edit' })
    expect((await people.boss.post('/api/auth/admin/stop-impersonating', {})).status).toBe(200)
    expect((await people.boss.post('/api/auth/admin/ban-user', { userId: ids.guest })).status).toBe(200)
    const signedOut = '401 {"error":"unauthorized"}'
    expect(await both('link-edit', people.guest.header())).toEqual({ rust: signedOut, node: signedOut })
  })

  it('follows a change of rights made on Node', async () => {
    const stranger = people.stranger.header()
    const denied = await ask(node.port, 'private', stranger)
    expect(denied).toMatch(/^403/)
    const owner = people.owner
    for (const link of ['view', 'comment', 'edit'] as const) {
      expect((await owner.patch('/api/canvases/private', { linkAccess: link })).status).toBe(200)
      await settled('private', stranger, link)
    }
    expect((await owner.patch('/api/canvases/private', { linkAccess: 'none' })).status).toBe(200)
    await settled('private', stranger, denied)

    expect((await owner.post('/api/canvases/private/members', { email: 'stranger@test.dev' })).ok).toBe(true)
    await settled('private', stranger, 'edit')
    expect((await owner.delete(`/api/canvases/private/members/${ids.stranger}`)).ok).toBe(true)
    await settled('private', stranger, denied)

    expect((await owner.delete('/api/canvases/link-view')).ok).toBe(true)
    await settled('link-view', stranger, '404 {"error":"not found"}')
    expect((await people.stranger.post('/api/auth/sign-out', {})).status).toBe(200)
    await settled('ownerless', stranger, '401 {"error":"unauthorized"}')
  })

  /* the last two: Node has no database after them */
  it('opens a new connection when the database goes silent on the old ones', async () => {
    const cookie = people.owner.header()
    expect(await ask(rust.port, 'private', cookie)).toBe('edit')
    pg.silence()
    expect(await ask(rust.port, 'private', cookie)).toBe(ASK_NODE)
    /* one wait per connection it had, never more than its five */
    let waits = 1
    while ((await ask(rust.port, 'private', cookie)) === ASK_NODE) expect(++waits).toBeLessThanOrEqual(5)
    for (let again = 0; again < 5; again++) expect(await ask(rust.port, 'private', cookie)).toBe('edit')
  })

  it('leaves everything to Node when the database does not answer', async () => {
    pg.cut()
    await until(async () => (await ask(rust.port, 'private', people.owner.header())) === 'edit', 'a new connection')
    const silent = await startRust(rustExample('access'), {
      env: { ...env, DATABASE_URL: 'postgres://x@127.0.0.1:9/x', BETTER_AUTH_URL: node.base },
    })
    try {
      const asked = Date.now()
      const answer = await send(silent.port, 'GET', '/api/canvases/private', { cookie: people.owner.header() })
      expect(answer.status).toBe(503)
      expect(Date.now() - asked).toBeLessThan(2_000)
    } finally {
      silent.child.kill()
    }
  })
})
