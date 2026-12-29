/*
 * DIA-59-3: the same edit list played by Node (store + persist) and by Rust
 * (the internal canvas edit route) on two identical databases. Frames, pages,
 * tokens, frame versions and asset references must end identical.
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rustBinary, startRust, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const CANVAS = 'write-canvas'
const SECRET = Buffer.alloc(64, 'a')
const BASE_NOW = 1_800_000_000_000

type Edit =
  | { op: 'create_frame'; id: string; canvasId: string; input: Record<string, unknown>; by: string; now: number }
  | {
      op: 'update_frame'
      frameId: string
      patch: Record<string, unknown>
      by: string
      now: number
      annotation?: boolean
    }
  | { op: 'delete_frame'; frameId: string; keepHistory?: boolean; now: number }
  | { op: 'set_pages'; canvasId: string; pages: unknown[]; now: number }
  | { op: 'set_tokens'; canvasId: string; inputs: unknown[]; by: string; now: number }
  | { op: 'rename_token'; canvasId: string; name: string; newName: string; by: string; now: number }
  | { op: 'delete_token'; canvasId: string; name: string; now: number }
  | { op: 'set_token_themes'; canvasId: string; themes: string[]; by: string; now: number }
  | { op: 'rename_token_theme'; canvasId: string; from: string; to: string; by: string; now: number }
  | {
      op: 'save_frame_version'
      version: {
        id: string
        frameId: string
        canvasId: string
        html: string
        width: number
        height: number
        savedAt: number
        savedBy: string
        savedByKind?: string
        runId?: string
      }
      always?: boolean
    }

const seedSql = (pg: Awaited<ReturnType<typeof startDatabase>>['pg']) => {
  const query = (sql: string, params: unknown[] = []) => pg.query(sql, params)
  return (async () => {
    await query(
      `insert into canvases (id, name, pages, guides, token_themes, owner_id, link_access, copy_count, created_at, updated_at)
       values ($1, 'Writes', $2::jsonb, $3::jsonb, $4::jsonb, 'owner-1', 'edit', 0, 100, 200)`,
      [
        CANVAS,
        JSON.stringify([
          { id: 'write:p1', name: 'Page 1', startFrameId: 'frame-1', background: '#fff' },
          { id: 'write:p2', name: 'Page 2' },
        ]),
        JSON.stringify([
          { id: 'g1', pageId: 'write:p1', axis: 'v', at: 10 },
          { id: 'g2', pageId: 'write:p2', axis: 'h', at: 20 },
        ]),
        JSON.stringify(['light', 'dark']),
      ],
    )
    const frames = [
      {
        id: 'frame-1',
        page_id: 'write:p1',
        name: 'Hero',
        x: 10,
        y: 20,
        width: 1440,
        height: 900,
        html: '<div>/a/asset-a.png /a/asset-b.svg /a/asset-a.png</div>',
        created_at: 1000,
        updated_at: 1100,
        updated_by: 'owner-1',
        z: 1,
        approval: '{"status":"ready_for_dev","statusId":"approved","category":"approved","byName":"Vera","at":123}',
      },
      {
        id: 'frame-2',
        page_id: 'write:p1',
        name: 'Two',
        x: 1500,
        y: 20,
        width: 640,
        height: 480,
        html: '',
        created_at: 1001,
        updated_at: 1101,
        updated_by: 'owner-1',
        z: 2,
      },
      {
        id: 'frame-3',
        page_id: 'write:p2',
        name: 'Three',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        html: '',
        created_at: 1002,
        updated_at: 1102,
        updated_by: 'owner-1',
      },
      {
        id: 'history-frame',
        page_id: 'write:p2',
        name: 'History',
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        html: '',
        created_at: 1003,
        updated_at: 1103,
        updated_by: 'owner-1',
      },
      {
        id: 'keep-history',
        page_id: 'write:p1',
        name: 'Keep history',
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        html: '',
        created_at: 1004,
        updated_at: 1104,
        updated_by: 'owner-1',
      },
      {
        id: 'drop-history',
        page_id: 'write:p1',
        name: 'Drop history',
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        html: '',
        created_at: 1005,
        updated_at: 1105,
        updated_by: 'owner-1',
      },
    ]
    for (const frame of frames) {
      await query(
        `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by, z, approval)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
        [
          frame.id,
          CANVAS,
          frame.page_id,
          frame.name,
          frame.x,
          frame.y,
          frame.width,
          frame.height,
          frame.html,
          frame.created_at,
          frame.updated_at,
          frame.updated_by,
          frame.z ?? null,
          frame.approval ?? null,
        ],
      )
    }
    for (let g = 1; g <= 50; g++) {
      const n = String(g).padStart(2, '0')
      await query(
        `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
         values ($1, 'history-frame', $2, $3, 1440, 900, $4, 'owner-1', 'user')`,
        [`hist-${n}`, CANVAS, `v${n}`, g],
      )
    }
    await query(
      `insert into run_frames (run_id, frame_id, canvas_id, name, before_version_id, decision, touched_at)
       values ('run-old', 'history-frame', $1, 'History', 'hist-01', 'pending', 1)`,
      [CANVAS],
    )
    for (const [frameId, prefix] of [
      ['keep-history', 'keep'],
      ['drop-history', 'drop'],
    ] as const) {
      for (const g of [1, 2]) {
        await query(
          `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by)
           values ($1, $2, $3, '', 10, 10, $4, 'owner-1')`,
          [`${prefix}-v${g}`, frameId, CANVAS, g],
        )
      }
    }
  })()
}

const editList = (): Edit[] => {
  const t = BASE_NOW
  const version = (
    id: string,
    frameId: string,
    html: string,
    savedAt: number,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    frameId,
    canvasId: CANVAS,
    html,
    width: 1440,
    height: 900,
    savedAt,
    savedBy: 'Vera',
    savedByKind: 'user',
    ...extra,
  })
  return [
    {
      op: 'create_frame',
      id: 'new-frame',
      canvasId: CANVAS,
      input: {
        name: 'Created',
        pageId: 'write:p2',
        width: 320,
        height: 200,
        html: '<div>/a/asset-c.webp</div>',
        hidden: true,
        rotation: 15,
      },
      by: 'Vera',
      now: t + 1,
    },
    {
      op: 'create_frame',
      id: 'auto-frame',
      canvasId: CANVAS,
      input: { name: 'Auto', pageId: 'write:p1', html: '' },
      by: 'Vera',
      now: t + 2,
    },
    {
      op: 'update_frame',
      frameId: 'frame-1',
      patch: {
        html: '<div>/a/asset-b.svg /a/asset-d.gif</div>',
        name: 'Hero renamed',
        x: 11.5,
      },
      by: 'Vera',
      now: t + 3,
    },
    {
      op: 'update_frame',
      frameId: 'frame-2',
      patch: { pageId: 'write:p2', html: '<p>/a/asset-e.png</p>' },
      by: 'Vera',
      now: t + 4,
    },
    {
      op: 'set_pages',
      canvasId: CANVAS,
      pages: [
        { id: 'write:p2', name: 'Deux' },
        { id: 'write:p1', name: 'Page 1' },
        { id: 'write:p3', name: 'New page' },
      ],
      now: t + 5,
    },
    {
      op: 'set_tokens',
      canvasId: CANVAS,
      inputs: [
        { name: '--ink', type: 'color', value: '#111', themes: { light: '#111', dark: '#eee' } },
        { name: '--accent', type: 'color', value: '#f00', description: 'accent' },
      ],
      by: 'Vera',
      now: t + 6,
    },
    {
      op: 'set_tokens',
      canvasId: CANVAS,
      inputs: [{ name: '--ink', type: 'color', value: '#222', themes: { light: '#222', dark: '#ddd' }, order: 0 }],
      by: 'Vera',
      now: t + 7,
    },
    {
      op: 'rename_token',
      canvasId: CANVAS,
      name: '--accent',
      newName: '--brand',
      by: 'Vera',
      now: t + 8,
    },
    {
      op: 'set_token_themes',
      canvasId: CANVAS,
      themes: ['light', 'dim'],
      by: 'Vera',
      now: t + 9,
    },
    {
      op: 'rename_token_theme',
      canvasId: CANVAS,
      from: 'light',
      to: 'day',
      by: 'Vera',
      now: t + 10,
    },
    {
      op: 'delete_token',
      canvasId: CANVAS,
      name: '--brand',
      now: t + 11,
    },
    {
      op: 'save_frame_version',
      version: version('hist-51', 'history-frame', 'v51', 51),
    },
    {
      op: 'save_frame_version',
      version: version('hist-52', 'history-frame', 'v52', 52, { savedByKind: 'agent', runId: 'run-x' }),
    },
    {
      op: 'save_frame_version',
      version: version('hist-53', 'history-frame', 'v53', 53),
    },
    {
      op: 'save_frame_version',
      version: version('drop-v3', 'drop-history', 'dropped', 3),
      always: true,
    },
    {
      op: 'delete_frame',
      frameId: 'keep-history',
      keepHistory: true,
      now: t + 12,
    },
    {
      op: 'delete_frame',
      frameId: 'drop-history',
      now: t + 13,
    },
    {
      op: 'update_frame',
      frameId: 'frame-3',
      patch: { width: 100, html: '<p>/a/asset-f.png</p>' },
      by: 'Vera',
      now: t + 14,
      annotation: true,
    },
  ]
}

describe.skipIf(!binary)('Rust saves the same canvas edits as Node', () => {
  let dir: string
  let versionsFile: string
  let nodeDb: Awaited<ReturnType<typeof startDatabase>>
  let rustDb: Awaited<ReturnType<typeof startDatabase>>
  let rust: RustServer
  let stub: ReturnType<typeof createServer>
  let persist: typeof import('../server/db/persist.ts')
  let store: typeof import('../server/store.ts').store
  const realNow = Date.now

  const withNow = <T>(now: number, work: () => T): T => {
    Date.now = () => now
    try {
      return work()
    } finally {
      Date.now = realNow
    }
  }

  const applyNode = async (edit: Edit) => {
    const now = 'now' in edit ? edit.now : 0
    withNow(now, () => {
      switch (edit.op) {
        case 'create_frame':
          if (!store.createFrame(edit.canvasId, edit.input as never, edit.by, edit.id)) throw new Error('no frame')
          break
        case 'update_frame':
          if (!store.updateFrame(edit.frameId, edit.patch as never, edit.by, { annotation: edit.annotation }))
            throw new Error('no frame')
          break
        case 'delete_frame':
          if (!store.deleteFrame(edit.frameId, { keepHistory: edit.keepHistory })) throw new Error('no frame')
          break
        case 'set_pages':
          if (!store.setPages(edit.canvasId, edit.pages as never)) throw new Error('no canvas')
          break
        case 'set_tokens':
          if (!store.setTokens(edit.canvasId, edit.inputs as never, edit.by)) throw new Error('no canvas')
          break
        case 'rename_token':
          if (!store.renameToken(edit.canvasId, edit.name, edit.newName, edit.by)) throw new Error('no token')
          break
        case 'delete_token':
          if (!store.deleteToken(edit.canvasId, edit.name)) throw new Error('no token')
          break
        case 'set_token_themes':
          if (!store.setTokenThemes(edit.canvasId, edit.themes, edit.by)) throw new Error('no canvas')
          break
        case 'rename_token_theme':
          if (!store.renameTokenTheme(edit.canvasId, edit.from, edit.to, edit.by)) throw new Error('no theme')
          break
        case 'save_frame_version':
          persist.saveFrameVersion(edit.version as never, { always: edit.always })
          break
      }
    })
    await persist.flush((id) => store.getFrame(id))
    await persist.allLanded((id) => store.getFrame(id))
  }

  const applyRust = async (edit: Edit) => {
    const response = await fetch(`http://127.0.0.1:${rust.port}/internal/canvas-edits`, {
      method: 'POST',
      headers: { 'x-diazo-secret': SECRET.toString('latin1'), 'content-type': 'application/json' },
      body: JSON.stringify(edit),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`rust answered ${response.status}: ${text}`)
  }

  const snapshot = async (pg: Awaited<ReturnType<typeof startDatabase>>['pg']) => {
    const frames = await pg.query(
      `select id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by,
              demo, hidden, locked, z, rotation, approval::text as approval, lint::text as lint, checks::text as checks
       from frames where canvas_id = $1 order by id`,
      [CANVAS],
    )
    const canvas = await pg.query(
      `select id, name, pages::text as pages, guides::text as guides, token_themes::text as token_themes,
              owner_id, link_access, published_at, description, category, copy_count, workspace_id,
              thumbnail_frame_id, created_at, updated_at
       from canvases where id = $1`,
      [CANVAS],
    )
    const tokens = await pg.query(
      `select canvas_id, name, type, value, themes::text as themes, description, "order", updated_at, updated_by
       from design_tokens where canvas_id = $1 order by name`,
      [CANVAS],
    )
    const versions = await pg.query(
      `select id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind, run_id
       from frame_versions where canvas_id = $1 order by frame_id, saved_at, id`,
      [CANVAS],
    )
    const refs = await pg.query(
      `select r.asset_id, r.frame_id
       from asset_refs r join frames f on f.id = r.frame_id
       where f.canvas_id = $1 order by r.asset_id, r.frame_id`,
      [CANVAS],
    )
    return { frames, canvas, tokens, versions, refs }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-canvas-writes-'))
    versionsFile = path.join(dir, 'versions')
    writeFileSync(versionsFile, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 1024)]))
    nodeDb = await startDatabase()
    rustDb = await startDatabase()
    await seedSql(nodeDb.pg)
    await seedSql(rustDb.pg)
    stub = createServer((_request, response) => {
      response.writeHead(204).end()
    })
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))
    const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
    rust = await startRust(binary!, {
      env: {
        DATABASE_URL: rustDb.pg.url,
        BETTER_AUTH_SECRET: 'canvas-writes-secret-canvas-writes',
        BETTER_AUTH_URL: 'http://127.0.0.1:4400',
        CANVAS_VERSIONS_FILE: versionsFile,
        NODE_SERVER_URL: stubUrl,
      },
    })
    process.env.DATABASE_URL = nodeDb.pg.url
    process.env.EMBEDDED_POSTGRES_BIN = ''
    process.env.BETTER_AUTH_SECRET = 'canvas-writes-secret-canvas-writes'
    process.env.BETTER_AUTH_URL = 'http://127.0.0.1:4400'
    process.env.CANVAS_VERSIONS_FILE = versionsFile
    const dbIndex = await import('../server/db/index.ts')
    await dbIndex.initDb({ migrate: false })
    persist = await import('../server/db/persist.ts')
    store = (await import('../server/store.ts')).store
    const { canvases } = await persist.hydrate()
    store.init(canvases)
    await store.load(CANVAS)
    const before = await snapshot(nodeDb.pg)
    expect(await snapshot(rustDb.pg)).toEqual(before)
  }, 120_000)

  afterAll(async () => {
    Date.now = realNow
    rust?.child.kill()
    await new Promise<void>((resolve) => stub?.close(() => resolve()))
    await nodeDb?.remove()
    await rustDb?.remove()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('applies the same list of edits and keeps every row equal', async () => {
    const durations: number[] = []
    for (const [index, edit] of editList().entries()) {
      await applyNode(edit)
      const started = performance.now()
      await applyRust(edit)
      durations.push(performance.now() - started)
      expect(await snapshot(rustDb.pg), `after edit ${index} ${edit.op}`).toEqual(await snapshot(nodeDb.pg))
    }
    const average = durations.reduce((sum, value) => sum + value, 0) / durations.length
    console.log(
      `canvas edits: ${durations.length}, average ${average.toFixed(1)} ms, max ${Math.max(...durations).toFixed(1)} ms`,
    )

    const final = await snapshot(nodeDb.pg)
    const frame1 = final.frames.find((frame) => (frame as { id: string }).id === 'frame-1') as {
      approval: string
      name: string
    }
    expect(frame1.name).toBe('Hero renamed')
    expect(JSON.parse(frame1.approval)).toMatchObject({ status: 'needs_review', category: 'review', reopened: true })
    expect(JSON.parse(frame1.approval)).not.toHaveProperty('statusId')
    expect(final.frames.find((frame) => (frame as { id: string }).id === 'new-frame')).toBeTruthy()
    expect(final.frames.find((frame) => (frame as { id: string }).id === 'auto-frame')).toBeTruthy()
    const history = final.versions.filter(
      (version) => (version as { frame_id: string }).frame_id === 'history-frame',
    ) as { id: string }[]
    expect(history.map((version) => version.id)).toContain('hist-01')
    expect(history.map((version) => version.id)).not.toContain('hist-02')
    expect(history).toHaveLength(51)
    expect(final.versions.filter((v) => (v as { frame_id: string }).frame_id === 'drop-history')).toHaveLength(0)
    expect(final.versions.filter((v) => (v as { frame_id: string }).frame_id === 'keep-history').length).toBe(2)
    const refs = final.refs as { asset_id: string; frame_id: string }[]
    expect(refs.filter((ref) => ref.frame_id === 'frame-1').map((ref) => ref.asset_id)).toEqual(['asset-b', 'asset-d'])
    expect(refs.filter((ref) => ref.frame_id === 'frame-3').map((ref) => ref.asset_id)).toEqual(['asset-f'])
    expect(final.tokens as { name: string }[]).toHaveLength(1)
    expect(final.tokens[0]).toMatchObject({ name: '--ink', value: '#222' })
    expect(JSON.parse((final.canvas[0] as { token_themes: string }).token_themes)).toEqual(['day', 'dim'])
    const pages = JSON.parse((final.canvas[0] as { pages: string }).pages) as {
      id: string
      name: string
      startFrameId?: string
      background?: string
    }[]
    expect(pages.map((page) => page.id)).toEqual(['write:p2', 'write:p1', 'write:p3'])
    expect(pages.find((page) => page.id === 'write:p1')).toMatchObject({
      startFrameId: 'frame-1',
      background: '#fff',
    })
    const guides = JSON.parse((final.canvas[0] as { guides: string }).guides) as { id: string }[]
    expect(guides.map((guide) => guide.id)).toEqual(['g1', 'g2'])
    expect(JSON.parse((final.tokens[0] as { themes: string }).themes)).toEqual({ day: '#222' })
  }, 120_000)

  it('refuses an edit that does not fit and writes nothing', async () => {
    const before = await snapshot(rustDb.pg)
    const response = await fetch(`http://127.0.0.1:${rust.port}/internal/canvas-edits`, {
      method: 'POST',
      headers: { 'x-diazo-secret': SECRET.toString('latin1'), 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'update_frame',
        frameId: 'frame-1',
        patch: { pageId: 'missing-page', html: '<p>/a/nope.png</p>' },
        by: 'Vera',
        now: BASE_NOW + 99,
      }),
    })
    expect(response.status).toBe(400)
    expect(await snapshot(rustDb.pg)).toEqual(before)
  })

  it('never answers success when the database connection is cut during a write', async () => {
    const before = await snapshot(rustDb.pg)
    rustDb.pg.silence()
    const response = await fetch(`http://127.0.0.1:${rust.port}/internal/canvas-edits`, {
      method: 'POST',
      headers: { 'x-diazo-secret': SECRET.toString('latin1'), 'content-type': 'application/json' },
      body: JSON.stringify({
        op: 'delete_token',
        canvasId: CANVAS,
        name: '--ink',
        now: BASE_NOW + 100,
      }),
    })
    expect(response.ok).toBe(false)
    expect(await snapshot(rustDb.pg)).toEqual(before)
  }, 15_000)
})
