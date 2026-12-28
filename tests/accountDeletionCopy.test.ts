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
  const g = {
    id: '',
    loseCommitOn: 0,
    failReread: false,
    transactions: 0,
    ...deferred(),
    reset: () => Object.assign(g, { id: '', loseCommitOn: 0, failReread: false, transactions: 0, ...deferred() }),
  }
  return g
})
vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const real = drizzle(new PGlite())
  const transaction = real.transaction as unknown as <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>
  const db = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'transaction') {
        return async <T>(fn: (tx: unknown) => Promise<T>) => {
          gate.transactions += 1
          if (gate.failReread && gate.transactions === 3) {
            gate.failReread = false
            throw new Error('database unreachable')
          }
          const result = await transaction.call(real, fn)
          if (gate.transactions === gate.loseCommitOn) {
            gate.loseCommitOn = 0
            throw new Error('connection lost after COMMIT')
          }
          return result
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  return { db }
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
vi.mock('../server/workspaces.ts', () => ({
  workspaceIdsFor: () => [],
  holdAccountWorkspaces: () => () => {},
  inAccountWorkspaceWriteOrder: async (_userId: string, run: () => Promise<unknown>) => run(),
}))
vi.mock('../server/slack/jobs.ts', () => ({
  disconnectAgent: vi.fn(),
  disconnectAgentIn: vi.fn(async () => []),
  stopDisconnectedAgent: vi.fn(),
}))
vi.mock('../server/linear/jobs.ts', () => ({
  disconnectAgent: vi.fn(),
  disconnectAgentIn: vi.fn(async () => []),
  stopDisconnectedAgent: vi.fn(),
}))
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

it('treats a lost answer after COMMIT as a deleted account', async () => {
  await db.insert(user).values({ id: 'gone', name: 'Gone', email: 'gone@test.dev' })
  const mine = store.createCanvas('Mine', 'gone')
  gate.loseCommitOn = 2
  const result = await purgeUserData('gone')

  expect(result.deletedCanvases).toBe(1)
  expect(store.getCanvas(mine.id)).toBeUndefined()
  expect(await db.select({ id: user.id }).from(user).where(eq(user.id, 'gone'))).toEqual([])
}, 60_000)

it('finishes in the background when the account is unreachable right after COMMIT', async () => {
  await db.insert(user).values({ id: 'gone2', name: 'Gone2', email: 'gone2@test.dev' })
  const mine = store.createCanvas('Mine2', 'gone2')
  gate.loseCommitOn = 2
  gate.failReread = true
  await expect(purgeUserData('gone2')).rejects.toThrow('connection lost after COMMIT')
  for (let i = 0; i < 100 && store.getCanvas(mine.id); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))

  expect(store.getCanvas(mine.id)).toBeUndefined()
  expect(await db.select({ id: user.id }).from(user).where(eq(user.id, 'gone2'))).toEqual([])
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
