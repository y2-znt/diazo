/*
 * ADR 0019, step 2: a normal stop logs a write the database still refused,
 * naming its table. Needs the programs of Postgres:
 * EMBEDDED_POSTGRES_BIN=$(node scripts/fetch-postgres.mjs).
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import { Client, freePort, TSX, until, type Server } from './harness.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

const bin = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const ROOT = process.cwd()

describe.skipIf(!bin)('the verified drain at a normal stop', () => {
  let data: string
  let cwd: string
  let url: string
  let database: pg.Client

  beforeAll(async () => {
    data = mkdtempSync(path.join(tmpdir(), 'diazo-drain-stop-'))
    cwd = mkdtempSync(path.join(tmpdir(), 'diazo-drain-stop-run-'))
    url = await startEmbedded(bin, data, async () => {})
    database = new pg.Client(url)
    await database.connect()
  })

  afterAll(async () => {
    await database?.end()
    await stopEmbedded()
    if (data) rmSync(data, { recursive: true, force: true })
    if (cwd) rmSync(cwd, { recursive: true, force: true })
  })

  it('logs the refused write with its table before exiting', async () => {
    const port = await freePort()
    const base = `http://localhost:${port}`
    const proc = spawn(process.execPath, ['--import', TSX, path.join(ROOT, 'server', 'index.ts')], {
      cwd,
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: 'test',
        BETTER_AUTH_URL: base,
        DATABASE_URL: url,
        EMBEDDED_POSTGRES_BIN: '',
        POSTHOG_KEY: '',
        VITE_POSTHOG_KEY: '',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
        OPENAI_MODELS_URL: 'http://127.0.0.1:9/models',
        GEMINI_MODELS_URL: 'http://127.0.0.1:9/models',
        CHATGPT_MODELS_URL: 'http://127.0.0.1:9/models',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let logs = ''
    proc.stdout.on('data', (chunk: Buffer) => (logs += chunk.toString()))
    proc.stderr.on('data', (chunk: Buffer) => (logs += chunk.toString()))
    try {
      await until(async () => {
        try {
          return (await fetch(`${base}/healthz`)).ok
        } catch {
          return false
        }
      }, 'the server to boot')
      const owner = await new Client({ base, port } as unknown as Server).signUp('stop@test.dev', 'Stop')
      const created = await owner.post('/api/canvases', { name: 'Stop canvas' })
      const canvas = (await created.json()) as { id: string }
      const frameRes = await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'F', html: '<h1>v1</h1>' })
      const frame = (await frameRes.json()) as { id: string }
      await until(async () => {
        const row = await database.query('select html from frames where id = $1', [frame.id])
        return row.rows[0]?.html === '<h1>v1</h1>'
      }, 'the first frame write')
      await database.query(
        `create function drain_stop_refuses() returns trigger language plpgsql as $$
         begin
           if new.id = '${frame.id}' then raise exception 'refused at stop' using errcode = 'P0001'; end if;
           return new;
         end $$`,
      )
      await database.query(
        'create trigger drain_stop_refuses before update on frames for each row execute function drain_stop_refuses()',
      )
      const edited = await owner.patch(`/api/frames/${frame.id}`, { html: '<h1>v2</h1>' })
      expect(edited.status).toBe(200)
      const exited = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)))
      proc.kill('SIGTERM')
      const code = await exited
      expect(code).toBe(0)
      expect(logs).toMatch(/write did not land on stop \(frames\)/)
      expect(logs).toContain('refused at stop')
    } finally {
      if (proc.exitCode === null) proc.kill('SIGKILL')
      await database.query('drop trigger if exists drain_stop_refuses on frames').catch(() => {})
      await database.query('drop function if exists drain_stop_refuses()').catch(() => {})
    }
  })

  it('logs the forced exit when a write never finishes before the stop deadline', async () => {
    const port = await freePort()
    const base = `http://localhost:${port}`
    const proc = spawn(process.execPath, ['--import', TSX, path.join(ROOT, 'server', 'index.ts')], {
      cwd,
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: 'test',
        BETTER_AUTH_URL: base,
        DATABASE_URL: url,
        EMBEDDED_POSTGRES_BIN: '',
        DOOP_RUNNER_GRACE_MS: '100',
        POSTHOG_KEY: '',
        VITE_POSTHOG_KEY: '',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
        OPENAI_MODELS_URL: 'http://127.0.0.1:9/models',
        GEMINI_MODELS_URL: 'http://127.0.0.1:9/models',
        CHATGPT_MODELS_URL: 'http://127.0.0.1:9/models',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let logs = ''
    proc.stdout.on('data', (chunk: Buffer) => (logs += chunk.toString()))
    proc.stderr.on('data', (chunk: Buffer) => (logs += chunk.toString()))
    try {
      await until(async () => {
        try {
          return (await fetch(`${base}/healthz`)).ok
        } catch {
          return false
        }
      }, 'the server to boot')
      const owner = await new Client({ base, port } as unknown as Server).signUp('forced@test.dev', 'Forced')
      const created = await owner.post('/api/canvases', { name: 'Forced canvas' })
      const canvas = (await created.json()) as { id: string }
      const frameRes = await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'F', html: '<h1>v1</h1>' })
      const frame = (await frameRes.json()) as { id: string }
      await until(async () => {
        const row = await database.query('select html from frames where id = $1', [frame.id])
        return row.rows[0]?.html === '<h1>v1</h1>'
      }, 'the first frame write')
      await database.query(
        `create function drain_stop_slow() returns trigger language plpgsql as $$
         begin
           if new.id = '${frame.id}' then perform pg_sleep(8); end if;
           return new;
         end $$`,
      )
      await database.query(
        'create trigger drain_stop_slow before update on frames for each row execute function drain_stop_slow()',
      )
      const edited = await owner.patch(`/api/frames/${frame.id}`, { html: '<h1>v2</h1>' })
      expect(edited.status).toBe(200)
      const exited = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)))
      proc.kill('SIGTERM')
      const code = await exited
      expect(code).toBe(0)
      expect(logs).toMatch(/shutdown timed out before every write was verified; forcing exit/)
    } finally {
      if (proc.exitCode === null) proc.kill('SIGKILL')
      await database
        .query(
          'select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()',
        )
        .catch(() => {})
      await database.query('drop trigger if exists drain_stop_slow on frames').catch(() => {})
      await database.query('drop function if exists drain_stop_slow()').catch(() => {})
    }
  })
})
