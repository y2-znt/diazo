import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, type Server } from './harness.ts'
import { rustBinary, send } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres } from './realPostgres.ts'

vi.setConfig({ testTimeout: 90000, hookTimeout: 180000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = binary && (url || process.env.EMBEDDED_POSTGRES_BIN)

const nap = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe.skipIf(!available)('Rust component reads on Postgres', () => {
  let local: LocalPostgres | undefined
  let db: Awaited<ReturnType<typeof startPostgresDatabase>>
  let server: Server
  let control: Server
  let owner: Client
  let ownerNode: Client
  let viewer: Client
  let viewerNode: Client
  let stranger: Client
  let strangerNode: Client
  let anonymous: Client
  let anonymousNode: Client
  let mainId: string
  let olderId: string
  let newerId: string
  let tagId: string
  let importedTagId: string
  const secrets = 'components-tests-secret-only-for-testing'

  const env = (rust: boolean) => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: secrets,
    DIAZO_TEST_CANVAS_OWNER: rust ? '1' : '',
    RESIDENT_TASK_LIMIT: '100',
    RUST_SERVER_BIN: rust ? path.resolve(binary!) : '',
  })

  const copied = (client: Client, from: Client) => {
    client.cookies = new Map(from.cookies)
    return client
  }

  async function createCanvas(client: Client, name: string) {
    const res = await client.post('/api/canvases', { name })
    const canvas = (await res.json()) as { id: string }
    expect(res.status, JSON.stringify(canvas)).toBe(200)
    return canvas.id
  }

  async function addComponent(client: Client, canvasId: string, name: string, className: string) {
    const frameRes = await client.post(`/api/canvases/${canvasId}/frames`, {
      name: 'Main',
      html: `<!doctype html><html><head><style>.${className}{color:red}</style></head><body><div class="wrap"><span class="${className}" data-doop-id="tagone">One</span><span class="${className}">Two</span></div></body></html>`,
    })
    const frame = (await frameRes.json()) as { id: string }
    expect(frameRes.status).toBe(200)
    const res = await client.post(`/api/canvases/${canvasId}/components`, {
      name,
      frameId: frame.id,
      element: 'tagone',
      replaceMatching: true,
    })
    const body = (await res.json()) as { component: { id: string }; converted: { frameId: string }[] }
    expect(res.status, JSON.stringify(body)).toBe(200)
    return { frameId: frame.id, componentId: body.component.id }
  }

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    db = await startPostgresDatabase(url || local!.url)
    const seed = await boot(env(false), undefined, inject('templateDir'))
    let seedOwner: Client
    let seedViewer: Client
    let seedStranger: Client
    try {
      seedOwner = await new Client(seed).signUp('components-owner@test.dev', 'Owner')
      seedViewer = await new Client(seed).signUp('components-viewer@test.dev', 'Viewer')
      seedStranger = await new Client(seed).signUp('components-stranger@test.dev', 'Stranger')

      olderId = await createCanvas(seedOwner, 'Older library')
      await addComponent(seedOwner, olderId, 'Button', 'btn')
      await nap(25)

      mainId = await createCanvas(seedOwner, 'Components')
      const tag = await addComponent(seedOwner, mainId, 'Tag', 'tag')
      tagId = tag.componentId
      const patch = await seedOwner.patch(`/api/canvases/${mainId}/components/${tagId}`, {
        description: 'A reusable tag',
        props: [
          { name: 'tone', type: 'enum', options: ['primary', 'ghost'], default: 'primary' },
          { name: 'label', type: 'text' },
        ],
        code: { path: 'src/Tag.tsx', name: 'Tag' },
      })
      expect(patch.status).toBe(200)
      const uses = await seedOwner.post(`/api/canvases/${mainId}/frames`, { name: 'Uses', html: '<html></html>' })
      const usesFrame = (await uses.json()) as { id: string }
      const written = await seedOwner.patch(`/api/frames/${usesFrame.id}`, {
        html: '<!doctype html><html><body><doop-use component="Tag" tone="ghost" label="Go"></doop-use></body></html>',
      })
      expect(written.status, await written.text()).toBe(200)
      await nap(25)

      newerId = await createCanvas(seedOwner, 'Newer library')
      const imported = await seedOwner.post(`/api/canvases/${newerId}/components/import`, {
        sourceCanvasId: mainId,
        component: 'Tag',
      })
      const importedBody = (await imported.json()) as { id: string }
      expect(imported.status, JSON.stringify(importedBody)).toBe(200)
      importedTagId = importedBody.id
      await addComponent(seedOwner, newerId, 'Chip', 'chip')
      await nap(25)

      const bumped = await seedOwner.patch(`/api/canvases/${mainId}/components/${tagId}`, {
        find: 'One',
        replace: 'Updated',
      })
      expect(bumped.status, await bumped.text()).toBe(200)
      const shared = await seedOwner.patch(`/api/canvases/${mainId}`, { linkAccess: 'view' })
      expect(shared.status, await shared.text()).toBe(200)
    } finally {
      seed.stop()
      await seed.stopped
    }

    await db.pg.query('update components set template=$1 where canvas_id=$2 and id=$3', [
      '<tr data-doop-part="row"><td data-doop-part="cell" class="a" data-doop-prop="label">One</td><td data-doop-part="cell" class="b">Two</td></tr>',
      mainId,
      tagId,
    ])

    server = await boot(env(true), undefined, inject('templateDir'))
    control = await boot(env(false), undefined, inject('templateDir'))

    /* The clients signed up on the seed server; their sessions live in Postgres. */
    owner = copied(new Client(server), seedOwner!)
    ownerNode = copied(new Client(control), seedOwner!)
    viewer = copied(new Client(server), seedViewer!)
    viewerNode = copied(new Client(control), seedViewer!)
    stranger = copied(new Client(server), seedStranger!)
    strangerNode = copied(new Client(control), seedStranger!)
    anonymous = new Client(server)
    anonymousNode = new Client(control)
  })

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    control?.stop()
    await control?.stopped
    await db?.remove()
    await local?.stop()
  })

  async function compare(client: Client, reference: Client, route: string, headers: Record<string, string> = {}) {
    const [fromRust, fromNode] = await Promise.all([client.req(route, { headers }), reference.req(route, { headers })])
    const [rustText, nodeText] = await Promise.all([fromRust.text(), fromNode.text()])
    expect(fromRust.status, route).toBe(fromNode.status)
    expect(rustText, route).toBe(nodeText)
    expect(fromRust.headers.get('content-type'), route).toBe(fromNode.headers.get('content-type'))
    expect(fromRust.headers.get('etag'), route).toBe(fromNode.headers.get('etag'))
    return { response: fromRust, body: rustText }
  }

  it('lists components with the same details as Node', async () => {
    const result = await compare(owner, ownerNode, `/api/canvases/${mainId}/components`)
    expect(result.response.status).toBe(200)
    expect(result.response.headers.get('x-powered-by')).toBeNull()
    const list = JSON.parse(result.body) as {
      id: string
      name: string
      rev: number
      instances: number
      template: string
      parts: { key: string; tag: string; text_prop?: string }[]
      usage_by_frame: { name: string; instances: number; approved: boolean }[]
      versions: { rev: number; saved_at: number; saved_by: string }[]
      main_frame_id: string
      main_image_url: string
      updated_at: string
    }[]
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      id: tagId,
      name: 'Tag',
      main_frame_id: expect.any(String),
      updated_at: expect.stringMatching(/Z$/),
    })
    expect(list[0]!.usage_by_frame).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Uses', instances: 1, approved: false })]),
    )
    expect(list[0]!.rev).toBeGreaterThan(1)
    expect(list[0]!.instances).toBeGreaterThanOrEqual(2)
    expect(list[0]!.parts).toEqual([
      { key: 'row', tag: 'tr' },
      { key: 'cell', tag: 'td', class: 'a', text_prop: 'label' },
    ])
    expect(list[0]!.versions.length).toBeGreaterThan(0)
    expect(list[0]!.versions[0]).toMatchObject({ saved_by: 'Owner' })
  })

  it('lists the other canvases this person can import from, in Node order', async () => {
    const result = await compare(owner, ownerNode, `/api/canvases/${mainId}/component-libraries`)
    expect(result.response.status).toBe(200)
    expect(result.response.headers.get('x-powered-by')).toBeNull()
    const list = JSON.parse(result.body) as {
      id: string
      name: string
      components: {
        id: string
        name: string
        signature: string
        usage: string
        library_update_available?: { from_rev: number; to_rev: number; canvas_id: string }
      }[]
    }[]
    expect(list.map((library) => library.id)).toEqual([newerId, olderId])
    expect(list[0]!.name).toBe('Newer library')
    expect(list[0]!.components.map((component) => component.name)).toEqual(['Chip', 'Tag'])
    const imported = list[0]!.components.find((component) => component.id === importedTagId)
    expect(imported).toMatchObject({
      signature: expect.stringContaining('Tag(tone: primary|ghost = primary'),
      usage: expect.stringContaining('<doop-use component="Tag" tone="primary"'),
      library_update_available: { canvas_id: mainId },
    })
    expect(imported!.library_update_available!.to_rev).toBeGreaterThan(imported!.library_update_available!.from_rev)
    expect(list[1]!.components.map((component) => component.name)).toEqual(['Button'])
  })

  it('sees a library from the other side without a pending update', async () => {
    const result = await compare(owner, ownerNode, `/api/canvases/${newerId}/component-libraries`)
    expect(result.response.status).toBe(200)
    const list = JSON.parse(result.body) as {
      id: string
      components: { name: string; library_update_available?: unknown }[]
    }[]
    const main = list.find((library) => library.id === mainId)
    expect(main?.components.find((component) => component.name === 'Tag')?.library_update_available).toBeUndefined()
  })

  it('accepts query strings, trailing slashes and path case like Express', async () => {
    await compare(owner, ownerNode, `/api/canvases/${mainId}/components/?x=1`)
    await compare(owner, ownerNode, `/API/Canvases/${mainId}/Component-Libraries/`)
  })

  it('checks access and returns the same refusals as Node', async () => {
    for (const [route, status] of [
      [`/api/canvases/${mainId}/components`, 200],
      [`/api/canvases/${mainId}/component-libraries`, 403],
    ] as const) {
      const result = await compare(viewer, viewerNode, route)
      expect(result.response.status).toBe(status)
    }
    for (const [route, status] of [
      [`/api/canvases/${mainId}/components`, 200],
      [`/api/canvases/${mainId}/component-libraries`, 403],
      [`/api/canvases/${newerId}/components`, 403],
      ['/api/canvases/missing/components', 404],
    ] as const) {
      const result = await compare(stranger, strangerNode, route)
      expect(result.response.status).toBe(status)
    }
    for (const route of [`/api/canvases/${mainId}/components`, `/api/canvases/${mainId}/component-libraries`]) {
      const result = await compare(anonymous, anonymousNode, route)
      expect(result.response.status).toBe(401)
    }
  })

  it('revalidates a fresh cached answer with 304 on both servers', async () => {
    const route = `/api/canvases/${mainId}/components`
    const first = await owner.req(route)
    const etag = first.headers.get('etag')
    expect(etag).toBeTruthy()
    const headers = { cookie: owner.header(), 'if-none-match': etag! }
    const [fromRust, fromNode] = await Promise.all([
      send(server.port, 'GET', route, headers),
      send(control.port, 'GET', route, headers),
    ])
    expect(fromRust.status).toBe(304)
    expect(fromNode.status).toBe(304)
    expect(fromRust.body).toBe('')
    expect(fromNode.body).toBe('')
    expect(fromRust.headers.etag).toBe(fromNode.headers.etag)
  })
})
