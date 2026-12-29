/*
 * ADR 0019, step 2 over HTTP: while Node drains (and once drained, until the
 * handover or a resume) canvas writes get 503 and nothing new is written;
 * the drain answers ok or lists what did not land. Needs the programs of
 * Postgres: EMBEDDED_POSTGRES_BIN=$(node scripts/fetch-postgres.mjs).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import { boot, Client, until, type Server } from './harness.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

const bin = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!bin)('the canvas drain over HTTP', () => {
  let data: string
  let dir: string
  let versions: string
  let server: Server
  let database: pg.Client
  let owner: Client
  let secret: string

  const internal = (pathname: string, init: RequestInit = {}) =>
    fetch(`${server.base}${pathname}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'x-diazo-secret': secret, ...init.headers },
    })

  beforeAll(async () => {
    data = mkdtempSync(path.join(tmpdir(), 'diazo-drain-http-'))
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-drain-http-env-'))
    versions = path.join(dir, 'versions')
    const url = await startEmbedded(bin, data, async () => {})
    server = await boot(
      { DATABASE_URL: url, CANVAS_VERSIONS_FILE: versions, EMBEDDED_POSTGRES_BIN: '', DOOP_RUNNER_GRACE_MS: '1000' },
      undefined,
      inject('templateDir'),
    )
    secret = readFileSync(versions).toString('latin1', 8, 72)
    database = new pg.Client(url)
    await database.connect()
    owner = await new Client(server).signUp('drain-http@test.dev', 'Drain')
  })

  afterEach(async () => {
    await database.query('drop trigger if exists drain_http_refuse_frames on frames')
    await database.query('drop function if exists drain_http_refuse_frames()')
    await database.query('drop trigger if exists drain_http_slow_frames on frames')
    await database.query('drop function if exists drain_http_slow_frames()')
    await database.query('drop trigger if exists drain_http_blip_canvases on canvases')
    await database.query('drop function if exists drain_http_blip_canvases()')
    await internal('/internal/canvas-drain/resume', { method: 'POST' })
  })

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.end()
    await stopEmbedded()
    if (data) rmSync(data, { recursive: true, force: true })
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  async function makeFrame(name: string, html: string) {
    const c = (await (await owner.post('/api/canvases', { name: `Drain ${name}` })).json()) as { id: string }
    const res = await owner.post(`/api/canvases/${c.id}/frames`, { name, html })
    expect(res.status).toBe(200)
    const frame = (await res.json()) as { id: string }
    await until(async () => {
      const row = await database.query('select html from frames where id = $1', [frame.id])
      return row.rows[0]?.html === html
    }, 'the first frame write to land')
    return { canvasId: c.id, frameId: frame.id }
  }

  const savedHtml = async (frameId: string) => {
    const row = await database.query('select html from frames where id = $1', [frameId])
    return row.rows[0]?.html as string | undefined
  }

  it('answers 503 during the drain, writes nothing new, then accepts writes again after a resume', async () => {
    const { frameId } = await makeFrame('During', '<h1>v1</h1>')
    await database.query(
      `create function drain_http_slow_frames() returns trigger language plpgsql as $$
       begin
         if new.id = '${frameId}' then perform pg_sleep(1.5); end if;
         return new;
       end $$`,
    )
    await database.query(
      'create trigger drain_http_slow_frames before update on frames for each row execute function drain_http_slow_frames()',
    )
    const edited = await owner.patch(`/api/frames/${frameId}`, { html: '<h1>v2 before drain</h1>' })
    expect(edited.status).toBe(200)

    let drainSettled = false
    const draining = internal('/internal/canvas-drain', { method: 'POST' }).then(async (res) => {
      drainSettled = true
      return { status: res.status, body: (await res.json()) as unknown }
    })
    await sleep(300)
    const refused = await owner.patch(`/api/frames/${frameId}`, { html: '<h1>must not land</h1>' })
    expect(refused.status).toBe(503)
    const refusedCreate = await owner.post('/api/canvases', { name: 'must not be created' })
    expect(refusedCreate.status).toBe(503)
    expect(drainSettled).toBe(false)

    const drained = await draining
    expect(drained).toEqual({ status: 200, body: { ok: true } })
    expect(await savedHtml(frameId)).toBe('<h1>v2 before drain</h1>')
    const shown = (await (await owner.get(`/api/frames/${frameId}`)).json()) as { html: string }
    expect(shown.html).toBe('<h1>v2 before drain</h1>')

    const afterDrain = await owner.patch(`/api/frames/${frameId}`, { html: '<h1>still refused</h1>' })
    expect(afterDrain.status).toBe(503)
    expect(await savedHtml(frameId)).toBe('<h1>v2 before drain</h1>')

    const resumed = await internal('/internal/canvas-drain/resume', { method: 'POST' })
    expect(resumed.status).toBe(200)
    const accepted = await owner.patch(`/api/frames/${frameId}`, { html: '<h1>v3 after resume</h1>' })
    expect(accepted.status).toBe(200)
    await until(async () => (await savedHtml(frameId)) === '<h1>v3 after resume</h1>', 'the resumed write to land')
  })

  it('lists a refused table, resumes owner on failure, then drains cleanly once the refusal is lifted', async () => {
    const { frameId } = await makeFrame('Refused', '<h1>refused v1</h1>')
    await database.query(
      `create function drain_http_refuse_frames() returns trigger language plpgsql as $$
       begin
         if new.id = '${frameId}' then raise exception 'frames refused over http' using errcode = 'P0001'; end if;
         return new;
       end $$`,
    )
    await database.query(
      'create trigger drain_http_refuse_frames before update on frames for each row execute function drain_http_refuse_frames()',
    )
    const edited = await owner.patch(`/api/frames/${frameId}`, { html: '<h1>refused v2</h1>' })
    expect(edited.status).toBe(200)

    const failed = await internal('/internal/canvas-drain', { method: 'POST' })
    expect(failed.status).toBe(503)
    const body = (await failed.json()) as { ok: boolean; failed: Array<{ table: string; error: string }> }
    expect(body.ok).toBe(false)
    expect(body.failed).toContainEqual({
      table: 'frames',
      error: expect.stringContaining('frames refused over http'),
    })

    const accepted = await owner.patch(`/api/frames/${frameId}`, { html: '<h1>owner again</h1>' })
    expect(accepted.status).toBe(200)

    await database.query('drop trigger drain_http_refuse_frames on frames')
    await database.query('drop function drain_http_refuse_frames()')
    const drained = await internal('/internal/canvas-drain', { method: 'POST' })
    expect(drained.status).toBe(200)
    expect(await drained.json()).toEqual({ ok: true })
    expect(await savedHtml(frameId)).toBe('<h1>owner again</h1>')
  })

  it('waits for a non-read request already inside before sealing (slow body PATCH)', async () => {
    const { frameId } = await makeFrame('SlowBody', '<h1>v1</h1>')
    const cookie = [...owner.cookies.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
    const body = JSON.stringify({ html: '<h1>v2</h1>' })
    const url = new URL(server.base)
    let answer: { status?: number } = {}
    const sent = new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: url.hostname,
          port: url.port,
          path: `/api/frames/${frameId}`,
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
            cookie,
          },
        },
        (res) => {
          res.resume()
          res.on('end', () => {
            answer = { status: res.statusCode }
            resolve()
          })
        },
      )
      req.on('error', reject)
      req.write(body.slice(0, 5))
      void sleep(800).then(() => req.end(body.slice(5)))
    })
    await sleep(300)

    const drained = await internal('/internal/canvas-drain', { method: 'POST' })
    const drainedBody = await drained.json()
    await sent

    expect(answer.status).toBe(200)
    expect(drained.status).toBe(200)
    expect(drainedBody).toEqual({ ok: true })
    expect(await savedHtml(frameId)).toBe('<h1>v2</h1>')
    const shown = (await (await owner.get(`/api/frames/${frameId}`)).json()) as { html: string }
    expect(shown.html).toBe('<h1>v2</h1>')
    await internal('/internal/canvas-drain/resume', { method: 'POST' })
    expect(await savedHtml(frameId)).toBe('<h1>v2</h1>')
  })

  it('answers 404 for a bad or empty secret on both internal routes and keeps accepting writes', async () => {
    const status = async (pathname: string, secret: string) =>
      (
        await fetch(`${server.base}${pathname}`, {
          method: 'POST',
          headers: { 'x-diazo-secret': secret },
        })
      ).status
    expect([
      await status('/internal/canvas-drain', 'nope'),
      await status('/internal/canvas-drain/resume', 'nope'),
      await status('/internal/canvas-drain', ''),
      await status('/internal/canvas-drain/resume', ''),
    ]).toEqual([404, 404, 404, 404])
    const created = await owner.post('/api/canvases', { name: 'still accepted' })
    expect(created.status).toBe(200)
  })

  it('C10 cancels a drain waiting on an anonymous stalled body without limiting database writes', async () => {
    const url = new URL(server.base)
    const stalled = http.request({
      host: url.hostname,
      port: url.port,
      path: '/api/nothing',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '100' },
    })
    stalled.on('error', () => {})
    stalled.write('{"a"')
    await sleep(300)
    try {
      const started = Date.now()
      const drained = await internal('/internal/canvas-drain', { method: 'POST' })
      const elapsed = Date.now() - started
      const body = (await drained.json()) as { ok: boolean; failed?: Array<{ table: string }> }

      expect(elapsed).toBeGreaterThanOrEqual(2500)
      expect(elapsed).toBeLessThan(8000)
      expect(drained.status).toBe(503)
      expect(body.ok).toBe(false)
      expect(body.failed?.[0]?.table).toBe('requests')

      const accepted = await owner.post('/api/canvases', { name: 'accepted after timeout' })
      expect(accepted.status).toBe(200)
      stalled.destroy()
      await sleep(300)
      const clean = await internal('/internal/canvas-drain', { method: 'POST' })
      expect(clean.status).toBe(200)
      expect(await clean.json()).toEqual({ ok: true })
    } finally {
      stalled.destroy()
    }
  })

  it('C11 a duplicate after a refused rename does not wedge later drains', async () => {
    const created = await owner.post('/api/canvases', { name: 'c11 source' })
    expect(created.status).toBe(200)
    const canvas = (await created.json()) as { id: string }
    await database.query(
      `create function drain_http_blip_canvases() returns trigger language plpgsql as $$
       begin raise exception 'blip'; end $$`,
    )
    await database.query(
      'create trigger drain_http_blip_canvases before insert or update on canvases for each row execute function drain_http_blip_canvases()',
    )
    try {
      const renamed = await owner.patch(`/api/canvases/${canvas.id}`, { name: 'renamed' })
      expect(renamed.status).toBe(200)
      await sleep(500)
    } finally {
      await database.query('drop trigger if exists drain_http_blip_canvases on canvases')
      await database.query('drop function if exists drain_http_blip_canvases()')
    }
    const duplicate = await owner.post(`/api/canvases/${canvas.id}/duplicate`, {})
    expect(duplicate.status).toBe(200)
    const copy = (await duplicate.json()) as { id: string }
    expect(copy.id).not.toBe(canvas.id)

    const drained = await internal('/internal/canvas-drain', { method: 'POST' })
    expect(drained.status).toBe(200)
    expect(await drained.json()).toEqual({ ok: true })
    const again = await internal('/internal/canvas-drain', { method: 'POST' })
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ ok: true })

    const row = await database.query('select name from canvases where id = $1', [canvas.id])
    expect(row.rows[0]?.name).toBe('renamed')
    const copyRow = await database.query('select count(*)::int as n from canvases where id = $1', [copy.id])
    expect(copyRow.rows[0]?.n).toBe(1)
  })

  for (const [pathname, body] of [
    ['/api/local-repo/poll', { deviceId: '3b241101-e2bb-4255-8caf-4136c566a962', grants: [] }],
    ['/api/local-drift/poll', { deviceId: '3b241101-e2bb-4255-8caf-4136c566a962' }],
  ] as const) {
    it(`N10 ${pathname} is a long poll that neither counts as a write nor blocks the drain`, async () => {
      const cookie = [...owner.cookies.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
      const abort = new AbortController()
      const waiting = fetch(`${server.base}${pathname}`, {
        method: 'POST',
        signal: abort.signal,
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: server.base },
        body: JSON.stringify(body),
      }).then(
        (res) => res.status,
        () => 'aborted',
      )
      try {
        const early = await Promise.race([waiting, sleep(500).then(() => 'waiting')])
        expect(early).toBe('waiting')
        const started = Date.now()
        const drained = await internal('/internal/canvas-drain', { method: 'POST' })
        expect(Date.now() - started).toBeLessThan(2500)
        expect(drained.status).toBe(200)
        expect(await drained.json()).toEqual({ ok: true })
        abort.abort()
        expect(await waiting).toBe('aborted')
        await sleep(300)
        const again = await internal('/internal/canvas-drain', { method: 'POST' })
        expect(again.status).toBe(200)
        expect(await again.json()).toEqual({ ok: true })
      } finally {
        abort.abort()
      }
    })
  }

  it('N11 an MCP call cut by its client still counts its tool work until the handler finishes', async () => {
    const { frameId } = await makeFrame('McpCut', '<p>mcp</p>')
    const key = (await (await owner.post('/api/agent-keys', { name: 'n11-cut' })).json()) as {
      secret?: string
      key?: string
      token?: string
    }
    const secretKey = key.secret ?? key.key ?? key.token ?? ''
    expect(secretKey).not.toBe('')
    await database.query('begin')
    await database.query('lock table frame_versions in access exclusive mode')
    const abort = new AbortController()
    let committed = false
    try {
      const call = fetch(`${server.base}/mcp`, {
        method: 'POST',
        signal: abort.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${secretKey}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_frame_versions', arguments: { frame_id: frameId } },
        }),
      }).then(
        (res) => res.text().then((text) => `${res.status} ${text}`),
        () => 'aborted',
      )
      void call
      const early = await Promise.race([call, sleep(1500).then(() => 'waiting')])
      expect(early).toBe('waiting')
      abort.abort()
      expect(await call).toBe('aborted')
      await sleep(300)
      await database.query('commit')
      committed = true
      await sleep(1500)
      const drained = await internal('/internal/canvas-drain', { method: 'POST' })
      expect(drained.status).toBe(200)
      expect(await drained.json()).toEqual({ ok: true })
      await internal('/internal/canvas-drain/resume', { method: 'POST' })
      const again = await internal('/internal/canvas-drain', { method: 'POST' })
      expect(again.status).toBe(200)
      expect(await again.json()).toEqual({ ok: true })
    } finally {
      abort.abort()
      if (!committed) await database.query('rollback').catch(() => {})
    }
  })

  it('N11c the same MCP call not cut lands and drains cleanly', async () => {
    const { frameId } = await makeFrame('McpFull', '<p>mcp full</p>')
    const key = (await (await owner.post('/api/agent-keys', { name: 'n11-full' })).json()) as {
      secret?: string
      key?: string
      token?: string
    }
    const secretKey = key.secret ?? key.key ?? key.token ?? ''
    expect(secretKey).not.toBe('')
    await database.query('begin')
    await database.query('lock table frame_versions in access exclusive mode')
    const abort = new AbortController()
    let committed = false
    try {
      const call = fetch(`${server.base}/mcp`, {
        method: 'POST',
        signal: abort.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${secretKey}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_frame_versions', arguments: { frame_id: frameId } },
        }),
      }).then(
        (res) => res.text().then((text) => `${res.status} ${text}`),
        () => 'aborted',
      )
      const early = await Promise.race([call, sleep(1500).then(() => 'waiting')])
      expect(early).toBe('waiting')
      await sleep(300)
      await database.query('commit')
      committed = true
      const answered = await call
      expect(answered).not.toBe('aborted')
      const drained = await internal('/internal/canvas-drain', { method: 'POST' })
      expect(drained.status).toBe(200)
      expect(await drained.json()).toEqual({ ok: true })
      await internal('/internal/canvas-drain/resume', { method: 'POST' })
      const again = await internal('/internal/canvas-drain', { method: 'POST' })
      expect(again.status).toBe(200)
      expect(await again.json()).toEqual({ ok: true })
    } finally {
      abort.abort()
      if (!committed) await database.query('rollback').catch(() => {})
    }
  })
})
