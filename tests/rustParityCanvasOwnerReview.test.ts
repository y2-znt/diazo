/*
 * The repros of the PR #84 review, kept as regression tests. Each states the
 * behaviour the contract asks for: memory equals the database after a reload.
 *
 * With REVIEW_PG_URL (an empty real Postgres) or EMBEDDED_POSTGRES_BIN, the
 * commit race R6 and the pool tests R7/R7b/R9 run on a real Postgres. PGlite
 * runs one transaction at a time and skips them: it would hide the race.
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer as createTcp, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rustBinary, startRust, type RustServer } from './rustParityRig.ts'
import { startDatabase as startPglite } from './workerRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres } from './realPostgres.ts'

const binary = rustBinary()
const embedded = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const reviewUrl = process.env.REVIEW_PG_URL ?? ''
const real = Boolean(embedded || reviewUrl)
let localPostgres: LocalPostgres | undefined

async function startDatabase() {
  if (reviewUrl) return startPostgresDatabase(reviewUrl)
  if (embedded) {
    localPostgres = await startLocalPostgres()
    return startPostgresDatabase(localPostgres.url)
  }
  return startPglite()
}

const SECRET = Buffer.alloc(64, 'a')
const key = SECRET.toString('latin1')
const NOW = 1_820_000_000_000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const LATE_MS = 3000

type Health = {
  budgetBytes: number
  bytes: number
  canvases: number
  loads: number
  evictions: number
  reloadsAfterDoubt: number
  uncertain: number
}

describe.skipIf(!binary)('review of the canvas owner', () => {
  let dir: string
  let versionsFile: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let owner: RustServer
  let direct: RustServer
  const stub = createServer((_q, r) => r.writeHead(204).end())

  const env = (extra: Record<string, string> = {}) => ({
    DATABASE_URL: database.pg.url,
    BETTER_AUTH_SECRET: 'review-secret-review-secret-review-secret',
    BETTER_AUTH_URL: 'http://127.0.0.1:4400',
    CANVAS_VERSIONS_FILE: versionsFile,
    NODE_SERVER_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`,
    DIAZO_TEST_CANVAS_LOAD: '1',
    ...extra,
  })
  const q = <T = Record<string, unknown>>(sql: string, values: unknown[] = []) =>
    database.pg.query<T & Record<string, unknown>>(sql, values)
  const canvas = (id: string) =>
    q(
      `insert into canvases (id, name, pages, created_at, updated_at)
       values ($1, $1, jsonb_build_array(jsonb_build_object('id', $1 || ':p1', 'name', 'P1'), jsonb_build_object('id', $1 || ':p2', 'name', 'P2')), 1, 2)`,
      [id],
    )
  const frame = (id: string, canvasId: string, page = 'p1', html = '') =>
    q(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       values ($1, $2, $2 || ':' || $3, $1, 0, 0, 100, 100, $4, 1, 2, 'Seed')`,
      [id, canvasId, page, html],
    )
  const edit = async (server: RustServer, body: unknown) => {
    const answer = await fetch(`http://127.0.0.1:${server.port}/internal/canvas-edits`, {
      method: 'POST',
      headers: { 'x-diazo-secret': key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return [answer.status, await answer.text()] as [number, string]
  }
  const comments = async (server: RustServer, id: string) => {
    const answer = await fetch(`http://127.0.0.1:${server.port}/internal/test/canvases/${id}/comments`, {
      headers: { 'x-diazo-secret': key },
    })
    return [answer.status, await answer.text()] as [number, string]
  }
  const health = async (server: RustServer) =>
    (await (
      await fetch(`http://127.0.0.1:${server.port}/internal/canvas-owner/health`, {
        headers: { 'x-diazo-secret': key },
      })
    ).json()) as Health
  const comment = (id: string, canvasId: string, extra: Record<string, unknown> = {}) => ({
    op: 'save_comment',
    comment: { id, canvasId, snippet: '', text: id, from: 'V', at: 10, ...extra },
  })
  /** A server that has nothing in memory: what a reload after eviction gives. */
  const reloaded = async <T>(use: (server: RustServer) => Promise<T>) => {
    const fresh = await startRust(binary!, { env: env({ DIAZO_TEST_CANVAS_OWNER: '1' }) })
    try {
      return await use(fresh)
    } finally {
      fresh.child.kill()
    }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-review-owner-'))
    versionsFile = path.join(dir, 'versions')
    writeFileSync(versionsFile, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 1024)]))
    database = await startDatabase()
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))
    owner = await startRust(binary!, { env: env({ DIAZO_TEST_CANVAS_OWNER: '1' }) })
    direct = await startRust(binary!, { env: env({ DIAZO_TEST_CANVAS_EDITS: '1' }) })
  }, 120_000)

  afterAll(async () => {
    owner?.child.kill()
    direct?.child.kill()
    stub.close()
    await database?.remove()
    await localPostgres?.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  for (const mode of ['direct', 'owner'] as const)
    it(`R1 ${mode}: keeps a version a run points to after the canvas was loaded`, async () => {
      const id = `r1-${mode}`
      const server = mode === 'owner' ? owner : direct
      await canvas(id)
      await frame(`${id}-f`, id)
      await q(
        `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by)
         select $1 || '-v' || lpad(g::text, 2, '0'), $1 || '-f', $1, 'v' || g, 1, 1, g, 'S' from generate_series(1, 50) g`,
        [id],
      )
      expect((await comments(server, id))[0]).toBe(200)
      await q(
        `insert into run_frames (run_id, frame_id, canvas_id, name, before_version_id, decision, touched_at)
         values ('run', $1 || '-f', $1, 'F', $1 || '-v01', 'pending', 1)`,
        [id],
      )
      const version = {
        id: `${id}-v51`,
        frameId: `${id}-f`,
        canvasId: id,
        html: 'v51',
        width: 1,
        height: 1,
        savedAt: 51,
        savedBy: 'V',
      }
      expect((await edit(server, { op: 'save_frame_version', version }))[0]).toBe(200)
      expect(await q(`select id from frame_versions where id = $1`, [`${id}-v01`])).toHaveLength(1)
    })

  for (const mode of ['direct', 'owner'] as const)
    it(`R2 ${mode}: a comment an agent claimed can still be resolved after a reload`, async () => {
      const id = `r2-${mode}`
      await canvas(id)
      await frame(`${id}-f`, id)
      const server = mode === 'owner' ? owner : direct
      const claimed = { claimedBy: 'Diazo', claimedAt: 11, forAgent: true }
      expect((await edit(server, comment(`${id}-c`, id, claimed)))[0]).toBe(200)
      const after = (s: RustServer) =>
        Promise.all([
          comments(s, id),
          edit(s, comment(`${id}-c`, id, { ...claimed, resolvedBy: 'Diazo', resolvedAt: 12 })),
          edit(s, { op: 'update_frame', frameId: `${id}-f`, patch: { x: 5 }, by: 'V', now: NOW }),
        ])
      const seen = mode === 'owner' ? await reloaded(after) : await after(server)
      expect([seen[1][0], seen[2][0]]).toEqual([200, 200])
    })

  it('R3: a page removed under its frames is refused and leaves memory equal to a reload', async () => {
    await canvas('r3')
    await frame('r3-f', 'r3', 'p2')
    expect((await comments(owner, 'r3'))[0]).toBe(200)
    const removed = await edit(owner, {
      op: 'set_pages',
      canvasId: 'r3',
      pages: [{ id: 'r3:p1', name: 'P1' }],
      now: NOW,
    })
    expect(removed[0]).toBe(400)
    const memory = await comments(owner, 'r3')
    const fresh = await reloaded((s) => comments(s, 'r3'))
    expect(memory).toEqual(fresh)
    expect(memory[0]).toBe(200)
  })

  it('R3b: an empty page list is refused and leaves memory equal to a reload', async () => {
    await canvas('r3b')
    const create = (id: string) => ({
      op: 'create_frame',
      id,
      canvasId: 'r3b',
      input: { name: 'N' },
      by: 'V',
      now: NOW,
    })
    const emptied = await edit(owner, { op: 'set_pages', canvasId: 'r3b', pages: [], now: NOW })
    expect(emptied[0]).toBe(400)
    const memory = await edit(owner, create('r3b-1'))
    const fresh = await reloaded((s) => edit(s, create('r3b-2')))
    expect(memory).toEqual(fresh)
    expect(memory[0]).toBe(200)
  })

  it('R4: deleting one of 101 comments leaves memory equal to the database', async () => {
    await canvas('r4')
    await q(
      `insert into reviews (id, canvas_id, page_id, status, author_name, created_at)
       values ('r4-rev', 'r4', 'r4:p1', 'sent', 'V', 1)`,
    )
    await q(
      `insert into comments (id, canvas_id, snippet, from_name, text, at)
       select 'r4-' || g, 'r4', '', 'V', 't' || g, g from generate_series(1, 101) g`,
    )
    await q(
      `insert into comments (id, canvas_id, snippet, from_name, text, at, review_id)
       values ('r4-live', 'r4', '', 'V', 'live', 0, 'r4-rev')`,
    )
    expect((await comments(owner, 'r4'))[0]).toBe(200)
    expect((await edit(owner, { op: 'delete_comment', id: 'r4-101' }))[0]).toBe(200)
    const count = (a: [number, string]) => (JSON.parse(a[1]) as unknown[]).length
    const memory = await comments(owner, 'r4')
    expect(count(memory)).toBe(101)
    expect(count(memory)).toBe(count(await reloaded((s) => comments(s, 'r4'))))
    expect(memory).toEqual(await comments(direct, 'r4'))
  })

  it('R5: a comment id of another canvas is refused and does not appear here in memory only', async () => {
    await canvas('r5a')
    await canvas('r5b')
    expect((await edit(owner, comment('r5-c', 'r5b')))[0]).toBe(200)
    await comments(owner, 'r5a')
    const answer = await edit(owner, comment('r5-c', 'r5a', { text: 'moved' }))
    expect(answer[0]).toBe(409)
    const [a, b] = [await comments(owner, 'r5a'), await comments(owner, 'r5b')]
    expect(b[1]).not.toContain('moved')
    const [fa, fb] = await reloaded(async (s) => [await comments(s, 'r5a'), await comments(s, 'r5b')])
    expect([a, b]).toEqual([fa, fb])
  })

  it.skipIf(!real)(
    'R6: a commit that lands after the reload is not hidden for good',
    async () => {
      await canvas('r6')
      const target = new URL(database.pg.url)
      let armed = false
      const proxy = createTcp((client) => {
        const up = connect(Number(target.port), '127.0.0.1')
        let readOnly = false
        let late = false
        client.on('error', () => {})
        up.on('error', () => {})
        client.on('close', () => !late && up.destroy())
        up.on('close', () => client.destroy())
        client.on('data', (chunk) => {
          const said = chunk.toString('latin1')
          if (said.includes('repeatable read read only')) readOnly = true
          if (said.includes('commit\0')) {
            if (readOnly) readOnly = false
            else if (armed) {
              /* the connection is lost while COMMIT is still on its way */
              armed = false
              late = true
              client.destroy()
              setTimeout(() => up.write(chunk), LATE_MS)
              return
            }
          }
          up.write(chunk)
        })
        up.on('data', (chunk) => client.writable && client.write(chunk))
      })
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
      const url = new URL(database.pg.url)
      url.port = String((proxy.address() as AddressInfo).port)
      const server = await startRust(binary!, {
        env: env({ DIAZO_TEST_CANVAS_OWNER: '1', DATABASE_URL: url.href }),
      })
      try {
        expect(await comments(server, 'r6')).toEqual([200, '[]'])
        armed = true
        const doubted = await edit(server, comment('r6-c', 'r6'))
        expect(doubted[0]).toBe(503)
        await comments(server, 'r6')
        await sleep(LATE_MS + 1000)
        const rows = await q(`select id from comments where id = 'r6-c'`)
        expect(rows).toHaveLength(1)
        const later = await comments(server, 'r6')
        expect(later[1]).toContain('r6-c')
      } finally {
        server.child.kill()
        proxy.close()
      }
    },
    30_000,
  )

  it.skipIf(!real)(
    'R7: stalled canvases do not make another canvas drop its good memory',
    async () => {
      for (let i = 0; i < 6; i++) await canvas(`r7-${i}`)
      const server = await startRust(binary!, { env: env({ DIAZO_TEST_CANVAS_OWNER: '1' }) })
      const locks = q(
        `with held as (select id from canvases where id like 'r7-%' and id <> 'r7-5' for update) select pg_sleep(8), count(*) from held`,
      )
      try {
        for (let i = 0; i < 6; i++) expect((await comments(server, `r7-${i}`))[0]).toBe(200)
        await sleep(300)
        const token = (i: number) => ({
          op: 'set_pages',
          canvasId: `r7-${i}`,
          pages: [{ id: `r7-${i}:p1`, name: 'Renamed' }],
          now: NOW,
        })
        const stalled = [0, 1, 2, 3, 4].map((i) => edit(server, token(i)))
        await sleep(200)
        expect((await comments(server, 'r7-5'))[0]).toBe(200)
        const other = await edit(server, token(5))
        expect(other[0]).toBe(200)
        const after = await health(server)
        expect(after.bytes).toBeGreaterThan(0)
        expect(after.canvases).toBeGreaterThanOrEqual(1)
        await Promise.all(stalled)
      } finally {
        await locks
        server.child.kill()
      }
    },
    40_000,
  )

  it.skipIf(!real)(
    'R7b: fourteen stalled canvases do not make another canvas drop its good memory',
    async () => {
      for (let i = 0; i < 15; i++) await canvas(`r7b-${i}`)
      const server = await startRust(binary!, { env: env({ DIAZO_TEST_CANVAS_OWNER: '1' }) })
      const locks = q(
        `with held as (select id from canvases where id like 'r7b-%' and id <> 'r7b-14' for update) select pg_sleep(10), count(*) from held`,
      )
      try {
        for (let i = 0; i < 15; i++) expect((await comments(server, `r7b-${i}`))[0]).toBe(200)
        await sleep(300)
        const token = (i: number) => ({
          op: 'set_pages',
          canvasId: `r7b-${i}`,
          pages: [{ id: `r7b-${i}:p1`, name: 'Renamed' }],
          now: NOW,
        })
        const stalled = Array.from({ length: 14 }, (_, i) => i).map((i) => edit(server, token(i)))
        await sleep(200)
        expect((await comments(server, 'r7b-14'))[0]).toBe(200)
        const other = await edit(server, token(14))
        expect(other[0]).toBe(200)
        const after = await health(server)
        expect(after.bytes).toBeGreaterThan(0)
        expect(after.canvases).toBeGreaterThanOrEqual(1)
        await Promise.all(stalled)
      } finally {
        await locks
        server.child.kill()
      }
    },
    40_000,
  )

  it.skipIf(!real)(
    'R8: a healthy canvas keeps its memory while its edit waits on a saturated pool',
    async () => {
      for (let i = 0; i < 6; i++) await canvas(`r8-${i}`)
      const server = await startRust(binary!, { env: env({ DIAZO_TEST_CANVAS_OWNER: '1' }) })
      await q(
        `create function r8_slow_commit() returns trigger language plpgsql as $$
         begin
           if old.id like 'r8-%' and old.id <> 'r8-5' then perform pg_sleep(8); end if;
           return null;
         end $$`,
      )
      await q(
        `create constraint trigger r8_slow_commit after update on canvases
         deferrable initially deferred for each row execute function r8_slow_commit()`,
      )
      try {
        for (let i = 0; i < 6; i++) expect((await comments(server, `r8-${i}`))[0]).toBe(200)
        await sleep(300)
        const token = (i: number, name: string) => ({
          op: 'set_pages',
          canvasId: `r8-${i}`,
          pages: [{ id: `r8-${i}:p1`, name }],
          now: NOW,
        })
        /* The five locked canvases hold every pool connection in a slow COMMIT. */
        const stalled = Array.from({ length: 5 }, (_, i) => edit(server, token(i, 'Slow')))
        await sleep(200)
        const other = await edit(server, token(5, 'Healthy'))
        expect(other[0]).toBe(200)
        const after = await health(server)
        expect(after.bytes).toBeGreaterThan(0)
        expect(after.canvases).toBeGreaterThanOrEqual(1)
        expect((await comments(server, 'r8-5'))[0]).toBe(200)
        await Promise.all(stalled)
      } finally {
        await q(`drop trigger if exists r8_slow_commit on canvases`)
        await q(`drop function if exists r8_slow_commit()`)
        server.child.kill()
      }
    },
    40_000,
  )

  it.skipIf(!real)(
    'R9: a load that takes memory over the budget evicts before answering',
    async () => {
      const html = 'x'.repeat(100_000)
      for (const id of ['r9-a', 'r9-b', 'r9-c']) {
        await canvas(id)
        await q(
          `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
           select $1 || '-' || g, $1, $1 || ':p1', 'F', 0, 0, 1, 1, $2, g, g, 'S' from generate_series(1, 500) g`,
          [id, html],
        )
      }
      const server = await startRust(binary!, { env: env({ DIAZO_TEST_CANVAS_OWNER: '1' }) })
      try {
        for (const id of ['r9-a', 'r9-b', 'r9-c']) expect((await comments(server, id))[0]).toBe(200)
        const after = await health(server)
        expect(after.bytes).toBeLessThanOrEqual(after.budgetBytes)
        expect(after.evictions).toBeGreaterThanOrEqual(1)
        expect(after.canvases).toBe(2)
      } finally {
        server.child.kill()
      }
    },
    120_000,
  )

  const pagesEdit = (id: string, name: string) => ({
    op: 'set_pages',
    canvasId: id,
    pages: [
      { id: `${id}:p1`, name },
      { id: `${id}:p2`, name: 'P2' },
    ],
    now: NOW,
  })
  const own = (extra: Record<string, string> = {}) =>
    startRust(binary!, { env: env({ DIAZO_TEST_CANVAS_OWNER: '1', ...extra }) })

  it('N1: an old comment past the window of 100 does not lock the canvas', async () => {
    await canvas('n1')
    await frame('n1-f', 'n1')
    await q(
      `insert into comments (id, canvas_id, snippet, from_name, text, at)
       select 'n1-' || g, 'n1', '', 'V', 't', g + 10 from generate_series(1, 100) g`,
    )
    await q(
      `insert into comments (id, canvas_id, frame_id, selector, snippet, from_name, text, at)
       values ('n1-old', 'n1', 'n1-f', 'div > p', '', 'V', 'old', 1)`,
    )
    const d = await comments(direct, 'n1')
    const o = await comments(owner, 'n1')
    const e = await edit(owner, {
      op: 'update_frame',
      frameId: 'n1-f',
      patch: { x: 5 },
      by: 'V',
      now: NOW,
    })
    expect([o[0], e[0]]).toEqual([200, 200])
    expect(o).toEqual(d)
  })

  it.skipIf(!real)(
    'N2: a connection lost without a close does not lock the canvas for good',
    async () => {
      await canvas('n2')
      const target = new URL(database.pg.url)
      let armed = false
      const proxy = createTcp((client) => {
        const up = connect(Number(target.port), '127.0.0.1')
        let readOnly = false
        let lost = false
        client.on('error', () => {})
        up.on('error', () => {})
        client.on('close', () => !lost && up.destroy())
        up.on('close', () => client.destroy())
        client.on('data', (chunk) => {
          const said = chunk.toString('latin1')
          if (said.includes('repeatable read read only')) readOnly = true
          if (said.includes('commit\0')) {
            if (readOnly) readOnly = false
            else if (armed) {
              armed = false
              lost = true
              client.destroy()
              return
            }
          }
          up.write(chunk)
        })
        up.on('data', (chunk) => client.writable && client.write(chunk))
      })
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
      const url = new URL(database.pg.url)
      url.port = String((proxy.address() as AddressInfo).port)
      const server = await own({ DATABASE_URL: url.href })
      try {
        expect((await comments(server, 'n2'))[0]).toBe(200)
        armed = true
        expect((await edit(server, comment('n2-c', 'n2')))[0]).toBe(503)
        const start = Date.now()
        let last = 0
        while (Date.now() - start < 30_000) {
          last = (await comments(server, 'n2'))[0]
          if (last === 200) break
          await sleep(300)
        }
        expect(last).toBe(200)
      } finally {
        server.child.kill()
        await q(
          `select pg_terminate_backend(pid) from pg_stat_activity
           where datname = current_database() and state like 'idle in%'`,
        )
        proxy.close()
      }
    },
    60_000,
  )

  it.skipIf(!real)(
    'N3: an edit answered after 16 s is not saved behind the back of its caller',
    async () => {
      await canvas('n3')
      const server = await own()
      const locks = q(
        `with held as (select id from canvases where id = 'n3' for update) select pg_sleep(18), count(*) from held`,
      )
      try {
        expect((await comments(server, 'n3'))[0]).toBe(200)
        await sleep(200)
        const start = Date.now()
        const answers = await Promise.all(
          Array.from({ length: 6 }, async (_, i) => {
            await sleep(i * 30)
            const r = await edit(server, pagesEdit('n3', `E${i}`))
            return [i, r[0], (Date.now() - start) / 1000] as const
          }),
        )
        const late = answers.filter(([, status, at]) => at > 16 && status === 200)
        expect(late).toEqual([])
        expect(await q(`select pages->0->>'name' as name from canvases where id = 'n3'`)).toEqual([{ name: 'P1' }])
      } finally {
        await locks
        server.child.kill()
      }
    },
    60_000,
  )

  it.skipIf(!real)(
    'N4: one canvas larger than the budget is not read again at each request',
    async () => {
      await canvas('n4')
      await q(
        `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
         select 'n4-' || g, 'n4', 'n4:p1', 'F', 0, 0, 1, 1, $1, g, g, 'S' from generate_series(1, 1400) g`,
        ['x'.repeat(100_000)],
      )
      const server = await own()
      try {
        for (let i = 0; i < 4; i++) expect((await comments(server, 'n4'))[0]).toBe(200)
        const after = await health(server)
        expect(after.loads).toBe(1)
        expect(after.canvases).toBe(1)
        expect(after.evictions).toBe(0)
      } finally {
        server.child.kill()
      }
    },
    60_000,
  )

  it.skipIf(!real)(
    'N5: 80 edits at once: 64 taken, 16 refused, no doubt',
    async () => {
      await canvas('n5')
      const server = await own()
      expect((await comments(server, 'n5'))[0]).toBe(200)
      const locks = q(
        `with held as (select id from canvases where id = 'n5' for update) select pg_sleep(2), count(*) from held`,
      )
      try {
        await sleep(200)
        const all = await Promise.all(Array.from({ length: 80 }, (_, i) => edit(server, pagesEdit('n5', `E${i}`))))
        const after = await health(server)
        const ok = all.filter((a) => a[0] === 200).length
        const refused = all.filter((a) => a[0] === 503).length
        expect([ok, refused, after.loads, after.uncertain, after.reloadsAfterDoubt]).toEqual([64, 16, 1, 0, 0])
        expect((await edit(server, pagesEdit('n5', 'After')))[0]).toBe(200)
      } finally {
        await locks
        server.child.kill()
      }
    },
    30_000,
  )

  it('N6: a refused comment id leaves both canvases and the memory as they were', async () => {
    await canvas('n6a')
    await canvas('n6b')
    const server = await own()
    try {
      expect((await edit(server, comment('n6-c', 'n6b')))[0]).toBe(200)
      expect((await comments(server, 'n6a'))[0]).toBe(200)
      const before = await health(server)
      expect((await edit(server, comment('n6-c', 'n6a', { text: 'moved' })))[0]).toBe(409)
      expect((await edit(direct, comment('n6-c', 'n6a', { text: 'moved' })))[0]).toBe(409)
      expect(await q(`select canvas_id, text from comments where id = 'n6-c'`)).toEqual([
        { canvas_id: 'n6b', text: 'n6-c' },
      ])
      const after = await health(server)
      expect([after.loads, after.uncertain, after.reloadsAfterDoubt]).toEqual([before.loads, 0, 0])
    } finally {
      server.child.kill()
    }
  })
})
