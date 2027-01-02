import { env } from '../env.ts'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { embeddedClientConfig, postgresFolder, startEmbedded, stopEmbedded } from './embeddedPostgres.ts'
import { FolderInUse, FolderNotLockable, lockFolder } from './folderLock.ts'
import * as schema from './schema.ts'
import { auditWriter } from './writeAudit.ts'

/**
 * DATABASE_URL set   -> real Postgres (production: Railway/Fly managed PG)
 * DATABASE_URL unset -> PGlite, an embedded Postgres persisted to ./data/pg,
 *                       or with EMBEDDED_POSTGRES_BIN a real one in
 *                       ./data/postgres (ADR 0018)
 * Same dialect, same schema, same queries either way.
 *
 * Schema changes: edit schema.ts / auth-schema.ts, then `npx drizzle-kit
 * generate` — the SQL lands in ./migrations and is applied here at boot.
 * Migration 0000 doubles as a baseline: fully idempotent, so databases
 * created by the pre-migration boot DDL adopt the journal cleanly.
 */

export type Db = NodePgDatabase<typeof schema>

export let db: Db

/** The embedded database when DATABASE_URL is unset (its LISTEN/NOTIFY
 *  channel, server/runBridge.ts). */
export let pglite: import('@electric-sql/pglite').PGlite | undefined

/** DATABASE_URL, or the address of the Postgres that comes with Diazo. */
export let databaseUrl: string | undefined

let closing = false

/** What has not reached the database yet. */
let unfinished = () => 0

/* resolved from this file, not process.cwd() — the server may be launched
   from anywhere (tests spawn it from a temp working directory) */
const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations')

/** Open the database; `migrate: false` for a second process on a database
 *  the web process migrates (server/worker.ts). */
export async function initDb(options: { migrate?: boolean } = {}): Promise<void> {
  const data = path.join(process.cwd(), 'data')
  databaseUrl = env.DATABASE_URL ?? (await openEmbedded(data))
  if (databaseUrl) {
    const opened = await openPostgres(databaseUrl, options.migrate !== false, !env.DATABASE_URL)
    const pool = opened.$client
    unfinished = () => pool.waitingCount + pool.totalCount - pool.idleCount
    db = auditWriter(opened)
    return
  }
  const opened = await openPglite(path.join(data, 'pg'))
  pglite = opened.client
  db = auditWriter(opened.db)
}

/** Stops the Postgres this process started, once the writes nobody waited for
 *  are in it. */
export async function closeDb(): Promise<void> {
  if (env.DATABASE_URL || !databaseUrl) return
  for (let quiet = 0; quiet < 3; quiet = unfinished() ? 0 : quiet + 1) await sleep(10)
  closing = true
  await stopEmbedded()
}

async function openPostgres(url: string, migrated: boolean, embedded: boolean) {
  const { drizzle } = await import('drizzle-orm/node-postgres')
  /* one connection for our own Postgres, as PGlite has: the writes nobody waits
     for (writeLog.ts) must land in the order they were asked for */
  const connection = embedded ? { ...embeddedClientConfig(), max: 1 } : { connectionString: url }
  const pool = drizzle({ connection, schema })
  /* a connection Postgres closes while nothing uses it (it restarted): the
     pool opens another, but without a listener the error ends the process */
  pool.$client.on('error', (err) => {
    if (!closing) console.error('[db] an idle connection was lost:', err.message)
  })
  /* the pool leaves one in use to whoever took it, and Drizzle never gives it
     back when `begin` is what fails: the pool would stay full for good */
  const inUse = new WeakSet<PoolClient>()
  pool.$client.on('acquire', (client) => inUse.add(client))
  pool.$client.on('release', (_error, client) => inUse.delete(client))
  pool.$client.on('connect', (client) => {
    client.on('error', (err) => {
      if (!inUse.has(client)) return
      if (!closing) console.error('[db] a connection in use was lost:', err.message)
      client.release(true)
      client.release = () => {}
    })
  })
  if (migrated && embedded) {
    const { migrate } = await import('drizzle-orm/node-postgres/migrator')
    await migrate(pool, { migrationsFolder: MIGRATIONS })
  } else if (migrated) {
    const { migrate } = await import('drizzle-orm/node-postgres/migrator')
    /* Same advisory lock as the Rust migrator: Node and Rust take turns on one
       database. Session-level, so migrate keeps its own transaction and one
       connection (PGlite's wire server holds a transaction to itself). */
    const lock = await pool.$client.connect()
    try {
      await lock.query("select pg_advisory_lock(hashtext('diazo:migrations'))")
      await migrate(pool, { migrationsFolder: MIGRATIONS })
    } finally {
      await lock.query("select pg_advisory_unlock(hashtext('diazo:migrations'))").catch(() => {})
      lock.release()
    }
  }
  return pool
}

async function openPglite(dir: string) {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const { migrate } = await import('drizzle-orm/pglite/migrator')
  fs.mkdirSync(dir, { recursive: true }) // PGlite's own mkdir isn't recursive
  const client = new PGlite(dir)
  const pgliteDb = drizzle(client, { schema })
  await migrate(pgliteDb, { migrationsFolder: MIGRATIONS })
  return { client, db: pgliteDb as unknown as Db }
}

/** The address of the Postgres that comes with Diazo, or nothing: PGlite then
 *  goes on, as it did. */
async function openEmbedded(data: string): Promise<string | undefined> {
  const bin = env.EMBEDDED_POSTGRES_BIN
  const moved = () => fs.existsSync(postgresFolder(data))
  if (!bin) {
    /* so that no other Diazo moves the data while this one writes to it */
    await lockFolder(data, { alone: false }).catch((error) => {
      if (error instanceof FolderInUse) throw error
      if (error instanceof FolderNotLockable) console.warn(`[db] ${error.message}; PGlite starts without the lock`)
    })
    if (!moved()) return undefined
    throw new Error(
      `The data of this Diazo is in ${postgresFolder(data)}: set EMBEDDED_POSTGRES_BIN again. ` +
        'To go back to the older data in data/pg, rename that folder first.',
    )
  }
  try {
    await lockFolder(data, { alone: true })
    const before = moved()
    const url = await startEmbedded(bin, data, (target) => fill(target, data))
    const old = path.join(data, 'pg')
    if (!before && fs.existsSync(old)) console.log(`[db] the old data is still in ${old}. Nothing uses it now.`)
    return url
  } catch (error) {
    if (error instanceof FolderInUse || moved()) throw error
    console.error('[db] could not set up the new Postgres, PGlite is used as before:', error)
    return undefined
  }
}

/** Only a copy of the old folder is opened: the old one stays as it is. */
async function fill(url: string, data: string): Promise<void> {
  const target = await openPostgres(url, true, true)
  await target.$client.end()
  const old = path.join(data, 'pg')
  if (!fs.existsSync(path.join(old, 'PG_VERSION'))) return

  const scratch = path.join(data, 'pg.moving')
  const started = Date.now()
  console.log('[db] moving the data to the new Postgres, this can take a few minutes...')
  try {
    fs.rmSync(scratch, { recursive: true, force: true })
    const copy = path.join(scratch, 'pg')
    await fs.promises.cp(old, copy, { recursive: true, mode: fs.constants.COPYFILE_FICLONE })
    const { client } = await openPglite(copy)
    const { movePglite } = await import('./movePglite.ts')
    const { tables, rows } = await movePglite(client, embeddedClientConfig(), scratch).finally(() => client.close())
    console.log(`[db] moved ${rows} rows of ${tables} tables in ${Math.round((Date.now() - started) / 1000)} s`)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
