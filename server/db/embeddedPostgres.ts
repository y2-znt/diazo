/*
 * The Postgres that comes with Diazo (ADR 0018). Off unless
 * EMBEDDED_POSTGRES_BIN is set. It keeps its files in data/postgres and listens
 * on a socket only this user can reach. This process starts it, starts it again
 * if it stops, and stops it last. Only the Diazo that holds the folder may call
 * this (folderLock.ts).
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import pg from 'pg'

const USER = 'diazo'
const DATABASE = 'diazo'
const SOCKETS = 'diazo-pg-'
/** Only the name of its socket: it does not listen on the network. */
const PORT = '5432'
const LONG_START_MS = 10_000
const FIRST_WAIT_MS = 500
const LONGEST_WAIT_MS = 30_000
const STOP_TIMEOUT_MS = 60_000
/** Asked to stop while it repairs itself after a process of its own was killed,
 *  Postgres never ends. SIGQUIT ends it at once: what was committed stays, and
 *  the next start repairs. */
const QUIT_AFTER_MS = 5_000

const SETTINGS = {
  listen_addresses: '',
  port: PORT,
  unix_socket_permissions: '0700',
  timezone: 'UTC',
  log_checkpoints: 'off',
  /* a refused statement, and its details, can hold what someone wrote. Diazo
     logs the ones it was refused */
  log_min_messages: 'log',
  log_min_error_statement: 'panic',
  log_error_verbosity: 'terse',
  /* they share memory through /dev/shm, 64 MB in a container */
  max_parallel_workers_per_gather: '0',
}

interface Running {
  child: ChildProcess
  /** why it ended */
  gone: Promise<string>
}

let current: Running | undefined
let sockets = ''
let stopping = false

/** Complete, or PGPORT, PGSSLMODE and PGSSLNEGOTIATION, set for another database,
 *  would fill it in. */
const address = (dir: string, database: string) =>
  `postgres://${USER}@${encodeURIComponent(dir)}:${PORT}/${database}?sslmode=disable&sslnegotiation=postgres`

export const postgresFolder = (data: string) => path.join(data, 'postgres')

/** Starts it, and returns its address. `fill` gives a new database its tables
 *  and what the old one holds; if that fails, nothing is kept. */
export async function startEmbedded(bin: string, data: string, fill: (url: string) => Promise<void>): Promise<string> {
  stopping = false
  sockets = mkdtempSync(path.join(tmpdir(), SOCKETS))
  process.once('exit', abandon)
  const interrupted = () => process.exit(1)
  process.once('SIGINT', interrupted).once('SIGTERM', interrupted)
  try {
    const dir = postgresFolder(data)
    const url = address(sockets, DATABASE)
    if (!existsSync(dir)) await create(bin, dir, () => fill(url))
    void keepRunning(bin, dir, await start(bin, dir))
    return url
  } catch (error) {
    await stopEmbedded()
    throw error
  } finally {
    process.off('SIGINT', interrupted).off('SIGTERM', interrupted)
  }
}

export async function stopEmbedded(): Promise<void> {
  stopping = true
  await stop(current)
  process.off('exit', abandon)
  if (sockets) rmSync(sockets, { recursive: true, force: true })
}

async function stop(running: Running | undefined): Promise<void> {
  if (!running) return
  running.child.kill('SIGINT')
  const quit = setTimeout(() => running.child.kill('SIGQUIT'), QUIT_AFTER_MS)
  await running.gone
  clearTimeout(quit)
}

/** Too late to wait: Postgres ends on its own after this. */
function abandon(): void {
  current?.child.kill(stopping ? 'SIGQUIT' : 'SIGINT')
  rmSync(sockets, { recursive: true, force: true })
}

