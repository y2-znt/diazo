/*
 * DIA-69: the Rust server applies the Drizzle migrations on Postgres without
 * Node: fresh install, upgrade of a Node-migrated database, two at once, and a
 * failed migration that stops with its name and leaves nothing half done.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { boot, until } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, type LocalPostgres } from './realPostgres.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })

const binary = rustBinary()
const embedded = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const reviewUrl = process.env.REVIEW_PG_URL ?? ''
const available = Boolean(binary && (embedded || reviewUrl))
const BIN = binary ? path.resolve(binary) : ''
const MIGRATIONS = path.resolve('server/db/migrations')
const JOURNAL = JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as {
  entries: { tag: string; when: number }[]
}
const SHARED = 'diazo:migrations'
const AUTH = 'rust-migrations-secret-for-tests-123456'
const PARTIAL = 88

interface Blank {
  url: string
  query<T>(sql: string, values?: unknown[]): Promise<T[]>
  remove(): Promise<void>
}

function expectedJournal(entries = JOURNAL.entries) {
  return entries.map((entry, index) => ({
    id: index + 1,
    hash: createHash('sha256')
      .update(readFileSync(path.join(MIGRATIONS, `${entry.tag}.sql`)))
      .digest('hex'),
    created_at: String(entry.when),
  }))
}

interface Ran {
  code: number | null
  stdout: string
  stderr: string
}

function migrateRust(url: string, args: string[] = ['--migrate'], extra: Record<string, string> = {}) {
  return new Promise<Ran>((resolve, reject) => {
    const child = spawn(BIN, args, {
      env: {
        ...process.env,
        DATABASE_URL: url,
        PGSSLMODE: '',
        PORT: '0',
        SMTP_HOST: '',
        ...extra,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.once('error', reject)
    child.once('exit', (code) => resolve({ code, stdout, stderr }))
  })
}

async function migrateNode(url: string, entries = JOURNAL.entries): Promise<void> {
  let folder = MIGRATIONS
  let scratch: string | undefined
  if (entries.length !== JOURNAL.entries.length) {
    scratch = mkdtempSync(path.join(tmpdir(), 'diazo-migrations-node-'))
    cpSync(MIGRATIONS, scratch, { recursive: true })
    const journal = JSON.parse(readFileSync(path.join(scratch, 'meta/_journal.json'), 'utf8'))
    journal.entries = journal.entries.slice(0, entries.length)
    writeFileSync(path.join(scratch, 'meta/_journal.json'), JSON.stringify(journal))
    folder = scratch
  }
  const pool = new pg.Pool({ connectionString: url })
  try {
    await migrate(drizzle(pool), { migrationsFolder: folder })
  } finally {
    await pool.end()
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
}

async function journalOf(db: Blank) {
  const exists = await db.query<{ name: string | null }>(
    `select to_regclass('drizzle.__drizzle_migrations')::text as name`,
  )
  if (!exists[0]?.name) return []
  return db.query<{ id: number; hash: string; created_at: string }>(
    `select id, hash, created_at::text as created_at from drizzle.__drizzle_migrations order by id`,
  )
}

async function schemaOf(db: Blank) {
  return {
    schemas: await db.query(
      `select nspname from pg_namespace where nspname not like 'pg_%' and nspname <> 'information_schema' order by 1`,
    ),
    columns: await db.query(
      `select table_schema, table_name, column_name, ordinal_position, data_type, udt_name,
              is_nullable, column_default, character_maximum_length, numeric_precision, numeric_scale
       from information_schema.columns
       where table_schema not in ('pg_catalog', 'information_schema')
       order by table_schema, table_name, ordinal_position`,
    ),
    indexes: await db.query(
      `select schemaname, tablename, indexname, indexdef
       from pg_indexes
       where schemaname not in ('pg_catalog', 'information_schema')
       order by schemaname, tablename, indexname`,
    ),
    constraints: await db.query(
      `select n.nspname as schema, rel.relname as table_name, c.conname, c.contype, pg_get_constraintdef(c.oid) as def
       from pg_constraint c
       join pg_class rel on rel.oid = c.conrelid
       join pg_namespace n on n.oid = rel.relnamespace
       where n.nspname not in ('pg_catalog', 'information_schema')
       order by n.nspname, rel.relname, c.conname`,
    ),
    sequences: await db.query(
      `select schemaname, sequencename, data_type
       from pg_sequences
       where schemaname not in ('pg_catalog', 'information_schema')
       order by schemaname, sequencename`,
    ),
    triggers: await db.query(
      `select event_object_schema, event_object_table, trigger_name, action_timing, event_manipulation, action_statement
       from information_schema.triggers
       where trigger_schema not in ('pg_catalog', 'information_schema')
       order by 1, 2, 3, 5`,
    ),
    enums: await db.query(
      `select n.nspname as schema, t.typname, e.enumlabel, e.enumsortorder
       from pg_enum e
       join pg_type t on t.oid = e.enumtypid
       join pg_namespace n on n.oid = t.typnamespace
       order by 1, 2, 4`,
    ),
  }
}

describe.skipIf(!available)('Rust applies the Drizzle migrations', () => {
  let local: LocalPostgres | undefined
  let adminUrl: string
  let count = 0
  const dbs: Blank[] = []

  beforeAll(async () => {
    if (!reviewUrl) local = await startLocalPostgres()
    adminUrl = reviewUrl || local!.url
  })

  afterAll(async () => {
    await Promise.all(dbs.map((db) => db.remove()))
    await local?.stop()
  })

  async function blank(): Promise<Blank> {
    const admin = new pg.Client(adminUrl)
    await admin.connect()
    const name = `rust_migrations_${process.pid}_${Date.now()}_${count++}`
    await admin.query(`create database ${name}`)
    const target = new URL(adminUrl)
    target.pathname = `/${name}`
    const url = target.href
    const pool = new pg.Pool({ connectionString: url })
    pool.on('error', () => {})
    const db: Blank = {
      url,
      async query<T>(sql: string, values: unknown[] = []) {
        const result = await pool.query(sql, values)
        return result.rows as T[]
      },
      async remove() {
        await pool.end()
        await admin.query(`drop database if exists ${name} with (force)`)
        await admin.end()
      },
    }
    dbs.push(db)
    return db
  }

  let reference: Awaited<ReturnType<typeof schemaOf>>
  let referenceJournal: Awaited<ReturnType<typeof expectedJournal>>

  beforeAll(async () => {
    referenceJournal = expectedJournal()
    const db = await blank()
    await migrateNode(db.url)
    reference = await schemaOf(db)
  })

  it('turns a blank database into the schema Node gives, with the same journal', async () => {
    const db = await blank()
    const result = await migrateRust(db.url)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain(`${referenceJournal.length} migration(s) applied`)
    expect(await journalOf(db)).toEqual(referenceJournal)
    expect(await schemaOf(db)).toEqual(reference)
  })

  it('updates a database Node migrated to an earlier version without replaying it', async () => {
    const db = await blank()
    await migrateNode(db.url, JOURNAL.entries.slice(0, PARTIAL))
    const applied = await journalOf(db)
    expect(applied).toEqual(expectedJournal().slice(0, PARTIAL))

    const result = await migrateRust(db.url)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain(`${JOURNAL.entries.length - PARTIAL} migration(s) applied`)
    expect(await journalOf(db)).toEqual(referenceJournal)
    expect(await schemaOf(db)).toEqual(reference)
  })

  it('applies each migration once when two migrate at the same time', async () => {
    for (let pass = 0; pass < 2; pass++) {
      const db = await blank()
      const holder = new pg.Client(db.url)
      await holder.connect()
      await holder.query('begin')
      await holder.query(`select pg_advisory_xact_lock(hashtext('${SHARED}'))`)
      const first = migrateRust(db.url)
      const second = migrateRust(db.url)
      let waiting = 0
      for (const until = Date.now() + 10_000; Date.now() < until;) {
        const rows = await db.query<{ n: number }>(
          `select count(*)::int as n from pg_locks
           where locktype = 'advisory' and not granted
             and database = (select oid from pg_database where datname = current_database())`,
        )
        waiting = rows[0]?.n ?? 0
        if (waiting >= 2) break
        await sleep(25)
      }
      expect(waiting).toBe(2)
      await holder.query('commit')
      await holder.end()
      const [a, b] = await Promise.all([first, second])
      expect(a.code, a.stderr).toBe(0)
      expect(b.code, b.stderr).toBe(0)
      const applied = [a, b].map((run) => Number(/(\d+) migration\(s\) applied/.exec(run.stderr)?.[1]))
      expect(applied.sort((x, y) => x - y)).toEqual([0, referenceJournal.length])
      expect(await journalOf(db)).toEqual(referenceJournal)
      expect(await schemaOf(db)).toEqual(reference)
    }
  })

  it('shares its lock with Node when both migrate the same blank database', async () => {
    const db = await blank()
    const holder = new pg.Client(db.url)
    await holder.connect()
    await holder.query('begin')
    await holder.query(`select pg_advisory_xact_lock(hashtext('${SHARED}'))`)
    const scratch = mkdtempSync(path.join(tmpdir(), 'diazo-migrations-mixed-'))
    let server: Awaited<ReturnType<typeof boot>> | undefined
    try {
      const node = boot(
        {
          DATABASE_URL: db.url,
          EMBEDDED_POSTGRES_BIN: '',
          SMTP_HOST: '',
          BETTER_AUTH_SECRET: AUTH,
          CANVAS_VERSIONS_FILE: path.join(scratch, 'versions'),
        },
        undefined,
        inject('templateDir'),
      )
      const rust = migrateRust(db.url)
      await until(
        async () => {
          const rows = await db.query<{ n: number }>(
            `select count(*)::int as n from pg_locks
             where locktype = 'advisory' and not granted
               and database = (select oid from pg_database where datname = current_database())`,
          )
          return (rows[0]?.n ?? 0) >= 2
        },
        'both migrate calls waiting for the lock',
        15_000,
      )
      await holder.query('commit')
      await holder.end()
      const [started, ran] = await Promise.all([node, rust])
      server = started
      expect(ran.code, ran.stderr).toBe(0)
      expect(await journalOf(db)).toEqual(referenceJournal)
      expect(await schemaOf(db)).toEqual(reference)
    } finally {
      await holder.end().catch(() => {})
      if (server) {
        server.stop()
        await server.stopped
      }
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('stops on a failing migration with its name, rolls back and stays coherent, then passes once fixed', async () => {
    const db = await blank()
    await migrateNode(db.url, JOURNAL.entries.slice(0, PARTIAL))
    await db.query(`create table agent_jobs (id text primary key)`)
    const before = await journalOf(db)
    expect(before).toEqual(expectedJournal().slice(0, PARTIAL))

    const failed = await migrateRust(db.url)
    expect(failed.code).not.toBe(0)
    expect(failed.stderr).toContain('migration 0091_agent_jobs failed')
    expect(await journalOf(db)).toEqual(before)
    expect(await db.query(`select to_regclass('public.run_frames')::text as name`)).toEqual([{ name: null }])
    expect(await db.query(`select to_regclass('public.agent_jobs')::text as name`)).toEqual([{ name: 'agent_jobs' }])

    const startup = await migrateRust(db.url, [], {
      CANVAS_OWNER: 'rust',
      NODE_SERVER_URL: 'http://127.0.0.1:9',
      CANVAS_VERSIONS_FILE: '/dev/null',
      BETTER_AUTH_SECRET: AUTH,
      BETTER_AUTH_URL: 'http://127.0.0.1:4400',
    })
    expect(startup.code).not.toBe(0)
    expect(startup.stderr).toContain('migration 0091_agent_jobs failed')
    expect(startup.stdout).not.toContain('diazo-server http')

    await db.query(`drop table agent_jobs`)
    const fixed = await migrateRust(db.url)
    expect(fixed.code, fixed.stderr).toBe(0)
    expect(fixed.stderr).toContain(`${JOURNAL.entries.length - PARTIAL} migration(s) applied`)
    const after = await journalOf(db)
    expect(after.map(({ hash, created_at }) => ({ hash, created_at }))).toEqual(
      referenceJournal.map(({ hash, created_at }) => ({ hash, created_at })),
    )
    expect(new Set(after.map(({ id }) => id)).size).toBe(referenceJournal.length)
    expect(await schemaOf(db)).toEqual(reference)
  })

  it('migrates before the server listens', async () => {
    const db = await blank()
    const child = spawn(BIN, [], {
      env: {
        ...process.env,
        DATABASE_URL: db.url,
        PGSSLMODE: '',
        PORT: '0',
        NODE_SERVER_URL: 'http://127.0.0.1:9',
        CANVAS_VERSIONS_FILE: '/dev/null',
        CANVAS_OWNER: 'rust',
        BETTER_AUTH_SECRET: AUTH,
        BETTER_AUTH_URL: 'http://127.0.0.1:4400',
        SMTP_HOST: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    try {
      for (const until = Date.now() + 30_000; !stdout.includes('diazo-server http');) {
        if (child.exitCode !== null) throw new Error(`the server exited early (${child.exitCode}):\n${stderr}`)
        if (Date.now() > until) throw new Error(`the server did not listen:\n${stderr}`)
        await sleep(25)
      }
      expect(await journalOf(db)).toEqual(referenceJournal)
      expect(await schemaOf(db)).toEqual(reference)
    } finally {
      child.kill()
      await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    }
  })

  it('gives up on a database that accepts but never answers before Node’s 3 s', async () => {
    const sockets: Socket[] = []
    const server = createServer((socket) => {
      sockets.push(socket)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const url = `postgres://postgres@127.0.0.1:${port}/db?sslmode=disable`
    try {
      const migrateStart = Date.now()
      const migrate = await migrateRust(url)
      expect(migrate.code).not.toBe(0)
      expect(migrate.stderr).toMatch(/elapsed|timeout/i)
      expect(Date.now() - migrateStart).toBeLessThan(2_500)

      const front = spawn(BIN, [], {
        env: {
          ...process.env,
          DATABASE_URL: url,
          PGSSLMODE: '',
          PORT: '0',
          NODE_SERVER_URL: 'http://127.0.0.1:9',
          CANVAS_VERSIONS_FILE: '/dev/null',
          BETTER_AUTH_SECRET: AUTH,
          BETTER_AUTH_URL: 'http://127.0.0.1:4400',
          SMTP_HOST: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      front.stdout.on('data', (chunk) => (stdout += String(chunk)))
      front.stderr.on('data', (chunk) => (stderr += String(chunk)))
      const frontStart = Date.now()
      try {
        for (const until = frontStart + 5_000; !stdout.includes('diazo-server http');) {
          if (front.exitCode !== null) throw new Error(`the front server exited early:\n${stderr}`)
          if (Date.now() > until) throw new Error(`the front server did not listen:\n${stderr}`)
          await sleep(20)
        }
        expect(Date.now() - frontStart).toBeLessThan(2_800)
        expect(stdout).toContain('database left to node')
        expect(stderr).toContain('database left to node')
      } finally {
        front.kill()
        await new Promise<void>((resolve) => front.once('exit', () => resolve()))
      }

      const ownerStart = Date.now()
      const owner = await migrateRust(url, [], {
        CANVAS_OWNER: 'rust',
        NODE_SERVER_URL: 'http://127.0.0.1:9',
        CANVAS_VERSIONS_FILE: '/dev/null',
        BETTER_AUTH_SECRET: AUTH,
        BETTER_AUTH_URL: 'http://127.0.0.1:4400',
      })
      expect(owner.code).not.toBe(0)
      expect(owner.stderr).toMatch(/elapsed|timeout/i)
      expect(Date.now() - ownerStart).toBeLessThan(2_500)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
