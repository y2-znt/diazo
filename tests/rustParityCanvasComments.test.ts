/*
 * DIA-207: comments in the Rust owner. Mentions (picked people and resident
 * roles), the resident task meter and its refunds, retry, and the email and
 * webhook notifications Node sends for comments Rust committed.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres } from './realPostgres.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = Boolean(binary && (url || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-comments-secret-for-tests'
const PASSWORD = 'password12345'

interface Mail {
  to: string[]
  raw: string
}

interface Smtp {
  port: number
  messages: Mail[]
  close(): Promise<void>
}

async function startSmtp(): Promise<Smtp> {
  const messages: Mail[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.write('220 localhost ESMTP\r\n')
    let buffer = ''
    let data = ''
    let rcpts: string[] = []
    let inData = false
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n')
          if (end === -1) return
          data += buffer.slice(0, end)
          buffer = buffer.slice(end + 5)
          inData = false
          messages.push({ to: rcpts, raw: data })
          rcpts = []
          data = ''
          socket.write('250 OK\r\n')
          continue
        }
        const at = buffer.indexOf('\r\n')
        if (at === -1) return
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 2)
        const upper = line.toUpperCase()
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-localhost\r\n250 OK\r\n')
        } else if (upper.startsWith('MAIL FROM')) {
          rcpts = []
          socket.write('250 OK\r\n')
        } else if (upper.startsWith('RCPT TO')) {
          rcpts.push(line)
          socket.write('250 OK\r\n')
        } else if (upper === 'DATA') {
          inData = true
          data = ''
          socket.write('354 End data\r\n')
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n')
          socket.end()
          return
        } else {
          socket.write('250 OK\r\n')
        }
      }
    })
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    messages,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

interface Hook {
  url: string
  bodies: { type: string; [key: string]: unknown }[]
  close(): Promise<void>
}

async function startHook(): Promise<Hook> {
  const bodies: Hook['bodies'] = []
  const server: HttpServer = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      try {
        bodies.push(JSON.parse(raw) as Hook['bodies'][number])
      } catch {
        /* not a JSON body */
      }
      res.writeHead(204).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/hook`,
    bodies,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe.skipIf(!available)('Rust canvas comments on Postgres', () => {
  let local: LocalPostgres | undefined
  let db: Awaited<ReturnType<typeof startPostgresDatabase>>
  let server: Server
  let smtp: Smtp
  let hook: Hook
  let owner: Client
  let alex1: Client
  let alex2: Client
  let commenter: Client
  let alex1Id: string
  let alex2Id: string
  let commenterId: string
  const env = () => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtp.port),
    SMTP_SECURE: 'false',
    EMAIL_FROM: 'Diazo <no-reply@test.dev>',
    REQUIRE_EMAIL_VERIFICATION: 'false',
    BETTER_AUTH_SECRET: AUTH,
    DIAZO_TEST_CANVAS_OWNER: '1',
    DIAZO_TEST_CANVAS_LOAD: '1',
    RESIDENT_TASK_LIMIT: '20',
    WEBHOOK_ALLOW_PRIVATE_URLS: 'true',
    ANTHROPIC_API_KEY: '',
    OPENAI_API_KEY: '',
    GEMINI_API_KEY: '',
    ...(BIN ? { RUST_SERVER_BIN: BIN } : {}),
  })

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    db = await startPostgresDatabase(url || local!.url)
    smtp = await startSmtp()
    hook = await startHook()
    await db.pg.query('create table writer_audit (tbl text, op text, writer text)')
    await db.pg.query(
      `create function record_writer() returns trigger language plpgsql as $$
       begin
         insert into writer_audit values (
           tg_table_name,
           tg_op,
           case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end);
         return coalesce(new, old);
       end $$`,
    )
    await db.pg.query(
      `create trigger writer_audit_comments after insert or update or delete on comments
       for each row execute function record_writer()`,
    )
    server = await boot(env(), undefined, inject('templateDir'))
    owner = await new Client(server).signUp('comments-owner@test.dev', 'Owner')
    alex1 = await new Client(server).signUp('alex1@test.dev', 'Alex Kim')
    alex2 = await new Client(server).signUp('alex2@test.dev', 'Alex Kim')
    commenter = await new Client(server).signUp('commenter@test.dev', 'Commenter')
    alex1Id = (await db.pg.query<{ id: string }>('select id from "user" where email=$1', ['alex1@test.dev']))[0]!.id
    alex2Id = (await db.pg.query<{ id: string }>('select id from "user" where email=$1', ['alex2@test.dev']))[0]!.id
    commenterId = (
      await db.pg.query<{ id: string }>('select id from "user" where email=$1', ['commenter@test.dev'])
    )[0]!.id
    expect(alex1Id).toBeTruthy()
    expect(alex2Id).toBeTruthy()
    expect(commenterId).toBeTruthy()
  })

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await smtp?.close()
    await hook?.close()
    await db?.remove()
    await local?.stop()
  })

  async function canvas(name: string, members: Client[] = []) {
    const created = await owner.post('/api/canvases', { name })
    expect(created.status, await created.clone().text()).toBe(200)
    const c = (await created.json()) as { id: string; pages: { id: string }[] }
    for (const member of members) {
      const added = await owner.post(`/api/canvases/${c.id}/members`, {
        email: member === alex1 ? 'alex1@test.dev' : member === alex2 ? 'alex2@test.dev' : 'commenter@test.dev',
      })
      expect(added.status, await added.clone().text()).toBe(200)
    }
    const frameRes = await owner.post(`/api/canvases/${c.id}/frames`, {
      name: 'Hero',
      width: 400,
      height: 300,
      html: '<h1>Hi</h1><p>Text</p>',
    })
    expect(frameRes.status, await frameRes.clone().text()).toBe(200)
    const frame = (await frameRes.json()) as { id: string }
    return { id: c.id, pageId: c.pages[0]!.id, frame, base: `/api/canvases/${c.id}` }
  }

  const allowance = async (client: Client) =>
    (await (await client.get('/api/agent-allowance')).json()) as { used: number; limit: number }

  it('resolves picked people, ignores an unpicked duplicate name, and emails mentions at once', async () => {
    const c = await canvas('Mentions', [alex1, alex2])
    const before = smtp.messages.length
    const picked = await owner.post(`/api/frames/${c.frame.id}/comments`, {
      selector: 'body > h1',
      snippet: '<h1>Hi</h1>',
      text: '@Alex Kim please check the spacing',
      mentions: [alex2Id],
    })
    expect(picked.status, await picked.clone().text()).toBe(200)
    expect((await picked.json()).forAgent).toBeUndefined()
    await until(() => smtp.messages.slice(before).some((m) => m.raw.includes('alex2@test.dev')), 'mention email')
    const sent = smtp.messages.slice(before)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.to.join(' ')).toContain('alex2@test.dev')
    expect(sent[0]!.raw).toContain('mentioned you in')
    expect(sent[0]!.raw).toContain(`/c/${c.id}`)

    /* the same name with no picker choice reaches nobody */
    const ambiguousBefore = smtp.messages.length
    const ambiguous = await owner.post(`/api/frames/${c.frame.id}/comments`, {
      selector: 'body > h1',
      snippet: '<h1>Hi</h1>',
      text: '@Alex Kim second note',
    })
    expect(ambiguous.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(smtp.messages.slice(ambiguousBefore)).toEqual([])

    /* a person in the thread who is not a member can still be mentioned */
    const visitor = await owner.post(`/api/canvases/${c.id}/comments`, {
      pageId: c.pageId,
      x: 5,
      y: 6,
      text: 'Gap here',
    })
    const root = await visitor.json()
    await owner.patch(c.base, { linkAccess: 'comment' })
    const guest = await commenter.post(`/api/comments/${root.id}/replies`, { text: 'Nice' })
    expect(guest.status).toBe(200)
    const replyBefore = smtp.messages.length
    const tagged = await owner.post(`/api/comments/${root.id}/replies`, {
      text: 'Thanks @Commenter',
      mentions: [commenterId],
    })
    expect(tagged.status, await tagged.clone().text()).toBe(200)
    const tag = await tagged.json()
    expect(tag.parentId).toBe(root.id)
    await until(
      () => smtp.messages.slice(replyBefore).some((m) => m.raw.includes('commenter@test.dev')),
      'thread author mention email',
    )
  })

  it('meters resident role mentions, refuses comment-only agents, and retries through Rust', async () => {
    const c = await canvas('Metered', [alex1])
    await owner.patch(c.base, { linkAccess: 'comment' })
    const before = await allowance(owner)
    const refused = await commenter.post(`/api/frames/${c.frame.id}/comments`, {
      selector: 'body > h1',
      snippet: '<h1>Hi</h1>',
      text: '@Doop make it bigger',
    })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: 'asking an agent to change the canvas needs edit access' })
    expect((await allowance(owner)).used).toBe(before.used)

    const roleAndPerson = await owner.post(`/api/frames/${c.frame.id}/comments`, {
      selector: 'body > h1',
      snippet: '<h1>Hi</h1>',
      text: '@Doop make it bigger with @Alex Kim',
      mentions: [alex1Id],
    })
    expect(roleAndPerson.status, await roleAndPerson.clone().text()).toBe(200)
    const root = await roleAndPerson.json()
    expect(root).toMatchObject({ forAgent: true, targetAgent: 'Diazo' })
    expect((await allowance(owner)).used).toBe(before.used + 1)
    await until(() => smtp.messages.some((m) => m.raw.includes('alex1@test.dev')), 'mention with role')

    /* a reply mentioning a role is metered like a fresh comment */
    const reply = await owner.post(`/api/comments/${root.id}/replies`, { text: '@brand check the tone' })
    expect(reply.status, await reply.clone().text()).toBe(200)
    expect(await reply.json()).toMatchObject({ forAgent: true, targetAgent: 'Brand Compliance' })
    expect((await allowance(owner)).used).toBe(before.used + 2)

    /* retry metering and clearing a failed ask */
    const writer = new pg.Client({ connectionString: db.pg.url })
    await writer.connect()
    try {
      await writer.query('begin')
      await writer.query("set local statement_timeout='4s'")
      await writer.query("update comments set failed_at=1, failure_reason='boom' where id=$1", [root.id])
      await writer.query('commit')
    } finally {
      await writer.end()
    }
    const retried = await owner.post(`/api/comments/${root.id}/retry`)
    expect(retried.status, await retried.clone().text()).toBe(200)
    expect(await retried.json()).toMatchObject({ id: root.id, forAgent: true, targetAgent: 'Diazo' })
    expect(await db.pg.query('select failed_at, failure_reason from comments where id=$1', [root.id])).toEqual([
      { failed_at: null, failure_reason: null },
    ])
    expect((await allowance(owner)).used).toBe(before.used + 3)
    const plain = await (
      await owner.post(`/api/canvases/${c.id}/comments`, { pageId: c.pageId, x: 3, y: 4, text: 'Plain note' })
    ).json()
    const stillOpen = await owner.post(`/api/comments/${plain.id}/retry`)
    expect(stillOpen.status).toBe(200)
    expect((await allowance(owner)).used).toBe(before.used + 3)
    const resolved = await owner.post(`/api/comments/${plain.id}/resolve`)
    expect(resolved.status).toBe(200)
    const empty = await owner.post(`/api/comments/${plain.id}/retry`)
    expect(empty.status).toBe(200)
    expect(await empty.text()).toBe('')
    expect((await allowance(owner)).used).toBe(before.used + 3)
  })

  it('returns 403 resident_limit when the free task meter is spent', async () => {
    const c = await canvas('Limit')
    const limited = await new Client(server).signUp('limited@test.dev', 'Limited')
    const added = await owner.post(`/api/canvases/${c.id}/members`, { email: 'limited@test.dev' })
    expect(added.status).toBe(200)
    for (let i = 0; i < 20; i++) {
      const res = await limited.post(`/api/frames/${c.frame.id}/comments`, {
        selector: 'body > h1',
        snippet: '<h1>Hi</h1>',
        text: `@Doop ask ${i}`,
      })
      expect(res.status, await res.clone().text()).toBe(200)
    }
    const before = await db.pg.query<{ n: number }>('select count(*)::int as n from comments where canvas_id=$1', [
      c.id,
    ])
    const refused = await limited.post(`/api/frames/${c.frame.id}/comments`, {
      selector: 'body > h1',
      snippet: '<h1>Hi</h1>',
      text: '@Doop one too many',
    })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: 'resident_limit', used: 20, limit: 20 })
    expect(await db.pg.query('select id from comments where canvas_id=$1', [c.id])).toHaveLength(before[0]!.n)
  })

  it('refunds a reply task when the thread closes while the meter is written', async () => {
    const c = await canvas('Race')
    const root = await (
      await owner.post(`/api/canvases/${c.id}/comments`, {
        pageId: c.pageId,
        x: 1,
        y: 2,
        text: 'Race root',
      })
    ).json()
    const before = await allowance(owner)
    const locker = new pg.Client({ connectionString: db.pg.url })
    await locker.connect()
    try {
      await locker.query('begin')
      await locker.query('select used from resident_usage where user_id=$1 for update', [
        (await db.pg.query<{ id: string }>('select id from "user" where email=$1', ['comments-owner@test.dev']))[0]!.id,
      ])
      const pending = owner.post(`/api/comments/${root.id}/replies`, { text: '@Doop close race' })
      await new Promise((resolve) => setTimeout(resolve, 250))
      const closed = await owner.post(`/api/comments/${root.id}/resolve`)
      expect(closed.status).toBe(200)
      await locker.query('commit')
      const refused = await pending
      expect(refused.status, await refused.clone().text()).toBe(409)
      expect(await refused.json()).toEqual({ error: 'thread resolved meanwhile' })
    } finally {
      await locker.query('rollback').catch(() => {})
      await locker.end()
    }
    expect((await allowance(owner)).used).toBe(before.used)
    expect(await db.pg.query('select id from comments where parent_id=$1', [root.id])).toEqual([])
  })

  it('refunds a canvas comment task when its anchor is no longer valid', async () => {
    const c = await canvas('CanvasRefund')
    const before = await allowance(owner)
    const failed = await owner.post(`/api/canvases/${c.id}/comments`, {
      pageId: c.pageId,
      x: 1,
      y: 2,
      timeStart: 2,
      timeEnd: 1,
      text: '@Doop invalid range',
    })
    expect(failed.status, await failed.clone().text()).toBe(409)
    expect(await failed.json()).toEqual({ error: 'page removed meanwhile' })
    expect((await allowance(owner)).used).toBe(before.used)
    expect(await db.pg.query('select id from comments where canvas_id=$1', [c.id])).toEqual([])
  })

  it('sends the same webhook events Node sends and never writes comments from Node', async () => {
    const c = await canvas('Hooks', [alex2])
    const registered = await owner.post('/api/webhooks', {
      url: hook.url,
      events: ['comment.created', 'comment.replied', 'comment.resolved'],
    })
    expect(registered.status, await registered.clone().text()).toBe(200)
    const at = hook.bodies.length
    const created = await owner.post(`/api/frames/${c.frame.id}/comments`, {
      selector: 'body > p',
      snippet: '<p>Text</p>',
      text: 'Webhook root',
    })
    expect(created.status, await created.clone().text()).toBe(200)
    const root = await created.json()
    const replied = await owner.post(`/api/comments/${root.id}/replies`, { text: 'Webhook reply' })
    expect(replied.status).toBe(200)
    const resolved = await owner.post(`/api/comments/${root.id}/resolve`)
    expect(resolved.status).toBe(200)
    await until(
      () =>
        hook.bodies.slice(at).filter((b) => ['comment.created', 'comment.replied', 'comment.resolved'].includes(b.type))
          .length >= 3,
      'comment webhook deliveries',
    )
    const events = hook.bodies
      .slice(at)
      .filter((b) => ['comment.created', 'comment.replied', 'comment.resolved'].includes(b.type))
    const byType = new Map(events.map((e) => [e.type, e]))
    expect(byType.get('comment.created')).toMatchObject({
      actor: { name: 'Owner', kind: 'user' },
      comment: { id: root.id, text: 'Webhook root', parentId: null },
      frame: { id: c.frame.id, name: 'Hero' },
      canvas: { id: c.id, name: 'Hooks' },
    })
    expect(byType.get('comment.replied')).toMatchObject({
      actor: { name: 'Owner', kind: 'user' },
      comment: { text: 'Webhook reply', parentId: root.id },
      frame: { id: c.frame.id, name: 'Hero' },
    })
    expect(byType.get('comment.resolved')).toMatchObject({
      actor: { name: 'Owner' },
      comment: { id: root.id, resolvedBy: 'Owner' },
    })
    const writers = await db.pg.query<{ writer: string }>('select distinct writer from writer_audit where tbl=$1', [
      'comments',
    ])
    expect(writers.map((row) => row.writer)).toEqual(['rust'])
  })

  it('notifies and keeps every comment write in Rust under CANVAS_OWNER=rust', async () => {
    const ownerDb = await startPostgresDatabase(url || local!.url)
    const dir = mkdtempSync(path.join(tmpdir(), 'diazo-comments-owner-'))
    const file = path.join(dir, 'versions')
    writeFileSync(file, '')
    let ownerServer: Server | undefined
    try {
      await ownerDb.pg.query('create table writer_audit (tbl text, op text, writer text)')
      await ownerDb.pg.query(
        `create function record_writer() returns trigger language plpgsql as $$
         begin
           insert into writer_audit values (
             tg_table_name,
             tg_op,
             case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end);
           return coalesce(new, old);
         end $$`,
      )
      await ownerDb.pg.query(
        `create trigger writer_audit_comments after insert or update or delete on comments
         for each row execute function record_writer()`,
      )
      ownerServer = await boot(
        {
          ...env(),
          DATABASE_URL: ownerDb.pg.url,
          CANVAS_OWNER: 'rust',
          CANVAS_VERSIONS_FILE: file,
          DIAZO_TEST_CANVAS_OWNER: '',
          DIAZO_TEST_CANVAS_LOAD: '',
        },
        undefined,
        inject('templateDir'),
      )
      const own = new Client(ownerServer)
      const signed = await own.post('/api/auth/sign-up/email', {
        email: 'owner-mode@test.dev',
        password: PASSWORD,
        name: 'Mode Owner',
      })
      expect(signed.status, await signed.clone().text()).toBe(200)
      const friend = new Client(ownerServer)
      const friendSignup = await friend.post('/api/auth/sign-up/email', {
        email: 'owner-mode-friend@test.dev',
        password: PASSWORD,
        name: 'Mode Friend',
      })
      expect(friendSignup.status, await friendSignup.clone().text()).toBe(200)
      const friendId = (
        await ownerDb.pg.query<{ id: string }>('select id from "user" where email=$1', ['owner-mode-friend@test.dev'])
      )[0]!.id
      const created = await own.post('/api/canvases', { name: 'Owner Board' })
      expect(created.status, await created.clone().text()).toBe(200)
      const c = (await created.json()) as { id: string; pages: { id: string }[] }
      expect((await own.post(`/api/canvases/${c.id}/members`, { email: 'owner-mode-friend@test.dev' })).status).toBe(
        200,
      )
      const frameRes = await own.post(`/api/canvases/${c.id}/frames`, {
        name: 'Hero',
        width: 400,
        height: 300,
        html: '<h1>Hi</h1>',
      })
      expect(frameRes.status, await frameRes.clone().text()).toBe(200)
      const frame = (await frameRes.json()) as { id: string }
      const before = smtp.messages.length
      const mention = await own.post(`/api/frames/${frame.id}/comments`, {
        selector: 'body > h1',
        snippet: '<h1>Hi</h1>',
        text: '@Mode Friend look here',
        mentions: [friendId],
      })
      expect(mention.status, await mention.clone().text()).toBe(200)
      expect(await mention.json()).toMatchObject({ from: 'Mode Owner', text: '@Mode Friend look here' })
      await until(
        () => smtp.messages.slice(before).some((m) => m.raw.includes('owner-mode-friend@test.dev')),
        'owner mode mention email',
      )

      const plainRes = await own.post(`/api/canvases/${c.id}/comments`, {
        pageId: c.pages[0]!.id,
        x: 4,
        y: 5,
        text: 'Plain thread',
      })
      expect(plainRes.status, await plainRes.clone().text()).toBe(200)
      const plain = await plainRes.json()
      const reply = await own.post(`/api/comments/${plain.id}/replies`, { text: 'A reply' })
      expect(reply.status, await reply.clone().text()).toBe(200)
      const resolved = await own.post(`/api/comments/${plain.id}/resolve`)
      expect(resolved.status, await resolved.clone().text()).toBe(200)
      expect(await resolved.json()).toMatchObject({ id: plain.id, resolvedBy: 'Mode Owner' })

      const writers = await ownerDb.pg.query<{ writer: string }>(
        'select distinct writer from writer_audit where tbl=$1',
        ['comments'],
      )
      expect(writers.map((row) => row.writer)).toEqual(['rust'])
    } finally {
      if (ownerServer) {
        ownerServer.stop()
        await ownerServer.stopped
      }
      await ownerDb.remove()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
