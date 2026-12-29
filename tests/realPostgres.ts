/*
 * A real Postgres for the tests that need one: commit races and parallel
 * transactions that PGlite, with its single backend, cannot show. Either an
 * empty cluster in REVIEW_PG_URL, or the programs of EMBEDDED_POSTGRES_BIN
 * started here on a local port.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { freePort } from './freePort.ts'

const MIGRATIONS = path.join(import.meta.dirname, '..', 'server', 'db', 'migrations')
let counter = 0

export interface TestDatabase {
  pg: {
    url: string
    query<T>(sql: string, values?: unknown[]): Promise<T[]>
  }
  remove(): Promise<void>
}

/** A fresh database in the cluster at adminUrl, its tables migrated. */
export async function startPostgresDatabase(adminUrl: string): Promise<TestDatabase> {
  const admin = new pg.Client(adminUrl)
  await admin.connect()
  const name = `test_${process.pid}_${Date.now()}_${counter++}`
  await admin.query(`create database ${name}`)
  const target = new URL(adminUrl)
  target.pathname = `/${name}`
  const pool = new pg.Pool({ connectionString: target.href })
  /* dropping the database at the end terminates a socket still closing */
  pool.on('error', () => {})
  await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS })
  return {
    pg: {
      url: target.href,
      query: async <T>(sql: string, values: unknown[] = []) => {
        const result = await pool.query(sql, values)
        /* PGlite gives int8 as numbers; node-postgres gives strings. */
        for (const row of result.rows) {
          for (const field of result.fields) {
            if (field.dataTypeID === 20 && typeof row[field.name] === 'string') {
              row[field.name] = Number(row[field.name])
            }
          }
        }
        return result.rows as T[]
      },
    },
    async remove() {
      await pool.end()
      await admin.query(`drop database if exists ${name} with (force)`)
      await admin.end()
    },
  }
}

export interface LocalPostgres {
  url: string
  stop(): Promise<void>
}

/** A temporary cluster from EMBEDDED_POSTGRES_BIN, listening on 127.0.0.1. */
export async function startLocalPostgres(): Promise<LocalPostgres> {
  const bin = process.env.EMBEDDED_POSTGRES_BIN ?? ''
  if (!bin) throw new Error('EMBEDDED_POSTGRES_BIN is not set')
  const dir = mkdtempSync(path.join(tmpdir(), 'diazo-real-pg-'))
  const data = path.join(dir, 'data')
  const sockets = path.join(dir, 'sockets')
  mkdirSync(sockets, { mode: 0o700 })
  const env = { ...process.env, LC_ALL: 'C' }
  execFileSync(
    path.join(bin, 'initdb'),
    [
      '-D',
      data,
      '-U',
      'postgres',
      '--auth=trust',
      '--encoding=UTF8',
      '--locale=C',
      '--locale-provider=builtin',
      '--builtin-locale=C.UTF-8',
    ],
    { stdio: 'ignore', env },
  )
  const port = await freePort()
  const child: ChildProcess = spawn(
    path.join(bin, 'postgres'),
    [
      '-D',
      data,
      '-h',
      '127.0.0.1',
      '-p',
      String(port),
      '-k',
      sockets,
      '-c',
      'timezone=UTC',
      '-c',
      'log_min_messages=log',
    ],
    { stdio: 'ignore', env },
  )
  let exited = false
  child.once('exit', () => {
    exited = true
  })
  const url = `postgres://postgres@127.0.0.1:${port}/postgres`
  const ready = Date.now() + 30_000
  for (;;) {
    if (exited) throw new Error('Postgres exited before answering')
    try {
      const client = new pg.Client(url)
      await client.connect()
      await client.end()
      break
    } catch (error) {
      if (Date.now() > ready) {
        child.kill('SIGQUIT')
        throw error
      }
      await sleep(50)
    }
  }
  const stop = async () => {
    if (!exited) {
      const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      child.kill('SIGINT')
      const timer = setTimeout(() => child.kill('SIGQUIT'), 5000)
      await gone
      clearTimeout(timer)
    }
    rmSync(dir, { recursive: true, force: true })
  }
  return { url, stop }
}
