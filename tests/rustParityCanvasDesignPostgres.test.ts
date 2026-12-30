/*
 * DIA-60-4 on a real Postgres: every table a pages / guides / tokens edit
 * touches is written only by Rust while the setting is on, concurrent edits
 * serialize, and a lost COMMIT answer reloads the canvas on the next read.
 *
 * Needs the built binary and the programs of Postgres:
 * EMBEDDED_POSTGRES_BIN=$(node scripts/fetch-postgres.mjs).
 */
import { request as httpRequest } from 'node:http'
import { connect, createServer as createTcp, type AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, type Server } from './harness.ts'
import { rustBinary, startRust, type Answer, type RustServer } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres } from './realPostgres.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })

const binary = rustBinary()
const embedded = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const reviewUrl = process.env.REVIEW_PG_URL ?? ''
const real = Boolean(embedded || reviewUrl)
const SECRET = Buffer.alloc(64, 'a')
const AUTH_SECRET = 'design-postgres-secret-design-postgres'
let localPostgres: LocalPostgres | undefined

async function startDatabase() {
  if (reviewUrl) return startPostgresDatabase(reviewUrl)
  if (embedded) {
    localPostgres = await startLocalPostgres()
    return startPostgresDatabase(localPostgres.url)
  }
  throw new Error('a real Postgres is needed')
}

type Row = Record<string, unknown>