/** Under another name until it is complete, so a stop midway starts again. */
async function create(bin: string, dir: string, fill: () => Promise<void>): Promise<void> {
  const draft = `${dir}.new`
  const data = path.dirname(dir)
  try {
    await release(draft)
    rmSync(draft, { recursive: true, force: true })
    mkdirSync(data, { recursive: true })
  } catch (error) {
    throw folderDenied(error, data)
  }
  try {
    await promisify(execFile)(
      path.join(bin, 'initdb'),
      /* sorts and compares as PGlite does, on every system */
      // prettier-ignore
      ['-D', draft, '-U', USER, '--auth=trust', '--encoding=UTF8', '--locale=C', '--locale-provider=builtin', '--builtin-locale=C.UTF-8'],
      { env: account(bin) },
    )
    const running = await start(bin, draft)
    const client = await connect()
    await client.query(`create database ${DATABASE}`)
    await client.end()
    await fill()
    running.child.kill('SIGINT')
    const reason = await running.gone
    if (reason !== 'exit code 0') throw new Error(`Postgres did not stop cleanly (${reason})`)
    renameSync(draft, dir)
  } catch (error) {
    await stop(current)
    rmSync(draft, { recursive: true, force: true })
    throw error
  }
}

/** Names the folder, the cause and what to do instead of a bare EPERM. */
export function folderDenied(error: unknown, dir: string): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code !== 'EACCES' && code !== 'EPERM') return error
  return new Error(
    `Diazo cannot use ${dir}: it belongs to another user, or this one may not write there (${code}). ` +
      'It holds the data of this Diazo, so do not delete it. Stop any Diazo or Postgres that still uses it, ' +
      `then give it to the user that runs Diazo: chown -R <user> "${dir}"`,
    { cause: error },
  )
}

/** Postgres refuses the folder of another user, but only says so in its own log.
 *  It refuses root whatever the folder: giving it to root would not help. */
function refuseForeign(dir: string): void {
  const user = process.geteuid?.()
  if (!user || statSync(dir).uid === user) return
  throw Object.assign(new Error(`${dir} belongs to another user`), { code: 'EPERM' })
}

/** Resolves when it answers. A repair after a power cut can take a while. */
async function start(bin: string, dir: string): Promise<Running> {
  try {
    refuseForeign(dir)
    await release(dir)
    /* Postgres refuses a folder others can open: a Kubernetes volume or a restored
       backup can leave it like that */
    if (statSync(dir).mode & 0o027) chmodSync(dir, 0o700)
  } catch (error) {
    throw folderDenied(error, dir)
  }
  const settings = Object.entries(SETTINGS).flatMap(([name, value]) => ['-c', `${name}=${value}`])
  const child = spawn(path.join(bin, 'postgres'), ['-D', dir, '-k', sockets, ...settings], {
    /* its own group: Ctrl+C must not stop it before the last writes */
    detached: true,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: account(bin),
  })
  let ended: string | undefined
  const gone = new Promise<string>((resolve) => {
    child.once('error', (error) => resolve(error.message))
    child.once('exit', (code, signal) => resolve(signal ?? `exit code ${code}`))
  }).then((reason) => {
    ended = reason
    if (current === running) current = undefined
    return reason
  })
  const running: Running = { child, gone }
  current = running
  const asked = Date.now()
  let told = 0
  while (ended === undefined) {
    try {
      const client = await connect()
      await client.end()
      return running
    } catch (error) {
      const waited = Date.now() - asked
      if (waited - told >= LONG_START_MS) {
        told = waited
        console.error(
          `[postgres] no answer after ${Math.round(waited / 1000)} s, still waiting:`,
          (error as Error).message,
        )
      }
    }
    await sleep(50)
  }
  throw new Error(`Postgres did not start (${ended})`)
}

async function keepRunning(bin: string, dir: string, first: Running): Promise<void> {
  let running: Running | undefined = first
  let wait = FIRST_WAIT_MS
  while (!stopping) {
    const since = Date.now()
    const reason = running ? await running.gone : 'no start'
    if (stopping) return
    if (Date.now() - since > LONGEST_WAIT_MS) wait = FIRST_WAIT_MS
    console.error(`[postgres] stopped (${reason}): next try in ${wait} ms`)
    await sleep(wait)
    wait = Math.min(wait * 2, LONGEST_WAIT_MS)
    if (stopping) return
    running = await start(bin, dir).catch((error: Error) => {
      console.error('[postgres]', error.message)
      return undefined
    })
  }
}

