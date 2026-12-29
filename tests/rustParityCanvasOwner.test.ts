/*
 * DIA-59-5: one edit at a time per canvas, a killed Rust server loses no
 * confirmed edit, and Node -> Rust -> Node round trip with the 59-1 drain.
 */
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer as createTcp, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { differences, rustBinary, send, startMiddle, startRust, writtenBy, type RustServer } from './rustParityRig.ts'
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
    DIAZO_TEST_CANVAS_OWNER: '1',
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
      const warm = await edit({
        op: 'rename_token',
        canvasId: CANVAS,
        name: `--missing-${round}`,
        newName: '--warm',
        by: 'W',
        now: BASE,
      })
      expect(warm.status).toBe(404)
      const worker = async () => {
        while (!stopped && next < 4000) {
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
      /* Arm the kill once at least one edit is confirmed, so a slow start
         cannot leave the round with nothing to verify. */
      const started = Date.now()
      const killTimer = setInterval(() => {
        const elapsed = Date.now() - started
        if (elapsed >= wait && (confirmed.length > 0 || elapsed >= wait + 5000)) {
          clearInterval(killTimer)
          if (rust.child.exitCode === null) rust.child.kill('SIGKILL')
        }
      }, 10)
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

describe.skipIf(!binary)('Rust canvas owner keeps memory, evicts idle canvases and reloads after doubts', () => {
  const AUTH_SECRET = 'owner-memory-secret-owner-memory'
  const NOW = 1_820_000_000_000
  const PARITY = 'owner-parity'
  const REFUSE = 'owner-refuse'
  const REPAIR = 'owner-repair'
  const DOUBT = 'owner-doubt'
  const EVICT = 'owner-evict'
  const SLOW_A = 'slow-a'
  const SLOW_B = 'slow-b'
  const BIG = 'owner-big'

  let dir: string
  let versionsFile: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server | undefined
  let person: Client
  let owner: RustServer | undefined
  let reader: RustServer | undefined
  let secret: string

  const json = (value: unknown) => JSON.stringify(value)
  const nodeEnv = () => ({
    DATABASE_URL: database.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH_SECRET,
    CANVAS_VERSIONS_FILE: versionsFile,
    RUST_SERVER_BIN: '',
  })
  const ownerEnv = () => ({
    DATABASE_URL: database.pg.url,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    BETTER_AUTH_URL: node?.base ?? 'http://127.0.0.1:4400',
    CANVAS_VERSIONS_FILE: versionsFile,
    NODE_SERVER_URL: node?.base ?? 'http://127.0.0.1:4400',
    DIAZO_TEST_CANVAS_OWNER: '1',
    DIAZO_TEST_CANVAS_LOAD: '1',
  })

  const insert = async (table: string, row: Record<string, unknown>, jsonb: string[] = []) => {
    const names = Object.keys(row)
    const values = names.map((name) => row[name])
    const marks = names.map((name, i) => (jsonb.includes(name) ? `$${i + 1}::jsonb` : `$${i + 1}`))
    await database.pg.query(
      `insert into ${table} (${names.map((name) => `"${name}"`).join(',')}) values (${marks.join(',')})`,
      values,
    )
  }

  const addCanvas = async (id: string, pages: unknown[], extra: Record<string, unknown> = {}, jsonb: string[] = []) => {
    await insert('canvases', { id, name: id, pages: json(pages), created_at: 100, updated_at: 200, ...extra }, [
      'pages',
      ...jsonb,
    ])
  }

  const addFrame = async (
    id: string,
    canvas: string,
    page: string,
    extra: Record<string, unknown> = {},
    jsonb: string[] = [],
  ) => {
    await insert(
      'frames',
      {
        id,
        canvas_id: canvas,
        page_id: page,
        name: id,
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        html: '',
        created_at: 1,
        updated_at: 2,
        updated_by: 'Seed',
        ...extra,
      },
      jsonb,
    )
  }

  const addToken = async (
    canvas: string,
    name: string,
    value: string,
    extra: Record<string, unknown> = {},
    themes?: unknown,
  ) => {
    await insert(
      'design_tokens',
      {
        canvas_id: canvas,
        name,
        type: 'color',
        value,
        themes: themes === undefined ? null : json(themes),
        order: 1,
        updated_at: 1,
        updated_by: 'Seed',
        ...extra,
      },
      ['themes'],
    )
  }

  const editOn = (port: number, body: unknown) =>
    fetch(`http://127.0.0.1:${port}/internal/canvas-edits`, {
      method: 'POST',
      headers: { 'x-diazo-secret': secret, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

  type Health = {
    budgetBytes: number
    bytes: number
    canvases: number
    loads: number
    evictions: number
    reloadsAfterDoubt: number
    uncertain: number
    queues: { depth: number; maxDepth: number; waitMs: number; maxWaitMs: number; ops: number }
  }
  const healthOn = async (port: number): Promise<Health> => {
    const response = await fetch(`http://127.0.0.1:${port}/internal/canvas-owner/health`, {
      headers: { 'x-diazo-secret': secret },
    })
    expect(response.status).toBe(200)
    return (await response.json()) as Health
  }
  const pinOn = (port: number, canvas: string, pin: 'room' | 'hold', add: boolean) =>
    fetch(`http://127.0.0.1:${port}/internal/canvas-owner/${canvas}/${pin}`, {
      method: add ? 'POST' : 'DELETE',
      headers: { 'x-diazo-secret': secret },
    })

  const open = (port: number, url: string) => send(port, 'GET', url, { cookie: person.header() })
  const commentsOn = (port: number, canvas: string) =>
    send(port, 'GET', `/internal/test/canvases/${canvas}/comments`, { 'x-diazo-secret': secret })
  const memoryEqualsDb = async (canvas: string, query = '', port = owner!.port) => {
    const url = `/api/canvases/${canvas}${query}`
    const [fromMemory, fromDatabase] = [await open(port, url), await open(reader!.port, url)]
    expect(fromMemory.status).toBe(200)
    expect(writtenBy(fromMemory)).toBe('rust')
    expect(writtenBy(fromDatabase)).toBe('rust')
    expect(differences(fromDatabase, fromMemory), `${canvas}${query}`).toEqual([])
    return JSON.parse(Buffer.from(fromMemory.body, 'latin1').toString()) as Record<string, unknown>
  }
  const commentsEqualDb = async (canvas: string) => {
    const [fromMemory, fromDatabase] = [await commentsOn(owner!.port, canvas), await commentsOn(reader!.port, canvas)]
    expect(fromMemory.status).toBe(200)
    expect(differences(fromDatabase, fromMemory)).toEqual([])
  }

  const slowProxy = async () => {
    const target = new URL(database.pg.url)
    const sockets = new Set<Socket>()
    let delay = 0
    let waiting = 0
    const stats = { maxWaiting: 1 }
    const proxy = createTcp((client) => {
      const up = connect(Number(target.port), '127.0.0.1')
      sockets.add(client)
      sockets.add(up)
      const close = () => {
        client.destroy()
        up.destroy()
        sockets.delete(client)
        sockets.delete(up)
      }
      client.on('error', close)
      up.on('error', close)
      client.on('close', close)
      up.on('close', close)
      client.on('data', (chunk) => {
        const forward = () => {
          if (up.writable) up.write(chunk)
        }
        if (delay > 0) {
          waiting++
          stats.maxWaiting = Math.max(stats.maxWaiting, waiting)
          setTimeout(() => {
            waiting--
            forward()
          }, delay)
        } else forward()
      })
      up.on('data', (chunk) => {
        if (client.writable) client.write(chunk)
      })
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const url = new URL(database.pg.url)
    url.port = String((proxy.address() as AddressInfo).port)
    return {
      url: url.href,
      stats,
      setDelay: (ms: number) => {
        delay = ms
      },
      reset: () => {
        stats.maxWaiting = 1
        waiting = 0
      },
      close: () => {
        for (const socket of sockets) socket.destroy()
        proxy.close()
      },
    }
  }

  const seed = async () => {
    await addCanvas(
      PARITY,
      [
        { id: `${PARITY}:p1`, name: 'Page 1', startFrameId: 'frame-1', background: '#fff' },
        { id: `${PARITY}:p2`, name: 'Page 2', background: '#000' },
      ],
      {
        guides: json([
          { id: 'g1', pageId: `${PARITY}:p1`, axis: 'v', at: 10 },
          { id: 'g2', pageId: `${PARITY}:p2`, axis: 'h', at: 20 },
        ]),
        token_themes: json(['light', 'dark']),
        description: 'parity',
        category: 'app',
        copy_count: 2,
      },
      ['guides', 'token_themes'],
    )
    await addFrame(
      'frame-1',
      PARITY,
      `${PARITY}:p1`,
      {
        name: 'One',
        x: 10,
        y: 20,
        width: 1440,
        height: 900,
        html: '<div class="x">/a/asset-a.png /a/asset-b.svg</div>',
        created_at: 1000,
        updated_at: 1100,
        z: 1,
        approval: json({
          statusId: 'approved',
          category: 'approved',
          status: 'approved',
          byName: 'Vera',
          at: 123,
          '10': 3,
          '2': 4,
        }),
        lint: json({ issues: [], count: 0, '10': 'x', '2': 'y' }),
        checks: json({ responsive: true }),
      },
      ['approval', 'lint', 'checks'],
    )
    await addFrame('frame-2', PARITY, `${PARITY}:p1`, {
      name: 'Two',
      x: 1500,
      y: 20,
      width: 640,
      height: 480,
      created_at: 1001,
      updated_at: 1101,
      z: 2,
    })
    await addFrame('frame-3', PARITY, `${PARITY}:p2`, {
      name: 'Three',
      created_at: 1002,
      updated_at: 1102,
    })
    await addFrame('history-frame', PARITY, `${PARITY}:p2`, {
      name: 'History',
      created_at: 1004,
      updated_at: 1104,
    })
    await database.pg.query(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind)
       select 'hist-' || lpad(g::text, 2, '0'), 'history-frame', $1, 'v' || g, 1440, 900, g, 'Seed', 'user'
       from generate_series(1, 50) g`,
      [PARITY],
    )
    await database.pg.query(
      `insert into run_frames (run_id, frame_id, canvas_id, name, before_version_id, decision, touched_at)
       values ('run-old', 'history-frame', $1, 'History', 'hist-01', 'pending', 1)`,
      [PARITY],
    )
    await addToken(
      PARITY,
      '--ink',
      '#111',
      { order: 1, updated_at: 10, description: 'ink' },
      { light: '#111', dark: '#eee' },
    )
    await addToken(PARITY, '--accent', '#f00', { order: 2, updated_at: 10, description: 'accent' }, { light: '#f00' })
    await insert(
      'components',
      {
        canvas_id: PARITY,
        id: 'comp-1',
        name: 'Card',
        description: 'old',
        template: '<div></div>',
        css: '.x{}',
        raw_css: '.x {}',
        head: json(['<style></style>']),
        props: json([{ name: 'title', type: 'string' }]),
        slots: json([{ name: 'default' }]),
        rev: 1,
        main_frame_id: null,
        code: null,
        source: null,
        history: json([{ rev: 1, n: 1, nested: { b: 1, a: 2 } }]),
        created_at: 1,
        updated_at: 2,
        updated_by: 'Seed',
      },
      ['head', 'props', 'slots', 'history'],
    )
    await insert('reviews', {
      id: 'rev-open',
      canvas_id: PARITY,
      page_id: `${PARITY}:p1`,
      status: 'sent',
      author_name: 'Vera',
      created_at: 1,
    })
    await insert('reviews', {
      id: 'rev-done',
      canvas_id: PARITY,
      page_id: `${PARITY}:p1`,
      status: 'done',
      author_name: 'Vera',
      created_at: 2,
    })
    await insert(
      'comments',
      {
        id: 'comment-1',
        canvas_id: PARITY,
        frame_id: 'frame-1',
        element_id: 'el-1',
        element_origin: json({ x: 1, y: 2.5, nested: { b: 1, a: 2 }, '10': 1 }),
        snippet: 'snippet',
        page_id: `${PARITY}:p1`,
        x: 10.5,
        y: 20,
        from_name: 'Vera',
        from_user_id: 'u-1',
        text: 'old text',
        at: 10,
        for_agent: true,
        target_agent: 'Diazo',
        claimed_by: 'doop',
        claimed_at: 11,
        ink: json({
          color: 'red',
          strokes: [],
          bbox: { x: 0, y: 0, width: 10, height: 10 },
          extra: { b: 1, a: 2 },
          '10': 1,
        }),
        intent: 'fix',
        targets: json([{ kind: 'element', selector: '.a', relation: 'points', n: 1 }]),
        refs: json([{ type: 'url', value: 'x', n: 1 }]),
        review_id: 'rev-open',
        time_start: 0,
        time_end: 3.5,
      },
      ['element_origin', 'ink', 'targets', 'refs'],
    )
    await insert('comments', {
      id: 'comment-2',
      canvas_id: PARITY,
      snippet: '',
      from_name: 'Vera',
      text: 'second',
      at: 400,
    })
    await insert(
      'guidelines',
      {
        canvas_id: PARITY,
        name: 'Design.md',
        markdown: '# hi',
        title: 'Design',
        updated_at: 5,
        updated_by: 'Seed',
        x: 1.5,
        y: 2.5,
      },
      [],
    )
    await insert('memory_references', {
      id: 'ref-1',
      canvas_id: PARITY,
      frame_id: 'frame-1',
      title: 'Ref',
      html: '<p>ref</p>',
      width: 10,
      height: 10,
      pinned_by: 'Seed',
      pinned_at: 5,
    })
    await insert(
      'compositions',
      {
        id: 'motion-1',
        canvas_id: PARITY,
        page_id: `${PARITY}:p1`,
        duration: 1,
        fps: 30,
        width: 10,
        height: 10,
        poster_time: 0,
        tracks: json([1.5, { b: 2, a: 1 }]),
        revision: 1,
        created_at: 1,
        updated_at: 1,
        updated_by: 'Seed',
      },
      ['tracks'],
    )

    await addCanvas(REFUSE, [{ id: `${REFUSE}:p1`, name: 'P1' }])
    await addFrame('rf1', REFUSE, `${REFUSE}:p1`, { name: 'Refuse Frame', html: '<p>rf</p>' })
    await addToken(REFUSE, '--one', '#111')

    await addCanvas(DOUBT, [{ id: `${DOUBT}:p1`, name: 'P1' }])
    await addFrame('doubt-frame', DOUBT, `${DOUBT}:p1`, { name: 'Old', html: '' })

    await addCanvas(EVICT, [{ id: `${EVICT}:p1`, name: 'P1' }])
    await addFrame('evict-frame', EVICT, `${EVICT}:p1`, { name: 'E', html: '' })
    await addToken(EVICT, '--a', '#111')
    await addToken(EVICT, '--b', '#222', { order: 2 })

    await addCanvas(SLOW_A, [{ id: `${SLOW_A}:p1`, name: 'P1' }])
    await addToken(SLOW_A, '--x', '#111')
    await addCanvas(SLOW_B, [{ id: `${SLOW_B}:p1`, name: 'P1' }])
    await addToken(SLOW_B, '--y', '#111')

    await addCanvas(BIG, [
      { id: `${BIG}:p1`, name: 'P1' },
      { id: `${BIG}:p2`, name: 'P2' },
    ])
    await database.pg.query(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       select 'big-' || g, $1, case when g <= 250 then '${BIG}:p1' else '${BIG}:p2' end,
              'Frame ' || g, g, g, 1440, 900,
              '<section data-frame="' || g || '"><p>Frame ' || g || '</p></section>', 1000 + g, 1000 + g, 'Seed'
       from generate_series(1, 500) g`,
      [BIG],
    )
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-canvas-memory-'))
    versionsFile = path.join(dir, 'versions')
    writeFileSync(versionsFile, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 1024)]))
    database = await startDatabase()
    await seed()
    node = await boot(nodeEnv(), undefined, inject('templateDir'))
    person = await new Client(node).signUp('owner-memory@test.dev', 'Owner Memory')
    secret = readFileSync(versionsFile).subarray(8, 72).toString('latin1')
    await addCanvas(REPAIR, [{ id: `${REPAIR}:p1`, name: 'P1' }])
    await addFrame('repair-frame', REPAIR, `${REPAIR}:p1`, { name: 'Repair', html: '<div></div>' })
    await insert('comments', {
      id: 'repair-comment',
      canvas_id: REPAIR,
      frame_id: 'repair-frame',
      element_id: null,
      selector: '.old',
      snippet: '',
      from_name: 'Vera',
      text: 'legacy',
      at: 1,
    })
    owner = await startRust(binary!, { env: ownerEnv() })
    const { DIAZO_TEST_CANVAS_OWNER: _ownerFlag, ...readerEnv } = ownerEnv()
    reader = await startRust(binary!, { env: readerEnv })
  }, 240_000)

  afterAll(async () => {
    owner?.child.kill()
    reader?.child.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the owner memory equal to a fresh database read after each of the 14 operations', async () => {
    const initial = await memoryEqualsDb(PARITY)
    expect(initial.frames).toHaveLength(4)
    await memoryEqualsDb(PARITY, `?pageId=${PARITY}:p2`)
    await commentsEqualDb(PARITY)

    const version = (id: string, html: string, savedAt: number, extra: Record<string, unknown> = {}) => ({
      id,
      frameId: 'history-frame',
      canvasId: PARITY,
      html,
      width: 1440,
      height: 900,
      savedAt,
      savedBy: 'Vera',
      savedByKind: 'user',
      ...extra,
    })
    const operations: [string, unknown][] = [
      [
        'create_frame',
        {
          op: 'create_frame',
          id: 'new-frame',
          canvasId: PARITY,
          input: {
            name: 'Created',
            pageId: `${PARITY}:p2`,
            width: 320,
            height: 200,
            html: '<div>/a/asset-c.webp</div>',
            hidden: true,
            rotation: 15,
          },
          by: 'Vera',
          now: NOW + 1,
        },
      ],
      [
        'update_frame',
        {
          op: 'update_frame',
          frameId: 'frame-1',
          patch: {
            html: '<div>/a/asset-b.svg /a/asset-d.gif</div>',
            name: 'Hero renamed',
            x: 11.5,
          },
          by: 'Vera',
          now: NOW + 2,
        },
      ],
      [
        'update_frame',
        {
          op: 'update_frame',
          frameId: 'frame-2',
          patch: { pageId: `${PARITY}:p2`, html: '<p>/a/asset-e.png</p>' },
          by: 'Vera',
          now: NOW + 3,
        },
      ],
      [
        'set_pages',
        {
          op: 'set_pages',
          canvasId: PARITY,
          pages: [
            { id: `${PARITY}:p2`, name: 'Two' },
            { id: `${PARITY}:p1`, name: 'One' },
            { id: `${PARITY}:p3`, name: 'Three new', background: '#abc', custom: { b: 1, a: 2 } },
          ],
          now: NOW + 4,
        },
      ],
      [
        'set_tokens',
        {
          op: 'set_tokens',
          canvasId: PARITY,
          inputs: [
            { name: '--ink', type: 'color', value: '#222', themes: { light: '#222', dark: '#ddd' } },
            { name: '--new', type: 'color', value: '#0f0', themes: { z: '#0f0', a: '#0a0', light: '#0f0' }, order: 10 },
          ],
          by: 'Vera',
          now: NOW + 5,
        },
      ],
      [
        'set_tokens update',
        {
          op: 'set_tokens',
          canvasId: PARITY,
          inputs: [
            { name: '--ink', type: 'color', value: '#333', themes: { light: '#333' }, description: 'ink 2', order: 0 },
          ],
          by: 'Vera',
          now: NOW + 6,
        },
      ],
      [
        'rename_token',
        {
          op: 'rename_token',
          canvasId: PARITY,
          name: '--accent',
          newName: '--brand',
          by: 'Vera',
          now: NOW + 7,
        },
      ],
      [
        'set_token_themes',
        {
          op: 'set_token_themes',
          canvasId: PARITY,
          themes: ['light', 'dim'],
          by: 'Vera',
          now: NOW + 8,
        },
      ],
      [
        'rename_token_theme',
        {
          op: 'rename_token_theme',
          canvasId: PARITY,
          from: 'light',
          to: 'day',
          by: 'Vera',
          now: NOW + 9,
        },
      ],
      ['delete_token', { op: 'delete_token', canvasId: PARITY, name: '--brand', now: NOW + 10 }],
      ['save_frame_version', { op: 'save_frame_version', version: version('hist-51', 'v51', 51) }],
      ['save_frame_version duplicate', { op: 'save_frame_version', version: version('hist-51', 'v51', 51) }],
      [
        'save_frame_version excess',
        { op: 'save_frame_version', version: version('hist-52', 'v52', 52, { savedByKind: 'agent', runId: 'run-x' }) },
      ],
      [
        'save_component update',
        {
          op: 'save_component',
          canvasId: PARITY,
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
            code: { ts: 'x', nested: { b: 1, a: 2 }, n: 1 },
            source: { canvasId: PARITY, componentId: 'comp-1', rev: 1 },
            history: [{ rev: 2, n: 1, inner: { z: 1, a: 2 } }],
            createdAt: 999,
            updatedAt: 300,
            updatedBy: 'Vera',
          },
        },
      ],
      [
        'save_component new',
        {
          op: 'save_component',
          canvasId: PARITY,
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
      ],
      [
        'save_comment existing',
        {
          op: 'save_comment',
          comment: {
            id: 'comment-1',
            canvasId: PARITY,
            frameId: 'frame-1',
            elementId: 'el-new',
            elementOrigin: { x: 1, y: 2.5, nested: { b: 1, a: 2 }, '10': 3 },
            snippet: 'new snippet',
            pageId: `${PARITY}:p1`,
            x: 10.5,
            y: 20,
            from: 'Ignored Author',
            fromUserId: 'u-x',
            text: 'new text',
            at: 999999,
            forAgent: true,
            targetAgent: 'UX Lead',
            claimedBy: 'Diazo',
            claimedAt: 11,
            resolvedBy: 'Vera',
            resolvedAt: 12,
            parentId: 'ignored-parent',
            timeStart: 0,
            timeEnd: 3.5,
            ink: { color: 'red', strokes: [], extra: { b: 1, a: 2 }, '10': 3 },
            intent: 'keep',
            targets: [{ kind: 'element', selector: '.a', relation: 'points', n: 1 }],
            refs: [{ type: 'url', value: 'y', n: 1 }],
            reviewId: 'rev-open',
          },
        },
      ],
      [
        'save_comment new',
        {
          op: 'save_comment',
          comment: {
            id: 'comment-new',
            canvasId: PARITY,
            snippet: '',
            from: 'Vera',
            text: 'new row',
            at: 500,
            ink: { b: 1, a: 2 },
          },
        },
      ],
      ['delete_comment', { op: 'delete_comment', id: 'comment-new' }],
      ['delete_frame', { op: 'delete_frame', frameId: 'new-frame', now: NOW + 11 }],
      ['delete_component', { op: 'delete_component', canvasId: PARITY, id: 'comp-1' }],
    ]

    for (const [name, body] of operations) {
      const response = await editOn(owner!.port, body)
      const text = await response.text()
      expect([name, response.status, text]).toEqual([name, 200, '{"ok":true}'])
      await memoryEqualsDb(PARITY)
      await memoryEqualsDb(PARITY, `?pageId=${PARITY}:p2`)
      await commentsEqualDb(PARITY)
      if (name === 'save_frame_version duplicate') {
        const rows = await database.pg.query<{ n: number }>(
          `select count(*)::int as n from frame_versions where frame_id = 'history-frame'`,
        )
        expect(rows[0]?.n).toBe(51)
      }
    }

    const versions = await database.pg.query<{ id: string }>(
      `select id from frame_versions where frame_id = 'history-frame' order by id`,
    )
    expect(versions).toHaveLength(51)
    expect(versions.map((row) => row.id)).toContain('hist-01')
    expect(versions.map((row) => row.id)).not.toContain('hist-02')
    const final = (await memoryEqualsDb(PARITY)) as {
      frames: { id: string; name: string; approval: unknown }[]
      tokens?: { name: string; themes?: Record<string, string> }[]
      components?: { id: string; createdAt: number }[]
    }
    expect(final.frames.find((frame) => frame.id === 'frame-1')?.name).toBe('Hero renamed')
    expect(final.frames.find((frame) => frame.id === 'frame-1')?.approval).toMatchObject({
      status: 'needs_review',
      category: 'review',
      reopened: true,
    })
    expect(final.frames.find((frame) => frame.id === 'new-frame')).toBeUndefined()
    expect(final.tokens?.map((token) => token.name).sort()).toEqual(['--ink', '--new'])
    expect(final.tokens?.find((token) => token.name === '--ink')?.themes).toEqual({ day: '#333' })
    expect(final.components?.map((component) => component.id)).toEqual(['comp-2'])
    const comment = await commentsOn(owner!.port, PARITY)
    const comments = JSON.parse(Buffer.from(comment.body, 'latin1').toString()) as {
      id: string
      from: string
      at: number
      text: string
      parentId?: string
      ink?: { b: number; a: number }
    }[]
    const updated = comments.find((row) => row.id === 'comment-1')
    expect(updated).toMatchObject({ from: 'Vera', at: 10, text: 'new text' })
    expect(updated?.parentId).toBeUndefined()
    expect(updated?.ink).toMatchObject({ color: 'red', extra: { a: 2, b: 1 }, '10': 3 })
  }, 180_000)

  it('leaves database and memory untouched when validation refuses an edit', async () => {
    const before = await memoryEqualsDb(REFUSE)
    expect(before.frames).toHaveLength(1)
    const healthBefore = await healthOn(owner!.port)
    const frameRows = () =>
      database.pg.query(`select name, html, updated_at::text as updated_at from frames where id = 'rf1'`)
    const framesBefore = await frameRows()

    const refused = [
      {
        status: 400,
        body: { error: 'page not found' },
        edit: {
          op: 'update_frame',
          frameId: 'rf1',
          patch: { pageId: 'missing-page', html: '<p>changed</p>' },
          by: 'Vera',
          now: NOW + 100,
        },
      },
      {
        status: 404,
        body: { error: 'not found' },
        edit: { op: 'delete_frame', frameId: 'missing-frame', now: NOW + 101 },
      },
      {
        status: 400,
        body: { error: 'frame already exists' },
        edit: {
          op: 'create_frame',
          id: 'rf1',
          canvasId: REFUSE,
          input: { name: 'Duplicate' },
          by: 'Vera',
          now: NOW + 102,
        },
      },
      {
        status: 404,
        body: { error: 'not found' },
        edit: {
          op: 'rename_token',
          canvasId: REFUSE,
          name: '--missing',
          newName: '--other',
          by: 'Vera',
          now: NOW + 103,
        },
      },
      {
        status: 400,
        body: { error: 'pages must be objects' },
        edit: { op: 'set_pages', canvasId: REFUSE, pages: ['not an object'], now: NOW + 104 },
      },
    ]
    for (const refusedEdit of refused) {
      const response = await editOn(owner!.port, refusedEdit.edit)
      expect([response.status, await response.json()]).toEqual([refusedEdit.status, refusedEdit.body])
      await memoryEqualsDb(REFUSE)
      expect(await frameRows()).toEqual(framesBefore)
    }
    const invalid = await editOn(owner!.port, '{broken')
    expect([invalid.status, await invalid.json()]).toEqual([400, { error: 'invalid canvas edit' }])
    const healthAfter = await healthOn(owner!.port)
    expect(healthAfter.loads).toBe(healthBefore.loads)
    expect(healthAfter.reloadsAfterDoubt).toBe(healthBefore.reloadsAfterDoubt)
    expect(healthAfter.bytes).toBe(healthBefore.bytes)
    expect(healthAfter.uncertain).toBe(healthBefore.uncertain)
    await memoryEqualsDb(REFUSE)

    const repairBefore = await database.pg.query(`select name from frames where id = 'repair-frame'`)
    const repair = await editOn(owner!.port, {
      op: 'update_frame',
      frameId: 'repair-frame',
      patch: { name: 'Should not land' },
      by: 'Vera',
      now: NOW + 110,
    })
    expect([repair.status, await repair.json()]).toEqual([
      409,
      {
        error: 'canvas needs repair before Rust can load it',
        repairs: ['legacy-comment-anchors'],
      },
    ])
    expect(await database.pg.query(`select name from frames where id = 'repair-frame'`)).toEqual(repairBefore)
    const healthRepair = await healthOn(owner!.port)
    expect(healthRepair.loads).toBe(healthAfter.loads)
    expect(healthRepair.bytes).toBe(healthAfter.bytes)
  }, 60_000)

  it('drops the state after a SQL error before commit and reloads on the next request', async () => {
    await memoryEqualsDb(DOUBT)
    const before = await healthOn(owner!.port)
    const response = await editOn(owner!.port, {
      op: 'save_component',
      canvasId: DOUBT,
      component: {
        id: 'bad-component',
        name: 'Bad',
        description: '',
        template: '',
        css: '',
        rawCss: '',
        head: null,
        props: [],
        slots: [],
        rev: 1,
        mainFrameId: null,
        code: null,
        source: null,
        history: [],
        createdAt: 1,
        updatedAt: 2,
        updatedBy: 'Vera',
      },
    })
    expect([response.status, await response.json()]).toEqual([503, { error: 'the edit was not saved, try again' }])
    const afterError = await healthOn(owner!.port)
    expect(afterError.uncertain).toBeGreaterThanOrEqual(1)
    expect(afterError.reloadsAfterDoubt).toBe(before.reloadsAfterDoubt)
    const reloaded = await memoryEqualsDb(DOUBT)
    expect((reloaded.frames as { id: string }[]).map((frame) => frame.id)).toEqual(['doubt-frame'])
    const afterReload = await healthOn(owner!.port)
    expect(afterReload.reloadsAfterDoubt).toBe(before.reloadsAfterDoubt + 1)
    expect(afterReload.loads).toBe(before.loads + 1)
    expect(afterReload.uncertain).toBe(0)
    expect(owner!.log()).toContain('owner-doubt')
    expect(owner!.log()).toContain('reloaded after doubt')
    expect(await database.pg.query(`select id from components where canvas_id = $1`, [DOUBT])).toEqual([])
  }, 60_000)

  it('drops the state when the commit answer is lost and sees the row on the next request', async () => {
    const target = new URL(database.pg.url)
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
          if (text.includes('commit\0')) {
            if (readOnly) readOnly = false
            else if (armed) {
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
      const url = new URL(database.pg.url)
      url.port = String((proxy.address() as AddressInfo).port)
      const doubted = await startRust(binary!, {
        env: { ...ownerEnv(), DATABASE_URL: url.href },
      })
      try {
        const loaded = await open(doubted.port, `/api/canvases/${DOUBT}`)
        expect([loaded.status, writtenBy(loaded)]).toEqual([200, 'rust'])
        armed = true
        const response = await editOn(doubted.port, {
          op: 'update_frame',
          frameId: 'doubt-frame',
          patch: { name: `doubt ${mode}`, html: `<p>${mode}</p>` },
          by: 'Vera',
          now: NOW + 200,
        })
        expect([response.status, await response.json()]).toEqual([503, { error: 'the edit was not saved, try again' }])
        expect(cuts).toBe(1)
        armed = false
        const expected = mode === 'before' ? 'Old' : `doubt ${mode}`
        const rows = await database.pg.query<{ name: string }>(`select name from frames where id = 'doubt-frame'`)
        expect(rows[0]?.name).toBe(expected)
        const healthBefore = await healthOn(doubted.port)
        expect(healthBefore.reloadsAfterDoubt).toBe(0)
        expect(healthBefore.uncertain).toBeGreaterThanOrEqual(1)
        const next = await open(doubted.port, `/api/canvases/${DOUBT}`)
        expect([next.status, writtenBy(next)]).toEqual([200, 'rust'])
        const seen = JSON.parse(Buffer.from(next.body, 'latin1').toString()) as {
          frames: { id: string; name: string }[]
        }
        expect(seen.frames.find((frame) => frame.id === 'doubt-frame')?.name).toBe(expected)
        const healthAfter = await healthOn(doubted.port)
        expect(healthAfter.reloadsAfterDoubt).toBe(1)
        expect(healthAfter.loads).toBe(2)
        expect(healthAfter.uncertain).toBe(0)
        const log = doubted.log()
        expect(log).toContain(DOUBT)
        expect(log).toContain('reloaded after doubt')
        expect(log).toContain('no answer to the commit')
      } finally {
        doubted.child.kill()
        proxy.close()
      }
    }
  }, 120_000)

  it('answers 503 instead of serving old memory when the reload after a doubt fails', async () => {
    const target = new URL(database.pg.url)
    const sockets = new Set<Socket>()
    let armed = false
    let blocked = false
    let cuts = 0
    const proxy = createTcp((client) => {
      sockets.add(client)
      const up = connect(Number(target.port), '127.0.0.1')
      sockets.add(up)
      let swallow = false
      let readOnly = false
      const close = () => {
        client.destroy()
        up.destroy()
        sockets.delete(client)
        sockets.delete(up)
      }
      client.on('error', close)
      up.on('error', close)
      client.on('close', close)
      up.on('close', close)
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
        if (blocked && text.includes('from canvases')) return
        if (up.writable) up.write(chunk)
      })
      up.on('data', (chunk) => {
        if (swallow) client.destroy()
        else if (client.writable) client.write(chunk)
      })
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const url = new URL(database.pg.url)
    url.port = String((proxy.address() as AddressInfo).port)
    const doubted = await startRust(binary!, { env: { ...ownerEnv(), DATABASE_URL: url.href } })
    try {
      const loaded = await open(doubted.port, `/api/canvases/${DOUBT}`)
      expect([loaded.status, writtenBy(loaded)]).toEqual([200, 'rust'])
      armed = true
      const response = await editOn(doubted.port, {
        op: 'update_frame',
        frameId: 'doubt-frame',
        patch: { name: 'reload fail after', html: '<p>reload</p>' },
        by: 'Vera',
        now: NOW + 250,
      })
      expect([response.status, await response.json()]).toEqual([503, { error: 'the edit was not saved, try again' }])
      expect(cuts).toBe(1)
      armed = false
      const stored = await database.pg.query<{ name: string }>(`select name from frames where id = 'doubt-frame'`)
      expect(stored[0]?.name).toBe('reload fail after')
      blocked = true
      const failed = await open(doubted.port, `/api/canvases/${DOUBT}`)
      expect([failed.status, writtenBy(failed)]).toEqual([503, 'rust'])
      expect(JSON.parse(Buffer.from(failed.body, 'latin1').toString())).toEqual({
        error: 'the canvas load is not available, try again',
      })
      const healthFailed = await healthOn(doubted.port)
      expect(healthFailed.loads).toBe(1)
      expect(healthFailed.reloadsAfterDoubt).toBe(0)
      expect(healthFailed.uncertain).toBeGreaterThanOrEqual(1)
      blocked = false
      await until(async () => {
        const answer = await open(doubted.port, `/api/canvases/${DOUBT}`)
        return answer.status === 200
      }, 'reload after the database returns')
      const seen = JSON.parse(
        Buffer.from((await open(doubted.port, `/api/canvases/${DOUBT}`)).body, 'latin1').toString(),
      ) as { frames: { id: string; name: string }[] }
      expect(seen.frames.find((frame) => frame.id === 'doubt-frame')?.name).toBe('reload fail after')
      const healthAfter = await healthOn(doubted.port)
      expect(healthAfter.reloadsAfterDoubt).toBe(1)
      expect(healthAfter.uncertain).toBe(0)
    } finally {
      doubted.child.kill()
      for (const socket of sockets) socket.destroy()
      proxy.close()
    }
  }, 90_000)

  it('evicts idle canvases, keeps pinned or busy ones and reloads transparently', async () => {
    const proxy = await slowProxy()
    const idle = await startRust(binary!, {
      env: { ...ownerEnv(), DATABASE_URL: proxy.url, CANVAS_IDLE_MS: '1000' },
    })
    try {
      const initial = await healthOn(idle.port)
      expect(initial).toMatchObject({
        budgetBytes: 128 * 1024 * 1024,
        bytes: 0,
        canvases: 0,
        loads: 0,
        evictions: 0,
        reloadsAfterDoubt: 0,
        uncertain: 0,
      })
      expect((await pinOn(idle.port, EVICT, 'room', true)).status).toBe(200)
      const loaded = await open(idle.port, `/api/canvases/${EVICT}`)
      expect([loaded.status, writtenBy(loaded)]).toEqual([200, 'rust'])
      const afterLoad = await healthOn(idle.port)
      expect(afterLoad.canvases).toBe(1)
      expect(afterLoad.loads).toBe(1)
      expect(afterLoad.bytes).toBeGreaterThan(0)
      expect(afterLoad.bytes).toBeLessThanOrEqual(afterLoad.budgetBytes)

      await new Promise((resolve) => setTimeout(resolve, 1700))
      const withRoom = await healthOn(idle.port)
      expect([withRoom.canvases, withRoom.evictions]).toEqual([1, 0])

      expect((await pinOn(idle.port, EVICT, 'hold', true)).status).toBe(200)
      expect((await pinOn(idle.port, EVICT, 'room', false)).status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 1700))
      const withHold = await healthOn(idle.port)
      expect([withHold.canvases, withHold.evictions]).toEqual([1, 0])

      expect((await pinOn(idle.port, EVICT, 'hold', false)).status).toBe(200)
      await until(async () => {
        const health = await healthOn(idle.port)
        return health.canvases === 0 && health.evictions === 1 && health.bytes === 0
      }, 'idle canvas eviction')
      const evicted = await healthOn(idle.port)
      expect(evicted.loads).toBe(1)
      expect(evicted.evictions).toBe(1)

      expect((await pinOn(idle.port, EVICT, 'hold', true)).status).toBe(200)
      const reloaded = await open(idle.port, `/api/canvases/${EVICT}`)
      expect([reloaded.status, writtenBy(reloaded)]).toEqual([200, 'rust'])
      const fresh = await open(reader!.port, `/api/canvases/${EVICT}`)
      expect(differences(fresh, reloaded)).toEqual([])
      const afterReload = await healthOn(idle.port)
      expect(afterReload.canvases).toBe(1)
      expect(afterReload.loads).toBe(2)
      expect(afterReload.bytes).toBeGreaterThan(0)

      proxy.reset()
      proxy.setDelay(250)
      const first = editOn(idle.port, {
        op: 'rename_token',
        canvasId: EVICT,
        name: '--a',
        newName: '--a1',
        by: 'Vera',
        now: NOW + 300,
      })
      const second = editOn(idle.port, {
        op: 'rename_token',
        canvasId: EVICT,
        name: '--b',
        newName: '--b1',
        by: 'Vera',
        now: NOW + 301,
      })
      await until(async () => (await healthOn(idle.port)).queues.depth >= 2, 'two queued edits')
      expect((await pinOn(idle.port, EVICT, 'hold', false)).status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 1300))
      const busy = await healthOn(idle.port)
      expect(busy.canvases).toBe(1)
      expect(busy.evictions).toBe(1)
      expect(proxy.stats.maxWaiting).toBe(1)
      const [answerA, answerB] = await Promise.all([first, second])
      expect([answerA.status, answerB.status]).toEqual([200, 200])
      await Promise.all([answerA.text(), answerB.text()])
      const busyAfter = await healthOn(idle.port)
      expect(busyAfter.queues.maxDepth).toBeGreaterThanOrEqual(2)
      expect(busyAfter.queues.waitMs).toBeGreaterThan(0)
      expect(busyAfter.queues.maxWaitMs).toBeGreaterThan(0)
      const renamed = await database.pg.query<{ name: string }>(
        `select name from design_tokens where canvas_id = $1 order by name`,
        [EVICT],
      )
      expect(renamed.map((row) => row.name)).toEqual(['--a1', '--b1'])

      proxy.setDelay(0)
      expect((await pinOn(idle.port, SLOW_A, 'hold', true)).status).toBe(200)
      expect((await pinOn(idle.port, SLOW_B, 'hold', true)).status).toBe(200)
      await open(idle.port, `/api/canvases/${SLOW_A}`)
      await open(idle.port, `/api/canvases/${SLOW_B}`)
      proxy.reset()
      proxy.setDelay(250)
      const slowA = editOn(idle.port, {
        op: 'rename_token',
        canvasId: SLOW_A,
        name: '--x',
        newName: '--x1',
        by: 'Vera',
        now: NOW + 310,
      })
      const slowB = editOn(idle.port, {
        op: 'rename_token',
        canvasId: SLOW_B,
        name: '--y',
        newName: '--y1',
        by: 'Vera',
        now: NOW + 311,
      })
      await until(async () => (await healthOn(idle.port)).queues.depth >= 2, 'edits on two canvases')
      expect((await pinOn(idle.port, SLOW_A, 'hold', false)).status).toBe(200)
      expect((await pinOn(idle.port, SLOW_B, 'hold', false)).status).toBe(200)
      const [doneA, doneB] = await Promise.all([slowA, slowB])
      expect([doneA.status, doneB.status]).toEqual([200, 200])
      await Promise.all([doneA.text(), doneB.text()])
      expect(proxy.stats.maxWaiting).toBeGreaterThanOrEqual(2)
      proxy.setDelay(0)
      await until(async () => {
        const health = await healthOn(idle.port)
        return health.canvases === 0 && health.evictions >= 4
      }, 'all idle canvases evicted')
    } finally {
      idle.child.kill()
      proxy.close()
    }
  }, 120_000)

  it('loads a 500-frame canvas under 5 s and accounts for its memory', async () => {
    const before = await healthOn(owner!.port)
    const started = performance.now()
    const fromOwner = await open(owner!.port, `/api/canvases/${BIG}`)
    const elapsed = performance.now() - started
    expect(writtenBy(fromOwner)).toBe('rust')
    expect(fromOwner.status).toBe(200)
    expect(elapsed).toBeLessThan(5000)
    const fromDatabase = await open(reader!.port, `/api/canvases/${BIG}`)
    expect(differences(fromDatabase, fromOwner)).toEqual([])
    const canvas = JSON.parse(Buffer.from(fromOwner.body, 'latin1').toString()) as { frames: unknown[] }
    expect(canvas.frames).toHaveLength(500)
    const loaded = await healthOn(owner!.port)
    expect(loaded.loads).toBe(before.loads + 1)
    expect(loaded.budgetBytes).toBe(128 * 1024 * 1024)
    expect(loaded.bytes).toBeGreaterThan(80_000)
    expect(loaded.bytes).toBeLessThanOrEqual(loaded.budgetBytes)
    const again = await open(owner!.port, `/api/canvases/${BIG}`)
    expect(again.status).toBe(200)
    const afterSecond = await healthOn(owner!.port)
    expect(afterSecond.loads).toBe(loaded.loads)
    console.log(`canvas owner big load: ${elapsed.toFixed(0)} ms, ${loaded.bytes} bytes in memory`)
  }, 60_000)

  it('never uses the canvas proxy cache in owner mode', async () => {
    const middle = await startMiddle(() => node!.port)
    let withLoad: RustServer | undefined
    let withoutLoad: RustServer | undefined
    try {
      withLoad = await startRust(binary!, {
        env: { ...ownerEnv(), NODE_SERVER_URL: middle.url, BETTER_AUTH_URL: node!.base },
      })
      middle.asked = []
      const cached = await open(withLoad.port, `/api/canvases/${PARITY}`)
      expect([cached.status, writtenBy(cached)]).toEqual([200, 'rust'])
      expect(middle.asked.filter((url) => url.includes('/internal/canvases/') && !url.includes('/role?'))).toEqual([])

      const { DIAZO_TEST_CANVAS_LOAD: _load, ...ownerOnly } = ownerEnv()
      withoutLoad = await startRust(binary!, {
        env: { ...ownerOnly, NODE_SERVER_URL: middle.url, BETTER_AUTH_URL: node!.base },
      })
      middle.asked = []
      const nodeAnswer = await open(withoutLoad.port, `/api/canvases/${PARITY}`)
      expect(writtenBy(nodeAnswer)).toBe('node')
      expect(middle.asked.filter((url) => url.includes('/internal/canvases/') && !url.includes('/role?'))).toEqual([])
    } finally {
      withLoad?.child.kill()
      withoutLoad?.child.kill()
      middle.close()
    }
  }, 60_000)
})
