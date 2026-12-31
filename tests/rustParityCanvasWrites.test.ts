/*
 * DIA-59-3: the same edit list played by Node (store + persist) and by Rust
 * (the internal canvas edit route) on two identical databases. Frames, pages,
 * tokens, frame versions and asset references must end identical.
 */
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { connect, createServer as createTcp, type AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client } from './harness.ts'
import { differences, rustBinary, send, startRust, writtenBy, type RustServer } from './rustParityRig.ts'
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
  | { op: 'save_component'; canvasId: string; component: Record<string, unknown> }
  | { op: 'delete_component'; canvasId: string; id: string }
  | { op: 'save_comment'; comment: Record<string, unknown> }
  | { op: 'delete_comment'; id: string }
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
    await query(
      `insert into components (canvas_id, id, name, description, template, css, raw_css, head, props, slots,
                               rev, main_frame_id, code, source, history, created_at, updated_at, updated_by)
       values ($1, 'comp-1', 'Card', 'old', '<div></div>', '.x{}', '.x {}', '[]'::jsonb, '[]'::jsonb,
               '[]'::jsonb, 1, null, null, null, '[]'::jsonb, 1, 1, 'owner-1')`,
      [CANVAS],
    )
    await query(
      `insert into comments (id, canvas_id, frame_id, element_id, selector, snippet, from_name, text, at)
       values ('comment-1', $1, 'frame-1', null, null, 'snippet', 'Vera', 'old text', 10)`,
      [CANVAS],
    )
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
    {
      op: 'save_component',
      canvasId: CANVAS,
      component: {
        id: 'comp-1',
        name: 'Card v2',
        description: 'updated',
        template: '<div>{{slot}}</div>',
        css: '.y{}',
        rawCss: '.y {}',
        head: ['<style></style>'],
        props: [{ name: 'title', type: 'string' }],
        slots: [{ name: 'default' }],
        rev: 2,
        mainFrameId: 'frame-1',
        code: { ts: 'x', n: 1.0 },
        source: { canvasId: CANVAS, componentId: 'comp-1', rev: 1 },
        history: [{ rev: 1, n: 1.0 }],
        createdAt: 100,
        updatedAt: 200,
        updatedBy: 'Vera',
      },
    },
    {
      op: 'save_component',
      canvasId: CANVAS,
      component: {
        id: 'comp-2',
        name: 'Button',
        description: '',
        template: '<button></button>',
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
        createdAt: 300,
        updatedAt: 300,
        updatedBy: 'Vera',
      },
    },
    {
      op: 'save_comment',
      comment: {
        id: 'comment-1',
        canvasId: CANVAS,
        frameId: 'frame-1',
        elementId: 'el-new',
        elementOrigin: { x: 1.0, y: 2.5, nested: { b: 1, a: 2 } },
        snippet: 'new snippet',
        pageId: 'write:p1',
        x: 10.5,
        y: 20,
        from: 'Ignored Author',
        fromUserId: 'user-x',
        text: 'new text',
        at: 999999,
        forAgent: true,
        targetAgent: 'Diazo',
        claimedBy: 'Diazo',
        claimedAt: 11,
        resolvedBy: 'Vera',
        resolvedAt: 12,
        parentId: 'ignored-parent',
        timeStart: 0,
        timeEnd: 3.5,
        ink: { color: 'red', strokes: [], bbox: { x: 0, y: 0, width: 10, height: 10 }, extra: { b: 1, a: 2 } },
        intent: 'fix',
        targets: [{ kind: 'element', selector: '.a', relation: 'points', n: 1.0 }],
        refs: [{ type: 'url', value: 'x', n: 1.0 }],
        reviewId: 'review-1',
      },
    },
    {
      op: 'save_comment',
      comment: { id: 'comment-2', canvasId: CANVAS, snippet: '', text: 'second', from: 'Vera', at: 400 },
    },
    { op: 'delete_comment', id: 'comment-1' },
    { op: 'delete_component', canvasId: CANVAS, id: 'comp-1' },
  ]
}

