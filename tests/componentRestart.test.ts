import { beforeAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { db } from '../server/db/index.ts'
import type { Actor } from '../shared/types.ts'

/* A start after only the first save of a component landed: the row is empty
   (revision 0, no main frame known) while the frame still carries its main.
   Opening the canvas reads the design back from that frame. */

vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/store.ts')
const actions = await import('../server/actions.ts')
const { createComponentFromElement } = await import('../server/componentActions.ts')
const t = await import('../server/db/schema.ts')
const { INSTANCE_ATTR } = await import('../shared/components.ts')

const actor = { name: 'Tester', kind: 'user', color: '#000', clientId: 'x' } as unknown as Actor

const doc = (body: string) =>
  `<!doctype html><html><head><style>.tag { color: red; font-weight: 600 }</style></head><body>${body}</body></html>`

beforeAll(async () => {
  const { migrate } = await import('drizzle-orm/pglite/migrator')
  await migrate(db as unknown as ReturnType<typeof pgliteDrizzle>, { migrationsFolder: 'server/db/migrations' })
  const { user } = await import('../server/db/auth-schema.ts')
  await db.insert(user).values({ id: 'owner', name: 'Owner', email: 'owner@restart.test' })
})

describe('a component record left empty by a start', () => {
  it('gets its design back from its main frame when the canvas first opens', async () => {
    const canvas = store.createCanvas('Restart', 'owner')
    const frame = actions.createFrame(
      canvas.id,
      { name: 'Tag main', html: doc('<button class="tag" data-doop-id="tagone">One</button>') },
      actor,
    )!
    const created = createComponentFromElement(canvas.id, { name: 'Tag', frameId: frame.id, element: 'tagone' }, actor)
    const id = created.component.id
    await persist.flush((frameId) => store.getFrame(frameId))
    const designed = store.getComponents(canvas.id).find((def) => def.id === id)!
    expect(designed.rev).toBe(1)
    expect(designed.mainFrameId).toBe(frame.id)
    expect(designed.template).not.toBe('')
    const frameHtml = store.getFrame(frame.id)!.html

    /* a crash left the first save only: empty record, design still in the frame */
    const empty = {
      ...designed,
      template: '',
      css: '',
      rawCss: '',
      head: [],
      props: [],
      slots: [],
      rev: 0,
      mainFrameId: null,
      history: [],
    }
    persist.saveComponent(canvas.id, empty)
    await persist.flush(() => undefined)

    /* restart: the store is hydrated from the database again */
    const { canvases } = await persist.hydrate()
    store.init(canvases.filter((c) => c.id === canvas.id))
    expect(store.isLoaded(canvas.id)).toBe(false)
    expect(store.getComponents(canvas.id).find((def) => def.id === id)).toMatchObject({
      rev: 0,
      template: '',
      mainFrameId: null,
    })

    await store.load(canvas.id)

    const repaired = store.getComponents(canvas.id).find((def) => def.id === id)!
    expect(repaired).toMatchObject({
      rev: 1,
      mainFrameId: frame.id,
      template: designed.template,
      css: designed.css,
      rawCss: designed.rawCss,
      head: designed.head,
      props: designed.props,
      slots: designed.slots,
    })
    expect(store.getFrame(frame.id)!.html).toBe(frameHtml)

    await persist.flush(() => undefined)
    const [row] = await db.select().from(t.components).where(eq(t.components.id, id))
    expect(row).toMatchObject({
      rev: 1,
      mainFrameId: frame.id,
      template: designed.template,
      css: designed.css,
    })

    const page = actions.createFrame(canvas.id, { name: 'Page', html: '' }, actor)!
    actions.updateFrame(page.id, { html: doc('<doop-use component="Tag"></doop-use>') }, actor)
    const html = store.getFrame(page.id)!.html
    expect(html).toContain(`${INSTANCE_ATTR}="${id}"`)
    expect(html).toContain('One')
  })

  it('leaves alone an empty component whose main is not on the canvas', async () => {
    const canvas = store.createCanvas('Blank', 'owner')
    const frame = actions.createFrame(canvas.id, { name: 'Plain', html: doc('<p>plain</p>') }, actor)!
    await persist.flush((frameId) => store.getFrame(frameId))
    const now = Date.now()
    const empty = {
      id: 'cblank000',
      name: 'Blank',
      description: '',
      template: '',
      css: '',
      rawCss: '',
      head: [],
      props: [],
      slots: [],
      rev: 0,
      mainFrameId: null,
      history: [],
      createdAt: now,
      updatedAt: now,
      updatedBy: 'Tester',
    }
    persist.saveComponent(canvas.id, empty)
    await persist.flush(() => undefined)
    const { canvases } = await persist.hydrate()
    store.init(canvases.filter((c) => c.id === canvas.id))

    await store.load(canvas.id)

    expect(store.getFrame(frame.id)!.html).toContain('plain')
    expect(store.getComponents(canvas.id).find((def) => def.id === empty.id)).toMatchObject({
      rev: 0,
      template: '',
      mainFrameId: null,
    })
  })
})
