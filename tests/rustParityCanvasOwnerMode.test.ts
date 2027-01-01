/*
 * DIA-60-8: CANVAS_OWNER=rust. The historical round trip Node -> drain ->
 * Rust (edits, room) -> drain -> Node keeps every confirmed edit; failed
 * drains leave the owner in place; a killed Rust makes Node answer 503 and
 * write nothing to the canvas tables.
 */
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer as createTcp, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import pg from 'pg'
import WebSocket from 'ws'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary, startRust, type RustServer } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres, type TestDatabase } from './realPostgres.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })

const binary = rustBinary()
const embedded = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const reviewUrl = process.env.REVIEW_PG_URL ?? ''
const available = Boolean(binary && (embedded || reviewUrl))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-owner-mode-secret-for-tests'
const SECRET = Buffer.alloc(64, 'a')
const NOW = 1_830_000_000_000
const PASSWORD = 'password12345'

const CANVAS_TABLES = [
  'asset_refs',
  'canvas_members',
  'canvas_skills',
  'canvases',
  'comments',
  'components',
  'composition_versions',
  'compositions',
  'design_tokens',
  'frame_versions',
  'frames',
  'guideline_versions',
  'guidelines',
  'memory_references',
  'render_jobs',
  'scene_media',
]

describe.skipIf(!available)('CANVAS_OWNER modes and handover', () => {
  let localPostgres: LocalPostgres | undefined
  let dir: string

  beforeAll(async () => {
    if (!reviewUrl) localPostgres = await startLocalPostgres()
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-owner-mode-'))
  }, 120_000)

  afterAll(async () => {
    await localPostgres?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  async function freshDatabase(): Promise<TestDatabase> {
    return startPostgresDatabase(reviewUrl || localPostgres!.url)
  }

  function versionsFile(name: string): string {
    const file = path.join(dir, `${name}-versions`)
    writeFileSync(file, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 65_536)]))
    return file
  }

  const secretOf = (file: string) => readFileSync(file).subarray(8, 72).toString('latin1')

  const nodeEnv = (db: TestDatabase, file: string) => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH,
    CANVAS_VERSIONS_FILE: file,
    CANVAS_OWNER: 'node',
    RUST_SERVER_BIN: '',
  })

  const bootNode = (db: TestDatabase, file: string) => boot(nodeEnv(db, file), undefined, inject('templateDir'))

  const bootRustOwner = (db: TestDatabase, file: string) =>
    boot({ ...nodeEnv(db, file), CANVAS_OWNER: 'rust', RUST_SERVER_BIN: BIN }, undefined, inject('templateDir'))

  async function signIn(server: Server, email: string): Promise<Client> {
    const client = new Client(server)
    const res = await client.post('/api/auth/sign-in/email', { email, password: PASSWORD })
    expect(res.status, await res.clone().text()).toBe(200)
    return client
  }

  async function drain(base: string, file: string) {
    const res = await fetch(`${base}/internal/canvas-drain`, {
      method: 'POST',
      headers: { 'x-diazo-secret': secretOf(file) },
    })
    return { status: res.status, body: (await res.json()) as { ok: boolean; failed?: unknown[] } }
  }

  const advisoryWaiters = async (db: TestDatabase) => {
    const rows = await db.pg.query<{ n: number }>(
      `select count(*)::int as n
       from pg_locks
       where locktype = 'advisory' and not granted
         and database = (select oid from pg_database where datname = current_database())`,
    )
    return rows[0]?.n ?? 0
  }

  async function pauseCanvasWorkspaceWrites(db: TestDatabase) {
    await db.pg.query(`
      create or replace function test_pause_canvas_workspace_write() returns trigger language plpgsql as $$
      begin
        if NEW.workspace_id is not null then
          perform pg_advisory_xact_lock(hashtext('test:pause-canvas-workspace-write'));
        end if;
        return NEW;
      end $$
    `)
    await db.pg.query('drop trigger if exists test_pause_canvas_workspace_write on canvases')
    await db.pg.query(`
      create trigger test_pause_canvas_workspace_write
        before insert or update of workspace_id on canvases
        for each row execute function test_pause_canvas_workspace_write()
    `)
    const client = new pg.Client({ connectionString: db.pg.url })
    await client.connect()
    await client.query(`select pg_advisory_lock(hashtext('test:pause-canvas-workspace-write'))`)
    let released = false
    const release = async () => {
      if (released) return
      released = true
      await client.query(`select pg_advisory_unlock(hashtext('test:pause-canvas-workspace-write'))`)
      await client.end()
    }
    return {
      release,
      async drop() {
        await release()
        await db.pg.query('drop trigger if exists test_pause_canvas_workspace_write on canvases')
        await db.pg.query('drop function if exists test_pause_canvas_workspace_write()')
      },
    }
  }

  async function pauseWorkspaceDelete(db: TestDatabase) {
    await db.pg.query(`
      create or replace function test_pause_workspace_delete() returns trigger language plpgsql as $$
      begin
        perform pg_advisory_xact_lock(hashtext('test:pause-workspace-delete'));
        return OLD;
      end $$
    `)
    await db.pg.query('drop trigger if exists test_pause_workspace_delete on workspaces')
    await db.pg.query(`
      create trigger test_pause_workspace_delete
        before delete on workspaces
        for each row execute function test_pause_workspace_delete()
    `)
    const client = new pg.Client({ connectionString: db.pg.url })
    await client.connect()
    await client.query(`select pg_advisory_lock(hashtext('test:pause-workspace-delete'))`)
    let released = false
    const release = async () => {
      if (released) return
      released = true
      await client.query(`select pg_advisory_unlock(hashtext('test:pause-workspace-delete'))`)
      await client.end()
    }
    return {
      release,
      async drop() {
        await release()
        await db.pg.query('drop trigger if exists test_pause_workspace_delete on workspaces')
        await db.pg.query('drop function if exists test_pause_workspace_delete()')
      },
    }
  }

  it('round trips Node -> drain -> Rust (edits and room) -> drain -> Node without losing edits', async () => {
    const db = await freshDatabase()
    const file = versionsFile('roundtrip')
    let server: Server | undefined
    try {
      // 1. Node owns the canvas and edits it.
      server = await bootNode(db, file)
      const owner = await new Client(server).signUp('owner@test.dev', 'Owner')
      const created = await owner.post('/api/canvases', { name: 'Flip' })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string; pages: { id: string }[] }
      const pageId = canvas.pages[0]!.id
      const frameRes = await owner.post(`/api/canvases/${canvas.id}/frames`, {
        name: 'Card',
        width: 400,
        height: 300,
        html: '<p>v0</p>',
      })
      expect(frameRes.status).toBe(200)
      const frame = (await frameRes.json()) as { id: string; updatedAt: number }
      const preflight = execFileSync(BIN, ['--preflight'], {
        env: {
          ...process.env,
          DATABASE_URL: db.pg.url,
          PGSSLMODE: '',
          BETTER_AUTH_URL: server.base,
        },
        encoding: 'utf8',
      })
      expect(JSON.parse(preflight)).toMatchObject({ ok: true, refused: [] })
      const nodeDrain = await drain(server.base, file)
      expect(nodeDrain).toEqual({ status: 200, body: { ok: true } })
      const refused = await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Refused', html: '<p>x</p>' })
      expect(refused.status).toBe(503)
      server.stop()
      await server.stopped
      server = undefined

      // 2. Rust owns it: edits, comments, guidelines and the native room.
      server = await bootRustOwner(db, file)
      const rustOwner = await signIn(server, 'owner@test.dev')
      const opened = await rustOwner.get(`/api/canvases/${canvas.id}`)
      expect(opened.status).toBe(200)
      const before = (await opened.json()) as {
        frames: { id: string; name: string; updatedAt: number; html: string }[]
      }
      const current = before.frames.find((f) => f.id === frame.id)!
      expect(current.html).toBe('<p>v0</p>')
      const room = await rustOwner.room(canvas.id)
      try {
        const patched = await rustOwner.patch(`/api/frames/${frame.id}`, {
          expectedUpdatedAt: current.updatedAt,
          name: 'Rust Card',
          html: '<p>rust-edit</p>',
        })
        expect(patched.status, await patched.clone().text()).toBe(200)
        await until(
          () => room.messages.filter((m) => m.type === 'frame:updated').length >= 1,
          'the frame:updated broadcast',
        )
        const comment = await rustOwner.post(`/api/canvases/${canvas.id}/comments`, {
          pageId,
          x: 10,
          y: 20,
          text: 'Rust comment',
        })
        expect(comment.status, await comment.clone().text()).toBe(200)
        await until(() => room.messages.some((m) => m.type === 'comment'), 'the comment broadcast')
        const guideline = await rustOwner.put(`/api/canvases/${canvas.id}/guidelines/brand`, {
          markdown: 'Rust brand',
          title: 'Brand',
        })
        expect(guideline.status, await guideline.clone().text()).toBe(200)
      } finally {
        room.close()
      }

      const rustDrain = await drain(server.base, file)
      expect(rustDrain).toEqual({ status: 200, body: { ok: true } })
      const frozen = await rustOwner.patch(`/api/frames/${frame.id}`, {
        expectedUpdatedAt: current.updatedAt + 1,
        html: '<p>after drain</p>',
      })
      expect(frozen.status).toBe(503)
      expect(await drain(server.base, file)).toEqual({ status: 200, body: { ok: true } })
      server.stop()
      await server.stopped
      server = undefined

      // 3. Back to Node: every confirmed edit is served, and Node edits again.
      server = await bootNode(db, file)
      const nodeOwner = await signIn(server, 'owner@test.dev')
      const afterReturn = await nodeOwner.get(`/api/canvases/${canvas.id}`)
      expect(afterReturn.status).toBe(200)
      const returned = (await afterReturn.json()) as {
        frames: { id: string; name: string; html: string; updatedAt: number }[]
        guidelines?: { name: string; markdown: string }[]
      }
      const edited = returned.frames.find((f) => f.id === frame.id)!
      expect(edited.name).toBe('Rust Card')
      expect(edited.html).toBe('<p>rust-edit</p>')
      expect(returned.guidelines?.some((g) => g.markdown === 'Rust brand')).toBe(true)
      const rows = await db.pg.query<{ name: string; html: string }>('select name, html from frames where id = $1', [
        frame.id,
      ])
      expect(rows).toEqual([{ name: 'Rust Card', html: '<p>rust-edit</p>' }])
      const comments = await db.pg.query<{ text: string }>('select text from comments where canvas_id = $1', [
        canvas.id,
      ])
      expect(comments.map((c) => c.text)).toContain('Rust comment')

      const again = await nodeOwner.patch(`/api/frames/${frame.id}`, {
        expectedUpdatedAt: edited.updatedAt,
        name: 'Node Again',
        html: '<p>node-again</p>',
      })
      expect(again.status, await again.clone().text()).toBe(200)
      const finalCanvas = (await (await nodeOwner.get(`/api/canvases/${canvas.id}`)).json()) as {
        frames: { id: string; name: string; html: string }[]
      }
      expect(finalCanvas.frames.find((f) => f.id === frame.id)).toMatchObject({
        name: 'Node Again',
        html: '<p>node-again</p>',
      })
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('a failed Node drain leaves Node the owner', async () => {
    const db = await freshDatabase()
    const file = versionsFile('node-drain-fail')
    const server = await bootNode(db, file)
    try {
      const owner = await new Client(server).signUp('drain@test.dev', 'Drain')
      const canvas = (await (await owner.post('/api/canvases', { name: 'Drain fails' })).json()) as { id: string }
      const frameRes = await owner.post(`/api/canvases/${canvas.id}/frames`, {
        name: 'Card',
        html: '<p>ok</p>',
      })
      const frame = (await frameRes.json()) as { id: string; updatedAt: number }
      await db.pg.query('create sequence refused_writes')
      await db.pg.query(
        `create or replace function refuse_write() returns trigger language plpgsql as
         $$ begin perform nextval('refused_writes'); raise exception 'refused by test'; end $$`,
      )
      await db.pg.query(
        `create trigger refuse_write before update on frames for each row execute function refuse_write()`,
      )
      try {
        const failedEdit = await owner.patch(`/api/frames/${frame.id}`, { name: 'Refused write' })
        expect([200, 500]).toContain(failedEdit.status)
        await until(
          async () => (await db.pg.query('select 1 from refused_writes where is_called')).length > 0,
          'a refused frame write',
        )
        await sleep(100)
        const failed = await drain(server.base, file)
        expect(failed.status).toBe(503)
        expect(failed.body.ok).toBe(false)
        expect(failed.body.failed?.length).toBeGreaterThan(0)
      } finally {
        await db.pg.query('drop trigger if exists refuse_write on frames')
        await db.pg.query('drop function if exists refuse_write()')
        await db.pg.query('drop sequence if exists refused_writes')
      }
      // Node kept ownership: its writes are accepted again.
      const works = await owner.patch(`/api/frames/${frame.id}`, { name: 'Works again' })
      expect(works.status, await works.clone().text()).toBe(200)
      const canvasNow = (await (await owner.get(`/api/canvases/${canvas.id}`)).json()) as {
        frames: { id: string; name: string }[]
      }
      expect(canvasNow.frames.find((f) => f.id === frame.id)?.name).toBe('Works again')
    } finally {
      server.stop()
      await server.stopped
      await db.remove()
    }
  })

  it('a failed Rust drain leaves Rust the owner', async () => {
    const db = await freshDatabase()
    const file = versionsFile('rust-drain-fail')
    const target = new URL(db.pg.url)
    let armed = false
    let cuts = 0
    const proxy = createTcp((client) => {
      const up = connect(Number(target.port), '127.0.0.1')
      let swallow = false
      let readOnly = false
      client.on('error', () => {})
      up.on('error', () => {})
      client.on('close', () => up.destroy())
      up.on('close', () => client.destroy())
      client.on('data', (chunk) => {
        const text = chunk.toString('latin1')
        if (text.includes('repeatable read read only')) readOnly = true
        if (armed && text.includes('commit\0')) {
          if (readOnly) readOnly = false
          else {
            cuts++
            swallow = true
          }
        }
        up.write(chunk)
      })
      up.on('data', (chunk) => {
        if (swallow) client.destroy()
        else client.write(chunk)
      })
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const proxyUrl = new URL(db.pg.url)
    proxyUrl.port = String((proxy.address() as AddressInfo).port)
    const stub = createServer((_request, response) => response.writeHead(204).end())
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))
    const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
    let rust: RustServer | undefined
    try {
      await db.pg.query(
        `insert into canvases (id, name, pages, created_at, updated_at)
         values ('rust-drain', 'Rust drain', '[{"id":"rust-drain:p1","name":"P1"}]'::jsonb, 1, 2)`,
      )
      await db.pg.query(
        `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
         values ('rust-drain-f', 'rust-drain', 'rust-drain:p1', 'Frame', 0, 0, 100, 100, '<p>seed</p>', 1, 2, 'Seed')`,
      )
      rust = await startRust(BIN, {
        env: {
          DATABASE_URL: proxyUrl.href,
          BETTER_AUTH_SECRET: AUTH,
          BETTER_AUTH_URL: 'http://127.0.0.1:4400',
          NODE_SERVER_URL: stubUrl,
          CANVAS_VERSIONS_FILE: file,
          CANVAS_OWNER: 'rust',
          SMTP_HOST: '',
        },
      })
      const edit = (html: string) =>
        fetch(`http://127.0.0.1:${rust!.port}/internal/canvas-edits`, {
          method: 'POST',
          headers: { 'x-diazo-secret': secretOf(file), 'content-type': 'application/json' },
          body: JSON.stringify({
            op: 'update_frame',
            frameId: 'rust-drain-f',
            patch: { name: html, html: `<p>${html}</p>` },
            by: 'R',
            now: NOW,
          }),
        })
      armed = true
      const cut = await edit('uncertain')
      expect(cut.status).toBe(503)
      expect(cuts).toBeGreaterThan(0)
      armed = false
      const failed = await drain(`http://127.0.0.1:${rust.port}`, file)
      expect(failed.status).toBe(503)
      expect(failed.body.ok).toBe(false)
      expect(failed.body.failed?.[0]).toMatchObject({ table: 'canvas' })
      // Rust kept ownership and accepts writes again.
      const again = await edit('kept')
      expect(again.status, await again.clone().text()).toBe(200)
      const rows = await db.pg.query<{ name: string; html: string }>(
        `select name, html from frames where id = 'rust-drain-f'`,
      )
      expect(rows).toEqual([{ name: 'kept', html: '<p>kept</p>' }])
      expect(await drain(`http://127.0.0.1:${rust.port}`, file)).toEqual({
        status: 200,
        body: { ok: true },
      })
    } finally {
      armed = false
      rust?.child.kill()
      proxy.close()
      stub.close()
      await db.remove()
    }
  })

  it('a killed Rust owner makes Node answer 503 everywhere and write nothing to canvas tables', async () => {
    const db = await freshDatabase()
    const file = versionsFile('killed')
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
    for (const table of CANVAS_TABLES) {
      await db.pg.query(
        `create trigger writer_audit after insert or update or delete on ${table}
         for each row execute function record_writer()`,
      )
    }
    let server: Server | undefined
    try {
      server = await bootRustOwner(db, file)
      const owner = await new Client(server).signUp('killed@test.dev', 'Killed')
      const created = await owner.post('/api/canvases', { name: 'Owned by Rust' })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string; pages: { id: string }[] }
      const frameRes = await owner.post(`/api/canvases/${canvas.id}/frames`, {
        name: 'Card',
        html: '<p>alive</p>',
      })
      expect(frameRes.status).toBe(200)
      const frame = (await frameRes.json()) as { id: string; updatedAt: number }
      const me = await owner.get('/api/me')
      expect(me.status).toBe(200)
      const upload = await owner.req(`/api/canvases/${canvas.id}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'),
      })
      expect(upload.status, await upload.clone().text()).toBe(200)
      const readWhileAlive = await owner.get('/api/runs/whatever')
      expect(readWhileAlive.status).toBe(404)
      expect(await readWhileAlive.json()).toEqual({ error: 'run not found' })
      const offWhileAlive = await owner.post('/api/runs/whatever/stop')
      expect(offWhileAlive.status).toBe(503)
      expect(await offWhileAlive.json()).toEqual({ error: 'not available while Rust owns the canvases' })
      const authors = await db.pg.query<{ writer: string }>('select distinct writer from writer_audit')
      expect(authors.map((row) => row.writer)).toEqual(['rust'])

      const children = execFileSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)
        .map(Number)
      expect(children.length).toBeGreaterThan(0)
      for (const pid of children) process.kill(pid, 'SIGKILL')
      await until(async () => {
        try {
          const res = await fetch(`${server!.base}/healthz`)
          return res.ok && (await res.text()).includes('"runner"')
        } catch {
          return false
        }
      }, 'Node to take the public port after Rust dies')

      const routes: [string, string, unknown?][] = [
        ['GET', `/api/canvases/${canvas.id}`],
        ['GET', '/api/canvases'],
        ['POST', '/api/canvases', { name: 'No' }],
        ['PATCH', `/api/frames/${frame.id}`, { expectedUpdatedAt: frame.updatedAt, html: '<p>no</p>' }],
        ['GET', `/api/frames/${frame.id}`],
        ['GET', `/api/canvases/${canvas.id}/tokens`],
        ['GET', `/api/canvases/${canvas.id}/styleguide.md`],
        ['POST', `/api/canvases/${canvas.id}/comments`, { text: 'no' }],
        ['GET', `/api/canvases/${canvas.id}/chat`],
        ['GET', `/api/canvases/${canvas.id}/guidelines/brand/history`],
      ]
      for (const [method, url, body] of routes) {
        const res = await owner.req(url, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        expect(res.status, `${method} ${url}`).toBe(503)
        const text = await res.text()
        expect(text).not.toContain('Owned by Rust')
      }
      const off = await owner.get('/api/runs/whatever')
      expect(off.status).toBe(503)
      expect(await off.json()).toEqual({ error: 'not available while Rust owns the canvases' })
      const refusedSocket = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${server!.port}/ws`, { headers: { Cookie: owner.header() } })
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
        ws.on('open', () => reject(new Error('a WebSocket must not open on Node in owner mode')))
        ws.on('error', () => {})
      })
      expect(refusedSocket).toBe(503)

      await sleep(1200)
      const stillNode = await fetch(`${server.base}/healthz`).then((res) => res.text())
      expect(stillNode).toContain('"runner"')
      const after = await db.pg.query<{ writer: string }>('select distinct writer from writer_audit')
      expect(after.map((row) => row.writer)).toEqual(['rust'])
      const rows = await db.pg.query<{ name: string; html: string }>('select name, html from frames where id = $1', [
        frame.id,
      ])
      expect(rows).toEqual([{ name: 'Card', html: '<p>alive</p>' }])

      // Restarting as node serves every edit Rust confirmed.
      server.stop()
      await server.stopped
      server = await bootNode(db, file)
      const nodeOwner = await signIn(server, 'killed@test.dev')
      const restarted = await nodeOwner.get(`/api/canvases/${canvas.id}`)
      expect(restarted.status).toBe(200)
      const afterRestart = (await restarted.json()) as {
        frames: { id: string; name: string; html: string }[]
      }
      expect(afterRestart.frames.find((f) => f.id === frame.id)).toMatchObject({
        name: 'Card',
        html: '<p>alive</p>',
      })
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('refuses MCP, libraries and community in owner mode without creating ghost canvases', async () => {
    const db = await freshDatabase()
    const file = versionsFile('mcp-libraries')
    const server = await bootRustOwner(db, file)
    try {
      const owner = await new Client(server).signUp('mcp@test.dev', 'MCP')
      const created = await owner.post('/api/canvases', { name: 'Real canvas' })
      expect(created.status).toBe(200)
      const before = await db.pg.query<{ n: number }>('select count(*)::int as n from canvases')
      const refusals: [string, string, unknown?][] = [
        [
          'POST',
          '/mcp',
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'list_canvases', arguments: {} },
          },
        ],
        [
          'POST',
          '/mcp',
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'create_canvas', arguments: { name: 'Ghost canvas' } },
          },
        ],
        ['GET', '/api/libraries'],
        ['POST', '/api/libraries/new', { name: 'Ghost library' }],
        ['GET', '/api/community'],
        ['GET', '/api/library-curations'],
        ['GET', '/api/home/activity'],
        ['GET', '/api/image-descriptions'],
        ['GET', '/api/webhooks'],
        ['POST', '/webhooks/ext'],
        ['GET', '/api/integrations/linear'],
        ['GET', '/api/speech/voices'],
        ['GET', '/api/blender/status'],
        ['POST', '/ingest/dk_00000000000000000000000000'],
        ['OPTIONS', '/ingest/dk_00000000000000000000000000'],
        ['POST', '/local-agent/mcp/run'],
        ['POST', '/gemini-cloud/mcp/run'],
      ]
      for (const [method, url, body] of refusals) {
        const res = await owner.req(url, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        expect(res.status, `${method} ${url}`).toBe(503)
        expect(await res.json()).toEqual({ error: 'not available while Rust owns the canvases' })
      }
      const after = await db.pg.query<{ n: number }>('select count(*)::int as n from canvases')
      expect(after).toEqual(before)
    } finally {
      server.stop()
      await server.stopped
      await db.remove()
    }
  })

  it('detaches a deleted workspace canvases in Rust and Node serves them again', async () => {
    const db = await freshDatabase()
    const file = versionsFile('workspace-delete')
    let server: Server | undefined
    try {
      server = await bootRustOwner(db, file)
      const owner = await new Client(server).signUp('ws-owner@test.dev', 'Workspace')
      const workspaceRes = await owner.post('/api/workspaces', { name: 'Team copy' })
      expect(workspaceRes.status, await workspaceRes.clone().text()).toBe(200)
      const workspace = (await workspaceRes.json()) as { id: string }
      const canvasRes = await owner.post('/api/canvases', {
        name: 'In workspace',
        workspaceId: workspace.id,
      })
      expect(canvasRes.status, await canvasRes.clone().text()).toBe(200)
      const canvas = (await canvasRes.json()) as { id: string; workspaceId?: string }
      expect(canvas.workspaceId).toBe(workspace.id)
      const inMemory = await owner.get(`/api/canvases/${canvas.id}`)
      expect(inMemory.status).toBe(200)
      expect(((await inMemory.json()) as { workspaceId?: string }).workspaceId).toBe(workspace.id)

      const removed = await owner.delete(`/api/workspaces/${workspace.id}`)
      expect(removed.status, await removed.clone().text()).toBe(200)
      const rows = await db.pg.query<{ workspace_id: string | null }>(
        'select workspace_id from canvases where id = $1',
        [canvas.id],
      )
      expect(rows).toEqual([{ workspace_id: null }])
      const detached = await owner.get(`/api/canvases/${canvas.id}`)
      expect(detached.status).toBe(200)
      expect((await detached.json()) as { workspaceId?: string }).not.toHaveProperty('workspaceId')

      // A successful Rust drain closes workspace deletion too: it detaches canvases.
      const secondRes = await owner.post('/api/workspaces', { name: 'Drained workspace' })
      expect(secondRes.status).toBe(200)
      const second = (await secondRes.json()) as { id: string }
      const secondCanvasRes = await owner.post('/api/canvases', {
        name: 'Still in workspace',
        workspaceId: second.id,
      })
      expect(secondCanvasRes.status).toBe(200)
      const secondCanvas = (await secondCanvasRes.json()) as { id: string }
      const loaded = await owner.get(`/api/canvases/${secondCanvas.id}`)
      expect(loaded.status).toBe(200)
      expect(await drain(server.base, file)).toEqual({ status: 200, body: { ok: true } })
      const refused = await owner.delete(`/api/workspaces/${second.id}`)
      expect(refused.status, await refused.clone().text()).toBe(503)
      expect(await db.pg.query<{ id: string }>('select id from workspaces where id = $1', [second.id])).toEqual([
        { id: second.id },
      ])
      expect(
        await db.pg.query<{ workspace_id: string | null }>('select workspace_id from canvases where id = $1', [
          secondCanvas.id,
        ]),
      ).toEqual([{ workspace_id: second.id }])

      server.stop()
      await server.stopped
      server = await bootNode(db, file)
      const nodeOwner = await signIn(server, 'ws-owner@test.dev')
      const afterReturn = await nodeOwner.get(`/api/canvases/${canvas.id}`)
      expect(afterReturn.status).toBe(200)
      expect((await afterReturn.json()) as { workspaceId?: string }).not.toHaveProperty('workspaceId')
      expect((await nodeOwner.get(`/api/workspaces/${workspace.id}`)).status).toBe(404)
      const secondAfter = await nodeOwner.get(`/api/canvases/${secondCanvas.id}`)
      expect(secondAfter.status).toBe(200)
      expect(((await secondAfter.json()) as { workspaceId?: string }).workspaceId).toBe(second.id)
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('never leaves a canvas in a workspace deleted during a create, move or duplicate', async () => {
    const db = await freshDatabase()
    const file = versionsFile('workspace-races')
    const server = await bootRustOwner(db, file)
    try {
      const owner = await new Client(server).signUp('ws-race@test.dev', 'Race Owner')
      const makeWorkspace = async (name: string) => {
        const res = await owner.post('/api/workspaces', { name })
        expect(res.status, await res.clone().text()).toBe(200)
        return (await res.json()) as { id: string }
      }
      const makeCanvas = async (body: Record<string, unknown>) => {
        const res = await owner.post('/api/canvases', body)
        expect(res.status, await res.clone().text()).toBe(200)
        return (await res.json()) as { id: string; workspaceId?: string }
      }
      const canvasWorkspace = async (id: string) =>
        (
          await db.pg.query<{ workspace_id: string | null }>('select workspace_id from canvases where id = $1', [id])
        ).map((row) => row.workspace_id)
      const workspaceGone = async (id: string) =>
        (await db.pg.query('select id from workspaces where id = $1', [id])).length === 0
      const waitForDeleteOrWaiter = async (settled: () => boolean) =>
        until(
          async () => settled() || (await advisoryWaiters(db)) >= 2,
          'the delete to wait for the canvas write',
          5000,
        )

      {
        const workspace = await makeWorkspace('Race create')
        const pause = await pauseCanvasWorkspaceWrites(db)
        let deleteSettled = false
        try {
          const creating = owner.post('/api/canvases', { name: 'Created during delete', workspaceId: workspace.id })
          await until(async () => (await advisoryWaiters(db)) >= 1, 'the create to pause before inserting', 5000)
          const deleting = owner.delete(`/api/workspaces/${workspace.id}`)
          void deleting.then(
            () => (deleteSettled = true),
            () => (deleteSettled = true),
          )
          await waitForDeleteOrWaiter(() => deleteSettled)
          await pause.release()
          const created = await creating
          expect(created.status, await created.clone().text()).toBe(200)
          const canvas = (await created.json()) as { id: string }
          expect((await deleting).status).toBe(200)
          expect(await workspaceGone(workspace.id)).toBe(true)
          expect(await canvasWorkspace(canvas.id)).toEqual([null])
          const served = await owner.get(`/api/canvases/${canvas.id}`)
          expect(served.status).toBe(200)
          expect((await served.json()) as { workspaceId?: string }).not.toHaveProperty('workspaceId')
        } finally {
          await pause.drop()
        }
      }

      {
        const workspace = await makeWorkspace('Race move')
        const canvas = await makeCanvas({ name: 'Moved during delete' })
        const pause = await pauseCanvasWorkspaceWrites(db)
        let deleteSettled = false
        try {
          const moving = owner.put(`/api/canvases/${canvas.id}/workspace`, { workspaceId: workspace.id })
          await until(async () => (await advisoryWaiters(db)) >= 1, 'the move to pause before updating', 5000)
          const deleting = owner.delete(`/api/workspaces/${workspace.id}`)
          void deleting.then(
            () => (deleteSettled = true),
            () => (deleteSettled = true),
          )
          await waitForDeleteOrWaiter(() => deleteSettled)
          await pause.release()
          const moved = await moving
          expect(moved.status, await moved.clone().text()).toBe(200)
          expect((await deleting).status).toBe(200)
          expect(await workspaceGone(workspace.id)).toBe(true)
          expect(await canvasWorkspace(canvas.id)).toEqual([null])
          const served = await owner.get(`/api/canvases/${canvas.id}`)
          expect(served.status).toBe(200)
          expect((await served.json()) as { workspaceId?: string }).not.toHaveProperty('workspaceId')
        } finally {
          await pause.drop()
        }
      }

      {
        const workspace = await makeWorkspace('Race duplicate')
        const source = await makeCanvas({ name: 'Source during delete', workspaceId: workspace.id })
        const pause = await pauseCanvasWorkspaceWrites(db)
        let deleteSettled = false
        try {
          const duplicating = owner.post(`/api/canvases/${source.id}/duplicate`)
          await until(async () => (await advisoryWaiters(db)) >= 1, 'the copy to pause before inserting', 5000)
          const deleting = owner.delete(`/api/workspaces/${workspace.id}`)
          void deleting.then(
            () => (deleteSettled = true),
            () => (deleteSettled = true),
          )
          await waitForDeleteOrWaiter(() => deleteSettled)
          await pause.release()
          const duplicated = await duplicating
          expect(duplicated.status, await duplicated.clone().text()).toBe(200)
          const copy = (await duplicated.json()) as { id: string; workspaceId?: string }
          expect((await deleting).status).toBe(200)
          expect(await workspaceGone(workspace.id)).toBe(true)
          expect(await canvasWorkspace(source.id)).toEqual([null])
          expect(await canvasWorkspace(copy.id)).toEqual([null])
          const served = await owner.get(`/api/canvases/${copy.id}`)
          expect(served.status).toBe(200)
          expect((await served.json()) as { workspaceId?: string }).not.toHaveProperty('workspaceId')
        } finally {
          await pause.drop()
        }
      }

      const orphans = await db.pg.query(
        `select c.id from canvases c
         left join workspaces w on w.id = c.workspace_id
         where c.workspace_id is not null and w.id is null`,
      )
      expect(orphans).toEqual([])
    } finally {
      server.stop()
      await server.stopped
      await db.remove()
    }
  })

  for (const mode of ['delete', 'leave'] as const) {
    it(`makes a drain wait for a workspace deletion already in progress (${mode})`, async () => {
      const db = await freshDatabase()
      const file = versionsFile(`drain-workspace-${mode}`)
      const server = await bootRustOwner(db, file)
      const pause = await pauseWorkspaceDelete(db)
      let deletion: Promise<Response> | undefined
      try {
        const email = `drain-${mode}@test.dev`
        const owner = await new Client(server).signUp(email, 'Drain Owner')
        const workspaceRes = await owner.post('/api/workspaces', { name: `Drain ${mode}` })
        expect(workspaceRes.status, await workspaceRes.clone().text()).toBe(200)
        const workspace = (await workspaceRes.json()) as { id: string }
        const canvasRes = await owner.post('/api/canvases', { name: `Inside ${mode}`, workspaceId: workspace.id })
        expect(canvasRes.status, await canvasRes.clone().text()).toBe(200)
        const canvas = (await canvasRes.json()) as { id: string }
        expect((await owner.get(`/api/canvases/${canvas.id}`)).status).toBe(200)

        if (mode === 'delete') {
          deletion = owner.delete(`/api/workspaces/${workspace.id}`)
        } else {
          const [me] = await db.pg.query<{ id: string }>('select id from "user" where email = $1', [email])
          deletion = fetch(
            `${server.base}/internal/workspaces/${encodeURIComponent(workspace.id)}/members/${encodeURIComponent(me!.id)}`,
            { method: 'DELETE', headers: { 'x-diazo-secret': secretOf(file) } },
          )
        }
        await until(
          async () => (await advisoryWaiters(db)) >= 1,
          'the workspace delete to pause in its transaction',
          5000,
        )

        let drainSettled = false
        const draining = drain(server.base, file).then((result) => {
          drainSettled = true
          return result
        })
        await sleep(250)
        expect(drainSettled, 'the drain must wait for the workspace deletion').toBe(false)

        await pause.release()
        const deleted = await deletion
        expect(deleted.status, await deleted.text()).toBe(200)
        expect(await draining).toEqual({ status: 200, body: { ok: true } })
        expect(await db.pg.query('select id from workspaces where id = $1', [workspace.id])).toEqual([])
        expect(
          await db.pg.query<{ workspace_id: string | null }>('select workspace_id from canvases where id = $1', [
            canvas.id,
          ]),
        ).toEqual([{ workspace_id: null }])
      } finally {
        await pause.release().catch(() => {})
        await deletion?.catch(() => {})
        await pause.drop().catch(() => {})
        server.stop()
        await server.stopped
        await db.remove()
      }
    })
  }

  it('replays a refused batch one edit at a time', async () => {
    const db = await freshDatabase()
    const file = versionsFile('batch-refused')
    const server = await bootRustOwner(db, file)
    try {
      const owner = await new Client(server).signUp('batch-refused@test.dev', 'Batch Owner')
      const canvasRes = await owner.post('/api/canvases', { name: 'Refused batch' })
      expect(canvasRes.status, await canvasRes.clone().text()).toBe(200)
      const canvas = (await canvasRes.json()) as { id: string }
      const ids: string[] = []
      for (let i = 0; i < 8; i++) {
        const res = await owner.post(`/api/canvases/${canvas.id}/frames`, {
          name: `f${i}`,
          width: 100,
          height: 100,
          html: '<p>x</p>',
        })
        expect(res.status, await res.clone().text()).toBe(200)
        ids.push(((await res.json()) as { id: string }).id)
      }
      const holder = new pg.Client({ connectionString: db.pg.url })
      await holder.connect()
      try {
        await holder.query('begin')
        await holder.query(`select pg_advisory_xact_lock(hashtextextended('canvas:' || $1, 0))`, [canvas.id])
        const answers = ids.map((id, i) =>
          owner.patch(`/api/frames/${id}`, i === 4 ? { name: 'bad\u0000name' } : { x: 10 + i }),
        )
        await sleep(500)
        await holder.query('commit')
        const statuses = (await Promise.all(answers)).map((answer) => answer.status)
        expect(statuses.filter((status) => status === 200)).toHaveLength(7)
        expect(statuses.filter((status) => status !== 200)).toHaveLength(1)
      } finally {
        await holder.end()
      }
      const rows = await db.pg.query<{ id: string; x: number }>('select id, x from frames where canvas_id = $1', [
        canvas.id,
      ])
      for (const [i, id] of ids.entries()) {
        if (i === 4) continue
        expect(rows.find((row) => row.id === id)?.x).toBe(10 + i)
      }
    } finally {
      server.stop()
      await server.stopped
      await db.remove()
    }
  })
})