describe.skipIf(!binary || !real)('Rust design routes on a real Postgres', () => {
  let dir: string
  let versionsFile: string
  let secret: string
  let database: Awaited<ReturnType<typeof startPostgresDatabase>>
  let node: Server
  let rust: RustServer
  let owner: Client
  let ownerId: string

  const q = async <T extends Row = Row>(sql: string, values: unknown[] = []) => database.pg.query<T>(sql, values)

  const call = (
    port: number,
    method: string,
    url: string,
    cookie: string | undefined,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<Answer> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
      const headers: Record<string, string> = { ...extra }
      if (cookie) headers.cookie = cookie
      if (payload) {
        headers['content-type'] = 'application/json'
        headers['content-length'] = String(payload.length)
      }
      const req = httpRequest({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
        let text = ''
        res.setEncoding('latin1')
        res.on('data', (chunk: string) => (text += chunk))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
      })
      req.on('error', reject)
      req.end(payload)
    })

  const jsonOf = (answer: Answer): Record<string, unknown> =>
    JSON.parse(Buffer.from(answer.body, 'latin1').toString()) as Record<string, unknown>

  const ownerEnv = () => ({
    DATABASE_URL: database.pg.url,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    BETTER_AUTH_URL: node.base,
    CANVAS_VERSIONS_FILE: versionsFile,
    NODE_SERVER_URL: node.base,
    DIAZO_TEST_CANVAS_OWNER: '1',
    DIAZO_TEST_CANVAS_LOAD: '1',
  })

  const drain = async () => {
    const headers = { 'x-diazo-secret': secret }
    expect((await call(node.port, 'POST', '/internal/canvas-drain', undefined, undefined, headers)).status).toBe(200)
    expect((await call(node.port, 'POST', '/internal/canvas-drain/resume', undefined, undefined, headers)).status).toBe(
      200,
    )
  }

  async function addCanvas(id: string, pages: string[] = ['p1']) {
    await q(
      `insert into canvases (id, name, pages, owner_id, created_at, updated_at)
       values ($1, $1, $2::jsonb, $3, 100, 200)`,
      [id, JSON.stringify(pages.map((page) => ({ id: `${id}:${page}`, name: page }))), ownerId],
    )
  }

  async function addFrame(id: string, canvas: string, page: string, extra: Record<string, unknown> = {}) {
    const row: Row = {
      id,
      canvas_id: canvas,
      page_id: `${canvas}:${page}`,
      name: id,
      x: 0,
      y: 0,
      width: 640,
      height: 480,
      html: '',
      created_at: 1000,
      updated_at: 1001,
      updated_by: 'Seed',
      ...extra,
    }
    const names = Object.keys(row)
    const marks = names.map((name, i) => (name === 'approval' ? `$${i + 1}::jsonb` : `$${i + 1}`))
    await q(
      `insert into frames (${names.map((name) => `"${name}"`).join(', ')})
       values (${marks.join(', ')})`,
      names.map((name) => row[name]),
    )
  }

  async function addToken(canvas: string, name: string, value: string, extra: Record<string, unknown> = {}) {
    const row: Row = {
      canvas_id: canvas,
      name,
      type: 'color',
      value,
      themes: null,
      description: null,
      order: 1,
      updated_at: 50,
      updated_by: 'Seed',
      ...extra,
    }
    const names = Object.keys(row)
    const marks = names.map((name, i) => (name === 'themes' ? `$${i + 1}::jsonb` : `$${i + 1}`))
    await q(
      `insert into design_tokens (${names.map((name) => `"${name}"`).join(', ')})
       values (${marks.join(', ')})`,
      names.map((name) => row[name]),
    )
  }

  async function addComposition(id: string, canvas: string, page: string, extra: Record<string, unknown> = {}) {
    await q(
      `insert into compositions (id, canvas_id, page_id, duration, fps, width, height, tracks, revision, created_at,
                                 updated_at, updated_by)
       values ($1, $2, $3, 1, 30, 640, 480, '[]'::jsonb, 1, 5, 5, 'Seed')`,
      [id, canvas, `${canvas}:${page}`],
    )
    if (extra.version !== false) {
      await q(
        `insert into composition_versions (id, composition_id, canvas_id, state, saved_at, saved_by)
         values ($1, $2, $3, '{}'::jsonb, 1, 'Seed')`,
        [`cv-${id}`, id, canvas],
      )
    }
  }

  async function addRenderJob(id: string, canvas: string, page: string, composition: string) {
    await q(
      `insert into render_jobs (id, canvas_id, page_id, composition_id, format, target, width, height, fps,
                                range_start, range_end, status, progress, created_by, created_by_name,
                                created_at, updated_at)
       values ($1, $2, $3, $4, 'mp4', 'frames', 640, 480, 30, 0, 1, 'done', 1, $5, 'Owner PG', 1, 1)`,
      [id, canvas, `${canvas}:${page}`, composition, ownerId],
    )
  }

  async function addSceneMedia(id: string, canvas: string, page: string) {
    await q(
      `insert into scene_media (id, canvas_id, page_id, asset_id, kind, trim_in, cuts, created_at, updated_at)
       values ($1, $2, $3, 'asset-media', 'video', 0, '[]'::jsonb, 1, 1)`,
      [id, canvas, `${canvas}:${page}`],
    )
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-design-pg-'))
    versionsFile = path.join(dir, 'versions')
    writeFileSync(versionsFile, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 1024)]))
    database = await startDatabase()
    node = await boot(
      {
        DATABASE_URL: database.pg.url,
        EMBEDDED_POSTGRES_BIN: '',
        SMTP_HOST: '',
        BETTER_AUTH_SECRET: AUTH_SECRET,
        CANVAS_VERSIONS_FILE: versionsFile,
        RUST_SERVER_BIN: '',
      },
      undefined,
      inject('templateDir'),
    )
    secret = readFileSync(versionsFile).subarray(8, 72).toString('latin1')
    owner = await new Client(node).signUp('owner@pg-design.test', 'Owner PG')
    ownerId = ((await (await owner.get('/api/me')).json()) as { id: string }).id
    rust = await startRust(binary!, { env: ownerEnv() })
  })

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    await localPostgres?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('writes every design table only from Rust while the setting is on', async () => {
    await addCanvas('pg-design', ['p1', 'p2', 'p3', 'p4'])
    await q(`update canvases set guides = $2::jsonb where id = $1`, [
      'pg-design',
      JSON.stringify([{ id: 'pd-g3', pageId: 'pg-design:p3', axis: 'v', at: 3 }]),
    ])
    await addFrame('pd-1', 'pg-design', 'p1', {
      html: '<p style="color: var(--a)">one</p>',
      updated_at: 8000,
    })
    await addFrame('pd-2', 'pg-design', 'p2', {
      html: '<img src="/a/pd-asset.png">',
      updated_at: 8001,
    })
    await addToken('pg-design', '--a', '#111111')
    await addToken('pg-design', '--b', 'var(--a)', { order: 2 })
    await addComposition('comp-p2', 'pg-design', 'p2')
    await addComposition('comp-p3', 'pg-design', 'p3')
    await addRenderJob('rj-p2', 'pg-design', 'p2', 'comp-p2')
    await addRenderJob('rj-p3', 'pg-design', 'p3', 'comp-p3')
    await addSceneMedia('sm-p3', 'pg-design', 'p3')
    await drain()
    await q(`drop table if exists writer_audit`)
    await q(`drop function if exists record_writer()`)
    await q(`create table writer_audit (tbl text, op text, writer text)`)
    await q(
      `create function record_writer() returns trigger language plpgsql as $$
       begin
         insert into writer_audit values (
           tg_table_name,
           tg_op,
           case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end);
         return coalesce(new, old);
       end $$`,
    )
    const audited = [
      'frames',
      'design_tokens',
      'canvases',
      'asset_refs',
      'compositions',
      'composition_versions',
      'render_jobs',
      'scene_media',
    ]
    for (const table of audited) {
      await q(
        `create trigger writer_audit after insert or update or delete on ${table}
         for each row execute function record_writer()`,
      )
    }
    try {
      const background = await call(
        rust.port,
        'PUT',
        '/api/canvases/pg-design/pages/pg-design:p1/background',
        owner.header(),
        {
          color: '#fff',
        },
      )
      expect(background.status).toBe(200)
      const flow = await call(
        rust.port,
        'PUT',
        '/api/canvases/pg-design/pages/pg-design:p1/flow-start',
        owner.header(),
        {
          frameId: 'pd-1',
        },
      )
      expect(flow.status).toBe(200)
      const guide = await call(rust.port, 'PUT', '/api/canvases/pg-design/guides/pg-guide', owner.header(), {
        axis: 'h',
        at: 12.5,
        pageId: 'pg-design:p1',
      })
      expect(guide.status).toBe(200)
      expect((await call(rust.port, 'DELETE', '/api/canvases/pg-design/guides/pg-guide', owner.header())).status).toBe(
        200,
      )
      const pages = await call(rust.port, 'PUT', '/api/canvases/pg-design/pages', owner.header(), {
        pages: [
          { id: 'pg-design:p1', name: 'One' },
          { id: 'pg-design:p2', name: 'Two' },
          { id: 'pg-design:p4', name: 'Four' },
        ],
        expectedPages: [
          { id: 'pg-design:p1', name: 'p1' },
          { id: 'pg-design:p2', name: 'p2' },
          { id: 'pg-design:p3', name: 'p3' },
          { id: 'pg-design:p4', name: 'p4' },
        ],
      })
      expect(pages.status).toBe(200)
      const duplicate = await call(
        rust.port,
        'POST',
        '/api/canvases/pg-design/pages/pg-design:p2/duplicate',
        owner.header(),
        {},
      )
      expect(duplicate.status).toBe(200)
      const created = await call(rust.port, 'POST', '/api/canvases/pg-design/tokens', owner.header(), {
        name: '--c',
        type: 'color',
        value: '#333333',
        themes: { dark: '#000000' },
      })
      expect(created.status).toBe(200)
      const changed = await call(rust.port, 'PUT', '/api/canvases/pg-design/tokens/--a', owner.header(), {
        value: '#222222',
      })
      expect(changed.status).toBe(200)
      const renamed = await call(rust.port, 'PUT', '/api/canvases/pg-design/tokens/--a', owner.header(), {
        newName: '--a2',
      })
      expect(renamed.status).toBe(200)
      const removed = await call(rust.port, 'DELETE', '/api/canvases/pg-design/tokens/--c', owner.header())
      expect(removed.status).toBe(200)
      const themes = await call(rust.port, 'PUT', '/api/canvases/pg-design/token-themes', owner.header(), {
        themes: ['light', 'dark'],
      })
      expect(themes.status).toBe(200)

      const audit = await q(`select distinct writer from writer_audit`)
      expect(audit.map((row) => row.writer)).toEqual(['rust'])
      const tables = await q(`select distinct tbl from writer_audit order by tbl`)
      expect(tables.map((row) => row.tbl)).toEqual([
        'asset_refs',
        'canvases',
        'composition_versions',
        'compositions',
        'design_tokens',
        'frames',
        'render_jobs',
        'scene_media',
      ])

      // p3 went away with its composition and everything hanging off it; p2 kept its own
      expect(await q(`select id from compositions where canvas_id = 'pg-design' order by page_id`)).toHaveLength(2)
      expect(await q(`select id from compositions where id = 'comp-p3'`)).toEqual([])
      expect(await q(`select id from composition_versions where id = 'cv-comp-p3'`)).toEqual([])
      expect(await q(`select id from render_jobs where id = 'rj-p3'`)).toEqual([])
      expect(await q(`select id from scene_media where id = 'sm-p3'`)).toEqual([])
      expect(await q(`select id from render_jobs where id = 'rj-p2'`)).toHaveLength(1)
      expect(await q(`select id from composition_versions where id = 'cv-comp-p2'`)).toHaveLength(1)
      const copiedComp = await q(
        `select page_id, tracks from compositions where page_id not in ('pg-design:p1', 'pg-design:p2', 'pg-design:p4')`,
      )
      expect(copiedComp).toHaveLength(1)

      // copied frame, its asset ref and the token edits are all in Postgres
      const frames = await q(
        `select id, page_id, html, approval, lint, checks from frames where canvas_id = 'pg-design' order by created_at, id`,
      )
      const copiedFrame = frames.find((row) => row.id !== 'pd-1' && row.id !== 'pd-2')!
      expect(copiedFrame.page_id).toBe(copiedComp[0]!.page_id)
      expect(copiedFrame.html).toBe('<img src="/a/pd-asset.png">')
      expect(copiedFrame.approval).toBeNull()
      expect(await q(`select asset_id from asset_refs where frame_id = $1`, [copiedFrame.id])).toEqual([
        { asset_id: 'pd-asset' },
      ])
      const tokens = await q(
        `select name, value, themes::text as themes from design_tokens where canvas_id = 'pg-design' order by name`,
      )
      expect(tokens).toEqual([
        { name: '--a2', value: '#222222', themes: null },
        { name: '--b', value: 'var(--a2)', themes: null },
      ])
      const canvas = await q(`select token_themes::text as token_themes from canvases where id = 'pg-design'`)
      expect(canvas[0]?.token_themes).toBe('["light", "dark"]')
      const frame1 = frames.find((row) => row.id === 'pd-1')!
      expect(String(frame1.html)).toContain('data-doop-tokens')
      expect(String(frame1.html)).toContain('--a2:#222222')
      expect((await q(`select guides::text as guides from canvases where id = 'pg-design'`))[0]?.guides).toBeNull()
    } finally {
      for (const table of audited) {
        await q(`drop trigger if exists writer_audit on ${table}`)
      }
      await q(`drop function if exists record_writer()`)
      await q(`drop table if exists writer_audit`)
    }
  })

  it('serializes concurrent page and token edits on one canvas', async () => {
    await addCanvas('pg-conc-design', ['p1'])
    await addFrame('pcd-1', 'pg-conc-design', 'p1', { html: '<p style="color: var(--x)">x</p>', updated_at: 8100 })
    await addToken('pg-conc-design', '--x', '#111111')

    const [first, second] = await Promise.all([
      call(rust.port, 'PUT', '/api/canvases/pg-conc-design/pages', owner.header(), {
        pages: [{ id: 'pg-conc-design:p1', name: 'Winner A' }],
        expectedPages: [{ id: 'pg-conc-design:p1', name: 'p1' }],
      }),
      call(rust.port, 'PUT', '/api/canvases/pg-conc-design/pages', owner.header(), {
        pages: [{ id: 'pg-conc-design:p1', name: 'Winner B' }],
        expectedPages: [{ id: 'pg-conc-design:p1', name: 'p1' }],
      }),
    ])
    expect([first.status, second.status].sort()).toEqual([200, 409])
    const winnerAnswer = first.status === 200 ? first : second
    const winner = (jsonOf(winnerAnswer) as unknown as { name: string }[])[0]!.name
    const pages = await q(`select pages::text as pages from canvases where id = 'pg-conc-design'`)
    expect(String(pages[0]?.pages)).toContain(winner)

    const [a, b] = await Promise.all([
      call(rust.port, 'PUT', '/api/canvases/pg-conc-design/tokens/--x', owner.header(), { value: '#222222' }),
      call(rust.port, 'PUT', '/api/canvases/pg-conc-design/tokens/--x', owner.header(), { value: '#333333' }),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    const stored = await q(`select value from design_tokens where canvas_id = 'pg-conc-design' and name = '--x'`)
    expect(['#222222', '#333333']).toContain(stored[0]?.value)
    const frame = await q(`select html from frames where id = 'pcd-1'`)
    expect(String(frame[0]?.html)).toContain(`--x:${stored[0]?.value}`)
    const tokens = await call(rust.port, 'GET', '/api/canvases/pg-conc-design/tokens', owner.header())
    expect(((jsonOf(tokens) as unknown as { name: string; value: string }[])[0] as { value: string }).value).toBe(
      stored[0]?.value,
    )
  })

  it('restyles a large frame off the async thread, keeping health and other requests responsive', async () => {
    await addCanvas('pg-large-design', ['p1'])
    const filler = 'x'.repeat(9_500_000)
    const big =
      '<!doctype html><html><head></head><body><p style="color: var(--color-ink)">' + filler + '</p></body></html>'
    await addFrame('pld-1', 'pg-large-design', 'p1', { html: big, updated_at: 9000 })
    await addToken('pg-large-design', '--color-ink', '#111111')
    // Warm the owner's canvas state so the edit itself is what is timed.
    const warm = await call(rust.port, 'GET', '/api/canvases/pg-large-design/tokens', owner.header())
    expect(warm.status).toBe(200)

    let running = true
    const healthLatencies: { at: number; ms: number }[] = []
    const meLatencies: { at: number; ms: number }[] = []
    const poller = (async () => {
      while (running) {
        const healthStart = performance.now()
        const health = await call(rust.port, 'GET', '/healthz', undefined)
        healthLatencies.push({ at: Date.now(), ms: performance.now() - healthStart })
        expect(health.status).toBe(200)
        const meStart = performance.now()
        const me = await call(rust.port, 'GET', '/api/me', owner.header())
        meLatencies.push({ at: Date.now(), ms: performance.now() - meStart })
        expect(me.status).toBe(200)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    })()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const startedAt = Date.now()
    const response = await call(rust.port, 'PUT', '/api/canvases/pg-large-design/tokens/--color-ink', owner.header(), {
      value: '#222222',
    })
    const finishedAt = Date.now()
    running = false
    await poller
    expect(response.status).toBe(200)
    const elapsed = finishedAt - startedAt
    const duringHealth = healthLatencies.filter((entry) => entry.at >= startedAt && entry.at <= finishedAt)
    const duringMe = meLatencies.filter((entry) => entry.at >= startedAt && entry.at <= finishedAt)
    const maxHealth = Math.max(0, ...healthLatencies.map((entry) => entry.ms))
    const maxMe = Math.max(0, ...meLatencies.map((entry) => entry.ms))
    expect(duringHealth.length).toBeGreaterThanOrEqual(1)
    expect(duringMe.length).toBeGreaterThanOrEqual(1)
    expect(elapsed).toBeLessThan(5000)
    expect(maxHealth).toBeLessThan(1000)
    expect(maxMe).toBeLessThan(1000)
    const frame = await q(`select html from frames where id = 'pld-1'`)
    expect(String(frame[0]?.html)).toContain('data-doop-tokens')
    expect(String(frame[0]?.html)).toContain('--color-ink:#222222')
  })

  it('drops memory on a lost commit answer and reloads tokens on the next read', async () => {
    await addCanvas('pg-doubt-design', ['p1'])
    await addToken('pg-doubt-design', '--d', '#111111')
    const target = new URL(database.pg.url)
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
        if (text.includes('commit\0')) {
          if (readOnly) readOnly = false
          else if (armed) {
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
    const url = new URL(database.pg.url)
    url.port = String((proxy.address() as AddressInfo).port)
    const doubted = await startRust(binary!, {
      env: { ...ownerEnv(), DATABASE_URL: url.href },
    })
    try {
      const loaded = await call(doubted.port, 'GET', '/api/canvases/pg-doubt-design/tokens', owner.header())
      expect(loaded.status).toBe(200)
      armed = true
      const response = await call(doubted.port, 'PUT', '/api/canvases/pg-doubt-design/tokens/--d', owner.header(), {
        value: '#424242',
      })
      expect([response.status, jsonOf(response)]).toEqual([503, { error: 'the edit was not saved, try again' }])
      expect(cuts).toBe(1)
      armed = false
      const stored = await q(`select value from design_tokens where canvas_id = 'pg-doubt-design' and name = '--d'`)
      expect(stored[0]?.value).toBe('#424242')
      const health = await call(doubted.port, 'GET', '/internal/canvas-owner/health', undefined, undefined, {
        'x-diazo-secret': secret,
      })
      expect(Number(jsonOf(health).uncertain)).toBeGreaterThanOrEqual(1)
      const next = await call(doubted.port, 'GET', '/api/canvases/pg-doubt-design/tokens', owner.header())
      expect(next.status).toBe(200)
      expect(jsonOf(next)).toMatchObject([{ name: '--d', value: '#424242' }])
      const after = await call(doubted.port, 'GET', '/internal/canvas-owner/health', undefined, undefined, {
        'x-diazo-secret': secret,
      })
      expect(Number(jsonOf(after).reloadsAfterDoubt)).toBe(1)
      expect(Number(jsonOf(after).uncertain)).toBe(0)
    } finally {
      doubted.child.kill()
      proxy.close()
    }
  })
})
