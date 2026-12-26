/*
 * Opening a canvas, from the Node server and from the copies the Rust server
 * in front of it keeps (ADR 0017): the same answer, and never one from before a
 * change that somebody already knows of.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import type { OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { DEFAULT_FRAME_STATUSES } from '../shared/frameStatuses.ts'
import { boot, Client, until, type Server } from './harness.ts'
import {
  differences,
  POWERED_BY,
  rustBinary,
  send,
  startMiddle,
  startRust,
  writtenBy,
  type Middle,
  type RustServer,
} from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
/** Rust asking Node for a canvas */
const READING = /^\/internal\/canvases\/[^/?]+\?role=/
const ROLES = ['edit', 'comment', 'view'] as const
type Role = (typeof ROLES)[number]
const GZIP = { 'accept-encoding': 'gzip' }

describe.skipIf(!binary)('Node and Rust send the same canvas', () => {
  let dir: string
  let file: string
  let node: Server
  let rust: RustServer
  let database: Awaited<ReturnType<typeof startDatabase>>
  let env: Record<string, string>
  let middle: Middle
  const people = {} as Record<Role, Client>
  let canvas: string
  let small: string
  let page: string

  const unpack = (answer: Awaited<ReturnType<typeof send>>) =>
    answer.headers['content-encoding'] === 'gzip'
      ? gunzipSync(Buffer.from(answer.body, 'latin1')).toString()
      : Buffer.from(answer.body, 'latin1').toString()

  const open = (port: number, id: string, role: Role, pageId?: string, headers: OutgoingHttpHeaders = {}) =>
    send(port, 'GET', `/api/canvases/${id}${pageId === undefined ? '' : `?pageId=${pageId}`}`, {
      cookie: people[role].header(),
      ...headers,
    })
  const fromNode = (id: string, role: Role = 'edit', pageId?: string, headers?: OutgoingHttpHeaders) =>
    open(node.port, id, role, pageId, headers)
  /** What Rust says itself. */
  const fromRust = async (id: string, role: Role = 'edit', pageId?: string, headers?: OutgoingHttpHeaders) => {
    const answer = await open(rust.port, id, role, pageId, headers)
    expect(writtenBy(answer)).toBe('rust')
    return answer
  }
  const canvasesAsked = () => middle.asked.filter((url) => !url.includes('/role?'))

  async function made<T>(response: Promise<Response>): Promise<T> {
    const res = await response
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
    return (await res.json()) as T
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-canvases-'))
    file = path.join(dir, 'versions')
    database = await startDatabase()
    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: file,
    }
    node = await boot(env, undefined, inject('templateDir'))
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

  beforeEach(() => {
    middle.asked = []
    middle.delay = 0
    middle.holds = []
    middle.failsWith = undefined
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
          const a = await open(node.port, canvas, role, pageId, headers)
          const b = await open(rust.port, canvas, role, pageId, headers)
          expect(b.headers['content-encoding']).toBe(a.headers['content-encoding'])
          const plain = (answer: typeof a) => {
            const { 'content-length': _length, 'transfer-encoding': _chunked, ...rest } = answer.headers
            return { ...answer, headers: rest, body: unpack(answer) }
          }
          const byRust = pageId === undefined || pageId === page
          expect(differences(plain(a), plain(b)), POWERED_BY).toEqual(byRust ? ['header:x-powered-by'] : [])
        }
      })
    })

    it('a canvas too small to pack, one that does not exist, and odd names', async () => {
      for (const id of [small, 'missing', '%2e%2e%2fhealthz', '%C3%A9%3Fx', 'a%20b']) {
        const [a, b] = [
          await open(node.port, id, 'edit', undefined, GZIP),
          await open(rust.port, id, 'edit', undefined, GZIP),
        ]
        expect(differences(a, b), POWERED_BY).toEqual(id === small ? ['header:x-powered-by'] : [])
      }
    })

    it('an address written another way, which is for Node', async () => {
      const cookie = people.edit.header()
      const encoded = `%${canvas.charCodeAt(0).toString(16)}${canvas.slice(1)}`
      for (const url of [
        `/api/canvases/${canvas}/`,
        `/API/canvases/${canvas}`,
        `/api/canvases/${encoded}`,
        `/api/canvases/${canvas}?pageId=${page}&pageId=x`,
      ]) {
        const [a, b] = [await send(node.port, 'GET', url, { cookie }), await send(rust.port, 'GET', url, { cookie })]
        expect(differences(a, b), url).toEqual([])
      }
    })

    it.each([
      ['with a body', { 'transfer-encoding': 'chunked' }],
      ['for another protocol', { connection: 'upgrade', upgrade: 'other' }],
    ])('a request %s, which is for Node', async (_name, headers) => {
      const [a, b] = [
        await fromNode(small, 'edit', undefined, headers),
        await open(rust.port, small, 'edit', undefined, headers),
      ]
      expect(differences(a, b)).toEqual([])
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

  it('refuses someone who loses access while the canvas is being read', async () => {
    await made(people.edit.patch(`/api/canvases/${canvas}`, { linkAccess: 'view', name: 'before the read' }))
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    middle.holds = [{ match: READING, release: gate }]
    const answer = send(rust.port, 'GET', `/api/canvases/${canvas}`, { cookie: people.view.header() })
    try {
      await until(() => middle.asked.some((url) => READING.test(url)), 'the canvas read to reach Node')
      await made(people.edit.patch(`/api/canvases/${canvas}`, { linkAccess: 'none' }))
      release()
      const refused = await answer
      expect(refused.status).toBe(403)
      expect(writtenBy(refused)).toBe('node')
    } finally {
      release()
      middle.holds = []
      await people.edit.patch(`/api/canvases/${canvas}`, { linkAccess: 'comment' })
    }
  })

  it('refuses someone who loses access while a large canvas is being packed', async () => {
    const { id } = await made<{ id: string }>(people.edit.post('/api/canvases', { name: 'large' }))
    await made(people.edit.patch(`/api/canvases/${id}`, { linkAccess: 'view' }))
    for (let i = 0; i < 8; i++) {
      const html = `<p>${randomBytes(750_000).toString('base64')}</p>`
      await made(people.edit.post(`/api/canvases/${id}/frames`, { name: `f${i}`, html }))
    }
    middle.answered = []
    const headers = { cookie: people.view.header(), 'accept-encoding': 'gzip' }
    const answer = send(rust.port, 'GET', `/api/canvases/${id}`, headers)
    await until(() => middle.answered.some((url) => READING.test(url)), 'the canvas to reach Rust')
    await made(people.edit.patch(`/api/canvases/${id}`, { linkAccess: 'none' }))
    const refused = await answer
    expect(refused.status).toBe(403)
    expect(writtenBy(refused)).toBe('node')
  }, 30_000)

  describe('asks Node as little as it can', () => {
    it('once per change, however many come', async () => {
      await made(people.edit.patch(`/api/canvases/${canvas}`, { name: 'once' }))
      middle.delay = 100
      const together = await Promise.all(Array.from({ length: 40 }, () => fromRust(canvas, 'edit', undefined, GZIP)))
      expect(new Set(together.map((answer) => answer.body)).size).toBe(1)
      await fromRust(canvas)
      expect(canvasesAsked()).toHaveLength(1)
      /* the rights too are kept once known */
      middle.asked = []
      await fromRust(canvas)
      expect(middle.asked).toEqual([])
    })

    it('not again when another canvas changes', async () => {
      await fromRust(canvas)
      middle.asked = []
      await made(people.edit.patch(`/api/canvases/${small}`, { name: 'other' }))
      await fromRust(canvas)
      expect(middle.asked).toEqual([])
    })
  })

  /** Its items are read in the background, and the canvas changes meanwhile. */
  const libraryRead = async () => {
    await made(people.edit.post('/api/libraries', { canvasId: canvas, preset: 'sheets' }))
    const status = async () => {
      const { library } = JSON.parse(unpack(await fromRust(canvas))) as { library?: { index?: { status: string } } }
      return library?.index?.status
    }
    await vi.waitFor(async () => expect(await status()).toBe('done'), { timeout: 10_000 })
  }

  it('has every kind of change', async () => {
    const owner = people.edit
    const url = `/api/canvases/${canvas}`
    const frame = await made<{ id: string }>(owner.post(`${url}/frames`, { name: 'new', html: '<b>1</b>' }))
    const other = (await made<{ id: string }>(people.comment.get('/api/me'))).id
    let reference = ''
    let copied = ''
    let component = { id: '', mainFrameId: '' }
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
        const answer = made<{ component: typeof component }>(
          owner.post(`${url}/components`, { name: 'Tag', html: '<b>tag</b>' }),
        )
        component = (await answer).component
      },
      'a component, its frame as it was': () =>
        made(owner.patch(`${url}/components/${component.id}`, { description: 'a tag' })),
      'the frame of a component gone': () => made(owner.delete(`/api/frames/${component.mainFrameId}`)),
      'a component gone': () => made(owner.delete(`${url}/components/${component.id}`)),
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
      'a library': libraryRead,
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
    await made(owner.patch(`/api/canvases/${canvas}`, { linkAccess: 'comment' }))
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
    expect(reads).toBeGreaterThan(canvasesAsked().length)
  }, 30_000)

  describe('leaves it to Node', () => {
    const writer = async () => {
      const answer = await open(rust.port, canvas, 'edit')
      expect(answer.status).toBe(200)
      return writtenBy(answer)
    }

    it('when Node does not give it a copy, and keeps no trace of it', async () => {
      await made(people.edit.patch(`/api/canvases/${canvas}`, { name: 'failing' }))
      for (const status of [500, 404]) {
        middle.failsWith = status
        expect(await writer()).toBe('node')
      }
      middle.failsWith = undefined
      expect(await writer()).toBe('rust')
    })

    it('when the file is gone', async () => {
      expect(await writer()).toBe('rust')
      renameSync(file, `${file}.gone`)
      expect(await writer()).toBe('node')
      renameSync(`${file}.gone`, file)
      expect(await writer()).toBe('rust')
    })

    it('when the file was emptied, as Node does when it cannot write a number', async () => {
      expect(await writer()).toBe('rust')
      const whole = readFileSync(file)
      truncateSync(file)
      expect(await writer()).toBe('node')
      writeFileSync(file, whole)
      expect(await writer()).toBe('rust')
    })
  })

  it('gives nobody the internal routes', async () => {
    const { id: user } = await made<{ id: string }>(people.edit.get('/api/me'))
    const frame = await made<{ id: string }>(people.edit.post(`/api/canvases/${canvas}/frames`, { name: 'internal' }))
    for (const { port } of [node, rust])
      for (const url of [
        `/internal/canvases/${canvas}?role=edit`,
        `/internal/canvases/${canvas}/role?user=${user}`,
        `/internal/frames/${frame.id}/role?user=${user}`,
      ])
        for (const headers of [{}, { cookie: people.edit.header() }, { 'x-diazo-secret': '0'.repeat(64) }]) {
          const answer = await send(port, 'GET', url, headers)
          expect([answer.status, answer.headers['x-canvas-role']]).toEqual([404, undefined])
        }
  })

  it('forgets everything when Node starts again', async () => {
    await fromRust(canvas)
    node.stop({ keepData: true })
    await node.stopped
    node = await boot(env, node.dataDir)
    middle.asked = []
    const [a, b] = [unpack(await fromNode(canvas)), unpack(await fromRust(canvas))]
    expect(b).toBe(a)
    expect(middle.asked).toHaveLength(2)
    await made(people.edit.delete(`/api/canvases/${canvas}`))
    expect((await open(rust.port, canvas, 'edit')).status).toBe(404)
  }, 60_000)
})
