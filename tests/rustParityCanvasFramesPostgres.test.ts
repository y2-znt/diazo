/*
 * DIA-60-3 on a real Postgres: concurrent frame edits, a lost COMMIT answer,
 * a hard stop in the middle of a burst, and no Node write while the owner
 * serves the routes.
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
const AUTH_SECRET = 'frames-postgres-secret-frames-postgres'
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

describe.skipIf(!binary || !real)('Rust frame routes on a real Postgres', () => {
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

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-frames-pg-'))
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
    owner = await new Client(node).signUp('owner@pg-frames.test', 'Owner PG')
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

  it('writes every table only from Rust while the setting is on', async () => {
    await addCanvas('pg-audit', ['p1', 'p2'])
    await addFrame('audit-1', 'pg-audit', 'p1', {
      html: '<p>a1 /a/audit-asset.png</p>',
      updated_at: 8000,
    })
    await addFrame('audit-2', 'pg-audit', 'p1', { html: '<p>a2</p>', updated_at: 8001 })
    await q(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
       values ('audit-v', 'audit-1', 'pg-audit', '<p>older</p>', 640, 480, 1, 'Vera', 'user')`,
    )
    await q(`insert into asset_refs (asset_id, frame_id) values ('audit-asset', 'audit-1')`)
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
    for (const table of ['frames', 'frame_versions', 'asset_refs', 'canvases']) {
      await q(
        `create trigger writer_audit after insert or update or delete on ${table}
         for each row execute function record_writer()`,
      )
    }
    try {
      const patched = await call(rust.port, 'PATCH', '/api/frames/audit-1', owner.header(), {
        expectedUpdatedAt: 8000,
        name: 'Audited',
        html: '<p>a1 new /a/audit-asset-2.png</p>',
        width: 500,
      })
      expect(patched.status).toBe(200)
      const updatedAt = Number(jsonOf(patched).updatedAt)
      const approved = await call(rust.port, 'PUT', '/api/frames/audit-1/approval', owner.header(), {
        expectedUpdatedAt: updatedAt,
        statusId: 'review',
      })
      expect(approved.status).toBe(200)
      const lint = await call(rust.port, 'PUT', '/api/frames/audit-1/lint', owner.header(), {
        lint: { score: 90, errors: 0, warnings: 1, issues: [], checkedAt: 500 },
      })
      expect(lint.status).toBe(200)
      const restored = await call(rust.port, 'POST', '/api/frames/audit-1/versions/audit-v/restore', owner.header(), {})
      expect(restored.status).toBe(200)
      const created = await call(rust.port, 'POST', '/api/canvases/pg-audit/frames', owner.header(), {
        name: 'New',
        html: '<p>new</p>',
      })
      expect(created.status).toBe(200)
      const newId = String(jsonOf(created).id)
      const stacked = await call(rust.port, 'PUT', '/api/canvases/pg-audit/stack', owner.header(), {
        frames: [
          { id: 'audit-1', z: 5 },
          { id: newId, z: 6 },
        ],
      })
      expect(stacked.status).toBe(200)
      expect((await call(rust.port, 'DELETE', `/api/frames/${newId}`, owner.header(), {})).status).toBe(200)
      const audit = await q(`select distinct writer from writer_audit`)
      expect(audit.map((row) => row.writer)).toEqual(['rust'])
      const tables = await q(`select distinct tbl from writer_audit order by tbl`)
      expect(tables.map((row) => row.tbl)).toEqual(['asset_refs', 'canvases', 'frame_versions', 'frames'])
    } finally {
      for (const table of ['frames', 'frame_versions', 'asset_refs', 'canvases']) {
        await q(`drop trigger if exists writer_audit on ${table}`)
      }
      await q(`drop function if exists record_writer()`)
      await q(`drop table if exists writer_audit`)
    }
  })

  it('serializes two concurrent edits on one frame', async () => {
    await addCanvas('pg-conc')
    await addFrame('conc-1', 'pg-conc', 'p1', { html: '<p>c1</p>', updated_at: 8100 })
    await addFrame('conc-2', 'pg-conc', 'p1', { html: '<p>c2</p>', updated_at: 8101 })
    await addFrame('conc-3', 'pg-conc', 'p1', { html: '<p>c3</p>', updated_at: 8102 })

    const [a, b] = await Promise.all([
      call(rust.port, 'PATCH', '/api/frames/conc-1', owner.header(), {
        expectedUpdatedAt: 8100,
        name: 'A',
      }),
      call(rust.port, 'PATCH', '/api/frames/conc-1', owner.header(), {
        expectedUpdatedAt: 8100,
        name: 'B',
      }),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const winner = String(jsonOf(a.status === 200 ? a : b).name)
    expect((await q(`select name from frames where id = 'conc-1'`))[0]?.name).toBe(winner)

    const [first, second] = await Promise.all([
      call(rust.port, 'PATCH', '/api/frames/conc-2', owner.header(), {
        html: 'AAAA first full replacement AAAA',
      }),
      call(rust.port, 'PATCH', '/api/frames/conc-2', owner.header(), {
        html: 'ZZZZ second full replacement ZZZZ',
      }),
    ])
    expect([first.status, second.status]).toEqual([200, 200])
    const conc2 = await q(`select html from frames where id = 'conc-2'`)
    expect(['AAAA first full replacement AAAA', 'ZZZZ second full replacement ZZZZ']).toContain(conc2[0]?.html)
    const versions = await q(`select html from frame_versions where frame_id = 'conc-2' order by saved_at asc`)
    expect(versions).toContainEqual({ html: '<p>c2</p>' })
    expect(versions).toHaveLength(2)

    const [renamed, redesigned] = await Promise.all([
      call(rust.port, 'PATCH', '/api/frames/conc-3', owner.header(), { name: 'Both', x: 55 }),
      call(rust.port, 'PATCH', '/api/frames/conc-3', owner.header(), { html: '<p>c3 new</p>' }),
    ])
    expect([renamed.status, redesigned.status]).toEqual([200, 200])
    expect((await q(`select name, x, html from frames where id = 'conc-3'`))[0]).toMatchObject({
      name: 'Both',
      x: 55,
      html: '<p>c3 new</p>',
    })
  })

  it('drops memory on a lost commit answer and reloads the row on the next read', async () => {
    await addCanvas('pg-doubt')
    await addFrame('doubt-1', 'pg-doubt', 'p1', { html: '<p>old</p>', updated_at: 8200 })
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
      const loaded = await call(doubted.port, 'GET', '/api/canvases/pg-doubt', owner.header())
      expect(loaded.status).toBe(200)
      armed = true
      const response = await call(doubted.port, 'PATCH', '/api/frames/doubt-1', owner.header(), {
        expectedUpdatedAt: 8200,
        name: 'After doubt',
        html: '<p>after doubt</p>',
      })
      expect([response.status, jsonOf(response)]).toEqual([503, { error: 'the edit was not saved, try again' }])
      expect(cuts).toBe(1)
      armed = false
      const stored = await q(`select name, html from frames where id = 'doubt-1'`)
      expect(stored[0]).toMatchObject({ name: 'After doubt', html: '<p>after doubt</p>' })
      const health = await call(doubted.port, 'GET', '/internal/canvas-owner/health', undefined, undefined, {
        'x-diazo-secret': secret,
      })
      expect(Number(jsonOf(health).uncertain)).toBeGreaterThanOrEqual(1)
      const next = await call(doubted.port, 'GET', '/api/frames/doubt-1', owner.header())
      expect(next.status).toBe(200)
      expect(jsonOf(next)).toMatchObject({ name: 'After doubt', html: '<p>after doubt</p>' })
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

  it('keeps every confirmed frame edit and its version when Rust is killed mid-burst', async () => {
    const rounds = 2
    for (let round = 0; round < rounds; round++) {
      const canvas = `pg-kill-${round}`
      await addCanvas(canvas)
      const frames = 120
      for (let i = 1; i <= frames; i++) {
        await addFrame(`kill-${round}-${i}`, canvas, 'p1', {
          html: `<p>initial-${i}</p>`,
          updated_at: 9000 + i,
        })
      }
      const victim = await startRust(binary!, { env: ownerEnv() })
      const confirmed: { i: number; updatedAt: number }[] = []
      const inFlight = new Set<number>()
      let next = 1
      let stopped = false
      let cut = 0
      const exited = new Promise<void>((resolve) => victim.child.once('exit', () => resolve()))
      const worker = async () => {
        while (!stopped) {
          const i = next++
          if (i > frames) break
          inFlight.add(i)
          try {
            const answer = await call(victim.port, 'PATCH', `/api/frames/kill-${round}-${i}`, owner.header(), {
              html: `<p>edited-${i}</p>`,
            })
            if (answer.status === 200) {
              confirmed.push({ i, updatedAt: Number(jsonOf(answer).updatedAt) })
            }
            inFlight.delete(i)
          } catch {
            cut++
            inFlight.delete(i)
            stopped = true
          }
        }
      }
      const started = Date.now()
      const timer = setInterval(() => {
        const elapsed = Date.now() - started
        if ((confirmed.length >= 2 && elapsed >= 25) || elapsed >= 600) {
          clearInterval(timer)
          if (victim.child.exitCode === null) victim.child.kill('SIGKILL')
        }
      }, 5)
      await Promise.all(Array.from({ length: 8 }, () => worker()))
      clearInterval(timer)
      await exited
      expect(confirmed.length).toBeGreaterThan(0)
      expect(cut).toBeGreaterThan(0)
      for (const { i, updatedAt } of confirmed) {
        const rows = await q(`select html, updated_at from frames where id = $1`, [`kill-${round}-${i}`])
        expect(rows[0], `confirmed edit ${i}`).toMatchObject({
          html: `<p>edited-${i}</p>`,
          updated_at: updatedAt,
        })
        const versions = await q(`select html, saved_by from frame_versions where frame_id = $1`, [
          `kill-${round}-${i}`,
        ])
        expect(versions, `version of confirmed edit ${i}`).toEqual([{ html: `<p>initial-${i}</p>`, saved_by: 'Seed' }])
      }
    }
  })
})
