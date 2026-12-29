/*
 * DIA-59-5: one edit at a time per canvas, a killed Rust server loses no
 * confirmed edit, and Node -> Rust -> Node round trip with the 59-1 drain.
 */
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { differences, rustBinary, send, startRust, writtenBy, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const CANVAS = 'owner-canvas'
const SECRET = Buffer.alloc(64, 'a')
const BASE = 1_810_000_000_000

describe.skipIf(!binary)('Rust owns canvas edits one at a time and survives a hard stop', () => {
  let dir: string
  let versionsFile: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let rust: RustServer
  let stub: ReturnType<typeof createServer>
  let stubUrl: string
  let node: Server | undefined

  const secret = () => readFileSync(versionsFile).subarray(8, 72).toString('latin1')

  const rustEnv = () => ({
    DATABASE_URL: database.pg.url,
    BETTER_AUTH_SECRET: 'owner-secret-owner-secret-owner-secret',
    BETTER_AUTH_URL: 'http://127.0.0.1:4400',
    CANVAS_VERSIONS_FILE: versionsFile,
    NODE_SERVER_URL: stubUrl,
    DIAZO_TEST_CANVAS_EDITS: '1',
  })

  const startEditServer = () => startRust(binary!, { env: rustEnv() })

  const edit = (body: unknown) =>
    fetch(`http://127.0.0.1:${rust.port}/internal/canvas-edits`, {
      method: 'POST',
      headers: { 'x-diazo-secret': secret(), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  const nodeEnv = () => ({
    DATABASE_URL: database.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: 'owner-secret-owner-secret-owner-secret',
    CANVAS_VERSIONS_FILE: versionsFile,
    RUST_SERVER_BIN: '',
  })

  const drain = () =>
    fetch(`http://127.0.0.1:${node!.port}/internal/canvas-drain`, {
      method: 'POST',
      headers: { 'x-diazo-secret': secret() },
    })

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-canvas-owner-'))
    versionsFile = path.join(dir, 'versions')
    writeFileSync(versionsFile, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 1024)]))
    database = await startDatabase()
    await database.pg.query(
      `insert into canvases (id, name, pages, created_at, updated_at)
       values ($1, 'Owned', '[{"id":"owner:p1","name":"P1"},{"id":"owner:p2","name":"P2"}]'::jsonb, 1, 2)`,
      [CANVAS],
    )
    await database.pg.query(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       select 'big-f-' || g, $1, case when g <= 250 then 'owner:p1' else 'owner:p2' end,
              'Frame ' || g, g, g, 1440, 900, '<p>' || g || '</p>', 1000 + g, 1000 + g, 'owner'
       from generate_series(1, 500) g`,
      [CANVAS],
    )
    await database.pg.query(
      `insert into design_tokens (canvas_id, name, type, value, "order", updated_at, updated_by)
       values ($1, '--ink', 'color', '#111', 1, 1, 'owner')`,
      [CANVAS],
    )
    stub = createServer((_request, response) => {
      response.writeHead(204).end()
    })
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))
    stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
    rust = await startEditServer()
  }, 120_000)

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    await new Promise<void>((resolve) => stub?.close(() => resolve()))
    await database?.remove()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('serializes two edits that name the same token', async () => {
    const [a, b] = await Promise.all([
      edit({
        op: 'rename_token',
        canvasId: CANVAS,
        name: '--ink',
        newName: '--a',
        by: 'owner',
        now: BASE + 1,
      }),
      edit({
        op: 'rename_token',
        canvasId: CANVAS,
        name: '--ink',
        newName: '--b',
        by: 'owner',
        now: BASE + 2,
      }),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 404])
    const rows = await database.pg.query<{ name: string }>(
      'select name from design_tokens where canvas_id = $1 order by name',
      [CANVAS],
    )
    expect(rows).toHaveLength(1)
    expect(['--a', '--b']).toContain(rows[0]!.name)
  })

  it('keeps every confirmed edit when the Rust process is killed mid-burst', async () => {
    const seed = Number(process.env.DIAZO_CANVAS_KILL_SEED ?? 5959)
    const rounds = Number(process.env.DIAZO_CANVAS_KILL_ROUNDS ?? 12)
    console.log(`canvas kill seed: ${seed}, rounds: ${rounds}`)
    let state = seed
    const random = () => {
      state = (state * 1103515245 + 12345) % 2147483648
      return state / 2147483648
    }
    const lost: number[][] = []
    const half: unknown[] = []
    const confirmedPerRound: number[] = []
    const cutInFlight: number[] = []
    const storedButUnconfirmed: number[] = []
    for (let round = 0; round < rounds; round++) {
      const confirmed: number[] = []
      const exited = new Promise<void>((resolve) => rust.child.once('exit', () => resolve()))
      const wait = 60 + random() * 1200
      let next = 0
      let stopped = false
      const inFlight = new Set<number>()
      const worker = async () => {
        while (!stopped && next < 480) {
          const i = next++
          const mark = `r${round}-e${i}`
          const body =
            i % 2 === 0
              ? {
                  op: 'update_frame',
                  frameId: `big-f-${i + 2}`,
                  patch: { name: mark, html: `/a/${mark}a.png /a/${mark}b.png` },
                  by: mark,
                  now: BASE + 10_000 + round * 1000 + i,
                }
              : {
                  op: 'set_tokens',
                  canvasId: CANVAS,
                  by: mark,
                  now: BASE + 10_000 + round * 1000 + i,
                  inputs: [0, 1, 2].map((n) => ({ name: `--${mark}-${n}`, type: 'color', value: mark })),
                }
          inFlight.add(i)
          try {
            const answer = await edit(body)
            if (answer.ok) confirmed.push(i)
            inFlight.delete(i)
          } catch {
            stopped = true
          }
        }
      }
      setTimeout(() => {
        if (rust.child.exitCode === null) rust.child.kill('SIGKILL')
      }, wait)
      await Promise.all(Array.from({ length: 8 }, () => worker()))
      cutInFlight.push(inFlight.size)
      await exited
      const frames = await database.pg.query<{ id: string; name: string; html: string; by: string; refs: string[] }>(
        `select f.id, f.name, f.html, f.updated_by as by,
                coalesce((select json_agg(r.asset_id order by r.asset_id) from asset_refs r where r.frame_id = f.id), '[]') as refs
         from frames f where f.canvas_id = $1 and f.updated_by like $2`,
        [CANVAS, `r${round}-%`],
      )
      const tokens = await database.pg.query<{ by: string; n: number }>(
        `select updated_by as by, count(*)::int as n from design_tokens where canvas_id = $1 and updated_by like $2 group by 1`,
        [CANVAS, `r${round}-%`],
      )
      const stored = new Set([...frames.map((frame) => frame.by), ...tokens.map((token) => token.by)])
      for (const i of confirmed) if (!stored.has(`r${round}-e${i}`)) lost.push([round, i])
      for (const frame of frames)
        if (
          frame.name !== frame.by ||
          frame.html !== `/a/${frame.by}a.png /a/${frame.by}b.png` ||
          frame.refs.join() !== `${frame.by}a,${frame.by}b`
        )
          half.push(frame)
      for (const token of tokens) if (token.n !== 3) half.push(token)
      confirmedPerRound.push(confirmed.length)
      storedButUnconfirmed.push(stored.size - confirmed.length)
      rust = await startEditServer()
    }
    console.log(
      `canvas kills: ${JSON.stringify({ seed, rounds, confirmedPerRound, cutInFlight, storedButUnconfirmed, lost, half })}`,
    )
    expect(lost).toEqual([])
    expect(half).toEqual([])
    expect(Math.min(...confirmedPerRound)).toBeGreaterThan(0)
    expect(Math.min(...cutInFlight)).toBeGreaterThan(0)

    node = await boot(nodeEnv(), undefined, inject('templateDir'))
    const owner = await new Client(node).signUp('owner-after-kill@test.dev', 'Owner After Kill')
    const loader = await startRust(binary!, {
      env: {
        ...rustEnv(),
        BETTER_AUTH_URL: node.base,
        NODE_SERVER_URL: node.base,
        DIAZO_TEST_CANVAS_LOAD: '1',
      },
    })
    try {
      const cookie = owner.header()
      const url = `/api/canvases/${CANVAS}`
      const [fromNode, fromRust] = [
        await send(node.port, 'GET', url, { cookie }),
        await send(loader.port, 'GET', url, { cookie }),
      ]
      expect(writtenBy(fromRust)).toBe('rust')
      expect(differences(fromNode, fromRust)).toEqual(['header:x-powered-by'])
    } finally {
      loader.child.kill()
      node.stop()
      await node.stopped
      node = undefined
    }
  }, 180_000)

  it('goes Node, drain, Rust, Node again on a 500-frame canvas', async () => {
    rust.child.kill()
    node = await boot(nodeEnv(), undefined, inject('templateDir'))
    const owner = await new Client(node).signUp('owner@test.dev', 'Owner')
    const before = await drain()
    expect([before.status, await before.json()]).toEqual([200, { ok: true }])
    const dataDir = node.dataDir
    node.stop({ keepData: true })
    await node.stopped
    node = undefined
    rust = await startEditServer()
    for (const body of [
      {
        op: 'update_frame',
        frameId: 'big-f-1',
        patch: { html: '<p>rust edit</p>' },
        by: 'Rust',
        now: BASE + 1000,
      },
      {
        op: 'set_tokens',
        canvasId: CANVAS,
        inputs: [{ name: '--rt', type: 'color', value: '#0f0' }],
        by: 'Rust',
        now: BASE + 1001,
      },
      {
        op: 'save_component',
        canvasId: CANVAS,
        component: {
          id: 'rt-comp',
          name: 'Round trip',
          description: '',
          template: '<div></div>',
          css: '',
          rawCss: '',
          head: [],
          props: [],
          slots: [],
          rev: 1,
          mainFrameId: null,
          code: null,
          source: null,
          history: [],
          createdAt: 1,
          updatedAt: 2,
          updatedBy: 'Rust',
        },
      },
      {
        op: 'save_comment',
        comment: {
          id: 'rt-comment',
          canvasId: CANVAS,
          snippet: '',
          text: 'from Rust',
          from: 'Rust',
          at: BASE + 1002,
        },
      },
    ]) {
      const response = await edit(body)
      expect(response.status).toBe(200)
    }
    rust.child.kill()
    node = await boot(nodeEnv(), dataDir, inject('templateDir'))
    const loaded = await owner.get(`/api/canvases/${CANVAS}`)
    expect(loaded.status).toBe(200)
    const canvas = (await loaded.json()) as {
      frames: { id: string; html: string }[]
      tokens?: { name: string }[]
      components?: { id: string }[]
    }
    expect(canvas.frames.find((frame) => frame.id === 'big-f-1')?.html).toBe('<p>rust edit</p>')
    expect(canvas.tokens?.some((token) => token.name === '--rt')).toBe(true)
    expect(canvas.components?.some((component) => component.id === 'rt-comp')).toBe(true)
    const comment = await database.pg.query(`select text from comments where id = 'rt-comment'`)
    expect(comment).toEqual([{ text: 'from Rust' }])
    const patch = await owner.patch('/api/frames/big-f-1', { html: '<p>node again</p>' })
    expect(patch.status).toBe(200)
    const after = await drain()
    expect([after.status, await after.json()]).toEqual([200, { ok: true }])
    await until(async () => {
      const rows = await database.pg.query<{ html: string }>(`select html from frames where id = 'big-f-1'`)
      return rows[0]?.html === '<p>node again</p>'
    }, 'the Node edit in Postgres')
  }, 120_000)
})
