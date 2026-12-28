/*
 * What someone was told is saved stays saved when the process stops, even if a
 * write of the same row, refused just before, is made again (server/db/writeLog.ts).
 */
import path from 'node:path'
import { and, eq } from 'drizzle-orm'
import type { PgliteDatabase } from 'drizzle-orm/pglite'
import { beforeAll, expect, it, vi } from 'vitest'
import type { Transcript } from '../shared/motionMedia.ts'
import type { SpeechJob } from '../shared/speech.ts'
import { user } from '../server/db/auth-schema.ts'

vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

const { migrate } = await import('drizzle-orm/pglite/migrator')
const { db } = await import('../server/db/index.ts')
const { allLanded, followAll, swallow } = await import('../server/db/writeLog.ts')
const { completeSpeechJob, renameSpeakers } = await import('../server/speechJobs.ts')
const { acceptInvites, createWorkspace, removeMember } = await import('../server/workspaces.ts')
const { store } = await import('../server/store.ts')
const t = await import('../server/db/schema.ts')

const spoken: Transcript = { language: 'en', words: [{ text: 'Hi', start: 0, end: 1, speaker: 'S1' }] }

/** The database refuses this write, and takes it when it is made again. */
const refused = (write: () => Promise<unknown>) => swallow(Promise.reject(new Error('Connection terminated')), write)

beforeAll(async () => {
  await migrate(db as unknown as PgliteDatabase, { migrationsFolder: path.resolve('server/db/migrations') })
  vi.spyOn(console, 'error').mockImplementation(() => {})
}, 60_000)

async function clip(id: string, transcript: Transcript | null) {
  const canvas = store.createCanvas(id, 'owner')
  const row = {
    id,
    canvasId: canvas.id,
    pageId: canvas.pages![0]!.id,
    assetId: id,
    kind: 'video' as const,
    trimIn: 0,
    cuts: [],
    transcript,
    createdAt: 1,
    updatedAt: 1,
  }
  await db.insert(t.sceneMedia).values(row)
  refused(() => db.update(t.sceneMedia).set({ transcript, trimIn: 1 }).where(eq(t.sceneMedia.id, id)).execute())
  return canvas.id
}

const saved = async (id: string) => (await db.select().from(t.sceneMedia).where(eq(t.sceneMedia.id, id)))[0]

it('an older write made again undoes nothing that was answered for', async () => {
  const named = await clip('named', spoken)
  await renameSpeakers('owner', named, 'named', { S1: 'Alice' })

  const canvasId = await clip('transcribed', null)
  const job: SpeechJob = {
    id: 'job',
    kind: 'transcribe',
    target: 'desktop',
    modelId: 'model',
    state: 'running',
    progress: 0,
    requestedBy: 'owner',
    canvasId,
    mediaId: 'transcribed',
    request: { kind: 'transcribe', target: 'desktop', media_id: 'transcribed', at: 0 },
    createdAt: 1,
    updatedAt: 1,
  }
  await db.insert(t.speechJobs).values(job)
  await completeSpeechJob(job, spoken)

  await db.insert(user).values([
    { id: 'owner', name: 'Owner', email: 'owner@test.dev' },
    { id: 'bob', name: 'Bob', email: 'bob@test.dev' },
  ])
  const { id: workspaceId } = await createWorkspace('Team', 'owner')
  const invite = (id: string) =>
    db
      .insert(t.workspaceInvites)
      .values({ id, workspaceId, email: 'bob@test.dev', role: 'member', invitedBy: 'owner', createdAt: 1 })
  await invite('first')
  await acceptInvites('bob', 'bob@test.dev')
  refused(() => db.update(t.workspaces).set({ name: 'Crew' }).where(eq(t.workspaces.id, workspaceId)).execute())
  await removeMember(workspaceId, 'bob')
  await invite('second')
  await acceptInvites('bob', 'bob@test.dev')

  followAll()
  await allLanded()

  expect.soft(await saved('named')).toMatchObject({ trimIn: 1, transcript: { speakers: { S1: 'Alice' } } })
  expect.soft(await saved('transcribed')).toMatchObject({ trimIn: 1, transcript: spoken })
  const member = and(eq(t.workspaceMembers.workspaceId, workspaceId), eq(t.workspaceMembers.userId, 'bob'))
  expect.soft(await db.select().from(t.workspaceMembers).where(member)).toHaveLength(1)
})