describe.skipIf(!binary)('Rust saves the same canvas edits as Node', () => {
  let dir: string
  let versionsFile: string
  let nodeDb: Awaited<ReturnType<typeof startDatabase>>
  let rustDb: Awaited<ReturnType<typeof startDatabase>>
  let rust: RustServer
  let stub: ReturnType<typeof createServer>
  let stubUrl: string
  let persist: typeof import('../server/db/persist.ts')
  let store: typeof import('../server/store.ts').store
  const realNow = Date.now
  const secretHeaders = { 'x-diazo-secret': SECRET.toString('latin1'), 'content-type': 'application/json' }
  const baseEnv = () => ({
    DATABASE_URL: rustDb.pg.url,
    BETTER_AUTH_SECRET: 'canvas-writes-secret-canvas-writes',
    BETTER_AUTH_URL: 'http://127.0.0.1:4400',
    CANVAS_VERSIONS_FILE: versionsFile,
    NODE_SERVER_URL: stubUrl,
  })
  const postEdit = (body: unknown, port = rust.port) =>
    fetch(`http://127.0.0.1:${port}/internal/canvas-edits`, {
      method: 'POST',
      headers: secretHeaders,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

  const withNow = <T>(now: number, work: () => T): T => {
    Date.now = () => now
    try {
      return work()
    } finally {
      Date.now = realNow
    }
  }

  const applyNode = async (edit: Edit) => {
    const work = () => {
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
        case 'save_component':
          store.saveComponent(edit.canvasId, edit.component as never)
          break
        case 'delete_component':
          store.deleteComponent(edit.canvasId, edit.id)
          break
        case 'save_comment':
          persist.saveComment(edit.comment as never)
          break
        case 'delete_comment':
          persist.deleteComment(CANVAS, edit.id)
          break
      }
    }
    if ('now' in edit) withNow(edit.now, work)
    else work()
    await persist.flush((id) => store.getFrame(id))
    await persist.allLanded((id) => store.getFrame(id))
  }

  const applyRust = async (edit: Edit) => {
    const response = await postEdit(edit)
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
    const components = await pg.query(
      `select canvas_id, id, name, description, template, css, raw_css, head::text as head,
              props::text as props, slots::text as slots, rev, main_frame_id, code::text as code,
              source::text as source, history::text as history, created_at, updated_at, updated_by
       from components where canvas_id = $1 order by id`,
      [CANVAS],
    )
    const comments = await pg.query(
      `select id, canvas_id, frame_id, element_id, element_origin::text as element_origin, selector,
              snippet, page_id, x, y, from_name, from_user_id, text, at, for_agent, target_agent,
              claimed_by, claimed_at, failed_at, failure_reason, resolved_by, resolved_at, parent_id,
              time_start, time_end, ink::text as ink, intent, targets::text as targets,
              refs::text as refs, review_id
       from comments where canvas_id = $1 order by id`,
      [CANVAS],
    )
    return { frames, canvas, tokens, versions, refs, components, comments }
  }
  let expectedAfterEdits: Awaited<ReturnType<typeof snapshot>> | undefined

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
    stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
    rust = await startRust(binary!, { env: { ...baseEnv(), DIAZO_TEST_CANVAS_OWNER: '1' } })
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
    const nodeDurations: number[] = []
    const rustDurations: number[] = []
    for (const [index, edit] of editList().entries()) {
      let started = performance.now()
      await applyNode(edit)
      nodeDurations.push(performance.now() - started)
      started = performance.now()
      await applyRust(edit)
      rustDurations.push(performance.now() - started)
      expect(await snapshot(rustDb.pg), `after edit ${index} ${edit.op}`).toEqual(await snapshot(nodeDb.pg))
    }
    const added = rustDurations.map((value, index) => value - nodeDurations[index]!)
    const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length
    console.log(
      `canvas edits: ${rustDurations.length}, Node average ${average(nodeDurations).toFixed(1)} ms, ` +
        `Rust average ${average(rustDurations).toFixed(1)} ms, ` +
        `added average ${average(added).toFixed(1)} ms, added max ${Math.max(...added).toFixed(1)} ms`,
    )

    const final = await snapshot(nodeDb.pg)
    expectedAfterEdits = final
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
    expect(final.components).toHaveLength(1)
    expect(final.components[0]).toMatchObject({ id: 'comp-2', name: 'Button', rev: 1 })
    expect(final.comments).toHaveLength(1)
    expect(final.comments[0]).toMatchObject({
      id: 'comment-2',
      canvas_id: CANVAS,
      text: 'second',
      from_name: 'Vera',
      at: 400,
      for_agent: false,
    })
  }, 120_000)

  it('applies the same edit list through the direct CanvasEdits path', async () => {
    const directDb = await startDatabase()
    const direct = await startRust(binary!, {
      env: { ...baseEnv(), DATABASE_URL: directDb.pg.url, DIAZO_TEST_CANVAS_EDITS: '1' },
    })
    try {
      await seedSql(directDb.pg)
      for (const [index, edit] of editList().entries()) {
        const answer = await postEdit(edit, direct.port)
        expect([index, edit.op, answer.status, await answer.text()]).toEqual([index, edit.op, 200, '{"ok":true}'])
      }
      expect(await snapshot(directDb.pg)).toEqual(expectedAfterEdits)
    } finally {
      direct.child.kill()
      await directDb.remove()
    }
  }, 120_000)

  it('reloads the same canvas from Node and Rust after the edits', async () => {
    const reloadVersions = path.join(dir, 'versions-reload')
    writeFileSync(reloadVersions, '')
    const readerEnv = {
      DATABASE_URL: nodeDb.pg.url,
      BETTER_AUTH_SECRET: 'canvas-writes-secret-canvas-writes',
      CANVAS_VERSIONS_FILE: reloadVersions,
    }
    const reader = await boot(readerEnv, undefined, inject('templateDir'))
    let loader: RustServer | undefined
    try {
      const person = new Client(reader)
      await person.signUp('reader@test.dev', 'Reader')
      loader = await startRust(binary!, {
        env: {
          ...readerEnv,
          BETTER_AUTH_URL: reader.base,
          NODE_SERVER_URL: reader.base,
          DIAZO_TEST_CANVAS_LOAD: '1',
        },
      })
      const cookie = person.header()
      const url = `/api/canvases/${CANVAS}`
      const [fromNode, fromRust] = [
        await send(reader.port, 'GET', url, { cookie }),
        await send(loader.port, 'GET', url, { cookie }),
      ]
      expect(writtenBy(fromRust)).toBe('rust')
      expect(differences(fromNode, fromRust)).toEqual(['header:x-powered-by'])
      const canvas = JSON.parse(Buffer.from(fromRust.body, 'latin1').toString()) as {
        components?: { id: string; name: string }[]
      }
      expect(canvas.components?.map((component) => component.id)).toEqual(['comp-2'])

      const room = await person.room(CANVAS)
      const init = room.messages.find((message) => message.type === 'init') as unknown as {
        comments: { id: string; text: string }[]
      }
      room.close()
      const secret = readFileSync(reloadVersions).subarray(8, 72).toString('latin1')
      const comments = await send(loader.port, 'GET', `/internal/test/canvases/${CANVAS}/comments`, {
        'x-diazo-secret': secret,
      })
      expect(comments.status).toBe(200)
      expect(Buffer.from(comments.body, 'latin1').toString()).toBe(JSON.stringify(init.comments))
      expect(init.comments.map((comment) => [comment.id, comment.text])).toEqual([['comment-2', 'second']])
    } finally {
      loader?.child.kill()
      reader.stop()
      await reader.stopped
    }
  }, 60_000)

  it('clears approval when the patch sends null', async () => {
    const set = {
      op: 'update_frame',
      frameId: 'frame-2',
      patch: { approval: { status: 'ready_for_dev', at: 1 } },
      by: 'Vera',
      now: BASE_NOW + 20,
    } as const
    const clear = {
      op: 'update_frame',
      frameId: 'frame-2',
      patch: { approval: null },
      by: 'Vera',
      now: BASE_NOW + 21,
    } as const
    await applyNode(set)
    await applyRust(set)
    const [stored] = await rustDb.pg.query<{ approval: string | null }>(
      `select approval::text as approval from frames where id = 'frame-2'`,
    )
    expect(stored?.approval).not.toBeNull()
    await applyNode(clear)
    await applyRust(clear)
    const [node] = await nodeDb.pg.query<{ approval: string | null }>(
      `select approval::text as approval from frames where id = 'frame-2'`,
    )
    const [other] = await rustDb.pg.query<{ approval: string | null }>(
      `select approval::text as approval from frames where id = 'frame-2'`,
    )
    expect(other).toEqual({ approval: null })
    expect(other).toEqual(node)
    expect(await snapshot(rustDb.pg)).toEqual(await snapshot(nodeDb.pg))
  })

  it('refuses create_frame when the id already exists', async () => {
    const before = await snapshot(rustDb.pg)
    const edit = {
      op: 'create_frame',
      id: 'frame-2',
      canvasId: CANVAS,
      input: { name: 'Stolen', html: '<p>/a/stolen.png</p>' },
      by: 'Vera',
      now: BASE_NOW + 30,
    } as const
    expect(store.createFrame(CANVAS, edit.input as never, edit.by, edit.id)).toBeUndefined()
    const answer = await postEdit(edit)
    expect(answer.status).toBe(400)
    expect(await answer.json()).toEqual({ error: 'frame already exists' })
    expect(await snapshot(rustDb.pg)).toEqual(before)
  })

  it('keeps fractional coordinates exactly', async () => {
    let seed = 59
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    let changed = 0
    for (let i = 0; i < 300; i++) {
      const x = (random() - 0.5) * 5000 + random() / 1e6
      const edit = {
        op: 'update_frame',
        frameId: 'frame-3',
        patch: { x },
        by: 'Vera',
        now: BASE_NOW + 100 + i,
      } as const
      await applyNode(edit)
      await applyRust(edit)
      const [row] = await rustDb.pg.query<{ x: number }>(`select x from frames where id = 'frame-3'`)
      if (row!.x !== x) changed++
    }
    expect(changed).toBe(0)
    expect(await snapshot(rustDb.pg)).toEqual(await snapshot(nodeDb.pg))
  }, 120_000)

  it('accepts a body over 2 MB like Node does', async () => {
    await rustDb.pg.query(
      `insert into canvases (id, name, pages, created_at, updated_at)
       values ('big-body', 'Big body', '[{"id":"big-body:p1","name":"P1"}]'::jsonb, 1, 2)`,
    )
    await rustDb.pg.query(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       values ('big-body-f', 'big-body', 'big-body:p1', 'Big', 0, 0, 10, 10, '', 1, 2, 'Owner')`,
    )
    const html = 'a'.repeat(3 * 1024 * 1024)
    const answer = await postEdit({
      op: 'update_frame',
      frameId: 'big-body-f',
      patch: { html },
      by: 'Vera',
      now: BASE_NOW + 2000,
    })
    expect(answer.status).toBe(200)
    const [row] = await rustDb.pg.query<{ n: number }>(
      `select length(html)::int as n from frames where id = 'big-body-f'`,
    )
    expect(row?.n).toBe(html.length)
  }, 30_000)

  it('refuses a lone surrogate and writes nothing', async () => {
    const before = await snapshot(rustDb.pg)
    const answer = await postEdit(
      `{"op":"update_frame","frameId":"frame-3","patch":{"html":"<p>\\ud83d</p>"},"by":"x","now":${BASE_NOW + 1001}}`,
    )
    expect(answer.status).toBe(400)
    expect(await answer.json()).toEqual({ error: 'invalid canvas edit' })
    expect(await snapshot(rustDb.pg)).toEqual(before)
  })

  it('keeps 50 versions when the same version id is saved again', async () => {
    await rustDb.pg.query(
      `insert into canvases (id, name, pages, created_at, updated_at)
       values ('retry-canvas', 'Retry', '[{"id":"retry-canvas:p1","name":"P1"}]'::jsonb, 1, 2)`,
    )
    await rustDb.pg.query(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       values ('retry-frame', 'retry-canvas', 'retry-canvas:p1', 'R', 0, 0, 10, 10, '', 1, 2, 'Owner')`,
    )
    await rustDb.pg.query(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
       select 'retry-' || lpad(g::text, 2, '0'), 'retry-frame', 'retry-canvas', 'v' || g, 1440, 900, g, 'owner-1', 'user'
       from generate_series(1, 50) g`,
    )
    const answer = await postEdit({
      op: 'save_frame_version',
      always: true,
      version: {
        id: 'retry-01',
        frameId: 'retry-frame',
        canvasId: 'retry-canvas',
        html: 'v1',
        width: 1440,
        height: 900,
        savedAt: 1,
        savedBy: 'owner-1',
        savedByKind: 'user',
      },
    })
    expect(answer.status).toBe(200)
    const [counts] = await rustDb.pg.query<{ n: number; oldest: string }>(
      `select count(*)::int as n, min(id) as oldest from frame_versions where frame_id = 'retry-frame'`,
    )
    expect(counts).toEqual({ n: 50, oldest: 'retry-01' })
  })

  it('never answers success when the connection is cut at COMMIT', async () => {
    await rustDb.pg.query(
      `insert into canvases (id, name, pages, created_at, updated_at)
       values ('cut-canvas', 'Cut', '[{"id":"cut-canvas:p1","name":"P1"}]'::jsonb, 1, 2)`,
    )
    await rustDb.pg.query(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       values ('cut-frame', 'cut-canvas', 'cut-canvas:p1', 'Cut', 0, 0, 10, 10, '', 1, 2, 'Owner')`,
    )
    const target = new URL(rustDb.pg.url)
    for (const mode of ['before', 'after'] as const) {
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
              if (mode === 'before') return void client.destroy()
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
      const url = new URL(rustDb.pg.url)
      url.port = String((proxy.address() as AddressInfo).port)
      let cut: RustServer | undefined
      try {
        cut = await startRust(binary!, {
          env: { ...baseEnv(), DATABASE_URL: url.href, DIAZO_TEST_CANVAS_OWNER: '1' },
        })
        armed = true
        const answer = await postEdit(
          {
            op: 'update_frame',
            frameId: 'cut-frame',
            patch: { name: `cut ${mode}`, html: `/a/cut-${mode}.png` },
            by: 'cut',
            now: BASE_NOW + 2000,
          },
          cut.port,
        )
        expect(answer.status).toBe(503)
        expect(await answer.json()).toEqual({ error: 'the edit was not saved, try again' })
        expect(cuts).toBe(1)
        const rows = await rustDb.pg.query(
          `select f.name, f.html, r.asset_id from frames f left join asset_refs r on r.frame_id = f.id where f.id = 'cut-frame'`,
        )
        if (mode === 'before') {
          expect(rows).toEqual([{ name: 'Cut', html: '', asset_id: null }])
        } else {
          expect(rows).toEqual([{ name: 'cut after', html: '/a/cut-after.png', asset_id: 'cut-after' }])
        }
      } finally {
        armed = false
        cut?.child.kill()
        proxy.close()
      }
    }
  }, 60_000)

  it('does not mount the edit route without its test setting', async () => {
    const before = await snapshot(rustDb.pg)
    const cases: Record<string, string>[] = [{}, { NODE_ENV: 'production' }]
    for (const extra of cases) {
      const gated = await startRust(binary!, { env: { ...baseEnv(), ...extra } })
      try {
        const answer = await postEdit(
          {
            op: 'update_frame',
            frameId: 'frame-3',
            patch: { name: 'written without setting' },
            by: 'x',
            now: BASE_NOW,
          },
          gated.port,
        )
        expect(answer.status).not.toBe(200)
        expect(await snapshot(rustDb.pg)).toEqual(before)
      } finally {
        gated.child.kill()
      }
    }
  })

  it('refuses an edit that does not fit and writes nothing', async () => {
    const before = await snapshot(rustDb.pg)
    const response = await postEdit({
      op: 'update_frame',
      frameId: 'frame-1',
      patch: { pageId: 'missing-page', html: '<p>/a/nope.png</p>' },
      by: 'Vera',
      now: BASE_NOW + 99,
    })
    expect(response.status).toBe(400)
    expect(await snapshot(rustDb.pg)).toEqual(before)
  })

  it('refuses create_frame with an id taken on another canvas and overwrites nothing', async () => {
    for (const db of [nodeDb, rustDb]) {
      await db.pg.query(
        `insert into canvases (id, name, pages, created_at, updated_at)
         values ('taken-other', 'Other', '[{"id":"taken-other:p1","name":"P"}]'::jsonb, 1, 2)`,
      )
    }
    const input = { name: 'Stolen', pageId: 'taken-other:p1', html: '<p>/a/stolen.png</p>' }
    expect(store.createFrame(CANVAS, input as never, 'Vera', 'frame-2')).toBeUndefined()
    const edit = {
      op: 'create_frame',
      id: 'frame-2',
      canvasId: 'taken-other',
      input,
      by: 'Vera',
      now: BASE_NOW + 40,
    } as const
    const before = await snapshot(rustDb.pg)
    const answer = await postEdit(edit)
    expect(answer.status).toBe(400)
    expect(await answer.json()).toEqual({ error: 'frame already exists' })
    expect(await snapshot(rustDb.pg)).toEqual(before)
    expect(await rustDb.pg.query(`select id from frames where canvas_id = 'taken-other'`)).toEqual([])
    expect(await rustDb.pg.query(`select asset_id from asset_refs where asset_id = 'stolen'`)).toEqual([])
    expect(
      await rustDb.pg.query(`select updated_at = 2::bigint as untouched from canvases where id = 'taken-other'`),
    ).toEqual([{ untouched: true }])
  })

  it('lets only one canvas create a new frame id at once', async () => {
    const canvases = ['race-a', 'race-b']
    for (const id of canvases) {
      await rustDb.pg.query(
        `insert into canvases (id, name, pages, created_at, updated_at)
         values ($1, $1, $2::jsonb, 1, 2)`,
        [id, JSON.stringify([{ id: `${id}:p1`, name: 'P' }])],
      )
    }
    const updatedAt = async (id: string) =>
      (
        await rustDb.pg.query<{ updated_at: string }>(
          `select updated_at::text as updated_at from canvases where id = $1`,
          [id],
        )
      )[0]!.updated_at
    for (let round = 0; round < 20; round++) {
      const id = `race-${round}`
      const now = BASE_NOW + 5000 + round
      const order = round % 2 === 0 ? canvases : [...canvases].reverse()
      const before = new Map(
        await Promise.all(canvases.map(async (canvas) => [canvas, await updatedAt(canvas)] as const)),
      )
      const answers = await Promise.all(
        order.map((canvasId) =>
          postEdit({
            op: 'create_frame',
            id,
            canvasId,
            input: { name: canvasId, html: `<p>/a/${id}-${canvasId}.png</p>` },
            by: 'V',
            now,
          }),
        ),
      )
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400])
      const refused = answers.find((answer) => answer.status === 400)!
      expect(await refused.json()).toEqual({ error: 'frame already exists' })
      const winner = order[answers.findIndex((answer) => answer.status === 200)]!
      const loser = order.find((canvas) => canvas !== winner)!
      expect(
        await rustDb.pg.query(
          `select canvas_id, page_id, name, html, created_at = $2::bigint as created_at_now,
                  updated_at = $2::bigint as updated_at_now, updated_by
           from frames where id = $1`,
          [id, now],
        ),
      ).toEqual([
        {
          canvas_id: winner,
          page_id: `${winner}:p1`,
          name: winner,
          html: `<p>/a/${id}-${winner}.png</p>`,
          created_at_now: true,
          updated_at_now: true,
          updated_by: 'V',
        },
      ])
      expect(await rustDb.pg.query(`select asset_id, frame_id from asset_refs where frame_id = $1`, [id])).toEqual([
        { asset_id: `${id}-${winner}`, frame_id: id },
      ])
      expect(await updatedAt(winner)).toBe(String(now))
      expect(await updatedAt(loser)).toBe(before.get(loser))
    }
  }, 60_000)
})
