/*
 * What a frame and a design doc were before, from the Node server and from the
 * Rust server in front of it, which reads them in the same Postgres (ADR 0017):
 * the same answer, and every refusal left to Node.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import type { OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest'
import type { FrameVersion, FrameVersionInfo } from '../shared/types.ts'
import { boot, Client, until, type Server } from './harness.ts'
import {
  differences,
  POWERED_BY,
  rustBinary,
  send,
  startMiddle,
  startRust,
  writtenBy,
  type Answer,
  type Middle,
  type RustServer,
} from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const GZIP = { 'accept-encoding': 'gzip' }
/** what JSON escapes, what it does not, and what takes two units in JavaScript */
const ODD = '</script> "quoted" \\ \b\f\n\r\t \u0001\u001f\u007f\u0085 é ✓ 👩‍🚀 \u2028\u2029 \ufeff\uffff'

describe.skipIf(!binary)('Node and Rust tell the same history', () => {
  let dir: string
  let node: Server
  let rust: RustServer
  let middle: Middle
  let database: Awaited<ReturnType<typeof startDatabase>>
  let owner: Client
  let viewer: Client
  let stranger: Client
  let canvas: string
  let frame: string
  let other: string

  const version = (id: string, of = frame) => `/api/frames/${of}/versions/${id}`
  const history = (name: string, of = canvas) => `/api/canvases/${of}/guidelines/${name}/history`

  async function made<T>(response: Promise<Response>): Promise<T> {
    const res = await response
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
    return (await res.json()) as T
  }

  const textOf = ({ headers, body }: Answer) => {
    const bytes = Buffer.from(body, 'latin1')
    return (headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes).toString()
  }
  /** gzip has several ways to write the same text */
  const unpacked = (answer: Answer) => {
    const { 'content-length': _length, 'transfer-encoding': _chunked, ...headers } = answer.headers
    return { ...answer, headers, body: textOf(answer) }
  }

  /** What both answer, and which of them wrote it. */
  async function both(url: string, person: Client | null = owner, headers: OutgoingHttpHeaders = {}) {
    const asked = { ...(person ? { cookie: person.header() } : {}), ...headers }
    const [a, b] = [await send(node.port, 'GET', url, asked), await send(rust.port, 'GET', url, asked)]
    const by = writtenBy(b)
    const [expected, given] = headers['accept-encoding'] ? [unpacked(a), unpacked(b)] : [a, b]
    expect(differences(expected, given), POWERED_BY).toEqual(by === 'rust' ? ['header:x-powered-by'] : [])
    return { by, status: b.status, text: textOf(b), headers: b.headers }
  }
  const said = async (url: string, person?: Client | null) => {
    const { by, status, text } = await both(url, person)
    return `${by}: ${status} ${text}`
  }

  const insertVersion = (row: Partial<Record<string, unknown>> & { id: string }) => {
    const values = {
      frame_id: frame,
      canvas_id: canvas,
      html: '<p>before</p>',
      width: 1440,
      height: 900,
      saved_at: 1,
      saved_by: 'Zoé',
      saved_by_kind: null,
      run_id: null,
      ...row,
    }
    const names = Object.keys(values)
    return database.pg.query(
      `insert into frame_versions (${names.join()}) values (${names.map((_, i) => `$${i + 1}`).join()})`,
      Object.values(values),
    )
  }
  const insertDoc = (name: string, markdown: string, savedAt: number) =>
    database.pg.query(
      `insert into guideline_versions (id, canvas_id, name, markdown, saved_at, saved_by) values ($1, $2, $3, $4, $5, 'Zoé')`,
      [`${name}-${savedAt}`, canvas, name, markdown, savedAt],
    )
  const newFrame = async (of = canvas) =>
    (await made<{ id: string }>(owner.post(`/api/canvases/${of}/frames`, { name: 'f', html: '<b>1</b>' }))).id

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-history-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    }
    node = await boot(env, undefined, inject('templateDir'))
    const signUp = (name: string) => new Client(node).signUp(`${name}@test.dev`, name)
    owner = await signUp('owner')
    viewer = await signUp('viewer')
    stranger = await signUp('stranger')
    canvas = (await made<{ id: string }>(owner.post('/api/canvases', { name: 'c' }))).id
    other = (await made<{ id: string }>(owner.post('/api/canvases', { name: 'other' }))).id
    await made(owner.patch(`/api/canvases/${canvas}`, { linkAccess: 'view' }))
    frame = await newFrame()
    middle = await startMiddle(() => node.port)
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: middle.url },
    })
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    middle?.close()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  afterEach(() => {
    middle.failsWith = undefined
    middle.standsInWith = undefined
  })

  describe('a version of a frame', () => {
    const ROWS: Record<string, Record<string, unknown>> = {
      plain: {},
      odd: { html: ODD, saved_by: ODD },
      empty: { html: '', saved_by: '' },
      large: { html: `<!-- é -->${'<p>text 👩‍🚀</p>'.repeat(50_000)}` },
      'by-a-user': { saved_by_kind: 'user' },
      'by-an-agent': { saved_by_kind: 'agent', run_id: 'run-1' },
      'by-something-else': { saved_by_kind: 'robot', run_id: '' },
      'of-now': { saved_at: Date.now(), width: 0, height: -12 },
    }

    it.each(Object.keys(ROWS))('%s', async (id) => {
      await insertVersion({ id, ...ROWS[id] })
      for (const headers of [{}, GZIP, { 'accept-encoding': 'gzip;q=0' }]) {
        const answer = await both(version(id), owner, headers)
        expect([answer.by, answer.status]).toEqual(['rust', 200])
      }
    })

    it('large is packed, and small is not', async () => {
      expect((await both(version('large'), owner, GZIP)).headers['content-encoding']).toBe('gzip')
      expect((await both(version('plain'), owner, GZIP)).headers['content-encoding']).toBeUndefined()
    })

    it('a size that is not whole, which JavaScript writes its own way', async () => {
      await insertVersion({ id: 'half', width: 1440.5 })
      await insertVersion({ id: 'huge', height: 1e21 })
      expect((await both(version('half'))).by).toBe('node')
      expect((await both(version('huge'))).by).toBe('node')
    })

    it('nothing when the browser has it already', async () => {
      const { headers } = await both(version('large'))
      const again = await both(version('large'), owner, { 'if-none-match': headers.etag })
      expect([again.by, again.status, again.text]).toEqual(['rust', 304, ''])
    })

    it('one just written, then the state a restore put aside', async () => {
      const edited = await newFrame()
      const url = `/api/frames/${edited}`
      /* filed behind the response */
      async function newest(count: number) {
        let list: FrameVersionInfo[] = []
        await until(async () => {
          list = await made(owner.get(`${url}/versions`))
          return list.length === count
        }, `${count} versions`)
        const { by, text } = await both(version(list[0]!.id, edited))
        expect(by).toBe('rust')
        return JSON.parse(text) as FrameVersion
      }
      await made(owner.patch(url, { html: '<h1>Something else</h1>' }))
      const before = await newest(1)
      expect(before.html).toBe('<b>1</b>')
      await made(owner.post(`${version(before.id, edited)}/restore`))
      expect((await newest(2)).html).toBe('<h1>Something else</h1>')
    })

    it('not found: unknown, or of another frame', async () => {
      const missing = 'node: 404 {"error":"version not found"}'
      expect(await said(version('missing'))).toBe(missing)
      expect(await said(version('plain', await newFrame()))).toBe(missing)
      expect(await said(version('plain', await newFrame(other)))).toBe(missing)
    })

    it('not found: of a frame that is unknown, or deleted', async () => {
      const gone = await newFrame()
      await insertVersion({ id: 'of-a-gone-frame', frame_id: gone })
      expect((await both(version('of-a-gone-frame', gone))).by).toBe('rust')
      await made(owner.delete(`/api/frames/${gone}`))
      const left = () => database.pg.query('select id from frame_versions where frame_id = $1', [gone])
      await until(async () => (await left()).length === 0, 'its versions deleted')
      /* a review's revert deletes a frame and keeps its versions */
      await insertVersion({ id: 'kept', frame_id: gone })
      const missing = 'node: 404 {"error":"frame not found"}'
      for (const id of ['of-a-gone-frame', 'kept']) expect(await said(version(id, gone))).toBe(missing)
      expect(await said(version('plain', 'missing'))).toBe(missing)
    })
  })

  describe('the past of a design doc', () => {
    it('none yet', async () => {
      expect(await said(history('design.md'))).toBe('rust: 200 []')
    })

    it('newest first, whatever is in it', async () => {
      const large = '# tone é 👩‍🚀\n'.repeat(5_000)
      for (const [i, markdown] of [large, ODD, ''].entries()) await insertDoc('tone', markdown, i + 1)
      for (const headers of [{}, GZIP]) {
        const { by, text } = await both(history('tone'), owner, headers)
        expect(by).toBe('rust')
        expect((JSON.parse(text) as { markdown: string }[]).map((it) => it.markdown)).toEqual(['', ODD, large])
      }
    })

    it('under its name in capitals', async () => {
      const { by, text } = await both(history('TONE'))
      expect([by, (JSON.parse(text) as unknown[]).length]).toEqual(['rust', 3])
    })

    it('of this canvas only', async () => {
      expect(await said(history('tone', other))).toBe('rust: 200 []')
    })

    it('under a name that is not plain, which is for Node', async () => {
      for (const name of ['my%20doc', '%C3%89t%C3%A9', 'to%6Ee', 'a..b']) {
        const { by, status } = await both(history(name))
        expect([by, status], name).toEqual(['node', 200])
      }
    })

    it('as it grows', async () => {
      const url = `/api/canvases/${canvas}/guidelines/voice`
      const length = async () => (JSON.parse((await both(history('voice'))).text) as unknown[]).length
      await made(owner.put(url, { markdown: 'v0' }))
      for (let i = 1; i <= 3; i++) {
        await made(owner.put(url, { markdown: `v${i}` }))
        await until(async () => (await length()) >= i, `version ${i}`)
      }
      const { by, text } = await both(history('voice'))
      expect([by, (JSON.parse(text) as { markdown: string }[])[0]!.markdown]).toEqual(['rust', 'v3'])
    })
  })

  describe('to those who may see it', () => {
    const urls = () => [version('plain'), history('tone')]

    it('a link to view is enough', async () => {
      for (const url of urls()) expect((await both(url, viewer)).by).toBe('rust')
    })

    it('not to someone signed out', async () => {
      for (const url of urls()) expect(await said(url, null)).toBe('node: 401 {"error":"unauthorized"}')
    })

    it('no longer once refused, and again once invited', async () => {
      const refused = 'node: 403 {"error":"this canvas is private — ask the owner for access"}'
      for (const url of urls()) expect((await both(url, stranger)).by).toBe('rust')
      await made(owner.patch(`/api/canvases/${canvas}`, { linkAccess: 'none' }))
      for (const url of urls()) expect(await said(url, stranger)).toBe(refused)
      await made(owner.post(`/api/canvases/${canvas}/members`, { email: 'stranger@test.dev' }))
      for (const url of urls()) expect((await both(url, stranger)).by).toBe('rust')
      for (const url of urls()) expect(await said(url, viewer)).toBe(refused)
    })

    it('to no one once the canvas is deleted', async () => {
      const canvasGone = (await made<{ id: string }>(owner.post('/api/canvases', { name: 'gone' }))).id
      const frameGone = await newFrame(canvasGone)
      await insertVersion({ id: 'of-a-gone-canvas', frame_id: frameGone, canvas_id: canvasGone })
      const asked = [version('of-a-gone-canvas', frameGone), history('tone', canvasGone)]
      for (const url of asked) expect((await both(url)).by).toBe('rust')
      await made(owner.delete(`/api/canvases/${canvasGone}`))
      for (const url of asked) expect((await both(url)).by).toBe('node')
      for (const url of asked) expect((await both(url)).status).toBe(404)
    })
  })

  it('asks Node for the rights of a frame once, until its canvas changes', async () => {
    middle.asked = []
    for (let i = 0; i < 3; i++) await both(version('plain'))
    expect(middle.asked.length).toBeLessThanOrEqual(1)
    await made(owner.patch(`/api/canvases/${canvas}`, { name: 'renamed' }))
    middle.asked = []
    for (let i = 0; i < 3; i++) await both(version('plain'))
    expect(middle.asked).toHaveLength(1)
    expect(decodeURIComponent(middle.asked[0]!)).toContain(`/internal/frames/${frame}/role?user=`)
  })

  it('leaves it to Node when Node does not give the rights', async () => {
    await made(owner.patch(`/api/canvases/${canvas}`, { name: 'failing' }))
    middle.failsWith = 500
    for (const url of [version('plain'), history('tone')]) expect((await both(url)).by).toBe('node')
  })

  it('leaves the list of versions to Node, which may have some to write', async () => {
    expect((await both(`/api/frames/${frame}/versions`)).by).toBe('node')
  })

  it('leaves it to Node when the database fails, and says no more than that', async () => {
    const asked = { frame_versions: version('plain'), guideline_versions: history('tone') }
    middle.standsInWith = 418
    for (const [table, url] of Object.entries(asked)) {
      const status = async () => (await send(rust.port, 'GET', url, { cookie: owner.header() })).status
      await database.pg.query(`alter table ${table} rename to kept`)
      expect(await status()).toBe(418)
      await database.pg.query(`alter table kept rename to ${table}`)
      expect(await status()).toBe(200)
      expect(rust.log()).toContain(`relation "${table}" does not exist`)
    }
  })
})
