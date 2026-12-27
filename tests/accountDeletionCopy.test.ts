import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { expect, it, vi } from 'vitest'
import { user } from '../server/db/auth-schema.ts'
import { db } from '../server/db/index.ts'
import { canvases, frames } from '../server/db/schema.ts'
import { store } from '../server/store.ts'
import { purgeUserData, forgetLatecomers } from '../server/accountDeletion.ts'

const gate = vi.hoisted(() => {
  let started!: () => void
  let finish!: () => void
  const startedPromise = new Promise<void>((resolve) => (started = resolve))
  const finishPromise = new Promise<void>((resolve) => (finish = resolve))
  return {
    id: '',
    started: startedPromise,
    finish: finishPromise,
    release: () => started(),
    releaseFinish: () => finish(),
  }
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

it('removes a copy whose write finishes after both passes', async () => {
  await migrate(db as Parameters<typeof migrate>[0], { migrationsFolder: 'server/db/migrations' })
  await db.insert(user).values({ id: 'alice', name: 'Alice', email: 'alice@test.dev' })
  const source = store.createCanvas('Source', 'bob')
  store.addMember(source.id, 'alice', 'bob')
  const pending = store.duplicateCanvas(source.id, 'alice', 'Alice')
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
