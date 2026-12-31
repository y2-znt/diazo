/*
 * Who may open a canvas, asked to the Node server and to the Rust server in
 * front of it, which reads the session from the same Postgres and the rights
 * from Node (ADR 0017). Both must say the same, and Rust must have written what
 * it says itself: a canvas opened. Every refusal is Node's.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary, send, startMiddle, startRust, writtenBy, type Middle, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

vi.setConfig({ testTimeout: 30_000 })

const binary = rustBinary()
const SECRET = 'parity-secret-parity-secret-parity'
const SESSION_COOKIE = 'better-auth.session_token'
const DAY = 24 * 60 * 60 * 1000
const SIGNED_OUT = 'node: 401 {"error":"unauthorized"}'
const PRIVATE = 'node: 403 {"error":"this canvas is private — ask the owner for access"}'
/** a stand-in's status: Rust left it to Node */
const LEFT = 418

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

describe.skipIf(!binary)('Node and Rust open a canvas to the same people', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let middle: Middle
  let env: Record<string, string>
  const people = {} as Record<Person, Client>
  const ids = {} as Record<Person, string>

  /** The role, or the status and body of the refusal, and who wrote it. */
  async function ask(port: number, id: string, cookie?: string, method = 'GET', headers = {}) {
    const answer = await send(port, method, `/api/canvases/${id}`, { ...(cookie ? { cookie } : {}), ...headers })
    const text = Buffer.from(answer.body, 'latin1').toString()
    const opened = answer.status === 200 && method !== 'HEAD'
    return {
      by: writtenBy(answer),
      said: opened ? (JSON.parse(text) as { role: string }).role : `${answer.status} ${text}`,
    }
  }
  /** What both say, after the name of who wrote it. Rust first: Node may delete
   *  or renew the session it reads. */
  async function both(id: string, cookie?: string, method?: string, headers?: Record<string, string>) {
    const { by, said } = await ask(rust.port, id, cookie, method, headers)
    expect(said).toBe((await ask(node.port, id, cookie, method, headers)).said)
    return `${by}: ${said}`
  }
  const idOf = async (person: Client) => ((await (await person.get('/api/me')).json()) as { id: string }).id
  const done = async (response: Promise<Response>) => {
    const res = await response
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
    return res.json()
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-access-'))
    database = await startDatabase()
    const { pg } = database
    env = {
      DATABASE_URL: pg.url,
      BETTER_AUTH_SECRET: SECRET,
      ADMIN_EMAILS: 'boss@test.dev',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    }
    node = await boot(env, undefined, inject('templateDir'))
    for (const name of PEOPLE) {
      people[name] = await new Client(node).signUp(`${name}@test.dev`, name)
      ids[name] = await idOf(people[name])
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
    env.BETTER_AUTH_URL = node.base
    middle = await startMiddle(() => node.port)
    rust = await startRust(binary as string, { env: { ...env, NODE_SERVER_URL: middle.url } })
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    middle?.close()
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  describe.each([...PEOPLE, 'nobody'] as const)('%s', (person) => {
    it.each(ASKED)('on %s', async (id) => {
      const answer = await both(id, person === 'nobody' ? undefined : people[person].header())
      expect(answer).toMatch(/^(rust: (view|comment|edit)$|node: 40[134] )/)
    })
  })

  it('covers every role and every refusal', async () => {
    const seen = new Set<string>()
    for (const person of PEOPLE) for (const id of ASKED) seen.add(await both(id, people[person].header()))
    seen.add(await both('private'))
    expect([...seen].map((answer) => answer.slice(0, 9)).sort()).toEqual(
      ['node: 401', 'node: 403', 'node: 404', 'rust: comm', 'rust: edit', 'rust: view'].map((it) => it.slice(0, 9)),
    )
  })

  describe('reads the session cookie alike', () => {
    const token = () => decodeURIComponent(people.owner.cookies.get(SESSION_COOKIE)!)
    const value = () => token().slice(0, token().lastIndexOf('.'))
    const IN = 'rust: edit'
    const cases: Record<string, [() => string, string]> = {
      'as a browser sends it': [() => `${SESSION_COOKIE}=${encodeURIComponent(token())}`, IN],
      'not encoded': [() => `${SESSION_COOKIE}=${token()}`, IN],
      'in quotes': [() => `${SESSION_COOKIE}="${encodeURIComponent(token())}"`, IN],
      'after other cookies': [() => `a=1; alone; b="x;${SESSION_COOKIE}=${token()}`, IN],
      'the first of two': [() => `${SESSION_COOKIE}=${token()}; ${SESSION_COOKIE}=x`, IN],
      'the second of two': [() => `${SESSION_COOKIE}=x; ${SESSION_COOKIE}=${token()}`, SIGNED_OUT],
      'without its signature': [() => `${SESSION_COOKIE}=${value()}`, SIGNED_OUT],
      'with an empty signature': [() => `${SESSION_COOKIE}=${value()}.`, SIGNED_OUT],
      'signed with another secret': [() => `${SESSION_COOKIE}=${sign(value(), 'other')}`, SIGNED_OUT],
      'with one letter changed': [
        () => `${SESSION_COOKIE}=${token().startsWith('x') ? 'y' : 'x'}${token().slice(1)}`,
        SIGNED_OUT,
      ],
      'with a broken escape': [() => `${SESSION_COOKIE}=%zz${token()}`, SIGNED_OUT],
      'well signed for no session': [() => `${SESSION_COOKIE}=${sign('nobody')}`, SIGNED_OUT],
      'under its https name': [() => `__Secure-${SESSION_COOKIE}=${token()}`, SIGNED_OUT],
      'in capitals': [() => `${SESSION_COOKIE.toUpperCase()}=${token()}`, SIGNED_OUT],
      empty: [() => `${SESSION_COOKIE}=`, SIGNED_OUT],
    }
    it.each(Object.keys(cases))('%s', async (name) => {
      const [cookie, expected] = cases[name]!
      expect(await both('private', cookie())).toBe(expected)
    })

    it('and takes nothing else for one', async () => {
      const headers = { authorization: `Bearer ${value()}`, 'x-user-id': ids.owner }
      expect(await both('private', undefined, 'GET', headers)).toBe(SIGNED_OUT)
    })
  })

  describe('leaves to Node', () => {
    /** a session of the owner's, written as a sign-in would */
    async function session(token: string, endsIn: number, impersonatedBy: string | null = null) {
      await database.pg.query(
        `insert into session (id, token, user_id, expires_at, impersonated_by) values ($1, $1, $2, $3::timestamp, $4)`,
        [token, ids.owner, new Date(Date.now() + endsIn).toISOString().replace('Z', ''), impersonatedBy],
      )
      return `${SESSION_COOKIE}=${sign(token)}`
    }
    const notRemembered = `better-auth.dont_remember=${sign('true')}`

    it('a session to renew, and not one that will not be', async () => {
      const cookie = await session('old', 5 * DAY)
      expect(await both('private', `${cookie}; ${notRemembered}`)).toBe('rust: edit')
      expect(await both('private', `${cookie}; better-auth.dont_remember=true`)).toBe('node: edit')
      expect(await both('private', cookie)).toBe('rust: edit') // Node has renewed it
    })

    it('an expired one, which Node deletes', async () => {
      const cookie = await session('expired', -1000)
      expect(await both('private', cookie)).toBe(SIGNED_OUT)
      expect(await database.pg.query('select id from session where id = $1', ['expired'])).toEqual([])
    })

    it('every method but GET, view-as included', async () => {
      const viewAs = `${await session('view-as', DAY / 96, ids.boss)}; ${notRemembered}`
      expect(await both('private', viewAs)).toBe('rust: edit')
      const refusal = 'node: 403 {"error":"viewing as another user — read only"}'
      expect(await both('private', viewAs, 'PATCH')).toBe(refusal)
      expect(await both('private', viewAs, 'HEAD')).toBe('node: 403 ')
    })

    it('a server render', async () => {
      for (const name of ['doop_render_token', '__Secure-doop_render_token'])
        expect(await both('private', `${name}=x; ${people.owner.header()}`)).toBe('node: edit')
    })
  })

  it('follows a real "view as", and a ban as Node does', async () => {
    expect((await people.boss.post('/api/auth/admin/impersonate-user', { userId: ids.owner })).status).toBe(200)
    expect(await both('private', people.boss.header())).toBe('rust: edit')
    expect((await people.boss.post('/api/auth/admin/stop-impersonating', {})).status).toBe(200)
    expect(await both('link-edit', people.guest.header())).toBe('rust: edit')
    expect((await people.boss.post('/api/auth/admin/ban-user', { userId: ids.guest })).status).toBe(200)
    expect(await both('link-edit', people.guest.header())).toBe(SIGNED_OUT)
  })

  describe('follows a change of rights at once', () => {
    const asStranger = (id: string) => both(id, people.stranger.header())

    it('the link, an invitation, a canvas deleted', async () => {
      const { owner } = people
      expect(await asStranger('private')).toBe(PRIVATE)
      for (const link of ['view', 'comment', 'edit'] as const) {
        await done(owner.patch('/api/canvases/private', { linkAccess: link }))
        expect(await asStranger('private')).toBe(`rust: ${link}`)
      }
      await done(owner.patch('/api/canvases/private', { linkAccess: 'none' }))
      expect(await asStranger('private')).toBe(PRIVATE)

      await done(owner.post('/api/canvases/private/members', { email: 'stranger@test.dev' }))
      expect(await asStranger('private')).toBe('rust: edit')
      await done(owner.delete(`/api/canvases/private/members/${ids.stranger}`))
      expect(await asStranger('private')).toBe(PRIVATE)

      expect(await asStranger('link-view')).toBe('rust: view')
      await done(owner.delete('/api/canvases/link-view'))
      expect(await asStranger('link-view')).toBe('node: 404 {"error":"not found"}')
    })

    it('a workspace: who joins, who leaves, what is in it', async () => {
      const { owner } = people
      const { id: workspaceId } = (await done(owner.post('/api/workspaces', { name: 'Studio' }))) as { id: string }
      const workspace = `/api/workspaces/${workspaceId}`
      const { id } = (await done(owner.post('/api/canvases', { name: 'shared', workspaceId }))) as { id: string }
      expect(await asStranger(id)).toBe(PRIVATE)
      await done(owner.patch(`/api/canvases/${id}`, { linkAccess: 'view' }))
      expect(await asStranger(id)).toBe('rust: view')
      await done(owner.post(`${workspace}/members`, { email: 'stranger@test.dev' }))
      expect(await asStranger(id)).toBe('rust: edit')
      await done(owner.delete(`${workspace}/members/${ids.stranger}`))
      expect(await asStranger(id)).toBe('rust: view')
      await done(owner.patch(`/api/canvases/${id}`, { linkAccess: 'none' }))
      expect(await asStranger(id)).toBe(PRIVATE)

      await done(owner.post(`${workspace}/members`, { email: 'late@test.dev' }))
      const late = await new Client(node).signUp('late@test.dev', 'late')
      expect(await both(id, late.header())).toBe('rust: edit')
      await done(owner.put(`/api/canvases/${id}/workspace`, { workspaceId: null }))
      expect(await both(id, late.header())).toBe(PRIVATE)
      await done(owner.put(`/api/canvases/${id}/workspace`, { workspaceId }))
      expect(await both(id, late.header())).toBe('rust: edit')
      await done(owner.delete(workspace))
      expect(await both(id, late.header())).toBe(PRIVATE)
    })

    it('while many read, never the rights from before one already confirmed', async () => {
      const CHANGES = 100
      const READS_OF_EACH = 5
      let changes = 0
      let checked = 0
      let changing = false
      let over = false
      const link = () => (changes % 2 ? 'view' : 'none')
      const write = async () => {
        while (changes < CHANGES && !over) {
          changing = true
          changes++
          await done(people.owner.patch('/api/canvases/team', { linkAccess: link() }))
          changing = false
          checked = 0
          while (checked < READS_OF_EACH && !over) await new Promise((resolve) => setTimeout(resolve, 1))
        }
      }
      const read = async () => {
        while (!over) {
          const [seen, settled] = [changes, !changing]
          const { by, said } = await ask(rust.port, 'team', people.stranger.header())
          if (!settled || seen !== changes) continue
          expect(`${by}: ${said}`).toBe(link() === 'view' ? 'rust: view' : PRIVATE)
          checked++
        }
      }
      const readers = [read(), read(), read(), read()]
      await Promise.race([write(), ...readers]).finally(() => (over = true))
      await Promise.all(readers)
      expect(changes).toBe(CHANGES)
    }, 60_000)

    it('a sign-out', async () => {
      const cookie = people.stranger.header()
      expect(await both('link-edit', cookie)).toBe('rust: edit')
      expect((await people.stranger.post('/api/auth/sign-out', {})).status).toBe(200)
      expect(await both('link-edit', cookie)).toBe(SIGNED_OUT)
    })
  })

  describe('without what it needs', () => {
    const opened = async (server: RustServer) =>
      (await send(server.port, 'GET', '/api/canvases/private', { cookie: people.owner.header() })).status

    /* what Rust leaves is counted here, and Node may not answer it either */
    beforeAll(() => void (middle.standsInWith = LEFT))
    afterAll(() => void (middle.standsInWith = undefined))

    it.each<[string, Record<string, string>]>([
      ['no secret', { BETTER_AUTH_SECRET: '' }],
      ['no address', { BETTER_AUTH_URL: '' }],
      ['no database', { DATABASE_URL: '' }],
      ['a database it cannot read the address of', { DATABASE_URL: 'postgres://x@h/d?sslmode=no-verify' }],
      ['a database that does not answer', { DATABASE_URL: 'postgres://x@127.0.0.1:9/x' }],
      ['no file of versions', { CANVAS_VERSIONS_FILE: '' }],
      ['the file of another server', { CANVAS_VERSIONS_FILE: '/dev/null' }],
    ])('%s: it starts, and leaves all of them to Node', async (_name, wrong) => {
      const server = await startRust(binary as string, { env: { ...env, NODE_SERVER_URL: middle.url, ...wrong } })
      try {
        const asked = Date.now()
        expect(await opened(server)).toBe(LEFT)
        expect(Date.now() - asked).toBeLessThan(5_000)
      } finally {
        server.child.kill()
      }
    })

    it.each<[string, Record<string, string>, string, boolean]>([
      ['asks for TLS when PGSSLMODE does', { PGSSLMODE: 'require' }, '', true],
      ['asks for none without PGSSLMODE', {}, '', false],
      ['follows the address before PGSSLMODE', { PGSSLMODE: 'require' }, '?sslmode=disable', false],
    ])('%s', async (_name, ssl, query, expected) => {
      const SSL_REQUEST = 80877103
      const asked: boolean[] = []
      const postgres = createServer((socket) => {
        socket.on('error', () => {})
        socket.once('data', (first) => {
          asked.push(first.readInt32BE(4) === SSL_REQUEST)
          socket.destroy()
        })
      }).listen(0, '127.0.0.1')
      await new Promise((resolve) => postgres.once('listening', resolve))
      const url = `postgres://x@127.0.0.1:${(postgres.address() as AddressInfo).port}/x${query}`
      const server = await startRust(binary as string, {
        env: { ...env, NODE_SERVER_URL: middle.url, DATABASE_URL: url, ...ssl },
      })
      try {
        expect(await opened(server)).toBe(LEFT)
        expect(asked[0]).toBe(expected)
      } finally {
        server.child.kill()
        postgres.close()
      }
    })

    describe('and its log names no one, nor any secret', () => {
      const PASSWORD = 'a-password-in-the-address'
      const secrets = () => {
        const signed = decodeURIComponent(people.owner.cookies.get(SESSION_COOKIE)!)
        const ofVersions = readFileSync(env.CANVAS_VERSIONS_FILE!).subarray(8, 72).toString()
        return [signed.split('.')[0]!, signed.split('.')[1]!, SECRET, PASSWORD, ofVersions, ids.owner, 'owner@test.dev']
      }
      async function logOf(wrong: Record<string, string> = {}) {
        const server = await startRust(binary as string, { env: { ...env, NODE_SERVER_URL: middle.url, ...wrong } })
        try {
          expect(await opened(server)).toBe(LEFT)
          await until(async () => server.log().includes('left to node'), 'its log')
          for (const secret of secrets()) expect(server.log()).not.toContain(secret)
          return server.log()
        } finally {
          server.child.kill()
        }
      }

      it('when the address of the database is mistyped', async () => {
        const url = `postgress://me:${PASSWORD}@127.0.0.1:9/x?sslmode=disable`
        expect(await logOf({ DATABASE_URL: url })).toContain('invalid connection string')
      })

      it('when the database is down', async () => {
        const url = `postgres://me:${PASSWORD}@127.0.0.1:9/x`
        expect(await logOf({ DATABASE_URL: url })).toMatch(/refused/i)
      })

      it('when the database repeats what it was asked', async () => {
        const { pg } = database
        await pg.query('set log_parameter_max_length_on_error = -1')
        await pg.query('alter table session rename to kept_session')
        await pg.query(
          'create view session as select user_id, expires_at, impersonated_by, token || 1 / (length(token) * 0) as token from kept_session',
        )
        try {
          expect(await logOf()).toContain('division by zero')
        } finally {
          await pg.query('drop view session')
          await pg.query('alter table kept_session rename to session')
          await pg.query('reset log_parameter_max_length_on_error')
        }
      })

      it('when Node fails', async () => {
        middle.failsWith = 500
        try {
          expect(await logOf()).toContain('node answered 500')
        } finally {
          middle.failsWith = undefined
        }
      })
    })

    /* the last one: Node has no database after it */
    it('a database gone silent: new connections, one wait for each old one', async () => {
      expect(await opened(rust)).toBe(200)
      database.pg.silence()
      expect(await opened(rust)).toBe(LEFT)
      /* never more than its five */
      let waits = 1
      while ((await opened(rust)) === LEFT) expect(++waits).toBeLessThanOrEqual(5)
      for (let again = 0; again < 5; again++) expect(await opened(rust)).toBe(200)
      database.pg.cut()
      await until(async () => (await opened(rust)) === 200, 'a new connection')
    })
  })
})
