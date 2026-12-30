/*
 * DIA-60-4: pages, guides and design tokens served by the Rust owner behind
 * DIAZO_TEST_CANVAS_OWNER=1, with the answers, rows and room messages of Node.
 */
import { createServer, request as httpRequest, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type RoomMessage, type Server } from './harness.ts'
import { differences, rustBinary, startRust, writtenBy, type Answer, type RustServer } from './rustParityRig.ts'
import type { PgServer } from './pgliteServer.ts'
import { startDatabase } from './workerRig.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 })

const binary = rustBinary()
const SECRET = Buffer.alloc(64, 'a')
const AUTH_SECRET = 'canvas-design-secret-canvas-design'

const PAGES = 'design-pages'
const PAGES2 = 'design-pages-two'
const GUIDES = 'design-guides'
const GUIDES_CAP = 'design-guides-cap'
const DUP = 'design-dup'
const DUP_LIMIT = 'design-dup-limit'
const DUP_GCAP = 'design-dup-gcap'
const HUNDRED = 'design-hundred'
const LIBRARY = 'design-library'
const TOKENS_READ = 'design-tokens-read'
const TOKENS_WRITE = 'design-tokens-write'
const TOKENS_THEMES = 'design-tokens-themes'
const TOKENS_THEMES2 = 'design-tokens-themes-two'
const TOKENS_ERRORS = 'design-tokens-errors'
const ROOM = 'design-room'
const PRIVATE = 'design-private'
const LINK_VIEW = 'design-link-view'
const FONT_ORDER = 'design-font-order'
const FONT_ACCENT = 'design-font-accent'
const FONT_UNICODE = 'design-font-unicode'
const THUMB = 'design-thumb'
const MUTE = 'design-mute'
const ALL = [
  PAGES,
  PAGES2,
  GUIDES,
  GUIDES_CAP,
  DUP,
  DUP_LIMIT,
  DUP_GCAP,
  HUNDRED,
  LIBRARY,
  TOKENS_READ,
  TOKENS_WRITE,
  TOKENS_THEMES,
  TOKENS_THEMES2,
  TOKENS_ERRORS,
  ROOM,
  PRIVATE,
  LINK_VIEW,
  FONT_ORDER,
  FONT_ACCENT,
  FONT_UNICODE,
  THUMB,
  MUTE,
]

const PALETTE = ['#2743EE', '#0E9F6E', '#8B5CF6', '#D0341F', '#C77800', '#D62A7E', '#6B7A0C', '#8E2E5C']

function colorFor(name: string): string {
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  return PALETTE[hash % PALETTE.length]!
}

const DYNAMIC = new Set([
  'updatedAt',
  'createdAt',
  'updated_at',
  'created_at',
  'savedAt',
  'saved_at',
  'approvedAt',
  'approvedFrameUpdatedAt',
])

function mask(value: unknown, keys: Set<string> = DYNAMIC): unknown {
  if (Array.isArray(value)) return value.map((item) => mask(item, keys))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        keys.has(key) ? '<dynamic>' : mask(item, keys),
      ]),
    )
  }
  return value
}

function jsonOf(answer: Answer): unknown {
  return JSON.parse(Buffer.from(answer.body, 'latin1').toString())
}

function textOf(answer: Answer): string {
  return Buffer.from(answer.body, 'latin1').toString()
}

type Row = Record<string, unknown>

