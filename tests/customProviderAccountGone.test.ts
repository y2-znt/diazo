import { eq } from 'drizzle-orm'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { beforeAll, expect, it, vi } from 'vitest'
import { user } from '../server/db/auth-schema.ts'
import { db } from '../server/db/index.ts'
import { modelAccounts } from '../server/db/schema.ts'
import { connectCustomProvider } from '../server/modelAccounts.ts'

vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  return { db: drizzle(new PGlite()) }
})

const provider = {
  name: 'Acme',
  apiType: 'openai-chat' as const,
  baseUrl: 'https://acme.test/v1',
  models: [{ id: 'm', vision: false }],
}

const saved = (userId: string) => db.select().from(modelAccounts).where(eq(modelAccounts.userId, userId))

beforeAll(async () => {
  await migrate(db as unknown as ReturnType<typeof pgliteDrizzle>, { migrationsFolder: 'server/db/migrations' })
  await db.insert(user).values({ id: 'here', name: 'Here', email: 'here@test.dev' })
}, 60_000)

it('keeps no custom provider for an account deleted meanwhile', async () => {
  await connectCustomProvider('here', provider, { apiKey: 'key' })
  await expect(connectCustomProvider('gone', provider, { apiKey: 'key' })).rejects.toThrow('this account was deleted')

  expect(await saved('here')).toHaveLength(1)
  expect(await saved('gone')).toEqual([])
})
