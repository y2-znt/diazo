/*
 * DIA-60-3: frame routes and the version burst rule served by the Rust owner
 * behind DIAZO_TEST_CANVAS_OWNER=1, with the answers and rows of Node.
 */
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type RoomMessage, type Server } from './harness.ts'
import { differences, rustBinary, send, startRust, writtenBy, type Answer, type RustServer } from './rustParityRig.ts'
import type { PgServer } from './pgliteServer.ts'
import { startDatabase } from './workerRig.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 240_000 })

const binary = rustBinary()
const SECRET = Buffer.alloc(64, 'a')
const AUTH_SECRET = 'canvas-frames-secret-canvas-frames'

const MAIN = 'frames-main'
const PRIVATE_CANVAS = 'frames-private'
const LINK_VIEW = 'frames-link-view'
const PATCH_CANVAS = 'frames-patch'
const CREATE_CANVAS = 'frames-create'
const STACK_CANVAS = 'frames-stack'
const APPROVAL_CANVAS = 'frames-approval'
const WORKSPACE_CANVAS = 'frames-workspace'
const LINT_CANVAS = 'frames-lint'
const DELETE_CANVAS = 'frames-delete'
const RESTORE_CANVAS = 'frames-restore'
const BURST_CANVAS = 'frames-burst'
const BURST_CAP = 'frames-burst-cap'
const BURST_CAP2 = 'frames-burst-cap2'
const READBACK_CANVAS = 'frames-readback'
const LIVE_CANVAS = 'frames-live'
const CONC_CANVAS = 'frames-conc'
const BODY_CANVAS = 'frames-body'
const VARIANT_CANVAS = 'frames-variants'
const BIG_CANVAS = 'frames-big'
const STREAM_CANVAS = 'frames-stream'
const QUEUE_SLOW_CANVAS = 'frames-queue-slow'
const MUTE_CANVAS = 'frames-mute'
const HANG_CANVAS = 'frames-hang'
const FAT_CANVAS = 'frames-fat'
const ALL_CANVASES = [
  MAIN,
  PRIVATE_CANVAS,
  LINK_VIEW,
  PATCH_CANVAS,
  CREATE_CANVAS,
  STACK_CANVAS,
  APPROVAL_CANVAS,
  WORKSPACE_CANVAS,
  LINT_CANVAS,
  DELETE_CANVAS,
  RESTORE_CANVAS,
  BURST_CANVAS,
  BURST_CAP,
  BURST_CAP2,
  READBACK_CANVAS,
  LIVE_CANVAS,
  CONC_CANVAS,
  BODY_CANVAS,
  VARIANT_CANVAS,
  BIG_CANVAS,
  STREAM_CANVAS,
  QUEUE_SLOW_CANVAS,
  MUTE_CANVAS,
  HANG_CANVAS,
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
  'approvedAt',
  'approvedFrameUpdatedAt',
  'checkedAt',
  'savedAt',
  'replacedVersionId',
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

function lintDocKey(html: string, width: number, height: number): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < html.length; i++) {
    hash ^= html.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${(hash >>> 0).toString(36)}.${html.length}@${Math.round(width)}x${Math.round(height)}`
}

type Row = Record<string, unknown>
type Snapshot = {
  canvases: Row[]
  frames: Row[]
  versions: Row[]
  refs: Row[]
  runFrames: Row[]
}

describe.skipIf(!binary)('Rust owner serves frame routes and design history as Node', () => {
  let dir: string
  let versionsFile: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let pg: PgServer
  let node: Server
  let rust: RustServer
  let burstRust: RustServer
  let reader: RustServer
  let owner: Client
  let ownerId: string
  let other: Client
  let otherId: string
  let viewer: Client
  let boss: Client
  let secret: string
  const snapshots = new Map<string, Snapshot>()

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

  const room = async (port: number, canvas: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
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
    ws.send(JSON.stringify({ type: 'join', canvasId: canvas, clientId: 'test-room' }))
    await until(() => messages.some((message) => message.type === 'init'), 'init')
    return { ws, messages }
  }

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
    ADMIN_EMAILS: 'boss@frames.test',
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

  async function snapshotCanvas(id: string): Promise<Snapshot> {
    const canvases = await q(
      `select id, name, pages::text as pages, guides::text as guides,
              token_themes::text as token_themes, owner_id, link_access, published_at,
              description, category, copy_count, workspace_id, thumbnail_frame_id,
              created_at, updated_at
       from canvases where id = $1 order by id`,
      [id],
    )
    const frames = await q(
      `select id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at,
              updated_by, demo, hidden, locked, z, rotation, approval::text as approval,
              lint::text as lint, checks::text as checks
       from frames where canvas_id = $1 order by id`,
      [id],
    )
    const versions = await q(
      `select id, frame_id, canvas_id, html, width, height, saved_at, saved_by,
              saved_by_kind, run_id
       from frame_versions where canvas_id = $1 order by id`,
      [id],
    )
    const refs = await q(
      `select asset_id, frame_id from asset_refs
       where frame_id in (select id from frames where canvas_id = $1)
       order by asset_id, frame_id`,
      [id],
    )
    const runFrames = await q(
      `select run_id, frame_id, canvas_id, name, created, before_version_id, after_version_id,
              executions::text as executions, decision, decided_by, decided_by_name,
              decided_at, removed::text as removed, touched_at
       from run_frames where canvas_id = $1 order by run_id, frame_id`,
      [id],
    )
    return { canvases, frames, versions, refs, runFrames }
  }

  async function insertRow(table: string, row: Row, jsonb: string[] = []) {
    const names = Object.keys(row)
    const values = names.map((name) => row[name])
    const marks = names.map((name, i) => (jsonb.includes(name) ? `$${i + 1}::jsonb` : `$${i + 1}`))
    await q(
      `insert into ${table} (${names.map((name) => `"${name}"`).join(', ')})
       values (${marks.join(', ')})`,
      values,
    )
  }

  async function resetCanvas(id: string) {
    const snapshot = snapshots.get(id)!
    await q(`delete from asset_refs where frame_id in (select id from frames where canvas_id = $1)`, [id])
    await q(`delete from frame_versions where canvas_id = $1`, [id])
    await q(`delete from run_frames where canvas_id = $1`, [id])
    await q(`delete from frames where canvas_id = $1`, [id])
    await q(`delete from canvases where id = $1`, [id])
    for (const row of snapshot.canvases) await insertRow('canvases', row, ['pages', 'guides', 'token_themes'])
    for (const row of snapshot.frames) await insertRow('frames', row, ['approval', 'lint', 'checks'])
    for (const row of snapshot.versions) await insertRow('frame_versions', row)
    for (const row of snapshot.refs) await insertRow('asset_refs', row)
    for (const row of snapshot.runFrames) {
      await insertRow('run_frames', row, ['executions', 'removed'])
    }
  }

  async function readCanvas(id: string) {
    const frames = await q(
      `select id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at,
              updated_by, demo, hidden, locked, z, rotation, approval::text as approval,
              lint::text as lint, checks::text as checks
       from frames where canvas_id = $1 order by id`,
      [id],
    )
    const canvases = await q(`select * from canvases where id = $1`, [id])
    const versions = await q(
      `select id, frame_id, canvas_id, html, width, height, saved_at, saved_by,
              saved_by_kind, run_id
       from frame_versions where canvas_id = $1 order by saved_at, id`,
      [id],
    )
    const refs = await q(
      `select asset_id, frame_id from asset_refs
       where frame_id in (select id from frames where canvas_id = $1)
       order by asset_id, frame_id`,
      [id],
    )
    return { frames, canvases, versions, refs }
  }

  function normalizedCanvas(
    rows: { frames: Row[]; canvases: Row[]; versions: Row[]; refs: Row[] },
    options: { ids?: Set<string>; versionIds?: Set<string> } = {},
  ) {
    const maskedFields = new Set(['updated_at', 'created_at', 'saved_at', 'approved_at'])
    const parseJson = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value)
    return {
      frames: rows.frames.map((row) => {
        const copied: Row = { ...row }
        for (const key of maskedFields) if (key in copied) copied[key] = '<dynamic>'
        for (const key of ['approval', 'lint', 'checks']) {
          if (copied[key] != null) copied[key] = mask(parseJson(copied[key]))
        }
        if (options.ids?.has(String(copied.id))) copied.id = '<id>'
        return copied
      }),
      canvases: rows.canvases.map((row) => ({
        ...row,
        updated_at: '<dynamic>',
      })),
      versions: rows.versions.map((row) => ({
        ...row,
        id: options.versionIds?.has(String(row.id)) ? '<id>' : row.id,
        saved_at: '<dynamic>',
      })),
      refs: rows.refs,
    }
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
      page: string,
      extra: Record<string, unknown> = {},
      jsonb: string[] = [],
    ) => {
      await insertRow(
        'frames',
        {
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
        },
        jsonb,
      )
    }
    const approval = (extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        status: 'ready_for_dev',
        statusId: 'approved',
        category: 'approved',
        approvedBy: 'Vera',
        approvedByUserId: ownerId,
        approvedAt: 900,
        approvedFrameUpdatedAt: 1099,
        ...extra,
      })

    await insertCanvas(MAIN)
    await insertFrame(
      'main-1',
      MAIN,
      'p1',
      {
        name: 'One',
        x: 10,
        y: 20,
        width: 1440,
        height: 900,
        html: '<div class="a">old</div>',
        created_at: 1000,
        updated_at: 1100,
        z: 1,
        approval: approval(),
      },
      ['approval'],
    )
    await insertFrame('main-2', MAIN, 'p1', { updated_at: 1101, z: 2 })
    await insertFrame('main-3', MAIN, 'p2', { created_at: 1002, updated_at: 1102 })

    await insertCanvas(PRIVATE_CANVAS)
    await insertFrame('private-1', PRIVATE_CANVAS, 'p1', { updated_at: 1200 })

    await insertCanvas(LINK_VIEW, { link_access: 'view' })
    await insertFrame('link-1', LINK_VIEW, 'p1', { updated_at: 1210 })

    await insertCanvas(PATCH_CANVAS)
    await insertFrame(
      'patch-1',
      PATCH_CANVAS,
      'p1',
      {
        name: 'Patch One',
        x: 10,
        y: 20,
        width: 1440,
        height: 900,
        html: '<div>old</div>',
        created_at: 1199,
        updated_at: 1200,
        z: 1,
        approval: approval({ approvedFrameUpdatedAt: 1199 }),
      },
      ['approval'],
    )
    await insertFrame('patch-2', PATCH_CANVAS, 'p1', {
      name: 'Patch Two',
      html: '<p>two</p>',
      updated_at: 1201,
      z: 2,
    })
    await insertFrame('patch-3', PATCH_CANVAS, 'p2', {
      name: 'Patch Three',
      html: '',
      updated_at: 1202,
    })

    await insertCanvas(CREATE_CANVAS)
    await insertFrame('create-existing', CREATE_CANVAS, 'p1', {
      x: 10,
      y: 20,
      width: 100,
      height: 200,
      html: '<p>existing</p>',
      created_at: 1600,
      updated_at: 1601,
      z: 50,
    })

    await insertCanvas(STACK_CANVAS)
    await insertFrame('stack-1', STACK_CANVAS, 'p1', { updated_at: 1700, z: 1 })
    await insertFrame('stack-2', STACK_CANVAS, 'p1', { updated_at: 1701, z: 2 })
    await insertFrame('stack-3', STACK_CANVAS, 'p1', { updated_at: 1702, z: 3 })

    await insertCanvas(APPROVAL_CANVAS)
    await insertFrame('app-1', APPROVAL_CANVAS, 'p1', { html: '<p>app</p>', updated_at: 1100 })
    await insertFrame(
      'app-2',
      APPROVAL_CANVAS,
      'p1',
      {
        html: '<p>app2</p>',
        updated_at: 1101,
        approval: approval(),
      },
      ['approval'],
    )
    await insertFrame(
      'app-legacy',
      APPROVAL_CANVAS,
      'p1',
      {
        updated_at: 1102,
        approval: JSON.stringify({
          status: 'ready_for_dev',
          approvedBy: 'Vera',
          approvedByUserId: ownerId,
          approvedAt: 50,
          approvedFrameUpdatedAt: 49,
        }),
      },
      ['approval'],
    )

    await insertRow(
      'workspaces',
      {
        id: 'ws-frames',
        name: 'Frames workspace',
        owner_id: ownerId,
        frame_statuses: JSON.stringify([
          { id: 'todo', name: 'Todo', color: '#111111', category: 'draft' },
          { id: 'check', name: 'Check', color: '#222222', category: 'review' },
          { id: 'ship', name: 'Ship', color: '#333333', category: 'approved' },
          { id: 'live', name: 'Live', color: '#444444', category: 'done' },
        ]),
        created_at: 1,
        updated_at: 1,
      },
      ['frame_statuses'],
    )
    await insertCanvas(WORKSPACE_CANVAS, { workspace_id: 'ws-frames' })
    await insertFrame('ws-1', WORKSPACE_CANVAS, 'p1', { html: '<p>ws</p>', updated_at: 1900 })
    await insertFrame(
      'ws-2',
      WORKSPACE_CANVAS,
      'p1',
      {
        updated_at: 1901,
        approval: JSON.stringify({
          status: 'ready_for_dev',
          statusId: 'ship',
          category: 'approved',
          approvedBy: 'Vera',
          approvedByUserId: ownerId,
          approvedAt: 100,
          approvedFrameUpdatedAt: 1901,
        }),
      },
      ['approval'],
    )

    await insertCanvas(LINT_CANVAS)
    await insertFrame(
      'lint-1',
      LINT_CANVAS,
      'p1',
      {
        html: '<p>lint me</p>',
        width: 640,
        height: 480,
        updated_at: 1300,
        approval: approval({ approvedFrameUpdatedAt: 1299 }),
      },
      ['approval'],
    )

    await insertCanvas(DELETE_CANVAS)
    await insertFrame('del-1', DELETE_CANVAS, 'p1', {
      html: '<img src="/a/asset-del.png">',
      updated_at: 1400,
    })
    await insertFrame('del-2', DELETE_CANVAS, 'p1', { updated_at: 1401 })
    await q(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
       values ('del-v1', 'del-1', $1, '<p>v1</p>', 640, 480, 1, 'Vera', 'user'),
              ('del-v2', 'del-1', $1, '<p>v2</p>', 640, 480, 2, 'Vera', 'user')`,
      [DELETE_CANVAS],
    )
    await q(`insert into asset_refs (asset_id, frame_id) values ('asset-del', 'del-1')`)

    await insertCanvas(RESTORE_CANVAS)
    await insertFrame(
      'res-1',
      RESTORE_CANVAS,
      'p1',
      {
        html: '<p>old</p>',
        width: 640,
        height: 480,
        updated_at: 1500,
        approval: approval({ approvedFrameUpdatedAt: 1499 }),
      },
      ['approval'],
    )
    await insertFrame('res-2', RESTORE_CANVAS, 'p1', { html: '<p>other</p>', updated_at: 1501 })
    await q(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
       values ('v-res', 'res-1', $1, '<p>restored</p>', 800, 600, 900, 'Vera', 'user'),
              ('v-old', 'res-1', $1, '<p>older</p>', 320, 240, 800, 'Vera', 'user'),
              ('v-other', 'res-2', $1, '<p>other version</p>', 640, 480, 700, 'Vera', 'user')`,
      [RESTORE_CANVAS],
    )

    await insertCanvas(BURST_CANVAS)
    await insertFrame('burst-a', BURST_CANVAS, 'p1', {
      html: '<p>base</p>',
      updated_at: 1000,
    })
    await insertFrame('burst-tweak', BURST_CANVAS, 'p1', {
      html: `<div>${'abcdefghij'.repeat(20)}</div>`,
      updated_at: 1001,
    })
    await q(`insert into canvas_members (canvas_id, user_id, added_by, added_at) values ($1, $2, $3, 1)`, [
      BURST_CANVAS,
      otherId,
      ownerId,
    ])

    await insertCanvas(BURST_CAP)
    await insertFrame('burst-cap-frame', BURST_CAP, 'p1', {
      html: 'state0',
      width: 640,
      height: 480,
      updated_at: 5000,
    })
    for (let g = 1; g <= 50; g++) {
      const n = String(g).padStart(2, '0')
      await q(
        `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
         values ($1, 'burst-cap-frame', $2, $3, 640, 480, $4, 'Vera', 'user')`,
        [`cap-${n}`, BURST_CAP, `state-${g}`, g],
      )
    }
    await q(
      `insert into run_frames (run_id, frame_id, canvas_id, name, before_version_id, decision, touched_at)
       values ('run-cap', 'burst-cap-frame', $1, 'Cap', 'cap-01', 'pending', 1)`,
      [BURST_CAP],
    )

    await insertCanvas(BURST_CAP2)
    await insertFrame('burst-cap2-frame', BURST_CAP2, 'p1', {
      html: 'state0',
      width: 640,
      height: 480,
      updated_at: 5200,
    })
    for (let g = 1; g <= 50; g++) {
      const n = String(g).padStart(2, '0')
      await q(
        `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
         values ($1, 'burst-cap2-frame', $2, $3, 640, 480, $4, 'Vera', 'user')`,
        [`cap2-${n}`, BURST_CAP2, `state-${g}`, g],
      )
    }

    await insertCanvas(READBACK_CANVAS)
    await insertFrame('rb-1', READBACK_CANVAS, 'p1', {
      html: '<p>rb</p>',
      updated_at: 6000,
    })

    await insertCanvas(LIVE_CANVAS)
    await insertFrame('live-1', LIVE_CANVAS, 'p1', {
      html: '<p>live</p>',
      updated_at: 3000,
    })

    await insertCanvas(CONC_CANVAS)
    await insertFrame('conc-1', CONC_CANVAS, 'p1', {
      html: '<p>conc</p>',
      updated_at: 4000,
    })

    await insertCanvas(BODY_CANVAS)
    await insertFrame('body-1', BODY_CANVAS, 'p1', {
      name: 'Body',
      html: '<p>body</p>',
      updated_at: 2300,
    })

    await insertCanvas(VARIANT_CANVAS)
    await insertFrame('var-1', VARIANT_CANVAS, 'p1', {
      name: 'Variant One',
      html: '<p>variant</p>',
      updated_at: 2400,
      z: 1,
    })
    await insertFrame('var-2', VARIANT_CANVAS, 'p1', {
      name: 'Variant Two',
      html: '<p>before restore</p>',
      updated_at: 2401,
      z: 2,
    })
    await insertFrame('var-3', VARIANT_CANVAS, 'p1', {
      name: 'Variant Three',
      html: '<p>three</p>',
      updated_at: 2402,
      z: 3,
    })
    await q(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
       values ('var-v', 'var-2', $1, '<p>restored variant</p>', 800, 600, 900, 'Vera', 'user')`,
      [VARIANT_CANVAS],
    )

    await insertCanvas(BIG_CANVAS)
    await insertFrame('big-1', BIG_CANVAS, 'p1', {
      html: '<p>big</p>',
      updated_at: 2500,
    })

    await insertCanvas(STREAM_CANVAS)
    for (let i = 1; i <= 4; i++) {
      await insertFrame(`stream-${i}`, STREAM_CANVAS, 'p1', {
        html: '<p>stream</p>',
        updated_at: 2600 + i,
      })
    }

    await insertCanvas(QUEUE_SLOW_CANVAS)
    for (let i = 1; i <= 40; i++) {
      await insertFrame(`qs-${i}`, QUEUE_SLOW_CANVAS, 'p1', {
        html: '<p>q</p>',
        updated_at: 2700 + i,
        z: i,
      })
    }

    await insertCanvas(MUTE_CANVAS)
    for (let i = 1; i <= 4; i++) {
      await insertFrame(`mute-${i}`, MUTE_CANVAS, 'p1', {
        html: '<p>mute</p>',
        updated_at: 2800 + i,
      })
    }

    await insertCanvas(HANG_CANVAS)
    for (let i = 0; i < 6; i++) {
      await insertFrame(`hang-${i}`, HANG_CANVAS, 'p1', {
        html: '<p>h</p>',
        updated_at: 6100 + i,
        z: i,
      })
    }

    for (const id of ALL_CANVASES) snapshots.set(id, await snapshotCanvas(id))

    await insertCanvas(FAT_CANVAS)
    for (let i = 0; i < 60; i++) {
      await insertFrame(`fat-${i}`, FAT_CANVAS, 'p1', {
        html: 'z'.repeat(400_000),
        updated_at: 6300 + i,
        z: i,
      })
    }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-frames-'))
    versionsFile = path.join(dir, 'versions')
    writeFileSync(versionsFile, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 1024)]))
    database = await startDatabase()
    pg = database.pg
    node = await boot(nodeEnv(), undefined, inject('templateDir'))
    owner = await new Client(node).signUp('owner@frames.test', 'Owner Frames')
    ownerId = ((await (await owner.get('/api/me')).json()) as { id: string }).id
    other = await new Client(node).signUp('other@frames.test', 'Other Person')
    otherId = ((await (await other.get('/api/me')).json()) as { id: string }).id
    viewer = await new Client(node).signUp('viewer@frames.test', 'Viewer Person')
    boss = await new Client(node).signUp('boss@frames.test', 'Boss Person')
    await seed()
    const dataDir = node.dataDir
    node.stop({ keepData: true })
    await node.stopped
    node = await boot(nodeEnv(), dataDir, inject('templateDir'))
    secret = readFileSync(versionsFile).subarray(8, 72).toString('latin1')
    rust = await startRust(binary!, { env: ownerEnv() })
    burstRust = await startRust(binary!, {
      env: ownerEnv({ DIAZO_TEST_BURST_IDLE_MS: '1500' }),
    })
    const { DIAZO_TEST_CANVAS_OWNER: _owner, ...readerEnv } = ownerEnv()
    reader = await startRust(binary!, { env: readerEnv })
  })

  afterAll(async () => {
    rust?.child.kill()
    burstRust?.child.kill()
    reader?.child.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('answers GET frame and refusals exactly as Node', async () => {
    for (const [url, cookie] of [
      ['/api/frames/main-1', owner.header()],
      ['/api/frames/main-1', undefined],
      ['/api/frames/missing', owner.header()],
      ['/api/frames/private-1', viewer.header()],
      ['/api/frames/link-1', viewer.header()],
    ] as const) {
      const headers = cookie ? { cookie } : {}
      const [fromNode, fromRust] = [
        await send(node.port, 'GET', url, headers),
        await send(rust.port, 'GET', url, headers),
      ]
      expect(writtenBy(fromRust), url).toBe('rust')
      expect(differences(fromNode, fromRust), url).toEqual(['header:x-powered-by'])
    }

    for (const [method, url, body] of [
      ['POST', `/api/canvases/${PRIVATE_CANVAS}/frames`, {}],
      ['PATCH', '/api/frames/private-1', {}],
      ['DELETE', '/api/frames/private-1', {}],
      ['PUT', `/api/canvases/${PRIVATE_CANVAS}/stack`, { frames: [] }],
      ['PUT', '/api/frames/private-1/approval', {}],
      ['PUT', '/api/frames/private-1/lint', {}],
      ['POST', '/api/frames/private-1/versions/v1/restore', {}],
      ['POST', '/api/canvases/frames-missing/frames', {}],
      ['PATCH', '/api/frames/missing', {}],
      ['DELETE', '/api/frames/missing', {}],
      ['PUT', '/api/canvases/frames-missing/stack', { frames: [] }],
      ['PUT', '/api/frames/missing/approval', {}],
      ['PUT', '/api/frames/missing/lint', {}],
      ['POST', '/api/frames/missing/versions/v1/restore', {}],
    ] as const) {
      const [fromNode, fromRust] = [
        await call(node.port, method, url, viewer.header(), body),
        await call(rust.port, method, url, viewer.header(), body),
      ]
      expect(writtenBy(fromRust), `${method} ${url}`).toBe('rust')
      expect(differences(fromNode, fromRust), `${method} ${url}`).toEqual(['header:x-powered-by'])
    }

    for (const [method, url, body] of [
      ['POST', '/api/canvases/frames-missing/frames', {}],
      ['PATCH', '/api/frames/missing', {}],
      ['DELETE', '/api/frames/missing', {}],
      ['PUT', '/api/canvases/frames-missing/stack', { frames: [] }],
      ['PUT', '/api/frames/missing/approval', {}],
      ['PUT', '/api/frames/missing/lint', {}],
      ['POST', '/api/frames/missing/versions/v1/restore', {}],
    ] as const) {
      const [fromNode, fromRust] = [
        await call(node.port, method, url, owner.header(), body),
        await call(rust.port, method, url, owner.header(), body),
      ]
      expect(writtenBy(fromRust), `${method} ${url}`).toBe('rust')
      expect(differences(fromNode, fromRust), `${method} ${url}`).toEqual(['header:x-powered-by'])
    }

    for (const [method, url, body, cookie] of [
      ['GET', '/api/frames/main-1', undefined, undefined],
      ['POST', `/api/canvases/${PRIVATE_CANVAS}/frames`, {}, undefined],
      ['PATCH', '/api/frames/private-1', {}, undefined],
      ['PATCH', '/api/frames/private-1', {}, viewer.header()],
      ['DELETE', '/api/frames/private-1', {}, viewer.header()],
      ['PUT', '/api/frames/private-1/approval', { expectedUpdatedAt: 1200 }, viewer.header()],
      ['PUT', '/api/frames/private-1/lint', {}, viewer.header()],
      ['POST', '/api/frames/private-1/versions/v1/restore', {}, viewer.header()],
      ['POST', `/api/canvases/${PRIVATE_CANVAS}/frames`, {}, viewer.header()],
      ['PUT', `/api/canvases/${PRIVATE_CANVAS}/stack`, { frames: [{ id: 'private-1', z: 1 }] }, viewer.header()],
      ['PATCH', '/api/frames/link-1', {}, viewer.header()],
      ['DELETE', '/api/frames/link-1', {}, viewer.header()],
      ['POST', `/api/canvases/${LINK_VIEW}/frames`, {}, viewer.header()],
      ['PUT', `/api/canvases/${LINK_VIEW}/stack`, { frames: [{ id: 'link-1', z: 1 }] }, viewer.header()],
      ['PUT', '/api/frames/link-1/approval', { expectedUpdatedAt: 1210 }, viewer.header()],
      ['PUT', '/api/frames/link-1/lint', {}, viewer.header()],
      ['POST', '/api/frames/link-1/versions/v1/restore', {}, viewer.header()],
    ] as const) {
      const headers = cookie ? { cookie } : undefined
      const [fromNode, fromRust] = [
        await call(node.port, method, url, headers?.cookie, body),
        await call(rust.port, method, url, headers?.cookie, body),
      ]
      expect(writtenBy(fromRust), `${method} ${url}`).toBe('rust')
      expect(differences(fromNode, fromRust), `${method} ${url}`).toEqual(['header:x-powered-by'])
    }
  })

  it('PATCH follows the whitelist, expected version and reopened approval as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(
        await call(port, 'PATCH', '/api/frames/patch-1', owner.header(), {
          expectedUpdatedAt: 1200,
          pageId: 'frames-patch:nope',
        }),
      )
      answers.push(
        await call(port, 'PATCH', '/api/frames/patch-1', owner.header(), {
          expectedUpdatedAt: 1200,
          z: 'nope',
        }),
      )
      answers.push(
        await call(port, 'PATCH', '/api/frames/patch-1', owner.header(), {
          expectedUpdatedAt: 1200,
          rotation: 'nope',
        }),
      )
      answers.push(
        await call(port, 'PATCH', '/api/frames/patch-1', owner.header(), {
          expectedUpdatedAt: 1200,
          z: 'nope',
          rotation: 'nope',
        }),
      )
      answers.push(
        await call(port, 'PATCH', '/api/frames/patch-1', owner.header(), {
          expectedUpdatedAt: 1,
          pageId: 'frames-patch:nope',
        }),
      )
      const first = await call(port, 'PATCH', '/api/frames/patch-1', owner.header(), {
        expectedUpdatedAt: 1200,
        name: 'Hero',
        x: 11.5,
        y: -3,
        width: 1440,
        height: 900,
        html: '<div>new</div>',
        hidden: false,
        locked: 1,
        z: 5,
        rotation: -180,
        actor: { clientId: 'tab-1' },
      })
      answers.push(first)
      const updatedAt = (jsonOf(first) as { updatedAt: number }).updatedAt
      answers.push(
        await call(port, 'PATCH', '/api/frames/patch-1', owner.header(), {
          expectedUpdatedAt: updatedAt,
          rotation: 0,
        }),
      )
      answers.push(
        await call(port, 'PATCH', '/api/frames/patch-2', owner.header(), {
          pageId: 'frames-patch:p2',
        }),
      )
      answers.push(
        await call(port, 'PATCH', '/api/frames/patch-3', owner.header(), {
          html: '<p>tweak</p>',
          rotation: 725,
          hidden: null,
          locked: '',
        }),
      )
      return answers
    }

    const nodeAnswers = await script(node.port)
    await drain()
    const nodeRead = await readCanvas(PATCH_CANVAS)
    const nodeDb = normalizedCanvas(nodeRead, {
      versionIds: new Set(nodeRead.versions.map((v) => String(v.id))),
    })
    await resetCanvas(PATCH_CANVAS)
    const rustAnswers = await script(rust.port)
    const rustRead = await readCanvas(PATCH_CANVAS)
    const rustDb = normalizedCanvas(rustRead, {
      versionIds: new Set(rustRead.versions.map((v) => String(v.id))),
    })
    for (let i = 0; i < nodeAnswers.length; i++) {
      expect(writtenBy(rustAnswers[i]!), `answer ${i}`).toBe('rust')
      expect(rustAnswers[i]!.status, `answer ${i}`).toBe(nodeAnswers[i]!.status)
      expect(mask(jsonOf(rustAnswers[i]!)), `answer ${i}`).toEqual(mask(jsonOf(nodeAnswers[i]!)))
    }
    const reopened = jsonOf(rustAnswers[5]!) as { approval: Record<string, unknown>; rotation: number }
    expect(reopened.approval).toMatchObject({ status: 'needs_review', category: 'review', reopened: true })
    expect(reopened.approval).not.toHaveProperty('statusId')
    expect(reopened.rotation).toBe(180)
    expect((jsonOf(rustAnswers[6]!) as { rotation?: number }).rotation).toBeUndefined()
    expect(mask(rustDb)).toEqual(mask(nodeDb))
    expect(rustRead.versions).toHaveLength(1)
    expect(rustRead.versions[0]!.html).toBe('<div>old</div>')
    expect(rustRead.versions[0]!.saved_by).toBe('Seed')
  })

  it('creates frames with default placement, fields and response shape as Node', async () => {
    const script = async (port: number) => {
      const answers: { answer: Answer; id?: string }[] = []
      const push = async (answer: Answer) => {
        let id: string | undefined
        try {
          id = (JSON.parse(Buffer.from(answer.body, 'latin1').toString()) as { id?: string }).id
        } catch {
          id = undefined
        }
        answers.push({ answer, id })
      }
      await push(await call(port, 'POST', `/api/canvases/${CREATE_CANVAS}/frames`, owner.header(), { pageId: 'nope' }))
      await push(await call(port, 'POST', `/api/canvases/${CREATE_CANVAS}/frames`, owner.header(), { pageId: null }))
      await push(
        await call(port, 'POST', `/api/canvases/${CREATE_CANVAS}/frames`, owner.header(), {
          name: 'New',
          pageId: `${CREATE_CANVAS}:p2`,
          html: '<p>new</p>',
          hidden: true,
          locked: false,
          rotation: 725,
          z: 7.5,
          width: 300,
          height: 200,
          actor: { clientId: 'tab-9' },
        }),
      )
      await push(
        await call(port, 'POST', `/api/canvases/${CREATE_CANVAS}/frames`, owner.header(), {
          name: '',
          html: '',
          pageId: `${CREATE_CANVAS}:p1`,
        }),
      )
      await push(await call(port, 'POST', `/api/canvases/${CREATE_CANVAS}/frames`, owner.header(), {}))
      return answers
    }

    const nodeAnswers = await script(node.port)
    await drain()
    const nodeRows = (await readCanvas(CREATE_CANVAS)).frames
    await resetCanvas(CREATE_CANVAS)
    const rustAnswers = await script(rust.port)
    const rustRows = (await readCanvas(CREATE_CANVAS)).frames
    for (let i = 0; i < nodeAnswers.length; i++) {
      const [a, b] = [nodeAnswers[i]!.answer, rustAnswers[i]!.answer]
      expect(writtenBy(b), `answer ${i}`).toBe('rust')
      expect(b.status, `answer ${i}`).toBe(a.status)
      if (a.status === 200) {
        const ids = new Set([nodeAnswers[i]!.id!, rustAnswers[i]!.id!])
        expect(mask(jsonOf(b), new Set([...DYNAMIC, 'id']))).toEqual(mask(jsonOf(a), new Set([...DYNAMIC, 'id'])))
        expect(ids.size).toBe(2)
        for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{10}$/)
      } else {
        expect(differences(a, b), `answer ${i}`).toEqual(['header:x-powered-by'])
      }
    }
    const created = JSON.parse(Buffer.from(rustAnswers[2]!.answer.body, 'latin1').toString()) as {
      id: string
      x: number
      y: number
      width: number
      height: number
      z: number
      rotation: number
      hidden: boolean
      locked?: boolean
      approval?: unknown
    }
    expect(created).toMatchObject({ x: 120, y: 120, width: 300, height: 200, z: 7.5, rotation: 5, hidden: true })
    expect(created.locked).toBeUndefined()
    expect('approval' in created).toBe(false)
    const defaulted = JSON.parse(Buffer.from(rustAnswers[3]!.answer.body, 'latin1').toString()) as {
      name: string
      x: number
      y: number
      width: number
      height: number
      z: number
    }
    expect(defaulted).toMatchObject({ name: 'Frame', x: 190, y: 120, width: 640, height: 480, z: 51 })
    const auto = JSON.parse(Buffer.from(rustAnswers[4]!.answer.body, 'latin1').toString()) as {
      pageId?: string
      x: number
      y: number
      width: number
      height: number
      z: number
    }
    expect(auto).toMatchObject({
      pageId: `${CREATE_CANVAS}:p1`,
      x: 910,
      y: 120,
      width: 640,
      height: 480,
      z: 52,
    })
    const normalize = (rows: Row[], ids: Set<string>) =>
      rows
        .map((row) => {
          const copied: Row = { ...row, created_at: '<dynamic>', updated_at: '<dynamic>' }
          if (ids.has(String(row.id))) copied.id = '<id>'
          return copied
        })
        .sort((a, b) =>
          `${String(a.name)}|${String(a.page_id)}|${String(a.x)}|${String(a.y)}`.localeCompare(
            `${String(b.name)}|${String(b.page_id)}|${String(b.x)}|${String(b.y)}`,
          ),
        )
    const nodeIds = new Set(nodeAnswers.filter((entry) => entry.id).map((entry) => entry.id!))
    const rustIds = new Set(rustAnswers.filter((entry) => entry.id).map((entry) => entry.id!))
    expect(normalize(rustRows, rustIds)).toEqual(normalize(nodeRows, nodeIds))
  })

  it('stacks frames all or nothing and as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(await call(port, 'PUT', `/api/canvases/${STACK_CANVAS}/stack`, owner.header(), { frames: [] }))
      answers.push(
        await call(port, 'PUT', `/api/canvases/${STACK_CANVAS}/stack`, owner.header(), {
          frames: [{ id: 'stack-1', z: 'x' }],
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${STACK_CANVAS}/stack`, owner.header(), {
          frames: [
            { id: 'stack-1', z: 1 },
            { id: 'missing', z: 2 },
          ],
        }),
      )
      answers.push(
        await call(port, 'PUT', `/api/canvases/${STACK_CANVAS}/stack`, owner.header(), {
          frames: [
            { id: 'stack-2', z: -5 },
            { id: 'stack-1', z: 0.5 },
          ],
          actor: { clientId: 'tab-s' },
        }),
      )
      return answers
    }
    const nodeAnswers = await script(node.port)
    await drain()
    const nodeDb = normalizedCanvas(await readCanvas(STACK_CANVAS))
    await resetCanvas(STACK_CANVAS)
    const rustAnswers = await script(rust.port)
    const rustDb = normalizedCanvas(await readCanvas(STACK_CANVAS))
    for (let i = 0; i < nodeAnswers.length; i++) {
      expect(rustAnswers[i]!.status, `answer ${i}`).toBe(nodeAnswers[i]!.status)
      if (nodeAnswers[i]!.status === 200) {
        expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      } else {
        expect(differences(nodeAnswers[i]!, rustAnswers[i]!), `answer ${i}`).toEqual(['header:x-powered-by'])
      }
    }
    expect(rustAnswers[2]!.status).toBe(404)
    expect(jsonOf(rustAnswers[2]!)).toEqual({ error: 'frame not found' })
    expect(mask(rustDb)).toEqual(mask(nodeDb))
    const rows = rustDb.frames.map((row) => [row.id, row.z])
    expect(rows).toEqual([
      ['stack-1', 0.5],
      ['stack-2', -5],
      ['stack-3', 3],
    ])
  })

  it('moves approval through workspace statuses as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(await call(port, 'PUT', '/api/frames/app-1/approval', owner.header(), {}))
      answers.push(
        await call(port, 'PUT', '/api/frames/app-1/approval', owner.header(), {
          expectedUpdatedAt: 'nope',
          statusId: 'review',
        }),
      )
      answers.push(
        await call(port, 'PUT', '/api/frames/app-1/approval', owner.header(), {
          expectedUpdatedAt: 1,
          statusId: 'review',
        }),
      )
      answers.push(
        await call(port, 'PUT', '/api/frames/app-1/approval', owner.header(), {
          expectedUpdatedAt: 1100,
          statusId: 'missing',
        }),
      )
      answers.push(
        await call(port, 'PUT', '/api/frames/app-1/approval', owner.header(), {
          expectedUpdatedAt: 1100,
          statusId: 'review',
        }),
      )
      const updatedAt = (jsonOf(answers[4]!) as { updatedAt: number }).updatedAt
      answers.push(
        await call(port, 'PUT', '/api/frames/app-1/approval', owner.header(), {
          expectedUpdatedAt: updatedAt,
          statusId: 'review',
        }),
      )
      answers.push(
        await call(port, 'PUT', '/api/frames/app-1/approval', owner.header(), {
          expectedUpdatedAt: updatedAt,
          statusId: 'draft',
        }),
      )
      answers.push(
        await call(port, 'PUT', '/api/frames/app-2/approval', owner.header(), {
          expectedUpdatedAt: 1101,
          statusId: 'approved',
        }),
      )
      answers.push(
        await call(port, 'PUT', '/api/frames/app-2/approval', owner.header(), {
          expectedUpdatedAt: 1101,
          statusId: 'done',
        }),
      )
      const legacyDraft = await call(port, 'PUT', '/api/frames/app-legacy/approval', owner.header(), {
        expectedUpdatedAt: 1102,
        status: 'draft',
      })
      answers.push(legacyDraft)
      const legacyUpdatedAt = (jsonOf(legacyDraft) as { updatedAt: number }).updatedAt
      answers.push(
        await call(port, 'PUT', '/api/frames/app-legacy/approval', owner.header(), {
          expectedUpdatedAt: legacyUpdatedAt,
          status: 'ready_for_dev',
        }),
      )
      return answers
    }
    const nodeAnswers = await script(node.port)
    await drain()
    const nodeDb = normalizedCanvas(await readCanvas(APPROVAL_CANVAS))
    await resetCanvas(APPROVAL_CANVAS)
    const rustAnswers = await script(rust.port)
    const rustDb = normalizedCanvas(await readCanvas(APPROVAL_CANVAS))
    for (let i = 0; i < nodeAnswers.length; i++) {
      expect(writtenBy(rustAnswers[i]!), `answer ${i}`).toBe('rust')
      expect(rustAnswers[i]!.status, `answer ${i}`).toBe(nodeAnswers[i]!.status)
      if (nodeAnswers[i]!.status === 200) {
        expect(mask(jsonOf(rustAnswers[i]!))).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      } else {
        expect(differences(nodeAnswers[i]!, rustAnswers[i]!), `answer ${i}`).toEqual(['header:x-powered-by'])
      }
    }
    expect((jsonOf(rustAnswers[4]!) as { approval: Record<string, unknown> }).approval).toMatchObject({
      status: 'needs_review',
      statusId: 'review',
      category: 'review',
      approvedBy: 'Owner Frames',
      approvedByUserId: ownerId,
      approvedFrameUpdatedAt: 1100,
    })
    expect((jsonOf(rustAnswers[6]!) as { approval: unknown }).approval).toBeNull()
    expect((jsonOf(rustAnswers[8]!) as { approval: Record<string, unknown> }).approval).toMatchObject({
      statusId: 'done',
      category: 'done',
      status: 'ready_for_dev',
      approvedFrameUpdatedAt: 1101,
    })
    expect(mask(rustDb)).toEqual(mask(nodeDb))
  })

  it('uses the workspace frame statuses for approval as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(
        await call(port, 'PUT', '/api/frames/ws-1/approval', owner.header(), {
          expectedUpdatedAt: 1900,
          statusId: 'check',
        }),
      )
      const afterCheck = (jsonOf(answers[0]!) as { updatedAt: number }).updatedAt
      answers.push(
        await call(port, 'PUT', '/api/frames/ws-1/approval', owner.header(), {
          expectedUpdatedAt: afterCheck,
          statusId: 'live',
        }),
      )
      const afterLive = (jsonOf(answers[1]!) as { updatedAt: number }).updatedAt
      answers.push(
        await call(port, 'PUT', '/api/frames/ws-1/approval', owner.header(), {
          expectedUpdatedAt: afterLive,
          statusId: 'review',
        }),
      )
      answers.push(
        await call(port, 'PUT', '/api/frames/ws-1/approval', owner.header(), {
          expectedUpdatedAt: afterLive,
          status: 'draft',
        }),
      )
      const afterDraft = (jsonOf(answers[3]!) as { updatedAt: number }).updatedAt
      answers.push(
        await call(port, 'PUT', '/api/frames/ws-1/approval', owner.header(), {
          expectedUpdatedAt: afterDraft,
          status: 'ready_for_dev',
        }),
      )
      answers.push(
        await call(port, 'PUT', '/api/frames/ws-2/approval', owner.header(), {
          expectedUpdatedAt: 1901,
          statusId: 'ship',
        }),
      )
      return answers
    }
    const nodeAnswers = await script(node.port)
    await drain()
    const nodeDb = normalizedCanvas(await readCanvas(WORKSPACE_CANVAS))
    await resetCanvas(WORKSPACE_CANVAS)
    const rustAnswers = await script(rust.port)
    const rustDb = normalizedCanvas(await readCanvas(WORKSPACE_CANVAS))
    for (let i = 0; i < nodeAnswers.length; i++) {
      expect(writtenBy(rustAnswers[i]!), `answer ${i}`).toBe('rust')
      expect(rustAnswers[i]!.status, `answer ${i}`).toBe(nodeAnswers[i]!.status)
      if (nodeAnswers[i]!.status === 200) {
        expect(mask(jsonOf(rustAnswers[i]!)), `answer ${i}`).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      } else {
        expect(differences(nodeAnswers[i]!, rustAnswers[i]!), `answer ${i}`).toEqual(['header:x-powered-by'])
      }
    }
    expect(jsonOf(rustAnswers[0]!)).toMatchObject({
      approval: { statusId: 'check', category: 'review', status: 'needs_review' },
    })
    expect(jsonOf(rustAnswers[1]!)).toMatchObject({
      approval: { statusId: 'live', category: 'done', status: 'ready_for_dev' },
    })
    expect(jsonOf(rustAnswers[2]!)).toEqual({
      error: 'statusId must be one of this canvas’s frame statuses',
    })
    expect((jsonOf(rustAnswers[3]!) as { approval: unknown }).approval).toBeNull()
    expect(jsonOf(rustAnswers[4]!)).toMatchObject({
      approval: { statusId: 'ship', category: 'approved', status: 'ready_for_dev' },
    })
    expect(jsonOf(rustAnswers[5]!)).toMatchObject({
      approval: { statusId: 'ship', category: 'approved' },
    })
    expect(mask(rustDb)).toEqual(mask(nodeDb))
  })

  it('records lint with the same validation, doc check and stored row as Node', async () => {
    const good = {
      score: 88.5,
      errors: 0,
      warnings: 2,
      issues: [
        {
          ruleId: 'tiny-text',
          severity: 'warning',
          message: 'body text under 12px',
          selector: '.x',
          extra: 'ignored',
        },
      ],
      checkedAt: 500,
      version: 2,
      engine: 'dom',
      truncated: false,
      doc: lintDocKey('<p>lint me</p>', 640, 480),
      ignoredTop: true,
    }
    const nodeBad = await call(node.port, 'PUT', '/api/frames/lint-1/lint', owner.header(), {
      lint: { ...good, score: 101 },
    })
    const rustBad = await call(rust.port, 'PUT', '/api/frames/lint-1/lint', owner.header(), {
      lint: { ...good, score: 101 },
    })
    expect(writtenBy(rustBad)).toBe('rust')
    expect(differences(nodeBad, rustBad)).toEqual(['header:x-powered-by'])

    const staleNode = await call(node.port, 'PUT', '/api/frames/lint-1/lint', owner.header(), {
      lint: { ...good, doc: 'wrong-doc' },
    })
    const staleRust = await call(rust.port, 'PUT', '/api/frames/lint-1/lint', owner.header(), {
      lint: { ...good, doc: 'wrong-doc' },
    })
    expect(writtenBy(staleRust)).toBe('rust')
    expect(differences(staleNode, staleRust)).toEqual(['header:x-powered-by'])

    const nodeGood = await call(node.port, 'PUT', '/api/frames/lint-1/lint', owner.header(), {
      lint: good,
    })
    await drain()
    const nodeDb = normalizedCanvas(await readCanvas(LINT_CANVAS))
    await resetCanvas(LINT_CANVAS)
    const rustGood = await call(rust.port, 'PUT', '/api/frames/lint-1/lint', owner.header(), {
      lint: good,
    })
    const rustRead = await readCanvas(LINT_CANVAS)
    const rustDb = normalizedCanvas(rustRead)
    expect(writtenBy(rustGood)).toBe('rust')
    expect(differences(nodeGood, rustGood)).toEqual(['header:x-powered-by'])
    const stored = rustDb.frames.find((row) => row.id === 'lint-1')!
    expect(JSON.parse(String(rustRead.frames.find((row) => row.id === 'lint-1')!.lint))).toEqual({
      score: 88.5,
      errors: 0,
      warnings: 2,
      issues: [{ ruleId: 'tiny-text', severity: 'warning', message: 'body text under 12px', selector: '.x' }],
      checkedAt: 500,
      version: 2,
      engine: 'dom',
      truncated: false,
      doc: good.doc,
    })
    const rawStored = rustRead.frames.find((row) => row.id === 'lint-1')!
    expect(stored).toBeDefined()
    expect(rawStored.updated_at).toBe(1300)
    expect(rawStored.updated_by).toBe('Seed')
    expect(rustDb.frames.find((row) => row.id === 'lint-1')!.approval).toEqual(
      nodeDb.frames.find((row) => row.id === 'lint-1')!.approval,
    )
    expect(mask(rustDb)).toEqual(mask(nodeDb))
  })

  it('deletes a frame, its versions and refs as Node', async () => {
    const script = async (port: number) => [
      await call(port, 'DELETE', '/api/frames/del-1', owner.header(), { expectedUpdatedAt: 1 }),
      await call(port, 'DELETE', '/api/frames/del-1', owner.header(), {
        expectedUpdatedAt: 1400,
        keepHistory: true,
      }),
      await call(port, 'DELETE', '/api/frames/del-2', owner.header(), {}),
      await call(port, 'DELETE', '/api/frames/del-2', owner.header(), {}),
    ]
    const nodeAnswers = await script(node.port)
    await drain()
    const nodeDb = normalizedCanvas(await readCanvas(DELETE_CANVAS))
    await resetCanvas(DELETE_CANVAS)
    const rustAnswers = await script(rust.port)
    const rustDb = normalizedCanvas(await readCanvas(DELETE_CANVAS))
    for (let i = 0; i < nodeAnswers.length; i++) {
      expect(writtenBy(rustAnswers[i]!), `answer ${i}`).toBe('rust')
      expect(rustAnswers[i]!.status, `answer ${i}`).toBe(nodeAnswers[i]!.status)
      if (nodeAnswers[i]!.status === 200) {
        expect(differences(nodeAnswers[i]!, rustAnswers[i]!), `answer ${i}`).toEqual(['header:x-powered-by'])
      } else {
        expect(differences(nodeAnswers[i]!, rustAnswers[i]!), `answer ${i}`).toEqual(['header:x-powered-by'])
      }
    }
    expect(rustDb.frames).toEqual([])
    expect(rustDb.versions).toEqual([])
    expect(rustDb.refs).toEqual([])
    expect(mask(rustDb)).toEqual(mask(nodeDb))
  })

  it('restores a version and files the replaced state as Node', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(await call(port, 'POST', '/api/frames/res-1/versions/missing/restore', owner.header(), {}))
      answers.push(await call(port, 'POST', '/api/frames/res-1/versions/v-other/restore', owner.header(), {}))
      answers.push(
        await call(port, 'POST', '/api/frames/res-1/versions/v-res/restore', owner.header(), {
          actor: { clientId: 'tab-r' },
        }),
      )
      answers.push(await call(port, 'POST', '/api/frames/res-1/versions/v-res/restore', owner.header(), {}))
      return answers
    }
    const nodeAnswers = await script(node.port)
    await drain()
    const nodeRead = await readCanvas(RESTORE_CANVAS)
    await resetCanvas(RESTORE_CANVAS)
    const rustAnswers = await script(rust.port)
    const rustRead = await readCanvas(RESTORE_CANVAS)
    for (let i = 0; i < nodeAnswers.length; i++) {
      expect(writtenBy(rustAnswers[i]!), `answer ${i}`).toBe('rust')
      expect(rustAnswers[i]!.status, `answer ${i}`).toBe(nodeAnswers[i]!.status)
      if (nodeAnswers[i]!.status === 200) {
        const keys = new Set([...DYNAMIC, 'replacedVersionId'])
        expect(mask(jsonOf(rustAnswers[i]!), keys), `answer ${i}`).toEqual(mask(jsonOf(nodeAnswers[i]!), keys))
      } else {
        expect(differences(nodeAnswers[i]!, rustAnswers[i]!), `answer ${i}`).toEqual(['header:x-powered-by'])
      }
    }
    const restored = jsonOf(rustAnswers[2]!) as {
      frame: { html: string; width: number; height: number; approval: Record<string, unknown> }
      replaced: { html: string; width: number; height: number }
      replacedVersionId: string
    }
    expect(restored.frame).toMatchObject({
      html: '<p>restored</p>',
      width: 800,
      height: 600,
      approval: { status: 'needs_review', category: 'review', reopened: true },
    })
    expect(restored.frame.approval).not.toHaveProperty('statusId')
    expect(restored.replaced).toEqual({ html: '<p>old</p>', width: 640, height: 480 })
    expect(restored.replacedVersionId).toMatch(/^[A-Za-z0-9_-]{10}$/)
    const second = jsonOf(rustAnswers[3]!) as Record<string, unknown>
    expect(second).not.toHaveProperty('replacedVersionId')
    expect(
      normalizedCanvas(rustRead, {
        versionIds: new Set(rustRead.versions.map((row) => String(row.id))),
      }),
    ).toEqual(
      normalizedCanvas(nodeRead, {
        versionIds: new Set(nodeRead.versions.map((row) => String(row.id))),
      }),
    )
    const versions = rustRead.versions
    expect(versions).toHaveLength(4)
    const filed = versions.find((row) => row.id === restored.replacedVersionId)!
    expect(filed).toMatchObject({
      frame_id: 'res-1',
      html: '<p>old</p>',
      width: 640,
      height: 480,
      saved_by: 'Seed',
      saved_by_kind: null,
      run_id: null,
    })
    expect(filed.saved_at).toBe(1500)
  })

  it('lets a view-as session read but never write, as Node', async () => {
    const impersonated = await boss.post('/api/auth/admin/impersonate-user', {
      userId: ownerId,
    })
    expect(impersonated.status).toBe(200)
    const cookie = boss.header()
    const [readNode, readRust] = [
      await call(node.port, 'GET', '/api/frames/main-1', cookie),
      await call(rust.port, 'GET', '/api/frames/main-1', cookie),
    ]
    expect(writtenBy(readRust)).toBe('rust')
    expect(differences(readNode, readRust)).toEqual(['header:x-powered-by'])

    for (const [method, url, body] of [
      ['PATCH', '/api/frames/main-2', { name: 'nope' }],
      ['DELETE', '/api/frames/main-2', {}],
      ['POST', `/api/canvases/${MAIN}/frames`, {}],
      ['PUT', `/api/canvases/${MAIN}/stack`, { frames: [{ id: 'main-1', z: 1 }] }],
      ['PUT', '/api/frames/main-1/approval', { expectedUpdatedAt: 1100, statusId: 'review' }],
      ['PUT', '/api/frames/main-1/lint', {}],
      ['POST', '/api/frames/main-1/versions/missing/restore', {}],
    ] as const) {
      const [fromNode, fromRust] = [
        await call(node.port, method, url, cookie, body),
        await call(rust.port, method, url, cookie, body),
      ]
      expect(writtenBy(fromRust), `${method} ${url}`).toBe('rust')
      expect(differences(fromNode, fromRust), `${method} ${url}`).toEqual(['header:x-powered-by'])
    }
  })

  it('groups version bursts by actor and window, and opens one on replacements', async () => {
    const patch = (cookie: string, body: unknown) => call(burstRust.port, 'PATCH', '/api/frames/burst-a', cookie, body)
    const first = await patch(owner.header(), { html: '<p>base2</p>' })
    expect(first.status).toBe(200)
    const t1 = (jsonOf(first) as { updatedAt: number }).updatedAt
    const second = await patch(owner.header(), { html: '<p>base3</p>' })
    expect(second.status).toBe(200)
    const t2 = (jsonOf(second) as { updatedAt: number }).updatedAt
    const versions = async () =>
      q(
        `select id, html, saved_at, saved_by, saved_by_kind, run_id
         from frame_versions where frame_id = 'burst-a' order by saved_at asc, id`,
      )
    let rows = await versions()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      html: '<p>base</p>',
      saved_at: 1000,
      saved_by: 'Seed',
      saved_by_kind: null,
      run_id: null,
    })

    const third = await patch(other.header(), { html: '<p>base4</p>' })
    expect(third.status).toBe(200)
    const t3 = (jsonOf(third) as { updatedAt: number }).updatedAt
    rows = await versions()
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({
      html: '<p>base3</p>',
      saved_at: t2,
      saved_by: 'Owner Frames',
      saved_by_kind: 'user',
    })
    expect(t3).toBeGreaterThan(t2)
    expect(t1).toBeGreaterThanOrEqual(1000)

    await new Promise((resolve) => setTimeout(resolve, 1600))
    const fourth = await patch(other.header(), { html: '<p>base5</p>' })
    expect(fourth.status).toBe(200)
    const t4 = (jsonOf(fourth) as { updatedAt: number }).updatedAt
    rows = await versions()
    expect(rows).toHaveLength(3)
    expect(rows[2]).toMatchObject({
      html: '<p>base4</p>',
      saved_at: t3,
      saved_by: 'Other Person',
      saved_by_kind: 'user',
    })

    const fifth = await patch(other.header(), { html: 'completely different' })
    expect(fifth.status).toBe(200)
    const sixth = await patch(other.header(), { html: 'completely different 2' })
    expect(sixth.status).toBe(200)
    rows = await versions()
    expect(rows).toHaveLength(4)
    expect(rows[3]).toMatchObject({
      html: '<p>base5</p>',
      saved_at: t4,
      saved_by: 'Other Person',
      saved_by_kind: 'user',
    })
    const final = await q(`select html from frames where id = 'burst-a'`)
    expect(final[0]?.html).toBe('completely different 2')
  })

  it('caps versions at 50 and keeps a version a pending review holds', async () => {
    const first = await call(burstRust.port, 'PATCH', '/api/frames/burst-cap-frame', owner.header(), {
      html: '<section>state-new</section>',
    })
    expect(first.status).toBe(200)
    const t1 = (jsonOf(first) as { updatedAt: number }).updatedAt
    const count = async (frame: string) =>
      Number((await q(`select count(*)::int as n from frame_versions where frame_id = $1`, [frame]))[0]?.n)
    const ids = async (frame: string) =>
      (await q(`select id from frame_versions where frame_id = $1 order by id`, [frame])).map((row) => String(row.id))
    expect(await count('burst-cap-frame')).toBe(51)
    expect(await ids('burst-cap-frame')).toContain('cap-01')
    expect(await ids('burst-cap-frame')).toContain('cap-50')

    const second = await call(burstRust.port, 'PATCH', '/api/frames/burst-cap-frame', owner.header(), {
      html: 'ZZZ unrelated total replacement ZZZ',
    })
    expect(second.status).toBe(200)
    const remaining = await ids('burst-cap-frame')
    expect(remaining).toHaveLength(51)
    expect(remaining).toContain('cap-01')
    expect(remaining).not.toContain('cap-02')
    expect(remaining).toContain('cap-03')
    const rows = await q(
      `select html, saved_at, saved_by, saved_by_kind
       from frame_versions where frame_id = 'burst-cap-frame'
       and saved_by in ('Seed', 'Owner Frames') order by saved_at asc`,
    )
    expect(rows).toEqual([
      { html: 'state0', saved_at: 5000, saved_by: 'Seed', saved_by_kind: null },
      { html: '<section>state-new</section>', saved_at: t1, saved_by: 'Owner Frames', saved_by_kind: 'user' },
    ])

    const plain = await call(burstRust.port, 'PATCH', '/api/frames/burst-cap2-frame', owner.header(), {
      html: 'ZD completely new ZD',
    })
    expect(plain.status).toBe(200)
    expect(await count('burst-cap2-frame')).toBe(50)
    const kept = await ids('burst-cap2-frame')
    expect(kept).not.toContain('cap2-01')
    expect(kept).toContain('cap2-02')
    const newest = await q(
      `select html, saved_at, saved_by, saved_by_kind
       from frame_versions where frame_id = 'burst-cap2-frame' order by saved_at desc limit 1`,
    )
    expect(newest[0]).toEqual({
      html: 'state0',
      saved_at: 5200,
      saved_by: 'Seed',
      saved_by_kind: null,
    })
  })

  it('reads the same canvas from owner memory and a fresh database read after edits', async () => {
    const created = await call(rust.port, 'POST', `/api/canvases/${READBACK_CANVAS}/frames`, owner.header(), {
      name: 'Second',
      html: '<p>second</p>',
    })
    expect(created.status).toBe(200)
    const secondId = (jsonOf(created) as { id: string }).id
    const patched = await call(rust.port, 'PATCH', '/api/frames/rb-1', owner.header(), {
      html: '<p>rb2</p>',
      width: 700,
      height: 500,
      rotation: 15,
    })
    expect(patched.status).toBe(200)
    const updatedAt = (jsonOf(patched) as { updatedAt: number }).updatedAt
    expect(
      (
        await call(rust.port, 'PUT', '/api/frames/rb-1/approval', owner.header(), {
          expectedUpdatedAt: updatedAt,
          statusId: 'review',
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await call(rust.port, 'PUT', '/api/frames/rb-1/lint', owner.header(), {
          lint: {
            score: 90,
            errors: 0,
            warnings: 1,
            issues: [],
            checkedAt: 500,
            doc: lintDocKey('<p>rb2</p>', 700, 500),
          },
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await call(rust.port, 'PUT', `/api/canvases/${READBACK_CANVAS}/stack`, owner.header(), {
          frames: [
            { id: 'rb-1', z: 5 },
            { id: secondId, z: 6 },
          ],
        })
      ).status,
    ).toBe(200)
    expect((await call(rust.port, 'DELETE', `/api/frames/${secondId}`, owner.header(), {})).status).toBe(200)
    const versionRows = await q(`select id from frame_versions where frame_id = 'rb-1' order by saved_at desc limit 1`)
    const versionId = String(versionRows[0]!.id)
    expect(
      (await call(rust.port, 'POST', `/api/frames/rb-1/versions/${versionId}/restore`, owner.header(), {})).status,
    ).toBe(200)

    for (const query of ['', `?pageId=${READBACK_CANVAS}:p2`]) {
      const url = `/api/canvases/${READBACK_CANVAS}${query}`
      const [fromOwner, fromDatabase] = [
        await call(rust.port, 'GET', url, owner.header()),
        await call(reader.port, 'GET', url, owner.header()),
      ]
      expect(writtenBy(fromOwner), url).toBe('rust')
      expect(writtenBy(fromDatabase), url).toBe('rust')
      expect(fromOwner.status, url).toBe(200)
      expect(differences(fromDatabase, fromOwner), url).toEqual([])
    }
  })

  it('broadcasts lint, approval and frame mutations once with the right actor', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${rust.port}/ws`, {
      headers: { Cookie: owner.header() },
    })
    const messages: RoomMessage[] = []
    let closed: number | undefined
    ws.on('message', (data) => messages.push(JSON.parse(String(data)) as RoomMessage))
    ws.on('error', () => {})
    ws.on('close', (code) => (closed = code))
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`room did not open: ${closed}`)), 8000)
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'join', canvasId: LIVE_CANVAS, clientId: 'visitor-live' }))
      })
      const check = setInterval(() => {
        if (messages.some((message) => message.type === 'init')) {
          clearInterval(check)
          clearTimeout(timer)
          resolve()
        }
      }, 10)
    })
    const frameMessages = () => messages.filter((message) => message.type.startsWith('frame:'))
    const startCount = frameMessages().length
    expect(startCount).toBe(0)

    const lint = await call(rust.port, 'PUT', '/api/frames/live-1/lint', owner.header(), {
      lint: {
        score: 91,
        errors: 0,
        warnings: 1,
        issues: [],
        checkedAt: 500,
        doc: lintDocKey('<p>live</p>', 640, 480),
      },
      actor: { clientId: 'tab-lint' },
    })
    expect(lint.status).toBe(200)
    await until(() => frameMessages().length === 1, 'frame:lint')
    expect(frameMessages()[0]).toEqual({
      type: 'frame:lint',
      frameId: 'live-1',
      lint: {
        score: 91,
        errors: 0,
        warnings: 1,
        issues: [],
        checkedAt: 500,
        doc: lintDocKey('<p>live</p>', 640, 480),
      },
      actor: {
        name: 'Owner Frames',
        kind: 'user',
        color: colorFor('Owner Frames'),
        clientId: 'tab-lint',
      },
    })

    const approval = await call(rust.port, 'PUT', '/api/frames/live-1/approval', owner.header(), {
      expectedUpdatedAt: 3000,
      statusId: 'review',
      actor: { clientId: 'tab-app' },
    })
    expect(approval.status).toBe(200)
    await until(() => frameMessages().length === 2, 'approval frame:updated')
    const approved = frameMessages()[1]!
    expect(approved.type).toBe('frame:updated')
    expect((approved.frame as { approval: { statusId: string } }).approval.statusId).toBe('review')
    expect(approved.actor).toEqual({
      name: 'Owner Frames',
      kind: 'user',
      color: colorFor('Owner Frames'),
    })
    expect(approved.actor).not.toHaveProperty('clientId')
    const updatedAt = (jsonOf(approval) as { updatedAt: number }).updatedAt

    const patched = await call(rust.port, 'PATCH', '/api/frames/live-1', owner.header(), {
      expectedUpdatedAt: updatedAt,
      html: '<p>live2</p>',
      actor: { clientId: 'tab-patch' },
    })
    expect(patched.status).toBe(200)
    await until(() => frameMessages().length === 3, 'patch frame:updated')
    expect(frameMessages()[2]).toMatchObject({
      type: 'frame:updated',
      actor: {
        name: 'Owner Frames',
        kind: 'user',
        color: colorFor('Owner Frames'),
        clientId: 'tab-patch',
      },
      frame: { id: 'live-1', html: '<p>live2</p>' },
    })

    const created = await call(rust.port, 'POST', `/api/canvases/${LIVE_CANVAS}/frames`, owner.header(), {
      name: 'Born',
      actor: { clientId: 'tab-create' },
    })
    expect(created.status).toBe(200)
    const bornId = (jsonOf(created) as { id: string }).id
    await until(() => frameMessages().length === 4, 'frame:created')
    const creation = frameMessages()[3]!
    expect(creation).toMatchObject({
      type: 'frame:created',
      actor: {
        name: 'Owner Frames',
        kind: 'user',
        color: colorFor('Owner Frames'),
        clientId: 'tab-create',
      },
      frame: { id: bornId, name: 'Born', html: '' },
    })
    expect(creation.frame).not.toHaveProperty('approval')

    const stacked = await call(rust.port, 'PUT', `/api/canvases/${LIVE_CANVAS}/stack`, owner.header(), {
      frames: [
        { id: 'live-1', z: 9 },
        { id: bornId, z: 10 },
      ],
      actor: { clientId: 'tab-stack' },
    })
    expect(stacked.status).toBe(200)
    await until(() => frameMessages().length === 6, 'stack frame:updated')
    expect(
      frameMessages()
        .slice(4, 6)
        .map((message) => (message.frame as { id: string }).id),
    ).toEqual(['live-1', bornId])
    for (const message of frameMessages().slice(4, 6)) {
      expect(message.actor).toMatchObject({ clientId: 'tab-stack' })
    }

    const deleted = await call(rust.port, 'DELETE', `/api/frames/${bornId}`, owner.header(), {
      actor: { clientId: 'tab-del' },
    })
    expect(deleted.status).toBe(200)
    await until(() => frameMessages().length === 7, 'frame:deleted')
    expect(frameMessages()[6]).toEqual({
      type: 'frame:deleted',
      frameId: bornId,
      actor: {
        name: 'Owner Frames',
        kind: 'user',
        color: colorFor('Owner Frames'),
        clientId: 'tab-del',
      },
    })
    expect(frameMessages()).toHaveLength(7)
    ws.close()
  })

  it('serializes two concurrent frame edits without losing either', async () => {
    const [first, second] = await Promise.all([
      call(rust.port, 'PATCH', '/api/frames/conc-1', owner.header(), {
        expectedUpdatedAt: 4000,
        name: 'Winner A',
      }),
      call(rust.port, 'PATCH', '/api/frames/conc-1', owner.header(), {
        expectedUpdatedAt: 4000,
        name: 'Winner B',
      }),
    ])
    expect([first.status, second.status].sort()).toEqual([200, 409])
    const winner = first.status === 200 ? first : second
    const winnerName = (jsonOf(winner) as { name: string }).name
    let rows = await q(`select name, updated_at from frames where id = 'conc-1'`)
    expect(rows[0]?.name).toBe(winnerName)
    expect(Number(rows[0]?.updated_at)).toBeGreaterThan(4000)

    const [renamed, redesigned] = await Promise.all([
      call(rust.port, 'PATCH', '/api/frames/conc-1', owner.header(), { name: 'Both', x: 77 }),
      call(rust.port, 'PATCH', '/api/frames/conc-1', owner.header(), { html: '<p>both</p>' }),
    ])
    expect([renamed.status, redesigned.status]).toEqual([200, 200])
    rows = await q(`select name, x, html from frames where id = 'conc-1'`)
    expect(rows[0]).toMatchObject({ name: 'Both', x: 77, html: '<p>both</p>' })
    const versions = await q(`select html from frame_versions where frame_id = 'conc-1' order by saved_at asc, id`)
    expect(versions).toEqual([{ html: '<p>conc</p>' }])
  })

  it('serves every URL variant Express accepts through Rust, with no stale owner state', async () => {
    const loaded = await call(rust.port, 'GET', '/api/frames/var-1', owner.header())
    expect(loaded.status).toBe(200)
    expect((jsonOf(loaded) as { name: string }).name).toBe('Variant One')

    for (const [label, method, url, body] of [
      ['get', 'GET', '/API/Frames/var-1/?x=1', undefined],
      ['patch-case-slash', 'PATCH', '/API/Frames/var-1/', { name: 'Slash', html: '<b>slash</b>' }],
      ['patch-percent', 'PATCH', '/api/frames/%76ar-2', { name: 'Percent' }],
      ['patch-upper', 'PATCH', '/API/FRAMES/var-3', { name: 'Case' }],
      ['lint', 'PUT', '/API/Frames/%76ar-1/Lint/', { lint: { score: 95, errors: 0, warnings: 0, issues: [] } }],
    ] as const) {
      const answer = await call(rust.port, method, url, owner.header(), body)
      expect(writtenBy(answer), label).toBe('rust')
      expect(answer.status, label).toBe(200)
    }
    const create = await call(rust.port, 'POST', '/API/Canvases/frames-variants/Frames/', owner.header(), {
      name: 'Via Variant',
      html: '<p>v</p>',
    })
    expect(writtenBy(create)).toBe('rust')
    expect(create.status).toBe(200)
    const createdId = (jsonOf(create) as { id: string }).id
    const patched = await call(rust.port, 'GET', '/api/frames/var-1', owner.header())
    expect(jsonOf(patched)).toMatchObject({ name: 'Slash', html: '<b>slash</b>' })
    const again = await call(rust.port, 'PATCH', '/api/frames/var-1', owner.header(), { x: 9 })
    expect(again.status).toBe(200)
    const afterPlain = await call(rust.port, 'GET', '/api/frames/var-1', owner.header())
    expect(jsonOf(afterPlain)).toMatchObject({ name: 'Slash', html: '<b>slash</b>', x: 9 })
    const latest = (jsonOf(afterPlain) as { updatedAt: number }).updatedAt

    const stack = await call(rust.port, 'PUT', '/api/Canvases/frames-variants/STACK/', owner.header(), {
      frames: [{ id: 'var-1', z: 5 }],
    })
    expect(writtenBy(stack)).toBe('rust')
    expect(stack.status).toBe(200)
    const afterStack = await call(rust.port, 'GET', '/api/frames/var-1', owner.header())
    const stackAt = (jsonOf(afterStack) as { updatedAt: number }).updatedAt
    expect(stackAt).toBeGreaterThanOrEqual(latest)

    const approval = await call(rust.port, 'PUT', '/API/Frames/var-1/Approval/', owner.header(), {
      expectedUpdatedAt: stackAt,
      statusId: 'review',
    })
    expect(writtenBy(approval)).toBe('rust')
    expect(approval.status).toBe(200)

    const restore = await call(rust.port, 'POST', '/API/Frames/var-2/Versions/var-v/RESTORE/', owner.header(), {})
    expect(writtenBy(restore)).toBe('rust')
    expect(restore.status).toBe(200)
    const restored = await q(`select name, html from frames where id = 'var-2'`)
    expect(restored[0]).toMatchObject({ name: 'Percent', html: '<p>restored variant</p>' })

    const deleted = await call(rust.port, 'DELETE', '/API/Frames/var-3/', owner.header(), {})
    expect(writtenBy(deleted)).toBe('rust')
    expect(deleted.status).toBe(200)

    const rows = await q(
      `select id, name, html, x, z, approval::text as approval, lint::text as lint
       from frames where canvas_id = $1 order by id`,
      [VARIANT_CANVAS],
    )
    expect(rows.map((row) => row.id).sort()).toEqual(['var-1', 'var-2', createdId].sort())
    const varied = rows.find((row) => row.id === 'var-1')!
    expect(varied).toMatchObject({ name: 'Slash', html: '<b>slash</b>', x: 9, z: 5 })
    expect(JSON.parse(String(varied.approval))).toMatchObject({ statusId: 'review', category: 'review' })
    expect(JSON.parse(String(varied.lint))).toMatchObject({ score: 95 })
    const created = rows.find((row) => row.id === createdId)!
    expect(created).toMatchObject({ name: 'Via Variant', html: '<p>v</p>' })
    expect((await q(`select name, html from frames where id = 'var-2'`))[0]).toMatchObject({
      name: 'Percent',
      html: '<p>restored variant</p>',
    })

    for (const url of ['/API/Agent-Preferences/', '/API/Notifications/', '/API/Agent-Keys/']) {
      const answer = await send(rust.port, 'GET', url, { cookie: owner.header() })
      expect(writtenBy(answer), url).toBe('rust')
      expect(answer.status, url).toBe(200)
    }
  })

  it('reads request bodies with Express json rules', async () => {
    const script = async (port: number) => {
      const answers: Answer[] = []
      answers.push(await rawCall(port, 'PATCH', '/api/frames/body-1', owner.header(), '{"name":"plain"}', 'text/plain'))
      answers.push(await rawCall(port, 'PATCH', '/api/frames/body-1', owner.header(), '{"name":"untyped"}'))
      answers.push(await rawCall(port, 'PATCH', '/api/frames/body-1', owner.header(), '3', 'application/json'))
      answers.push(await rawCall(port, 'PATCH', '/api/frames/body-1', owner.header(), '{"x":', 'application/json'))
      const typed = await call(port, 'PATCH', '/api/frames/body-1', owner.header(), { name: 'Typed' })
      answers.push(typed)
      return answers
    }
    const nodeAnswers = await script(node.port)
    await drain()
    const nodeRead = await readCanvas(BODY_CANVAS)
    const nodeDb = normalizedCanvas(nodeRead, {
      versionIds: new Set(nodeRead.versions.map((row) => String(row.id))),
    })
    await resetCanvas(BODY_CANVAS)
    const rustAnswers = await script(rust.port)
    const rustDb = normalizedCanvas(await readCanvas(BODY_CANVAS))
    for (let i = 0; i < nodeAnswers.length; i++) {
      expect(writtenBy(rustAnswers[i]!), `answer ${i}`).toBe('rust')
      expect(rustAnswers[i]!.status, `answer ${i}`).toBe(nodeAnswers[i]!.status)
      if (nodeAnswers[i]!.status === 200) {
        expect(mask(jsonOf(rustAnswers[i]!)), `answer ${i}`).toEqual(mask(jsonOf(nodeAnswers[i]!)))
      }
    }
    expect(nodeAnswers.map((a) => a.status)).toEqual([200, 200, 400, 400, 200])
    expect(jsonOf(rustAnswers[0]!)).toMatchObject({ name: 'Body' })
    expect(jsonOf(rustAnswers[1]!)).toMatchObject({ name: 'Body' })
    expect(jsonOf(rustAnswers[2]!)).toEqual({ error: 'invalid JSON' })
    expect(jsonOf(rustAnswers[3]!)).toEqual({ error: 'invalid JSON' })
    expect(jsonOf(rustAnswers[4]!)).toMatchObject({ name: 'Typed' })
    expect(rustDb.frames[0]).toMatchObject({ name: 'Typed' })
    expect(mask(rustDb)).toEqual(mask(nodeDb))
  })

  it('delivers room messages for HTML above the old 2 MB emit limit', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${rust.port}/ws`, {
      headers: { Cookie: owner.header() },
      maxPayload: 64 * 1024 * 1024,
    })
    const messages: RoomMessage[] = []
    ws.on('message', (data) => messages.push(JSON.parse(String(data)) as RoomMessage))
    ws.on('error', () => {})
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('room did not open')), 8000)
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'join', canvasId: BIG_CANVAS, clientId: 'big-client' }))
      })
      const check = setInterval(() => {
        if (messages.some((message) => message.type === 'init')) {
          clearInterval(check)
          clearTimeout(timer)
          resolve()
        }
      }, 10)
    })
    for (const mb of [2.2, 5]) {
      const before = messages.length
      const html = 'y'.repeat(Math.round(mb * 1024 * 1024))
      const answer = await call(rust.port, 'PATCH', '/api/frames/big-1', owner.header(), { html })
      expect(answer.status, `${mb} MB`).toBe(200)
      const found = await until(
        () =>
          messages.slice(before).find((message) => message.type === 'frame:updated') as
            (RoomMessage & { frame: { html: string } }) | undefined,
        `frame:updated for ${mb} MB`,
        15_000,
      )
      expect(found.frame.html.length, `${mb} MB`).toBe(html.length)
    }
    ws.close()
  })

  it('refuses a sign-off while the frame is streaming, and accepts a review step', async () => {
    for (let i = 1; i <= 4; i++) {
      const appended = await call(node.port, 'POST', `/api/frames/stream-${i}/append`, owner.header(), {
        html_chunk: '<div>part',
        start: true,
      })
      expect(appended.status, `append stream-${i}`).toBe(200)
    }
    await drain()
    const current = async (id: string) => {
      const row = await q(`select updated_at from frames where id = $1`, [id])
      return Number(row[0]!.updated_at)
    }
    const message = 'Wait for the design to finish before approving it.'
    const nodeBlocked = await call(node.port, 'PUT', '/api/frames/stream-1/approval', owner.header(), {
      expectedUpdatedAt: await current('stream-1'),
      statusId: 'approved',
    })
    expect(nodeBlocked.status).toBe(409)
    expect(jsonOf(nodeBlocked)).toEqual({ error: message })
    const rustBlocked = await call(rust.port, 'PUT', '/api/frames/stream-2/approval', owner.header(), {
      expectedUpdatedAt: await current('stream-2'),
      statusId: 'approved',
    })
    expect(writtenBy(rustBlocked)).toBe('rust')
    expect(rustBlocked.status).toBe(409)
    expect(jsonOf(rustBlocked)).toEqual({ error: message })
    expect((await q(`select approval::text as approval from frames where id = 'stream-2'`))[0]?.approval).toBeNull()

    const nodeReview = await call(node.port, 'PUT', '/api/frames/stream-3/approval', owner.header(), {
      expectedUpdatedAt: await current('stream-3'),
      statusId: 'review',
    })
    expect(nodeReview.status).toBe(200)
    const rustReview = await call(rust.port, 'PUT', '/api/frames/stream-4/approval', owner.header(), {
      expectedUpdatedAt: await current('stream-4'),
      statusId: 'review',
    })
    expect(writtenBy(rustReview)).toBe('rust')
    expect(rustReview.status).toBe(200)
    expect(mask({ ...(jsonOf(rustReview) as Record<string, unknown>), id: 'stream-3', name: 'stream-3' })).toEqual(
      mask(jsonOf(nodeReview)),
    )
  })

  it('keeps broadcasts ordered outside the canvas queue when Node is slow', async () => {
    const received: { url: string; body: string }[] = []
    let releaseFirst: (() => void) | undefined
    const fake = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        if (req.method === 'POST' && req.url?.startsWith('/internal/rooms/')) {
          received.push({ url: req.url, body })
          if (received.length === 1) {
            releaseFirst = () => {
              res.statusCode = 204
              res.end()
            }
          } else {
            res.statusCode = 204
            res.end()
          }
          return
        }
        res.statusCode = 204
        res.end()
      })
    })
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
    const fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`
    const slow = await startRust(binary!, { env: ownerEnv({ NODE_SERVER_URL: fakeUrl }) })
    try {
      const timed = async (work: () => Promise<Answer>) => {
        const started = Date.now()
        const answer = await work()
        return { answer, ms: Date.now() - started }
      }
      expect((await call(slow.port, 'GET', '/api/frames/qs-1', owner.header())).status).toBe(200)
      const first = await timed(() => call(slow.port, 'PATCH', '/api/frames/qs-1', owner.header(), { name: 'First' }))
      expect(first.answer.status).toBe(200)
      expect(first.ms).toBeLessThan(1000)
      const second = await timed(() => call(slow.port, 'PATCH', '/api/frames/qs-2', owner.header(), { name: 'Second' }))
      expect(second.answer.status).toBe(200)
      expect(second.ms).toBeLessThan(1000)
      const read = await timed(() => call(slow.port, 'GET', '/api/frames/qs-2', owner.header()))
      expect(read.answer.status).toBe(200)
      expect(read.ms).toBeLessThan(1000)
      expect(jsonOf(read.answer)).toMatchObject({ name: 'Second' })
      const stack = await timed(() =>
        call(slow.port, 'PUT', `/api/canvases/${QUEUE_SLOW_CANVAS}/stack`, owner.header(), {
          frames: Array.from({ length: 40 }, (_, i) => ({ id: `qs-${i + 1}`, z: 100 + i })),
        }),
      )
      expect(stack.answer.status).toBe(200)
      expect(stack.ms).toBeLessThan(1000)
      await until(() => received.length === 1, 'the first held emit')
      expect(releaseFirst).toBeDefined()
      releaseFirst!()
      await until(() => received.length >= 3, 'the queued emits', 5000)
      const bodies = received.map((entry) => JSON.parse(entry.body) as { messages: Record<string, unknown>[] })
      expect(
        received.every(
          (entry) =>
            entry.url.startsWith('/internal/rooms/') &&
            decodeURIComponent(entry.url) === `/internal/rooms/${QUEUE_SLOW_CANVAS}/emit`,
        ),
      ).toBe(true)
      expect(bodies[0]!.messages).toHaveLength(1)
      expect(bodies[0]!.messages[0]).toMatchObject({
        type: 'frame:updated',
        frame: { id: 'qs-1', name: 'First' },
      })
      expect(bodies[1]!.messages[0]).toMatchObject({
        type: 'frame:updated',
        frame: { id: 'qs-2', name: 'Second' },
      })
      expect(bodies[2]!.messages).toHaveLength(40)
      expect(bodies[2]!.messages.map((message) => (message.frame as { id: string }).id)).toEqual(
        Array.from({ length: 40 }, (_, i) => `qs-${i + 1}`),
      )
    } finally {
      slow.child.kill()
      fake.closeAllConnections()
      fake.close()
    }
  })

  it('never lets a mute Node block writes or reads, and bounds its room queue', async () => {
    const mute = createServer((req) => {
      req.resume()
    })
    await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve))
    const muteUrl = `http://127.0.0.1:${(mute.address() as { port: number }).port}`
    const hung = await startRust(binary!, { env: ownerEnv({ NODE_SERVER_URL: muteUrl }) })
    try {
      expect((await call(hung.port, 'GET', '/api/frames/mute-1', owner.header())).status).toBe(200)
      const started = Date.now()
      for (let i = 0; i < 80; i++) {
        const answer = await call(hung.port, 'PATCH', '/api/frames/mute-1', owner.header(), {
          name: `Muted ${i}`,
        })
        expect(answer.status, `muted ${i}`).toBe(200)
      }
      expect(Date.now() - started).toBeLessThan(5000)
      const stack = await call(hung.port, 'PUT', `/api/canvases/${MUTE_CANVAS}/stack`, owner.header(), {
        frames: [
          { id: 'mute-1', z: 9 },
          { id: 'mute-2', z: 10 },
        ],
      })
      expect(stack.status).toBe(200)
      const readStarted = Date.now()
      const read = await call(hung.port, 'GET', '/api/frames/mute-1', owner.header())
      expect(read.status).toBe(200)
      expect(Date.now() - readStarted).toBeLessThan(1000)
      expect(jsonOf(read)).toMatchObject({ name: 'Muted 79', z: 9 })
      expect((await q(`select name from frames where id = 'mute-1'`))[0]?.name).toBe('Muted 79')
      await until(() => hung.log().includes('queue full'), 'the bounded queue to drop')
    } finally {
      hung.child.kill()
      mute.closeAllConnections()
      mute.close()
    }
  })

  it('routes write variants of the other Rust-owned routes to Rust too', async () => {
    const expectRust = (answer: Answer, label: string, status = 200) => {
      expect(writtenBy(answer), label).toBe('rust')
      expect(answer.status, `${label}: ${answer.body.slice(0, 200)}`).toBe(status)
      return answer
    }

    expectRust(
      await call(rust.port, 'PUT', '/API/Agent-Preferences/Favorites/', owner.header(), {
        favorites: [{ provider: 'chatgpt', model: 'gpt-5' }],
      }),
      'favorites',
    )
    const pick = expectRust(
      await call(rust.port, 'PUT', '/api/AGENT-PREFERENCES/LAST-PICK/', owner.header(), {
        pick: { provider: 'chatgpt', model: 'gpt-5' },
      }),
      'last-pick',
    )
    expect(jsonOf(pick)).toMatchObject({ lastPick: { provider: 'chatgpt', model: 'gpt-5' } })

    const notif = expectRust(
      await call(rust.port, 'PUT', '/API/Notifications/', owner.header(), { commentEmails: false }),
      'notifications',
    )
    expect(jsonOf(notif)).toMatchObject({ commentEmails: false })

    expectRust(
      await call(rust.port, 'PUT', '/API/Local-Agent/', owner.header(), { enabled: true, model: 'sonnet' }),
      'local-agent',
    )
    expectRust(
      await call(rust.port, 'PUT', '/API/Local-Agent/ACP/Devin/', owner.header(), {
        enabled: true,
        model: 'swe-2-1',
      }),
      'devin',
    )
    const claudeRow = await q(`select enabled, model from local_agent_preferences where user_id = $1`, [ownerId])
    expect(claudeRow[0]).toMatchObject({ enabled: true, model: 'sonnet' })
    const devinRow = await q(
      `select agent, enabled, model from acp_agent_preferences where user_id = $1 and agent = 'devin'`,
      [ownerId],
    )
    expect(devinRow[0]).toMatchObject({ agent: 'devin', enabled: true, model: 'swe-2-1' })

    await q(
      `insert into model_accounts (user_id, kind, enabled, email, custom, connected_at, updated_at)
       values ($1, 'openai-key', true, 'owner@frames.test', null, 1, 1)`,
      [ownerId],
    )
    const chosen = expectRust(
      await call(rust.port, 'PUT', '/API/Agent-Runners/Default/', owner.header(), { provider: 'openai-key' }),
      'agent-default',
    )
    expect(jsonOf(chosen)).toMatchObject({ default: 'openai-key' })
    expect((await q(`select provider from agent_defaults where user_id = $1`, [ownerId]))[0]).toMatchObject({
      provider: 'openai-key',
    })

    const key = expectRust(
      await call(rust.port, 'POST', '/API/Agent-Keys/', owner.header(), { name: 'Variant Key' }),
      'agent-key-create',
    )
    const keyId = (jsonOf(key) as { id: string }).id
    expectRust(await call(rust.port, 'DELETE', `/API/Agent-Keys/${keyId}/`, owner.header()), 'agent-key-delete')
    expect(await q(`select id from agent_keys where id = $1`, [keyId])).toEqual([])

    const created = expectRust(
      await call(rust.port, 'POST', '/API/Workspaces/', owner.header(), { name: 'Variant Studio' }),
      'workspace-create',
    )
    const workspaceId = (jsonOf(created) as { id: string }).id
    const encodedWorkspace = `%${workspaceId.charCodeAt(0).toString(16).padStart(2, '0')}${workspaceId.slice(1)}`
    expectRust(
      await call(rust.port, 'PATCH', `/API/Workspaces/${encodedWorkspace}/`, owner.header(), {
        name: 'Variant Studio 2',
      }),
      'workspace-rename',
    )
    expectRust(
      await call(rust.port, 'PUT', `/API/Workspaces/${workspaceId}/Frame-Statuses/`, owner.header(), {
        statuses: [
          { id: 'todo', name: 'Todo', color: '#111111', category: 'draft' },
          { id: 'check', name: 'Check', color: '#222222', category: 'review' },
          { id: 'ship', name: 'Ship', color: '#333333', category: 'approved' },
          { id: 'live', name: 'Live', color: '#444444', category: 'done' },
        ],
      }),
      'workspace-statuses',
    )
    expectRust(
      await call(rust.port, 'POST', `/api/Workspaces/${workspaceId}/Members/`, owner.header(), {
        email: 'other@frames.test',
      }),
      'workspace-member-add',
    )
    expectRust(
      await call(rust.port, 'PATCH', `/API/Workspaces/${workspaceId}/Members/${otherId}/`, owner.header(), {
        role: 'admin',
      }),
      'workspace-member-role',
    )
    expectRust(
      await call(rust.port, 'DELETE', `/API/Workspaces/${workspaceId}/Members/${otherId}/`, owner.header()),
      'workspace-member-remove',
    )
    const invited = expectRust(
      await call(rust.port, 'POST', `/api/Workspaces/${workspaceId}/members`, owner.header(), {
        email: 'variant-invite@frames.test',
      }),
      'workspace-invite-create',
    )
    const inviteId = (jsonOf(invited) as { invite: { id: string } }).invite.id
    expectRust(
      await call(rust.port, 'DELETE', `/API/Workspaces/${workspaceId}/Invites/${inviteId}/`, owner.header()),
      'workspace-invite-delete',
    )
    expectRust(await call(rust.port, 'DELETE', `/API/Workspaces/${workspaceId}/`, owner.header()), 'workspace-delete')
    expect(await q(`select id from workspaces where id = $1`, [workspaceId])).toEqual([])
  })

  it('delivers every room message of a stack larger than the queue budget', async () => {
    const { ws, messages } = await room(node.port, FAT_CANVAS)
    const before = messages.length
    const stack = await call(rust.port, 'PUT', `/api/canvases/${FAT_CANVAS}/stack`, owner.header(), {
      frames: Array.from({ length: 60 }, (_, i) => ({ id: `fat-${i}`, z: 1000 - i })),
    })
    expect(stack.status).toBe(200)
    const got = (await until(
      () => {
        const updated = messages.slice(before).filter((message) => message.type === 'frame:updated') as (RoomMessage & {
          frame: { id: string }
        })[]
        return updated.length >= 60 ? updated : undefined
      },
      'all 60 stack room messages',
      20_000,
    )) as (RoomMessage & { frame: { id: string } })[]
    await nap(300)
    const all = messages.slice(before).filter((message) => message.type === 'frame:updated') as (RoomMessage & {
      frame: { id: string }
    })[]
    expect(all).toHaveLength(60)
    expect(new Set(all.map((message) => message.frame.id)).size).toBe(60)
    expect(all.map((message) => message.frame.id)).toEqual(Array.from({ length: 60 }, (_, i) => `fat-${i}`))
    expect(got.at(-1)?.frame.id).toBe('fat-59')
    const z = await q(`select id, z from frames where id in ('fat-0', 'fat-59') order by id`)
    expect(z).toEqual([
      { id: 'fat-0', z: 1000 },
      { id: 'fat-59', z: 941 },
    ])
    ws.close()
  })

  it('asks Node about streaming before the queue so a mute Node only delays sign-off', async () => {
    const mute = createServer((req) => {
      req.resume()
    })
    await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve))
    const muteUrl = `http://127.0.0.1:${(mute.address() as { port: number }).port}`
    const hung = await startRust(binary!, { env: ownerEnv({ NODE_SERVER_URL: muteUrl }) })
    try {
      const loaded = await call(hung.port, 'GET', '/api/frames/hang-0', owner.header())
      expect(loaded.status).toBe(200)
      const at = (jsonOf(loaded) as { updatedAt: number }).updatedAt
      const started = Date.now()
      const signOffs = [0, 1, 2].map(() =>
        call(hung.port, 'PUT', '/api/frames/hang-0/approval', owner.header(), {
          expectedUpdatedAt: at,
          statusId: 'approved',
        }),
      )
      await nap(200)
      const patchStart = Date.now()
      const patched = await call(hung.port, 'PATCH', '/api/frames/hang-5', owner.header(), {
        name: 'During sign-off',
      })
      expect(patched.status).toBe(200)
      expect(Date.now() - patchStart).toBeLessThan(1500)
      const readStart = Date.now()
      const read = await call(hung.port, 'GET', '/api/frames/hang-5', owner.header())
      expect(read.status).toBe(200)
      expect(Date.now() - readStart).toBeLessThan(1500)
      expect(jsonOf(read)).toMatchObject({ name: 'During sign-off' })
      const answers = await Promise.all(signOffs)
      const elapsed = Date.now() - started
      for (const answer of answers) {
        expect(writtenBy(answer)).toBe('rust')
        expect(answer.status).toBe(503)
        expect(jsonOf(answer)).toEqual({ error: 'the edit was not saved, try again' })
      }
      expect(elapsed).toBeGreaterThanOrEqual(4500)
      expect(elapsed).toBeLessThan(9000)
      const untouched = await q(`select name, approval::text as approval from frames where id = 'hang-0'`)
      expect(untouched[0]?.name).toBe('hang-0')
      expect(untouched[0]?.approval).toBeNull()
      expect((await q(`select name from frames where id = 'hang-5'`))[0]?.name).toBe('During sign-off')
    } finally {
      hung.child.kill()
      mute.closeAllConnections()
      mute.close()
    }
  })
})
