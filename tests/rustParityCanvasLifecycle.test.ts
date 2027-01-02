/*
 * DIA-60-7: canvas lifecycle, list and members in Rust under
 * DIAZO_TEST_CANVAS_OWNER=1. The same flow runs against Node and against
 * Rust in front of Node; answers, database rows, rooms and retries agree.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type Server } from './harness.ts'
import { differences, rustBinary, startRust, writtenBy, type Answer, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const SECRET_KEY = 'lifecycle-secret-lifecycle-secret-lifecycle'

function ask(
  port: number,
  method: string,
  url: string,
  cookie: string,
  body?: unknown,
  headers: OutgoingHttpHeaders = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: url,
        headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      },
      (res) => {
        let text = ''
        res.setEncoding('latin1')
        res.on('data', (chunk: string) => (text += chunk))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
      },
    )
    outgoing.on('error', reject)
    outgoing.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

const json = <T = Record<string, unknown>>(answer: Answer) =>
  JSON.parse(Buffer.from(answer.body, 'latin1').toString()) as T

/**
 * Fields holding epoch milliseconds, plus `z` (a frame's stack value, copied
 * from its source createdAt). Never masked: compared with a clock tolerance
 * between the Node and Rust runs, with direct timestamp checks in the flows.
 */
const TIME_KEYS = new Set([
  'createdAt',
  'updatedAt',
  'publishedAt',
  'pinnedAt',
  'savedAt',
  'addedAt',
  'lastAt',
  'created_at',
  'updated_at',
  'published_at',
  'pinned_at',
  'saved_at',
  'added_at',
  'z',
])
const TIME_TOLERANCE_MS = 60_000

function normalize(value: unknown, ids: Map<string, string>): unknown {
  if (typeof value === 'string') {
    let out = value
    for (const [id, label] of ids) out = out.split(id).join(label)
    return out
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item, ids))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = normalize(item, ids)
    }
    return out
  }
  return value
}

function parityDiffs(actual: unknown, expected: unknown, at: string, key: string): string[] {
  if (TIME_KEYS.has(key) && typeof actual === 'number' && typeof expected === 'number') {
    return Math.abs(actual - expected) <= TIME_TOLERANCE_MS ? [] : [`${at}: ${actual} vs ${expected} (clock)`]
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) return [`${at}: length ${actual.length} vs ${expected.length}`]
    return actual.flatMap((item, index) => parityDiffs(item, expected[index], `${at}[${index}]`, ''))
  }
  if (actual && expected && typeof actual === 'object' && typeof expected === 'object') {
    const a = actual as Record<string, unknown>
    const b = expected as Record<string, unknown>
    const keysA = Object.keys(a).sort()
    const keysB = Object.keys(b).sort()
    const diffs: string[] = []
    if (JSON.stringify(keysA) !== JSON.stringify(keysB)) diffs.push(`${at}: keys ${keysA.join()} vs ${keysB.join()}`)
    for (const name of keysA) if (name in b) diffs.push(...parityDiffs(a[name], b[name], `${at}.${name}`, name))
    return diffs
  }
  return Object.is(actual, expected) ? [] : [`${at}: ${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`]
}

function expectParity(actual: unknown, expected: unknown): void {
  expect(parityDiffs(actual, expected, '$', '')).toEqual([])
}

const normalizedText = (text: string, ids: Map<string, string>) => normalize(JSON.parse(text) as unknown, ids)

/** Whether DIA-60-7 moves this route to Rust. */
function lifecycleRoute(method: string, url: string): boolean {
  const path = url.split('?')[0]!
  if (path === '/api/canvases') return method === 'GET' || method === 'POST'
  if (!path.startsWith('/api/canvases/')) return false
  const parts = path.slice('/api/canvases/'.length).split('/')
  if (parts.length === 1) return method === 'PATCH' || method === 'DELETE'
  if (parts.length === 2) {
    const word = parts[1]
    if (word === 'duplicate' || word === 'claim') return method === 'POST'
    if (word === 'publish') return method === 'PUT' || method === 'DELETE'
    if (word === 'thumbnail' || word === 'workspace') return method === 'PUT'
    if (word === 'people') return method === 'GET'
    if (word === 'members') return method === 'GET' || method === 'POST'
    return false
  }
  return parts.length === 3 && parts[1] === 'members' && method === 'DELETE'
}

function openRoom(port: number, cookie: string, canvasId: string, options: Record<string, unknown> = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
  const messages: ({ type: string } & Record<string, unknown>)[] = []
  let resolveClosed!: (code: number) => void
  const closed = new Promise<number>((resolve) => (resolveClosed = resolve))
  ws.on('error', () => {})
  ws.on('message', (data) => messages.push(JSON.parse(String(data)) as { type: string }))
  ws.on('close', (code) => resolveClosed(code))
  ws.on('open', () =>
    ws.send(
      JSON.stringify({
        type: 'join',
        canvasId,
        clientId: options.clientId ?? `t-${Math.random()}`,
        name: 't',
        kind: 'user',
        ...options,
      }),
    ),
  )
  return until(() => messages.some((message) => message.type === 'init'), 'the room to open').then(() => ({
    ws,
    messages,
    closed: Promise.race([
      closed,
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error('room stayed open')), 5_000)),
    ]),
    close: () => ws.close(),
  }))
}

