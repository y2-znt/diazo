/*
 * ADR 0019, step 2: the verified drain of canvas writes in Node. Needs the
 * programs of Postgres: EMBEDDED_POSTGRES_BIN=$(node scripts/fetch-postgres.mjs).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest'
import { startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import type { Canvas, ElementComment, Frame } from '../shared/types.ts'

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 })

const bin = process.env.EMBEDDED_POSTGRES_BIN ?? ''

const canvas = (id: string, name: string): Canvas => ({ id, name, frames: [], createdAt: 1, updatedAt: 1 })
const frame = (id: string, canvasId: string, html: string): Frame => ({
  id,
  canvasId,
  name: 'frame',
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'test',
})
const comment = (id: string, canvasId: string, frameId: string, text: string): ElementComment => ({
  id,
  canvasId,
  frameId,
  snippet: '<h1>',
  from: 'Ann',
  text,
  at: 1,
})

describe.skipIf(!bin)('verified canvas drain', () => {
  let data: string
  let index: typeof import('../server/db/index.ts')
  let persist: typeof import('../server/db/persist.ts')
  let t: typeof import('../server/db/schema.ts')
  let drain: typeof import('../server/canvasDrain.ts')
  let writeLog: typeof import('../server/db/writeLog.ts')
  let lastSave: typeof import('../server/lastSave.ts')
  let runs: typeof import('../server/runs.ts')
  let runFrames: typeof import('../server/runFrames.ts')
  let logged: MockInstance<typeof console.error>
  const frames = new Map<string, Frame>()
  const getFrame = (id: string) => frames.get(id)

  beforeAll(async () => {
    data = mkdtempSync(path.join(tmpdir(), 'diazo-drain-'))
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
    runFrames = await import('../server/runFrames.ts')
    await index.initDb()
    logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    await drain.resumeCanvasWrites().catch(() => {})
    writeLog.unsealWrites()
    writeLog.takeBlockedWrites()
    frames.clear()
    logged.mockClear()
  })

  afterAll(async () => {
    logged.mockRestore()
    await (index.db as unknown as { $client: { end(): Promise<void> } }).$client.end()
    await stopEmbedded()
    vi.unstubAllEnvs()
    rmSync(data, { recursive: true, force: true })
  })

  it('flushes every pending write and the database matches memory', async () => {
    const canvasId = 'drain-healthy'
    persist.saveCanvas(canvas(canvasId, 'Healthy'))
    const f = frame('drain-healthy-frame', canvasId, '<h1>first</h1>')
    frames.set(f.id, f)
    persist.saveFrame(f) // debounced, not written yet
    persist.saveFrameVersion({
      id: 'drain-healthy-v1',
      frameId: f.id,
      canvasId,
      width: 100,
      height: 100,
      savedAt: 2,
      savedBy: 'Ann',
      htmlBytes: 11,
      html: '<h1>older</h1>',
    })
    persist.saveComment(comment('drain-healthy-comment', canvasId, f.id, 'look here'))
    persist.saveSkill(canvasId, {
      name: 'brand',
      description: 'the rules',
      markdown: '# Rules',
      updatedAt: 1,
      updatedBy: 'test',
    })

    const result = await drain.drainCanvas(getFrame)

    expect(result).toEqual({ ok: true })
    expect(persist.frameWritePending(f.id)).toBe(false)
    expect(persist.dirtyFrameCount()).toBe(0)
    const [canvasRow] = await index.db.select().from(t.canvases).where(eq(t.canvases.id, canvasId))
    expect(canvasRow?.name).toBe('Healthy')
    const [frameRow] = await index.db.select().from(t.frames).where(eq(t.frames.id, f.id))
    expect(frameRow?.html).toBe('<h1>first</h1>')
    const [versionRow] = await index.db.select().from(t.frameVersions).where(eq(t.frameVersions.id, 'drain-healthy-v1'))
    expect(versionRow?.html).toBe('<h1>older</h1>')
    const [commentRow] = await index.db.select().from(t.comments).where(eq(t.comments.id, 'drain-healthy-comment'))
    expect(commentRow?.text).toBe('look here')
    const [skillRow] = await index.db
      .select()
      .from(t.canvasSkills)
      .where(and(eq(t.canvasSkills.canvasId, canvasId), eq(t.canvasSkills.name, 'brand')))
    expect(skillRow?.markdown).toBe('# Rules')
  })

  it('waits for run rows, run events and run frames too', async () => {
    const canvasId = 'drain-runs'
    persist.saveCanvas(canvas(canvasId, 'Runs'))
    const f = frame('drain-runs-frame', canvasId, '<p>run</p>')
    frames.set(f.id, f)
    persist.saveFrame(f)
    const run = runs.openRun({ canvasId, kind: 'task', agent: 'Diazo', owner: { name: 'Ann' }, title: 'Fix' })
    runs.moveRun(run.id, 'running')
    runFrames.noteCreatedFor(run.id, 'exec', f)
    runs.moveRun(run.id, 'needs_review')

    const result = await drain.drainCanvas(getFrame)

    expect(result).toEqual({ ok: true })
    const [runRow] = await index.db.select().from(t.runs).where(eq(t.runs.id, run.id))
    expect(runRow?.state).toBe('needs_review')
    expect(await index.db.$count(t.runEvents, eq(t.runEvents.runId, run.id))).toBeGreaterThanOrEqual(2)
    expect(await index.db.$count(t.runFrames, and(eq(t.runFrames.runId, run.id), eq(t.runFrames.frameId, f.id)))).toBe(
      1,
    )
  })

  it('retries refused run events on the next drain', async () => {
    await index.db.execute(
      sql`create or replace function drain_refuse_run_events() returns trigger language plpgsql as $$ begin raise exception 'run event refused for test' using errcode = 'P0001'; end $$`,
    )
    await index.db.execute(
      sql`create trigger drain_refuse_run_events before insert on run_events for each row execute function drain_refuse_run_events()`,
    )
    const canvasId = 'drain-run-event'
    persist.saveCanvas(canvas(canvasId, 'Run event'))
    let runId = ''
    try {
      const run = runs.openRun({ canvasId, kind: 'task', agent: 'Diazo', owner: { name: 'Ann' }, title: 'Event' })
      runId = run.id
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())

      const first = await drain.drainCanvas(getFrame)

      expect(first.ok).toBe(false)
      if (!first.ok) {
        expect(first.failed).toContainEqual({
          table: 'run_events',
          error: expect.stringContaining('run event refused for test'),
        })
      }
    } finally {
      await index.db.execute(sql`drop trigger if exists drain_refuse_run_events on run_events`)
      await index.db.execute(sql`drop function if exists drain_refuse_run_events()`)
    }

    runs.moveRun(runId, 'stopped')
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.runEvents, eq(t.runEvents.runId, runId))).toBeGreaterThanOrEqual(1)
  })

  it('retries refused run frames on the next drain', async () => {
    await index.db.execute(
      sql`create or replace function drain_refuse_run_frames() returns trigger language plpgsql as $$ begin raise exception 'run frame refused for test' using errcode = 'P0001'; end $$`,
    )
    await index.db.execute(
      sql`create trigger drain_refuse_run_frames before insert or update on run_frames for each row execute function drain_refuse_run_frames()`,
    )
    const canvasId = 'drain-run-frame'
    persist.saveCanvas(canvas(canvasId, 'Run frame'))
    const f = frame('drain-run-frame-f', canvasId, '<p>rf</p>')
    frames.set(f.id, f)
    let runId = ''
    try {
      const run = runs.openRun({ canvasId, kind: 'task', agent: 'Diazo', owner: { name: 'Ann' }, title: 'Frame' })
      runId = run.id
      runFrames.noteCreatedFor(run.id, 'exec', f)
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())

      const first = await drain.drainCanvas(getFrame)

      expect(first.ok).toBe(false)
      if (!first.ok) {
        expect(first.failed).toContainEqual({
          table: 'run_frames',
          error: expect.stringContaining('run frame refused for test'),
        })
      }
    } finally {
      await index.db.execute(sql`drop trigger if exists drain_refuse_run_frames on run_frames`)
      await index.db.execute(sql`drop function if exists drain_refuse_run_frames()`)
    }

    runs.moveRun(runId, 'stopped')
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    expect(await index.db.$count(t.runFrames, and(eq(t.runFrames.runId, runId), eq(t.runFrames.frameId, f.id)))).toBe(1)
  })

  it('fails on a refused write, names its table, resumes, and succeeds once the refusal is lifted', async () => {
    await index.db.execute(
      sql`create or replace function drain_refuse_frames() returns trigger language plpgsql as $$ begin raise exception 'frames refused for test' using errcode = 'P0001'; end $$`,
    )
    await index.db.execute(
      sql`create trigger drain_refuse_frames before insert or update on frames for each row execute function drain_refuse_frames()`,
    )
    const canvasId = 'drain-refused'
    const f = frame('drain-refused-frame', canvasId, '<p>refused once</p>')
    try {
      persist.saveCanvas(canvas(canvasId, 'Refused'))
      frames.set(f.id, f)
      persist.saveFrame(f, true)
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())

      const first = await drain.drainCanvas(getFrame)

      expect(first.ok).toBe(false)
      if (!first.ok) {
        expect(first.failed).toContainEqual({
          table: 'frames',
          error: expect.stringContaining('frames refused for test'),
        })
      }
      expect(drain.canvasWritesClosed()).toBe(false)
    } finally {
      await index.db.execute(sql`drop trigger if exists drain_refuse_frames on frames`)
      await index.db.execute(sql`drop function if exists drain_refuse_frames()`)
    }

    const second = await drain.drainCanvas(getFrame)

    expect(second).toEqual({ ok: true })
    const [row] = await index.db.select().from(t.frames).where(eq(t.frames.id, f.id))
    expect(row?.html).toBe('<p>refused once</p>')
    expect(persist.dirtyFrameCount()).toBe(0)
  })

  it('waits for a write that takes more than 10 seconds', async () => {
    const canvasId = 'drain-slow'
    const c = canvas(canvasId, 'Slow')
    persist.saveCanvas(c)
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    await drain.resumeCanvasWrites()
    await index.db.execute(
      sql`create or replace function drain_slow_canvas() returns trigger language plpgsql as $$ begin if new.id = 'drain-slow' then perform pg_sleep(11); end if; return new; end $$`,
    )
    await index.db.execute(
      sql`create trigger drain_slow_canvas before update on canvases for each row execute function drain_slow_canvas()`,
    )
    try {
      persist.saveCanvas({ ...c, name: 'Slow after' })
      const started = Date.now()

      const result = await drain.drainCanvas(getFrame)

      expect(result).toEqual({ ok: true })
      expect(Date.now() - started).toBeGreaterThanOrEqual(10_500)
      const [row] = await index.db.select().from(t.canvases).where(eq(t.canvases.id, canvasId))
      expect(row?.name).toBe('Slow after')
    } finally {
      await index.db.execute(sql`drop trigger if exists drain_slow_canvas on canvases`)
      await index.db.execute(sql`drop function if exists drain_slow_canvas()`)
    }
  })

  it('refuses the drain while a run is still active, and accepts it once settled', async () => {
    const canvasId = 'drain-active-run'
    persist.saveCanvas(canvas(canvasId, 'Active run'))
    const run = runs.openRun({ canvasId, kind: 'task', agent: 'Diazo', owner: { name: 'Ann' }, title: 'Busy' })
    runs.moveRun(run.id, 'running')

    const first = await drain.drainCanvas(getFrame)

    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.failed).toContainEqual({
        table: 'runs',
        error: expect.stringContaining('still running'),
      })
    }
    expect(drain.canvasWritesClosed()).toBe(false)

    runs.moveRun(run.id, 'done')
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
    const [row] = await index.db.select().from(t.runs).where(eq(t.runs.id, run.id))
    expect(row?.state).toBe('done')
  })

  it('keeps a write blocked while draining and replays it before answering ok', async () => {
    await index.db.execute(
      sql`create or replace function drain_slow_canvas_blocked() returns trigger language plpgsql as $$ begin if new.id = 'drain-blocked-during' then perform pg_sleep(1); end if; return new; end $$`,
    )
    await index.db.execute(
      sql`create trigger drain_slow_canvas_blocked before insert or update on canvases for each row execute function drain_slow_canvas_blocked()`,
    )
    const canvasId = 'drain-blocked-during'
    try {
      persist.saveCanvas(canvas(canvasId, 'Blocked during'))
      const draining = drain.drainCanvas(getFrame)
      await vi.waitFor(() => expect(writeLog.writesSealed()).toBe(true))
      persist.saveComment(comment('drain-blocked-during-comment', canvasId, 'f', 'blocked during drain'))

      const result = await draining

      expect(result).toEqual({ ok: true })
      expect(writeLog.hasBlockedWrites()).toBe(false)
      expect(await index.db.$count(t.comments, eq(t.comments.id, 'drain-blocked-during-comment'))).toBe(1)
    } finally {
      await index.db.execute(sql`drop trigger if exists drain_slow_canvas_blocked on canvases`)
      await index.db.execute(sql`drop function if exists drain_slow_canvas_blocked()`)
    }
  })

  it('does not answer ok when a write is blocked after a drained answer, and replays it on resume', async () => {
    const canvasId = 'drain-blocked-after'
    persist.saveCanvas(canvas(canvasId, 'Blocked after'))
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })

    persist.saveComment(comment('drain-blocked-after-comment', canvasId, 'f', 'blocked after drain'))

    const again = await drain.drainCanvas(getFrame)
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.failed).toContainEqual({ table: 'comments', error: expect.any(String) })
    expect(await index.db.$count(t.comments, eq(t.comments.id, 'drain-blocked-after-comment'))).toBe(0)

    await drain.resumeCanvasWrites()
    expect(await index.db.$count(t.comments, eq(t.comments.id, 'drain-blocked-after-comment'))).toBe(1)
    expect(await drain.drainCanvas(getFrame)).toEqual({ ok: true })
  })

  it('names the real table when save() is blocked and replays through resume', async () => {
    const canvasId = 'drain-blocked-labels'
    writeLog.sealWrites()
    persist.saveCanvas(canvas(canvasId, 'Labels'))
    persist.saveSkill(canvasId, {
      name: 'rules',
      description: 'the rules',
      markdown: '# Rules',
      updatedAt: 1,
      updatedBy: 'test',
    })
    expect(writeLog.blockedWriteLabels()).toEqual(['canvases', 'canvas_skills'])

    writeLog.unsealWrites()
    await writeLog.replayBlockedWritesUnsealed()

    expect(writeLog.hasBlockedWrites()).toBe(false)
    expect(await index.db.$count(t.canvases, eq(t.canvases.id, canvasId))).toBe(1)
    expect(
      await index.db.$count(
        t.canvasSkills,
        and(eq(t.canvasSkills.canvasId, canvasId), eq(t.canvasSkills.name, 'rules')),
      ),
    ).toBe(1)
  })

  it('blockWrite records the write and reports entries that cannot be replayed', async () => {
    let replayed = 0
    const err = writeLog.blockWrite('comments', async () => {
      replayed++
    })
    expect(err).toBeInstanceOf(Error)
    expect(writeLog.writesSealed()).toBe(false)
    expect(writeLog.hasBlockedWrites()).toBe(true)

    expect(await writeLog.replayBlockedWrites()).toEqual([])
    expect(replayed).toBe(1)
    expect(writeLog.hasBlockedWrites()).toBe(false)

    writeLog.blockWrite('orphan_table')
    const failures = await writeLog.replayBlockedWrites()
    expect(failures).toContainEqual({ table: 'orphan_table', error: expect.any(Error) })
    expect(writeLog.blockedWriteLabels()).toEqual(['orphan_table'])
    writeLog.takeBlockedWrites()
  })

  it('logs a write still refused at a normal stop, naming its table', async () => {
    await index.db.execute(
      sql`create or replace function drain_stop_refusal() returns trigger language plpgsql as $$ begin raise exception 'still refused at stop' using errcode = 'P0001'; end $$`,
    )
    await index.db.execute(
      sql`create trigger drain_stop_refusal before insert or update on frames for each row execute function drain_stop_refusal()`,
    )
    try {
      const canvasId = 'drain-stop'
      persist.saveCanvas(canvas(canvasId, 'Stop'))
      const f = frame('drain-stop-frame', canvasId, '<p>stop</p>')
      frames.set(f.id, f)
      persist.saveFrame(f)
      logged.mockClear()

      await lastSave.finishCanvasWrites(false, getFrame)

      const lines = logged.mock.calls.map((args) => args.map(String).join(' '))
      expect(lines.some((line) => line.includes('write did not land on stop') && line.includes('frames'))).toBe(true)
    } finally {
      await index.db.execute(sql`drop trigger if exists drain_stop_refusal on frames`)
      await index.db.execute(sql`drop function if exists drain_stop_refusal()`)
      writeLog.unsealWrites()
      writeLog.takeBlockedWrites()
    }
  })
})
