/*
 * Opening a canvas, from the Node server and from the copies the Rust module
 * keeps (ADR 0017): the same answer, and never one from before a change that
 * somebody already knows of.
 *
 * Needs the Rust toolchain, and is skipped without DIAZO_SERVER_BIN.
 */
import { mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer, request, type OutgoingHttpHeaders, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_FRAME_STATUSES } from '../shared/frameStatuses.ts'
import { Client, startServer, type Server } from './harness.ts'
import { differences, POWERED_BY, rustBinary, rustExample, send, startRust, type RustServer } from './rustParityRig.ts'

const ROLES = ['edit', 'comment', 'view'] as const
type Role = (typeof ROLES)[number]
const GZIP = { 'accept-encoding': 'gzip' }

/** Between Rust and Node: counts what Rust asks, and can fail in Node's place. */
interface Middle {
  server: HttpServer
  asked: string[]
  /** wait this long before passing the answer on */
  delay: number
  status?: number
}

describe.skipIf(!rustBinary())('Node and Rust send the same canvas', () => {
  let dir: string
  let file: string
  let node: Server
  let rust: RustServer
  const middle = { asked: [], delay: 0 } as unknown as Middle
  const people = {} as Record<Role, Client>
  let canvas: string
  let small: string
  let page: string

  const unpack = (answer: Awaited<ReturnType<typeof send>>) =>
    answer.headers['content-encoding'] === 'gzip'
      ? gunzipSync(Buffer.from(answer.body, 'latin1')).toString()
      : Buffer.from(answer.body, 'latin1').toString()

  const query = (parts: Record<string, string | undefined>) =>
    new URLSearchParams(Object.entries(parts).filter((part): part is [string, string] => part[1] !== undefined))

  const fromNode = (id: string, role: Role = 'edit', pageId?: string, headers: OutgoingHttpHeaders = {}) =>
    send(node.port, 'GET', `/api/canvases/${id}?${query({ pageId })}`, { cookie: people[role].header(), ...headers })
  const fromRust = (id: string, role: Role = 'edit', pageId?: string, headers: OutgoingHttpHeaders = {}) =>
    send(rust.port, 'GET', `/api/canvases/${id}?${query({ as: role, pageId })}`, headers)

  async function made<T>(response: Promise<Response>): Promise<T> {
    const res = await response
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
    return (await res.json()) as T
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-canvases-'))
    file = path.join(dir, 'versions')
    node = await startServer({ CANVAS_VERSIONS_FILE: file })
    for (const role of ROLES) people[role] = await new Client(node).signUp(`${role}@test.dev`, role)

    const owner = people.edit
    canvas = (await made<{ id: string }>(owner.post('/api/canvases', { name: 'Été ✓' }))).id
    small = (await made<{ id: string }>(owner.post('/api/canvases', { name: 'small' }))).id
    for (const id of [canvas, small]) await made(owner.patch(`/api/canvases/${id}`, { linkAccess: 'comment' }))
    for (let i = 0; i < 3; i++)
      await made(
        owner.post(`/api/canvases/${canvas}/frames`, { name: `f${i}`, html: `<p>é ${'text '.repeat(500)}</p>` }),
      )
    const first = await made<{ frames: { pageId?: string }[]; pages?: { id: string }[] }>(
      owner.get(`/api/canvases/${canvas}`),
    )
    page = first.pages?.[0]?.id ?? 'page-1'
    await made(owner.post(`/api/canvases/${canvas}/pages/${page}/duplicate`))

    middle.server = createServer((req, res) => {
      middle.asked.push(req.url!)
      if (middle.status) return void res.writeHead(middle.status).end()
      const { host: _host, ...headers } = req.headers
      const passed = request({ host: '127.0.0.1', port: node.port, path: req.url, headers }, (answer) => {
        setTimeout(() => {
          res.writeHead(answer.statusCode!, answer.headers)
          answer.pipe(res)
        }, middle.delay)
      })
      passed.on('error', () => res.destroy())
      passed.end()
    })
    await new Promise<void>((resolve) => middle.server.listen(0, '127.0.0.1', resolve))
    rust = await startRust(rustExample('canvases'), {
      env: {
        NODE_SERVER_URL: `http://127.0.0.1:${(middle.server.address() as AddressInfo).port}`,
        CANVAS_VERSIONS_FILE: file,
      },
    })
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    middle.server?.close()
    node?.stop()
    await node?.stopped
    rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    middle.asked = []
    middle.delay = 0
    middle.status = undefined
  })

  describe('answer for answer', () => {
    const PAGES = { 'the whole canvas': undefined, 'one page': 'PAGE', 'no such page': 'nope', 'an empty page': '' }
    /* the link gives `comment`, so `view` is asked with the link lowered */
    describe.each(ROLES)('as %s', (role) => {
      beforeAll(() =>
        made(people.edit.patch(`/api/canvases/${canvas}`, { linkAccess: role === 'view' ? 'view' : 'comment' })),
      )

      it.each(Object.entries(PAGES))('%s', async (_name, asked) => {
        const pageId = asked === 'PAGE' ? page : asked
        for (const headers of [{}, GZIP, { 'accept-encoding': 'gzip;q=0' }]) {
          const [a, b] = [await fromNode(canvas, role, pageId, headers), await fromRust(canvas, role, pageId, headers)]
          expect(b.headers['content-encoding']).toBe(a.headers['content-encoding'])
          const plain = (answer: typeof a) => {
            const { 'content-length': _length, 'transfer-encoding': _chunked, ...rest } = answer.headers
            return { ...answer, headers: rest, body: unpack(answer) }
          }
          expect(differences(plain(a), plain(b)), POWERED_BY).toEqual(['header:x-powered-by'])
        }
      })
    })

    it('a canvas too small to pack, one that does not exist, and odd names', async () => {
      const owner = people.edit
      for (const id of [small, 'missing', '%2e%2e%2fhealthz', '%C3%A9%3Fx', 'a%20b']) {
        const a = await send(node.port, 'GET', `/api/canvases/${id}`, { cookie: owner.header(), ...GZIP })
        const b = await fromRust(id, 'edit', undefined, GZIP)
        expect([b.status, b.headers['content-encoding'], unpack(b)]).toEqual([
          a.status,
          a.headers['content-encoding'],
          unpack(a),
        ])
      }
    })

    it('nothing when the browser has it already, and all of it after a change', async () => {
      const { etag } = (await fromNode(canvas)).headers
      const same = { 'if-none-match': etag! }
      const [a, b] = [await fromNode(canvas, 'edit', undefined, same), await fromRust(canvas, 'edit', undefined, same)]
      expect([a.status, b.status, b.body]).toEqual([304, 304, ''])
      expect(differences(a, b), POWERED_BY).toEqual(['header:x-powered-by'])
      await made(people.edit.patch(`/api/canvases/${canvas}`, { name: 'renamed' }))
      expect((await fromRust(canvas, 'edit', undefined, same)).status).toBe(200)
    })
  })

  describe('asks Node as little as it can', () => {
    it('once per change, however many come', async () => {
      await made(people.edit.patch(`/api/canvases/${canvas}`, { name: 'once' }))
      middle.delay = 100
      const together = await Promise.all(Array.from({ length: 40 }, () => fromRust(canvas, 'edit', undefined, GZIP)))
      expect(new Set(together.map((answer) => answer.body)).size).toBe(1)
      await fromRust(canvas)
      expect(middle.asked).toHaveLength(1)
    })

    it('not again when another canvas changes', async () => {
      await fromRust(canvas)
      middle.asked = []
      await made(people.edit.patch(`/api/canvases/${small}`, { name: 'other' }))
      await fromRust(canvas)
      expect(middle.asked).toEqual([])
    })
  })

  it('has every kind of change', async () => {
    const owner = people.edit
    const url = `/api/canvases/${canvas}`
    const frame = await made<{ id: string }>(owner.post(`${url}/frames`, { name: 'new', html: '<b>1</b>' }))
    const other = (await made<{ id: string }>(people.comment.get('/api/me'))).id
    let reference = ''
    let copied = ''
    let component = ''
    const workspace = await made<{ id: string }>(owner.post('/api/workspaces', { name: 'Studio' }))
    const composition = { duration: 6, fps: 30, width: 1920, height: 1080, tracks: [] }
    const issues = { score: 80, errors: 1, warnings: 0, issues: [] }
    const changes: Record<string, () => Promise<unknown>> = {
      'a frame': () => made(owner.patch(`/api/frames/${frame.id}`, { html: '<b>2</b>' })),
      'a frame moved': () => made(owner.patch(`/api/frames/${frame.id}`, { x: 12.5 })),
      'a name': () => made(owner.patch(url, { name: 'changed' })),
      'the link': () => made(owner.patch(url, { linkAccess: 'none' })),
      'an invitation': () => made(owner.post(`${url}/members`, { email: 'comment@test.dev' })),
      'someone removed': () => made(owner.delete(`${url}/members/${other}`)),
      'a token': () => made(owner.post(`${url}/tokens`, { name: '--x', type: 'color', value: '#fff' })),
      'a guideline': () => made(owner.put(`${url}/guidelines/tone`, { markdown: '# tone' })),
      'a guideline moved': () => made(owner.put(`${url}/guidelines/tone`, { x: 40, y: 80 })),
      'a component': async () => {
        const answer = made<{ component: { id: string } }>(
          owner.post(`${url}/components`, { name: 'Tag', html: '<b>tag</b>' }),
        )
        component = (await answer).component.id
      },
      'a component gone': () => made(owner.delete(`${url}/components/${component}`)),
      'a composition': () => made(owner.put(`${url}/pages/${page}/composition`, composition)),
      'a composition gone': () => made(owner.delete(`${url}/pages/${page}/composition`)),
      'the checks of a frame': () => made(owner.put(`/api/frames/${frame.id}/lint`, { lint: issues })),
      'a workspace': () => made(owner.put(`${url}/workspace`, { workspaceId: workspace.id })),
      'the statuses of the workspace': () =>
        made(
          owner.put(`/api/workspaces/${workspace.id}/frame-statuses`, {
            statuses: DEFAULT_FRAME_STATUSES.map((status) => ({ ...status, name: `${status.name}!` })),
          }),
        ),
      'a library': () => made(owner.post('/api/libraries', { canvasId: canvas, preset: 'sheets' })),
      'a reference': async () => {
        reference = (await made<{ id: string }>(owner.post(`${url}/references`, { frameId: frame.id }))).id
      },
      'a reference gone': () => made(owner.delete(`${url}/references/${reference}`)),
      'a page copied': async () => {
        copied = (await made<{ page: { id: string } }>(owner.post(`${url}/pages/${page}/duplicate`))).page.id
      },
      'a guide': () => made(owner.put(`${url}/guides/g1`, { pageId: copied, axis: 'v', at: 10 })),
      'a frame deleted': () => made(owner.delete(`/api/frames/${frame.id}`)),
      published: () => made(owner.put(`${url}/publish`, { description: 'x', category: 'website' })),
    }
    for (const [name, change] of Object.entries(changes)) {
      const before = unpack(await fromRust(canvas))
      await change()
      const [after, expected] = [unpack(await fromRust(canvas)), unpack(await fromNode(canvas))]
      expect(after, name).not.toBe(before)
      expect(after, name).toBe(expected)
    }
  })

  it('never answers from before a change already confirmed, whoever writes and reads', async () => {
    const owner = people.edit
    const names = await Promise.all(
      [0, 1, 2].map(() => made<{ id: string }>(owner.post(`/api/canvases/${canvas}/frames`, { name: '0', html: '' }))),
    )
    const confirmed = names.map(() => 0)
    const until = Date.now() + 4000
    let reads = 0
    const write = async (i: number) => {
      while (Date.now() < until) {
        const next = confirmed[i]! + 1
        await made(owner.patch(`/api/frames/${names[i]!.id}`, { name: String(next) }))
        confirmed[i] = next
        /* bursts, then a rest: copies are reused too */
        if (next % 5 === 0) await new Promise((resolve) => setTimeout(resolve, 30))
      }
    }
    const read = async (role: Role) => {
      while (Date.now() < until) {
        const known = [...confirmed]
        const answer = await fromRust(canvas, role, undefined, GZIP)
        const { frames } = JSON.parse(unpack(answer)) as { frames: { id: string; name: string }[] }
        const seen = names.map(({ id }) => Number(frames.find((frame) => frame.id === id)?.name))
        for (const [i, value] of seen.entries()) expect(value).toBeGreaterThanOrEqual(known[i]!)
        reads++
      }
    }
    await Promise.all(
      [...names.keys()].map(write).concat(ROLES.flatMap((role) => [read(role), read(role), read(role)])),
    )
    expect(Math.min(...confirmed)).toBeGreaterThan(20)
    expect(reads).toBeGreaterThan(middle.asked.length)
  }, 30_000)

  describe('leaves it to Node', () => {
    it('when Node fails, and keeps no trace of it', async () => {
      await made(people.edit.patch(`/api/canvases/${canvas}`, { name: 'failing' }))
      for (const status of [500, 404]) {
        middle.status = status
        expect((await fromRust(canvas)).status).toBe(503)
      }
      middle.status = undefined
      expect((await fromRust(canvas)).status).toBe(200)
    })

    it('when the file is gone', async () => {
      expect((await fromRust(canvas)).status).toBe(200)
      renameSync(file, `${file}.gone`)
      expect((await fromRust(canvas)).status).toBe(503)
      renameSync(`${file}.gone`, file)
      expect((await fromRust(canvas)).status).toBe(200)
    })

    it('when the file was emptied, as Node does when it cannot write a number', async () => {
      expect((await fromRust(canvas)).status).toBe(200)
      const whole = readFileSync(file)
      truncateSync(file)
      expect((await fromRust(canvas)).status).toBe(503)
      writeFileSync(file, whole)
      expect((await fromRust(canvas)).status).toBe(200)
    })
  })

  it('gives nobody the internal route', async () => {
    for (const headers of [{}, { cookie: people.edit.header() }, { 'x-diazo-secret': '0'.repeat(64) }])
      expect((await send(node.port, 'GET', `/internal/canvases/${canvas}?role=edit`, headers)).status).toBe(404)
  })

  it('forgets everything when Node starts again', async () => {
    await fromRust(canvas)
    node.stop({ keepData: true })
    await node.stopped
    node = await startServer({ CANVAS_VERSIONS_FILE: file }, node.dataDir)
    middle.asked = []
    const [a, b] = [unpack(await fromNode(canvas)), unpack(await fromRust(canvas))]
    expect(b).toBe(a)
    expect(middle.asked).toHaveLength(1)
    await people.edit.delete(`/api/canvases/${canvas}`)
    expect((await fromRust(canvas)).status).toBe(404)
  }, 60_000)
})
