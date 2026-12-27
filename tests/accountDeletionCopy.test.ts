import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { user } from '../server/db/auth-schema.ts'
import { db } from '../server/db/index.ts'
import { canvases, frames } from '../server/db/schema.ts'
import { store } from '../server/store.ts'
import { purgeUserData, forgetLatecomers } from '../server/accountDeletion.ts'

const gate = vi.hoisted(() => {
  const deferred = () => {
    let started!: () => void
    let finish!: () => void
    const startedPromise = new Promise<void>((resolve) => (started = resolve))
    const finishPromise = new Promise<void>((resolve) => (finish = resolve))
    return { started: startedPromise, finish: finishPromise, release: () => started(), releaseFinish: () => finish() }
  }
  const g = { id: '', ...deferred(), reset: () => Object.assign(g, { id: '', ...deferred() }) }
  return g
})
vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  return { db: drizzle(new PGlite()) }
})
vi.mock('../server/db/persist.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/db/persist.ts')>()
  return {
    ...actual,
    saveCanvasCopy: async (canvas: Parameters<typeof actual.saveCanvasCopy>[0]) => {
      gate.id = canvas.id
      gate.release()
      await gate.finish
      return actual.saveCanvasCopy(canvas)
    },
  }
})
vi.mock('../server/workspaces.ts', () => ({ workspaceIdsFor: () => [] }))
vi.mock('../server/slack/jobs.ts', () => ({ disconnectAgent: vi.fn() }))
vi.mock('../server/linear/jobs.ts', () => ({ disconnectAgent: vi.fn() }))
vi.mock('../server/webhooks.ts', () => ({ forgetWebhooks: vi.fn() }))

beforeAll(async () => {
  await migrate(db as Parameters<typeof migrate>[0], { migrationsFolder: 'server/db/migrations' })
}, 60_000)

beforeEach(() => gate.reset())

async function sourceFor(owner: string) {
  const source = store.createCanvas(`Source ${owner}`, 'bob')
  store.addMember(source.id, owner, 'bob')
  return source
}

it('removes a copy whose write finishes after both passes', async () => {
  await db.insert(user).values({ id: 'alice', name: 'Alice', email: 'alice@test.dev' })
  const pending = store.duplicateCanvas((await sourceFor('alice')).id, 'alice', 'Alice')
  await gate.started
  await purgeUserData('alice')
  await db.delete(user).where(eq(user.id, 'alice'))
  await forgetLatecomers('alice')
  gate.releaseFinish()
  await expect(pending).rejects.toThrow('this account was deleted')
  expect(await db.select({ id: canvases.id }).from(canvases).where(eq(canvases.ownerId, 'alice'))).toEqual([])
  expect(await db.select({ id: frames.id }).from(frames).where(eq(frames.canvasId, gate.id))).toEqual([])
  expect(store.getCanvas(gate.id)).toBeUndefined()
}, 60_000)

it('hides a copy being written and undoes it once the deletion starts', async () => {
  await db.insert(user).values({ id: 'eve', name: 'Eve', email: 'eve@test.dev' })
  const pending = store.duplicateCanvas((await sourceFor('eve')).id, 'eve', 'Eve')
  await gate.started
  expect(store.listCanvases('eve').map((canvas) => canvas.id)).not.toContain(gate.id)
  await purgeUserData('eve')
  gate.releaseFinish()
  await expect(pending).rejects.toThrow('this account was deleted')
  expect(await db.select({ id: canvases.id }).from(canvases).where(eq(canvases.ownerId, 'eve'))).toEqual([])
  expect(store.getCanvas(gate.id)).toBeUndefined()
  await db.delete(user).where(eq(user.id, 'eve'))
  await forgetLatecomers('eve')
  expect(await db.select({ id: canvases.id }).from(canvases).where(eq(canvases.ownerId, 'eve'))).toEqual([])
}, 60_000)
