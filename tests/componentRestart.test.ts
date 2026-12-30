import { beforeAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { db } from '../server/db/index.ts'
import type { ComponentDef } from '../shared/components.ts'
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
const { createComponentFromElement, createComponentFromHtml } = await import('../server/componentActions.ts')
const t = await import('../server/db/schema.ts')
const { INSTANCE_ATTR } = await import('../shared/components.ts')

const actor = { name: 'Tester', kind: 'user', color: '#000', clientId: 'x' } as unknown as Actor

const doc = (body: string) =>
  `<!doctype html><html><head><style>.tag { color: red; font-weight: 600 }</style></head><body>${body}</body></html>`

const componentOf = (canvasId: string, id: string) => store.getComponents(canvasId).find((def) => def.id === id)!

/** The record createComponentFromHtml/Element save first, before its design. */
const emptyRecord = (def: ComponentDef): ComponentDef => ({
  ...def,
  template: '',
  css: '',
  rawCss: '',
  head: [],
  props: [],
  slots: [],
  rev: 0,
  mainFrameId: null,
  history: [],
})

/** Store hydrated again from the database, then the canvas opened. */
async function restart(canvasId: string) {
  await persist.flush((frameId) => store.getFrame(frameId))
  const { canvases } = await persist.hydrate()
  store.init(canvases.filter((c) => c.id === canvasId))
  await store.load(canvasId)
}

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
    const designed = componentOf(canvas.id, id)
    expect(designed.rev).toBe(1)
    expect(designed.mainFrameId).toBe(frame.id)
    expect(designed.template).not.toBe('')
    const frameHtml = store.getFrame(frame.id)!.html

    /* a crash left the first save only: empty record, design still in the frame */
    persist.saveComponent(canvas.id, emptyRecord(designed))
    await persist.flush(() => undefined)

    const { canvases } = await persist.hydrate()
    store.init(canvases.filter((c) => c.id === canvas.id))
    expect(store.isLoaded(canvas.id)).toBe(false)
    expect(componentOf(canvas.id, id)).toMatchObject({ rev: 0, template: '', mainFrameId: null })

    await store.load(canvas.id)

    expect(componentOf(canvas.id, id)).toMatchObject({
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
    expect(componentOf(canvas.id, empty.id)).toMatchObject({ rev: 0, template: '', mainFrameId: null })
  })

  it('restores a component whose main sits inside another component main', async () => {
    const canvas = store.createCanvas('Nested main', 'owner')
    const frame = actions.createFrame(
      canvas.id,
      {
        name: 'Card',
        html: doc('<section data-doop-id="outera"><button data-doop-id="innerb">One</button></section>'),
      },
      actor,
    )!
    const inner = createComponentFromElement(canvas.id, { name: 'Inner', frameId: frame.id, element: 'innerb' }, actor)
    const outer = createComponentFromElement(canvas.id, { name: 'Outer', frameId: frame.id, element: 'outera' }, actor)
    await persist.flush((frameId) => store.getFrame(frameId))
    const designedInner = componentOf(canvas.id, inner.component.id)
    const designedOuter = componentOf(canvas.id, outer.component.id)
    expect(designedInner.rev).toBe(1)
    expect(designedOuter.rev).toBe(1)

    /* the inner main is nested in the outer main, so only a full search finds it */
    persist.saveComponent(canvas.id, emptyRecord(designedInner))
    await restart(canvas.id)

    expect(componentOf(canvas.id, inner.component.id)).toMatchObject({
      rev: 1,
      mainFrameId: frame.id,
      template: designedInner.template,
      css: designedInner.css,
    })
    expect(componentOf(canvas.id, outer.component.id).template).toBe(designedOuter.template)
  })

  it('restores the components an empty component uses before it', async () => {
    const canvas = store.createCanvas('Dependencies', 'owner')
    const inner = createComponentFromHtml(
      canvas.id,
      {
        name: 'Zeta',
        html: '<div class="tag"><b data-doop-prop="label">Hi</b><div data-doop-slot="body">d</div></div>',
      },
      actor,
    )
    const outer = createComponentFromHtml(
      canvas.id,
      {
        name: 'Alpha',
        html: '<section><doop-use component="Zeta" label="Custom"><template slot="body"><i>MINE</i></template></doop-use></section>',
      },
      actor,
    )
    await persist.flush((frameId) => store.getFrame(frameId))
    const designedInner = componentOf(canvas.id, inner.id)
    const designedOuter = componentOf(canvas.id, outer.id)
    expect(designedOuter.template).toContain('MINE')

    persist.saveComponent(canvas.id, emptyRecord(designedInner))
    persist.saveComponent(canvas.id, emptyRecord(designedOuter))
    await persist.flush(() => undefined)
    const { canvases } = await persist.hydrate()
    store.init(canvases.filter((c) => c.id === canvas.id))
    /* hydrated alphabetically: Alpha (the user) comes before Zeta */
    expect(store.getComponents(canvas.id).map((def) => def.name)).toEqual(['Alpha', 'Zeta'])

    await store.load(canvas.id)

    expect(componentOf(canvas.id, inner.id)).toMatchObject({
      rev: 1,
      mainFrameId: designedInner.mainFrameId,
      template: designedInner.template,
      css: designedInner.css,
      rawCss: designedInner.rawCss,
      head: designedInner.head,
      props: designedInner.props,
      slots: designedInner.slots,
    })
    expect(componentOf(canvas.id, outer.id)).toMatchObject({
      rev: 1,
      mainFrameId: designedOuter.mainFrameId,
      template: designedOuter.template,
      css: designedOuter.css,
      rawCss: designedOuter.rawCss,
      head: designedOuter.head,
      props: designedOuter.props,
      slots: designedOuter.slots,
    })
  })

  it('isolates a component that cannot be read back so the canvas still opens', async () => {
    const canvas = store.createCanvas('Deep', 'owner')
    const goodFrame = actions.createFrame(
      canvas.id,
      { name: 'Good main', html: doc('<button class="tag" data-doop-id="goodid">One</button>') },
      actor,
    )!
    const good = createComponentFromElement(
      canvas.id,
      { name: 'Good', frameId: goodFrame.id, element: 'goodid' },
      actor,
    )
    const deepFrame = actions.createFrame(canvas.id, { name: 'Deep main', html: doc('<p>x</p>') }, actor)!
    await persist.flush((frameId) => store.getFrame(frameId))
    const designedGood = componentOf(canvas.id, good.component.id)

    const deepId = 'cdeep6000'
    const now = Date.now()
    persist.saveComponent(canvas.id, {
      id: deepId,
      name: 'Deep',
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
    })
    store.updateFrame(
      deepFrame.id,
      {
        html: doc(`<div data-doop-component="${deepId}">${'<div>'.repeat(6000)}x${'</div>'.repeat(6000)}</div>`),
      },
      'Tester',
    )
    persist.saveComponent(canvas.id, emptyRecord(designedGood))

    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await restart(canvas.id)

      expect(store.isLoaded(canvas.id)).toBe(true)
      expect(componentOf(canvas.id, good.component.id)).toMatchObject({
        rev: 1,
        template: designedGood.template,
        css: designedGood.css,
      })
      expect(componentOf(canvas.id, deepId)).toMatchObject({ rev: 0, template: '' })
      expect(logged).toHaveBeenCalledWith(
        '[components] could not restore an empty component',
        canvas.id,
        deepId,
        expect.any(Error),
      )
    } finally {
      logged.mockRestore()
    }
  })
})