describe.skipIf(!binary)('canvas lifecycle: Node and Rust write the same canvases', () => {
  let dir: string
  let versionsFile: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let rustBase: Server

  const query = <T = Record<string, unknown>>(sql: string, values: unknown[] = []) =>
    database.pg.query<T & Record<string, unknown>>(sql, values)
  const waitFor = (label: string, check: () => Promise<boolean>) => until(check, label, 8000)

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-canvas-lifecycle-'))
    versionsFile = path.join(dir, 'versions')
    database = await startDatabase()
    /* legacy, unowned canvases sit in Node's memory from boot on */
    await query(
      `insert into canvases (id, name, pages, created_at, updated_at)
       values ('legacy-node', 'Legacy node', '[{"id":"legacy-node:p","name":"P"}]'::jsonb, 1, 2),
              ('legacy-rust', 'Legacy rust', '[{"id":"legacy-rust:p","name":"P"}]'::jsonb, 1, 2)`,
    )
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET_KEY,
      CANVAS_VERSIONS_FILE: versionsFile,
      SMTP_HOST: '',
    }
    node = await boot(env, undefined, inject('templateDir'))
    rust = await startRust(binary as string, {
      env: {
        ...env,
        BETTER_AUTH_URL: node.base,
        NODE_SERVER_URL: node.base,
        DIAZO_TEST_CANVAS_OWNER: '1',
      },
    })
    rustBase = { ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` }
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('orders native room updates, checks the sender and filters guests', async () => {
    const owner = await new Client(rustBase).signUp('native-owner@test.dev', 'Native Owner')
    const visitor = await new Client(rustBase).signUp('native-visitor@test.dev', 'Native Visitor')
    const workspace = await (await owner.post('/api/workspaces', { name: 'Native WS' })).json()
    const canvas = await (await owner.post('/api/canvases', { name: 'Native', workspaceId: workspace.id })).json()
    const base = '/api/canvases/' + canvas.id
    expect((await owner.patch(base, { linkAccess: 'edit' })).ok).toBe(true)
    const sockets: WebSocket[] = []
    function connect(cookie: string, clientId: string, extra: Record<string, unknown> = {}, port = rust.port) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { cookie },
        perMessageDeflate: clientId !== 'plain',
      })
      sockets.push(ws)
      const messages: Record<string, unknown>[] = []
      const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)))
      const send = (msg: unknown) => ws.send(JSON.stringify(msg))
      ws.on('message', (data) => messages.push(JSON.parse(String(data))))
      ws.once('open', () => send({ type: 'join', canvasId: canvas.id, clientId, ...extra }))
      const ready = () => until(() => messages[0]?.type === 'init', 'native init', 15000)
      return { ws, send, messages, closed, ready }
    }
    try {
      const missing = connect(owner.header(), 'missing', { canvasId: 'missing-native' })
      expect(await missing.closed).toBe(4404)
      const flood = new WebSocket(`ws://127.0.0.1:${rust.port}/ws`, { headers: { cookie: owner.header() } })
      sockets.push(flood)
      const floodClosed = new Promise<number>((resolve) => flood.once('close', (code) => resolve(code)))
      flood.once('open', () => {
        flood.send(JSON.stringify({ type: 'join', canvasId: 'missing-native', clientId: 'flood' }))
        for (let i = 0; i < 500; i++) flood.send(JSON.stringify({ type: 'cursor', x: i, y: 0 }))
      })
      expect(await floodClosed).toBe(4404)
      const a = connect(owner.header(), 'owner', { deferHtml: true, pageId: 'bad' })
      await a.ready()
      expect(a.ws.extensions).toContain('permessage-deflate')
      expect(a.messages[0]).toMatchObject({
        pageId: canvas.pages[0].id,
        canvas: { role: 'edit' },
        comments: [],
        reviews: [],
        pendingFrames: {},
        presences: [],
      })
      const b = connect(visitor.header(), 'plain')
      await b.ready()
      expect(b.ws.extensions).toBe('')
      expect(b.messages[0]).toMatchObject({ presences: [{ name: 'Native Owner', clientId: 'owner' }] })
      const guest = connect('', 'guest')
      await guest.ready()
      expect(guest.messages[0]).toMatchObject({ canvas: { role: 'view' }, comments: [] })
      for (const field of ['memberIds', 'guidelines', 'skills', 'references'])
        expect(guest.messages[0]!.canvas).not.toHaveProperty(field)
      const send = (type: string, fields: Record<string, unknown>) => b.send({ type, ...fields, clientId: 'fake' })
      send('cursor', { x: 1, y: 2 })
      send('viewport', { viewport: { x: 1, y: 2, zoom: 1, width: 10, height: 10 } })
      send('editing', { frameId: 'f' })
      send('frame:drag', { frameId: 'f', x: 3, y: 4, width: 1, height: 2 })
      send('composition:playhead', { t: 1, pageId: canvas.pages[0].id })
      await until(() => a.messages.some((m) => m.type === 'composition:playhead'), 'peer messages')
      expect(a.messages.filter((m) => m.clientId === 'plain').map((m) => m.type)).toEqual([
        'cursor',
        'viewport',
        'editing',
        'frame:drag',
        'composition:playhead',
      ])
      expect(b.messages.some((m) => m.type === 'cursor')).toBe(false)
      const url = '/internal/rooms/' + canvas.id + '/emit'
      const headers = { 'x-diazo-secret': readFileSync(versionsFile).subarray(8, 72).toString('latin1') }
      const status = { type: 'status', clientId: 'agent:test', status: 'working' }
      expect((await ask(rust.port, 'POST', url, '', status)).status).toBe(404)
      expect((await ask(rust.port, 'POST', url, '', { type: 'role', role: 'edit' }, headers)).status).toBe(400)
      expect((await ask(rust.port, 'POST', url, '', status, headers)).status).toBe(200)
      const frame = await (
        await owner.post(base + '/frames', { name: 'Card', width: 320, height: 300, html: '<p>First</p>' })
      ).json()
      expect((await owner.patch('/api/frames/' + frame.id, { name: 'Updated' })).ok).toBe(true)
      expect(
        (await owner.post(base + '/comments', { pageId: canvas.pages[0].id, x: 3, y: 4, text: 'secret' })).ok,
      ).toBe(true)
      expect((await owner.patch(base, { name: 'Updated' })).ok).toBe(true)
      for (const conn of [a, b, guest]) {
        await until(() => conn.messages.some((m) => m.type === 'canvas:renamed'), 'ordered commits')
        expect(
          conn.messages
            .filter((m) =>
              ['status', 'frame:created', 'frame:updated', 'comment', 'canvas:renamed'].includes(String(m.type)),
            )
            .map((m) => m.type),
        ).toEqual(
          conn === guest
            ? ['frame:created', 'frame:updated', 'canvas:renamed']
            : ['status', 'frame:created', 'frame:updated', 'comment', 'canvas:renamed'],
        )
      }
      expect(
        (
          await owner.put(`/api/workspaces/${workspace.id}/frame-statuses`, {
            statuses: [
              { id: 'todo', name: '  To   do ', color: '#9298A2', category: 'draft' },
              { id: 'review', name: 'Review', color: '#d97706', category: 'review' },
              { id: 'ship', name: 'Shipped', color: '#1F5FFF', category: 'done' },
              { id: 'ok', name: 'Approved', color: '#16a34a', category: 'approved' },
            ],
          })
        ).ok,
      ).toBe(true)
      const frameStatuses = [
        { id: 'todo', name: 'To do', color: '#9298a2', category: 'draft' },
        { id: 'review', name: 'Review', color: '#d97706', category: 'review' },
        { id: 'ok', name: 'Approved', color: '#16a34a', category: 'approved' },
        { id: 'ship', name: 'Shipped', color: '#1f5fff', category: 'done' },
      ]
      for (const conn of [a, b, guest]) {
        await until(() => conn.messages.some((m) => m.type === 'frame-statuses'), 'frame statuses')
        expect(conn.messages.find((m) => m.type === 'frame-statuses')).toEqual({
          type: 'frame-statuses',
          statuses: frameStatuses,
        })
      }
      expect((await (await owner.get(base)).json()).frameStatuses).toEqual(frameStatuses)
      a.send({ type: 'frames:load', frameIds: [frame.id, frame.id] })
      await until(() => a.messages.some((m) => m.type === 'frames:html'), 'frame html')
      expect(a.messages.find((m) => m.type === 'frames:html')).toMatchObject({
        frames: [{ id: frame.id, html: '<p>First</p>' }],
      })
      expect((await owner.patch(base, { linkAccess: 'view' })).ok).toBe(true)
      await until(() => b.messages.some((m) => m.type === 'role' && m.role === 'view'), 'downgrade')
      send('editing', { frameId: 'blocked' })
      send('cursor', { x: 33, y: 2 })
      await until(() => a.messages.some((m) => m.x === 33), 'read-only cursor')
      expect(a.messages.some((m) => m.frameId === 'blocked')).toBe(false)
      expect((await owner.patch(base, { linkAccess: 'none' })).ok).toBe(true)
      expect(await b.closed).toBe(4403)
      expect(await guest.closed).toBe(4403)
      expect(await connect('', 'denied').closed).toBe(4401)
      const me = await (await owner.get('/api/me')).json()
      await query('update "session" set impersonated_by=$1 where user_id=$2', ['admin', me.id])
      const silent = connect(owner.header(), 'silent')
      await silent.ready()
      expect(silent.messages[0]).toMatchObject({ canvas: { role: 'view' } })
      silent.send({ type: 'cursor', x: 91, y: 0 })
      silent.send({ type: 'frames:load', frameIds: [frame.id] })
      await until(() => silent.messages.some((m) => m.type === 'frames:html'), 'silent load')
      expect(a.messages.some((m) => m.clientId === 'silent')).toBe(false)
      await query('update "session" set expires_at=now()-interval \'1 hour\' where user_id=$1', [me.id])
      silent.send({ type: 'frames:load', frameIds: [frame.id] })
      expect(await silent.closed).toBe(4403)
    } finally {
      for (const ws of sockets) ws.terminate()
    }
  }, 90000)

  it('delivers each rename once to 50 native sockets and closes a deleted canvas', async () => {
    const owner = await new Client(rustBase).signUp('native-many@test.dev', 'Many')
    const canvas = await (await owner.post('/api/canvases', { name: 'Fifty' })).json()
    const rooms = await Promise.all(Array.from({ length: 50 }, () => openRoom(rust.port, owner.header(), canvas.id)))
    try {
      const base = '/api/canvases/' + canvas.id
      for (const name of ['One', 'Two']) expect((await owner.patch(base, { name })).ok).toBe(true)
      expect((await ask(rust.port, 'DELETE', base, owner.header())).status).toBe(200)
      for (const room of rooms) {
        expect(await room.closed).toBe(4404)
        expect(room.messages.filter((m) => m.type === 'canvas:renamed').map((m) => m.name)).toEqual(['One', 'Two'])
        expect(room.messages.filter((m) => m.type === 'canvas:deleted')).toHaveLength(1)
      }
    } finally {
      for (const room of rooms) room.close()
    }
  }, 90000)

  it('matches Node for deferred pages, HTML batches, member removal and guest init', async () => {
    const owner = await new Client(node).signUp('native-batches@test.dev', 'Pages')
    const member = await new Client(node).signUp('native-member@test.dev', 'Member')
    const me = await (await member.get('/api/me')).json()
    const canvas = await (await owner.post('/api/canvases', { name: 'Pages' })).json()
    const base = '/api/canvases/' + canvas.id
    const pageId = 'second'
    expect(
      (
        await owner.put(base + '/pages', {
          expectedPages: canvas.pages,
          pages: [...canvas.pages, { id: pageId, name: 'Second' }],
        })
      ).ok,
    ).toBe(true)
    expect((await owner.patch(base, { linkAccess: 'view' })).ok).toBe(true)
    expect((await owner.post(base + '/members', { email: 'native-member@test.dev' })).ok).toBe(true)
    const ids: string[] = []
    for (const name of ['A', 'B']) {
      const frame = await owner.post(base + '/frames', {
        name,
        width: 300,
        height: 200,
        pageId,
        html: '<p>' + name.repeat(510000) + '</p>',
      })
      expect(frame.ok).toBe(true)
      ids.push((await frame.json()).id)
    }
    await waitFor('both Node frames committed', async () => {
      const result = await query('select id from frames where canvas_id=$1', [canvas.id])
      return result.length === 2
    })
    // Compare the same persisted snapshot. New frames in the writing Node
    // process omit approval until hydration restores the nullable column.
    const referenceNode = await boot(
      { DATABASE_URL: database.pg.url, BETTER_AUTH_SECRET: SECRET_KEY, SMTP_HOST: '' },
      undefined,
      inject('templateDir'),
    )
    const compare = async (cookie: string) => {
      const init = async (port: number) => {
        const room = await openRoom(port, cookie, canvas.id, { clientId: 'same', deferHtml: true, pageId: 'missing' })
        try {
          const first = room.messages[0]!
          if (cookie) {
            expect(first).toMatchObject({
              pageId: canvas.pages[0].id,
              canvas: { frames: ids.map((id) => ({ id, html: '', htmlDeferred: true })) },
            })
            room.ws.send(JSON.stringify({ type: 'frames:load', pageId, frameIds: ids }))
            await until(() => room.messages.filter((m) => m.type === 'frames:html').length === 2, 'two batches')
          }
          return {
            canvas: first.canvas,
            selfColor: first.selfColor,
            serverBuild: first.serverBuild,
            comments: first.comments,
            batches: room.messages.filter((m) => m.type === 'frames:html'),
          }
        } finally {
          room.close()
        }
      }
      const actual = await init(rust.port)
      const reference = await init(referenceNode.port)
      expect(actual.canvas).toEqual(reference.canvas)
      expect(actual.selfColor).toEqual(reference.selfColor)
      expect(actual.serverBuild).toEqual(reference.serverBuild)
      expect(actual.comments).toEqual(reference.comments)
      expect(actual.batches).toEqual(reference.batches)
    }
    try {
      await compare(member.header())
      await compare('')
    } finally {
      referenceNode.stop()
      await referenceNode.stopped
    }
    const joined = await openRoom(rust.port, member.header(), canvas.id)
    try {
      expect((await ask(rust.port, 'PATCH', base, owner.header(), { linkAccess: 'none' })).status).toBe(200)
      expect((await ask(rust.port, 'DELETE', base + '/members/' + me.id, owner.header())).status).toBe(200)
      expect(await joined.closed).toBe(4403)
    } finally {
      joined.close()
    }
  }, 90000)

  /** The same flow on one server; every answer normalized, the ids it made. */
  async function lifecycleFlow(server: Server, port: number, tag: string) {
    const steps: { label: string; status: number; body: unknown; by: string; raw?: string; ours: boolean }[] = []
    const ids = new Map<string, string>()
    const clients = {
      owner: new Client(server),
      member: new Client(server),
      teammate: new Client(server),
      admin: new Client(server),
      stranger: new Client(server),
    }
    const emails = Object.fromEntries(
      Object.keys(clients).map((name) => [name, `lc-${name}-${tag}@test.dev`]),
    ) as Record<keyof typeof clients, string>
    const names: Record<keyof typeof clients, string> = {
      owner: 'Owner',
      member: 'Member',
      teammate: 'Teammate',
      admin: 'Admin',
      stranger: 'Stranger',
    }
    const idsOf: Record<string, string> = {}
    for (const role of Object.keys(clients) as (keyof typeof clients)[]) {
      await clients[role].signUp(emails[role], names[role])
      const me = (await (await clients[role].get('/api/me')).json()) as { id: string }
      idsOf[role] = me.id
      ids.set(me.id, `<${role}>`)
      ids.set(emails[role], `<email-${role}>`)
    }
    /* signup makes each account a first canvas; both flows have the same five */
    for (const role of Object.keys(clients) as (keyof typeof clients)[]) {
      const first = await until(
        async () => {
          const rows = await query<{ id: string }>('select id from canvases where owner_id = $1 and name = $2', [
            idsOf[role],
            `${names[role]}'s first canvas`,
          ])
          return rows[0]?.id
        },
        `first canvas of ${role}`,
        8000,
      )
      ids.set(first, `<first-${role}>`)
    }
    const save = async (label: string, answer: Answer, expectStatus?: number) => {
      if (expectStatus !== undefined)
        expect(answer.status, `${label}: ${Buffer.from(answer.body, 'latin1').toString()}`).toBe(expectStatus)
      steps.push({
        label,
        status: answer.status,
        body: normalizedText(answer.body, ids),
        by: writtenBy(answer),
        raw: answer.body,
        ours: false,
      })
      return answer
    }
    const call = async (
      label: string,
      who: keyof typeof clients | 'none',
      method: string,
      url: string,
      body?: unknown,
      expectStatus?: number,
    ) => {
      const cookie = who === 'none' ? '' : clients[who].header()
      const answer = await save(label, await ask(port, method, url, cookie, body), expectStatus)
      steps[steps.length - 1]!.ours = lifecycleRoute(method, url)
      return answer
    }
    const mark = async (answer: Answer, label: string, key = 'id') => {
      const body = json<Record<string, unknown>>(answer)
      const value = body[key] as string
      ids.set(value, `<${label}>`)
      const last = steps[steps.length - 1]
      if (last?.raw) last.body = normalizedText(last.raw, ids)
      return value
    }

    /* Direct checks that updated_at follows Node's contract: only a rename
       moves it, every lifecycle toggle leaves it alone. */
    const stampOf = async (canvasId: string) => {
      const rows = await query<{ updated_at: string }>(
        'select updated_at::text as updated_at from canvases where id = $1',
        [canvasId],
      )
      return rows[0]?.updated_at
    }
    const settledStamp = async (canvasId: string) => {
      let stamp: string | undefined
      await waitFor(`the updated_at of ${canvasId} to settle`, async () => {
        const current = await stampOf(canvasId)
        if (current === undefined) return false
        stamp = current
        /* Rust frame routes now touch the row without refreshing Node memory;
           on the Rust run the committed row is the baseline. */
        if (tag === 'rust') return true
        const answer = await ask(port, 'GET', `/api/canvases/${canvasId}`, clients.owner.header())
        if (answer.status !== 200) return false
        const memory = json<{ updatedAt?: number }>(answer).updatedAt
        return memory !== undefined && String(memory) === current
      })
      return stamp as string
    }
    const columnIs = (canvasId: string, column: string, expected: string | null) => async () => {
      const rows = await query<{ value: string | null }>(
        `select ${column}::text as value from canvases where id = $1`,
        [canvasId],
      )
      return (rows[0]?.value ?? null) === expected
    }
    const publishedIs = (canvasId: string, on: boolean) => async () => {
      const rows = await query<{ value: boolean }>(
        'select (published_at is not null) as value from canvases where id = $1',
        [canvasId],
      )
      return rows[0]?.value === on
    }
    const memberIs = (canvasId: string, userId: string, present: boolean) => async () => {
      const rows = await query('select 1 from canvas_members where canvas_id = $1 and user_id = $2', [canvasId, userId])
      return (rows.length === 1) === present
    }
    const sameStamp = async (
      label: string,
      canvasId: string,
      landed: () => Promise<boolean>,
      action: () => Promise<Answer>,
    ) => {
      const before = await settledStamp(canvasId)
      const answer = await action()
      await waitFor(`${label}: its field lands`, landed)
      expect(await stampOf(canvasId), `${label}: updated_at stays put`).toBe(before)
      return answer
    }
    const movedStamp = async (label: string, canvasId: string, action: () => Promise<Answer>) => {
      const before = await settledStamp(canvasId)
      const answer = await action()
      await waitFor(`${label}: updated_at moves`, async () => {
        const current = await stampOf(canvasId)
        return current !== undefined && current !== before
      })
      expect(await stampOf(canvasId), `${label}: updated_at changed`).not.toBe(before)
      return answer
    }

    const pause = () => new Promise((resolve) => setTimeout(resolve, 4))
    const empty = await call('create default canvas', 'owner', 'POST', '/api/canvases', {}, 200)
    expect(Object.keys(json(empty))).toEqual(['id', 'name', 'ownerId', 'createdAt', 'updatedAt', 'frames', 'pages'])
    const createdBody = json<{ createdAt: number; updatedAt: number }>(empty)
    expect(createdBody.createdAt).toBeGreaterThan(Date.now() - TIME_TOLERANCE_MS)
    expect(createdBody.updatedAt).toBe(createdBody.createdAt)
    const c0 = await mark(empty, 'c0')
    await pause()
    const named = await call('create named canvas', 'owner', 'POST', '/api/canvases', { name: '  Board  ' }, 200)
    const c1 = await mark(named, 'c1')
    await pause()
    expect(json<{ name: string }>(named).name).toBe('  Board  ')
    const odd = await call(
      'create canvas with a list name',
      'owner',
      'POST',
      '/api/canvases',
      { name: ['a', 'b'] },
      200,
    )
    const c2 = await mark(odd, 'c2')
    await pause()
    expect(json<{ name: string }>(odd).name).toBe('a,b')
    await call('create canvas with no session', 'none', 'POST', '/api/canvases', {}, 401)

    const workspace = await call(
      'owner creates a workspace',
      'owner',
      'POST',
      '/api/workspaces',
      { name: 'Studio' },
      200,
    )
    const ws = await mark(workspace, 'ws')
    await call(
      'add teammate to workspace',
      'owner',
      'POST',
      `/api/workspaces/${ws}/members`,
      {
        email: emails.teammate,
      },
      200,
    )
    await call(
      'add admin to workspace',
      'owner',
      'POST',
      `/api/workspaces/${ws}/members`,
      {
        email: emails.admin,
        role: 'admin',
      },
      200,
    )
    const inWs = await call(
      'create canvas in workspace',
      'owner',
      'POST',
      '/api/canvases',
      {
        name: 'In ws',
        workspaceId: ws,
      },
      200,
    )
    const c3 = await mark(inWs, 'c3')
    await pause()
    expect(json<{ workspaceId: string }>(inWs).workspaceId).toBe(ws)
    const emptyWs = await call(
      'empty workspaceId is personal',
      'owner',
      'POST',
      '/api/canvases',
      {
        name: 'Empty ws',
        workspaceId: '',
      },
      200,
    )
    const c3b = await mark(emptyWs, 'c3b')
    expect(json<{ workspaceId?: string }>(emptyWs).workspaceId).toBeUndefined()
    await pause()
    await call('create in unknown workspace', 'owner', 'POST', '/api/canvases', { workspaceId: 'missing' }, 404)
    await call('stranger creates in workspace', 'stranger', 'POST', '/api/canvases', { workspaceId: ws }, 404)

    await call('member lists nothing yet', 'member', 'GET', '/api/canvases', undefined, 200)
    await call('owner lists canvases', 'owner', 'GET', '/api/canvases', undefined, 200)
    await call('list needs a session', 'none', 'GET', '/api/canvases', undefined, 401)

    /* members and people */
    await call('members of private canvas', 'stranger', 'GET', `/api/canvases/${c0}/members`, undefined, 403)
    await call('people of private canvas', 'stranger', 'GET', `/api/canvases/${c0}/people`, undefined, 403)
    const added = await sameStamp('owner invites member', c0, memberIs(c0, idsOf.member!, true), () =>
      call(
        'owner invites member',
        'owner',
        'POST',
        `/api/canvases/${c0}/members`,
        {
          email: emails.member,
        },
        200,
      ),
    )
    expect(Object.keys(json(added))).toEqual(['userId', 'name', 'email', 'owner'])
    await call(
      'inviting again is idempotent',
      'owner',
      'POST',
      `/api/canvases/${c0}/members`,
      {
        email: ` ${emails.member.toUpperCase()} `,
      },
      200,
    )
    await call(
      'owner cannot be invited',
      'owner',
      'POST',
      `/api/canvases/${c0}/members`,
      {
        email: emails.owner,
      },
      400,
    )
    await call(
      'unknown email is refused',
      'owner',
      'POST',
      `/api/canvases/${c0}/members`,
      {
        email: 'nobody@test.dev',
      },
      404,
    )
    await call('blank email is refused', 'owner', 'POST', `/api/canvases/${c0}/members`, { email: '   ' }, 400)
    await call('no email is refused', 'owner', 'POST', `/api/canvases/${c0}/members`, {}, 400)
    await call(
      'member cannot invite',
      'member',
      'POST',
      `/api/canvases/${c0}/members`,
      {
        email: emails.stranger,
      },
      403,
    )
    await call('member sees members', 'member', 'GET', `/api/canvases/${c0}/members`, undefined, 200)
    await call('member sees people', 'member', 'GET', `/api/canvases/${c0}/people`, undefined, 200)
    await call('owner sees people', 'owner', 'GET', `/api/canvases/${c0}/people`, undefined, 200)

    await call('link access is the owner’s', 'member', 'PATCH', `/api/canvases/${c0}`, { linkAccess: 'view' }, 403)
    await call('link access must be a level', 'owner', 'PATCH', `/api/canvases/${c0}`, { linkAccess: 'admin' }, 400)
    await call('link access null is a level error', 'owner', 'PATCH', `/api/canvases/${c0}`, { linkAccess: null }, 400)
    await sameStamp('owner shares the link for viewing', c0, columnIs(c0, 'link_access', 'view'), () =>
      call('owner shares the link for viewing', 'owner', 'PATCH', `/api/canvases/${c0}`, { linkAccess: 'view' }, 200),
    )
    await call('viewer sees members', 'stranger', 'GET', `/api/canvases/${c0}/members`, undefined, 200)
    await call('viewer cannot list people', 'stranger', 'GET', `/api/canvases/${c0}/people`, undefined, 403)
    await sameStamp('owner opens commenting', c0, columnIs(c0, 'link_access', 'comment'), () =>
      call('owner opens commenting', 'owner', 'PATCH', `/api/canvases/${c0}`, { linkAccess: 'comment' }, 200),
    )
    await call('commenter lists people', 'stranger', 'GET', `/api/canvases/${c0}/people`, undefined, 200)
    await sameStamp('owner opens editing', c0, columnIs(c0, 'link_access', 'edit'), () =>
      call('owner opens editing', 'owner', 'PATCH', `/api/canvases/${c0}`, { linkAccess: 'edit' }, 200),
    )
    await movedStamp('editor by link renames', c0, () =>
      call('editor by link renames', 'stranger', 'PATCH', `/api/canvases/${c0}`, { name: 'By link' }, 200),
    )
    await sameStamp('owner closes the link', c0, columnIs(c0, 'link_access', null), () =>
      call('owner closes the link', 'owner', 'PATCH', `/api/canvases/${c0}`, { linkAccess: 'none' }, 200),
    )
    await call('stranger lost access', 'stranger', 'GET', `/api/canvases/${c0}/members`, undefined, 403)
    await call('stranger cannot see the list entry', 'stranger', 'GET', '/api/canvases', undefined, 200)
    await call('member lists the shared canvas', 'member', 'GET', '/api/canvases', undefined, 200)

    /* rename cases */
    await movedStamp('rename trims', c1, () =>
      call('rename trims', 'owner', 'PATCH', `/api/canvases/${c1}`, { name: '  Renamed  ' }, 200),
    )
    await waitFor('the rename timestamp to move', async () => {
      const rows = await query<{ created_at: number; updated_at: number }>(
        'select created_at, updated_at from canvases where id = $1',
        [c1],
      )
      const row = rows[0]
      return row !== undefined && row.updated_at > row.created_at && row.updated_at <= Date.now() + 1000
    })
    await call('blank rename changes nothing', 'owner', 'PATCH', `/api/canvases/${c1}`, { name: '   ' }, 200)
    await call('number rename is ignored', 'owner', 'PATCH', `/api/canvases/${c1}`, { name: 12 }, 200)
    await movedStamp('link and rename together', c1, () =>
      call(
        'link and rename together',
        'owner',
        'PATCH',
        `/api/canvases/${c1}`,
        {
          linkAccess: 'view',
          name: 'Both',
        },
        200,
      ),
    )
    await call('rename a missing canvas', 'owner', 'PATCH', '/api/canvases/missing', { name: 'x' }, 404)
    await call('rename without a session', 'none', 'PATCH', `/api/canvases/${c1}`, { name: 'x' }, 401)

    /* workspace moves */
    await call(
      'member cannot move the canvas',
      'member',
      'PUT',
      `/api/canvases/${c0}/workspace`,
      {
        workspaceId: ws,
      },
      403,
    )
    await call('workspaceId is required', 'owner', 'PUT', `/api/canvases/${c0}/workspace`, {}, 400)
    await call(
      'workspaceId is a string or null',
      'owner',
      'PUT',
      `/api/canvases/${c0}/workspace`,
      {
        workspaceId: 12,
      },
      400,
    )
    await call(
      'move into unknown workspace',
      'owner',
      'PUT',
      `/api/canvases/${c0}/workspace`,
      {
        workspaceId: 'missing',
      },
      404,
    )
    await sameStamp('owner moves the canvas into the workspace', c0, columnIs(c0, 'workspace_id', ws), () =>
      call(
        'owner moves the canvas into the workspace',
        'owner',
        'PUT',
        `/api/canvases/${c0}/workspace`,
        {
          workspaceId: ws,
        },
        200,
      ),
    )
    await call(
      'teammate sees the workspace canvas’s members',
      'teammate',
      'GET',
      `/api/canvases/${c0}/members`,
      undefined,
      200,
    )
    await call('teammate lists people', 'teammate', 'GET', `/api/canvases/${c0}/people`, undefined, 200)
    await call('teammate’s list has the workspace canvas', 'teammate', 'GET', '/api/canvases', undefined, 200)
    await call(
      'moving into the same workspace is a no-op',
      'admin',
      'PUT',
      `/api/canvases/${c0}/workspace`,
      {
        workspaceId: ws,
      },
      200,
    )
    await sameStamp('workspace admin moves c3 out', c3, columnIs(c3, 'workspace_id', null), () =>
      call(
        'workspace admin moves c3 out',
        'admin',
        'PUT',
        `/api/canvases/${c3}/workspace`,
        {
          workspaceId: null,
        },
        200,
      ),
    )
    await call(
      'admin lost c3 with the move',
      'admin',
      'PUT',
      `/api/canvases/${c3}/workspace`,
      {
        workspaceId: ws,
      },
      403,
    )
    await sameStamp('owner moves c3 back in', c3, columnIs(c3, 'workspace_id', ws), () =>
      call(
        'owner moves c3 back in',
        'owner',
        'PUT',
        `/api/canvases/${c3}/workspace`,
        {
          workspaceId: ws,
        },
        200,
      ),
    )
    await call(
      'admin cannot move c3 into another workspace',
      'admin',
      'PUT',
      `/api/canvases/${c3}/workspace`,
      {
        workspaceId: 'missing',
      },
      403,
    )
    await call(
      'stranger cannot move anything',
      'stranger',
      'PUT',
      `/api/canvases/${c3}/workspace`,
      {
        workspaceId: null,
      },
      403,
    )

    /* frames for thumbnail checks: Node still writes them in this trial */
    const frame = await call(
      'owner adds a frame',
      'owner',
      'POST',
      `/api/canvases/${c0}/frames`,
      {
        name: 'Cover',
        html: '<p>cover</p>',
      },
      200,
    )
    const f0 = await mark(frame, 'f0')
    await waitFor('the frame row to land', async () => {
      const rows = await query('select 1 from frames where id = $1', [f0])
      return rows.length === 1
    })

    /* thumbnail */
    await call('thumbnail needs a frameId', 'owner', 'PUT', `/api/canvases/${c0}/thumbnail`, {}, 400)
    await call('thumbnail frameId type', 'owner', 'PUT', `/api/canvases/${c0}/thumbnail`, { frameId: 3 }, 400)
    await call(
      'thumbnail frame must exist',
      'owner',
      'PUT',
      `/api/canvases/${c0}/thumbnail`,
      {
        frameId: 'nope',
      },
      404,
    )
    await call(
      'viewer cannot set the thumbnail',
      'stranger',
      'PUT',
      `/api/canvases/${c0}/thumbnail`,
      {
        frameId: f0,
      },
      403,
    )
    const thumb = await sameStamp('owner sets the thumbnail', c0, columnIs(c0, 'thumbnail_frame_id', f0), () =>
      call(
        'owner sets the thumbnail',
        'owner',
        'PUT',
        `/api/canvases/${c0}/thumbnail`,
        {
          frameId: f0,
        },
        200,
      ),
    )
    expect(json(thumb)).toEqual({ thumbnailFrameId: f0 })
    await sameStamp('owner resets the thumbnail', c0, columnIs(c0, 'thumbnail_frame_id', null), () =>
      call(
        'owner resets the thumbnail',
        'owner',
        'PUT',
        `/api/canvases/${c0}/thumbnail`,
        {
          frameId: null,
        },
        200,
      ),
    )

    /* publish */
    const fresh = await call('a fresh canvas', 'owner', 'POST', '/api/canvases', { name: 'Gallery' }, 200)
    const c4 = await mark(fresh, 'c4')
    await pause()
    await call('publish needs a frame', 'owner', 'PUT', `/api/canvases/${c4}/publish`, { category: 'website' }, 400)
    const frame4 = await call(
      'a frame to publish',
      'owner',
      'POST',
      `/api/canvases/${c4}/frames`,
      {
        name: 'Shot',
        html: '<p>shot</p>',
      },
      200,
    )
    await mark(frame4, 'f4')
    await call(
      'publish needs edit access',
      'stranger',
      'PUT',
      `/api/canvases/${c4}/publish`,
      {
        category: 'website',
      },
      403,
    )
    await call('publish is the owner’s alone', 'owner', 'PATCH', `/api/canvases/${c4}`, { linkAccess: 'edit' }, 200)
    await call(
      'editor by link cannot publish',
      'stranger',
      'PUT',
      `/api/canvases/${c4}/publish`,
      {
        category: 'website',
      },
      403,
    )
    await call('category must be a shelf', 'owner', 'PUT', `/api/canvases/${c4}/publish`, { category: 'nope' }, 400)
    await call(
      'description must be text',
      'owner',
      'PUT',
      `/api/canvases/${c4}/publish`,
      {
        category: 'website',
        description: 5,
      },
      400,
    )
    await call(
      'description is capped',
      'owner',
      'PUT',
      `/api/canvases/${c4}/publish`,
      {
        category: 'website',
        description: 'x'.repeat(281),
      },
      400,
    )
    const published = await sameStamp(
      'owner publishes',
      c4,
      async () => (await publishedIs(c4, true)()) && (await columnIs(c4, 'category', 'website')()),
      () =>
        call(
          'owner publishes',
          'owner',
          'PUT',
          `/api/canvases/${c4}/publish`,
          {
            category: 'website',
            description: '  Hello  ',
          },
          200,
        ),
    )
    expect(Object.keys(json(published))).toEqual(['publishedAt', 'description', 'category'])
    expect(json(published)).toMatchObject({ description: 'Hello', category: 'website' })
    const publishedAt = json<{ publishedAt: number }>(published).publishedAt
    expect(publishedAt).toBeGreaterThan(Date.now() - TIME_TOLERANCE_MS)
    const republished = await sameStamp(
      'publishing again keeps the date, drops the blurb',
      c4,
      async () => (await columnIs(c4, 'category', 'app')()) && (await columnIs(c4, 'description', null)()),
      () =>
        call(
          'publishing again keeps the date, drops the blurb',
          'owner',
          'PUT',
          `/api/canvases/${c4}/publish`,
          {
            category: 'app',
            description: '',
          },
          200,
        ),
    )
    expect(json<{ publishedAt: number }>(republished).publishedAt).toBe(publishedAt)
    await sameStamp('republish only changes the shelf', c4, columnIs(c4, 'category', 'dashboard'), () =>
      call(
        'republish only changes the shelf',
        'owner',
        'PUT',
        `/api/canvases/${c4}/publish`,
        {
          category: 'dashboard',
        },
        200,
      ),
    )
    await call('editor by link cannot unpublish', 'stranger', 'DELETE', `/api/canvases/${c4}/publish`, undefined, 403)
    await sameStamp(
      'owner unpublishes',
      c4,
      async () => !(await publishedIs(c4, true)()) && (await columnIs(c4, 'category', null)()),
      () => call('owner unpublishes', 'owner', 'DELETE', `/api/canvases/${c4}/publish`, undefined, 200),
    )
    await call('unpublishing again is fine', 'owner', 'DELETE', `/api/canvases/${c4}/publish`, undefined, 200)
    await call('publish without a session', 'none', 'PUT', `/api/canvases/${c4}/publish`, { category: 'app' }, 401)

    /* one member leaves on their own, the owner removes the other */
    await sameStamp('member leaves', c0, memberIs(c0, idsOf.member!, false), () =>
      call('member leaves', 'member', 'DELETE', `/api/canvases/${c0}/members/${idsOf.member}`, undefined, 200),
    )
    await call(
      'after leaving the canvas is private again',
      'member',
      'DELETE',
      `/api/canvases/${c0}/members/${idsOf.member}`,
      undefined,
      403,
    )
    await call(
      'non-owner cannot remove someone else',
      'member',
      'DELETE',
      `/api/canvases/${c0}/members/${idsOf.owner}`,
      undefined,
      403,
    )
    await sameStamp('owner re-invites', c0, memberIs(c0, idsOf.member!, true), () =>
      call('owner re-invites', 'owner', 'POST', `/api/canvases/${c0}/members`, { email: emails.member }, 200),
    )
    await call(
      'a member cannot remove a third person',
      'member',
      'DELETE',
      `/api/canvases/${c0}/members/${idsOf.stranger}`,
      undefined,
      403,
    )

    /* rows left in Postgres, normalized */
    const canvasRows = await query(
      `select id, name, pages::text as pages, guides::text as guides, token_themes::text as token_themes,
              owner_id, link_access, published_at, description, category, copy_count, workspace_id,
              thumbnail_frame_id, created_at, updated_at
       from canvases where id = any($1) order by created_at, id`,
      [[c0, c1, c2, c3, c3b, c4]],
    )
    const members = await query(
      'select canvas_id, user_id, added_by, added_at from canvas_members where canvas_id = any($1) order by canvas_id, added_at, user_id',
      [[c0, c1, c2, c3, c4]],
    )
    return {
      steps,
      ids,
      raw: { c0, c1, c2, c3, c4, ws, idsOf, emails },
      rows: normalize({ canvasRows, members }, ids),
    }
  }

  it(
    'gives every lifecycle route the same answer and rows as Node, and writes them with Rust',
    { timeout: 60_000 },
    async () => {
      const byNode = await lifecycleFlow(node, node.port, 'node')
      const byRust = await lifecycleFlow(rustBase, rust.port, 'rust')
      expectParity(
        byRust.steps.map(({ by: _by, raw: _raw, ours: _ours, ...step }) => step),
        byNode.steps.map(({ by: _by, raw: _raw, ours: _ours, ...step }) => step),
      )
      const ours = byRust.steps.filter((step) => step.ours)
      expect(ours.length).toBeGreaterThan(40)
      expect(ours.every((step) => step.by === 'rust')).toBe(true)
      expect(byNode.steps.filter((step) => step.ours).every((step) => step.by === 'node')).toBe(true)
      expectParity(byRust.rows, byNode.rows)
    },
  )

  it('answers the same bytes and headers on reads as Node, 304 included', async () => {
    const owner = new Client(rustBase)
    await owner.signUp('read-parity@test.dev', 'Read Parity')
    /* the signup canvas lands in Postgres asynchronously on Node */
    await until(async () => {
      const me = (await (await owner.get('/api/me')).json()) as { id: string }
      const rows = await query('select 1 from canvases where owner_id = $1', [me.id])
      return rows.length === 1
    }, 'the signup canvas')
    const created = await owner.post('/api/canvases', { name: 'Same canvas' })
    const canvas = (await created.json()) as { id: string; pages: { id: string }[] }
    for (const url of ['/api/canvases', `/api/canvases/${canvas.id}/members`, `/api/canvases/${canvas.id}/people`]) {
      const [fromNode, fromRust] = await Promise.all([
        ask(node.port, 'GET', url, owner.header()),
        ask(rust.port, 'GET', url, owner.header()),
      ])
      expect(writtenBy(fromRust)).toBe('rust')
      expect(differences(fromNode, fromRust), url).toEqual(['header:x-powered-by'])
      const tag = fromRust.headers.etag as string
      expect(tag).toBeTruthy()
      const [freshNode, freshRust] = await Promise.all([
        ask(node.port, 'GET', url, owner.header(), undefined, { 'if-none-match': tag }),
        ask(rust.port, 'GET', url, owner.header(), undefined, { 'if-none-match': tag }),
      ])
      expect([freshNode.status, freshNode.body], url).toEqual([304, ''])
      expect([freshRust.status, freshRust.body], url).toEqual([304, ''])
    }
    const errorNode = await ask(node.port, 'GET', `/api/canvases/${canvas.id}/people`, '')
    const errorRust = await ask(rust.port, 'GET', `/api/canvases/${canvas.id}/people`, '')
    expect(differences(errorNode, errorRust)).toEqual(['header:x-powered-by'])
  })

  it('claims a legacy canvas the way Node does, and refuses a second claim', async () => {
    const nodeOwner = new Client(node)
    const rustOwner = new Client(rustBase)
    await nodeOwner.signUp('legacy-owner-node@test.dev', 'Legacy Node')
    await rustOwner.signUp('legacy-owner-rust@test.dev', 'Legacy Rust')
    const claimedNode = await ask(node.port, 'POST', '/api/canvases/legacy-node/claim', nodeOwner.header())
    const claimedRust = await ask(rust.port, 'POST', '/api/canvases/legacy-rust/claim', rustOwner.header())
    expect(claimedRust.status).toBe(claimedNode.status)
    expect(writtenBy(claimedRust)).toBe('rust')
    expect(JSON.parse(claimedRust.body)).toEqual(JSON.parse(claimedNode.body))
    const rows = await query('select id, owner_id from canvases where id = any($1) order by id', [
      ['legacy-node', 'legacy-rust'],
    ])
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => typeof row.owner_id === 'string' && row.owner_id.length > 0)).toBe(true)
    const againNode = await ask(node.port, 'POST', '/api/canvases/legacy-node/claim', nodeOwner.header())
    const againRust = await ask(rust.port, 'POST', '/api/canvases/legacy-rust/claim', rustOwner.header())
    expect([againRust.status, againRust.body]).toEqual([againNode.status, againNode.body])
    const missingNode = await ask(node.port, 'POST', '/api/canvases/no-such/claim', nodeOwner.header())
    const missingRust = await ask(rust.port, 'POST', '/api/canvases/no-such/claim', rustOwner.header())
    expect([missingRust.status, missingRust.body]).toEqual([missingNode.status, missingNode.body])
    const anonRust = await ask(rust.port, 'POST', '/api/canvases/legacy-rust/claim', '')
    expect(anonRust.status).toBe(401)
  })

  it('tells Node’s memory and rooms about access changes at once', async () => {
    const owner = new Client(rustBase)
    const visitor = new Client(rustBase)
    await owner.signUp('room-owner@test.dev', 'Room Owner')
    await visitor.signUp('room-visitor@test.dev', 'Room Visitor')
    const created = await owner.post('/api/canvases', { name: 'Roomy' })
    const canvas = (await created.json()) as { id: string }
    /* Rust created it: Node knows it through the event and can hold its room */
    expect((await ask(node.port, 'GET', `/api/canvases/${canvas.id}`, visitor.header())).status).toBe(403)
    expect((await owner.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'edit' })).status).toBe(200)
    const room = await openRoom(node.port, visitor.header(), canvas.id)
    try {
      expect((await ask(node.port, 'GET', `/api/canvases/${canvas.id}`, visitor.header())).status).toBe(200)
      /* the link narrows: the open room is told its new role at once */
      expect((await owner.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'view' })).status).toBe(200)
      await until(() => room.messages.some((m) => m.type === 'role' && m.role === 'view'), 'role view')
      expect((await visitor.patch(`/api/canvases/${canvas.id}`, { name: 'Nope' })).status).toBe(403)
      expect(
        (await ask(node.port, 'PATCH', `/api/canvases/${canvas.id}`, visitor.header(), { name: 'Nope' })).status,
      ).toBe(403)
      /* the visitor becomes a member: the room hears edit */
      expect((await owner.post(`/api/canvases/${canvas.id}/members`, { email: 'room-visitor@test.dev' })).status).toBe(
        200,
      )
      await until(() => room.messages.some((m) => m.type === 'role' && m.role === 'edit'), 'role edit')
      expect((await visitor.patch(`/api/canvases/${canvas.id}`, { name: 'Member name' })).status).toBe(200)
      /* removing the member while the link is private cuts the room */
      expect((await owner.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'none' })).status).toBe(200)
      const visitorId = ((await (await visitor.get('/api/me')).json()) as { id: string }).id
      expect((await owner.delete(`/api/canvases/${canvas.id}/members/${visitorId}`)).status).toBe(200)
      expect(await room.closed).toBe(4403)
      expect((await ask(rust.port, 'GET', `/api/canvases/${canvas.id}`, visitor.header())).status).toBe(403)
    } finally {
      room.close()
    }
    /* a workspace move is an access change too: its member gets the room, and
       moving the canvas back to personal space cuts it at once */
    const workspace = (await (await owner.post('/api/workspaces', { name: 'Room WS' })).json()) as { id: string }
    expect(
      (await owner.post(`/api/workspaces/${workspace.id}/members`, { email: 'room-visitor@test.dev' })).status,
    ).toBe(200)
    expect((await ask(rust.port, 'GET', `/api/canvases/${canvas.id}/members`, visitor.header())).status).toBe(403)
    expect((await owner.put(`/api/canvases/${canvas.id}/workspace`, { workspaceId: workspace.id })).status).toBe(200)
    expect((await ask(rust.port, 'GET', `/api/canvases/${canvas.id}/members`, visitor.header())).status).toBe(200)
    expect((await ask(node.port, 'GET', `/api/canvases/${canvas.id}`, visitor.header())).status).toBe(200)
    const wsRoom = await openRoom(node.port, visitor.header(), canvas.id)
    try {
      expect((await owner.put(`/api/canvases/${canvas.id}/workspace`, { workspaceId: null })).status).toBe(200)
      expect(await wsRoom.closed).toBe(4403)
      expect((await ask(rust.port, 'GET', `/api/canvases/${canvas.id}/members`, visitor.header())).status).toBe(403)
      expect((await ask(node.port, 'GET', `/api/canvases/${canvas.id}`, visitor.header())).status).toBe(403)
    } finally {
      wsRoom.close()
    }
  })

  it('purges the canvas tables of an account, idempotently', { timeout: 30_000 }, async () => {
    const secret = readFileSync(versionsFile).subarray(8, 72).toString('latin1')
    const owner = new Client(rustBase)
    const other = new Client(rustBase)
    await owner.signUp('purge-owner@test.dev', 'Purge Owner')
    await other.signUp('purge-other@test.dev', 'Purge Other')
    const me = (await (await owner.get('/api/me')).json()) as { id: string }
    const privateCanvas = (await (await owner.post('/api/canvases', { name: 'Private' })).json()) as { id: string }
    const shared = (await (await owner.post('/api/canvases', { name: 'Shared' })).json()) as { id: string }
    expect((await owner.post(`/api/canvases/${shared.id}/members`, { email: 'purge-other@test.dev' })).status).toBe(200)
    const frameAnswer = await ask(node.port, 'POST', `/api/canvases/${privateCanvas.id}/frames`, owner.header(), {
      name: 'F',
      html: '<p>x</p>',
    })
    expect(frameAnswer.status).toBe(200)
    const frame = json<{ id: string }>(frameAnswer)
    await owner.put(`/api/canvases/${privateCanvas.id}/guidelines/guide`, { markdown: '# Guide' })
    await owner.put(`/api/canvases/${privateCanvas.id}/skills/skill`, { description: 'd', markdown: '# Skill' })
    await owner.post(`/api/canvases/${privateCanvas.id}/tokens`, { name: '--ink', type: 'color', value: '#111' })
    await owner.post(`/api/canvases/${privateCanvas.id}/references`, { frameId: frame.id })
    await owner.put(`/api/canvases/${privateCanvas.id}/guides/g1`, {
      pageId: `${privateCanvas.id}:page1`,
      axis: 'v',
      at: 10,
    })
    await query(
      `insert into comments (id, canvas_id, snippet, from_name, text, at) values ('purge-comment', $1, '', 'A', 'hi', 1)`,
      [privateCanvas.id],
    )
    await query(
      `insert into scene_media (id, canvas_id, page_id, asset_id, kind, trim_in, cuts, created_at, updated_at)
       values ('purge-media', $1, $1 || ':page1', 'asset', 'video', 0, '[]'::jsonb, 1, 1)`,
      [privateCanvas.id],
    )
    await waitFor('the fixture rows to land', async () => {
      const rows = await query('select 1 from comments where id = $1', ['purge-comment'])
      const frames = await query('select 1 from frames where id = $1', [frame.id])
      const refs = await query('select 1 from memory_references where canvas_id = $1', [privateCanvas.id])
      const tokens = await query('select 1 from design_tokens where canvas_id = $1', [privateCanvas.id])
      return rows.length === 1 && frames.length === 1 && refs.length === 1 && tokens.length === 1
    })
    const purge = () =>
      ask(rust.port, 'POST', `/internal/canvas-owner/purge-user/${me.id}`, '', {}, { 'x-diazo-secret': secret })
    const refused = await ask(rust.port, 'POST', `/internal/canvas-owner/purge-user/${me.id}`, '', {})
    expect(refused.status).toBe(404)
    const first = await purge()
    expect(first.status).toBe(200)
    expect(JSON.parse(first.body)).toEqual({ ok: true })
    for (const table of [
      'canvases',
      'frames',
      'frame_versions',
      'design_tokens',
      'guidelines',
      'guideline_versions',
      'comments',
      'canvas_members',
      'scene_media',
      'components',
    ]) {
      const column = table === 'canvases' ? 'id' : table === 'canvas_members' ? 'canvas_id' : 'canvas_id'
      const rows = await query(`select 1 from ${table} where ${column} = $1`, [privateCanvas.id])
      expect(rows, table).toEqual([])
    }
    const refs = await query('select 1 from asset_refs where frame_id = $1', [frame.id])
    expect(refs).toEqual([])
    expect(await query('select 1 from canvases where id = $1', [shared.id])).toHaveLength(1)
    expect(
      await query('select 1 from canvas_members where canvas_id = $1 and user_id = $2', [shared.id, me.id]),
    ).toEqual([])
    const second = await purge()
    expect(second.status).toBe(200)
    /* the other member did not become private */
    expect((await other.get(`/api/canvases/${shared.id}`)).status).toBe(200)
  })

  /** A source canvas full of everything a copy must carry, then two copies. */
  async function duplicateFlow(server: Server, port: number, tag: string) {
    const steps: { label: string; status: number; body: unknown; by: string; raw?: string; ours: boolean }[] = []
    const ids = new Map<string, string>()
    const owner = new Client(server)
    const other = new Client(server)
    const stranger = new Client(server)
    await owner.signUp(`dup-owner-${tag}@test.dev`, 'Dup Owner')
    await other.signUp(`dup-other-${tag}@test.dev`, 'Dup Other')
    await stranger.signUp(`dup-stranger-${tag}@test.dev`, 'Dup Stranger')
    for (const [role, client] of [
      ['owner', owner],
      ['other', other],
      ['stranger', stranger],
    ] as const) {
      const me = (await (await client.get('/api/me')).json()) as { id: string }
      ids.set(me.id, `<${role}>`)
      ids.set(`dup-${role}-${tag}@test.dev`, `<email-${role}>`)
    }
    const raw: Record<string, string> = {}
    const save = async (label: string, answer: Answer, expectStatus: number, method: string, url: string) => {
      expect(answer.status, `${label}: ${Buffer.from(answer.body, 'latin1').toString()}`).toBe(expectStatus)
      steps.push({
        label,
        status: answer.status,
        body: normalizedText(answer.body, ids),
        by: writtenBy(answer),
        raw: answer.body,
        ours: lifecycleRoute(method, url),
      })
      return answer
    }
    const call = async (
      label: string,
      who: Client | 'none',
      method: string,
      url: string,
      body?: unknown,
      expectStatus = 200,
      at = port,
    ) => {
      const cookie = who === 'none' ? '' : who.header()
      return save(label, await ask(at, method, url, cookie, body), expectStatus, method, url)
    }
    const markBody = (label: string, value: string) => {
      ids.set(value, `<${label}>`)
      const last = steps[steps.length - 1]
      if (last?.raw) last.body = normalizedText(last.raw, ids)
      return value
    }
    const mark = (answer: Answer, label: string, key = 'id') => {
      const body = json<Record<string, unknown>>(answer)
      return markBody(label, body[key] as string)
    }
    const markCopy = (answer: Answer, label: string) => {
      const body = json<{
        id: string
        frames: { id: string }[]
        references?: { id: string }[]
        compositions?: { id: string }[]
      }>(answer)
      markBody(label, body.id)
      body.frames.forEach((frame, index) => ids.set(frame.id, `<${label}-frame-${index}>`))
      body.references?.forEach((ref, index) => ids.set(ref.id, `<${label}-ref-${index}>`))
      body.compositions?.forEach((comp, index) => ids.set(comp.id, `<${label}-comp-${index}>`))
      const last = steps[steps.length - 1]
      if (last?.raw) last.body = normalizedText(last.raw, ids)
      return body.id
    }

    const ws = await mark(
      await call('create workspace', owner, 'POST', '/api/workspaces', { name: 'Dup Studio' }),
      'ws',
    )
    await call('add other to workspace', owner, 'POST', `/api/workspaces/${ws}/members`, {
      email: `dup-other-${tag}@test.dev`,
    })
    const source = await mark(
      await call('create source', owner, 'POST', '/api/canvases', { name: 'Source', workspaceId: ws }),
      'src',
    )
    raw.source = source
    await call('pages of the source', owner, 'PUT', `/api/canvases/${source}/pages`, {
      pages: [
        { id: 'pHome', name: 'Home' },
        { id: 'pAbout', name: 'About' },
      ],
      expectedPages: [{ id: `${source}:page1`, name: 'Page 1' }],
    })
    const f1 = mark(
      await call(
        'first frame',
        owner,
        'POST',
        `/api/canvases/${source}/frames`,
        {
          name: 'Home',
          pageId: 'pHome',
          x: 10,
          y: 20,
          width: 1440,
          height: 900,
          html: '<p>placeholder</p>',
        },
        200,
        node.port,
      ),
      'f1',
    )
    const f2 = mark(
      await call(
        'second frame',
        owner,
        'POST',
        `/api/canvases/${source}/frames`,
        {
          name: 'About',
          pageId: 'pAbout',
          rotation: 15,
          html: '<p>about</p>',
        },
        200,
        node.port,
      ),
      'f2',
    )
    await call(
      'first frame links to the second',
      owner,
      'PATCH',
      `/api/frames/${f1}`,
      {
        html: `<p>Café — déjà vu</p><a data-doop-action="é navigate:${f2}">go</a><img src="/a/pic1.png"><img src="/a/shared.png">`,
      },
      200,
      node.port,
    )
    await call(
      'second frame links back, overlays, hidden and locked',
      owner,
      'PATCH',
      `/api/frames/${f2}`,
      {
        html: `<button data-doop-interactions='navigate:${f1} overlay:${f1}'>back</button><img src="/a/pic2.webp">`,
        hidden: true,
        locked: true,
      },
      200,
      node.port,
    )
    await call('flow starts on the first frame', owner, 'PUT', `/api/canvases/${source}/pages/pHome/flow-start`, {
      frameId: f1,
    })
    await call('a vertical guide', owner, 'PUT', `/api/canvases/${source}/guides/g1`, {
      pageId: 'pHome',
      axis: 'v',
      at: 100.005,
    })
    await call('a horizontal guide', owner, 'PUT', `/api/canvases/${source}/guides/g2`, {
      pageId: 'pAbout',
      axis: 'h',
      at: -20.126,
    })
    await call('token themes', owner, 'PUT', `/api/canvases/${source}/token-themes`, { themes: ['light', 'dark'] })
    await call('design tokens', owner, 'POST', `/api/canvases/${source}/tokens`, {
      tokens: [
        { name: '--ink', type: 'color', value: '#111', description: 'Ink', themes: { dark: '#eee' } },
        { name: '--gap', type: 'spacing', value: '8px' },
      ],
    })
    await call('a guideline', owner, 'PUT', `/api/canvases/${source}/guidelines/tone`, {
      markdown: '# Tone\nBe brief.',
      title: 'Tone of voice',
      x: 12,
      y: 34,
    })
    await call('a skill', owner, 'PUT', `/api/canvases/${source}/skills/handoff`, {
      description: 'How to hand off',
      markdown: '# Handoff',
    })
    mark(await call('a reference', owner, 'POST', `/api/canvases/${source}/references`, { frameId: f1 }), 'ref0')
    const compositionAnswer = await call(
      'a composition',
      owner,
      'PUT',
      `/api/canvases/${source}/pages/pAbout/composition`,
      {
        duration: 4,
        fps: 30,
        width: 1280,
        height: 720,
        posterTime: 1,
        tracks: [
          {
            id: 'cam',
            kind: 'camera',
            keyframes: [
              { id: 'k1', property: 'x', t: 0, value: 0 },
              { id: 'k2', property: 'x', t: 2, value: 100 },
            ],
          },
          {
            id: 'clips',
            kind: 'clip',
            frameId: f1,
            clips: [{ id: 'clip1', start: 0, duration: 2, source: { type: 'frame', frameId: f1 } }],
          },
        ],
      },
    )
    markBody('srcComp', json<{ composition: { id: string } }>(compositionAnswer).composition.id)
    const componentAnswer = await call('a component from html', owner, 'POST', `/api/canvases/${source}/components`, {
      name: 'Card',
      html: '<div class="card"><h2>Title</h2></div>',
      css: '.card{padding:8px}',
      width: 320,
      height: 200,
    })
    const componentBody = json<{ component: { id: string; mainFrameId: string | null } }>(componentAnswer)
    markBody('comp', componentBody.component.id)
    if (componentBody.component.mainFrameId) markBody('compMain', componentBody.component.mainFrameId)
    /* generated part ids inside the component template and its copies */
    const partTokens: string[] = []
    const collect = (value: unknown): void => {
      if (typeof value === 'string') {
        for (const match of value.matchAll(/data-doop-part="([^"]+)"/g)) {
          if (match[1] && !partTokens.includes(match[1])) partTokens.push(match[1])
        }
      } else if (Array.isArray(value)) value.forEach(collect)
      else if (value && typeof value === 'object') Object.values(value).forEach(collect)
    }
    collect(json(componentAnswer))
    partTokens.forEach((token, index) => ids.set(token, `<part-${index}>`))
    const componentStep = steps[steps.length - 1]
    if (componentStep?.raw) componentStep.body = normalizedText(componentStep.raw, ids)
    await call('other becomes a member', owner, 'POST', `/api/canvases/${source}/members`, {
      email: `dup-other-${tag}@test.dev`,
    })

    /* collaboration and history rows on the source, never copied */
    await query(
      `insert into comments (id, canvas_id, snippet, from_name, text, at) values ($1, $2, '', 'A', 'hi', 1)`,
      [`${tag}-comment`, source],
    )
    await query(`insert into chat_messages (id, canvas_id, from_name, text, at) values ($1, $2, 'A', 'hi', 1)`, [
      `${tag}-chat`,
      source,
    ])
    await query(
      `insert into tasks (id, canvas_id, agent_name, color, status, started_at) values ($1, $2, 'A', '#000', 'done', 1)`,
      [`${tag}-task`, source],
    )
    await query(
      `insert into activity (id, canvas_id, actor_name, actor_kind, actor_color, message, at)
       values ($1, $2, 'A', 'user', '#000', 'did', 1)`,
      [`${tag}-activity`, source],
    )
    await query(
      `insert into reviews (id, canvas_id, page_id, status, author_name, created_at)
       values ($1, $2, 'pHome', 'draft', 'A', 1)`,
      [`${tag}-review`, source],
    )
    await query(
      `insert into feedback (id, task_id, canvas_id, agent_name, from_name, text, at)
       values ($1, 'task', $2, 'A', 'B', 'nice', 1)`,
      [`${tag}-feedback`, source],
    )
    await query(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by)
       values ($1, $2, $3, '<p>old</p>', 100, 100, 1, 'A')`,
      [`${tag}-version`, f1, source],
    )
    await query(
      `insert into scene_media (id, canvas_id, page_id, asset_id, kind, trim_in, cuts, created_at, updated_at)
       values ($1, $2, 'pAbout', $3, 'video', 0, '[]'::jsonb, 1, 1)`,
      [`${tag}-media`, source, `${tag}-asset`],
    )
    await query(
      `insert into run_frames (run_id, frame_id, canvas_id, name, decision, touched_at)
       values ($1, $2, $3, 'Home', 'pending', 1)`,
      [`${tag}-run`, f1, source],
    )
    await waitFor('the duplicate fixture rows to land', async () => {
      const rows = await query<{ pages: string; guides: string; components: number; thumbnail: string | null }>(
        `select pages::text as pages, guides::text as guides, thumbnail_frame_id as thumbnail,
                (select count(*)::int from components where canvas_id = $1) as components
         from canvases where id = $1`,
        [source],
      )
      const frames = await query<{ id: string; html: string }>('select id, html from frames where canvas_id = $1', [
        source,
      ])
      const tokens = await query('select 1 from design_tokens where canvas_id = $1', [source])
      const refs = await query('select 1 from memory_references where canvas_id = $1', [source])
      const comps = await query('select 1 from compositions where canvas_id = $1', [source])
      const guidelines = await query('select 1 from guidelines where canvas_id = $1', [source])
      const skills = await query('select 1 from canvas_skills where canvas_id = $1', [source])
      const first = frames.find((frame) => frame.id === f1)
      const second = frames.find((frame) => frame.id === f2)
      const main = frames.find((frame) => frame.id === componentBody.component.mainFrameId)
      if (rows[0] && frames.length === 3) {
        const pages = JSON.parse(rows[0].pages.replace(/\\"/g, '"')) as { id: string }[]
        const componentsPage = pages.find((page) => page.id !== 'pHome' && page.id !== 'pAbout')
        if (componentsPage) ids.set(componentsPage.id, '<componentsPage>')
      }
      return (
        rows[0]?.pages.includes('Components') === true &&
        rows[0]?.guides.includes('g1') === true &&
        rows[0]?.components === 1 &&
        frames.length === 3 &&
        first?.html.includes(`navigate:${f2}`) === true &&
        second?.html.includes(`overlay:${f1}`) === true &&
        main?.html.includes(componentBody.component.id) === true &&
        tokens.length === 2 &&
        refs.length === 1 &&
        comps.length === 1 &&
        guidelines.length === 1 &&
        skills.length === 1
      )
    })

    /* after Node's own fixture writes settled, so a late canvas save cannot
       overwrite the thumbnail Rust sets next */
    await call('source thumbnail is the second frame', owner, 'PUT', `/api/canvases/${source}/thumbnail`, {
      frameId: f2,
    })
    await waitFor('the thumbnail row to land', async () => {
      const rows = await query('select thumbnail_frame_id from canvases where id = $1', [source])
      return rows[0]?.thumbnail_frame_id === f2
    })
    const copy1Answer = await call(
      'other duplicates inside the workspace',
      other,
      'POST',
      `/api/canvases/${source}/duplicate`,
    )
    expect(json<{ thumbnailFrameId?: string }>(copy1Answer).thumbnailFrameId).toBeTruthy()
    const copy1 = markCopy(copy1Answer, 'copy1')
    raw.copy1 = copy1
    expect(json<{ workspaceId?: string }>(copy1Answer).workspaceId).toBe(ws)
    await call('owner moves the source to personal space', owner, 'PUT', `/api/canvases/${source}/workspace`, {
      workspaceId: null,
    })
    const copy2Answer = await call(
      'member duplicates into their personal space',
      other,
      'POST',
      `/api/canvases/${source}/duplicate`,
    )
    const copy2 = markCopy(copy2Answer, 'copy2')
    raw.copy2 = copy2
    expect(json<{ workspaceId?: string }>(copy2Answer).workspaceId).toBeUndefined()
    expect(json<{ memberIds?: string[] }>(copy2Answer).memberIds).toBeUndefined()
    await call('stranger cannot duplicate', stranger, 'POST', `/api/canvases/${source}/duplicate`, undefined, 403)
    await call('duplicating a missing canvas', owner, 'POST', '/api/canvases/missing/duplicate', undefined, 404)
    await call('duplicate without a session', 'none', 'POST', `/api/canvases/${source}/duplicate`, undefined, 401)

    const snapshotCopy = async (copyId: string) => {
      const canvas = await query(
        `select name, pages::text as pages, guides::text as guides, token_themes::text as token_themes,
                owner_id, link_access, published_at, description, category, copy_count, workspace_id,
                thumbnail_frame_id, created_at, updated_at
         from canvases where id = $1`,
        [copyId],
      )
      const frames = await query(
        `select id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by,
                demo, hidden, locked, z, rotation, approval::text as approval, lint::text as lint, checks::text as checks
         from frames where canvas_id = $1 order by name`,
        [copyId],
      )
      const guidelines = await query(
        'select name, markdown, title, updated_at, updated_by, x, y from guidelines where canvas_id = $1 order by name',
        [copyId],
      )
      const guidelineVersions = await query('select count(*)::int as n from guideline_versions where canvas_id = $1', [
        copyId,
      ])
      const tokens = await query(
        `select name, type, value, themes::text as themes, description, "order", updated_at, updated_by
         from design_tokens where canvas_id = $1 order by "order", name`,
        [copyId],
      )
      const components = await query(
        `select id, name, description, template, css, raw_css, head::text as head, props::text as props,
                slots::text as slots, rev, main_frame_id, code::text as code, source::text as source,
                history::text as history, created_at, updated_at, updated_by
         from components where canvas_id = $1 order by name, id`,
        [copyId],
      )
      const skills = await query(
        'select name, description, markdown, updated_at, updated_by from canvas_skills where canvas_id = $1 order by name',
        [copyId],
      )
      const references = await query(
        `select id, frame_id, title, html, width, height, pinned_by, pinned_at
         from memory_references where canvas_id = $1 order by pinned_at, id`,
        [copyId],
      )
      const compositions = await query(
        `select id, canvas_id, page_id, duration, fps, width, height, poster_time, tracks::text as tracks,
                direction::text as direction, motion_blur::text as motion_blur, revision, created_at,
                updated_at, updated_by
         from compositions where canvas_id = $1 order by id`,
        [copyId],
      )
      const assetRefs = await query(
        `select r.asset_id, f.name as frame_name
         from asset_refs r join frames f on f.id = r.frame_id
         where f.canvas_id = $1 order by r.asset_id, f.name`,
        [copyId],
      )
      const counts = await query(
        `select
           (select count(*)::int from comments where canvas_id = $1) as comments,
           (select count(*)::int from chat_messages where canvas_id = $1) as chat,
           (select count(*)::int from tasks where canvas_id = $1) as tasks,
           (select count(*)::int from activity where canvas_id = $1) as activity,
           (select count(*)::int from reviews where canvas_id = $1) as reviews,
           (select count(*)::int from feedback where canvas_id = $1) as feedback,
           (select count(*)::int from frame_versions where canvas_id = $1) as versions,
           (select count(*)::int from scene_media where canvas_id = $1) as media,
           (select count(*)::int from canvas_members where canvas_id = $1) as members,
           (select count(*)::int from runs where canvas_id = $1) as runs,
           (select count(*)::int from run_frames where canvas_id = $1) as "runFrames",
           (select count(*)::int from libraries where canvas_id = $1) as libraries`,
        [copyId],
      )
      return normalize(
        {
          canvas,
          frames,
          guidelines,
          guidelineVersions,
          tokens,
          components,
          skills,
          references,
          compositions,
          assetRefs,
          counts,
        },
        ids,
      )
    }
    return {
      steps,
      ids,
      raw,
      copies: { one: await snapshotCopy(copy1), two: await snapshotCopy(copy2) },
    }
  }

  it('duplicates a canvas in Rust with remapped targets and no collaboration rows', { timeout: 30_000 }, async () => {
    const byNode = await duplicateFlow(node, node.port, 'node')
    const byRust = await duplicateFlow(rustBase, rust.port, 'rust')
    expectParity(
      byRust.steps.map(({ by: _by, raw: _raw, ours: _ours, ...step }) => step),
      byNode.steps.map(({ by: _by, raw: _raw, ours: _ours, ...step }) => step),
    )
    expect(byRust.steps.filter((step) => step.ours).every((step) => step.by === 'rust')).toBe(true)
    expectParity(byRust.copies, byNode.copies)
    const one = byRust.copies.one as {
      canvas: { workspace_id: string | null; name: string; created_at: number; updated_at: number }[]
      frames: {
        id: string
        html: string
        canvas_id: string
        z: number
        updated_by: string
        approval: string | null
        created_at: number
      }[]
      counts: Record<string, number>[]
      assetRefs: { asset_id: string; frame_name: string }[]
      compositions: { tracks: string; id: string; canvas_id: string }[]
      components: { main_frame_id: string }[]
      guidelineVersions: { n: number }[]
    }
    expect(one.canvas[0]).toMatchObject({ name: 'Source copy', workspace_id: '<ws>' })
    expect(one.canvas[0]?.created_at).toBeGreaterThan(Date.now() - TIME_TOLERANCE_MS)
    expect(one.canvas[0]?.created_at).toBe(one.canvas[0]?.updated_at)
    expect(one.frames.every((frame) => frame.created_at > Date.now() - TIME_TOLERANCE_MS)).toBe(true)
    expect(one.frames).toHaveLength(3)
    expect(one.frames.map((frame) => frame.id)).toEqual(['<copy1-frame-1>', '<copy1-frame-2>', '<copy1-frame-0>'])
    expect(one.frames.every((frame) => frame.canvas_id === '<copy1>')).toBe(true)
    expect(one.frames.find((frame) => frame.id === '<copy1-frame-0>')?.html).toBe(
      '<p>Café — déjà vu</p><a data-doop-action="é navigate:<copy1-frame-1>">go</a><img src="/a/pic1.png"><img src="/a/shared.png">',
    )
    expect(one.frames.find((frame) => frame.id === '<copy1-frame-1>')?.html).toBe(
      '<button data-doop-interactions=\'navigate:<copy1-frame-0> overlay:<copy1-frame-0>\'>back</button><img src="/a/pic2.webp">',
    )
    expect(one.components[0]?.main_frame_id).toBe('<copy1-frame-2>')
    const tracks = JSON.parse(one.compositions[0]!.tracks) as Record<string, unknown>[]
    expect(tracks[0]).toMatchObject({ id: 'cam', kind: 'camera' })
    expect(tracks[1]).toMatchObject({
      id: 'clips',
      kind: 'clip',
      frameId: '<copy1-frame-0>',
      clips: [{ id: 'clip1', start: 0, duration: 2, source: { type: 'frame', frameId: '<copy1-frame-0>' } }],
    })
    expect(one.compositions[0]!.tracks).not.toContain('"f1"')
    expect(one.compositions[0]?.canvas_id).toBe('<copy1>')
    expect(one.assetRefs).toEqual([
      { asset_id: 'pic1', frame_name: 'Home' },
      { asset_id: 'pic2', frame_name: 'About' },
      { asset_id: 'shared', frame_name: 'Home' },
    ])
    expect(one.guidelineVersions).toEqual([{ n: 0 }])
    expect(one.counts[0]).toEqual({
      comments: 0,
      chat: 0,
      tasks: 0,
      activity: 0,
      reviews: 0,
      feedback: 0,
      versions: 0,
      media: 0,
      members: 0,
      runs: 0,
      runFrames: 0,
      libraries: 0,
    })
    expect(one.frames.find((frame) => frame.id === '<copy1-frame-1>')).toMatchObject({
      hidden: true,
      locked: true,
      rotation: 15,
      approval: null,
    })
    const two = byRust.copies.two as typeof one
    expect(two.canvas[0]).toMatchObject({ name: 'Source copy', workspace_id: null })
    expect((byRust.copies.two as { canvas: { thumbnail_frame_id: string }[] }).canvas[0]?.thumbnail_frame_id).toBe(
      '<copy2-frame-1>',
    )
  })

  it('duplicates a canvas whose page starts on a deleted frame like Node', { timeout: 30_000 }, async () => {
    const flow = async (port: number, tag: string) => {
      const owner = new Client({ ...node, port, base: `http://127.0.0.1:${port}` })
      await owner.signUp(`stale-start-${tag}@test.dev`, `Stale ${tag}`)
      const created = await owner.post('/api/canvases', { name: 'Stale start' })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string; pages: { id: string; name: string }[] }
      const pages = await owner.put(`/api/canvases/${canvas.id}/pages`, {
        pages: [{ id: 'p1', name: 'Home' }],
        expectedPages: canvas.pages,
      })
      expect(pages.status).toBe(200)
      const frame = await ask(node.port, 'POST', `/api/canvases/${canvas.id}/frames`, owner.header(), {
        name: 'Gone',
        pageId: 'p1',
        html: '<p>x</p>',
      })
      expect(frame.status).toBe(200)
      const frameId = json<{ id: string }>(frame).id
      await waitFor('the start frame row', async () => {
        const rows = await query('select 1 from frames where id = $1', [frameId])
        return rows.length === 1
      })
      const started = await ask(port, 'PUT', `/api/canvases/${canvas.id}/pages/p1/flow-start`, owner.header(), {
        frameId,
      })
      expect(started.status).toBe(200)
      await waitFor('the flow start row', async () => {
        const rows = await query<{ pages: string }>('select pages::text as pages from canvases where id = $1', [
          canvas.id,
        ])
        return rows[0]?.pages.includes(frameId) === true
      })
      expect((await ask(port, 'DELETE', `/api/frames/${frameId}`, owner.header())).status).toBe(200)
      await waitFor('the start frame to be deleted', async () => {
        const rows = await query('select 1 from frames where id = $1', [frameId])
        return rows.length === 0
      })
      const copied = await ask(port, 'POST', `/api/canvases/${canvas.id}/duplicate`, owner.header())
      expect(copied.status).toBe(200)
      return {
        by: writtenBy(copied),
        pages: json<{ pages: Record<string, unknown>[] }>(copied).pages,
      }
    }
    const byNode = await flow(node.port, 'node')
    const byRust = await flow(rust.port, 'rust')
    expect(byNode.by).toBe('node')
    expect(byRust.by).toBe('rust')
    expect(byNode.pages).toEqual([{ id: 'p1', name: 'Home' }])
    expect(byRust.pages).toEqual(byNode.pages)
  })

  it('applies a canvas event once, and a resynced replay does not log its activity twice', async () => {
    const secret = readFileSync(versionsFile).subarray(8, 72).toString('latin1')
    const headers = { 'x-diazo-secret': secret }
    const owner = new Client(rustBase)
    await owner.signUp('event-once@test.dev', 'Event Once')
    const created = await owner.post('/api/canvases', { name: 'Event once' })
    expect(created.status).toBe(200)
    const canvas = (await created.json()) as { id: string }
    const frame = await owner.post(`/api/canvases/${canvas.id}/frames`, {
      name: 'Resynced frame',
      html: '<p>reloaded</p>',
    })
    expect(frame.status).toBe(200)
    const frameId = ((await frame.json()) as { id: string }).id
    await waitFor('the frame row before resync', async () => {
      const rows = await query('select 1 from frames where id = $1', [frameId])
      return rows.length === 1
    })
    const post = (event: Record<string, unknown>) =>
      ask(node.port, 'POST', '/internal/canvas-owner/events', '', event, headers)
    const renamed = {
      id: 'replay-rename-1',
      kind: 'renamed',
      canvasId: canvas.id,
      name: 'Renamed by event',
      updatedAt: Date.now(),
      actor: { name: 'Event Once' },
    }
    expect([(await post(renamed)).status, (await post(renamed)).status]).toEqual([204, 204])
    const count = async (message: string) => {
      const rows = await query<{ n: number }>(
        'select count(*)::int as n from activity where canvas_id = $1 and message = $2',
        [canvas.id, message],
      )
      return rows[0]?.n ?? 0
    }
    const firstMessage = 'renamed the canvas to “Renamed by event”'
    await waitFor('the first rename activity', async () => (await count(firstMessage)) === 1)
    expect(await count(firstMessage)).toBe(1)
    expect(
      json<{ id: string; name: string }[]>(await ask(node.port, 'GET', '/api/canvases', owner.header())).find(
        (item) => item.id === canvas.id,
      )?.name,
    ).toBe('Renamed by event')
    expect((await owner.patch(`/api/canvases/${canvas.id}`, { name: 'Rust renamed' })).status).toBe(200)
    const rustMessage = 'renamed the canvas to “Rust renamed”'
    await waitFor('the Rust rename activity', async () => (await count(rustMessage)) === 1)
    /* resync adopts the committed canvas, then a replay with a fresh id has
       the same name and must not log the change twice */
    expect((await post({ id: 'replay-resync-1', kind: 'resync', canvasId: canvas.id })).status).toBe(204)
    const loaded = json<{ name: string; frames: { id: string; html: string }[] }>(
      await ask(node.port, 'GET', `/api/canvases/${canvas.id}`, owner.header()),
    )
    expect(loaded.name).toBe('Rust renamed')
    expect(loaded.frames.find((item) => item.id === frameId)?.html).toBe('<p>reloaded</p>')
    expect(
      (
        await post({
          ...renamed,
          id: 'replay-rename-2',
          name: 'Rust renamed',
          updatedAt: Date.now(),
        })
      ).status,
    ).toBe(204)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await count(rustMessage)).toBe(1)
    expect(await count(firstMessage)).toBe(1)
  })

  it('duplicates a library canvas, keeps its library through resync, on Node and Rust', async () => {
    const secret = readFileSync(versionsFile).subarray(8, 72).toString('latin1')
    const post = (event: Record<string, unknown>) =>
      ask(node.port, 'POST', '/internal/canvas-owner/events', '', event, { 'x-diazo-secret': secret })
    const flow = async (port: number, tag: string) => {
      const owner = new Client({ ...node, port, base: `http://127.0.0.1:${port}` })
      await owner.signUp(`library-dup-${tag}@test.dev`, `Library ${tag}`)
      const created = await ask(port, 'POST', '/api/canvases', owner.header(), { name: 'Library source' })
      expect(created.status).toBe(200)
      const source = json<{ id: string }>(created).id
      const made = await ask(node.port, 'POST', '/api/libraries', owner.header(), {
        canvasId: source,
        preset: 'sheets',
      })
      expect(made.status).toBe(201)
      await waitFor('the source library row', async () => {
        const rows = await query('select 1 from libraries where canvas_id = $1', [source])
        return rows.length === 1
      })
      const patched = await ask(node.port, 'PATCH', `/api/libraries/${source}`, owner.header(), {
        description: 'Shared sheets',
        describeItems: true,
      })
      expect(patched.status).toBe(200)
      await waitFor('the source library details', async () => {
        const rows = await query<{ description: string; describe_items: boolean }>(
          'select description, describe_items from libraries where canvas_id = $1',
          [source],
        )
        return rows[0]?.description === 'Shared sheets' && rows[0]?.describe_items === true
      })
      expect((await ask(node.port, 'GET', `/api/libraries/${source}`, owner.header())).status).toBe(200)
      /* a resync of an existing library keeps Node's library record */
      expect((await post({ id: `resync-lib-${tag}`, kind: 'resync', canvasId: source })).status).toBe(204)
      expect((await ask(node.port, 'GET', `/api/libraries/${source}`, owner.header())).status).toBe(200)
      const sourceCanvas = json<{ library?: Record<string, unknown> }>(
        await ask(node.port, 'GET', `/api/canvases/${source}`, owner.header()),
      )
      expect(sourceCanvas.library).toMatchObject({ visibility: 'private', rulesVersion: 1 })

      const copied = await ask(port, 'POST', `/api/canvases/${source}/duplicate`, owner.header())
      expect(copied.status).toBe(200)
      const copy = json<{ id: string; library?: Record<string, unknown> }>(copied)
      expect(copy.library).toEqual({
        description: 'Shared sheets',
        visibility: 'private',
        items: 0,
        variants: 0,
        index: null,
        rulesVersion: 1,
        describeItems: true,
      })
      await waitFor('the copied library row', async () => {
        const rows = await query('select 1 from libraries where canvas_id = $1', [copy.id])
        return rows.length === 1
      })
      const libraryRow = async (canvasId: string) => {
        const rows = await query<{
          description: string
          rules: string
          taxonomy: string
          visibility: string
          rules_version: number
          describe_items: boolean
          disabled_at: string | null
        }>(
          `select description, rules::text as rules, taxonomy::text as taxonomy, visibility,
                  rules_version, describe_items, disabled_at::text as disabled_at
           from libraries where canvas_id = $1`,
          [canvasId],
        )
        return rows[0]
      }
      const [sourceRow, copyRow] = await Promise.all([libraryRow(source), libraryRow(copy.id)])
      expect(copyRow).toEqual(sourceRow)
      const detail = await ask(node.port, 'GET', `/api/libraries/${copy.id}`, owner.header())
      expect(detail.status).toBe(200)
      const detailBody = json<{ id: string; rules: unknown; rulesText: string }>(detail)
      expect(detailBody).toMatchObject({ id: copy.id, rules: JSON.parse(copyRow!.rules) })
      /* a resync of the copy keeps its library memory too */
      expect((await post({ id: `resync-lib-copy-${tag}`, kind: 'resync', canvasId: copy.id })).status).toBe(204)
      expect((await ask(node.port, 'GET', `/api/libraries/${copy.id}`, owner.header())).status).toBe(200)
      const copyCanvas = json<{ library?: Record<string, unknown> }>(
        await ask(node.port, 'GET', `/api/canvases/${copy.id}`, owner.header()),
      )
      expect(copyCanvas.library).toMatchObject({
        description: 'Shared sheets',
        visibility: 'private',
        rulesVersion: 1,
        describeItems: true,
      })
      return {
        by: writtenBy(copied),
        library: copy.library,
        sourceRow,
        copyRow,
        detail: { rules: detailBody.rules, rulesText: detailBody.rulesText },
        keptAfterResync: copyCanvas.library !== undefined,
      }
    }
    const byNode = await flow(node.port, 'node')
    const byRust = await flow(rust.port, 'rust')
    expect(byNode.by).toBe('node')
    expect(byRust.by).toBe('rust')
    const { by: _nodeBy, ...nodeResult } = byNode
    const { by: _rustBy, ...rustResult } = byRust
    expectParity(rustResult, nodeResult)
  })

  it('retries a canvas event after a temporary internal 404, and keeps the access change', async () => {
    const secret = readFileSync(versionsFile).subarray(8, 72)
    const putSecret = (bytes: Buffer) => {
      const fd = openSync(versionsFile, 'r+')
      try {
        writeSync(fd, bytes, 0, bytes.length, 8)
      } finally {
        closeSync(fd)
      }
    }
    const owner = new Client(rustBase)
    const friend = new Client(rustBase)
    await owner.signUp('event-404-owner@test.dev', 'Event 404 Owner')
    await friend.signUp('event-404-friend@test.dev', 'Event 404 Friend')
    const created = await owner.post('/api/canvases', { name: 'Retried access' })
    expect(created.status).toBe(200)
    const canvas = (await created.json()) as { id: string }
    const added = await owner.post(`/api/canvases/${canvas.id}/members`, { email: 'event-404-friend@test.dev' })
    expect(added.status).toBe(200)
    const userId = ((await added.json()) as { userId: string }).userId
    expect((await ask(node.port, 'GET', `/api/canvases/${canvas.id}`, friend.header())).status).toBe(200)
    const logStart = rust.log().length
    try {
      putSecret(Buffer.alloc(64, 'f'))
      const pending = ask(rust.port, 'DELETE', `/api/canvases/${canvas.id}/members/${userId}`, owner.header())
      await waitFor('Rust to meet the internal 404 and retry', async () =>
        rust.log().slice(logStart).includes('node answered 404'),
      )
      putSecret(secret)
      const removed = await pending
      expect(removed.status).toBe(200)
      expect(writtenBy(removed)).toBe('rust')
    } finally {
      putSecret(secret)
    }
    await waitFor('Node to forget the removed member after the retry', async () => {
      const answer = await ask(node.port, 'GET', `/api/canvases/${canvas.id}`, friend.header())
      return answer.status === 403
    })
    expect((await ask(rust.port, 'GET', `/api/canvases/${canvas.id}`, friend.header())).status).toBe(403)
  })

  it('tells an invited member once even when a resync already loaded the membership', async () => {
    const secret = readFileSync(versionsFile).subarray(8, 72).toString('latin1')
    const headers = { 'x-diazo-secret': secret }
    const post = (event: Record<string, unknown>) =>
      ask(node.port, 'POST', '/internal/canvas-owner/events', '', event, headers)
    const listen = async (client: Client) => {
      const controller = new AbortController()
      const response = await fetch(`${node.base}/api/me/events`, {
        headers: { Cookie: client.header() },
        signal: controller.signal,
      })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let text = ''
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) return
            text += decoder.decode(value, { stream: true })
          }
        } catch {
          /* aborted */
        }
      })()
      const pings = () => text.split('\n').filter((line) => line === 'data: {"type":"canvases"}').length
      return { pings, close: () => controller.abort() }
    }
    for (const first of ['plain', 'resync'] as const) {
      const owner = new Client(rustBase)
      const friend = new Client(rustBase)
      const ownerEmail = `notice-${first}-owner@test.dev`
      const friendEmail = `notice-${first}-friend@test.dev`
      await owner.signUp(ownerEmail, `Owner ${first}`)
      await friend.signUp(friendEmail, `Friend ${first}`)
      const ownerId = ((await (await owner.get('/api/me')).json()) as { id: string }).id
      const friendId = ((await (await friend.get('/api/me')).json()) as { id: string }).id
      const created = await owner.post('/api/canvases', { name: `Notice ${first}` })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string }
      const stream = await listen(friend)
      try {
        await query('insert into canvas_members (canvas_id, user_id, added_by, added_at) values ($1, $2, $3, $4)', [
          canvas.id,
          friendId,
          ownerId,
          Date.now(),
        ])
        if (first === 'resync') {
          expect((await post({ id: `notice-${first}-resync`, kind: 'resync', canvasId: canvas.id })).status).toBe(204)
        }
        const event = {
          id: `notice-${first}-added`,
          kind: 'member-added',
          canvasId: canvas.id,
          userId: friendId,
          addedBy: ownerId,
          addedAt: Date.now(),
          inviter: { name: `Owner ${first}`, email: ownerEmail },
        }
        expect((await post(event)).status).toBe(204)
        await waitFor(`${first}: the invitee gets one canvases ping`, async () => stream.pings() >= 1)
        expect(stream.pings()).toBe(1)
        expect((await post(event)).status).toBe(204)
        expect((await post({ ...event, id: `notice-${first}-added-again` })).status).toBe(204)
        await new Promise((resolve) => setTimeout(resolve, 150))
        expect(stream.pings(), `${first}: not told twice`).toBe(1)
        expect((await ask(rust.port, 'GET', `/api/canvases/${canvas.id}`, friend.header())).status).toBe(200)
      } finally {
        stream.close()
      }
    }
  })

  it('deletes a canvas in Rust after Node empties its own tables, and retries cleanly', async () => {
    const owner = new Client(rustBase)
    await owner.signUp('delete-owner@test.dev', 'Delete Owner')
    const created = await owner.post('/api/canvases', { name: 'Doomed' })
    const canvas = (await created.json()) as { id: string }
    const frame = (await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'F', html: '<p>x</p>' })
    ).json()) as { id: string }
    await owner.put(`/api/canvases/${canvas.id}/guidelines/guide`, { markdown: '# Guide' })
    await owner.post(`/api/canvases/${canvas.id}/tokens`, { name: '--ink', type: 'color', value: '#111' })
    await query(
      `insert into run_frames (run_id, frame_id, canvas_id, name, decision, touched_at)
       values ('del-run', $1, $2, 'F', 'pending', 1)`,
      [frame.id, canvas.id],
    )
    await query(
      `insert into chat_messages (id, canvas_id, from_name, text, at) values ('del-chat', $1, 'A', 'hi', 1)`,
      [canvas.id],
    )
    await query(
      `insert into tasks (id, canvas_id, agent_name, color, status, started_at) values ('del-task', $1, 'A', '#000', 'done', 1)`,
      [canvas.id],
    )
    await waitFor('the fixture rows to land', async () => {
      const rows = await query('select 1 from frames where id = $1', [frame.id])
      const tokens = await query('select 1 from design_tokens where canvas_id = $1', [canvas.id])
      const tasks = await query('select 1 from tasks where id = $1', ['del-task'])
      return rows.length === 1 && tokens.length === 1 && tasks.length === 1
    })
    const room = await openRoom(node.port, owner.header(), canvas.id)
    try {
      expect((await owner.get(`/api/canvases/${canvas.id}`)).status).toBe(200)
      /* Node refuses to purge: nothing in Rust changes and the canvas stays */
      await query(
        `create or replace function refuse_delete() returns trigger language plpgsql as $$ begin raise exception 'kept'; end $$`,
      )
      await query(
        `create trigger refuse_chat_delete before delete on chat_messages for each statement execute function refuse_delete()`,
      )
      try {
        const failed = await ask(rust.port, 'DELETE', `/api/canvases/${canvas.id}`, owner.header())
        expect(failed.status).toBe(503)
        expect(await query('select 1 from canvases where id = $1', [canvas.id])).toHaveLength(1)
        expect(await query('select 1 from frames where canvas_id = $1', [canvas.id])).toHaveLength(1)
        expect(await query('select 1 from tasks where id = $1', ['del-task'])).toHaveLength(1)
      } finally {
        await query('drop trigger refuse_chat_delete on chat_messages')
        await query('drop function refuse_delete()')
      }
      const deleted = await ask(rust.port, 'DELETE', `/api/canvases/${canvas.id}`, owner.header())
      expect(deleted.status).toBe(200)
      expect(writtenBy(deleted)).toBe('rust')
      expect(JSON.parse(deleted.body)).toEqual({ ok: true })
      await until(() => room.messages.some((m) => m.type === 'canvas:deleted'), 'canvas:deleted')
      for (const table of [
        'canvases',
        'frames',
        'asset_refs',
        'comments',
        'guidelines',
        'guideline_versions',
        'canvas_members',
        'design_tokens',
        'components',
        'scene_media',
        'frame_versions',
      ]) {
        const sql =
          table === 'canvases'
            ? 'select 1 from canvases where id = $1'
            : table === 'asset_refs'
              ? 'select 1 from asset_refs where frame_id = $1'
              : `select 1 from ${table} where canvas_id = $1`
        expect(await query(sql, [table === 'asset_refs' ? frame.id : canvas.id]), table).toEqual([])
      }
      for (const [table, where] of [
        ['tasks', 'canvas_id'],
        ['chat_messages', 'canvas_id'],
        ['run_frames', 'canvas_id'],
      ] as const) {
        expect(await query(`select 1 from ${table} where ${where} = $1`, [canvas.id]), table).toEqual([])
      }
      const again = await ask(rust.port, 'DELETE', `/api/canvases/${canvas.id}`, owner.header())
      expect(again.status).toBe(404)
      expect((await owner.get('/api/canvases')).status).toBe(200)
    } finally {
      room.close()
      await query('drop trigger if exists refuse_chat_delete on chat_messages')
    }
  })
})