describe.skipIf(!binary)('Rust owner serves pages, guides and design tokens as Node', () => {
  let dir: string
  let versionsFile: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let pg: PgServer
  let node: Server
  let rust: RustServer
  let owner: Client
  let ownerId: string
  let other: Client
  let otherId: string
  let viewer: Client
  let boss: Client
  let fontOwner: Client
  let accentOwner: Client
  let fontOwnerId: string
  let accentOwnerId: string
  let secret: string
  const snapshots = new Map<string, Snapshot>()

  type Snapshot = {
    rows: Record<string, Row[]>
    refs: Row[]
  }

  const q = <T extends Row = Row>(sql: string, values: unknown[] = []) => database.pg.query<T>(sql, values)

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

  const rawCall = (
    port: number,
    method: string,
    url: string,
    cookie: string | undefined,
    payload: string,
    type?: string,
  ): Promise<Answer> =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = {
        'content-length': String(Buffer.byteLength(payload)),
      }
      if (cookie) headers.cookie = cookie
      if (type) headers['content-type'] = type
      const req = httpRequest({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
        let body = ''
        res.setEncoding('latin1')
        res.on('data', (chunk: string) => (body += chunk))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      })
      req.on('error', reject)
      req.end(payload)
    })

  const nap = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  const drain = async () => {
    const headers = { 'x-diazo-secret': secret }
    const answer = await call(node.port, 'POST', '/internal/canvas-drain', undefined, undefined, headers)
    expect([answer.status, jsonOf(answer)]).toEqual([200, { ok: true }])
    const resumed = await call(node.port, 'POST', '/internal/canvas-drain/resume', undefined, undefined, headers)
    expect(resumed.status).toBe(200)
  }

  const nodeEnv = () => ({
    DATABASE_URL: pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH_SECRET,
    ADMIN_EMAILS: 'boss@design.test',
    CANVAS_VERSIONS_FILE: versionsFile,
    RUST_SERVER_BIN: '',
  })

  const ownerEnv = (extra: Record<string, string> = {}) => ({
    DATABASE_URL: pg.url,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    BETTER_AUTH_URL: node.base,
    CANVAS_VERSIONS_FILE: versionsFile,
    NODE_SERVER_URL: node.base,
    DIAZO_TEST_CANVAS_OWNER: '1',
    DIAZO_TEST_CANVAS_LOAD: '1',
    ...extra,
  })

  const JSONB_COLUMNS: Record<string, string[]> = {
    canvases: ['pages', 'guides', 'token_themes'],
    frames: ['approval', 'lint', 'checks'],
    design_tokens: ['themes'],
    compositions: ['tracks', 'direction', 'motion_blur'],
    composition_versions: ['state'],
    libraries: ['rules', 'taxonomy', 'index_state'],
    render_jobs: [],
    scene_media: ['cuts', 'beats', 'transcript', 'generation'],
  }
  const TABLES = [
    'canvases',
    'libraries',
    'frames',
    'design_tokens',
    'compositions',
    'composition_versions',
    'render_jobs',
    'scene_media',
  ]

  async function insertRow(table: string, row: Row, jsonb: string[] = JSONB_COLUMNS[table] ?? []) {
    const names = Object.keys(row)
    const values = names.map((name) => row[name])
    const marks = names.map((name, i) => (jsonb.includes(name) ? `$${i + 1}::jsonb` : `$${i + 1}`))
    await q(
      `insert into ${table} (${names.map((name) => `"${name}"`).join(', ')})
       values (${marks.join(', ')})`,
      values,
    )
  }

  async function tableColumns(table: string): Promise<string[]> {
    const rows = await q(
      `select column_name from information_schema.columns
       where table_name = $1 order by ordinal_position`,
      [table],
    )
    return rows.map((row) => String(row.column_name))
  }

  async function snapshotCanvas(id: string): Promise<Snapshot> {
    const rows: Record<string, Row[]> = {}
    for (const table of TABLES) {
      const columns = await tableColumns(table)
      const jsonb = JSONB_COLUMNS[table] ?? []
      const select = columns
        .map((column) => (jsonb.includes(column) ? `"${column}"::text as "${column}"` : `"${column}"`))
        .join(', ')
      const filter = table === 'canvases' ? 'id' : 'canvas_id'
      rows[table] = await q(`select ${select} from ${table} where ${filter} = $1`, [id])
    }
    const refs = await q(
      `select asset_id, frame_id from asset_refs
       where frame_id in (select id from frames where canvas_id = $1)
       order by asset_id, frame_id`,
      [id],
    )
    return { rows, refs }
  }

  async function resetCanvas(id: string) {
    const snapshot = snapshots.get(id)!
    await q(`delete from asset_refs where frame_id in (select id from frames where canvas_id = $1)`, [id])
    for (const table of [...TABLES].reverse()) {
      const filter = table === 'canvases' ? 'id' : 'canvas_id'
      await q(`delete from ${table} where ${filter} = $1`, [id])
    }
    for (const table of TABLES) {
      for (const row of snapshot.rows[table] ?? []) {
        await insertRow(table, row, JSONB_COLUMNS[table] ?? [])
      }
    }
    for (const row of snapshot.refs) await insertRow('asset_refs', row, [])
  }

  async function readCanvas(id: string): Promise<Record<string, Row[]>> {
    const out: Record<string, Row[]> = {}
    for (const table of TABLES) {
      const columns = await tableColumns(table)
      const jsonb = JSONB_COLUMNS[table] ?? []
      const select = columns
        .map((column) => (jsonb.includes(column) ? `"${column}"::text as "${column}"` : `"${column}"`))
        .join(', ')
      const filter = table === 'canvases' ? 'id' : 'canvas_id'
      const order: Record<string, string> = {
        canvases: 'id',
        frames: 'id',
        design_tokens: 'name',
        compositions: 'id',
        libraries: 'canvas_id',
        composition_versions: 'id',
        render_jobs: 'id',
        scene_media: 'id',
      }
      out[table] = await q(`select ${select} from ${table} where ${filter} = $1 order by ${order[table] ?? '1'}`, [id])
    }
    out.refs = await q(
      `select asset_refs.asset_id, asset_refs.frame_id from asset_refs
       join frames on frames.id = asset_refs.frame_id
       where frames.canvas_id = $1 order by asset_refs.asset_id, asset_refs.frame_id`,
      [id],
    )
    return out
  }

  async function scenario(canvasId: string, script: (port: number) => Promise<Answer[]>) {
    const nodeAnswers = await script(node.port)
    await drain()
    const nodeDb = await readCanvas(canvasId)
    await resetCanvas(canvasId)
    const rustAnswers = await script(rust.port)
    const rustDb = await readCanvas(canvasId)
    return { nodeAnswers, rustAnswers, nodeDb, rustDb }
  }

  function expectErrorParity(nodeAnswer: Answer, rustAnswer: Answer, label = '') {
    expect(writtenBy(rustAnswer), label).toBe('rust')
    expect(differences(nodeAnswer, rustAnswer), label).toEqual(['header:x-powered-by'])
  }

  function expectJsonParity(nodeAnswer: Answer, rustAnswer: Answer, label = '') {
    expect(writtenBy(rustAnswer), label).toBe('rust')
    expect(rustAnswer.status, label).toBe(nodeAnswer.status)
    if (nodeAnswer.status === 200) {
      expect(String(rustAnswer.headers['content-type']), label).toBe(String(nodeAnswer.headers['content-type']))
      expect(mask(jsonOf(rustAnswer)), label).toEqual(mask(jsonOf(nodeAnswer)))
    } else {
      expect(differences(nodeAnswer, rustAnswer), label).toEqual(['header:x-powered-by'])
    }
  }

  function rowsMasked(rows: Row[], maskKeys: Set<string> = DYNAMIC): Row[] {
    return rows.map((row) => mask(row, maskKeys) as Row)
  }

  const seed = async () => {
    const insertCanvas = async (id: string, extra: Record<string, unknown> = {}, jsonb: string[] = []) => {
      await insertRow(
        'canvases',
        {
          id,
          name: id,
          pages: JSON.stringify([
            { id: `${id}:p1`, name: 'Page 1' },
            { id: `${id}:p2`, name: 'Page 2' },
          ]),
          created_at: 100,
          updated_at: 200,
          owner_id: ownerId,
          ...extra,
        },
        ['pages', ...jsonb],
      )
    }
    const insertFrame = async (
      id: string,
      canvas: string,
      page: string | null,
      extra: Record<string, unknown> = {},
      jsonb: string[] = [],
    ) => {
      await insertRow(
        'frames',
        {
          id,
          canvas_id: canvas,
          page_id: page === null ? null : `${canvas}:${page}`,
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
        },
        jsonb,
      )
    }
    const insertToken = async (canvas: string, token: Record<string, unknown>) => {
      const { name, type, value, themes, description, order, updated_at, updated_by, ...rest } = token as Record<
        string,
        unknown
      >
      await insertRow(
        'design_tokens',
        {
          canvas_id: canvas,
          name,
          type,
          value,
          themes: themes === undefined ? null : JSON.stringify(themes),
          description: description ?? null,
          order,
          updated_at: updated_at ?? 50,
          updated_by: updated_by ?? 'Seed',
          ...rest,
        },
        ['themes'],
      )
    }

    /* ---- pages: reorder, rename, drop a guide and a composition ---- */
    {
      const pages = [
        { id: `${PAGES}:p1`, name: 'Page 1', startFrameId: 'dp-1', background: '#fafafa' },
        { id: `${PAGES}:p2`, name: 'Page 2', background: '#112233' },
        { id: `${PAGES}:p3`, name: 'Sketch' },
      ]
      const guides = [
        { id: 'pg1', pageId: `${PAGES}:p1`, axis: 'v', at: 10.5 },
        { id: 'pg2', pageId: `${PAGES}:p2`, axis: 'h', at: 20 },
        { id: 'pg3', pageId: `${PAGES}:p3`, axis: 'v', at: 30 },
      ]
      await insertCanvas(
        PAGES,
        {
          pages: JSON.stringify(pages),
          guides: JSON.stringify(guides),
          token_themes: JSON.stringify(['dark']),
        },
        ['pages', 'guides', 'token_themes'],
      )
      await insertFrame('dp-1', PAGES, 'p1', { html: '<p>one</p>', updated_at: 1000, z: 1 })
      await insertFrame('dp-2', PAGES, 'p3', { html: '<p>two</p>', updated_at: 1002, z: 2 })
      await insertFrame('dp-3', PAGES, 'p2', { html: '<p>three</p>', updated_at: 1003, z: 1 })
      await insertFrame('dp-4', PAGES, 'p3', { html: '<p>four</p>', updated_at: 1004, z: 3 })
      await insertRow(
        'compositions',
        {
          id: 'comp-p3',
          canvas_id: PAGES,
          page_id: `${PAGES}:p3`,
          duration: 3,
          fps: 30,
          width: 640,
          height: 480,
          tracks: JSON.stringify([]),
          revision: 1,
          created_at: 10,
          updated_at: 10,
          updated_by: 'Seed',
        },
        ['tracks'],
      )
      await insertRow(
        'composition_versions',
        {
          id: 'cv-p3',
          composition_id: 'comp-p3',
          canvas_id: PAGES,
          state: JSON.stringify({ id: 'comp-p3' }),
          saved_at: 5,
          saved_by: 'Seed',
        },
        ['state'],
      )
      await insertRow('render_jobs', {
        id: 'rj-p3',
        canvas_id: PAGES,
        page_id: `${PAGES}:p3`,
        composition_id: 'comp-p3',
        format: 'mp4',
        target: 'frames',
        width: 640,
        height: 480,
        fps: 30,
        range_start: 0,
        range_end: 3,
        status: 'done',
        progress: 1,
        created_by: ownerId,
        created_by_name: 'Owner Design',
        created_at: 1,
        updated_at: 1,
      })
      await insertRow(
        'scene_media',
        {
          id: 'sm-p3',
          canvas_id: PAGES,
          page_id: `${PAGES}:p3`,
          asset_id: 'asset-p3',
          kind: 'video',
          trim_in: 0,
          cuts: JSON.stringify([]),
          created_at: 1,
          updated_at: 1,
        },
        ['cuts'],
      )
    }

    /* ---- background and flow-start ---- */
    await insertCanvas(PAGES2, {
      pages: JSON.stringify([
        { id: `${PAGES2}:p1`, name: 'One' },
        { id: `${PAGES2}:p2`, name: 'Two' },
      ]),
    })
    await insertFrame('bf-1', PAGES2, 'p1', { updated_at: 1100 })
    await insertFrame('bf-2', PAGES2, 'p2', { updated_at: 1101 })

    /* ---- guides ---- */
    await insertCanvas(GUIDES, {
      pages: JSON.stringify([
        { id: `${GUIDES}:p1`, name: 'One' },
        { id: `${GUIDES}:p2`, name: 'Two' },
      ]),
      guides: JSON.stringify([{ id: 'keep', pageId: `${GUIDES}:p1`, axis: 'v', at: 1.5 }]),
      updated_at: 321,
    })
    const capGuides = Array.from({ length: 500 }, (_, i) => ({
      id: `cap-${i}`,
      pageId: `${GUIDES_CAP}:p1`,
      axis: i % 2 ? 'v' : 'h',
      at: i,
    }))
    await insertCanvas(GUIDES_CAP, {
      pages: JSON.stringify([{ id: `${GUIDES_CAP}:p1`, name: 'Lots' }]),
      guides: JSON.stringify(capGuides),
    })

    /* ---- duplicate page ---- */
    {
      const pages = [
        { id: `${DUP}:p1`, name: 'Home', startFrameId: 'dup-1', background: '#aabbcc' },
        { id: `${DUP}:p2`, name: 'Home copy' },
        { id: `${DUP}:p3`, name: 'Other' },
      ]
      const guides = [
        { id: 'dg1', pageId: `${DUP}:p1`, axis: 'v', at: 12.5 },
        { id: 'dg2', pageId: `${DUP}:p1`, axis: 'h', at: 99 },
        { id: 'dg3', pageId: `${DUP}:p2`, axis: 'v', at: 5 },
      ]
      await insertCanvas(
        DUP,
        {
          pages: JSON.stringify(pages),
          guides: JSON.stringify(guides),
          token_themes: JSON.stringify(['dark']),
        },
        ['pages', 'guides', 'token_themes'],
      )
      await insertFrame(
        'dup-1',
        DUP,
        'p1',
        {
          html: '<a data-doop-action="navigate:dup-2" data-doop-interactions=\'[{"on":"click","action":"overlay:dup-2"}]\'><img src="/a/dup-asset.png"></a>',
          created_at: 1000,
          updated_at: 1010,
          z: 1,
          approval: JSON.stringify({ status: 'ready_for_dev', category: 'approved', approvedBy: 'Seed' }),
          lint: JSON.stringify({ score: 90, errors: 0, warnings: 0, issues: [] }),
          demo: true,
          hidden: true,
          locked: true,
          rotation: 15,
        },
        ['approval', 'lint'],
      )
      await insertFrame('dup-2', DUP, 'p1', {
        html: '<a data-doop-action="navigate:dup-3"></a><b data-doop-action="navigate:dup-2"></b>',
        created_at: 1001,
        updated_at: 1011,
        z: 2,
      })
      await insertFrame('dup-3', DUP, 'p2', {
        html: '<p>other page</p>',
        created_at: 1003,
        updated_at: 1013,
      })
      const tracks = [
        {
          id: 'track-1',
          kind: 'clip',
          frameId: 'dup-1',
          clips: [
            {
              id: 'clip-1',
              source: { type: 'frame', frameId: 'dup-2' },
              start: 0,
              duration: 1,
            },
            {
              id: 'clip-2',
              source: { type: 'frame', frameId: 'dup-3' },
              start: 1,
              duration: 1,
            },
          ],
        },
        { id: 'track-2', kind: 'audio', clips: [] },
      ]
      await q(`insert into asset_refs (asset_id, frame_id) values ('dup-asset', 'dup-1')`)
      await insertRow(
        'compositions',
        {
          id: 'dup-comp',
          canvas_id: DUP,
          page_id: `${DUP}:p1`,
          duration: 2,
          fps: 24,
          width: 800,
          height: 600,
          poster_time: 0.5,
          tracks: JSON.stringify(tracks),
          direction: JSON.stringify('forward'),
          motion_blur: JSON.stringify(true),
          revision: 3,
          created_at: 20,
          updated_at: 21,
          updated_by: 'Seed',
        },
        ['tracks', 'direction', 'motion_blur'],
      )
    }

    /* ---- page limits ---- */
    const hundredPages = Array.from({ length: 100 }, (_, i) => ({ id: `${HUNDRED}:p${i + 1}`, name: `Page ${i + 1}` }))
    await insertCanvas(HUNDRED, { pages: JSON.stringify(hundredPages) }, ['pages'])
    await insertCanvas(LIBRARY, {
      pages: JSON.stringify([
        { id: `${LIBRARY}:p1`, name: 'One' },
        { id: `${LIBRARY}:p2`, name: 'Two' },
      ]),
    })
    await insertRow(
      'libraries',
      {
        canvas_id: LIBRARY,
        description: 'Sections',
        rules: JSON.stringify([]),
        taxonomy: JSON.stringify({}),
        created_at: 1,
        updated_at: 1,
      },
      ['rules', 'taxonomy'],
    )
    const almostFull = Array.from({ length: 100 }, (_, i) => ({ id: `${DUP_LIMIT}:p${i + 1}`, name: `Page ${i + 1}` }))
    await insertCanvas(DUP_LIMIT, { pages: JSON.stringify(almostFull) }, ['pages'])
    const gcapGuides = Array.from({ length: 499 }, (_, i) => ({
      id: `gc-${i}`,
      pageId: `${DUP_GCAP}:p1`,
      axis: 'v',
      at: i,
    }))
    gcapGuides.push(
      { id: 'gc-a', pageId: `${DUP_GCAP}:p1`, axis: 'v', at: 600 },
      { id: 'gc-b', pageId: `${DUP_GCAP}:p1`, axis: 'h', at: 601 },
    )
    await insertCanvas(
      DUP_GCAP,
      {
        pages: JSON.stringify([{ id: `${DUP_GCAP}:p1`, name: 'Full guides' }]),
        guides: JSON.stringify(gcapGuides),
      },
      ['pages', 'guides'],
    )

    /* ---- tokens: read/exports ---- */
    const baseTokens = [
      {
        name: '--color-ink',
        type: 'color',
        value: '#111111',
        themes: { dark: '#eeeeee' },
        description: 'Ink',
        order: 1,
      },
      { name: '--color-surface', type: 'color', value: 'var(--color-ink)', order: 2 },
      { name: '--color-brand', type: 'color', value: '#ff0000', themes: { dark: '#00ff00' }, order: 3 },
      { name: '--radius-card', type: 'radius', value: '8px', order: 4 },
      { name: '--font-body', type: 'fontFamily', value: 'Inter, sans-serif', order: 5 },
      { name: '--space-1', type: 'spacing', value: '4px', order: 6 },
      { name: '--opacity-muted', type: 'opacity', value: '0.5', order: 7 },
      { name: '--primary', type: 'color', value: '#abcdef', order: 8 },
      { name: '--color-primary', type: 'color', value: 'var(--primary)', order: 9 },
      { name: '--color-fg', type: 'color', value: 'color-mix(in srgb, var(--color-primary) 50%, white)', order: 10 },
      { name: '--leading-tight', type: 'lineHeight', value: '1.2', order: 11 },
    ]
    const tokenFrames = [
      {
        id: 'tr-1',
        page: 'p1',
        html: '<html data-doop-theme="dark"><head><style data-doop-tokens>:root{--color-ink:#000}</style></head><body style="color: var(--color-ink); font-family: Inter">hi</body></html>',
      },
      {
        id: 'tr-2',
        page: 'p1',
        html: '<html data-doop-theme=\'dark\'><body style="background: var(--color-brand, red)">x</body></html>',
      },
      {
        id: 'tr-3',
        page: 'p1',
        html: '<p style="font-family: \'Open Sans\'; color: var(--color-primary)">y</p>',
      },
      { id: 'tr-4', page: 'p1', html: '<p>no tokens</p>' },
    ]
    for (const [canvas, themes] of [
      [TOKENS_READ, ['light', 'dark']],
      [TOKENS_WRITE, ['light', 'dark']],
      [TOKENS_THEMES, ['light', 'dark']],
      [TOKENS_THEMES2, ['light', 'dark']],
      [TOKENS_ERRORS, ['dark']],
    ] as const) {
      await insertCanvas(
        canvas,
        {
          pages: JSON.stringify([
            { id: `${canvas}:p1`, name: 'One' },
            { id: `${canvas}:p2`, name: 'Two' },
          ]),
          token_themes: JSON.stringify(themes),
        },
        ['pages', 'token_themes'],
      )
      for (const token of baseTokens) await insertToken(canvas, token)
      for (const frame of tokenFrames) {
        await insertFrame(frame.id.replace('tr-', `${canvas}-f`), canvas, frame.page, {
          html: frame.html,
          created_at: 2000,
          updated_at: 2001,
        })
      }
    }

    /* ---- room messages ---- */
    {
      const tokFrames = [
        {
          id: 'room-1',
          html: '<html><head></head><body style="color: var(--color-ink); border-color: var(--color-temp); font-family: Inter">room</body></html>',
        },
        { id: 'room-2', html: '<p>plain</p>' },
      ]
      await insertCanvas(
        ROOM,
        {
          pages: JSON.stringify([
            { id: `${ROOM}:p1`, name: 'One' },
            { id: `${ROOM}:p2`, name: 'Two' },
            { id: `${ROOM}:p3`, name: 'Three' },
            { id: `${ROOM}:p4`, name: 'Four' },
          ]),
          guides: JSON.stringify([
            { id: 'rg1', pageId: `${ROOM}:p2`, axis: 'v', at: 4 },
            { id: 'rg4', pageId: `${ROOM}:p4`, axis: 'h', at: 8 },
          ]),
          token_themes: JSON.stringify(['dark']),
        },
        ['pages', 'guides', 'token_themes'],
      )
      await insertFrame('room-1', ROOM, 'p1', { html: tokFrames[0]!.html, created_at: 3000, updated_at: 3001 })
      await insertFrame('room-2', ROOM, 'p1', { html: tokFrames[1]!.html, created_at: 3001, updated_at: 3002 })
      await insertFrame('room-3', ROOM, 'p2', {
        html: '<a data-doop-action="navigate:room-1">back</a>',
        created_at: 3002,
        updated_at: 3003,
      })
      await insertRow(
        'compositions',
        {
          id: 'room-comp-4',
          canvas_id: ROOM,
          page_id: `${ROOM}:p4`,
          duration: 1,
          fps: 30,
          width: 640,
          height: 480,
          tracks: JSON.stringify([]),
          revision: 1,
          created_at: 5,
          updated_at: 5,
          updated_by: 'Seed',
        },
        ['tracks'],
      )
      await insertRow(
        'compositions',
        {
          id: 'room-comp',
          canvas_id: ROOM,
          page_id: `${ROOM}:p2`,
          duration: 1,
          fps: 30,
          width: 640,
          height: 480,
          tracks: JSON.stringify([{ id: 't', kind: 'clip', frameId: 'room-3', clips: [] }]),
          revision: 1,
          created_at: 5,
          updated_at: 5,
          updated_by: 'Seed',
        },
        ['tracks'],
      )
      await insertToken(ROOM, {
        name: '--color-ink',
        type: 'color',
        value: '#111111',
        themes: { dark: '#eeeeee' },
        order: 1,
      })
      await insertToken(ROOM, {
        name: '--color-surface',
        type: 'color',
        value: 'var(--color-ink)',
        order: 2,
      })
      await insertToken(ROOM, {
        name: '--color-temp',
        type: 'color',
        value: '#ff0000',
        order: 3,
      })
    }

    /* ---- access ---- */
    await insertCanvas(PRIVATE)
    await insertFrame('priv-1', PRIVATE, 'p1', { updated_at: 1200 })
    await insertCanvas(LINK_VIEW, { link_access: 'view' })
    await insertFrame('link-1', LINK_VIEW, 'p1', { updated_at: 1210 })

    /* ---- fonts: order, accents and non-Latin families ---- */
    await insertCanvas(FONT_ORDER, { owner_id: fontOwnerId })
    await insertFrame('fo-1', FONT_ORDER, 'p1', {
      html: "<p style=\"font-family: 'Open Sans', 'OpenDyslexic', 'Open-Face', 'Open_Face'; color: var(--color-ink)\">x</p>",
      created_at: 2100,
      updated_at: 2101,
    })
    await insertToken(FONT_ORDER, { name: '--color-ink', type: 'color', value: '#111111', order: 1 })
    await insertCanvas(FONT_ACCENT, { owner_id: accentOwnerId })
    await insertFrame('fa-1', FONT_ACCENT, 'p1', {
      html: '<p style="font-family: \'école\'; color: var(--color-ink)">x</p>',
      created_at: 2200,
      updated_at: 2201,
    })
    await insertToken(FONT_ACCENT, { name: '--color-ink', type: 'color', value: '#111111', order: 1 })
    await insertCanvas(FONT_UNICODE, {
      owner_id: fontOwnerId,
      pages: JSON.stringify([
        { id: `${FONT_UNICODE}:p1`, name: 'One' },
        { id: `${FONT_UNICODE}:p2`, name: 'Two' },
      ]),
    })
    await insertFrame('fu-1', FONT_UNICODE, 'p1', {
      html: "<p style=\"font-family: '源ノ角ゴシック', 'Noto Emoji 😀'; color: var(--color-ink)\">x</p>",
      created_at: 2300,
      updated_at: 2301,
    })
    await insertToken(FONT_UNICODE, { name: '--color-ink', type: 'color', value: '#111111', order: 1 })

    /* ---- thumbnails: a restyle drops the changed frames' stored previews ---- */
    await insertCanvas(THUMB)
    await insertFrame('thumb-1', THUMB, 'p1', {
      html: '<p style="color: var(--color-ink)">a</p>',
      created_at: 2400,
      updated_at: 2401,
    })
    await insertFrame('thumb-2', THUMB, 'p1', {
      html: '<p>plain</p>',
      created_at: 2401,
      updated_at: 2402,
    })
    await insertToken(THUMB, { name: '--color-ink', type: 'color', value: '#111111', order: 1 })

    /* ---- silent Node: a restyle does not wait for its thumbnail route ---- */
    await insertCanvas(MUTE)
    await insertFrame('mute-1', MUTE, 'p1', {
      html: '<p style="color: var(--color-ink)">a</p>',
      created_at: 2500,
      updated_at: 2501,
    })
    await insertToken(MUTE, { name: '--color-ink', type: 'color', value: '#111111', order: 1 })

    await insertRow('fonts', {
      id: 'font-inter',
      workspace_id: null,
      owner_id: ownerId,
      family: 'Inter',
      weight: '400',
      style: 'normal',
      format: 'woff2',
      asset_id: 'fontasset',
      ext: 'woff2',
      file_name: 'Inter.woff2',
      size: 1234,
      uploaded_by: ownerId,
      created_at: 5,
    })
    for (const [id, owner, family, asset, createdAt] of [
      ['font-owner-inter', fontOwnerId, 'Inter', 'fontownerinter', 5],
      ['font-open-sans', fontOwnerId, 'Open Sans', 'fontopensans', 10],
      ['font-open-dyslexic', fontOwnerId, 'OpenDyslexic', 'fontopendyslexic', 20],
      ['font-open-face', fontOwnerId, 'Open-Face', 'fontopenface', 30],
      ['font-open-face2', fontOwnerId, 'Open_Face', 'fontopenface2', 40],
      ['font-cjk', fontOwnerId, '源ノ角ゴシック', 'fontcjk', 50],
      ['font-emoji', fontOwnerId, 'Noto Emoji 😀', 'fontemoji', 60],
      ['font-ecole', accentOwnerId, 'École', 'fontecole', 15],
    ] as const) {
      await insertRow('fonts', {
        id,
        workspace_id: null,
        owner_id: owner,
        family,
        weight: '400',
        style: 'normal',
        format: 'woff2',
        asset_id: asset,
        ext: 'woff2',
        file_name: `${family}.woff2`,
        size: 2048,
        uploaded_by: owner,
        created_at: createdAt,
      })
    }
    await q(`insert into canvas_members (canvas_id, user_id, added_by, added_at) values ($1, $2, $3, 1)`, [
      ROOM,
      otherId,
      ownerId,
    ])

    for (const id of ALL) snapshots.set(id, await snapshotCanvas(id))
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-design-'))
    versionsFile = path.join(dir, 'versions')
    writeFileSync(versionsFile, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 1024)]))
    database = await startDatabase()
    pg = database.pg
    node = await boot(nodeEnv(), undefined, inject('templateDir'))
    owner = await new Client(node).signUp('owner@design.test', 'Owner Design')
    ownerId = ((await (await owner.get('/api/me')).json()) as { id: string }).id
    other = await new Client(node).signUp('other@design.test', 'Other Design')
    otherId = ((await (await other.get('/api/me')).json()) as { id: string }).id
    viewer = await new Client(node).signUp('viewer@design.test', 'Viewer Design')
    boss = await new Client(node).signUp('boss@design.test', 'Boss Design')
    fontOwner = await new Client(node).signUp('fonts@design.test', 'Font Owner')
    fontOwnerId = ((await (await fontOwner.get('/api/me')).json()) as { id: string }).id
    accentOwner = await new Client(node).signUp('accent@design.test', 'Accent Owner')
    accentOwnerId = ((await (await accentOwner.get('/api/me')).json()) as { id: string }).id
    await seed()
    const dataDir = node.dataDir
    node.stop({ keepData: true })
    await node.stopped
    node = await boot(nodeEnv(), dataDir, inject('templateDir'))
    secret = readFileSync(versionsFile).subarray(8, 72).toString('latin1')
    rust = await startRust(binary!, { env: ownerEnv() })
  })

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('reads tokens and exports css, tailwind and markdown as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(await call(port, 'GET', `/api/canvases/${TOKENS_READ}/tokens`, owner.header()))
      for (const format of ['css', 'tailwind', 'md', 'json', 'CSS']) {
        answers.push(await call(port, 'GET', `/api/canvases/${TOKENS_READ}/tokens?format=${format}`, owner.header()))
      }
      answers.push(await call(port, 'GET', `/api/canvases/${TOKENS_READ}/tokens?format=css&format=md`, owner.header()))
      answers.push(await call(port, 'GET', `/API/Canvases/${TOKENS_READ}/Tokens/?format=css`, owner.header()))
      const first = answers[0]!
      const etag = String(first.headers.etag)
      answers.push(
        await call(port, 'GET', `/api/canvases/${TOKENS_READ}/tokens`, owner.header(), undefined, {
          'if-none-match': etag,
        }),
      )
      answers.push(
        await call(port, 'GET', `/api/canvases/${TOKENS_READ}/tokens?format=md`, owner.header(), undefined, {
          'if-none-match': '*',
        }),
      )
      return answers
    }
    const nodeAnswers = await script(node.port)
    const rustAnswers = await script(rust.port)
    for (let i = 0; i < nodeAnswers.length; i++) {
      const [a, b] = [nodeAnswers[i]!, rustAnswers[i]!]
      expect(writtenBy(b), `answer ${i}`).toBe('rust')
      expect(differences(a, b), `answer ${i}`).toEqual(['header:x-powered-by'])
    }
    expect(rustAnswers[0]!.status).toBe(200)
    expect((jsonOf(rustAnswers[0]!) as unknown[]).length).toBe(11)
    expect(textOf(rustAnswers[1]!)).toContain(':root{')
    expect(textOf(rustAnswers[2]!)).toContain('@theme {')
    expect(textOf(rustAnswers[3]!)).toContain('| Token | Value | dark | Use |')
    expect(textOf(rustAnswers[6]!)).toBe(textOf(rustAnswers[0]!))
    expect(rustAnswers[9]!.status).toBe(304)
  })

  it('creates tokens with the shared validation and restyles frames as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      const url = `/api/canvases/${TOKENS_WRITE}/tokens`
      const put = (body: unknown) => call(port, 'POST', url, owner.header(), body)
      answers.push(
        await put({
          name: 'space 2',
          type: 'spacing',
          value: 8,
          description: '  spaced   out ',
          themes: { dark: '12px' },
        }),
      )
      answers.push(
        await put({
          tokens: [
            { name: '--color-new', type: 'color', value: '#123456' },
            { name: '!!!bad', type: 'color', value: '#fff' },
            { name: '--bad-type', type: 'thing', value: '1' },
            { name: '--bad-value', type: 'color', value: 'a;b' },
            { name: '--bad-desc', type: 'color', value: '#fff', description: 'x'.repeat(1025) },
            { name: '--color-new', type: 'color', value: '#654321' },
            { name: '--bad-themes', type: 'color', value: '#fff', themes: 'nope' },
            { name: '--bad-theme-name', type: 'color', value: '#fff', themes: { Bad: '#fff' } },
            { name: '--bad-theme-value', type: 'color', value: '#fff', themes: { dark: 'a{b' } },
            { name: '--self-alias', type: 'color', value: 'var(--self-alias)' },
            { name: '--missing-alias', type: 'color', value: 'var(--nowhere)' },
          ],
        }),
      )
      answers.push(await put({ name: '--loop-a', type: 'color', value: 'var(--color-ink)' }))
      answers.push(await put({ name: '--color-ink', type: 'color', value: 'var(--loop-a)' }))
      // themes limit: 7 new on one token (2 existing + 7 = 9)
      answers.push(
        await put({
          name: '--too-many-themes',
          type: 'color',
          value: '#fff',
          themes: {
            t1: '#111',
            t2: '#222',
            t3: '#333',
            t4: '#444',
            t5: '#555',
            t6: '#666',
            t7: '#777',
          },
        }),
      )
      answers.push(
        await put({
          name: '--six-themes',
          type: 'color',
          value: '#fff',
          themes: { t1: '#111', t2: '#222', t3: '#333', t4: '#444', t5: '#555', t6: '#666' },
        }),
      )
      answers.push(
        await put({
          name: '--one-more-theme',
          type: 'color',
          value: '#fff',
          themes: { t7: '#777' },
        }),
      )
      answers.push(await put({ name: '--color-after', type: 'color', value: '#222' }))
      answers.push(await put({ tokens: Array.from({ length: 201 }, () => ({})) }))
      answers.push(await put({ body: 'object' }))
      answers.push(await put({ name: '--ok', type: 'color', value: 'var(--color-ink, red)' }))
      answers.push(await call(port, 'GET', `/api/canvases/${TOKENS_WRITE}`, owner.header()))
      return answers
    }
    const { nodeAnswers, rustAnswers, nodeDb, rustDb } = await scenario(TOKENS_WRITE, script)
    for (let i = 0; i < nodeAnswers.length; i++) {
      const label = `answer ${i}: ${textOf(rustAnswers[i]!).slice(0, 200)}`
      if (i === nodeAnswers.length - 1) {
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        expect(rustAnswers[i]!.status).toBe(nodeAnswers[i]!.status)
        expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      } else {
        expectJsonParity(nodeAnswers[i]!, rustAnswers[i]!, label)
      }
    }
    const created = jsonOf(rustAnswers[0]!) as {
      results: { name: string; result: string }[]
      tokens: { name: string }[]
    }
    expect(created.results).toEqual([{ name: '--space-2', result: 'created' }])
    expect(created.tokens.map((t) => t.name)).toContain('--space-2')
    const batch = jsonOf(rustAnswers[1]!) as {
      results: { name: string; result: string; message?: string }[]
      tokens: { name: string; themes?: Record<string, string>; description?: string; order: number }[]
    }
    expect(batch.results[0]).toEqual({ name: '--color-new', result: 'created' })
    expect(batch.results[1]).toEqual({
      name: '--!!!bad',
      result: 'error',
      message: 'invalid name “--!!!bad” — letters, digits, hyphens and underscores only',
    })
    expect(batch.results[2]).toEqual({
      name: '--bad-type',
      result: 'error',
      message: 'unknown token type “thing”',
    })
    expect(batch.results[4]!.message).toContain('description must be text under 1024 characters')
    expect(batch.results[5]!.message).toContain('already exists')
    expect(batch.results[8]!.message).toContain('invalid value for theme dark')
    expect(batch.results[9]!.message).toBe('a token cannot alias itself')
    expect(batch.results[10]!.message).toBe('aliases --nowhere, which does not exist — create it first')
    const space = batch.tokens.find((t) => t.name === '--space-2')!
    expect(space).toMatchObject({ themes: { dark: '12px' }, description: 'spaced out', order: 12 })
    const duplicate = jsonOf(rustAnswers[3]!) as { results: { message: string }[] }
    expect(duplicate.results[0]!.message).toBe('a token with this name already exists — change it with set_tokens')
    const tooMany = jsonOf(rustAnswers[4]!) as { results: { message: string }[] }
    expect(tooMany.results[0]!.message).toBe('a canvas has at most 8 token themes')
    const six = jsonOf(rustAnswers[5]!) as { results: { result: string }[] }
    expect(six.results[0]!.result).toBe('created')
    const oneMore = jsonOf(rustAnswers[6]!) as { results: { message: string }[] }
    expect(oneMore.results[0]!.message).toBe('a canvas has at most 8 token themes')
    const afterThemes = jsonOf(rustAnswers[7]!) as { results: { result: string }[] }
    expect(afterThemes.results[0]!.result).toBe('created')
    expect(rustAnswers[8]!.status).toBe(400)
    expect(jsonOf(rustAnswers[8]!)).toEqual({ error: 'at most 200 tokens per request' })
    expect(jsonOf(rustAnswers[9]!)).toMatchObject({ results: [{ result: 'error' }] })
    expect((jsonOf(rustAnswers[10]!) as { results: { result: string }[] }).results[0]!.result).toBe('created')
    // the created tokens restyled every frame naming them
    const rows = rustDb.frames as Row[]
    const frame1 = rows.find((row) => row.id === `${TOKENS_WRITE}-f1`)!
    expect(String(frame1.html)).toContain('data-doop-tokens')
    expect(String(frame1.html)).toContain('--color-ink:#111111')
    expect(String(frame1.html)).toContain('data-doop-theme="dark"')
    expect(String(frame1.html)).toContain('@font-face{font-family:"Inter"')
    expect(String(frame1.html)).toContain(`${node.base}/a/fontasset.woff2`)
    expect(String(frame1.html)).not.toContain('data-doop-webfonts')
    const frame3 = rows.find((row) => row.id === `${TOKENS_WRITE}-f3`)!
    expect(String(frame3.html)).toContain('data-doop-webfonts')
    expect(String(frame3.html)).toContain('family=Open+Sans:')
    expect(String(frame3.html)).not.toContain('family=Inter:')
    expect(rowsMasked(rustDb.frames as Row[])).toEqual(rowsMasked(nodeDb.frames as Row[]))
    const stripTimes = (rows: Row[]) => rows.map((row) => mask(row, new Set([...DYNAMIC, 'updatedAt', 'createdAt'])))
    expect(stripTimes(rustDb.canvases as Row[])).toEqual(stripTimes(nodeDb.canvases as Row[]))
    expect(rowsMasked(rustDb.design_tokens as Row[])).toEqual(rowsMasked(nodeDb.design_tokens as Row[]))
  })

  it('updates, renames and deletes tokens as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      const base = `/api/canvases/${TOKENS_THEMES}/tokens`
      const put = (name: string, body: unknown) =>
        call(port, 'PUT', `${base}/${encodeURIComponent(name)}`, owner.header(), body)
      answers.push(await put('--color-ink', { value: '#222222' }))
      answers.push(
        await put('--color-ink', { newName: 'color heading', value: '#333333', themes: { dark: '#dddddd' } }),
      )
      answers.push(await put('--radius-card', { description: 'Cards', order: 0.5, type: 'color' }))
      answers.push(await put('--space-1', { description: '' }))
      answers.push(await put('--color-heading', { themes: { light: '#fefefe', dark: null } }))
      answers.push(await put('--missing', { value: '#000' }))
      answers.push(await put('--color-heading', { value: 'a;b' }))
      answers.push(await put('--color-heading', { type: 'nope' }))
      answers.push(await put('--color-brand', { newName: '--color-surface' }))
      answers.push(await put('--color-brand', { newName: 'bad name!' }))
      answers.push(await put('--color-surface', { delete: true }))
      answers.push(await put('--color-brand', { value: 'var(--color-surface)' }))
      answers.push(await put('--color-brand', { delete: true }))
      answers.push(await put('--color-heading', { themes: { dark: 'var(--color-fg)' } }))
      answers.push(await call(port, 'DELETE', `${base}/${encodeURIComponent('--opacity-muted')}`, owner.header()))
      answers.push(await call(port, 'DELETE', `${base}/${encodeURIComponent('--opacity-muted')}`, owner.header()))
      answers.push(await put('--color-fg', { value: 'color-mix(in srgb, var(--primary) 50%, var(--color-heading))' }))
      answers.push(await call(port, 'GET', `/api/canvases/${TOKENS_THEMES}/tokens?format=css`, owner.header()))
      answers.push(await call(port, 'GET', `/api/canvases/${TOKENS_THEMES}`, owner.header()))
      return answers
    }
    const { nodeAnswers, rustAnswers, nodeDb, rustDb } = await scenario(TOKENS_THEMES, script)
    for (let i = 0; i < nodeAnswers.length; i++) {
      const label = `answer ${i}: ${textOf(rustAnswers[i]!).slice(0, 200)}`
      if (rustAnswers[i]!.status === 200 && String(rustAnswers[i]!.headers['content-type']).includes('json')) {
        const keys = DYNAMIC
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        expect(rustAnswers[i]!.status, label).toBe(nodeAnswers[i]!.status)
        expect(mask(jsonOf(rustAnswers[i]!), keys), label).toEqual(mask(jsonOf(nodeAnswers[i]!), keys))
      } else if (rustAnswers[i]!.status === 200) {
        expect(differences(nodeAnswers[i]!, rustAnswers[i]!), label).toEqual(['header:x-powered-by'])
      } else {
        expectErrorParity(nodeAnswers[i]!, rustAnswers[i]!, label)
      }
    }
    expect(rustAnswers[1]!.status).toBe(200)
    const renamed = jsonOf(rustAnswers[1]!) as {
      result: { name: string; result: string }
      tokens: { name: string; value: string }[]
    }
    expect(renamed.result).toEqual({ name: '--color-heading', result: 'updated' })
    expect(renamed.tokens.some((t) => t.name === '--color-surface' && t.value === 'var(--color-heading)')).toBe(true)
    expect(jsonOf(rustAnswers[5]!)).toEqual({ error: 'no token named “--missing”' })
    expect(jsonOf(rustAnswers[8]!)).toEqual({
      error: 'a token named --color-surface already exists',
    })
    expect(jsonOf(rustAnswers[9]!)).toEqual({
      error: 'invalid name “--bad-name!” — letters, digits, hyphens and underscores only',
    })
    expect(jsonOf(rustAnswers[10]!)).toMatchObject({
      result: { name: '--color-surface', result: 'deleted' },
    })
    expect(jsonOf(rustAnswers[11]!)).toEqual({
      error: 'aliases --color-surface, which does not exist — create it first',
    })
    expect(jsonOf(rustAnswers[12]!)).toMatchObject({
      result: { name: '--color-brand', result: 'deleted' },
    })
    expect(rustAnswers[13]!.status).toBe(200)
    expect(jsonOf(rustAnswers[14]!)).toMatchObject({ ok: true })
    expect(jsonOf(rustAnswers[15]!)).toEqual({ error: 'no token named “--opacity-muted”' })
    const css = textOf(rustAnswers[17]!)
    expect(css).toContain('--color-heading:')
    expect(css).not.toContain('--color-surface:')
    expect(css).not.toContain('--color-brand:')

    expect(rowsMasked(rustDb.frames as Row[])).toEqual(rowsMasked(nodeDb.frames as Row[]))
    const tokens = (rows: Row[]) =>
      rows
        .map((row) => mask({ ...row, updated_at: '<dynamic>', updated_by: '<dynamic>' }))
        .sort((a, b) => String((a as Row).name).localeCompare(String((b as Row).name)))
    expect(tokens(rustDb.design_tokens as Row[])).toEqual(tokens(nodeDb.design_tokens as Row[]))
    expect(rowsMasked(rustDb.canvases as Row[])).toEqual(rowsMasked(nodeDb.canvases as Row[]))
  })

  it('sets, renames and removes token themes as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      const url = `/api/canvases/${TOKENS_THEMES2}/token-themes`
      const put = (body: unknown) => call(port, 'PUT', url, owner.header(), body)
      answers.push(await put({ themes: ['dark', 'light'] }))
      answers.push(
        await put({
          themes: ['night', 'light'],
          renames: [{ from: 'dark', to: 'night' }],
        }),
      )
      answers.push(await put({ themes: ['night', 'light'] }))
      answers.push(await put({ themes: ['night', 'light', 'night'] }))
      answers.push(await put({ themes: ['night'], renames: [{ from: 'light', to: 'night', extra: 1 }] }))
      answers.push(await put({ themes: ['day'], renames: [{ from: 'light', to: 'day' }] }))
      answers.push(await put({ themes: 'dark' }))
      answers.push(await put({ themes: ['dark'], renames: 'no' }))
      answers.push(await put({ themes: ['Bad!'] }))
      answers.push(await put({ themes: ['default'] }))
      answers.push(await put({ themes: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }))
      answers.push(await put({ themes: ['day'], renames: [{ from: 'missing', to: 'x' }] }))
      answers.push(
        await put({
          themes: ['day'],
          renames: [
            { from: 'day', to: 'x' },
            { from: 'x', to: 'y' },
          ],
        }),
      )
      answers.push(await put({ themes: ['day', 'light'] }))
      answers.push(await call(port, 'GET', `/api/canvases/${TOKENS_THEMES2}`, owner.header()))
      return answers
    }
    const { nodeAnswers, rustAnswers, nodeDb, rustDb } = await scenario(TOKENS_THEMES2, script)
    for (let i = 0; i < nodeAnswers.length; i++) {
      const label = `answer ${i}: ${textOf(rustAnswers[i]!).slice(0, 200)}`
      if (nodeAnswers[i]!.status === 200 && i !== nodeAnswers.length - 1) {
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        expect(rustAnswers[i]!.status, label).toBe(nodeAnswers[i]!.status)
        expect(mask(jsonOf(rustAnswers[i]!), new Set([...DYNAMIC, 'tokens']))).toEqual(
          mask(jsonOf(nodeAnswers[i]!), new Set([...DYNAMIC, 'tokens'])),
        )
      } else if (i === nodeAnswers.length - 1) {
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      } else {
        expectErrorParity(nodeAnswers[i]!, rustAnswers[i]!, label)
      }
    }
    expect(jsonOf(rustAnswers[0]!)).toMatchObject({ themes: ['dark', 'light'] })
    expect(jsonOf(rustAnswers[1]!)).toMatchObject({ themes: ['night', 'light'] })
    expect(jsonOf(rustAnswers[4]!)).toEqual({ error: 'a theme named “night” already exists' })
    expect(jsonOf(rustAnswers[5]!)).toMatchObject({ themes: ['day'] })
    expect(jsonOf(rustAnswers[6]!)).toEqual({ error: 'themes must be an array of names' })
    expect(jsonOf(rustAnswers[7]!)).toEqual({ error: 'renames must be an array of { from, to }' })
    expect(jsonOf(rustAnswers[8]!)).toEqual({
      error: 'invalid theme name “Bad!” — use a lowercase slug like "dark"',
    })
    expect(jsonOf(rustAnswers[9]!)).toEqual({
      error: 'invalid theme name “default” — use a lowercase slug like "dark"',
    })
    expect(jsonOf(rustAnswers[10]!)).toEqual({ error: 'a canvas has at most 8 token themes' })
    expect(jsonOf(rustAnswers[11]!)).toEqual({ error: 'no theme named “missing”' })
    expect(rustAnswers[12]!.status).toBe(200)
    expect(jsonOf(rustAnswers[12]!)).toMatchObject({ themes: ['day'] })
    expect(jsonOf(rustAnswers[13]!)).toMatchObject({ themes: ['day', 'light'] })
    expect(rowsMasked(rustDb.frames as Row[])).toEqual(rowsMasked(nodeDb.frames as Row[]))
    const tokens = (rows: Row[]) =>
      rows
        .map((row) => mask({ ...row, updated_at: '<dynamic>', updated_by: '<dynamic>' }))
        .sort((a, b) => String((a as Row).name).localeCompare(String((b as Row).name)))
    expect(tokens(rustDb.design_tokens as Row[])).toEqual(tokens(nodeDb.design_tokens as Row[]))
    expect(rowsMasked(rustDb.canvases as Row[])).toEqual(rowsMasked(nodeDb.canvases as Row[]))
  })

  it('sets pages with expectedPages, preserved fields and dropped guides and compositions as Node', async () => {
    const current = [
      { id: `${PAGES}:p1`, name: 'Page 1' },
      { id: `${PAGES}:p2`, name: 'Page 2' },
      { id: `${PAGES}:p3`, name: 'Sketch' },
    ]
    const script = async (port: number) => {
      const answers: Answer[] = []
      const url = `/api/canvases/${PAGES}/pages`
      answers.push(await call(port, 'PUT', url, owner.header(), {}))
      answers.push(await call(port, 'PUT', url, owner.header(), { pages: [] }))
      answers.push(await call(port, 'PUT', url, owner.header(), { pages: current }))
      answers.push(
        await call(port, 'PUT', url, owner.header(), {
          pages: current.map((p, i) => ({ ...p, name: i === 0 ? '  Renamed  ' : p.name })),
          expectedPages: [{ id: `${PAGES}:p1`, name: 'Wrong' }, current[1], current[2]],
        }),
      )
      answers.push(
        await call(port, 'PUT', url, owner.header(), {
          pages: [
            { id: `${PAGES}:p1`, name: 'Page 1' },
            { id: `${PAGES}:p1`, name: 'Again' },
          ],
          expectedPages: current,
        }),
      )
      answers.push(
        await call(port, 'PUT', url, owner.header(), {
          pages: current.map((p) => ({ ...p, name: '' })),
          expectedPages: current,
        }),
      )
      answers.push(
        await call(port, 'PUT', url, owner.header(), {
          pages: current.map((p) => ({ ...p, id: `x${p.id}` })),
          expectedPages: current,
        }),
      )
      // a page holding frames cannot go
      answers.push(
        await call(port, 'PUT', url, owner.header(), {
          pages: [
            { id: `${PAGES}:p1`, name: 'Page 1' },
            { id: `${PAGES}:p2`, name: 'Page 2' },
          ],
          expectedPages: current,
        }),
      )
      // move the frames off p3, then drop p3
      answers.push(
        await call(port, 'PATCH', '/api/frames/dp-2', owner.header(), {
          expectedUpdatedAt: 1002,
          pageId: `${PAGES}:p1`,
        }),
      )
      answers.push(
        await call(port, 'PATCH', '/api/frames/dp-4', owner.header(), {
          expectedUpdatedAt: 1004,
          pageId: `${PAGES}:p2`,
        }),
      )
      answers.push(
        await call(port, 'PUT', url, owner.header(), {
          pages: [
            { id: `${PAGES}:p2`, name: 'Page Two' },
            { id: `${PAGES}:p1`, name: 'Page 1' },
          ],
          expectedPages: current,
          actor: { clientId: 'tab-pages' },
        }),
      )
      answers.push(await call(port, 'GET', `/api/canvases/${PAGES}`, owner.header()))
      return answers
    }
    const { nodeAnswers, rustAnswers, nodeDb, rustDb } = await scenario(PAGES, script)
    for (let i = 0; i < nodeAnswers.length; i++) {
      const label = `answer ${i}: ${textOf(rustAnswers[i]!).slice(0, 200)}`
      if (i === nodeAnswers.length - 1) {
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      } else if (i === 10) {
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        expect(rustAnswers[i]!.status).toBe(200)
        expect(jsonOf(rustAnswers[i]!)).toEqual(jsonOf(nodeAnswers[i]!))
      } else if (nodeAnswers[i]!.status === 200) {
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      } else {
        expectErrorParity(nodeAnswers[i]!, rustAnswers[i]!, label)
      }
    }
    expect(rustAnswers[3]!.status).toBe(409)
    expect(jsonOf(rustAnswers[3]!)).toMatchObject({
      error: 'Pages changed since you opened them. Please try again.',
      pages: current,
    })
    expect(jsonOf(rustAnswers[4]!)).toEqual({
      error: 'Provide 1–100 pages with unique IDs and names of up to 100 characters.',
    })
    expect(jsonOf(rustAnswers[7]!)).toEqual({
      error: 'Move the frames to another page before deleting this page.',
    })
    expect(jsonOf(rustAnswers[10]!)).toEqual([
      { id: `${PAGES}:p2`, name: 'Page Two', background: '#112233' },
      { id: `${PAGES}:p1`, name: 'Page 1', startFrameId: 'dp-1', background: '#fafafa' },
    ])
    const canvases = rustDb.canvases as Row[]
    expect(JSON.parse(String(canvases[0]!.guides))).toEqual([
      { id: 'pg1', pageId: `${PAGES}:p1`, axis: 'v', at: 10.5 },
      { id: 'pg2', pageId: `${PAGES}:p2`, axis: 'h', at: 20 },
    ])
    expect(rustDb.compositions).toEqual([])
    expect(rustDb.composition_versions).toEqual([])
    expect(rustDb.render_jobs).toEqual([])
    expect(rustDb.scene_media).toEqual([])
    expect(rowsMasked(rustDb.frames as Row[])).toEqual(rowsMasked(nodeDb.frames as Row[]))
    expect(rowsMasked(rustDb.canvases as Row[])).toEqual(rowsMasked(nodeDb.canvases as Row[]))
  })

  it('enforces the 100 page and library 1,000 page limits as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      const hundred = Array.from({ length: 100 }, (_, i) => ({ id: `${HUNDRED}:p${i + 1}`, name: `Page ${i + 1}` }))
      answers.push(
        await call(port, 'PUT', `/api/canvases/${HUNDRED}/pages`, owner.header(), {
          pages: [...hundred, { id: `${HUNDRED}:extra`, name: 'Extra' }],
          expectedPages: hundred,
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${HUNDRED}/pages`, owner.header(), {
          pages: hundred,
          expectedPages: hundred,
        }),
      )
      answers.push(
        await call(port, 'POST', `/api/canvases/${HUNDRED}/pages/${HUNDRED}:p1/duplicate`, owner.header(), {}),
      )
      return answers
    }
    const { nodeAnswers, rustAnswers, nodeDb, rustDb } = await scenario(HUNDRED, script)
    expectErrorParity(nodeAnswers[0]!, rustAnswers[0]!, 'hundred + 1')
    expect(writtenBy(rustAnswers[1]!)).toBe('rust')
    expect(rustAnswers[1]!.status).toBe(200)
    expect(mask(jsonOf(rustAnswers[1]!))).toEqual(mask(jsonOf(nodeAnswers[1]!)))
    expectErrorParity(nodeAnswers[2]!, rustAnswers[2]!, 'hundred duplicate')
    expect(jsonOf(rustAnswers[0]!)).toEqual({
      error: 'Provide 1–100 pages with unique IDs and names of up to 100 characters.',
    })
    expect(jsonOf(rustAnswers[2]!)).toEqual({ error: 'A canvas holds at most 100 pages.' })
    expect(rowsMasked(rustDb.canvases as Row[])).toEqual(rowsMasked(nodeDb.canvases as Row[]))

    const library = async (port: number) => {
      const libraryPages = Array.from({ length: 101 }, (_, i) => ({ id: `${LIBRARY}:l${i}`, name: `L${i}` }))
      const answers: Answer[] = []
      answers.push(
        await call(port, 'PUT', `/api/canvases/${LIBRARY}/pages`, owner.header(), {
          pages: libraryPages,
          expectedPages: [
            { id: `${LIBRARY}:p1`, name: 'One' },
            { id: `${LIBRARY}:p2`, name: 'Two' },
          ],
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${LIBRARY}/pages`, owner.header(), {
          pages: Array.from({ length: 1001 }, (_, i) => ({ id: `${LIBRARY}:m${i}`, name: `M${i}` })),
          expectedPages: libraryPages,
        }),
      )
      return answers
    }
    const nodeLib = await library(node.port)
    await drain()
    await resetCanvas(LIBRARY)
    const libPages = await q(`select pages::text as pages from canvases where id = $1`, [LIBRARY])
    expect(String(libPages[0]?.pages)).toContain(`${LIBRARY}:p1`)
    expect(String(libPages[0]?.pages)).not.toContain(`${LIBRARY}:l0`)
    const rustLib = await library(rust.port)
    expect(writtenBy(rustLib[0]!)).toBe('rust')
    expect(rustLib[0]!.status, textOf(rustLib[0]!)).toBe(200)
    expect(mask(jsonOf(rustLib[0]!))).toEqual(mask(jsonOf(nodeLib[0]!)))
    expect((jsonOf(rustLib[0]!) as unknown[]).length).toBe(101)
    expectErrorParity(nodeLib[1]!, rustLib[1]!, 'library 1001')
    expect(jsonOf(rustLib[1]!)).toEqual({
      error: 'Provide 1–1,000 pages with unique IDs and names of up to 100 characters.',
    })
  })

  it('sets page background and prototype flow start as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      const base = `/api/canvases/${PAGES2}/pages`
      const bg = (page: string, body: unknown) => call(port, 'PUT', `${base}/${page}/background`, owner.header(), body)
      const flow = (page: string, body: unknown) =>
        call(port, 'PUT', `${base}/${page}/flow-start`, owner.header(), body)
      answers.push(await bg(`${PAGES2}:p1`, {}))
      answers.push(await bg(`${PAGES2}:missing`, {}))
      answers.push(await bg(`${PAGES2}:p1`, { color: 'red' }))
      answers.push(await bg(`${PAGES2}:missing`, { color: '#faF ' }))
      answers.push(await bg(`${PAGES2}:p1`, { color: '#faF ' }))
      answers.push(await bg(`${PAGES2}:p2`, { color: '123abc' }))
      answers.push(await bg(`${PAGES2}:p2`, { color: null }))
      answers.push(await flow(`${PAGES2}:p1`, {}))
      answers.push(await flow(`${PAGES2}:p1`, { frameId: 5 }))
      answers.push(await flow(`${PAGES2}:missing`, { frameId: null }))
      answers.push(await flow(`${PAGES2}:p1`, { frameId: 'bf-2' }))
      answers.push(await flow(`${PAGES2}:p1`, { frameId: 'nope' }))
      answers.push(await flow(`${PAGES2}:p1`, { frameId: 'bf-1', actor: { clientId: 'tab-flow' } }))
      answers.push(await flow(`${PAGES2}:p1`, { frameId: null }))
      answers.push(await call(port, 'GET', `/api/canvases/${PAGES2}`, owner.header()))
      return answers
    }
    const { nodeAnswers, rustAnswers, nodeDb, rustDb } = await scenario(PAGES2, script)
    for (let i = 0; i < nodeAnswers.length; i++) {
      const label = `answer ${i}: ${textOf(rustAnswers[i]!).slice(0, 160)}`
      if (i === nodeAnswers.length - 1) {
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      } else if (nodeAnswers[i]!.status === 200) {
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      } else {
        expectErrorParity(nodeAnswers[i]!, rustAnswers[i]!, label)
      }
    }
    expect(jsonOf(rustAnswers[3]!)).toEqual({ error: 'page not found' })
    expect(jsonOf(rustAnswers[4]!)).toEqual([
      { id: `${PAGES2}:p1`, name: 'One', background: '#ffaaff' },
      { id: `${PAGES2}:p2`, name: 'Two' },
    ])
    expect(jsonOf(rustAnswers[5]!)).toEqual([
      { id: `${PAGES2}:p1`, name: 'One', background: '#ffaaff' },
      { id: `${PAGES2}:p2`, name: 'Two', background: '#123abc' },
    ])
    expect(jsonOf(rustAnswers[11]!)).toEqual({ error: 'no frame nope on this canvas' })
    expect(jsonOf(rustAnswers[10]!)).toEqual({ error: 'the start frame must be on the same page' })
    expect(jsonOf(rustAnswers[12]!)).toEqual([
      { id: `${PAGES2}:p1`, name: 'One', background: '#ffaaff', startFrameId: 'bf-1' },
      { id: `${PAGES2}:p2`, name: 'Two' },
    ])
    expect(rowsMasked(rustDb.canvases as Row[])).toEqual(rowsMasked(nodeDb.canvases as Row[]))
  })

  it('sets and deletes ruler guides with their limits as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      const base = `/api/canvases/${GUIDES}/guides`
      const put = (id: string, body: unknown) => call(port, 'PUT', `${base}/${id}`, owner.header(), body)
      const del = (id: string) => call(port, 'DELETE', `${base}/${id}`, owner.header())
      answers.push(await put('bad%20id', { axis: 'v', at: 1, pageId: `${GUIDES}:p1` }))
      answers.push(await put('x'.repeat(41), { axis: 'v', at: 1, pageId: `${GUIDES}:p1` }))
      answers.push(await put('g1', { axis: 'x', at: 1, pageId: `${GUIDES}:p1` }))
      answers.push(await put('g1', { axis: 'v', at: '12', pageId: `${GUIDES}:p1` }))
      answers.push(await put('g1', { axis: 'v', at: 1000001, pageId: `${GUIDES}:p1` }))
      answers.push(await put('g1', { axis: 'v', at: -1000000.004, pageId: `${GUIDES}:p1` }))
      answers.push(await put('g1', { axis: 'v', at: 1, pageId: `${GUIDES}:nope` }))
      answers.push(await put('g1', { axis: 'v', at: 12.345, pageId: `${GUIDES}:p1` }))
      answers.push(await put('g1', { axis: 'h', at: -0.004, pageId: `${GUIDES}:p2`, actor: { clientId: 'tab-guide' } }))
      answers.push(await put('keep', { axis: 'h', at: 77.777, pageId: `${GUIDES}:p2` }))
      answers.push(await del('g1'))
      answers.push(await del('g1'))
      answers.push(await del('never-there'))
      answers.push(await call(port, 'GET', `/api/canvases/${GUIDES}`, owner.header()))
      return answers
    }
    const { nodeAnswers, rustAnswers, nodeDb, rustDb } = await scenario(GUIDES, script)
    for (let i = 0; i < nodeAnswers.length; i++) {
      const label = `answer ${i}: ${textOf(rustAnswers[i]!).slice(0, 160)}`
      if (nodeAnswers[i]!.status === 200) {
        expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
        if (i === nodeAnswers.length - 1) {
          expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
        } else {
          expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
        }
      } else {
        expectErrorParity(nodeAnswers[i]!, rustAnswers[i]!, label)
      }
    }
    expect(jsonOf(rustAnswers[0]!)).toEqual({
      error: 'A guide id is 1–40 letters, digits, dashes or underscores.',
    })
    expect(jsonOf(rustAnswers[2]!)).toEqual({ error: "A guide's axis is 'v' or 'h'." })
    expect(jsonOf(rustAnswers[3]!)).toEqual({ error: 'A guide sits within 1000000px of the origin.' })
    expect(jsonOf(rustAnswers[6]!)).toEqual({ error: 'page not found' })
    expect(jsonOf(rustAnswers[7]!)).toEqual({
      id: 'g1',
      pageId: `${GUIDES}:p1`,
      axis: 'v',
      at: 12.35,
    })
    expect(jsonOf(rustAnswers[8]!)).toEqual({
      id: 'g1',
      pageId: `${GUIDES}:p2`,
      axis: 'h',
      at: 0,
    })
    expect(jsonOf(rustAnswers[9]!)).toEqual({
      id: 'keep',
      pageId: `${GUIDES}:p2`,
      axis: 'h',
      at: 77.78,
    })
    expect(jsonOf(rustAnswers[10]!)).toEqual({ ok: true })
    expect(rowsMasked(rustDb.canvases as Row[])).toEqual(rowsMasked(nodeDb.canvases as Row[]))
    expect((rustDb.canvases as Row[])[0]!.updated_at).toBe(321)

    const cap = async (port: number) => {
      const answers: Answer[] = []
      answers.push(
        await call(port, 'PUT', `/api/canvases/${GUIDES_CAP}/guides/new-one`, owner.header(), {
          axis: 'v',
          at: 1,
          pageId: `${GUIDES_CAP}:p1`,
        }),
      )
      answers.push(await call(port, 'DELETE', `/api/canvases/${GUIDES_CAP}/guides/cap-0`, owner.header()))
      answers.push(
        await call(port, 'PUT', `/api/canvases/${GUIDES_CAP}/guides/new-one`, owner.header(), {
          axis: 'v',
          at: 1,
          pageId: `${GUIDES_CAP}:p1`,
        }),
      )
      return answers
    }
    const nodeCap = await cap(node.port)
    await drain()
    const nodeCapDb = await readCanvas(GUIDES_CAP)
    await resetCanvas(GUIDES_CAP)
    const rustCap = await cap(rust.port)
    const rustCapDb = await readCanvas(GUIDES_CAP)
    expectErrorParity(nodeCap[0]!, rustCap[0]!, 'guide cap')
    expect(jsonOf(rustCap[0]!)).toEqual({ error: 'A canvas holds at most 500 guides.' })
    expectErrorParity(nodeCap[1]!, rustCap[1]!)
    expectErrorParity(nodeCap[2]!, rustCap[2]!)
    expect(rowsMasked(rustCapDb.canvases as Row[])).toEqual(rowsMasked(nodeCapDb.canvases as Row[]))
  })

  it('duplicates a page with fresh ids, remapped targets, guides and composition as Node', async () => {
    type DupAnswer = {
      page: { id: string; name: string; startFrameId?: string; background?: string }
      pages: { id: string; name: string; startFrameId?: string; background?: string }[]
      frames: {
        id: string
        pageId: string
        name: string
        html: string
        z: number
        approval: unknown
        lint?: unknown
        createdAt: number
        updatedAt: number
        updatedBy: string
        demo?: boolean
        hidden?: boolean
        locked?: boolean
        rotation?: number
      }[]
    }
    const renameIds = (value: unknown, ids: Map<string, string>): unknown => {
      if (typeof value === 'string') {
        let out = value
        for (const [from, to] of ids) out = out.split(from).join(to)
        return out
      }
      if (Array.isArray(value)) return value.map((item) => renameIds(item, ids))
      if (value && typeof value === 'object') {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, renameIds(item, ids)]),
        )
      }
      return value
    }
    const normalizeDup = (answer: Answer, offset: number) => {
      const body = jsonOf(answer) as DupAnswer
      const ids = new Map<string, string>()
      ids.set(body.page.id, `<page-${offset}>`)
      body.frames.forEach((frame, index) => ids.set(frame.id, `<frame-${offset + index}>`))
      const page = renameIds(body.page, ids) as DupAnswer['page']
      const pages = renameIds(body.pages, ids) as DupAnswer['pages']
      const frames = renameIds(body.frames, ids) as DupAnswer['frames']
      return { ids: [...ids.values()], page, pages, frames }
    }
    const normalizeDb = (db: Record<string, Row[]>, ids: string[]) => {
      const map = new Map(ids.map((id, index) => [id, `<id-${index}>`]))
      const renamed = renameIds(db, map) as Record<string, Row[]>
      return {
        frames: rowsMasked(renamed.frames ?? []).sort((a, b) => String(a.id).localeCompare(String(b.id))),
        canvases: rowsMasked(renamed.canvases ?? []),
        guides: renamed.canvases?.map((row) => row.guides) ?? [],
        compositions: rowsMasked(renamed.compositions ?? []),
        refs: renamed.refs ?? [],
      }
    }
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(await call(port, 'POST', `/api/canvases/${DUP}/pages/missing/duplicate`, owner.header(), {}))
      answers.push(await call(port, 'POST', `/api/canvases/${DUP}/pages/${DUP}:p1/duplicate`, owner.header(), {}))
      answers.push(await call(port, 'GET', `/api/canvases/${DUP}`, owner.header()))
      return answers
    }
    const nodeAnswers = await script(node.port)
    await drain()
    const nodeDb = await readCanvas(DUP)
    const nodeDup = normalizeDup(nodeAnswers[1]!, 0)
    await resetCanvas(DUP)
    const rustAnswers = await script(rust.port)
    const rustDb = await readCanvas(DUP)
    const rustDup = normalizeDup(rustAnswers[1]!, 0)

    expectErrorParity(nodeAnswers[0]!, rustAnswers[0]!)
    expect(writtenBy(rustAnswers[1]!)).toBe('rust')
    expect(rustAnswers[1]!.status).toBe(200)
    expect(rustDup.page).toEqual(nodeDup.page)
    expect(rustDup.page.name).toBe('Home copy 2')
    expect(rustDup.page.background).toBe('#aabbcc')
    expect(rustDup.page.startFrameId).toBe('<frame-0>')
    expect(rustDup.pages).toEqual(nodeDup.pages)
    expect(mask(rustDup.frames)).toEqual(mask(nodeDup.frames))
    expect(rustDup.frames).toHaveLength(2)
    expect(rustDup.frames[0]).toMatchObject({
      id: '<frame-0>',
      pageId: '<page-0>',
      html: '<a data-doop-action="navigate:<frame-1>" data-doop-interactions=\'[{"on":"click","action":"overlay:<frame-1>"}]\'><img src="/a/dup-asset.png"></a>',
      z: 1,
      approval: null,
      demo: true,
      hidden: true,
      locked: true,
      rotation: 15,
      updatedBy: 'Owner Design',
      lint: { score: 90 },
    })
    expect(rustDup.frames[1]!.html).toBe(
      '<a data-doop-action="navigate:dup-3"></a><b data-doop-action="navigate:<frame-1>"></b>',
    )
    expect(rustDup.frames.every((frame) => frame.createdAt > 3000 && frame.updatedAt > 3000)).toBe(true)

    // db: fresh copied rows, asset refs, remapped composition and guides
    const rustFrames = rustDb.frames as Row[]
    const rustRaw = jsonOf(rustAnswers[1]!) as DupAnswer
    const rustPageId = rustRaw.page.id
    const rustNewIds = new Set([rustRaw.page.id, ...rustRaw.frames.map((frame) => frame.id)])
    const copied = rustFrames.filter((row) => !['dup-1', 'dup-2', 'dup-null', 'dup-3'].includes(String(row.id)))
    expect(copied).toHaveLength(2)
    for (const row of copied) {
      expect(row).toMatchObject({
        canvas_id: DUP,
        page_id: rustPageId,
        updated_by: 'Owner Design',
        approval: null,
        lint: null,
        checks: null,
      })
      expect(rustNewIds.has(String(row.id))).toBe(true)
    }
    expect(rustDb.refs).toContainEqual({ asset_id: 'dup-asset', frame_id: rustRaw.frames[0]!.id })
    const comps = rustDb.compositions as Row[]
    expect(comps).toHaveLength(2)
    const copiedComp = comps.find((row) => row.page_id === rustPageId)!
    expect(copiedComp).toMatchObject({
      canvas_id: DUP,
      duration: 2,
      fps: 24,
      width: 800,
      height: 600,
      poster_time: 0.5,
      revision: 3,
      updated_by: 'Owner Design',
    })
    expect(JSON.parse(String(copiedComp.tracks))).toEqual([
      {
        id: 'track-1',
        kind: 'clip',
        frameId: rustRaw.frames[0]!.id,
        clips: [
          { id: 'clip-1', source: { type: 'frame', frameId: rustRaw.frames[1]!.id }, start: 0, duration: 1 },
          { id: 'clip-2', source: { type: 'frame', frameId: 'dup-3' }, start: 1, duration: 1 },
        ],
      },
      { id: 'track-2', kind: 'audio', clips: [] },
    ])
    const guides = JSON.parse(String((rustDb.canvases as Row[])[0]!.guides)) as Row[]
    expect(guides).toHaveLength(5)
    const copiedGuides = guides.filter((guide) => guide.id !== 'dg1' && guide.id !== 'dg2' && guide.id !== 'dg3')
    expect(copiedGuides).toHaveLength(2)
    expect(copiedGuides.map((guide) => [guide.pageId, guide.axis, guide.at])).toEqual([
      [rustPageId, 'v', 12.5],
      [rustPageId, 'h', 99],
    ])
    const nodeRaw = jsonOf(nodeAnswers[1]!) as DupAnswer
    const rawIds = (raw: DupAnswer) => [raw.page.id, ...raw.frames.map((frame) => frame.id)]
    const manual = normalizeDb(rustDb, rawIds(rustRaw))
    const manualNode = normalizeDb(nodeDb, rawIds(nodeRaw))
    // guide ids are random too: compare them by count and position, not id
    const stripGuideIds = (state: ReturnType<typeof normalizeDb>) => ({
      ...state,
      canvases: state.canvases.map((row) => ({ ...row, guides: row.guides === null ? null : '<guides>' })),
      guides: state.guides.map((value) =>
        JSON.stringify(
          JSON.parse(String(value)).map((guide: Row) => ({
            ...guide,
            id: String(guide.id).length === 10 ? '<new>' : guide.id,
          })),
        ),
      ),
      compositions: state.compositions
        .map((row) => ({
          ...row,
          id: row.id === 'dup-comp' ? 'dup-comp' : '<new>',
        }))
        .sort((a, b) => String((a as Row).page_id).localeCompare(String((b as Row).page_id))),
      refs: [...state.refs].sort((a, b) => String(a.frame_id).localeCompare(String(b.frame_id))),
    })
    expect(stripGuideIds(manual)).toEqual(stripGuideIds(manualNode))
    const after = jsonOf(rustAnswers[2]!) as { frames: { id: string; pageId: string }[] }
    expect(after.frames).toHaveLength(5)
    expect(after.frames.filter((frame) => frame.pageId === rustPageId)).toHaveLength(2)

    const limit = async (port: number) =>
      call(port, 'POST', `/api/canvases/${DUP_LIMIT}/pages/${DUP_LIMIT}:p1/duplicate`, owner.header(), {})
    const [nodeLimit, rustLimit] = [await limit(node.port), await limit(rust.port)]
    expectErrorParity(nodeLimit, rustLimit, 'page limit')
    expect(jsonOf(rustLimit)).toEqual({ error: 'A canvas holds at most 100 pages.' })
    await drain()
    const gcap = async (port: number) =>
      call(port, 'POST', `/api/canvases/${DUP_GCAP}/pages/${DUP_GCAP}:p1/duplicate`, owner.header(), {})
    const nodeGcap = await gcap(node.port)
    await drain()
    await resetCanvas(DUP_GCAP)
    const rustGcap = await gcap(rust.port)
    expectErrorParity(nodeGcap, rustGcap, 'guide limit')
    expect(jsonOf(rustGcap)).toEqual({ error: 'A canvas holds at most 500 guides.' })
  })

  it('refuses unauthenticated, private and view-only callers as Node', async () => {
    const impersonated = await boss.post('/api/auth/admin/impersonate-user', { userId: ownerId })
    expect(impersonated.status).toBe(200)
    const viewAs = boss.header()
    const requests = [
      ['GET', `/api/canvases/${TOKENS_READ}/tokens?format=css`, undefined, undefined],
      ['GET', `/api/canvases/${PRIVATE}/tokens`, undefined, viewer.header()],
      ['PUT', `/api/canvases/${PRIVATE}/pages`, {}, viewer.header()],
      ['PUT', `/api/canvases/${PRIVATE}/token-themes`, { themes: [] }, viewer.header()],
      ['GET', `/api/canvases/missing/tokens`, undefined, owner.header()],
      ['PUT', '/api/canvases/missing/pages', {}, owner.header()],
      ['POST', '/api/canvases/missing/tokens', {}, owner.header()],
      ['PUT', `/api/canvases/${LINK_VIEW}/pages/${LINK_VIEW}:p1/background`, { color: '#fff' }, viewer.header()],
      ['PUT', `/api/canvases/${LINK_VIEW}/guides/g1`, { axis: 'v', at: 1, pageId: `${LINK_VIEW}:p1` }, viewer.header()],
      ['DELETE', `/api/canvases/${LINK_VIEW}/tokens/--x`, undefined, viewer.header()],
      ['POST', `/api/canvases/${LINK_VIEW}/pages/${LINK_VIEW}:p1/duplicate`, {}, viewer.header()],
      ['PUT', `/api/canvases/${TOKENS_READ}/pages`, { pages: [] }, undefined],
      ['PUT', `/api/canvases/${TOKENS_READ}/pages`, { pages: [] }, viewAs],
    ] as const
    for (const [method, url, body, cookie] of requests) {
      const [fromNode, fromRust] = [
        await call(node.port, method, url, cookie, body),
        await call(rust.port, method, url, cookie, body),
      ]
      expectErrorParity(fromNode, fromRust, `${method} ${url}`)
    }
    const allowed = [
      ['GET', `/api/canvases/${LINK_VIEW}/tokens?format=css`, viewer.header()],
      ['GET', `/api/canvases/${TOKENS_READ}/tokens`, viewAs],
    ] as const
    for (const [method, url, cookie] of allowed) {
      const [fromNode, fromRust] = [
        await call(node.port, method, url, cookie),
        await call(rust.port, method, url, cookie),
      ]
      expectErrorParity(fromNode, fromRust, `${method} ${url}`)
    }
    // a view-only link may be read as tokens but not edited
    const linkTokens = await call(rust.port, 'GET', `/api/canvases/${LINK_VIEW}/tokens`, viewer.header())
    expect(linkTokens.status).toBe(200)
    expect(jsonOf(linkTokens)).toEqual([])
  })

  it('reads request bodies with Express json rules and accepts URL variants', async () => {
    const privateMissing = 'design-missing-canvas'
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(
        await rawCall(port, 'PUT', `/api/canvases/${PAGES2}/pages`, owner.header(), '{"pages":[]}', 'text/plain'),
      )
      answers.push(await rawCall(port, 'PUT', `/api/canvases/${PAGES2}/pages`, owner.header(), '{"pages":[]}'))
      answers.push(await rawCall(port, 'PUT', `/api/canvases/${PAGES2}/pages`, owner.header(), '3', 'application/json'))
      answers.push(
        await rawCall(port, 'PUT', `/api/canvases/${PAGES2}/pages`, owner.header(), '{"pages":', 'application/json'),
      )
      answers.push(await call(port, 'GET', `/API/Canvases/${TOKENS_READ}/TOKENS/?format=md`, owner.header()))
      answers.push(
        await call(port, 'PUT', `/API/Canvases/${GUIDES}/Guides/%67-upper/`, owner.header(), {
          axis: 'v',
          at: 5,
          pageId: `${GUIDES}:p1`,
        }),
      )
      answers.push(await call(port, 'DELETE', `/API/canvases/${GUIDES}/GUIDES/g-upper/`, owner.header()))
      answers.push(await call(port, 'GET', `/api/canvases/${privateMissing}/tokens`, owner.header()))
      return answers
    }
    const nodeAnswers = await script(node.port)
    await drain()
    await resetCanvas(GUIDES)
    const rustAnswers = await script(rust.port)
    for (let i = 0; i < nodeAnswers.length; i++) {
      const label = `answer ${i}`
      expect(writtenBy(rustAnswers[i]!), label).toBe('rust')
      expect(rustAnswers[i]!.status, label).toBe(nodeAnswers[i]!.status)
      if (i === 2 || i === 3) {
        // Express' error handler answers a refused JSON body with its own page
        expect(jsonOf(rustAnswers[i]!)).toEqual({ error: 'invalid JSON' })
      } else {
        expectErrorParity(nodeAnswers[i]!, rustAnswers[i]!, label)
      }
    }
    expect(nodeAnswers.map((a) => a.status)).toEqual([400, 400, 400, 400, 200, 200, 200, 404])
    expect(rustAnswers.map((a) => a.status)).toEqual([400, 400, 400, 400, 200, 200, 200, 404])
  })

  it('sends room messages once with the right actor through Node rooms', async () => {
    const join = async (canvas: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ws`, {
        headers: { Cookie: owner.header() },
        maxPayload: 1e8,
      })
      const messages: RoomMessage[] = []
      ws.on('message', (data) => messages.push(JSON.parse(String(data)) as RoomMessage))
      ws.on('error', () => {})
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('room did not open')), 8000)
        ws.on('open', () => {
          clearTimeout(timer)
          resolve()
        })
      })
      ws.send(JSON.stringify({ type: 'join', canvasId: canvas, clientId: 'design-room-test' }))
      await until(() => messages.some((message) => message.type === 'init'), 'init')
      return { ws, messages }
    }
    const run = async (port: number) => {
      const answers: Answer[] = []
      answers.push(
        await call(port, 'PUT', `/api/canvases/${ROOM}/pages/${ROOM}:p1/background`, owner.header(), {
          color: '#010203',
          actor: { clientId: 'tab-bg' },
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${ROOM}/guides/new-guide`, owner.header(), {
          axis: 'v',
          at: 42,
          pageId: `${ROOM}:p1`,
          actor: { clientId: 'tab-guide' },
        }),
      )
      answers.push(
        await call(port, 'POST', `/api/canvases/${ROOM}/tokens`, owner.header(), {
          name: '--color-new',
          type: 'color',
          value: '#abcdef',
          actor: { clientId: 'tab-token' },
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${ROOM}/tokens/--color-ink`, owner.header(), {
          value: '#222222',
          actor: { clientId: 'tab-rename' },
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${ROOM}/tokens/--color-ink`, owner.header(), {
          newName: '--color-heading',
          actor: { clientId: 'tab-renamed' },
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${ROOM}/token-themes`, owner.header(), {
          themes: ['night', 'dark'],
          renames: [{ from: 'dark', to: 'night' }],
          actor: { clientId: 'tab-themes' },
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${ROOM}/pages`, owner.header(), {
          pages: [
            { id: `${ROOM}:p1`, name: 'One' },
            { id: `${ROOM}:p2`, name: 'Two' },
            { id: `${ROOM}:p3`, name: 'Three' },
          ],
          expectedPages: [
            { id: `${ROOM}:p1`, name: 'One' },
            { id: `${ROOM}:p2`, name: 'Two' },
            { id: `${ROOM}:p3`, name: 'Three' },
            { id: `${ROOM}:p4`, name: 'Four' },
          ],
          actor: { clientId: 'tab-drop' },
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${ROOM}/pages`, owner.header(), {
          pages: [
            { id: `${ROOM}:p1`, name: 'One' },
            { id: `${ROOM}:p3`, name: 'Three' },
          ],
          expectedPages: [
            { id: `${ROOM}:p1`, name: 'One' },
            { id: `${ROOM}:p2`, name: 'Two' },
            { id: `${ROOM}:p3`, name: 'Three' },
          ],
          actor: { clientId: 'tab-pages' },
        }),
      )
      answers.push(
        await call(port, 'POST', `/api/canvases/${ROOM}/pages/${ROOM}:p2/duplicate`, owner.header(), {
          actor: { clientId: 'tab-dup' },
        }),
      )
      answers.push(
        await call(port, 'DELETE', `/api/canvases/${ROOM}/guides/new-guide`, owner.header(), {
          actor: { clientId: 'tab-del' },
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${ROOM}/token-themes`, owner.header(), {
          themes: ['night', 'dark'],
          actor: { clientId: 'tab-noop' },
        }),
      )
      answers.push(
        await call(port, 'DELETE', `/api/canvases/${ROOM}/tokens/--color-temp`, owner.header(), {
          actor: { clientId: 'tab-delete' },
        }),
      )
      return answers
    }
    const ours = new Set(['canvas:pages', 'guide', 'tokens', 'composition', 'frame:updated', 'frame:created'])
    const waiter = async (messages: RoomMessage[], before: number) => {
      await until(
        () =>
          messages.slice(before).filter((message) => message.type !== 'init' && ours.has(message.type)).length >= 20,
        '20 room messages',
      )
    }
    const nodeRoom = await join(ROOM)
    const nodeBefore = nodeRoom.messages.length
    const nodeAnswers = await run(node.port)
    await waiter(nodeRoom.messages, nodeBefore)
    await nap(300)
    const nodeMessages = nodeRoom.messages.slice(nodeBefore).filter((message) => message.type !== 'init')
    nodeRoom.ws.close()
    await drain()
    await resetCanvas(ROOM)
    const rustRoom = await join(ROOM)
    const rustBefore = rustRoom.messages.length
    const rustAnswers = await run(rust.port)
    await waiter(rustRoom.messages, rustBefore)
    await nap(400)
    const rustMessages = rustRoom.messages.slice(rustBefore).filter((message) => message.type !== 'init')
    rustRoom.ws.close()

    expect(nodeAnswers.slice(0, 7).map((a) => a.status)).toEqual([200, 200, 200, 200, 200, 200, 200])
    expect(rustAnswers.slice(0, 7).map((a) => a.status)).toEqual([200, 200, 200, 200, 200, 200, 200])
    // dropping p2 is refused (it holds a frame), both sides alike
    expectErrorParity(nodeAnswers[7]!, rustAnswers[7]!, 'drop page')
    expect(rustAnswers[7]!.status).toBe(400)
    expect(jsonOf(rustAnswers[7]!)).toEqual({ error: 'Move the frames to another page before deleting this page.' })
    expect(writtenBy(rustAnswers[8]!)).toBe('rust')
    expect(rustAnswers[8]!.status).toBe(200)
    expect(writtenBy(rustAnswers[10]!)).toBe('rust')
    expect(rustAnswers[10]!.status).toBe(200)

    const types = (messages: RoomMessage[]) => messages.map((message) => message.type)
    // Node's own room may also carry internal write echoes; keep our mutation kinds
    const nodeOurs = nodeMessages.filter((message) => ours.has(message.type))
    const rustOurs = rustMessages.filter((message) => ours.has(message.type))
    expect(types(rustOurs)).toEqual(types(nodeOurs))
    for (const message of rustOurs) {
      const actor = (message as { actor?: Record<string, unknown> }).actor
      expect(actor).toMatchObject({ name: 'Owner Design', kind: 'user', color: colorFor('Owner Design') })
      expect(typeof actor?.clientId).toBe('string')
    }
    const byClient = (messages: RoomMessage[], type: string, clientId: string) =>
      messages.filter(
        (message) =>
          message.type === type && (message as { actor?: { clientId?: string } }).actor?.clientId === clientId,
      )
    expect(byClient(rustOurs, 'canvas:pages', 'tab-bg')).toHaveLength(1)
    expect(byClient(rustOurs, 'guide', 'tab-guide')).toHaveLength(1)
    expect(byClient(rustOurs, 'guide', 'tab-del')).toHaveLength(1)
    expect((byClient(rustOurs, 'guide', 'tab-del')[0] as unknown as { guide: unknown }).guide).toBeNull()
    expect(byClient(rustOurs, 'tokens', 'tab-token')).toHaveLength(1)
    expect(byClient(rustOurs, 'tokens', 'tab-rename')).toHaveLength(1)
    expect(byClient(rustOurs, 'tokens', 'tab-renamed')).toHaveLength(1)
    expect(byClient(rustOurs, 'tokens', 'tab-themes')).toHaveLength(1)
    expect(byClient(rustOurs, 'tokens', 'tab-dup')).toHaveLength(0)
    const dupPages = byClient(rustOurs, 'canvas:pages', 'tab-dup')
    expect(dupPages).toHaveLength(1)
    const dupFrames = byClient(rustOurs, 'frame:created', 'tab-dup')
    expect(dupFrames).toHaveLength(1)
    // frame restyles: create token + rename value + rename token + theme rename, once each
    expect(byClient(rustOurs, 'frame:updated', 'tab-token')).toHaveLength(1)
    expect(byClient(rustOurs, 'frame:updated', 'tab-rename')).toHaveLength(1)
    expect(byClient(rustOurs, 'frame:updated', 'tab-renamed')).toHaveLength(1)
    expect(byClient(rustOurs, 'frame:updated', 'tab-themes')).toHaveLength(2)
    expect(byClient(rustOurs, 'frame:updated', 'tab-delete')).toHaveLength(1)
    expect(byClient(rustOurs, 'tokens', 'tab-delete')).toHaveLength(1)
    const deletedTokens = byClient(rustOurs, 'tokens', 'tab-delete')[0] as unknown as {
      tokens: { name: string }[]
    }
    expect(deletedTokens.tokens.map((token) => token.name)).not.toContain('--color-temp')
    const deletedFrame = byClient(rustOurs, 'frame:updated', 'tab-delete')[0] as unknown as {
      frame: { id: string; html: string }
    }
    expect(deletedFrame.frame.id).toBe('room-1')
    expect(deletedFrame.frame.html).not.toContain('--color-temp:')
    const nodeFrame = byClient(nodeOurs, 'frame:updated', 'tab-delete')[0] as unknown as typeof deletedFrame
    expect(deletedFrame.frame.html).toBe(nodeFrame.frame.html)
    const tokenMessage = byClient(rustOurs, 'tokens', 'tab-themes')[0] as unknown as {
      themes: string[]
      tokens: { name: string; themes?: Record<string, string> }[]
    }
    expect(tokenMessage.themes).toEqual(['night', 'dark'])
    expect(tokenMessage.tokens.find((token) => token.name === '--color-heading')?.themes).toEqual({
      night: '#eeeeee',
    })
    const frameMessage = byClient(rustOurs, 'frame:updated', 'tab-themes')[0] as unknown as {
      frame: { id: string; html: string }
    }
    expect(frameMessage.frame.id).toBe('room-1')
    expect(frameMessage.frame.html).toContain('data-doop-theme="night"')
    expect(frameMessage.frame.html).toContain('--color-heading:#222222')
    // every message reached the room exactly once
    expect(rustOurs).toHaveLength(20)
    expect(types(rustOurs).filter((type) => type === 'canvas:pages')).toHaveLength(3)
    expect(types(rustOurs).filter((type) => type === 'tokens')).toHaveLength(5)
    expect(types(rustOurs).filter((type) => type === 'guide')).toHaveLength(4)
    expect(types(rustOurs).filter((type) => type === 'composition')).toHaveLength(1)
    const compositionMessage = byClient(rustOurs, 'composition', 'tab-drop')[0] as unknown as {
      pageId: string
      composition: unknown
    }
    expect(compositionMessage).toEqual({
      type: 'composition',
      pageId: `${ROOM}:p4`,
      composition: null,
      actor: { name: 'Owner Design', kind: 'user', color: colorFor('Owner Design'), clientId: 'tab-drop' },
    })
    // the no-op theme save sent nothing
    expect(byClient(rustOurs, 'tokens', 'tab-noop')).toHaveLength(0)
    expect(byClient(rustOurs, 'frame:updated', 'tab-noop')).toHaveLength(0)
  })

  it('loads and restyles canvases whose library has CJK and emoji font names as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(await call(port, 'GET', `/api/canvases/${FONT_UNICODE}`, fontOwner.header()))
      answers.push(await call(port, 'GET', `/api/canvases/${FONT_UNICODE}/tokens`, fontOwner.header()))
      answers.push(await call(port, 'PATCH', '/api/frames/fu-1', fontOwner.header(), { name: 'Renommée 源' }))
      answers.push(
        await call(port, 'PUT', `/api/canvases/${FONT_UNICODE}/guides/fu-guide`, fontOwner.header(), {
          axis: 'v',
          at: 12.5,
          pageId: `${FONT_UNICODE}:p1`,
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${FONT_UNICODE}/tokens/--color-ink`, fontOwner.header(), {
          value: '#222222',
        }),
      )
      answers.push(await call(port, 'GET', `/api/canvases/${FONT_UNICODE}`, fontOwner.header()))
      return answers
    }
    const { nodeAnswers, rustAnswers, nodeDb, rustDb } = await scenario(FONT_UNICODE, script)
    for (let i = 0; i < nodeAnswers.length; i++) {
      expect(writtenBy(rustAnswers[i]!), `answer ${i}`).toBe('rust')
      expect(rustAnswers[i]!.status, `answer ${i}`).toBe(200)
      expect(rustAnswers[i]!.status, `answer ${i}`).toBe(nodeAnswers[i]!.status)
      const label = `answer ${i}: ${textOf(rustAnswers[i]!).slice(0, 200)}`
      expectJsonParity(nodeAnswers[i]!, rustAnswers[i]!, label)
    }
    const rows = rowsMasked(rustDb.frames as Row[])
    expect(rows).toEqual(rowsMasked(nodeDb.frames as Row[]))
    const frame = (rustDb.frames as Row[]).find((row) => row.id === 'fu-1')!
    const html = String(frame.html)
    expect(html).toContain('@font-face{font-family:"Noto Emoji 😀"')
    expect(html).toContain('@font-face{font-family:"源ノ角ゴシック"')
    expect(html).toContain(`${node.base}/a/fontcjk.woff2`)
    expect(html.indexOf('"Noto Emoji 😀"')).toBeLessThan(html.indexOf('"源ノ角ゴシック"'))
    expect(html).not.toContain('"Open Sans"')
    expect(rowsMasked(rustDb.canvases as Row[])).toEqual(rowsMasked(nodeDb.canvases as Row[]))
  })

  it('orders font faces with spaces before punctuation and accents matching like Node', async () => {
    const orderScript = async (port: number) => [
      await call(port, 'PUT', `/api/canvases/${FONT_ORDER}/tokens/--color-ink`, fontOwner.header(), {
        value: '#333333',
      }),
      await call(port, 'GET', `/api/canvases/${FONT_ORDER}`, fontOwner.header()),
    ]
    const ordered = await scenario(FONT_ORDER, orderScript)
    for (let i = 0; i < ordered.nodeAnswers.length; i++) {
      expect(writtenBy(ordered.rustAnswers[i]!), `order answer ${i}`).toBe('rust')
      expectJsonParity(ordered.nodeAnswers[i]!, ordered.rustAnswers[i]!, `order answer ${i}`)
    }
    expect(rowsMasked(ordered.rustDb.frames as Row[])).toEqual(rowsMasked(ordered.nodeDb.frames as Row[]))
    const orderHtml = String((ordered.rustDb.frames as Row[]).find((row) => row.id === 'fo-1')!.html)
    const faces = ['Open Sans', 'Open_Face', 'Open-Face', 'OpenDyslexic']
    const positions = faces.map((family) => orderHtml.indexOf(`font-family:"${family}"`))
    for (const position of positions) expect(position).toBeGreaterThan(-1)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)

    const accentScript = async (port: number) => [
      await call(port, 'PUT', `/api/canvases/${FONT_ACCENT}/tokens/--color-ink`, accentOwner.header(), {
        value: '#444444',
      }),
      await call(port, 'GET', `/api/canvases/${FONT_ACCENT}`, accentOwner.header()),
    ]
    const accented = await scenario(FONT_ACCENT, accentScript)
    for (let i = 0; i < accented.nodeAnswers.length; i++) {
      expect(writtenBy(accented.rustAnswers[i]!), `accent answer ${i}`).toBe('rust')
      expectJsonParity(accented.nodeAnswers[i]!, accented.rustAnswers[i]!, `accent answer ${i}`)
    }
    expect(rowsMasked(accented.rustDb.frames as Row[])).toEqual(rowsMasked(accented.nodeDb.frames as Row[]))
    const accentHtml = String((accented.rustDb.frames as Row[]).find((row) => row.id === 'fa-1')!.html)
    expect(accentHtml).toContain('@font-face{font-family:"École"')
    expect(accentHtml).toContain(`${node.base}/a/fontecole.woff2`)
  })

  it('drops the stored thumbnails of restyled frames through Node, keeping untouched previews', async () => {
    const thumbDir = path.join(node.dataDir, 'data', 'assets', 'thumb')
    mkdirSync(thumbDir, { recursive: true })
    const restyledThumb = path.join(thumbDir, 'thumb-1.jpg')
    const untouchedThumb = path.join(thumbDir, 'thumb-2.jpg')
    writeFileSync(restyledThumb, 'stale preview')
    writeFileSync(untouchedThumb, 'fresh preview')
    const answer = await call(rust.port, 'PUT', `/api/canvases/${THUMB}/tokens/--color-ink`, owner.header(), {
      value: '#454545',
    })
    expect(answer.status).toBe(200)
    expect(writtenBy(answer)).toBe('rust')
    await until(() => !existsSync(restyledThumb), 'the restyled frame preview dropped', 5000)
    expect(existsSync(untouchedThumb)).toBe(true)
    const stored = await q(`select html from frames where id = 'thumb-1'`)
    expect(String(stored[0]?.html)).toContain('--color-ink:#454545')
    writeFileSync(restyledThumb, 'stale preview')
    const removed = await call(rust.port, 'DELETE', `/api/canvases/${THUMB}/tokens/--color-ink`, owner.header())
    expect(removed.status).toBe(200)
    expect(writtenBy(removed)).toBe('rust')
    await until(() => !existsSync(restyledThumb), 'the restyled frame preview dropped after token deletion', 5000)
    expect(existsSync(untouchedThumb)).toBe(true)
    const deleted = await q(`select html from frames where id = 'thumb-1'`)
    expect(String(deleted[0]?.html)).not.toContain('--color-ink:')
  })

  it('does not wait on a silent Node for thumbnails, and keeps reading the canvas fast', async () => {
    const hanging: ServerResponse[] = []
    const fake = createServer((req, res) => {
      if (req.url === '/internal/thumbs/invalidate') {
        req.resume()
        hanging.push(res)
        return
      }
      if (req.url === '/internal/canvas-owner/events') {
        req.resume()
        req.on('end', () => {
          res.statusCode = 204
          res.end()
        })
        return
      }
      req.resume()
      req.on('end', () => {
        res.statusCode = 500
        res.end()
      })
    })
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
    const fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`
    const isolated = await startRust(binary!, { env: ownerEnv({ NODE_SERVER_URL: fakeUrl }) })
    try {
      const warm = await call(isolated.port, 'GET', `/api/canvases/${MUTE}/tokens`, owner.header())
      expect(warm.status).toBe(200)
      const started = Date.now()
      const edit = await call(isolated.port, 'PUT', `/api/canvases/${MUTE}/tokens/--color-ink`, owner.header(), {
        value: '#565656',
      })
      const elapsed = Date.now() - started
      expect(edit.status).toBe(200)
      expect(writtenBy(edit)).toBe('rust')
      expect(elapsed).toBeLessThan(1000)
      await until(() => hanging.length === 1, 'the silent thumbnail call', 5000)
      const readStart = Date.now()
      const read = await call(isolated.port, 'GET', `/api/canvases/${MUTE}/tokens`, owner.header())
      const readElapsed = Date.now() - readStart
      expect(read.status).toBe(200)
      expect(readElapsed).toBeLessThan(1000)
      expect((jsonOf(read) as unknown as { name: string; value: string }[])[0]?.value).toBe('#565656')
    } finally {
      isolated.child.kill()
      for (const res of hanging) res.destroy()
      fake.closeAllConnections()
      fake.close()
    }
  })

  it('keeps Node memory on pages, guides and tokens after each Rust design edit', async () => {
    const created = await call(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Sync memory' })
    expect(created.status).toBe(200)
    const canvas = jsonOf(created) as { id: string; pages: { id: string; name: string }[] }
    const id = canvas.id
    const pageId = canvas.pages[0]!.id
    expect((await call(rust.port, 'GET', `/api/canvases/${id}`, owner.header())).status).toBe(200)

    type NodeCanvas = {
      pages: { id: string; name: string; background?: string }[]
      guides?: { id: string; pageId: string; axis: string; at: number }[]
      tokens?: { name: string; type: string; value: string; themes?: Record<string, string> }[]
      tokenThemes?: string[]
      updatedAt: number
    }
    const nodeCanvas = async () => {
      const answer = await call(node.port, 'GET', `/api/canvases/${id}`, owner.header())
      expect(answer.status).toBe(200)
      return jsonOf(answer) as NodeCanvas
    }
    const dbRaw = async () => {
      const rows = await q(
        `select pages::text as pages, guides::text as guides, token_themes::text as token_themes, updated_at
         from canvases where id = $1`,
        [id],
      )
      return rows[0]!
    }
    const dbUpdated = async () => Number((await dbRaw()).updated_at)

    // Page edit: Node follows pages and updatedAt, without touching the rest.
    expect(
      (
        await call(rust.port, 'PUT', `/api/canvases/${id}/pages/${pageId}/background`, owner.header(), {
          color: '#112233',
        })
      ).status,
    ).toBe(200)
    let onNode = await nodeCanvas()
    expect(onNode.pages).toEqual([{ id: pageId, name: onNode.pages[0]!.name, background: '#112233' }])
    expect(onNode.updatedAt).toBe(await dbUpdated())
    expect(onNode.guides).toBeUndefined()
    expect(onNode.tokens ?? []).toEqual([])

    // Guide edit: Node follows guides only; updatedAt stays put like Node.
    const afterPageUpdatedAt = onNode.updatedAt
    expect(
      (await call(rust.port, 'PUT', `/api/canvases/${id}/guides/sg-1`, owner.header(), { axis: 'v', at: 10, pageId }))
        .status,
    ).toBe(200)
    onNode = await nodeCanvas()
    expect(onNode.guides).toEqual([{ id: 'sg-1', pageId, axis: 'v', at: 10 }])
    expect(onNode.pages[0]?.background).toBe('#112233')
    expect(onNode.updatedAt).toBe(afterPageUpdatedAt)
    expect(onNode.tokens ?? []).toEqual([])

    // Token edits: Node follows tokens and token themes, keeping pages and guides.
    expect(
      (
        await call(rust.port, 'POST', `/api/canvases/${id}/tokens`, owner.header(), {
          name: '--sync-color',
          type: 'color',
          value: '#abcdef',
        })
      ).status,
    ).toBe(200)
    onNode = await nodeCanvas()
    expect(onNode.tokens).toEqual([expect.objectContaining({ name: '--sync-color', type: 'color', value: '#abcdef' })])
    expect(onNode.updatedAt).toBe(await dbUpdated())
    expect(onNode.guides).toEqual([{ id: 'sg-1', pageId, axis: 'v', at: 10 }])
    expect(onNode.pages[0]?.background).toBe('#112233')

    expect(
      (await call(rust.port, 'PUT', `/api/canvases/${id}/token-themes`, owner.header(), { themes: ['light', 'dark'] }))
        .status,
    ).toBe(200)
    onNode = await nodeCanvas()
    expect(onNode.tokenThemes).toEqual(['light', 'dark'])
    expect(onNode.tokens).toHaveLength(1)
    expect(onNode.updatedAt).toBe(await dbUpdated())

    // Deleting the only guide leaves an empty guide list on both sides, as
    // Node's own deleteGuide does.
    expect((await call(rust.port, 'DELETE', `/api/canvases/${id}/guides/sg-1`, owner.header())).status).toBe(200)
    onNode = await nodeCanvas()
    expect(onNode.guides).toEqual([])
    const rustCanvas = jsonOf(await call(rust.port, 'GET', `/api/canvases/${id}`, owner.header())) as NodeCanvas
    expect(rustCanvas.guides).toEqual([])
    expect(rustCanvas.pages).toEqual(onNode.pages)
    expect(rustCanvas.guides ?? []).toEqual(onNode.guides ?? [])
    expect(rustCanvas.tokenThemes).toEqual(onNode.tokenThemes)
    expect(onNode.tokens?.map(({ name, type, value }) => ({ name, type, value }))).toEqual([
      { name: '--sync-color', type: 'color', value: '#abcdef' },
    ])
  })

  it('keeps a Components page created by Node across Rust design edits', async () => {
    const created = await call(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Components memory' })
    expect(created.status).toBe(200)
    const canvas = jsonOf(created) as { id: string; pages: { id: string }[] }
    const id = canvas.id
    const firstPage = canvas.pages[0]!.id
    expect((await call(rust.port, 'GET', `/api/canvases/${id}`, owner.header())).status).toBe(200)

    const first = await call(rust.port, 'POST', `/api/canvases/${id}/components`, owner.header(), {
      name: 'Card',
      html: '<div class="card"><h2>Title</h2></div>',
      width: 320,
      height: 200,
    })
    expect(first.status).toBe(200)
    type NodeCanvas = { pages: { id: string; name: string }[]; frames: { id: string; pageId?: string }[] }
    const nodeCanvas = async () => {
      const answer = await call(node.port, 'GET', `/api/canvases/${id}`, owner.header())
      expect(answer.status).toBe(200)
      return jsonOf(answer) as NodeCanvas
    }
    const afterFirst = await nodeCanvas()
    const componentsPage = afterFirst.pages.find((page) => page.name === 'Components')
    expect(componentsPage).toBeTruthy()
    expect(afterFirst.frames.some((frame) => frame.pageId === componentsPage!.id)).toBe(true)

    expect(
      (
        await call(rust.port, 'PUT', `/api/canvases/${id}/guides/g1`, owner.header(), {
          axis: 'v',
          at: 5,
          pageId: firstPage,
        })
      ).status,
    ).toBe(200)
    const afterGuide = await nodeCanvas()
    expect(afterGuide.pages).toEqual(afterFirst.pages)
    expect(afterGuide.frames).toHaveLength(1)

    const second = await call(rust.port, 'POST', `/api/canvases/${id}/components`, owner.header(), {
      name: 'Button',
      html: '<button>Go</button>',
      width: 100,
      height: 40,
    })
    expect(second.status).toBe(200)
    await until(async () => {
      const frames = await q(`select id from frames where canvas_id = $1`, [id])
      const components = await q(`select id from components where canvas_id = $1`, [id])
      return frames.length === 2 && components.length === 2
    }, 'both component mains saved')
    const raw = await q(`select pages::text as pages from canvases where id = $1`, [id])
    const pages = JSON.parse(String(raw[0]?.pages)) as { id: string; name: string }[]
    expect(pages.filter((page) => page.name === 'Components')).toHaveLength(1)
    expect(pages.some((page) => page.id === componentsPage!.id)).toBe(true)
    const frames = await q(`select id, page_id from frames where canvas_id = $1`, [id])
    expect(frames).toHaveLength(2)
    for (const frame of frames) expect(pages.some((page) => page.id === frame.page_id)).toBe(true)
    const components = await q(`select id from components where canvas_id = $1`, [id])
    expect(components).toHaveLength(2)
  })

  it('reloads the owner canvas when Node added frames or pages after load', async () => {
    const created = await call(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Node frame reload' })
    expect(created.status).toBe(200)
    const canvas = jsonOf(created) as { id: string; pages: { id: string; name: string }[] }
    const id = canvas.id
    const page1 = canvas.pages[0]!.id
    expect(
      (
        await call(rust.port, 'PUT', `/api/canvases/${id}/pages`, owner.header(), {
          pages: [
            { id: page1, name: 'One' },
            { id: 'two', name: 'Two' },
          ],
          expectedPages: canvas.pages,
        })
      ).status,
    ).toBe(200)
    expect((await call(rust.port, 'GET', `/api/canvases/${id}`, owner.header())).status).toBe(200)
    const frame = await call(node.port, 'POST', `/api/canvases/${id}/frames`, owner.header(), {
      name: 'Node frame',
      pageId: 'two',
      x: 0,
      y: 0,
      width: 640,
      height: 480,
      html: '<p>from node</p>',
    })
    expect(frame.status).toBe(200)
    const drop = await call(rust.port, 'PUT', `/api/canvases/${id}/pages`, owner.header(), {
      pages: [{ id: page1, name: 'One' }],
      expectedPages: [
        { id: page1, name: 'One' },
        { id: 'two', name: 'Two' },
      ],
    })
    expect(drop.status).toBe(400)
    expect(jsonOf(drop)).toEqual({ error: 'Move the frames to another page before deleting this page.' })
    const kept = JSON.parse(
      String((await q(`select pages::text as pages from canvases where id = $1`, [id]))[0]?.pages),
    )
    expect(kept.map((page: { id: string }) => page.id)).toEqual([page1, 'two'])
    const duplicate = await call(rust.port, 'POST', `/api/canvases/${id}/pages/two/duplicate`, owner.header(), {})
    expect(duplicate.status).toBe(200)
    const frames = await q(`select id, page_id, html from frames where canvas_id = $1`, [id])
    expect(frames).toHaveLength(2)
    const copied = frames.find((row) => row.page_id !== 'two')!
    expect(String(copied.html)).toBe('<p>from node</p>')
  })

  it('sees Node-written page backgrounds and tokens before a Rust design edit', async () => {
    const created = await call(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Node writes' })
    expect(created.status).toBe(200)
    const canvas = jsonOf(created) as { id: string; pages: { id: string; name: string }[] }
    const id = canvas.id
    const page1 = canvas.pages[0]!.id
    expect(
      (
        await call(rust.port, 'PUT', `/api/canvases/${id}/pages`, owner.header(), {
          pages: [
            { id: page1, name: 'One' },
            { id: 'two', name: 'Two' },
          ],
          expectedPages: canvas.pages,
        })
      ).status,
    ).toBe(200)
    expect((await call(rust.port, 'GET', `/api/canvases/${id}`, owner.header())).status).toBe(200)
    const createdFrame = await call(rust.port, 'POST', `/api/canvases/${id}/frames`, owner.header(), {
      name: 'Moving',
      pageId: page1,
      x: 0,
      y: 0,
      width: 320,
      height: 240,
      html: '<p>moving</p>',
    })
    expect(createdFrame.status).toBe(200)
    const frameId = (jsonOf(createdFrame) as { id: string }).id

    // Node writes a background on page Two after Rust loaded its state.
    const nodeBackground = await call(node.port, 'PUT', `/api/canvases/${id}/pages/two/background`, owner.header(), {
      color: '#abcdef',
    })
    expect(nodeBackground.status).toBe(200)
    await until(async () => {
      const rows = await q(`select pages::text as pages, updated_at from canvases where id = $1`, [id])
      return String(rows[0]?.pages).includes('#abcdef') && Number(rows[0]?.updated_at) > 200
    }, 'the Node background saved')
    // A Rust frame edit moves canvas.updated_at too and must not hide it.
    expect((await call(rust.port, 'PATCH', `/api/frames/${frameId}`, owner.header(), { x: 321 })).status).toBe(200)

    const rustBackground = await call(
      rust.port,
      'PUT',
      `/api/canvases/${id}/pages/${page1}/background`,
      owner.header(),
      { color: '#112233' },
    )
    expect(rustBackground.status).toBe(200)
    const readPages = async () => {
      const rows = await q(`select pages::text as pages from canvases where id = $1`, [id])
      return JSON.parse(String(rows[0]?.pages)) as { id: string; background?: string }[]
    }
    const pages = await readPages()
    expect(pages.find((page) => page.id === page1)?.background).toBe('#112233')
    expect(pages.find((page) => page.id === 'two')?.background).toBe('#abcdef')
    const nodeAfterBackground = jsonOf(await call(node.port, 'GET', `/api/canvases/${id}`, owner.header())) as {
      pages: { id: string; background?: string }[]
    }
    expect(nodeAfterBackground.pages.find((page) => page.id === page1)?.background).toBe('#112233')
    expect(nodeAfterBackground.pages.find((page) => page.id === 'two')?.background).toBe('#abcdef')

    // Node applies a token through token-sync/apply after Rust loaded.
    const repoToken = await call(node.port, 'POST', `/api/canvases/${id}/token-sync/apply`, owner.header(), {
      tokens: [{ name: '--repo', type: 'color', value: '#00aa00' }],
    })
    expect(repoToken.status).toBe(200)
    await until(async () => {
      const tokens = await q(`select name from design_tokens where canvas_id = $1 and name = '--repo'`, [id])
      const canvasRow = await q(`select updated_at from canvases where id = $1`, [id])
      const nodeCanvas = jsonOf(await call(node.port, 'GET', `/api/canvases/${id}`, owner.header())) as {
        updatedAt: number
      }
      return tokens.length === 1 && Number(canvasRow[0]?.updated_at) === nodeCanvas.updatedAt
    }, 'the Node token saved')
    expect((await call(rust.port, 'PATCH', `/api/frames/${frameId}`, owner.header(), { x: 322 })).status).toBe(200)

    const rustToken = await call(rust.port, 'POST', `/api/canvases/${id}/tokens`, owner.header(), {
      name: '--rust',
      type: 'color',
      value: '#0000ff',
    })
    expect(rustToken.status).toBe(200)
    const nodeAfterToken = jsonOf(await call(node.port, 'GET', `/api/canvases/${id}`, owner.header())) as {
      tokens?: { name: string }[]
    }
    expect(nodeAfterToken.tokens?.map((token) => token.name).sort()).toEqual(['--repo', '--rust'])
    const stored = await q(`select name from design_tokens where canvas_id = $1 order by name`, [id])
    expect(stored.map((row) => row.name)).toEqual(['--repo', '--rust'])
    const updateRepo = await call(
      rust.port,
      'PUT',
      `/api/canvases/${id}/tokens/${encodeURIComponent('--repo')}`,
      owner.header(),
      { value: '#00bb00' },
    )
    expect(updateRepo.status).toBe(200)
    expect((await q(`select value from design_tokens where canvas_id = $1 and name = '--repo'`, [id]))[0]?.value).toBe(
      '#00bb00',
    )
  })

  it('does not reload on frame and design edits without a Node write', async () => {
    const created = await call(rust.port, 'POST', '/api/canvases', owner.header(), { name: 'Frame pairs' })
    expect(created.status).toBe(200)
    const canvas = jsonOf(created) as { id: string; pages: { id: string; name: string }[] }
    const id = canvas.id
    const page1 = canvas.pages[0]!.id
    expect(
      (
        await call(rust.port, 'PUT', `/api/canvases/${id}/pages`, owner.header(), {
          pages: [
            { id: page1, name: 'One' },
            { id: 'two', name: 'Two' },
          ],
          expectedPages: canvas.pages,
        })
      ).status,
    ).toBe(200)
    const createdFrame = await call(rust.port, 'POST', `/api/canvases/${id}/frames`, owner.header(), {
      name: 'Steady',
      pageId: page1,
      x: 0,
      y: 0,
      width: 320,
      height: 240,
      html: '<p>steady</p>',
    })
    expect(createdFrame.status).toBe(200)
    const frameId = (jsonOf(createdFrame) as { id: string }).id
    const loads = async () =>
      Number(
        (
          jsonOf(
            await call(rust.port, 'GET', '/internal/canvas-owner/health', undefined, undefined, {
              'x-diazo-secret': secret,
            }),
          ) as { loads: number }
        ).loads,
      )
    const loaded = await loads()
    for (let i = 0; i < 5; i++) {
      expect((await call(rust.port, 'PATCH', `/api/frames/${frameId}`, owner.header(), { x: i })).status).toBe(200)
      expect(
        (
          await call(rust.port, 'PUT', `/api/canvases/${id}/pages/${page1}/background`, owner.header(), {
            color: i % 2 ? '#111111' : '#222222',
          })
        ).status,
      ).toBe(200)
    }
    expect(await loads()).toBe(loaded)
  })

  it('sees a frame added in the database when a stored page has no name', async () => {
    const id = 'design-page-noname'
    await q(
      `insert into canvases (id, name, pages, owner_id, created_at, updated_at)
       values ($1, $1, '[{"id":"a"},{"id":"b","name":"B"}]'::jsonb, $2, 100, 200)`,
      [id, ownerId],
    )
    await q(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       values ($1, $2, 'a', 'First', 0, 0, 10, 10, '<p>first</p>', 100, 150, 'Seed')`,
      [`${id}-f`, id],
    )
    const loads = async () =>
      Number(
        (
          jsonOf(
            await call(rust.port, 'GET', '/internal/canvas-owner/health', undefined, undefined, {
              'x-diazo-secret': secret,
            }),
          ) as { loads: number }
        ).loads,
      )
    const before = await loads()
    expect((await call(rust.port, 'GET', `/api/canvases/${id}/tokens`, owner.header())).status).toBe(200)
    const loaded = await loads()
    expect(loaded).toBe(before + 1)
    expect(
      (
        await call(rust.port, 'PUT', `/api/canvases/${id}/guides/steady`, owner.header(), {
          pageId: 'a',
          axis: 'v',
          at: 1,
        })
      ).status,
    ).toBe(200)
    expect(await loads()).toBe(loaded)
    await q(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       values ($1, $2, 'a', 'Added', 0, 0, 10, 10, '<p>added</p>', 100, 160, 'Node')`,
      [`${id}-n`, id],
    )
    const duplicate = await call(rust.port, 'POST', `/api/canvases/${id}/pages/a/duplicate`, owner.header(), {})
    expect(duplicate.status).toBe(200)
    const frames = await q(`select id, page_id, html from frames where canvas_id = $1`, [id])
    expect(frames).toHaveLength(4)
    const copied = frames.filter((row) => row.page_id !== 'a')
    expect(copied.map((row) => String(row.html)).sort()).toEqual(['<p>added</p>', '<p>first</p>'])
  })

  it('does not reload a canvas whose pages column is NULL on every edit', async () => {
    const id = 'design-null-pages'
    await q(
      `insert into canvases (id, name, pages, owner_id, created_at, updated_at)
       values ($1, $1, null, $2, 100, 200)`,
      [id, ownerId],
    )
    await q(
      `insert into design_tokens (canvas_id, name, type, value, themes, description, "order", updated_at, updated_by)
       values ($1, '--ink', 'color', '#111111', null, null, 1, 50, 'Seed')`,
      [id],
    )
    const loads = async () =>
      Number(
        (
          jsonOf(
            await call(rust.port, 'GET', '/internal/canvas-owner/health', undefined, undefined, {
              'x-diazo-secret': secret,
            }),
          ) as { loads: number }
        ).loads,
      )
    const before = await loads()
    expect((await call(rust.port, 'GET', `/api/canvases/${id}/tokens`, owner.header())).status).toBe(200)
    const loaded = await loads()
    expect(loaded).toBe(before + 1)
    expect(
      (
        await call(rust.port, 'PUT', `/api/canvases/${id}/tokens/${encodeURIComponent('--ink')}`, owner.header(), {
          value: '#222222',
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await call(rust.port, 'PUT', `/api/canvases/${id}/tokens/${encodeURIComponent('--ink')}`, owner.header(), {
          value: '#333333',
        })
      ).status,
    ).toBe(200)
    expect(await loads()).toBe(loaded)
    expect((await q(`select value from design_tokens where canvas_id = $1 and name = '--ink'`, [id]))[0]?.value).toBe(
      '#333333',
    )
  })

  it('sends design events through the ordered event queue with ids, retries and route fields only', async () => {
    const created = await call(node.port, 'POST', '/api/canvases', owner.header(), { name: 'Retry design' })
    expect(created.status).toBe(200)
    const canvas = jsonOf(created) as { id: string; pages: { id: string }[] }
    const id = canvas.id
    const pageId = canvas.pages[0]!.id
    const bodies: { id?: string; kind?: string; [key: string]: unknown }[] = []
    let failed = false
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const raw = Buffer.concat(chunks)
        const isEvents = req.method === 'POST' && req.url === '/internal/canvas-owner/events'
        let event: Record<string, unknown> | undefined
        if (isEvents) {
          try {
            event = JSON.parse(raw.toString()) as Record<string, unknown>
          } catch {
            event = undefined
          }
        }
        const outgoing = httpRequest(
          {
            host: '127.0.0.1',
            port: node.port,
            method: req.method,
            path: req.url,
            headers: { ...req.headers, host: `127.0.0.1:${node.port}` },
          },
          (answer) => {
            const parts: Buffer[] = []
            answer.on('data', (chunk: Buffer) => parts.push(chunk))
            answer.on('end', () => {
              if (isEvents && event?.kind === 'design') {
                bodies.push(event as { id?: string; kind?: string; [key: string]: unknown })
                if (!failed) {
                  failed = true
                  res.statusCode = 500
                  res.end('lost')
                  return
                }
              }
              res.statusCode = answer.statusCode ?? 502
              for (const [name, value] of Object.entries(answer.headers)) {
                if (value !== undefined) res.setHeader(name, value)
              }
              res.end(Buffer.concat(parts))
            })
          },
        )
        outgoing.on('error', () => {
          res.statusCode = 502
          res.end()
        })
        if (raw.length) outgoing.write(raw)
        outgoing.end()
      })
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`
    const isolated = await startRust(binary!, { env: ownerEnv({ NODE_SERVER_URL: proxyUrl }) })
    try {
      const guide = await call(isolated.port, 'PUT', `/api/canvases/${id}/guides/rg-1`, owner.header(), {
        axis: 'v',
        at: 7,
        pageId,
      })
      expect(guide.status).toBe(200)
      const designBodies = () => bodies.filter((body) => body.kind === 'design')
      expect(designBodies()).toHaveLength(2)
      expect(designBodies()[0]!.id).toEqual(designBodies()[1]!.id)
      expect(Object.keys(designBodies()[0]!).sort()).toEqual(['canvasId', 'guides', 'id', 'kind'])
      expect(designBodies()[0]!.guides).toEqual([{ id: 'rg-1', pageId, axis: 'v', at: 7 }])
      const onNode = jsonOf(await call(node.port, 'GET', `/api/canvases/${id}`, owner.header())) as {
        guides?: { id: string }[]
      }
      expect(onNode.guides).toEqual([expect.objectContaining({ id: 'rg-1' })])

      const background = await call(
        isolated.port,
        'PUT',
        `/api/canvases/${id}/pages/${pageId}/background`,
        owner.header(),
        { color: '#223344' },
      )
      expect(background.status).toBe(200)
      const pageEvent = designBodies().at(-1)!
      expect(Object.keys(pageEvent).sort()).toEqual(['canvasId', 'guides', 'id', 'kind', 'pages', 'updatedAt'])

      const token = await call(isolated.port, 'POST', `/api/canvases/${id}/tokens`, owner.header(), {
        name: '--retry-color',
        type: 'color',
        value: '#abcdef',
      })
      expect(token.status).toBe(200)
      const tokenEvent = designBodies().at(-1)!
      expect(Object.keys(tokenEvent).sort()).toEqual(['canvasId', 'id', 'kind', 'tokenThemes', 'tokens', 'updatedAt'])
    } finally {
      isolated.child.kill()
      proxy.closeAllConnections()
      proxy.close()
    }
  })

  it('answers design routes without reading Node memory when Node fails', async () => {
    const asked: string[] = []
    const fake = createServer((req, res) => {
      asked.push(`${req.method} ${req.url}`)
      req.resume()
      req.on('end', () => {
        res.statusCode = 500
        res.end()
      })
    })
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
    const fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`
    const isolated = await startRust(binary!, { env: ownerEnv({ NODE_SERVER_URL: fakeUrl }) })
    try {
      const guides = await call(
        isolated.port,
        'PUT',
        '/api/canvases/design-guides/guides/fake-node-guide',
        owner.header(),
        {
          axis: 'h',
          at: 3.5,
          pageId: 'design-guides:p1',
        },
      )
      expect(guides.status).toBe(200)
      expect(writtenBy(guides)).toBe('rust')
      const tokens = await call(isolated.port, 'GET', `/api/canvases/${TOKENS_READ}/tokens?format=md`, owner.header())
      expect(tokens.status).toBe(200)
      expect(writtenBy(tokens)).toBe('rust')
      await until(() => asked.some((entry) => entry.includes('/emit')), 'the room emit', 5000)
      // never a read of Node memory: only startup room probes, the room emit
      // and the design fields told to Node memory
      for (const entry of asked) {
        expect(entry).not.toContain('/internal/canvases')
        expect(entry).not.toContain('/internal/frames')
        expect(entry).toMatch(
          /^(GET \/internal\/rooms|GET \/internal\/workspaces|POST \/internal\/workspaces|POST \/internal\/rooms\/|POST \/internal\/canvas-owner\/events$)/,
        )
      }
    } finally {
      isolated.child.kill()
      fake.closeAllConnections()
      fake.close()
    }
  })
})
