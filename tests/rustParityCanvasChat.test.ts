/*
 * DIA-208: canvas chat served and stored by the Rust owner. The public routes
 * answer GET/POST, the room carries the log in init and live, and the cases
 * below match Express. The owner-mode worker and answering a run live in
 * tests/rustParityCanvasChatOwner.test.ts.
 */
import path from 'node:path'
import WebSocket from 'ws'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres } from './realPostgres.ts'

vi.setConfig({ testTimeout: 90000, hookTimeout: 180000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = binary && (url || process.env.EMBEDDED_POSTGRES_BIN)

describe.skipIf(!available)('Rust canvas chat on Postgres', () => {
  let local: LocalPostgres | undefined
  let db: Awaited<ReturnType<typeof startPostgresDatabase>>
  let server: Server
  let owner: Client
  let commenter: Client
  let stranger: Client
  const env = () => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: 'canvas-chat-tests-secret-only-for-testing',
    DIAZO_TEST_CANVAS_OWNER: '1',
    DIAZO_TEST_CANVAS_LOAD: '1',
    RESIDENT_TASK_LIMIT: '25',
  })
  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    db = await startPostgresDatabase(url || local!.url)
    server = await boot({ ...env(), RUST_SERVER_BIN: path.resolve(binary!) }, undefined, inject('templateDir'))
    owner = await new Client(server).signUp('chat-owner@test.dev', 'Owner')
    commenter = await new Client(server).signUp('chat-commenter@test.dev', 'Commenter')
    stranger = await new Client(server).signUp('chat-stranger@test.dev', 'Stranger')
  })
  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await db?.remove()
    await local?.stop()
  })
  async function canvas(name: string) {
    const res = await owner.post('/api/canvases', { name })
    const c = await res.json()
    expect(res.status, JSON.stringify(c)).toBe(200)
    await owner.patch('/api/canvases/' + c.id, { linkAccess: 'comment' })
    return { id: c.id as string, base: '/api/canvases/' + c.id }
  }
  const allowance = async (c: Client) =>
    (await (await c.get('/api/agent-allowance')).json()) as { used: number; limit: number }

  it('reads and writes threads with the same bounds as Node', async () => {
    const { id, base } = await canvas('Chat')
    const chat = base + '/chat'
    expect(await (await owner.get(chat)).json()).toEqual([])
    const first = await owner.post(chat, { text: 'first thought' })
    expect(first.status).toBe(200)
    const message = await first.json()
    expect(message).toMatchObject({ canvasId: id, from: 'Owner', text: 'first thought', forAgent: true })
    expect(await (await owner.get(chat)).json()).toEqual([message])
    const root = await (await owner.post(chat, { text: 'the question' })).json()
    const reply = await (await owner.post(chat, { text: 'an answer', threadId: root.id })).json()
    expect(reply.threadId).toBe(root.id)
    const second = await (await owner.post(chat, { text: 'follow-up', threadId: reply.id })).json()
    expect(second.threadId).toBe(root.id)
    expect((await (await owner.get(chat)).json()).map((m: { text: string }) => m.text)).toEqual([
      'follow-up',
      'an answer',
      'the question',
      'first thought',
    ])
    expect((await owner.post(chat, { text: 'hi', threadId: 'nope' })).status).toBe(404)
    const empty = await owner.post(chat, { text: '   ' })
    expect([empty.status, await empty.json()]).toEqual([400, { error: 'empty text' }])
    const long = await owner.post(chat, { text: 'x'.repeat(4100) })
    expect(long.status).toBe(200)
    expect((await long.json()).text.length).toBe(4000)
  })

  it('checks roles and agent mentions', async () => {
    const { id, base } = await canvas('Roles')
    const privateCanvas = await (await owner.post('/api/canvases', { name: 'Private' })).json()
    const viewer = await new Client(server).signUp('chat-viewer@test.dev', 'Viewer')
    const chat = base + '/chat'
    expect((await commenter.get(chat)).status).toBe(200)
    const spoke = await commenter.post(chat, { text: 'commenter speaks' })
    expect(spoke.status).toBe(200)
    const plain = await spoke.json()
    expect(plain.from).toBe('Commenter')
    expect(plain.forAgent).toBeUndefined()
    expect((await stranger.get(`/api/canvases/${privateCanvas.id}/chat`)).status).toBe(403)
    expect((await stranger.post(`/api/canvases/${privateCanvas.id}/chat`, { text: 'hi' })).status).toBe(403)
    const anon = new Client(server)
    expect((await anon.get(chat)).status).toBe(401)
    expect((await anon.post(chat, { text: 'hi' })).status).toBe(401)
    const refused = await commenter.post(chat, { text: '@Doop design a login' })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: 'asking an agent to change the canvas needs edit access' })
    const history = await (await owner.get(chat)).json()
    expect(history.some((m: { text: string }) => m.text.includes('design a login'))).toBe(false)
    const before = await allowance(owner)
    const mentioned = await owner.post(chat, { text: '@Doop plan a pricing page' })
    expect(mentioned.status).toBe(200)
    expect(await mentioned.json()).toMatchObject({ forAgent: true, targetAgent: 'Diazo' })
    const after = await allowance(owner)
    expect(after.used).toBe(before.used + 1)
    const patched = await owner.patch(base, { linkAccess: 'view' })
    expect([patched.status, await patched.clone().text()]).toEqual([200, expect.any(String)])
    const viewerRead = await viewer.get(chat)
    expect([viewerRead.status, await viewerRead.clone().text()]).toEqual([200, expect.any(String)])
    const viewPost = await viewer.post(chat, { text: 'viewer speaks' })
    expect([viewPost.status, await viewPost.json()]).toEqual([
      403,
      { error: 'you can view this canvas but not comment — ask the owner for access', role: 'view' },
    ])
    expect(id).toBeTruthy()
  })

  it('keeps timestamps unique when lines arrive together', async () => {
    const { base } = await canvas('Together')
    const chat = base + '/chat'
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, index) => commenter.post(chat, { text: `line ${index}` })),
    )
    expect(responses.map((response) => response.status)).toEqual(Array(10).fill(200))
    const created = await Promise.all(responses.map((response) => response.json()))
    const history = await (await owner.get(chat)).json()
    expect(history).toHaveLength(10)
    expect(new Set(history.map((message: { at: number }) => message.at)).size).toBe(10)
    expect([...history].sort((left, right) => right.at - left.at)).toEqual(history)
    for (const message of created) {
      expect(history.find((stored: { id: string }) => stored.id === message.id)?.at).toBe(message.at)
    }
  })

  it('matches Node on invalid sends, role refusals and the log', async () => {
    const { base } = await canvas('Parity')
    const chat = base + '/chat'
    await owner.post(chat, { text: 'seed' })
    const control = await boot(
      { ...env(), RUST_SERVER_BIN: '', DIAZO_TEST_CANVAS_OWNER: '' },
      undefined,
      inject('templateDir'),
    )
    try {
      const nodeOwner = new Client(control)
      nodeOwner.cookies = owner.cookies
      expect(await (await nodeOwner.get(chat)).json()).toEqual(await (await owner.get(chat)).json())
      const cases: [Client, string, string, unknown?][] = [
        [owner, 'POST', chat, { text: '   ' }],
        [owner, 'POST', chat, { text: 'hi', threadId: 'nope' }],
        [commenter, 'POST', chat, { text: '@Doop x' }],
        [owner, 'POST', chat, { text: 'bad', context: [] }],
        [owner, 'POST', chat, { text: 'bad', context: { frames: ['nope'] } }],
        [new Client(server), 'POST', chat, { text: 'hi' }],
      ]
      for (const [client, method, route, body] of cases) {
        const reference = new Client(control)
        reference.cookies = client.cookies
        const send = async (c: Client) => {
          const response = await c.req(route, { method, body: JSON.stringify(body) })
          return [response.status, await response.text()]
        }
        expect(await send(client), method + ' ' + route + ' ' + JSON.stringify(body)).toEqual(await send(reference))
      }
    } finally {
      control.stop()
      await control.stopped
    }
  })

  it('keeps typed context, refuses missing targets and carries the log in the room', async () => {
    const { id, base } = await canvas('Context')
    const frame = await (
      await owner.post(base + '/frames', { name: 'Home', width: 400, height: 300, html: '<p>Hi</p>' })
    ).json()
    const canvasBody = await (await owner.get(base)).json()
    const pageId = canvasBody.pages[0].id as string
    const chat = base + '/chat'
    await owner.post(chat, { text: 'before the room' })
    const roomMessages: { type: string; chat?: unknown[]; message?: { text: string } }[] = []
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    const live = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws timed out')), 8000)
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data))
        roomMessages.push(msg)
        if (msg.type === 'chat' && msg.message?.text === 'live line') {
          clearTimeout(timer)
          resolve()
        }
      })
      ws.on('error', reject)
    })
    try {
      await new Promise<void>((resolve) => ws.on('open', resolve))
      ws.send(JSON.stringify({ type: 'join', canvasId: id, clientId: 'chat-test', name: 't', kind: 'user' }))
      await until(() => roomMessages.some((m) => m.type === 'init'), 'room init')
      const typed = await owner.post(chat, {
        text: 'pointed',
        context: { frames: [frame.id], pages: [pageId] },
      })
      expect(typed.status).toBe(200)
      expect((await typed.json()).context).toEqual({
        frames: [{ id: frame.id, name: 'Home' }],
        pages: [{ id: pageId, name: canvasBody.pages[0].name }],
      })
      const missing = await owner.post(chat, { text: 'missing', context: { frames: ['nope'], pages: [pageId] } })
      expect([missing.status, await missing.json()]).toEqual([
        400,
        { error: 'not on this canvas: frame nope', missing: ['nope'] },
      ])
      const bad = await owner.post(chat, { text: 'bad', context: [] })
      expect([bad.status, await bad.json()]).toEqual([400, { error: 'context is an object' }])
      const element = await owner.post(chat, {
        text: 'element',
        context: { element: { frameId: frame.id, selector: 'body > p' } },
      })
      expect(element.status).toBe(200)
      expect((await element.json()).context).toEqual({
        element: { frameId: frame.id, selector: 'body > p', label: 'Hi' },
      })
      await owner.post(chat, { text: 'live line' })
      await live
      const init = roomMessages.find((m) => m.type === 'init')!
      expect(Array.isArray(init.chat)).toBe(true)
      expect((init.chat as { text: string }[]).some((m) => m.text === 'before the room')).toBe(true)
    } finally {
      ws.close()
    }
  })
})
