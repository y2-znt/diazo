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
import { rustBinary, startRust, type RustServer } from './rustParityRig.ts'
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

  const startEditServer = () =>
    startRust(binary!, {
      env: {
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: 'owner-secret-owner-secret-owner-secret',
        BETTER_AUTH_URL: 'http://127.0.0.1:4400',
        CANVAS_VERSIONS_FILE: versionsFile,
        NODE_SERVER_URL: stubUrl,
      },
    })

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
    const confirmed: number[] = []
    const exited = new Promise<void>((resolve) => rust.child.once('exit', () => resolve()))
    const requests = Array.from({ length: 120 }, async (_, i) => {
      try {
        const response = await edit({
          op: 'set_tokens',
          canvasId: CANVAS,
          inputs: [{ name: `--kill-${i}`, type: 'color', value: `v${i}` }],
          by: 'owner',
          now: BASE + 100 + i,
        })
        if (response.ok) {
          confirmed.push(i)
          if (confirmed.length === 3 && rust.child.exitCode === null) rust.child.kill('SIGKILL')
        }
        return response.status
      } catch {
        return 0
      }
    })
    await Promise.all(requests)
    await exited
    expect(confirmed.length).toBeGreaterThanOrEqual(3)
    expect(confirmed.length).toBeLessThan(120)
    const rows = await database.pg.query<{ name: string; value: string }>(
      `select name, value from design_tokens where canvas_id = $1 and name like '--kill-%'`,
      [CANVAS],
    )
    for (const i of confirmed) {
      expect(rows.find((row) => row.name === `--kill-${i}`)?.value).toBe(`v${i}`)
    }
    rust = await startEditServer()
    const after = await edit({
      op: 'set_tokens',
      canvasId: CANVAS,
      inputs: [{ name: '--after-kill', type: 'color', value: '#fff' }],
      by: 'owner',
      now: BASE + 500,
    })
    expect(after.status).toBe(200)
    const rows2 = await database.pg.query(`select name from design_tokens where name = '--after-kill'`)
    expect(rows2).toHaveLength(1)
  }, 60_000)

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
