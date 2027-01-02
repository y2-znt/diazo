/*
 * DIA-60-7 on a real Postgres (REVIEW_PG_URL or EMBEDDED_POSTGRES_BIN): the
 * transactions and partial failures of duplication, deletion and account
 * purge. PGlite runs one transaction at a time, so without either variable
 * the tests fall back to it (and still pass).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary, startRust, writtenBy, type Answer, type RustServer } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres } from './realPostgres.ts'
import { startDatabase as startPglite } from './workerRig.ts'

const binary = rustBinary()
const embedded = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const reviewUrl = process.env.REVIEW_PG_URL ?? ''
const realPostgres = Boolean(reviewUrl || embedded)
let localPostgres: LocalPostgres | undefined

async function startDatabase() {
  if (reviewUrl) return startPostgresDatabase(reviewUrl)
  if (embedded) {
    localPostgres = await startLocalPostgres()
    return startPostgresDatabase(localPostgres.url)
  }
  return startPglite()
}

const SECRET_KEY = 'pg-lifecycle-secret-pg-lifecycle-secret'

function ask(
  port: number,
  method: string,
  url: string,
  cookie: string,
  body?: unknown,
  headers: Record<string, string> = {},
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

describe.skipIf(!binary)('canvas lifecycle transactions on a real Postgres', () => {
  let dir: string
  let versionsFile: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer

  const query = <T = Record<string, unknown>>(sql: string, values: unknown[] = []) =>
    database.pg.query<T & Record<string, unknown>>(sql, values)
  const waitFor = (label: string, check: () => Promise<boolean>) => until(check, label, 8000)
  const secret = () => readFileSync(versionsFile).subarray(8, 72).toString('latin1')

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-canvas-pg-'))
    versionsFile = path.join(dir, 'versions')
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: SECRET_KEY,
      CANVAS_VERSIONS_FILE: versionsFile,
      SMTP_HOST: '',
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
    await localPostgres?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  async function refuseInserts(table: string) {
    await query(
      `create or replace function refuse_copy() returns trigger language plpgsql as $$ begin raise exception 'refused for the test'; end $$`,
    )
    await query(
      `create trigger refuse_copy before insert on ${table} for each statement execute function refuse_copy()`,
    )
    return async () => {
      await query(`drop trigger refuse_copy on ${table}`)
      await query('drop function refuse_copy()')
    }
  }

  it('never leaves a ghost canvas when duplication fails halfway, on Node and Rust', async () => {
    const users = {
      node: new Client(node),
      rust: new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` }),
    }
    await users.node.signUp('pg-dup-node@test.dev', 'PG Dup Node')
    await users.rust.signUp('pg-dup-rust@test.dev', 'PG Dup Rust')
    for (const [who, port] of [
      ['node', node.port],
      ['rust', rust.port],
    ] as const) {
      const client = users[who]
      const me = (await (await client.get('/api/me')).json()) as { id: string }
      const created = await ask(port, 'POST', '/api/canvases', client.header(), { name: `Dup ${who}` })
      expect(created.status).toBe(200)
      const id = json<{ id: string }>(created).id
      const frame = await ask(node.port, 'POST', `/api/canvases/${id}/frames`, client.header(), {
        name: 'Shot',
        html: '<img src="/a/copyref.png">',
      })
      expect(frame.status).toBe(200)
      const frameId = json<{ id: string }>(frame).id
      expect(
        (
          await ask(port, 'POST', `/api/canvases/${id}/tokens`, client.header(), {
            name: '--ink',
            type: 'color',
            value: '#111',
          })
        ).status,
      ).toBe(200)
      expect((await ask(port, 'POST', `/api/canvases/${id}/references`, client.header(), { frameId })).status).toBe(200)
      await waitFor(`source fixtures of ${who}`, async () => {
        const frames = await query('select 1 from frames where canvas_id = $1', [id])
        const tokens = await query('select 1 from design_tokens where canvas_id = $1', [id])
        const refs = await query('select 1 from memory_references where canvas_id = $1', [id])
        return frames.length === 1 && tokens.length === 1 && refs.length === 1
      })
      const before = await query<{ n: number }>('select count(*)::int as n from canvases where owner_id = $1', [me.id])
      const drop = await refuseInserts('asset_refs')
      try {
        const failed = await ask(port, 'POST', `/api/canvases/${id}/duplicate`, client.header())
        expect(failed.status).toBeGreaterThanOrEqual(500)
        expect(json(failed)).toEqual({ error: 'could not duplicate canvas' })
        if (who === 'rust') expect(writtenBy(failed)).toBe('rust')
        const after = await query<{ n: number }>('select count(*)::int as n from canvases where owner_id = $1', [me.id])
        expect(after[0]?.n).toBe(before[0]?.n)
        expect(await query('select 1 from canvases where name = $1', [`Dup ${who} copy`])).toEqual([])
        expect(await query('select 1 from asset_refs where frame_id = $1', [frameId])).toHaveLength(1)
      } finally {
        await drop()
      }
      const retried = await ask(port, 'POST', `/api/canvases/${id}/duplicate`, client.header())
      expect(retried.status).toBe(200)
      const copy = json<{ id: string; frames: { id: string; html: string }[] }>(retried)
      expect(copy.frames).toHaveLength(1)
      expect(copy.frames[0]?.html).toContain('/a/copyref.png')
      expect(
        await query('select 1 from canvases where id = $1 and name = $2', [copy.id, `Dup ${who} copy`]),
      ).toHaveLength(1)
      expect(await query('select 1 from asset_refs where frame_id = $1', [copy.frames[0]!.id])).toHaveLength(1)
      expect(await query('select 1 from design_tokens where canvas_id = $1', [copy.id])).toHaveLength(1)
      expect(await query('select 1 from memory_references where canvas_id = $1', [copy.id])).toHaveLength(1)
      const count = await query<{ n: number }>('select count(*)::int as n from canvases where owner_id = $1', [me.id])
      expect(count[0]?.n).toBe((before[0]?.n ?? 0) + 1)
    }
  })

  async function seedCanvas(client: Client, port: number, name: string) {
    const created = await ask(port, 'POST', '/api/canvases', client.header(), { name })
    expect(created.status).toBe(200)
    const id = json<{ id: string }>(created).id
    const frame = await ask(port, 'POST', `/api/canvases/${id}/frames`, client.header(), {
      name: 'F',
      html: '<p>x</p>',
    })
    expect(frame.status).toBe(200)
    const frameId = json<{ id: string }>(frame).id
    expect(
      (
        await ask(port, 'POST', `/api/canvases/${id}/tokens`, client.header(), {
          name: '--ink',
          type: 'color',
          value: '#111',
        })
      ).status,
    ).toBe(200)
    expect(
      (await ask(port, 'PUT', `/api/canvases/${id}/guidelines/tone`, client.header(), { markdown: '# Tone' })).status,
    ).toBe(200)
    await query(`insert into chat_messages (id, canvas_id, from_name, text, at) values ($1, $2, 'A', 'hi', 1)`, [
      `chat-${id}`,
      id,
    ])
    await query(
      `insert into tasks (id, canvas_id, agent_name, color, status, started_at) values ($1, $2, 'A', '#000', 'done', 1)`,
      [`task-${id}`, id],
    )
    await waitFor(`rows of ${name}`, async () => {
      const frames = await query('select 1 from frames where canvas_id = $1', [id])
      const tokens = await query('select 1 from design_tokens where canvas_id = $1', [id])
      const guidelines = await query('select 1 from guidelines where canvas_id = $1', [id])
      return frames.length === 1 && tokens.length === 1 && guidelines.length === 1
    })
    return { id, frameId }
  }

  async function expectRustGone(canvas: { id: string; frameId: string }) {
    expect(await query('select 1 from canvases where id = $1', [canvas.id])).toEqual([])
    for (const table of [
      'frames',
      'frame_versions',
      'comments',
      'guidelines',
      'guideline_versions',
      'design_tokens',
      'components',
      'scene_media',
      'canvas_members',
    ]) {
      expect(await query(`select 1 from ${table} where canvas_id = $1`, [canvas.id]), table).toEqual([])
    }
    expect(await query('select 1 from asset_refs where frame_id = $1', [canvas.frameId])).toEqual([])
  }

  async function expectGone(canvas: { id: string; frameId: string }) {
    await expectRustGone(canvas)
    for (const table of ['tasks', 'chat_messages', 'run_frames', 'activity', 'reviews', 'feedback']) {
      expect(await query(`select 1 from ${table} where canvas_id = $1`, [canvas.id]), table).toEqual([])
    }
  }

  it('empties every table on delete and retries after either side fails partway', async () => {
    const owner = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
    await owner.signUp('pg-delete-owner@test.dev', 'PG Delete')
    /* the Node purge falls first: Rust keeps everything and the canvas stays */
    const first = await seedCanvas(owner, node.port, 'Node purge fails')
    await query(
      `create or replace function refuse_delete() returns trigger language plpgsql as $$ begin raise exception 'refused for the test'; end $$`,
    )
    await query(
      'create trigger refuse_chat_delete before delete on chat_messages for each statement execute function refuse_delete()',
    )
    try {
      const failed = await ask(rust.port, 'DELETE', `/api/canvases/${first.id}`, owner.header())
      expect(failed.status).toBe(503)
      expect(writtenBy(failed)).toBe('rust')
      expect(await query('select 1 from canvases where id = $1', [first.id])).toHaveLength(1)
      expect(await query('select 1 from frames where canvas_id = $1', [first.id])).toHaveLength(1)
      expect(await query('select 1 from design_tokens where canvas_id = $1', [first.id])).toHaveLength(1)
      expect(await query('select 1 from tasks where canvas_id = $1', [first.id])).toHaveLength(1)
      expect(await query('select 1 from chat_messages where canvas_id = $1', [first.id])).toHaveLength(1)
      const list = await ask(rust.port, 'GET', '/api/canvases', owner.header())
      expect(json<{ id: string }[]>(list).some((canvas) => canvas.id === first.id)).toBe(true)
    } finally {
      await query('drop trigger refuse_chat_delete on chat_messages')
      await query('drop function refuse_delete()')
    }
    const deleted = await ask(rust.port, 'DELETE', `/api/canvases/${first.id}`, owner.header())
    expect(deleted.status).toBe(200)
    await expectGone(first)
    expect((await ask(rust.port, 'DELETE', `/api/canvases/${first.id}`, owner.header())).status).toBe(404)

    /* Node purged its rows, then Rust's delete fails: the canvas stays visible
       and a retry finishes the job without a duplicate or an error */
    const second = await seedCanvas(owner, node.port, 'Rust delete fails')
    const room = await openRoom(node.port, owner.header(), second.id)
    try {
      await query(
        `create or replace function refuse_token_delete() returns trigger language plpgsql as $$ begin raise exception 'refused for the test'; end $$`,
      )
      await query(
        'create trigger refuse_token_delete before delete on design_tokens for each statement execute function refuse_token_delete()',
      )
      try {
        const failed = await ask(rust.port, 'DELETE', `/api/canvases/${second.id}`, owner.header())
        expect(failed.status).toBe(503)
        /* Node's own tables went first; Rust's rows and the canvas remain */
        expect(await query('select 1 from tasks where canvas_id = $1', [second.id])).toEqual([])
        expect(await query('select 1 from chat_messages where canvas_id = $1', [second.id])).toEqual([])
        expect(await query('select 1 from canvases where id = $1', [second.id])).toHaveLength(1)
        expect(await query('select 1 from frames where canvas_id = $1', [second.id])).toHaveLength(1)
        expect(await query('select 1 from design_tokens where canvas_id = $1', [second.id])).toHaveLength(1)
        expect(room.messages.some((message) => message.type === 'canvas:deleted')).toBe(false)
        expect(
          json<{ id: string }[]>(await ask(rust.port, 'GET', '/api/canvases', owner.header())).some(
            (canvas) => canvas.id === second.id,
          ),
        ).toBe(true)
      } finally {
        await query('drop trigger refuse_token_delete on design_tokens')
        await query('drop function refuse_token_delete()')
      }
      const retried = await ask(rust.port, 'DELETE', `/api/canvases/${second.id}`, owner.header())
      expect(retried.status).toBe(200)
      expect(await query('select 1 from design_tokens where canvas_id = $1', [second.id])).toEqual([])
      await expectGone(second)
      await until(() => room.messages.some((message) => message.type === 'canvas:deleted'), 'canvas:deleted')
      expect(room.messages.filter((message) => message.type === 'canvas:deleted')).toHaveLength(1)
      expect((await ask(rust.port, 'DELETE', `/api/canvases/${second.id}`, owner.header())).status).toBe(404)
      expect(room.messages.filter((message) => message.type === 'canvas:deleted')).toHaveLength(1)
    } finally {
      room.close()
    }
    /* Node's purge endpoint is idempotent on its own: Node rows go, Rust rows stay */
    const third = await seedCanvas(owner, node.port, 'Purge endpoint')
    const purgeNode = (headers: Record<string, string> = {}) =>
      ask(node.port, 'POST', `/internal/canvas-owner/canvases/${third.id}/purge`, '', {}, headers)
    expect((await purgeNode()).status).toBe(404)
    expect((await purgeNode({ 'x-diazo-secret': secret() })).status).toBe(204)
    expect((await purgeNode({ 'x-diazo-secret': secret() })).status).toBe(204)
    expect(await query('select 1 from tasks where canvas_id = $1', [third.id])).toEqual([])
    expect(await query('select 1 from chat_messages where canvas_id = $1', [third.id])).toEqual([])
    expect(await query('select 1 from canvases where id = $1', [third.id])).toHaveLength(1)
    expect(await query('select 1 from frames where canvas_id = $1', [third.id])).toHaveLength(1)
    /* and the canvas still deletes cleanly afterwards */
    expect((await ask(rust.port, 'DELETE', `/api/canvases/${third.id}`, owner.header())).status).toBe(200)
    await expectGone(third)
  })

  it('purges an account idempotently, even when called twice at once, and detaches doomed workspaces', async () => {
    const owner = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
    const friend = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
    await owner.signUp('pg-purge-owner@test.dev', 'PG Purge Owner')
    await friend.signUp('pg-purge-friend@test.dev', 'PG Purge Friend')
    const ownerId = ((await (await owner.get('/api/me')).json()) as { id: string }).id
    const friendId = ((await (await friend.get('/api/me')).json()) as { id: string }).id
    const wsAnswer = await ask(rust.port, 'POST', '/api/workspaces', owner.header(), { name: 'Doomed' })
    expect(wsAnswer.status).toBe(200)
    const ws = json<{ id: string }>(wsAnswer).id
    expect(
      (
        await ask(node.port, 'POST', `/api/workspaces/${ws}/members`, owner.header(), {
          email: 'pg-purge-friend@test.dev',
        })
      ).status,
    ).toBe(200)
    const personal = await seedCanvas(owner, node.port, 'Personal')
    const shared = await seedCanvas(owner, node.port, 'Shared')
    const inWs = await seedCanvas(owner, node.port, 'In doomed ws')
    expect(
      (
        await ask(rust.port, 'POST', `/api/canvases/${shared.id}/members`, owner.header(), {
          email: 'pg-purge-friend@test.dev',
        })
      ).status,
    ).toBe(200)
    expect(
      (await ask(rust.port, 'PUT', `/api/canvases/${inWs.id}/workspace`, owner.header(), { workspaceId: ws })).status,
    ).toBe(200)
    /* a canvas of the friend inside the doomed workspace: detached, kept */
    const created = await ask(rust.port, 'POST', '/api/canvases', friend.header(), {
      name: 'Friend in ws',
      workspaceId: ws,
    })
    expect(created.status).toBe(200)
    const friends = json<{ id: string }>(created).id
    await waitFor('shared membership', async () => {
      const rows = await query('select 1 from canvas_members where canvas_id = $1 and user_id = $2', [
        shared.id,
        friendId,
      ])
      return rows.length === 1
    })
    const body = { doomedWorkspaces: [ws] }
    const purge = () =>
      ask(rust.port, 'POST', `/internal/canvas-owner/purge-user/${ownerId}`, '', body, { 'x-diazo-secret': secret() })
    const [a, b] = await Promise.all([purge(), purge()])
    expect([a.status, b.status]).toEqual([200, 200])
    expect([json(a), json(b)]).toEqual([{ ok: true }, { ok: true }])
    await expectRustGone(personal)
    await expectRustGone(inWs)
    expect(await query('select 1 from canvases where id = $1', [shared.id])).toHaveLength(1)
    expect(
      await query('select user_id from canvas_members where canvas_id = $1 order by user_id', [shared.id]),
    ).toEqual([{ user_id: friendId }])
    expect(await query('select 1 from canvas_members where user_id = $1', [ownerId])).toEqual([])
    expect(await query('select id, workspace_id from canvases where id = $1', [friends])).toEqual([
      { id: friends, workspace_id: null },
    ])
    expect(await query('select 1 from canvases where id = $1', [friends])).toHaveLength(1)
    const again = await purge()
    expect(again.status).toBe(200)
    expect(await query('select 1 from canvases where id = $1', [friends])).toHaveLength(1)
  })

  it(
    'keeps the event queue moving when Node refuses one event, and catches Node up from Postgres',
    { timeout: 120_000 },
    async () => {
      const owner = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
      const friend = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
      await owner.signUp('pg-poison-owner@test.dev', 'PG Poison Owner')
      await friend.signUp('pg-poison-friend@test.dev', 'PG Poison Friend')
      const big = json<{ id: string }>(
        await ask(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Big references' }),
      ).id
      const made = await ask(node.port, 'POST', '/api/libraries', owner.header(), { canvasId: big, preset: 'sheets' })
      expect(made.status).toBe(201)
      await waitFor('the source library row', async () => {
        const rows = await query('select 1 from libraries where canvas_id = $1', [big])
        return rows.length === 1
      })
      await query(
        `insert into memory_references (id, canvas_id, frame_id, title, html, width, height, pinned_by, pinned_at)
       select 'bigref'||g, $1, 'f', 't', repeat('x', 5000000), 1, 1, 'x', 1 from generate_series(1, 7) g`,
        [big],
      )
      const duplicated = await ask(rust.port, 'POST', `/api/canvases/${big}/duplicate`, owner.header())
      expect(duplicated.status).toBe(200)
      expect(writtenBy(duplicated)).toBe('rust')
      const copyId = /^\{"id":"([^"]+)"/.exec(duplicated.body)?.[1]
      expect(copyId).toBeTruthy()
      expect(
        json<{ library?: { visibility: string; items: number; variants: number } }>(duplicated).library,
      ).toMatchObject({ visibility: 'private', items: 0, variants: 0 })
      /* the oversized upsert was refused with 413; resync loaded the copy and
         its library from Postgres */
      await waitFor('Node to adopt the big copy from Postgres', async () => {
        const list = await ask(node.port, 'GET', '/api/canvases', owner.header())
        return list.status === 200 && list.body.includes(copyId as string)
      })
      await waitFor('the copied library row after the refused upsert', async () => {
        const rows = await query('select 1 from libraries where canvas_id = $1', [copyId])
        return rows.length === 1
      })
      expect((await ask(node.port, 'GET', `/api/libraries/${copyId}`, owner.header())).status).toBe(200)
      const other = json<{ id: string }>(
        await ask(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Other' }),
      ).id
      const added = await ask(rust.port, 'POST', `/api/canvases/${other}/members`, owner.header(), {
        email: 'pg-poison-friend@test.dev',
      })
      expect(added.status).toBe(200)
      const userId = json<{ userId: string }>(added).userId
      expect((await ask(node.port, 'GET', `/api/canvases/${other}`, friend.header())).status).toBe(200)
      const removed = await ask(rust.port, 'DELETE', `/api/canvases/${other}/members/${userId}`, owner.header())
      expect(removed.status).toBe(200)
      expect((await ask(node.port, 'GET', `/api/canvases/${other}`, friend.header())).status).toBe(403)
    },
  )

  it('duplicates 500 frames and their asset references with grouped inserts', { timeout: 60_000 }, async () => {
    const owner = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
    await owner.signUp('pg-bigdup@test.dev', 'PG Bigdup')
    const id = json<{ id: string }>(await ask(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Wide' })).id
    await query(
      `insert into frames (id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by,
                           lint, checks)
       select 'bigf'||g, $1, 'F'||g, 0, 0, 100, 100,
              repeat('<p>lorem ipsum</p>', 200)||'<img src="/a/a'||g||'.png"><img src="/a/b'||g||'.png">',
              g, g, 'x',
              case when g = 1 then '{"score":1,"issues":[]}'::jsonb end,
              case when g = 1 then '{"width":1440}'::jsonb end
       from generate_series(1, 500) g`,
      [id],
    )
    const started = performance.now()
    const answer = await ask(rust.port, 'POST', `/api/canvases/${id}/duplicate`, owner.header())
    const elapsed = Math.round(performance.now() - started)
    expect(answer.status, `500 frames in ${elapsed}ms`).toBe(200)
    expect(writtenBy(answer)).toBe('rust')
    const copy = json<{ id: string; frames: { id: string; html: string }[] }>(answer)
    expect(copy.frames).toHaveLength(500)
    const frames = await query<{ n: number }>('select count(*)::int as n from frames where canvas_id = $1', [copy.id])
    expect(frames[0]?.n).toBe(500)
    const refs = await query<{ n: number }>(
      `select count(*)::int as n from asset_refs r join frames f on f.id = r.frame_id where f.canvas_id = $1`,
      [copy.id],
    )
    expect(refs[0]?.n).toBe(1000)
    const checked = await query<{ lint: string | null; checks: string | null }>(
      `select lint::text as lint, checks::text as checks from frames where canvas_id = $1 and name = 'F1'`,
      [copy.id],
    )
    expect(JSON.parse(checked[0]?.lint ?? 'null')).toEqual({ score: 1, issues: [] })
    expect(JSON.parse(checked[0]?.checks ?? 'null')).toEqual({ width: 1440 })
    expect(elapsed, `500 frames duplicated in ${elapsed}ms`).toBeLessThan(5000)
  })

  it('keeps the event queue moving when copying a huge library fails', { timeout: 60_000 }, async () => {
    const owner = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
    const friend = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
    await owner.signUp('pg-biglib-owner@test.dev', 'PG Biglib Owner')
    await friend.signUp('pg-biglib-friend@test.dev', 'PG Biglib Friend')
    const sourceAnswer = await ask(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Big library' })
    expect(sourceAnswer.status).toBe(200)
    const sourceId = json<{ id: string }>(sourceAnswer).id
    const made = await ask(node.port, 'POST', '/api/libraries', owner.header(), {
      canvasId: sourceId,
      preset: 'sheets',
    })
    expect(made.status).toBe(201)
    await waitFor('the source library row', async () => {
      const rows = await query('select 1 from libraries where canvas_id = $1', [sourceId])
      return rows.length === 1
    })
    await query(
      `insert into library_item_meta (canvas_id, item_id, label, category, use_count, updated_at)
       select $1, 'bigitem' || g, 'Label ' || g, 'cat', g, 1 from generate_series(1, 6000) g`,
      [sourceId],
    )
    const otherId = json<{ id: string }>(
      await ask(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Other' }),
    ).id
    const added = await ask(rust.port, 'POST', `/api/canvases/${otherId}/members`, owner.header(), {
      email: 'pg-biglib-friend@test.dev',
    })
    expect(added.status).toBe(200)
    const friendId = json<{ userId: string }>(added).userId
    expect((await ask(node.port, 'GET', `/api/canvases/${otherId}`, friend.header())).status).toBe(200)

    const duplicated = await ask(rust.port, 'POST', `/api/canvases/${sourceId}/duplicate`, owner.header())
    expect(duplicated.status).toBe(200)
    expect(writtenBy(duplicated)).toBe('rust')
    const copyId = json<{ id: string }>(duplicated).id
    /* Node's copyItemMeta fails on a single insert of 6000 rows; the failed
       copy must not keep the event queue on this canvas. */
    const frame = await ask(node.port, 'POST', `/api/canvases/${copyId}/frames`, owner.header(), {
      name: 'After failed copy',
      html: '<p>x</p>',
    })
    expect(frame.status).toBe(200)
    const frameId = json<{ id: string }>(frame).id
    await waitFor('the frame row to land', async () => {
      const rows = await query('select 1 from frames where id = $1', [frameId])
      return rows.length === 1
    })
    const removed = await ask(rust.port, 'DELETE', `/api/canvases/${otherId}/members/${friendId}`, owner.header())
    expect(removed.status).toBe(200)
    await waitFor('Node to follow the removal behind the failed copy', async () => {
      const answer = await ask(node.port, 'GET', `/api/canvases/${otherId}`, friend.header())
      return answer.status === 403
    })
    const seen = await ask(node.port, 'GET', `/api/canvases/${copyId}`, owner.header())
    expect(seen.status).toBe(200)
    expect(json<{ frames: { id: string }[] }>(seen).frames.map((item) => item.id)).toContain(frameId)
    expect((await ask(node.port, 'GET', `/api/libraries/${copyId}`, owner.header())).status).toBe(200)
  })

  it.skipIf(!realPostgres)(
    'keeps a canvas that became shared while the account purge was waiting',
    { timeout: 60_000 },
    async () => {
      const owner = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
      const friend = new Client({ ...node, port: rust.port, base: `http://127.0.0.1:${rust.port}` })
      await owner.signUp('pg-race-owner@test.dev', 'PG Race Owner')
      await friend.signUp('pg-race-friend@test.dev', 'PG Race Friend')
      const ownerId = ((await (await owner.get('/api/me')).json()) as { id: string }).id
      const friendId = ((await (await friend.get('/api/me')).json()) as { id: string }).id
      const created = []
      for (const name of ['Locked first', 'Last']) {
        const answer = await ask(rust.port, 'POST', '/api/canvases', owner.header(), { name })
        expect(answer.status).toBe(200)
        created.push(json<{ id: string }>(answer).id)
      }
      await waitFor('the owner canvases to land', async () => {
        const rows = await query<{ id: string }>('select id from canvases where owner_id = $1 order by id', [ownerId])
        return rows.length >= created.length
      })
      const all = (
        await query<{ id: string }>('select id from canvases where owner_id = $1 order by id', [ownerId])
      ).map((row) => row.id)
      const first = all[0]!
      const last = all.at(-1)!
      const pg = (await import('pg')).default
      const lock = new pg.Client({ connectionString: database.pg.url })
      await lock.connect()
      await lock.query('begin')
      await lock.query('select 1 from canvases where id = $1 for update', [first])
      const purge = ask(
        rust.port,
        'POST',
        `/internal/canvas-owner/purge-user/${ownerId}`,
        '',
        {},
        { 'x-diazo-secret': secret() },
      )
      try {
        /* the purge reads the private list, then waits on the locked canvas */
        await waitFor('the purge to wait on the locked canvas', async () => {
          const rows = await query<{ n: number }>(
            `select count(*)::int as n
           from pg_locks l join pg_stat_activity a on a.pid = l.pid
           where not l.granted and a.datname = current_database() and a.query ilike 'delete from canvases%'`,
          )
          return (rows[0]?.n ?? 0) > 0
        })
        const share = await ask(rust.port, 'POST', `/api/canvases/${last}/members`, owner.header(), {
          email: 'pg-race-friend@test.dev',
        })
        expect(share.status).toBe(200)
        await lock.query('commit')
        const finished = await purge
        expect(finished.status).toBe(200)
        expect(json(finished)).toEqual({ ok: true })
      } finally {
        await lock.query('rollback').catch(() => {})
        await lock.end().catch(() => {})
      }
      expect(last === first).toBe(false)
      expect(await query('select 1 from canvases where id = $1', [first])).toEqual([])
      expect(await query('select 1 from canvases where id = $1', [last])).toHaveLength(1)
      expect(
        await query('select 1 from canvas_members where canvas_id = $1 and user_id = $2', [last, friendId]),
      ).toHaveLength(1)
      expect((await ask(node.port, 'GET', `/api/canvases/${last}`, friend.header())).status).toBe(200)
    },
  )
})

function openRoom(port: number, cookie: string, canvasId: string) {
  return import('ws').then(({ default: WebSocket }) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
    const messages: ({ type: string } & Record<string, unknown>)[] = []
    ws.on('error', () => {})
    ws.on('message', (data) => messages.push(JSON.parse(String(data)) as { type: string }))
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `pg-${Math.random()}`, name: 'pg', kind: 'user' })),
    )
    return until(() => messages.some((message) => message.type === 'init'), 'the room to open').then(() => ({
      messages,
      close: () => ws.close(),
    }))
  })
}
