import { sql } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'

const rig = vi.hoisted(() => ({
  deleted: [] as string[],
  persisted: [] as string[],
  workspaces: new Map<string, Set<string>>(),
  dbDeletes: 0,
  waitForTransaction: null as null | { promise: Promise<void>; release: () => void },
}))
vi.mock('../server/db/persist.ts', () => {
  const noop = () => undefined
  return {
    deleteCanvas: (id: string) => rig.persisted.push(id),
    deleteFrame: noop,
    deleteGuideline: noop,
    deleteToken: noop,
    forgetCanvasSecrets: noop,
    deleteMember: (canvasId: string, userId: string) => rig.persisted.push(`member:${canvasId}:${userId}`),
    deleteReference: noop,
    deleteCanvasRows: noop,
    saveCanvas: noop,
    saveCanvasCopy: noop,
    saveFrame: noop,
    saveGuideline: noop,
    saveToken: noop,
    saveMember: noop,
    saveReference: noop,
  }
})
vi.mock('../server/db/index.ts', () => {
  const select = () => ({
    from: () => ({
      where: () =>
        Object.assign(sql`select 1`, {
          orderBy: async () => [...rig.workspaces.keys()].map((id) => ({ id })),
          for: async () => [{ ownerId: 'bob' }],
        }),
      getSQL: () => sql`select 1`,
    }),
  })
  return {
    db: {
      delete: () => ({
        where: async () => {
          rig.dbDeletes += 1
        },
      }),
      select,
      transaction: async (fn: (tx: object) => Promise<unknown>) => {
        const wait = rig.waitForTransaction
        rig.waitForTransaction = null
        if (wait) await wait.promise
        const before = rig.dbDeletes
        try {
          return await fn({
            delete: () => ({
              where: async () => {
                rig.dbDeletes += 1
              },
            }),
            select,
            execute: async () => undefined,
          })
        } catch (error) {
          rig.dbDeletes = before
          throw error
        }
      },
    },
  }
})
vi.mock('../server/workspaces.ts', () => {
  const drop = (workspaceId: string, userId: string) => rig.workspaces.get(workspaceId)?.delete(userId) ?? false
  return {
    workspaceIdsFor: (userId: string) => [...rig.workspaces].filter(([, m]) => m.has(userId)).map(([id]) => id),
    removeMember: drop,
    inAccountWorkspaceWriteOrder: async (_userId: string, run: () => Promise<unknown>) => run(),
    applyAccountWorkspaceChanges: async (changes: { workspaceId: string; userId: string }[]) => {
      for (const { workspaceId, userId } of changes) drop(workspaceId, userId)
    },
  }
})
vi.mock('../server/webhooks.ts', () => ({ forgetWebhooks: vi.fn() }))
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
import { store } from '../server/store.ts'
import { purgeUserData } from '../server/accountDeletion.ts'
import { disconnectAgentIn as disconnectSlack } from '../server/slack/jobs.ts'
import { disconnectAgentIn as disconnectLinear } from '../server/linear/jobs.ts'

beforeEach(() => {
  for (const canvas of store.allCanvases()) store.deleteCanvas(canvas.id)
  rig.workspaces.clear()
  rig.persisted = []
  rig.dbDeletes = 0
  rig.waitForTransaction = null
  vi.clearAllMocks()
})

it('deletes only the canvases nobody else can reach, and leaves the rest', async () => {
  const mine = store.createCanvas('Private board', 'alice')
  const shared = store.createCanvas('Shared board', 'alice')
  store.addMember(shared.id, 'bob', 'alice')
  const inWorkspace = store.createCanvas('Team board', 'alice', 'ws1')
  const theirs = store.createCanvas("Bob's board", 'bob')
  store.addMember(theirs.id, 'alice', 'bob')
  rig.workspaces.set('ws1', new Set(['alice', 'bob']))

  const result = await purgeUserData('alice')

  expect(result.deletedCanvases).toBe(1)
  expect(store.getCanvas(mine.id)).toBeUndefined()
  expect(store.getCanvas(shared.id)).toBeDefined()
  expect(store.getCanvas(inWorkspace.id)).toBeDefined()
  expect(store.getCanvas(theirs.id)).toBeDefined()
  expect(store.getCanvas(theirs.id)?.memberIds ?? []).not.toContain('alice')
  expect(rig.persisted).toEqual(expect.arrayContaining([mine.id, `member:${theirs.id}:alice`]))
  expect(rig.workspaces.get('ws1')?.has('alice')).toBe(false)
  expect(rig.workspaces.get('ws1')?.has('bob')).toBe(true)
  // the settings tables, agent keys, model accounts, dev task handoffs, Slack and Linear OAuth handoffs,
  // live activity tokens, provider integrations, GitHub links, MCP tokens and consents, speech models,
  // the built hooks and sync keys (with links and edges) of canvases deleted earlier, the workspace and
  // canvas memberships, webhooks, and better-auth's sessions, accounts and user row
  expect(rig.dbDeletes).toBe(27)
})

it('keeps a canvas shared while the preflight is running', async () => {
  const mine = store.createCanvas('Private board', 'alice')
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  rig.waitForTransaction = { promise, release }
  const deletion = purgeUserData('alice')
  for (let i = 0; i < 20 && rig.waitForTransaction; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  store.addMember(mine.id, 'bob', 'alice')
  release()
  await deletion

  expect(store.getCanvas(mine.id)).toBeDefined()
  expect(store.getCanvas(mine.id)?.memberIds).toContain('bob')
})

it('disconnects the Slack and Linear agents, so no installation outlives its installer', async () => {
  await purgeUserData('alice')
  expect(disconnectSlack).toHaveBeenCalledWith(expect.anything(), 'alice')
  expect(disconnectLinear).toHaveBeenCalledWith(expect.anything(), 'alice')
})
