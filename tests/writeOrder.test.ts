/*
 * With DATABASE_URL, Diazo has several connections, and two queries sent one
 * after the other can cross. Needs the programs of Postgres:
 * EMBEDDED_POSTGRES_BIN=$(node scripts/fetch-postgres.mjs).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import type { AgentTask, Canvas, Frame } from '../shared/types.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const bin = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const CANVASES = 100

describe.skipIf(!bin)('on a Postgres of its own', () => {
  let data: string
  let index: typeof import('../server/db/index.ts')
  let persist: typeof import('../server/db/persist.ts')
  let t: typeof import('../server/db/schema.ts')

  beforeAll(async () => {
    data = mkdtempSync(path.join(tmpdir(), 'diazo-order-'))
    const url = await startEmbedded(bin, data, async () => {})
    vi.stubEnv('DATABASE_URL', url)
    vi.stubEnv('EMBEDDED_POSTGRES_BIN', '')
    vi.resetModules()
    index = await import('../server/db/index.ts')
    persist = await import('../server/db/persist.ts')
    t = await import('../server/db/schema.ts')
    await index.initDb()
  })

  afterAll(async () => {
    await (index.db as unknown as { $client: { end(): Promise<void> } }).$client.end()
    await stopEmbedded()
    vi.unstubAllEnvs()
    rmSync(data, { recursive: true, force: true })
  })

  const canvas = (id: string, name: string): Canvas => ({ id, name, frames: [], createdAt: 1, updatedAt: 1 })
  const frame = (id: string, canvasId: string, html: string): Frame => ({
    id,
    canvasId,
    name: 'frame',
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    html,
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'test',
  })
  const task = (id: string): AgentTask => ({
    id,
    agentName: 'Claude',
    color: '#111',
    status: 'working',
    startedAt: 1,
  })
  const each = (work: (n: number) => void) => {
    for (let n = 0; n < CANVASES; n++) work(n)
  }
  const flush = () => persist.flush(() => undefined)

  it('keeps the last save of a canvas', async () => {
    each((n) => {
      for (let save = 1; save <= 5; save++) persist.saveCanvas(canvas(`order ${n}`, `save ${save}`))
    })
    await flush()
    const rows = await index.db.select().from(t.canvases).where(like(t.canvases.id, 'order %'))
    expect(rows.filter((row) => row.name === 'save 5')).toHaveLength(CANVASES)
  })

  it('keeps the last html of a frame, whether or not someone waits for it', async () => {
    const saved: Promise<void>[] = []
    each((n) => {
      persist.saveFrame(frame(`frame ${n}`, `frames ${n}`, 'x'.repeat(200_000)), true)
      saved.push(persist.saveFrameNow(frame(`frame ${n}`, `frames ${n}`, 'second')))
      persist.saveFrame(frame(`frame ${n}`, `frames ${n}`, 'last'), true)
    })
    await Promise.all(saved)
    await flush()
    const rows = await index.db.select({ html: t.frames.html }).from(t.frames).where(like(t.frames.id, 'frame %'))
    expect(rows.filter((row) => row.html === 'last')).toHaveLength(CANVASES)
  })

  it('leaves nothing of a canvas deleted right after its last saves', async () => {
    each((n) => {
      const id = `deleted ${n}`
      persist.saveCanvas(canvas(id, 'gone'))
      persist.saveFrame(frame(`deleted frame ${n}`, id, 'x'.repeat(200_000)), true)
      persist.saveTask(id, task(`deleted task ${n}`))
      persist.saveMember(id, 'someone', 'owner', 1)
      persist.saveGuidelineVersion(id, 'brand', 'words', 'someone', 1)
      persist.deleteCanvas(id)
    })
    await flush()
    const left = await Promise.all(
      [t.canvases.id, t.frames.canvasId, t.tasks.canvasId, t.canvasMembers.canvasId, t.guidelineVersions.canvasId].map(
        (column) => index.db.$count(column.table, like(column, 'deleted %')),
      ),
    )
    expect(left).toEqual([0, 0, 0, 0, 0])
  })

  it('leaves nothing of a frame deleted right after its last save', async () => {
    each((n) => {
      persist.saveFrame(frame(`removed ${n}`, 'removals', 'x'.repeat(200_000)), true)
      persist.deleteFrame('removals', `removed ${n}`)
    })
    await flush()
    expect(await index.db.$count(t.frames, eq(t.frames.canvasId, 'removals'))).toBe(0)
  })

  it('reads what was just saved', async () => {
    for (let n = 0; n < 20; n++) persist.saveGuidelineVersion('history', 'brand', `words ${n}`, 'someone', n)
    expect((await persist.listGuidelineVersions('history', 'brand')).map((version) => version.markdown)).toEqual(
      Array.from({ length: 20 }, (_, n) => `words ${19 - n}`),
    )
  })

  it('reads the runs of a canvas without waiting for the saves of another', async () => {
    const { inOrder } = await import('../server/db/writeLog.ts')
    let release = () => {}
    const slow = inOrder('slow', () => new Promise<void>((resolve) => (release = resolve)))
    const line = { actorName: 'Claude', actorKind: 'agent', actorColor: '#111', message: 'drew', at: 1 } as const
    persist.saveActivity('calm', { ...line, id: 'line', frameId: 'calm frame', runId: 'calm run' })
    expect(await persist.listFrameRunIds('calm', 'calm frame')).toEqual(['calm run'])
    expect((await persist.listRunActivity('calm', 'calm run')).map((item) => item.id)).toEqual(['line'])
    release()
    await slow
  }, 5_000)

  it('goes on after a save the database refuses', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    persist.saveCanvas({ ...canvas('refused', 'one'), createdAt: 0.5 })
    persist.saveCanvas(canvas('refused', 'two'))
    await flush()
    const [row] = await index.db.select().from(t.canvases).where(eq(t.canvases.id, 'refused'))
    expect(row?.name).toBe('two')
    expect(logged).toHaveBeenCalledTimes(1)
    logged.mockRestore()
  })

  it('lets the next saves go when one never ends', async () => {
    const { inOrder, ordered, WRITE_TURN_MS } = await import('../server/db/writeLog.ts')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const done: string[] = []
      const write = (name: string) => inOrder('stuck', async () => void done.push(name))
      void inOrder('stuck', () => new Promise(() => {}))
      const saved = [write('first'), write('second')]
      await vi.advanceTimersByTimeAsync(WRITE_TURN_MS - 1)
      expect(done).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      await Promise.all([...saved, ordered('stuck')])
      expect(done).toEqual(['first', 'second'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('never lets an account pass its number of agent keys', async () => {
    const { createAgentKey } = await import('../server/agentKeys.ts')
    const keys = await Promise.all(Array.from({ length: 60 }, (_, n) => createAgentKey('crowd', `key ${n}`)))
    expect(keys.filter(Boolean)).toHaveLength(25)
    expect(await index.db.$count(t.agentKeys, eq(t.agentKeys.userId, 'crowd'))).toBe(25)
  })
})