describe.skipIf(!binary)('canvas lifecycle with billing on: a workspace that cannot grow is refused like Node', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-canvas-lifecycle-billing-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET_KEY,
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      SMTP_HOST: '',
      STRIPE_SECRET_KEY: 'sk_test_lifecycle',
    }
    node = await boot(env, undefined, inject('templateDir'))
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: node.base, DIAZO_TEST_CANVAS_OWNER: '1' },
    })
  }, 240_000)

  afterAll(async () => {
    rust?.child?.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  async function flow(port: number, tag: string) {
    const owner = new Client({ ...node, port, base: `http://127.0.0.1:${port}` })
    const stranger = new Client({ ...node, port, base: `http://127.0.0.1:${port}` })
    await owner.signUp(`bill-owner-${tag}@test.dev`, 'Bill Owner')
    await stranger.signUp(`bill-stranger-${tag}@test.dev`, 'Bill Stranger')
    const ids = new Map<string, string>()
    for (const [role, client] of [
      ['owner', owner],
      ['stranger', stranger],
    ] as const) {
      const me = (await (await client.get('/api/me')).json()) as { id: string }
      ids.set(me.id, `<${role}>`)
      ids.set(`bill-${role}-${tag}@test.dev`, `<email-${role}>`)
    }
    const wsAnswer = await ask(port, 'POST', '/api/workspaces', owner.header(), { name: 'Frozen' })
    expect(wsAnswer.status).toBe(200)
    const ws = json<{ id: string }>(wsAnswer).id
    ids.set(ws, '<ws>')
    const canvasAnswer = await ask(port, 'POST', '/api/canvases', owner.header(), { name: 'Personal' })
    expect(canvasAnswer.status).toBe(200)
    const canvas = json<{ id: string }>(canvasAnswer).id
    ids.set(canvas, '<canvas>')
    const results: { label: string; status: number; body: unknown; by: string; raw?: string }[] = []
    const record = async (label: string, answer: Answer) => {
      results.push({
        label,
        status: answer.status,
        body: normalizedText(answer.body, ids),
        by: writtenBy(answer),
        raw: answer.body,
      })
      return answer
    }
    await record(
      'create canvas in the frozen workspace',
      await ask(port, 'POST', '/api/canvases', owner.header(), { name: 'Blocked', workspaceId: ws }),
    )
    await record(
      'create canvas in the frozen workspace without a name',
      await ask(port, 'POST', '/api/canvases', owner.header(), { workspaceId: ws }),
    )
    await record(
      'stranger in the frozen workspace',
      await ask(port, 'POST', '/api/canvases', stranger.header(), { workspaceId: ws }),
    )
    await record(
      'move a canvas into the frozen workspace',
      await ask(port, 'PUT', `/api/canvases/${canvas}/workspace`, owner.header(), { workspaceId: ws }),
    )
    const free = await record('no workspace id', await ask(port, 'POST', '/api/canvases', owner.header(), {}))
    ids.set(json<{ id: string }>(free).id, '<free>')
    const last = results[results.length - 1]!
    if (last.raw) last.body = normalizedText(last.raw, ids)
    return { results, ws, canvas, freeCanvas: json<{ id: string }>(free).id }
  }

  it('refuses with 402 and leaves no canvas behind', async () => {
    const byNode = await flow(node.port, 'node')
    const byRust = await flow(rust.port, 'rust')
    expectParity(
      byRust.results.map(({ by: _by, raw: _raw, ...rest }) => rest),
      byNode.results.map(({ by: _by, raw: _raw, ...rest }) => rest),
    )
    expect(byRust.results[0]).toMatchObject({
      status: 402,
      body: {
        error: 'workspace_plan_required',
        workspaceId: '<ws>',
        message: '"Frozen" needs a Team plan before it can grow',
      },
      by: 'rust',
    })
    expect(byRust.results[1]).toMatchObject({ status: 402, by: 'rust' })
    expect(byRust.results[2]).toMatchObject({ status: 404, by: 'rust' })
    expect(byRust.results[3]).toMatchObject({ status: 402, by: 'rust' })
    expect(byRust.results[4]).toMatchObject({ status: 200, by: 'rust' })
    const blocked = await database.pg.query('select 1 from canvases where name = $1 and workspace_id = $2', [
      'Blocked',
      byRust.ws,
    ])
    expect(blocked).toEqual([])
    const moved = await database.pg.query('select workspace_id from canvases where id = $1', [byRust.canvas])
    expect(moved).toEqual([{ workspace_id: null }])
  })
})
