/*
 * DIA-60-2: canvas access decided in Rust from Postgres behind
 * DIAZO_TEST_CANVAS_OWNER=1. Roles, durable access and management must match
 * Node on canvas reads, writes, room joins and room messages, and a change of
 * link, member, workspace or session must count on the next check.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type Server } from './harness.ts'
import {
  differences,
  rustBinary,
  send,
  startMiddle,
  startRust,
  writtenBy,
  type Middle,
  type RustServer,
} from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

vi.setConfig({ testTimeout: 120_000 })

const binary = rustBinary()
const SECRET = 'parity-secret-parity-secret-parity'
const PEOPLE = ['owner', 'invited', 'member', 'admin', 'guest', 'stranger', 'boss'] as const
type Person = (typeof PEOPLE)[number]

const RANK = { view: 0, comment: 1, edit: 2 } as const
type Role = keyof typeof RANK
const allows = (role: Role | null | undefined, need: Role) => !!role && RANK[role] >= RANK[need]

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
const ASKED = [...CANVASES.map(({ id }) => id), 'missing', 'Private']

interface Snapshot {
  read: Role | null
  rights: { role: Role; durable: boolean; manage: boolean } | null
  join: { kind: 'enter'; role: Role; guest: boolean; silent: boolean } | { kind: 'close'; code: number }
  refresh: { kind: 'tell'; role: Role; clearEditing: boolean } | { kind: 'cut' }
  message: 'allow' | 'drop' | 'close'
}

interface Call {
  status: number
  text: string
}

describe.skipIf(!binary)('canvas access is decided in Rust from Postgres', () => {
  let dir: string
  let versionsFile: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let middle: Middle
  let rust: RustServer
  let env: Record<string, string>
  const people = {} as Record<Person, Client>
  const ids = {} as Record<Person, string>

  const secret = () => readFileSync(versionsFile).subarray(8, 72).toString('latin1')

  const settled = (sql: string, params: unknown[]) =>
    until(async () => (await database.pg.query(sql, params)).length > 0, sql)
  const gone = (sql: string, params: unknown[]) =>
    until(async () => (await database.pg.query(sql, params)).length === 0, sql)

  async function idOf(person: Client): Promise<string> {
    return ((await (await person.get('/api/me')).json()) as { id: string }).id
  }

  async function made<T>(response: Promise<Response>): Promise<T> {
    const res = await response
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
    return (await res.json()) as T
  }

  async function call(port: number, method: string, url: string, cookie?: string, body?: unknown): Promise<Call> {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, text: await res.text() }
  }

  /** Every decision Rust makes for the identity the cookie (or no cookie) carries. */
  async function decision(
    canvas: string,
    cookie?: string,
    options: { message?: string; editing?: boolean } = {},
  ): Promise<Snapshot> {
    const query = new URLSearchParams()
    if (options.message) query.set('message', options.message)
    if (options.editing) query.set('editing', '1')
    const suffix = query.toString() ? `?${query}` : ''
    const answer = await send(rust.port, 'GET', `/internal/test/canvases/${canvas}/access${suffix}`, {
      'x-diazo-secret': secret(),
      ...(cookie ? { cookie } : {}),
    })
    expect(answer.status, `${canvas} decision`).toBe(200)
    return JSON.parse(Buffer.from(answer.body, 'latin1').toString()) as Snapshot
  }

  /** The write gates of Node, with bodies that would fail validation after the gate (no writes). */
  async function nodeGates(id: string, cookie?: string) {
    const edit = await call(node.port, 'PATCH', `/api/canvases/${id}`, cookie, {})
    const comment = await call(node.port, 'POST', `/api/canvases/${id}/comments`, cookie, {
      pageId: 'nope',
      x: 1,
      y: 1,
      text: 'x',
    })
    const durable = await call(node.port, 'GET', `/api/canvases/${id}/sync-keys`, cookie)
    return { edit, comment, durable }
  }

  /** What Node's room does when this identity asks to join. */
  function nodeJoin(id: string, cookie?: string): Promise<{ role: Role } | { closed: number }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ws`, {
        headers: cookie ? { Cookie: cookie } : {},
      })
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new Error(`join ${id} timed out`))
      }, 8000)
      ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId: id, clientId: `j-${Math.random()}` })))
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as { type?: string; canvas?: { role: Role } }
        if (msg.type === 'init' && msg.canvas) {
          clearTimeout(timer)
          ws.close()
          resolve({ role: msg.canvas.role })
        }
      })
      ws.on('close', (code) => {
        clearTimeout(timer)
        resolve({ closed: code })
      })
      ws.on('error', () => {})
    })
  }

  interface Visit {
    ws: WebSocket
    messages: Record<string, unknown>[]
    closed?: number
  }

  function openRoom(canvasId: string, cookie: string, clientId: string, port = node.port): Promise<Visit> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
      const visit: Visit = { ws, messages: [] }
      const timer = setTimeout(() => reject(new Error(`room ${canvasId} did not open`)), 8000)
      ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId, clientId })))
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>
        visit.messages.push(msg)
        if (msg.type === 'init') {
          clearTimeout(timer)
          resolve(visit)
        }
      })
      ws.on('close', (code) => {
        visit.closed = code
        clearTimeout(timer)
      })
      ws.on('error', () => {})
    })
  }

  const heard = (visit: Visit, test: (msg: Record<string, unknown>) => boolean) => visit.messages.some(test)

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-test-canvas-access-'))
    versionsFile = path.join(dir, 'versions')
    database = await startDatabase()
    const { pg } = database
    env = {
      DATABASE_URL: pg.url,
      BETTER_AUTH_SECRET: SECRET,
      ADMIN_EMAILS: 'boss@test.dev',
      CANVAS_VERSIONS_FILE: versionsFile,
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
    await join('ws', 'owner', 'owner')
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
    await pg.query(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       values ('private-f1', 'private', 'private:page1', 'One', 0, 0, 100, 100, '<p>x</p>', 1, 1, 'Owner')`,
    )
    await pg.query(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
       values ('private-v1', 'private-f1', 'private', 'a😀b', 1440, 900, 100, 'Owner', 'user')`,
    )
    /* Node reads canvases and workspaces once, when it starts */
    const dataDir = node.dataDir
    node.stop({ keepData: true })
    await node.stopped
    node = await boot(env, dataDir, inject('templateDir'))
    middle = await startMiddle(() => node.port)
    rust = await startRust(binary as string, {
      env: {
        ...env,
        BETTER_AUTH_URL: node.base,
        NODE_SERVER_URL: middle.url,
        DIAZO_TEST_CANVAS_OWNER: '1',
        DIAZO_TEST_CANVAS_LOAD: '1',
      },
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

  describe.each([...PEOPLE, 'nobody'] as const)('%s', (person) => {
    const cookie = () => (person === 'nobody' ? undefined : people[person].header())

    it('reads, writes, joins and hears as Node on the whole matrix', async () => {
      for (const id of ASKED) {
        const label = `${person} on ${id}`
        const headers = cookie() ? { cookie: cookie()! } : {}
        const [fromNode, fromRust] = [
          await send(node.port, 'GET', `/api/canvases/${id}`, headers),
          await send(rust.port, 'GET', `/api/canvases/${id}`, headers),
        ]
        const nodeText = Buffer.from(fromNode.body, 'latin1').toString()
        const nodeRole = fromNode.status === 200 ? (JSON.parse(nodeText) as { role: Role }).role : null
        if (nodeRole) {
          expect(differences(fromNode, fromRust), `GET ${label}`).toEqual(['header:x-powered-by'])
          expect(writtenBy(fromRust), `GET ${label}`).toBe('rust')
        } else {
          expect(differences(fromNode, fromRust), `GET ${label}`).toEqual([])
          expect(writtenBy(fromRust), `GET ${label}`).toBe('node')
        }

        const snap = await decision(id, cookie())
        expect(snap.read, `read ${label}`).toBe(nodeRole)
        if (!nodeRole) expect(snap.rights, `rights ${label}`).toBeNull()

        const gates = await nodeGates(id, cookie())
        expect([200, 401, 403, 404], `edit status ${label}`).toContain(gates.edit.status)
        expect([400, 401, 403, 404], `comment status ${label}`).toContain(gates.comment.status)
        expect([200, 401, 403, 404], `sync keys status ${label}`).toContain(gates.durable.status)
        const editOk = gates.edit.status === 200
        const commentOk = gates.comment.status === 400
        const durableOk = gates.durable.status === 200
        if (editOk) expect(gates.edit.text).toBe('{"ok":true}')
        if (commentOk) expect(JSON.parse(gates.comment.text)).toEqual({ error: 'page not found' })
        expect(snap.rights !== null && allows(snap.rights.role, 'edit'), `edit ${label}`).toBe(editOk)
        expect(snap.rights !== null && allows(snap.rights.role, 'comment'), `comment ${label}`).toBe(commentOk)
        expect(snap.rights?.durable === true, `durable ${label}`).toBe(durableOk)
        expect(snap.rights?.role ?? null, `acting role ${label}`).toBe(snap.read)

        if (id === 'team' || id === 'team-linked') {
          const manage = await call(node.port, 'PUT', `/api/canvases/${id}/workspace`, cookie(), {
            workspaceId: 'ws',
          })
          expect([200, 401, 403, 404], `manage status ${label}`).toContain(manage.status)
          const manageOk = manage.status === 200
          expect(
            snap.rights !== null && snap.rights.manage && allows(snap.rights.role, 'edit'),
            `manage ${label}`,
          ).toBe(manageOk)
        }

        const joined = await nodeJoin(id, cookie())
        if ('closed' in joined) {
          expect(snap.join, `join ${label}`).toEqual({ kind: 'close', code: joined.closed })
          expect(snap.message, `message ${label}`).toBe('close')
          expect(snap.refresh, `refresh ${label}`).toEqual({ kind: 'cut' })
        } else {
          expect(snap.join, `join ${label}`).toEqual({
            kind: 'enter',
            role: joined.role,
            guest: !cookie(),
            silent: !cookie(),
          })
          expect(snap.message, `message ${label}`).toBe(cookie() ? 'allow' : 'drop')
          expect(snap.refresh, `refresh ${label}`).toEqual({
            kind: 'tell',
            role: joined.role,
            clearEditing: false,
          })
        }
      }
    })
  })

  it('refuses the decision route without its secret', async () => {
    for (const headers of [{}, { 'x-diazo-secret': 'wrong' }]) {
      const answer = await send(rust.port, 'GET', '/internal/test/canvases/private/access', headers)
      expect(answer.status).toBe(404)
    }
  })

  it('never asks Node for a role while the trial decides', async () => {
    middle.asked = []
    for (const [url, person, status, by] of [
      ['/api/canvases/private', people.owner, 200, 'rust'],
      ['/api/canvases/private', people.stranger, 403, 'node'],
      ['/api/frames/private-f1/versions', people.owner, 200, 'rust'],
      ['/api/frames/private-f1/versions', people.stranger, 403, 'node'],
      ['/api/canvases/private/guidelines/design.md/history', people.owner, 200, 'rust'],
    ] as const) {
      const answer = await send(rust.port, 'GET', url, { cookie: person.header() })
      expect([answer.status, writtenBy(answer)], url).toEqual([status, by])
      if (by === 'rust') {
        const direct = await send(node.port, 'GET', url, { cookie: person.header() })
        expect(differences(direct, answer), url).toEqual(['header:x-powered-by'])
      }
    }
    expect(middle.asked.filter((url) => /\/role\?/.test(url))).toEqual([])
  })

  it('keeps asking Node for roles when the setting is off', async () => {
    const plain = await startRust(binary as string, {
      env: {
        ...env,
        BETTER_AUTH_URL: node.base,
        NODE_SERVER_URL: middle.url,
        DIAZO_TEST_CANVAS_LOAD: '1',
      },
    })
    try {
      middle.asked = []
      const answer = await send(plain.port, 'GET', '/api/canvases/private', { cookie: people.owner.header() })
      expect([writtenBy(answer), answer.status]).toEqual(['rust', 200])
      expect(middle.asked.some((url) => /\/role\?/.test(url))).toBe(true)
      const snap = await send(plain.port, 'GET', '/internal/test/canvases/private/access', {
        'x-diazo-secret': secret(),
      })
      expect(snap.status).toBe(404)
    } finally {
      plain.child.kill()
    }
  })

  it('a view-as session reads as the person viewed and may only view', async () => {
    const boss = people.boss
    expect((await boss.post('/api/auth/admin/impersonate-user', { userId: ids.owner })).status).toBe(200)
    const cookie = boss.header()
    const [fromNode, fromRust] = [
      await send(node.port, 'GET', '/api/canvases/private', { cookie }),
      await send(rust.port, 'GET', '/api/canvases/private', { cookie }),
    ]
    expect(fromNode.status).toBe(200)
    expect((JSON.parse(Buffer.from(fromNode.body, 'latin1').toString()) as { role: Role }).role).toBe('edit')
    expect(differences(fromNode, fromRust)).toEqual(['header:x-powered-by'])

    const snap = await decision('private', cookie)
    expect(snap.read).toBe('edit')
    expect(snap.rights).toEqual({ role: 'view', durable: true, manage: false })
    expect(snap.join).toEqual({ kind: 'enter', role: 'view', guest: false, silent: true })
    // Node's room announces the real role of the person viewed; Rust decides view.
    expect(await nodeJoin('private', cookie)).toEqual({ role: 'edit' })
    expect(snap.message).toBe('drop')
    expect((await decision('private', cookie, { message: 'editing' })).message).toBe('drop')
    expect((await decision('private', cookie, { message: 'frames:load' })).message).toBe('allow')
    expect((await decision('private', cookie, { editing: true })).refresh).toEqual({
      kind: 'tell',
      role: 'view',
      clearEditing: true,
    })

    const gates = await nodeGates('private', cookie)
    expect(gates.edit.status).toBe(403)
    expect(gates.edit.text).toBe('{"error":"viewing as another user — read only"}')
    expect(gates.comment.status).toBe(403)
    expect(gates.comment.text).toBe('{"error":"viewing as another user — read only"}')
    expect(gates.durable.status).toBe(200)
    const readOnly = '{"error":"viewing as another user — read only"}'
    const minted = await call(node.port, 'POST', '/api/canvases/private/sync-keys', cookie, {})
    expect([minted.status, minted.text]).toEqual([403, readOnly])
    const removed = await call(node.port, 'DELETE', '/api/canvases/private', cookie)
    expect([removed.status, removed.text]).toEqual([403, readOnly])

    expect((await boss.post('/api/auth/admin/stop-impersonating', {})).status).toBe(200)
    expect(await decision('private', boss.header())).toMatchObject({
      read: null,
      rights: null,
      join: { kind: 'close', code: 4403 },
    })
  })

  it('follows a link change and cuts editing while someone is in the room', async () => {
    const id = (await made<{ id: string }>(people.owner.post('/api/canvases', { name: 'visit-link' }))).id
    await settled('select id from canvases where id = $1', [id])
    const stranger = people.stranger.header()
    expect(await decision(id, stranger)).toMatchObject({ read: null, rights: null })

    expect((await people.owner.patch(`/api/canvases/${id}`, { linkAccess: 'edit' })).status).toBe(200)
    await settled('select id from canvases where id = $1 and link_access = $2', [id, 'edit'])
    expect(await decision(id, stranger)).toMatchObject({
      read: 'edit',
      rights: { role: 'edit', durable: false, manage: false },
      join: { kind: 'enter', role: 'edit', guest: false, silent: false },
      message: 'allow',
    })

    const visitor = await openRoom(id, stranger, 'visitor')
    const watcher = await openRoom(id, people.owner.header(), 'watcher')
    visitor.ws.send(JSON.stringify({ type: 'editing', frameId: 'f1' }))
    await until(
      () => heard(watcher, (msg) => msg.type === 'editing' && msg.clientId === 'visitor' && msg.frameId === 'f1'),
      'the visitor editing',
    )

    expect((await people.owner.patch(`/api/canvases/${id}`, { linkAccess: 'view' })).status).toBe(200)
    await settled('select id from canvases where id = $1 and link_access = $2', [id, 'view'])
    await until(() => heard(visitor, (msg) => msg.type === 'role' && msg.role === 'view'), 'the new role')
    await until(
      () => heard(watcher, (msg) => msg.type === 'editing' && msg.clientId === 'visitor' && msg.frameId === null),
      'editing to be cleared',
    )
    expect(await decision(id, stranger)).toMatchObject({
      read: 'view',
      rights: { role: 'view', durable: false, manage: false },
      join: { kind: 'enter', role: 'view', guest: false, silent: false },
      message: 'allow',
      refresh: { kind: 'tell', role: 'view', clearEditing: false },
    })
    expect((await decision(id, stranger, { message: 'editing' })).message).toBe('drop')
    expect((await decision(id, stranger, { message: 'frame:delete' })).message).toBe('drop')
    expect((await decision(id, stranger, { message: 'frames:load' })).message).toBe('allow')
    expect((await decision(id, stranger, { editing: true })).refresh).toEqual({
      kind: 'tell',
      role: 'view',
      clearEditing: true,
    })
    const rustView = await send(rust.port, 'GET', `/api/canvases/${id}`, { cookie: stranger })
    expect([writtenBy(rustView), rustView.status]).toEqual(['rust', 200])
    expect((JSON.parse(Buffer.from(rustView.body, 'latin1').toString()) as { role: Role }).role).toBe('view')

    visitor.ws.send(JSON.stringify({ type: 'editing', frameId: 'f2' }))
    visitor.ws.send(JSON.stringify({ type: 'cursor', x: 1, y: 2 }))
    await until(
      () => heard(watcher, (msg) => msg.type === 'cursor' && msg.clientId === 'visitor' && msg.x === 1),
      'the cursor after the dropped editing',
    )
    expect(heard(watcher, (msg) => msg.type === 'editing' && msg.frameId === 'f2')).toBe(false)

    expect((await people.owner.patch(`/api/canvases/${id}`, { linkAccess: 'none' })).status).toBe(200)
    await settled('select id from canvases where id = $1 and link_access is null', [id])
    await until(() => visitor.closed !== undefined, 'the visitor to be cut')
    expect(visitor.closed).toBe(4403)
    expect(await decision(id, stranger)).toMatchObject({
      read: null,
      rights: null,
      join: { kind: 'close', code: 4403 },
      message: 'close',
      refresh: { kind: 'cut' },
    })
    watcher.ws.close()
  })

  it('refreshes and cuts the native room on access changes without waiting for an edit', async () => {
    const id = (await made<{ id: string }>(people.owner.post('/api/canvases', { name: 'native-revocation' }))).id
    await settled('select id from canvases where id = $1', [id])
    const stranger = people.stranger.header()
    const asOwner = people.owner.header()
    expect((await call(rust.port, 'PATCH', `/api/canvases/${id}`, asOwner, { linkAccess: 'edit' })).status).toBe(200)
    await settled('select id from canvases where id = $1 and link_access = $2', [id, 'edit'])
    const visitor = await openRoom(id, stranger, 'visitor', rust.port)
    const watcher = await openRoom(id, asOwner, 'watcher', rust.port)
    visitor.ws.send(JSON.stringify({ type: 'editing', frameId: 'f1' }))
    await until(
      () => heard(watcher, (msg) => msg.type === 'editing' && msg.clientId === 'visitor' && msg.frameId === 'f1'),
      'the visitor editing',
    )
    /* the link narrows while nobody edits: the room is told and editing cleared */
    expect((await call(rust.port, 'PATCH', `/api/canvases/${id}`, asOwner, { linkAccess: 'view' })).status).toBe(200)
    await until(() => heard(visitor, (msg) => msg.type === 'role' && msg.role === 'view'), 'the new role')
    await until(
      () => heard(watcher, (msg) => msg.type === 'editing' && msg.clientId === 'visitor' && msg.frameId === null),
      'editing to be cleared',
    )
    /* the link closes: the visitor is cut at once */
    expect((await call(rust.port, 'PATCH', `/api/canvases/${id}`, asOwner, { linkAccess: 'none' })).status).toBe(200)
    await until(() => visitor.closed !== undefined, 'the visitor to be cut')
    expect(visitor.closed).toBe(4403)
    /* a canvas member removed while in the room is cut at once */
    expect(
      (await call(rust.port, 'POST', `/api/canvases/${id}/members`, asOwner, { email: 'stranger@test.dev' })).status,
    ).toBe(200)
    await settled('select 1 from canvas_members where canvas_id = $1 and user_id = $2', [id, ids.stranger])
    const member = await openRoom(id, stranger, 'member', rust.port)
    expect((await call(rust.port, 'DELETE', `/api/canvases/${id}/members/${ids.stranger}`, asOwner)).status).toBe(200)
    await until(() => member.closed !== undefined, 'the removed member to be cut')
    expect(member.closed).toBe(4403)
    /* a workspace member removed while in the room is cut at once */
    const workspace = (await made<{ id: string }>(people.owner.post('/api/workspaces', { name: 'Native revocation' })))
      .id
    await settled('select 1 from workspace_members where workspace_id = $1 and user_id = $2', [workspace, ids.owner])
    expect((await people.owner.post(`/api/workspaces/${workspace}/members`, { email: 'stranger@test.dev' })).ok).toBe(
      true,
    )
    await settled('select 1 from workspace_members where workspace_id = $1 and user_id = $2', [workspace, ids.stranger])
    expect(
      (await call(rust.port, 'PUT', `/api/canvases/${id}/workspace`, asOwner, { workspaceId: workspace })).status,
    ).toBe(200)
    await settled('select id from canvases where id = $1 and workspace_id = $2', [id, workspace])
    const viaWorkspace = await openRoom(id, stranger, 'workspace', rust.port)
    expect(
      (await call(rust.port, 'DELETE', `/api/workspaces/${workspace}/members/${ids.stranger}`, asOwner)).status,
    ).toBe(200)
    await until(() => viaWorkspace.closed !== undefined, 'the removed workspace member to be cut')
    expect(viaWorkspace.closed).toBe(4403)
    /* a revoked session closes the room on the next message it sends */
    expect((await call(rust.port, 'PUT', `/api/canvases/${id}/workspace`, asOwner, { workspaceId: null })).status).toBe(
      200,
    )
    await settled('select id from canvases where id = $1 and workspace_id is null', [id])
    expect((await call(rust.port, 'PATCH', `/api/canvases/${id}`, asOwner, { linkAccess: 'edit' })).status).toBe(200)
    await settled('select id from canvases where id = $1 and link_access = $2', [id, 'edit'])
    const leaving = new Client(node)
    await leaving.signUp('native-signout@test.dev', 'Native Signout')
    const signedIn = await openRoom(id, leaving.header(), 'leaving', rust.port)
    expect((await leaving.post('/api/auth/sign-out', {})).status).toBe(200)
    signedIn.ws.send(JSON.stringify({ type: 'cursor', x: 1, y: 1 }))
    await until(() => signedIn.closed !== undefined, 'the signed out visitor to be cut')
    expect(signedIn.closed).toBe(4403)
    watcher.ws.close()
  })

  it('refuses a removed member on the next request', async () => {
    const id = (await made<{ id: string }>(people.owner.post('/api/canvases', { name: 'visit-member' }))).id
    await settled('select id from canvases where id = $1', [id])
    const stranger = people.stranger.header()
    expect((await people.owner.post(`/api/canvases/${id}/members`, { email: 'stranger@test.dev' })).ok).toBe(true)
    await settled('select 1 from canvas_members where canvas_id = $1 and user_id = $2', [id, ids.stranger])
    expect(await decision(id, stranger)).toMatchObject({
      read: 'edit',
      rights: { role: 'edit', durable: true, manage: false },
      join: { kind: 'enter', role: 'edit', guest: false, silent: false },
      message: 'allow',
    })
    const memberGet = await send(rust.port, 'GET', `/api/canvases/${id}`, { cookie: stranger })
    expect([writtenBy(memberGet), memberGet.status]).toEqual(['rust', 200])

    expect((await people.owner.delete(`/api/canvases/${id}/members/${ids.stranger}`)).ok).toBe(true)
    await gone('select 1 from canvas_members where canvas_id = $1 and user_id = $2', [id, ids.stranger])
    expect(await decision(id, stranger)).toMatchObject({
      read: null,
      rights: null,
      join: { kind: 'close', code: 4403 },
      message: 'close',
      refresh: { kind: 'cut' },
    })
    const refused = await send(rust.port, 'GET', `/api/canvases/${id}`, { cookie: stranger })
    expect([writtenBy(refused), refused.status]).toEqual(['node', 403])
  })

  it('follows a workspace change and its members', async () => {
    const workspace = (await made<{ id: string }>(people.owner.post('/api/workspaces', { name: 'Canvas access' }))).id
    await settled('select 1 from workspace_members where workspace_id = $1 and user_id = $2', [workspace, ids.owner])
    const id = (await made<{ id: string }>(people.owner.post('/api/canvases', { name: 'visit-workspace' }))).id
    await settled('select id from canvases where id = $1', [id])
    expect((await people.owner.put(`/api/canvases/${id}/workspace`, { workspaceId: workspace })).ok).toBe(true)
    await settled('select id from canvases where id = $1 and workspace_id = $2', [id, workspace])
    const stranger = people.stranger.header()
    expect(await decision(id, stranger)).toMatchObject({ read: null, rights: null })

    expect((await people.owner.post(`/api/workspaces/${workspace}/members`, { email: 'stranger@test.dev' })).ok).toBe(
      true,
    )
    await settled('select 1 from workspace_members where workspace_id = $1 and user_id = $2', [workspace, ids.stranger])
    expect(await decision(id, stranger)).toMatchObject({
      read: 'edit',
      rights: { role: 'edit', durable: true, manage: false },
      join: { kind: 'enter', role: 'edit', guest: false, silent: false },
      message: 'allow',
    })
    const memberGet = await send(rust.port, 'GET', `/api/canvases/${id}`, { cookie: stranger })
    expect([writtenBy(memberGet), memberGet.status]).toEqual(['rust', 200])

    expect((await people.owner.put(`/api/canvases/${id}/workspace`, { workspaceId: null })).ok).toBe(true)
    await settled('select id from canvases where id = $1 and workspace_id is null', [id])
    expect(await decision(id, stranger)).toMatchObject({ read: null, join: { kind: 'close', code: 4403 } })

    expect((await people.owner.put(`/api/canvases/${id}/workspace`, { workspaceId: workspace })).ok).toBe(true)
    await settled('select id from canvases where id = $1 and workspace_id = $2', [id, workspace])
    expect((await decision(id, stranger)).read).toBe('edit')

    expect((await people.owner.delete(`/api/workspaces/${workspace}/members/${ids.stranger}`)).ok).toBe(true)
    await gone('select 1 from workspace_members where workspace_id = $1 and user_id = $2', [workspace, ids.stranger])
    expect(await decision(id, stranger)).toMatchObject({
      read: null,
      join: { kind: 'close', code: 4403 },
      message: 'close',
      refresh: { kind: 'cut' },
    })
  })

  it('re-checks access after reading a canvas in front of Node', async () => {
    const proxy = await startRust(binary as string, {
      env: {
        ...env,
        BETTER_AUTH_URL: node.base,
        NODE_SERVER_URL: middle.url,
        DIAZO_TEST_CANVAS_OWNER: '1',
      },
    })
    try {
      const id = (await made<{ id: string }>(people.owner.post('/api/canvases', { name: 'recheck' }))).id
      expect((await people.owner.patch(`/api/canvases/${id}`, { linkAccess: 'view' })).status).toBe(200)
      await settled('select id from canvases where id = $1 and link_access = $2', [id, 'view'])
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      // Rust encodes `-` and `_`, which a canvas id may hold.
      const asked = id.replace(/[-_]/g, (sign) => (sign === '-' ? '%2D' : '%5F'))
      const read = new RegExp(`^/internal/canvases/${asked}\\?role=view`)
      middle.asked = []
      middle.holds = [{ match: read, release: gate }]
      const pending = send(proxy.port, 'GET', `/api/canvases/${id}`, { cookie: people.stranger.header() })
      try {
        await until(() => middle.asked.some((url) => read.test(url)), 'the canvas read to reach Node')
        expect((await people.owner.patch(`/api/canvases/${id}`, { linkAccess: 'none' })).status).toBe(200)
        await settled('select id from canvases where id = $1 and link_access is null', [id])
        release()
        const refused = await pending
        expect([refused.status, writtenBy(refused)]).toEqual([403, 'node'])
      } finally {
        release()
        middle.holds = []
      }
      expect(middle.asked.filter((url) => /\/role\?/.test(url))).toEqual([])
    } finally {
      proxy.child.kill()
    }
  })

  it('accepts a valid session Node would only extend', async () => {
    const id = (await made<{ id: string }>(people.owner.post('/api/canvases', { name: 'aged' }))).id
    await settled('select id from canvases where id = $1', [id])
    const remember = people.owner.header()
    try {
      await database.pg.query(
        `update "session" set expires_at = now() + interval '5 days 23 hours' where user_id = $1`,
        [ids.owner],
      )
      expect(await decision(id, remember)).toMatchObject({
        rights: { role: 'edit', durable: true, manage: true },
        join: { kind: 'enter', role: 'edit', guest: false, silent: false },
        message: 'allow',
        refresh: { kind: 'tell', role: 'edit', clearEditing: false },
      })
    } finally {
      await database.pg.query(
        `update "session" set expires_at = now() + interval '6 days 23 hours' where user_id = $1`,
        [ids.owner],
      )
    }
  })

  it('refuses a revoked session on the next request and message', async () => {
    const cookie = people.stranger.header()
    expect((await call(rust.port, 'GET', '/api/canvases/link-edit', cookie)).status).toBe(200)
    expect((await people.stranger.post('/api/auth/sign-out', {})).status).toBe(200)
    const [fromNode, fromRust] = [
      await send(node.port, 'GET', '/api/canvases/link-edit', { cookie }),
      await send(rust.port, 'GET', '/api/canvases/link-edit', { cookie }),
    ]
    expect([fromNode.status, fromRust.status, writtenBy(fromRust)]).toEqual([401, 401, 'node'])
    expect(await decision('link-edit', cookie)).toMatchObject({
      read: null,
      rights: null,
      join: { kind: 'enter', role: 'view', guest: true, silent: true },
      message: 'close',
      refresh: { kind: 'cut' },
    })
    const joined = await nodeJoin('link-edit', cookie)
    expect('role' in joined ? joined.role : joined.closed).toBe('view')
    expect(await decision('private', cookie)).toMatchObject({ join: { kind: 'close', code: 4401 } })
    expect(await nodeJoin('private', cookie)).toEqual({ closed: 4401 })

    await database.pg.query('delete from "session" where user_id = $1', [ids.invited])
    expect(await decision('private', people.invited.header())).toMatchObject({
      read: null,
      rights: null,
      message: 'close',
      refresh: { kind: 'cut' },
    })
  })
})