/** Stops the Postgres that a Diazo killed at once left on this folder. */
async function release(dir: string): Promise<void> {
  const lock = path.join(dir, 'postmaster.pid')
  if (!existsSync(lock)) return
  const [first, , , , left = ''] = readFileSync(lock, 'utf8').split('\n')
  const pid = Number(first)
  const name = processName(pid)
  if (!name) return
  if (name !== 'postgres') {
    /* after a restart of the container, the number is somebody else's */
    rmSync(lock)
    return
  }
  /* another Postgres: this one refuses to start until that number is free */
  if (!commandLine(pid).includes(` -D ${dir} -k `)) return
  process.kill(pid, 'SIGINT')
  const asked = Date.now()
  let quit = false
  while (existsSync(lock) && processName(pid) === 'postgres') {
    const waited = Date.now() - asked
    if (waited > STOP_TIMEOUT_MS) throw new Error(`the Postgres left on ${dir} (process ${pid}) does not stop`)
    if (!quit && waited > QUIT_AFTER_MS) quit = process.kill(pid, 'SIGQUIT')
    await sleep(50)
  }
  if (path.basename(left).startsWith(SOCKETS)) rmSync(left, { recursive: true, force: true })
}

/** What pg needs for the embedded Postgres, field by field. pg fills any
 *  missing one from PGUSER, PGPASSWORD, PGHOST, PGPORT, PGDATABASE, PGOPTIONS,
 *  PGSSLMODE, PGSSLNEGOTIATION, PGCLIENTENCODING, PGAPPNAME, PGREPLICATION or
 *  PGCONNECT_TIMEOUT, which may belong to another database. An empty `options`
 *  or a false `replication` counts as missing. */
export function embeddedClientConfig(database = DATABASE): pg.ClientConfig & { replication: string } {
  return {
    host: sockets,
    port: Number(PORT),
    user: USER,
    password: USER,
    database,
    ssl: false,
    sslnegotiation: 'postgres',
    options: '-c timezone=UTC',
    client_encoding: 'UTF8',
    application_name: 'diazo',
    connectionTimeoutMillis: 0,
    replication: 'false',
  }
}

/** Throws while it does not answer. */
async function connect(): Promise<pg.Client> {
  const client = new pg.Client(embeddedClientConfig('postgres'))
  client.on('error', () => {})
  await client.connect()
  return client
}

/** Without a UTF-8 locale, `ps` on a Mac rewrites the accents of a path. */
const ps = (field: string, pid: number) =>
  execFileSync('/bin/ps', ['-ww', '-o', `${field}=`, '-p', String(pid)], {
    encoding: 'utf8',
    env: { LC_ALL: 'en_US.UTF-8' },
  }).trim()

function commandLine(pid: number): string {
  if (process.platform === 'linux') return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
  return ps('command', pid)
}

function processName(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') return readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
    return path.basename(ps('comm', pid))
  } catch {
    return undefined
  }
}

/** All the environment Postgres gets. It refuses a user without a name, which
 *  is what `docker run --user` gives: libnss_wrapper lends it one. */
function account(bin: string): NodeJS.ProcessEnv {
  const plain = { LC_ALL: 'C' }
  try {
    userInfo()
    return plain
  } catch {
    const users = path.join(sockets, 'passwd')
    const groups = path.join(sockets, 'group')
    writeFileSync(users, `${USER}:x:${process.getuid?.()}:${process.getgid?.()}::/:/bin/false\n`)
    writeFileSync(groups, `${USER}:x:${process.getgid?.()}:\n`)
    return {
      ...plain,
      LD_PRELOAD: path.join(bin, '..', 'lib', 'libnss_wrapper.so'),
      NSS_WRAPPER_PASSWD: users,
      NSS_WRAPPER_GROUP: groups,
    }
  }
}
