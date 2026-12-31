/*
 * ADR 0019, step 2: regressions found in review (Yugi). Every refusal,
 * blocked write, slow body, canvas copy, forgotten run and stuck drain must
 * keep what memory answered for, never answer ok early, and never lose a
 * refused write. Needs the programs of Postgres:
 * EMBEDDED_POSTGRES_BIN=$(node scripts/fetch-postgres.mjs).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eq, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest'
import { startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import type { RenderJob } from '../shared/motion.ts'
import type { CurationJob } from '../shared/libraryCuration.ts'
import type { AgentTask, Canvas, ElementComment, Frame } from '../shared/types.ts'

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 })

const bin = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const canvas = (id: string): Canvas => ({ id, name: id, frames: [], createdAt: 1, updatedAt: 1 })
const comment = (id: string, canvasId: string, text = 'hello'): ElementComment => ({
  id,
  canvasId,
  frameId: 'f',
  snippet: '<h1>',
  from: 'Ann',
  text,
  at: 1,
})
const frame = (id: string, canvasId: string): Frame => ({
  id,
  canvasId,
  name: id,
  x: 0,
  y: 0,
  width: 1,
  height: 1,
  html: '<p>x</p>',
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ann',
})
const media = (id: string, canvasId: string, pageId: string, trimIn = 0) => ({
  id,
  canvasId,
  pageId,
  assetId: `asset-${id}`,
  kind: 'video' as const,
  trimIn,
  trimOut: null,
  cuts: [],
  createdAt: 1,
  updatedAt: 1,
})
const task = (id: string, status: string): AgentTask => ({
  id,
  agentName: 'agent',
  color: '#fff',
  status: status as AgentTask['status'],
  startedAt: 1,
})
const renderJob = (id: string, canvasId: string, pageId: string): RenderJob => ({
  id,
  canvasId,
  pageId,
  compositionId: 'comp',
  format: 'mp4',
  target: 'browser',
  width: 100,
  height: 100,
  fps: 30,
  range: { start: 0, end: 1 },
  status: 'queued',
  progress: 0,
  createdBy: 'owner',
  createdByName: 'Owner',
  createdAt: 1,
  updatedAt: 1,
})
describe.skipIf(!bin)('verified canvas drain regressions', () => {
  let data: string
  let index: typeof import('../server/db/index.ts')
  let persist: typeof import('../server/db/persist.ts')
  let t: typeof import('../server/db/schema.ts')
  let drain: typeof import('../server/canvasDrain.ts')
  let writeLog: typeof import('../server/db/writeLog.ts')
  let lastSave: typeof import('../server/lastSave.ts')
  let runs: typeof import('../server/runs.ts')
  let logged: MockInstance<typeof console.error>
  const getFrame = () => undefined

  async function trig(table: string, name: string, body: string) {
    await index.db.execute(
      sql.raw(
        `create or replace function ${name}() returns trigger language plpgsql as $$ begin ${body} return new; end $$`,
      ),
    )
    await index.db.execute(
      sql.raw(`create trigger ${name} before insert or update on ${table} for each row execute function ${name}()`),
    )
  }

  async function untrig(table: string, name: string) {
    await index.db.execute(sql.raw(`drop trigger if exists ${name} on ${table}`))
    await index.db.execute(sql.raw(`drop function if exists ${name}()`))
  }

  async function trigDelete(table: string, name: string, body: string) {
    await index.db.execute(
      sql.raw(
        `create or replace function ${name}() returns trigger language plpgsql as $$ begin ${body} return old; end $$`,
      ),
    )
    await index.db.execute(
      sql.raw(`create trigger ${name} before delete on ${table} for each row execute function ${name}()`),
    )
  }

  async function untrigDelete(table: string, name: string) {
    await index.db.execute(sql.raw(`drop trigger if exists ${name} on ${table}`))
    await index.db.execute(sql.raw(`drop function if exists ${name}()`))
  }

  beforeAll(async () => {
    data = mkdtempSync(path.join(tmpdir(), 'diazo-drain-regressions-'))
    const url = await startEmbedded(bin, data, async () => {})
    vi.stubEnv('DATABASE_URL', url)
    vi.stubEnv('EMBEDDED_POSTGRES_BIN', '')
    vi.resetModules()
    index = await import('../server/db/index.ts')
    persist = await import('../server/db/persist.ts')
    t = await import('../server/db/schema.ts')
    drain = await import('../server/canvasDrain.ts')
    writeLog = await import('../server/db/writeLog.ts')
    lastSave = await import('../server/lastSave.ts')
    runs = await import('../server/runs.ts')
    await index.initDb()
    logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    await drain.resumeCanvasWrites().catch(() => {})
    writeLog.unsealWrites()
    writeLog.takeBlockedWrites()
    logged.mockClear()
  })

  afterAll(async () => {
    logged.mockRestore()
    await (index.db as unknown as { $client: { end(): Promise<void> } }).$client.end()
    await stopEmbedded()
    vi.unstubAllEnvs()
    rmSync(data, { recursive: true, force: true })
  })

  it('A1 keeps a refusal older than 5 seconds, names its table, then lands it after the refusal is lifted', async () => {
    persist.saveCanvas(canvas('a1'))
    await trig('comments', 'y_a1_refuse', `raise exception 'a1 refused for test';`)
    try {
      persist.saveComment(comment('a1c', 'a1'))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
      await sleep(5500)

      const first = await drain.drainCanvas(getFrame)

      expect(first.ok).toBe(false)
      if (!first.ok) {
        expect(first.failed).toContainEqual({
          table: 'comments',
          error: expect.stringContaining('a1 refused for test'),
        })
      }
      await untrig('comments', 'y_a1_refuse')

      expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
      expect(await index.db.$count(t.comments, eq(t.comments.id, 'a1c'))).toBe(1)
    } finally {
      await untrig('comments', 'y_a1_refuse')
    }
  })

  it('A3 waits for an in-flight canvas copy before answering ok', async () => {
    await trig('canvases', 'y_a3_slow_copy', `if new.id = 'a3' then perform pg_sleep(2); end if;`)
    try {
      let landed = false
      const copy = persist.saveCanvasCopy(canvas('a3')).then(() => {
        landed = true
      })
      await sleep(200)

      const started = Date.now()
      const result = await drain.drainCanvas(getFrame)

      expect(result).toEqual({ ok: true })
      expect(Date.now() - started).toBeGreaterThanOrEqual(1000)
      expect(await index.db.$count(t.canvases, eq(t.canvases.id, 'a3'))).toBe(1)
      await copy
      expect(landed).toBe(true)
    } finally {
      await untrig('canvases', 'y_a3_slow_copy')
    }
  })

  it('A4 keeps a write blocked while draining and replays it before ok', async () => {
    await trig('canvases', 'y_a4_slow_canvas', `if new.id = 'a4' then perform pg_sleep(1); end if;`)
    try {
      persist.saveCanvas(canvas('a4'))
      const draining = drain.drainCanvas(getFrame)
      await vi.waitFor(() => expect(writeLog.writesSealed()).toBe(true))
      persist.saveComment(comment('a4c', 'a4'))

      expect(await draining).toEqual({ ok: true })
      expect(writeLog.hasBlockedWrites()).toBe(false)
      expect(await index.db.$count(t.comments, eq(t.comments.id, 'a4c'))).toBe(1)
    } finally {
      await untrig('canvases', 'y_a4_slow_canvas')
    }
  })

  it('A5 never answers ok after a drained answer while a write is blocked, and replays it on resume', async () => {
    persist.saveCanvas(canvas('a5'))
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })

    persist.saveComment(comment('a5c', 'a5'))
    const again = await drain.drainCanvas(getFrame)

    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.failed).toContainEqual({ table: 'comments', error: expect.any(String) })
    expect(await index.db.$count(t.comments, eq(t.comments.id, 'a5c'))).toBe(0)

    await drain.resumeCanvasWrites()
    expect(await index.db.$count(t.comments, eq(t.comments.id, 'a5c'))).toBe(1)
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
  })

  it('A6 stop with our own Postgres replays a blocked write instead of losing it', async () => {
    await trig('canvases', 'y_a6_slow_canvas', `if new.id = 'a6' then perform pg_sleep(1); end if;`)
    try {
      persist.saveCanvas(canvas('a6'))
      logged.mockClear()
      const stopping = lastSave.finishCanvasWrites(true, getFrame)
      persist.saveComment(comment('a6c', 'a6'))

      await stopping

      expect(await index.db.$count(t.comments, eq(t.comments.id, 'a6c'))).toBe(1)
      const lines = logged.mock.calls.map((args) => args.map(String).join(' '))
      expect(lines.some((line) => line.includes('write did not land on stop'))).toBe(false)
    } finally {
      await untrig('canvases', 'y_a6_slow_canvas')
    }
  })

  it('A7 a later fixed write lands and drains after an earlier refusal, even after a prior drain', async () => {
    persist.saveCanvas(canvas('a7'))
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    await drain.resumeCanvasWrites()
    await trig(
      'comments',
      'y_a7_hello',
      `if new.id = 'a7c' and new.text = 'hello' then raise exception 'bad' using errcode = '23514'; end if;`,
    )
    try {
      persist.saveComment(comment('a7c', 'a7', 'hello'))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
      persist.saveComment(comment('a7c', 'a7', 'fixed'))
      await sleep(5500)

      expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
      const [row] = await index.db.select().from(t.comments).where(eq(t.comments.id, 'a7c'))
      expect(row?.text).toBe('fixed')
    } finally {
      await untrig('comments', 'y_a7_hello')
    }
  })

  it('A2 a permanent constraint refusal fails the drain naming its table until corrected', async () => {
    persist.saveCanvas(canvas('a2'))
    await trig('comments', 'y_a2_refuse', `raise exception 'a2 bad' using errcode = '23514';`)
    try {
      persist.saveComment(comment('a2c', 'a2'))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())

      const first = await drain.drainCanvas(getFrame)

      expect(first.ok).toBe(false)
      if (!first.ok) {
        expect(first.failed).toContainEqual({ table: 'comments', error: expect.stringContaining('a2 bad') })
      }
      expect(await index.db.$count(t.comments, eq(t.comments.id, 'a2c'))).toBe(0)
      await untrig('comments', 'y_a2_refuse')
      expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
      expect(await index.db.$count(t.comments, eq(t.comments.id, 'a2c'))).toBe(1)
    } finally {
      await untrig('comments', 'y_a2_refuse')
    }
  })

  it('C1 a copy landed after a blip is not replayed as a duplicate, and the stop logs no false loss', async () => {
    persist.saveCanvas(canvas('c1'))
    await trig('comments', 'y_c1_blip', `if new.id = 'c1blip' then raise exception 'blip'; end if;`)
    try {
      persist.saveComment(comment('c1blip', 'c1'))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('comments', 'y_c1_blip')
    }
    await persist.saveCanvasCopy(canvas('c1copy'))
    expect(await index.db.$count(t.canvases, eq(t.canvases.id, 'c1copy'))).toBe(1)

    const r1 = await drain.drainCanvas(getFrame)
    await drain.resumeCanvasWrites()
    const r2 = await drain.drainCanvas(getFrame)
    await drain.resumeCanvasWrites()

    expect(r1).toEqual({ ok: true })
    expect(r2).toEqual({ ok: true })
    expect(await index.db.$count(t.comments, eq(t.comments.id, 'c1blip'))).toBe(1)
    expect(await index.db.$count(t.canvases, eq(t.canvases.id, 'c1copy'))).toBe(1)
    logged.mockClear()
    const started = Date.now()
    await lastSave.finishCanvasWrites(true, getFrame)
    expect(Date.now() - started).toBeLessThan(1000)
    const lines = logged.mock.calls.map((args) => args.map(String).join(' '))
    expect(lines.some((line) => line.includes('write did not land on stop'))).toBe(false)
  })

  it('C2 a copy refused for a deleted account is not kept for the next drains', async () => {
    const error = await persist.saveCanvasCopy({ ...canvas('c2copy'), ownerId: 'gone' }).then(
      () => '',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    )
    expect(error).toMatch(/deleted/)

    const r1 = await drain.drainCanvas(getFrame)
    await drain.resumeCanvasWrites()
    const r2 = await drain.drainCanvas(getFrame)

    expect(r1).toEqual({ ok: true })
    expect(r2).toEqual({ ok: true })
    expect(await index.db.$count(t.canvases, eq(t.canvases.id, 'c2copy'))).toBe(0)
  })

  it('C3 a permanent refusal before a drain is reported, then lands once lifted', async () => {
    persist.saveCanvas(canvas('c0'))
    await trig('comments', 'y_c3_refuse', `raise exception 'bad' using errcode = '23514';`)
    try {
      persist.saveComment(comment('c3c', 'c0'))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())

      const first = await drain.drainCanvas(getFrame)

      expect(first.ok).toBe(false)
      if (!first.ok) expect(first.failed).toContainEqual({ table: 'comments', error: expect.stringContaining('bad') })
      expect(await index.db.$count(t.comments, eq(t.comments.id, 'c3c'))).toBe(0)
      await untrig('comments', 'y_c3_refuse')
      expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
      expect(await index.db.$count(t.comments, eq(t.comments.id, 'c3c'))).toBe(1)
    } finally {
      await untrig('comments', 'y_c3_refuse')
    }
  })

  it('C4 a stop with a waiting run does not report a false loss or wait 5 seconds', async () => {
    const run = runs.openRun({
      canvasId: 'c4',
      kind: 'task',
      agent: 'D',
      owner: { name: 'Ann' },
      title: 'waiting',
    })
    await runs.flushRuns()
    logged.mockClear()

    const started = Date.now()
    await lastSave.finishCanvasWrites(true, getFrame)

    expect(Date.now() - started).toBeLessThan(1500)
    const [row] = await index.db.select().from(t.runs).where(eq(t.runs.id, run.id))
    expect(row?.state).toBe('queued')
    const lines = logged.mock.calls.map((args) => args.map(String).join(' '))
    expect(lines.some((line) => line.includes('write did not land on stop'))).toBe(false)
    runs.moveRun(run.id, 'stopped')
  })

  it('C5 one blip then 500 writes: only the refused row is replayed', async () => {
    await trig('comments', 'y_c5_blip', `if new.id = 'c5blip' then raise exception 'blip'; end if;`)
    try {
      persist.saveComment(comment('c5blip', 'c0'))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('comments', 'y_c5_blip')
    }
    for (let i = 0; i < 500; i++) persist.saveComment(comment(`c5-${i}`, 'c0'))
    await vi.waitFor(async () => {
      expect(await index.db.$count(t.comments, eq(t.comments.id, 'c5-499'))).toBe(1)
    })
    await sleep(6000)
    await index.db.execute(sql.raw('create table if not exists y_c5_audit(id text)'))
    await index.db.execute(sql.raw('delete from y_c5_audit'))
    await trig('comments', 'y_c5_audit_trig', 'insert into y_c5_audit values (new.id);')
    try {
      const result = await drain.drainCanvas(getFrame)

      expect(result).toEqual({ ok: true })
      const audited = await index.db.execute(sql.raw('select count(*)::int as n from y_c5_audit'))
      expect((audited.rows[0] as { n: number }).n).toBe(1)
    } finally {
      await untrig('comments', 'y_c5_audit_trig')
      await index.db.execute(sql.raw('drop table if exists y_c5_audit'))
    }
    expect(await index.db.$count(t.comments, eq(t.comments.id, 'c5blip'))).toBe(1)
  })

  it('C6 a copy announced as failed is not created later by a drain', async () => {
    await trig('canvases', 'y_c6_blip', `if new.id = 'c6' then raise exception 'blip'; end if;`)
    try {
      const failed = await persist.saveCanvasCopy(canvas('c6')).then(
        () => false,
        () => true,
      )
      expect(failed).toBe(true)
    } finally {
      await untrig('canvases', 'y_c6_blip')
    }
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.canvases, eq(t.canvases.id, 'c6'))).toBe(0)
  })

  it('C7 replay on resume stays ordered before a newer write of the same row', async () => {
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    await trig('comments', 'y_c7_slow', `if new.id = 'c7slow' then perform pg_sleep(1); end if;`)
    try {
      persist.saveComment(comment('c7slow', 'c0'))
      persist.saveComment(comment('c7c', 'c0', 'old'))
      const resuming = drain.resumeCanvasWrites()
      await sleep(200)
      expect(drain.canvasWritesClosed()).toBe(true)
      persist.saveComment(comment('c7c', 'c0', 'new'))
      await resuming
      await sleep(300)

      const [row] = await index.db.select().from(t.comments).where(eq(t.comments.id, 'c7c'))
      expect(row?.text).toBe('new')
      expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
      const [after] = await index.db.select().from(t.comments).where(eq(t.comments.id, 'c7c'))
      expect(after?.text).toBe('new')
    } finally {
      await untrig('comments', 'y_c7_slow')
    }
  })

  it('C9 a scheduler tick in flight is waited for, including the run it launches', async () => {
    const automations = await import('../server/automations.ts')
    await index.db.insert(t.automations).values({
      id: 'c9-automation',
      ownerId: 'owner',
      name: 'C9',
      schedule: { kind: 'daily', weekday: 0, hour: 9, minute: 0, tz: 'UTC' },
      steps: [],
      nextRunAt: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    await trig('automations', 'y_c9_slow_automations', 'perform pg_sleep(2);')
    const countRuns = () => index.db.$count(t.automationRuns, eq(t.automationRuns.automationId, 'c9-automation'))
    try {
      const tick = automations.tick().then(
        (n) => n,
        (err: unknown) => String(err),
      )
      await sleep(300)
      const result = await drain.drainCanvas(getFrame)
      const atAnswer = await countRuns()
      const fired = await tick
      await sleep(1500)

      expect(result).toEqual({ ok: true })
      expect(fired).toBe(1)
      expect(atAnswer).toBe(1)
      expect(await countRuns()).toBe(1)
      expect(drain.canvasWritesClosed()).toBe(true)
    } finally {
      await untrig('automations', 'y_c9_slow_automations')
      await index.db.delete(t.automationRuns).where(eq(t.automationRuns.automationId, 'c9-automation'))
      await index.db.delete(t.automations).where(eq(t.automations.id, 'c9-automation'))
    }
  })

  it('A8 waits for the slow write of a run forgotten past SETTLED_KEPT', async () => {
    persist.saveCanvas(canvas('a8'))
    const open = (title: string) =>
      runs.openRun({ canvasId: 'a8', kind: 'task', agent: 'D', owner: { name: 'Ann' }, title })
    const finish = (id: string) => {
      runs.moveRun(id, 'running')
      runs.moveRun(id, 'done')
    }
    await trig(
      'runs',
      'y_a8_slow_run',
      `if new.title = 'slow' and new.state = 'done' then perform pg_sleep(3); end if;`,
    )
    try {
      const slow = open('slow')
      finish(slow.id)
      for (let i = 0; i < 301; i++) finish(open(`q${i}`).id)
      expect(runs.getRun(slow.id)).toBeUndefined()

      const started = Date.now()
      const result = await drain.drainCanvas(getFrame)
      const elapsed = Date.now() - started

      expect(result).toEqual({ ok: true })
      expect(elapsed).toBeGreaterThanOrEqual(1000)
      const [row] = await index.db.select().from(t.runs).where(eq(t.runs.id, slow.id))
      expect(row?.state).toBe('done')
    } finally {
      await untrig('runs', 'y_a8_slow_run')
    }
  })

  it('resumes without waiting for a drain stuck on a write that takes seconds', async () => {
    await trig('canvases', 'y_stuck_slow_canvas', `if new.id = 'stuck' then perform pg_sleep(2); end if;`)
    try {
      persist.saveCanvas(canvas('stuck'))
      const draining = drain.drainCanvas(getFrame)
      await vi.waitFor(() => expect(writeLog.writesSealed()).toBe(true))

      const started = Date.now()
      await drain.resumeCanvasWrites()

      expect(Date.now() - started).toBeLessThan(1000)
      expect(drain.canvasWritesClosed()).toBe(false)
      expect((await draining).ok).toBe(false)
      expect(drain.canvasDrainState()).toBe('owner')
      expect(await index.db.$count(t.canvases, eq(t.canvases.id, 'stuck'))).toBe(1)
    } finally {
      await untrig('canvases', 'y_stuck_slow_canvas')
    }
  })

  it('the SQL session writer and the two minute timers skip while sealed', async () => {
    const old = Date.now() - 200_000
    await index.db.insert(t.linearSessions).values({
      id: 'lin-sealed',
      organizationId: 'org',
      userId: 'user',
      title: 'Linear sealed',
      prompt: 'prompt',
      status: 'preparing',
      ackId: 'ack',
      resultId: 'res',
      nextAttemptAt: 0,
      createdAt: old,
      updatedAt: old,
    })
    await index.db.insert(t.slackSessions).values({
      id: 'slk-sealed',
      teamId: 'team',
      userId: 'user',
      channelId: 'chan',
      requesterId: 'req',
      title: 'Slack sealed',
      prompt: 'prompt',
      status: 'preparing',
      nextAttemptAt: 0,
      createdAt: old,
      updatedAt: old,
    })
    const { tickLinear } = await import('../server/linear/jobs.ts')
    const { tickSlack } = await import('../server/slack/jobs.ts')
    const { failStaleDevTasks } = await import('../server/devTasks.ts')
    writeLog.sealWrites()
    try {
      await Promise.all([tickLinear(), tickSlack(), failStaleDevTasks()])
      const [linear] = await index.db.select().from(t.linearSessions).where(eq(t.linearSessions.id, 'lin-sealed'))
      const [slack] = await index.db.select().from(t.slackSessions).where(eq(t.slackSessions.id, 'slk-sealed'))
      expect(linear?.status).toBe('preparing')
      expect(slack?.status).toBe('preparing')
    } finally {
      writeLog.unsealWrites()
      await index.db.delete(t.linearSessions).where(eq(t.linearSessions.id, 'lin-sealed'))
      await index.db.delete(t.slackSessions).where(eq(t.slackSessions.id, 'slk-sealed'))
    }
  })

  it('N1 a refused comment then a deleted canvas does not bring the comment back at the drain', async () => {
    persist.saveCanvas(canvas('t3-n1'))
    await trig('comments', 'y_t3_n1', `if new.id = 't3-n1c' then raise exception 'blip'; end if;`)
    try {
      persist.saveComment(comment('t3-n1c', 't3-n1'))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('comments', 'y_t3_n1')
    }
    persist.deleteCanvas('t3-n1')
    await sleep(500)

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.comments, eq(t.comments.id, 't3-n1c'))).toBe(0)
    expect(await index.db.$count(t.canvases, eq(t.canvases.id, 't3-n1'))).toBe(0)
  })

  it('N1b a refused frame then a deleted canvas does not bring the frame back at the drain', async () => {
    persist.saveCanvas(canvas('t3-n1b'))
    await trig('frames', 'y_t3_n1b', `if new.id = 't3-n1bf' then raise exception 'blip'; end if;`)
    try {
      persist.saveFrame(frame('t3-n1bf', 't3-n1b'), true)
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('frames', 'y_t3_n1b')
    }
    persist.deleteCanvas('t3-n1b')
    await sleep(500)

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.frames, eq(t.frames.id, 't3-n1bf'))).toBe(0)
    expect(await index.db.$count(t.canvases, eq(t.canvases.id, 't3-n1b'))).toBe(0)
  })

  it('N2 a refused page media delete then a newer media row keeps the newer row and drops the old one', async () => {
    persist.saveCanvas(canvas('t3-n2'))
    persist.saveSceneMedia(media('t3-m1', 't3-n2', 't3-p1'))
    await sleep(300)
    await trigDelete('scene_media', 'yd_t3_n2', `if old.canvas_id = 't3-n2' then raise exception 'blip'; end if;`)
    try {
      persist.deleteComposition('t3-n2', 't3-p1')
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrigDelete('scene_media', 'yd_t3_n2')
    }
    persist.saveSceneMedia(media('t3-m2', 't3-n2', 't3-p1'))
    await sleep(300)

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.sceneMedia, eq(t.sceneMedia.id, 't3-m2'))).toBe(1)
    expect(await index.db.$count(t.sceneMedia, eq(t.sceneMedia.id, 't3-m1'))).toBe(0)
  })

  it('N2b a refused page render job delete then a newer job keeps the newer job', async () => {
    persist.saveCanvas(canvas('t3-n2b'))
    persist.saveRenderJob(renderJob('t3-r1', 't3-n2b', 't3-p1'))
    await sleep(300)
    await trigDelete('render_jobs', 'yd_t3_n2b', `if old.canvas_id = 't3-n2b' then raise exception 'blip'; end if;`)
    try {
      persist.deleteComposition('t3-n2b', 't3-p1')
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrigDelete('render_jobs', 'yd_t3_n2b')
    }
    persist.saveRenderJob(renderJob('t3-r2', 't3-n2b', 't3-p1'))
    await sleep(300)

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.renderJobs, eq(t.renderJobs.id, 't3-r2'))).toBe(1)
    expect(await index.db.$count(t.renderJobs, eq(t.renderJobs.id, 't3-r1'))).toBe(0)
  })

  it('N3 two blocked writes of one row keep only the newer one during the drain', async () => {
    persist.saveCanvas(canvas('t3-n3c'))
    await index.db.execute(sql.raw('create sequence if not exists y_t3_once'))
    await trig(
      'comments',
      'y_t3_n3',
      `if new.id = 't3-n3slow' then perform pg_sleep(1); end if;
       if new.id = 't3-n3' and nextval('y_t3_once') <= 1 then raise exception 'blip'; end if;`,
    )
    try {
      persist.saveComment(comment('t3-n3slow', 't3-n3c'))
      await sleep(150)
      const draining = drain.drainCanvas(getFrame)
      await vi.waitFor(() => expect(writeLog.writesSealed()).toBe(true))
      persist.saveComment(comment('t3-n3', 't3-n3c', 'old'))
      persist.saveComment(comment('t3-n3', 't3-n3c', 'new'))
      await draining

      const text = async () => (await index.db.select().from(t.comments).where(eq(t.comments.id, 't3-n3')))[0]?.text
      expect(await text()).toBe('new')
      expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
      expect(await text()).toBe('new')
    } finally {
      await untrig('comments', 'y_t3_n3')
      await index.db.execute(sql.raw('drop sequence if exists y_t3_once'))
    }
  })

  it('N6 a successful write without a key is not undone by an older refused keyed write', async () => {
    persist.saveCanvas(canvas('t3-n6'))
    await trig('scene_media', 'y_t3_n6', `if new.id = 't3-m6' and new.trim_in = 0 then raise exception 'blip'; end if;`)
    try {
      persist.saveSceneMedia(media('t3-m6', 't3-n6', 't3-p6', 0))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('scene_media', 'y_t3_n6')
    }
    const write = () =>
      index.db
        .insert(t.sceneMedia)
        .values(media('t3-m6', 't3-n6', 't3-p6', 7))
        .onConflictDoUpdate({ target: t.sceneMedia.id, set: { trimIn: 7 } })
        .execute()
    await writeLog.waitedFor('t3-n6', write)
    const value = async () =>
      (await index.db.select().from(t.sceneMedia).where(eq(t.sceneMedia.id, 't3-m6')))[0]?.trimIn

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await value()).toBe(7)
  })

  it('N8 a permanent refusal of a finished job is still reported by the drain until fixed', async () => {
    persist.saveCanvas(canvas('t3-c0'))
    await trig('comments', 'y_t3_n8', `if new.id = 't3-n8' then raise exception 'bad' using errcode = '23514'; end if;`)
    try {
      writeLog.follow('t3-job')
      writeLog.asJob('t3-job', () => persist.saveComment(comment('t3-n8', 't3-c0')))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
      await expect(writeLog.landed('t3-job')).rejects.toThrow()
      writeLog.unfollow('t3-job')

      const refused = await drain.drainCanvas(getFrame)
      expect(refused.ok).toBe(false)
      if (!refused.ok) {
        expect(refused.failed).toContainEqual({ table: 'comments', error: expect.stringContaining('bad') })
      }
      expect(await index.db.$count(t.comments, eq(t.comments.id, 't3-n8'))).toBe(0)
    } finally {
      await untrig('comments', 'y_t3_n8')
    }
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.comments, eq(t.comments.id, 't3-n8'))).toBe(1)
  })

  it('N12/N12c a write stuck past its turn then refused does not overwrite a newer write or resurrect a deleted canvas', async () => {
    persist.saveCanvas(canvas('t4-n12b'))
    persist.saveCanvas(canvas('t4-n12c'))
    await sleep(300)
    logged.mockClear()
    await trig(
      'canvases',
      'y_t4_n12',
      `if new.name = 't4-old' then perform pg_sleep(12); raise exception 'blip'; end if;`,
    )
    try {
      persist.saveCanvas({ ...canvas('t4-n12b'), name: 't4-old' })
      persist.saveCanvas({ ...canvas('t4-n12b'), name: 't4-new' })
      persist.saveCanvas({ ...canvas('t4-n12c'), name: 't4-old' })
      persist.deleteCanvas('t4-n12c')
      await vi.waitFor(() => expect(logged).toHaveBeenCalled(), { timeout: 20_000 })
      await sleep(500)
    } finally {
      await untrig('canvases', 'y_t4_n12')
    }
    const name = async () => (await index.db.select().from(t.canvases).where(eq(t.canvases.id, 't4-n12b')))[0]?.name
    const deleted = () => index.db.$count(t.canvases, eq(t.canvases.id, 't4-n12c'))

    expect(await name()).toBe('t4-new')
    expect(await deleted()).toBe(0)
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await name()).toBe('t4-new')
    expect(await deleted()).toBe(0)
  })

  it('N14/N14b landed(job) replay stays ordered before a concurrent newer write', async () => {
    persist.saveCanvas(canvas('t4-n14'))
    persist.saveTask('t4-n14', task('t4-k1', 'start'))
    persist.saveTask('t4-n14', task('t4-k2', 'start'))
    await sleep(300)
    const status = async (id: string) => (await index.db.select().from(t.tasks).where(eq(t.tasks.id, id)))[0]?.status

    logged.mockClear()
    writeLog.follow('t4-j1')
    await trig('tasks', 'y_t4_n14a', `if new.id = 't4-k1' and new.status = 'old' then raise exception 'blip'; end if;`)
    try {
      writeLog.asJob('t4-j1', () => persist.saveTask('t4-n14', task('t4-k1', 'old')))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('tasks', 'y_t4_n14a')
    }
    const first = writeLog.landed('t4-j1').then(
      () => 'landed',
      (error: unknown) => `threw ${String(error)}`,
    )
    persist.saveTask('t4-n14', task('t4-k1', 'new'))
    expect(await first).toBe('landed')
    await sleep(300)
    expect(await status('t4-k1')).toBe('new')
    writeLog.unfollow('t4-j1')

    logged.mockClear()
    writeLog.follow('t4-j2')
    await trig('tasks', 'y_t4_n14b', `if new.id = 't4-k2' and new.status = 'old' then raise exception 'blip'; end if;`)
    try {
      writeLog.asJob('t4-j2', () => persist.saveTask('t4-n14', task('t4-k2', 'old')))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('tasks', 'y_t4_n14b')
    }
    await trig(
      'tasks',
      'y_t4_n14b_slow',
      `if new.id = 't4-k2' and new.status = 'old' then perform pg_sleep(1); end if;`,
    )
    try {
      const second = writeLog.landed('t4-j2').then(
        () => 'landed',
        (error: unknown) => `threw ${String(error)}`,
      )
      await sleep(200)
      persist.saveTask('t4-n14', task('t4-k2', 'new'))
      expect(await second).toBe('landed')
      await sleep(300)
      expect(await status('t4-k2')).toBe('new')
    } finally {
      await untrig('tasks', 'y_t4_n14b_slow')
    }
    writeLog.unfollow('t4-j2')

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await status('t4-k1')).toBe('new')
    expect(await status('t4-k2')).toBe('new')
  })

  it('N15a a refused full media row keeps its trim after a partial transcript write succeeds', async () => {
    const speech = await import('../server/speechJobs.ts')
    const { store } = await import('../server/store.ts')
    persist.saveCanvas(canvas('t4-n15'))
    const transcript = { language: 'en', words: [{ text: 'a', start: 0, end: 1, speaker: 'S1' }], speakers: {} }
    persist.saveSceneMedia({ ...media('t4-m9', 't4-n15', 't4-p9', 0), transcript })
    await sleep(250)
    logged.mockClear()
    await trig(
      'scene_media',
      'y_t4_n15',
      `if new.id = 't4-m9' and new.trim_in = 7 then raise exception 'blip'; end if;`,
    )
    try {
      persist.saveSceneMedia({ ...media('t4-m9', 't4-n15', 't4-p9', 7), transcript })
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('scene_media', 'y_t4_n15')
    }
    const perms = vi.spyOn(store, 'getCanvas').mockReturnValue({
      id: 't4-n15',
      name: 't4',
      ownerId: 'u1',
      frames: [],
      createdAt: 1,
      updatedAt: 1,
    } as Canvas)
    try {
      await speech.renameSpeakers('u1', 't4-n15', 't4-m9', { S1: 'Bob' })
    } finally {
      perms.mockRestore()
    }

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    const [row] = await index.db.select().from(t.sceneMedia).where(eq(t.sceneMedia.id, 't4-m9'))
    expect(row?.trimIn).toBe(7)
    expect((row?.transcript as { speakers?: Record<string, string> })?.speakers?.S1).toBe('Bob')
  })

  it('N15b a refused workspace rename keeps its name after frame statuses succeed', async () => {
    const workspaces = await import('../server/workspaces.ts')
    await index.db.insert(t.workspaces).values({
      id: 't4-w1',
      name: 'before',
      ownerId: 'u1',
      status: 'inactive',
      seats: 0,
      cancelAtPeriodEnd: false,
      createdAt: 1,
      updatedAt: 1,
    })
    await workspaces.hydrateWorkspaces()
    logged.mockClear()
    await trig(
      'workspaces',
      'y_t4_n15b',
      `if new.id = 't4-w1' and new.name = 'renamed' then raise exception 'blip'; end if;`,
    )
    try {
      workspaces.renameWorkspace('t4-w1', 'renamed')
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('workspaces', 'y_t4_n15b')
    }
    workspaces.setFrameStatuses('t4-w1', null)
    await sleep(300)

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    const [row] = await index.db.select().from(t.workspaces).where(eq(t.workspaces.id, 't4-w1'))
    expect(row?.name).toBe('renamed')
    expect(row?.frameStatuses).toBeNull()
  })

  it('N16a a refused composition versions delete does not orphan a version after the composition delete', async () => {
    await index.db.insert(t.compositions).values({
      id: 't4-co1',
      canvasId: 't4-n16',
      pageId: 't4-p5',
      duration: 1,
      fps: 30,
      width: 1,
      height: 1,
      tracks: [],
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      updatedBy: 'Ann',
    })
    await index.db.insert(t.compositionVersions).values({
      id: 't4-v1',
      compositionId: 't4-co1',
      canvasId: 't4-n16',
      state: {} as never,
      savedAt: 1,
      savedBy: 'Ann',
    })
    logged.mockClear()
    await trigDelete('composition_versions', 'yd_t4_n16a', `if old.id = 't4-v1' then raise exception 'blip'; end if;`)
    try {
      persist.deleteComposition('t4-n16', 't4-p5')
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
      await sleep(200)
    } finally {
      await untrigDelete('composition_versions', 'yd_t4_n16a')
    }

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.compositionVersions, eq(t.compositionVersions.id, 't4-v1'))).toBe(0)
    expect(await index.db.$count(t.compositions, eq(t.compositions.id, 't4-co1'))).toBe(0)
  })

  it('N16b a refused run events delete does not orphan events after runs are deleted', async () => {
    persist.saveCanvas(canvas('t4-r16'))
    await index.db.insert(t.runs).values({
      id: 't4-run1',
      canvasId: 't4-r16',
      kind: 'chat',
      agent: 'a',
      ownerName: 'Ann',
      state: 'done',
      title: 'x',
      createdAt: 1,
    })
    await index.db.insert(t.runEvents).values({ runId: 't4-run1', seq: 1, at: 1, type: 'text', payload: {} })
    logged.mockClear()
    await trigDelete('run_events', 'yd_t4_n16b', `if old.run_id = 't4-run1' then raise exception 'blip'; end if;`)
    try {
      persist.deleteCanvas('t4-r16')
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
      await sleep(500)
    } finally {
      await untrigDelete('run_events', 'yd_t4_n16b')
    }

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.runEvents, eq(t.runEvents.runId, 't4-run1'))).toBe(0)
    expect(await index.db.$count(t.runs, eq(t.runs.id, 't4-run1'))).toBe(0)
  })

  it('resume is bounded when retrying a settled refusal that hangs the database', async () => {
    persist.saveCanvas(canvas('t4-retry'))
    logged.mockClear()
    await trig(
      'comments',
      'y_t4_retry_refuse',
      `if new.id = 't4-retry' and new.text = 'old' then raise exception 'blip'; end if;`,
    )
    try {
      persist.saveComment(comment('t4-retry', 't4-retry', 'old'))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('comments', 'y_t4_retry_refuse')
    }
    await trig('comments', 'y_t4_retry_slow', `if new.id = 't4-retry' then perform pg_sleep(2); end if;`)
    try {
      const started = Date.now()
      await drain.resumeCanvasWrites()
      expect(Date.now() - started).toBeLessThan(1800)
      expect(drain.canvasWritesClosed()).toBe(false)
      await sleep(2300)
    } finally {
      await untrig('comments', 'y_t4_retry_slow')
    }
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.comments, eq(t.comments.id, 't4-retry'))).toBe(1)
  })

  it('N17 a failed page copy does not erase a refused canvas rename', async () => {
    persist.saveCanvas(canvas('t5-s1'))
    await sleep(300)
    logged.mockClear()
    await trig(
      'canvases',
      'y_t5_n17',
      `if new.id = 't5-s1' then perform pg_sleep(0.3); raise exception 'blip'; end if;`,
    )
    const renamed = { ...canvas('t5-s1'), name: 't5-renamed' }
    let copyResult = ''
    try {
      persist.saveCanvas(renamed)
      copyResult = await persist.savePageCopy({ ...renamed, pages: [{ id: 't5-p', name: 'P' }] }, []).then(
        () => 'copied',
        () => 'copy failed (told)',
      )
    } finally {
      await untrig('canvases', 'y_t5_n17')
    }
    expect(copyResult).toBe('copy failed (told)')

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    const [row] = await index.db.select().from(t.canvases).where(eq(t.canvases.id, 't5-s1'))
    expect(row?.name).toBe('t5-renamed')
  })

  it('N18 a replay stuck past its turn cannot overwrite a newer write after ok', async () => {
    persist.saveCanvas(canvas('t5-s2'))
    await sleep(200)
    logged.mockClear()
    writeLog.follow('t5-j8')
    await trig('canvases', 'y_t5_n18_refuse', `if new.name = 't5-old' then raise exception 'blip'; end if;`)
    try {
      writeLog.asJob('t5-j8', () => persist.saveCanvas({ ...canvas('t5-s2'), name: 't5-old' }))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('canvases', 'y_t5_n18_refuse')
    }
    await trig('canvases', 'y_t5_n18_slow', `if new.name = 't5-old' then perform pg_sleep(12); end if;`)
    try {
      const replay = writeLog.landed('t5-j8').then(
        () => 'landed',
        () => 'threw',
      )
      await sleep(100)
      persist.saveCanvas({ ...canvas('t5-s2'), name: 't5-new' })
      await sleep(10_500)
      const name = async () => (await index.db.select().from(t.canvases).where(eq(t.canvases.id, 't5-s2')))[0]?.name
      expect(await name()).toBe('t5-new')

      expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
      expect(await name()).toBe('t5-new')
      expect(await replay).toBe('landed')
      await sleep(1500)
      expect(await name()).toBe('t5-new')
    } finally {
      await untrig('canvases', 'y_t5_n18_slow')
      writeLog.unfollow('t5-j8')
    }
  })

  it('N19 a re-saved frame keeps its asset refs after a refused asset_refs delete', async () => {
    persist.saveCanvas(canvas('t5-c0'))
    const f = { ...frame('t5-sf1', 't5-c0'), html: '<img src="/a/abcdefghijkl.png">' }
    persist.saveFrame(f, true)
    await sleep(300)
    const refs = () => index.db.$count(t.assetRefs, eq(t.assetRefs.frameId, 't5-sf1'))
    expect(await refs()).toBe(1)
    logged.mockClear()
    await trigDelete('asset_refs', 'yd_t5_n19', `if old.frame_id = 't5-sf1' then raise exception 'blip'; end if;`)
    try {
      persist.deleteFrame('t5-c0', 't5-sf1', { keepHistory: true })
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrigDelete('asset_refs', 'yd_t5_n19')
    }
    persist.saveFrame(f, true)
    await sleep(300)
    expect(await refs()).toBe(1)

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await refs()).toBe(1)
  })

  it('N20 a curation replay stays ordered before a newer curation save', async () => {
    const curation = (status: string): CurationJob =>
      ({
        id: 't5-cu1',
        ownerId: 'u',
        status,
        createdAt: 1,
        updatedAt: 1,
      }) as CurationJob
    await persist.saveCuration(curation('start'))
    logged.mockClear()
    writeLog.follow('t5-j9')
    await trig('library_curations', 'y_t5_n20_refuse', `if new.status = 'old' then raise exception 'blip'; end if;`)
    try {
      await writeLog.asJob('t5-j9', () => persist.saveCuration(curation('old')))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    } finally {
      await untrig('library_curations', 'y_t5_n20_refuse')
    }
    await trig('library_curations', 'y_t5_n20_slow', `if new.status = 'old' then perform pg_sleep(1); end if;`)
    try {
      const replay = writeLog.landed('t5-j9').then(
        () => 'landed',
        () => 'threw',
      )
      await sleep(200)
      await persist.saveCuration(curation('new'))
      expect(await replay).toBe('landed')
      await sleep(300)
    } finally {
      await untrig('library_curations', 'y_t5_n20_slow')
      writeLog.unfollow('t5-j9')
    }

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    const [row] = await index.db.select().from(t.libraryCurations).where(eq(t.libraryCurations.id, 't5-cu1'))
    expect(row?.status).toBe('new')
  })

  it('N23 a frame refused for good then deleted does not block the next drains', async () => {
    persist.saveCanvas(canvas('t6-n0'))
    await sleep(150)
    logged.mockClear()
    persist.saveFrame({ ...frame('t6-nul', 't6-n0'), html: '<p>a\u0000b</p>' }, true)
    await vi.waitFor(() => expect(logged).toHaveBeenCalled())
    persist.deleteFrame('t6-n0', 't6-nul')
    await sleep(300)

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    await drain.resumeCanvasWrites()
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.frames, eq(t.frames.id, 't6-nul'))).toBe(0)
  })

  it('N25 a stuck write refused while a resume replays its followers keeps the newest column write', async () => {
    let v = ''
    const first = { b: true }
    const K = writeLog.writeSlot('t6', 'g', 'r')
    const X = writeLog.writeSlot('t6', 'g', 'r', 'x')
    const w = (work: () => Promise<void>, key: string = K) => writeLog.swallow(work(), work, key, 't6-g')
    let refuseA!: () => void
    let a = 0
    w(async () => {
      if (a++) {
        v = 'A'
        return
      }
      await new Promise<void>((_, no) => {
        refuseA = () => no(new Error('connection lost'))
      })
    }, K)
    w(async () => {
      if (!first.b) await sleep(100)
      v = 'B'
      first.b = false
    })
    await sleep(20)
    w(async () => {
      v = 'C'
    }, X)
    await sleep(20)

    void drain.drainCanvas(getFrame).catch(() => {})
    await sleep(50)
    const back = drain.resumeCanvasWrites()
    await sleep(60)
    refuseA()
    await back
    await sleep(500)
    expect(v).toBe('C')
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(v).toBe('C')
  })

  it('N26 a replay under way is not dropped from the journal by an unrelated job end', async () => {
    let v = ''
    let bad = true
    let slow = false
    const K = writeLog.writeSlot('t6', 'h', 'r')
    const X = writeLog.writeSlot('t6', 'h', 'r', 'x')
    const w = (work: () => Promise<void>, key: string) => writeLog.swallow(work(), work, key, 't6-h')
    w(async () => {
      if (bad) throw new Error('blip')
      v = 'A'
    }, K)
    await sleep(20)
    w(async () => {
      if (slow) await sleep(1600)
      v = 'B'
    }, X)
    await sleep(20)
    slow = true
    await drain.resumeCanvasWrites()
    w(async () => {
      v = 'C'
    }, K)
    await sleep(50)
    writeLog.follow('t6-other')
    writeLog.unfollow('t6-other')
    await sleep(1000)
    slow = false
    bad = false

    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(v).toBe('C')
  })

  it('N13 many refusals on distinct rows stay linear and an unrelated landing stays fast', async () => {
    logged.mockClear()
    let down = true
    const count = 2000
    const started = performance.now()
    for (let i = 0; i < count; i++) {
      const write = async () => {
        if (down) throw new Error('blip')
      }
      writeLog.swallow(write(), write, writeLog.writeSlot('cost', 'batch', i))
    }
    await vi.waitFor(() => expect(logged.mock.calls.length).toBeGreaterThanOrEqual(count), { timeout: 10_000 })
    const total = performance.now() - started
    down = false
    const landings: number[] = []
    for (let i = 0; i < 10; i++) {
      const at = performance.now()
      const ok = async () => {}
      writeLog.swallow(ok(), ok, writeLog.writeSlot('cost', 'other', i))
      await sleep(0)
      landings.push(performance.now() - at)
    }
    landings.sort((a, b) => a - b)

    expect(total).toBeLessThan(3000)
    expect(landings[5]!).toBeLessThan(100)
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
  })
})
