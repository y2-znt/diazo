/*
 * The Postgres that comes with Diazo (ADR 0018), under a real server. Needs its
 * programs: EMBEDDED_POSTGRES_BIN=$(node scripts/fetch-postgres.mjs).
 */
import { PGlite } from '@electric-sql/pglite'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { folderDenied, startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import { movePglite } from '../server/db/movePglite.ts'
import { boot, Client, freePort, TSX, until } from './harness.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const bin = process.env.EMBEDDED_POSTGRES_BIN ?? ''
// The CI job made for these must not pass by skipping.
if (!bin && process.env.GITHUB_JOB === 'embedded-postgres') throw new Error('EMBEDDED_POSTGRES_BIN is not set')

describe('a folder that belongs to another user', () => {
  const data = mkdtempSync(path.join(tmpdir(), 'diazo-foreign-'))
  const dir = path.join(data, 'postgres')
  afterEach(() => vi.restoreAllMocks())
  afterAll(() => rmSync(data, { recursive: true, force: true }))

  it.skipIf(!process.geteuid).each([0o700, 0o750, 0o755])('says what to do when its mode is %o', async (mode) => {
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, mode)
    vi.spyOn(process, 'geteuid').mockReturnValue(statSync(dir).uid + 1)
    const told = await startEmbedded('/no/such/bin', data, async () => {}).catch((error: Error) => error.message)
    expect(told).toContain(`cannot use ${dir}`)
    expect(told).toContain('do not delete it')
    expect(told).toContain(`chown -R <user> "${dir}"`)
    expect(statSync(dir).mode & 0o777).toBe(mode)
  })

  it.skipIf(!process.geteuid?.())('does not tell root to take the folder', async () => {
    mkdirSync(dir, { recursive: true })
    vi.spyOn(process, 'geteuid').mockReturnValue(0)
    const told = await startEmbedded('/no/such/bin', data, async () => {}).catch((error: Error) => error.message)
    expect(told).not.toContain('chown')
  })

  it('leaves any other error as it was', () => {
    const missing = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    for (const error of [missing, 'a string', undefined, null]) expect(folderDenied(error, dir)).toBe(error)
  })
})

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

describe.skipIf(!bin).concurrent('a Diazo on its own Postgres', () => {
  /** An install on PGlite with one account and one canvas. */
  let install: string
  let cookies: Client['cookies']
  const folders: string[] = []
  const ends: (() => Promise<unknown>)[] = []
  const ports = new Set<number>()

  /** A server takes seconds to listen: until then its port looks free to the
   *  tests that run beside it. */
  async function ownPort(): Promise<number> {
    for (;;) {
      const port = await freePort()
      if (ports.has(port)) continue
      ports.add(port)
      return port
    }
  }

  beforeAll(async () => {
    const server = await boot({ EMBEDDED_POSTGRES_BIN: '' }, undefined)
    install = server.dataDir
    const owner = await new Client(server).signUp('owner@example.com', 'Zoé 🦊')
    expect((await owner.post('/api/canvases', { name: 'Été' })).status).toBeLessThan(300)
    cookies = owner.cookies
    server.stop({ keepData: true })
    await server.stopped
  })

  afterAll(async () => {
    await Promise.all(ends.map((end) => end()))
    for (const dir of [install, ...folders]) rmSync(dir, { recursive: true, force: true })
  })

  function folder(from?: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'diazo-embedded-'))
    folders.push(dir)
    if (from) cpSync(from, dir, { recursive: true })
    return dir
  }

  /** The server itself, with its log, and without waiting for it. */
  async function run(dir: string, env: Record<string, string> = {}) {
    const port = await ownPort()
    const child = spawn(process.execPath, ['--import', TSX, path.resolve('server/index.ts')], {
      cwd: dir,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        PORT: String(port),
        BETTER_AUTH_URL: `http://localhost:${port}`,
        DATABASE_URL: '',
        EMBEDDED_POSTGRES_BIN: bin,
        POSTHOG_KEY: '',
        ...env,
      },
    })
    let log = ''
    child.stdout.on('data', (chunk) => (log += String(chunk)))
    child.stderr.on('data', (chunk) => (log += String(chunk)))
    const exit = new Promise<number | null>((resolve) => child.once('exit', resolve))
    ends.push(() => {
      child.kill()
      return exit
    })
    const base = `http://localhost:${port}`
    const server = { base, port } as ConstructorParameters<typeof Client>[0]
    return {
      child,
      exit,
      log: () => log,
      says: (words: string) => until(() => log.includes(words), `"${words}" in the log:\n${log}`, 40_000),
      async up() {
        const listens = () => log.includes('diazo server    http')
        await Promise.race([until(listens, 'the server to listen', 40_000).catch(() => {}), exit])
        if (!listens()) throw new Error(`the server does not listen (exit code ${child.exitCode}):\n${log}`)
      },
      /** the names of the canvases the owner sees */
      async canvases() {
        const owner = new Client(server)
        owner.cookies = new Map(cookies)
        const response = await owner.get('/api/canvases')
        expect(response.status).toBe(200)
        const canvases = (await response.json()) as { name: string }[]
        return canvases.map(({ name }) => name).sort()
      },
      async add(name: string) {
        const owner = new Client(server)
        owner.cookies = new Map(cookies)
        const response = await owner.post('/api/canvases', { name })
        expect(response.status).toBeLessThan(300)
        return ((await response.json()) as { id: string }).id
      },
      async addFrame(canvas: string, name: string) {
        const owner = new Client(server)
        owner.cookies = new Map(cookies)
        const response = await owner.post(`/api/canvases/${canvas}/frames`, { name, html: '<p>Hi</p>' })
        expect(response.status).toBeLessThan(300)
      },
      async frames(canvas: string) {
        const owner = new Client(server)
        owner.cookies = new Map(cookies)
        const response = await owner.get(`/api/canvases/${canvas}`)
        const { frames } = (await response.json()) as { frames: { name: string }[] }
        return frames.map(({ name }) => name)
      },
      async addWorkspace(name: string) {
        const owner = new Client(server)
        owner.cookies = new Map(cookies)
        expect((await owner.post('/api/workspaces', { name })).status).toBeLessThan(300)
      },
      async workspaces() {
        const owner = new Client(server)
        owner.cookies = new Map(cookies)
        const response = await owner.get('/api/workspaces')
        const { workspaces } = (await response.json()) as { workspaces: { name: string }[] }
        return workspaces.map(({ name }) => name)
      },
      events() {
        const owner = new Client(server)
        owner.cookies = new Map(cookies)
        return owner.get('/api/me/events')
      },
      port,
    }
  }

  const lockLines = (dir: string, name = 'postgres') =>
    readFileSync(path.join(dir, 'data', name, 'postmaster.pid'), 'utf8').split('\n')
  const postmaster = (dir: string, name?: string) => Number(lockLines(dir, name)[0])
  const socketsOf = (dir: string, name?: string) => lockLines(dir, name)[4] ?? ''

  async function sql(dir: string, name?: string): Promise<pg.Client> {
    const host = encodeURIComponent(socketsOf(dir, name))
    const client = new pg.Client({ connectionString: `postgres://diazo@${host}/diazo` })
    client.on('error', () => {})
    await client.connect()
    return client
  }

  function fingerprint(dir: string): string {
    const hash = createHash('sha256')
    for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()) {
      hash.update(file).update(readFileSync(file))
    }
    return hash.digest('hex')
  }

  it('moves an install, leaves the old folder as it was, and keeps what comes after', async () => {
    const dir = folder(install)
    const old = fingerprint(path.join(dir, 'data/pg'))
    const first = await run(dir)
    await first.up()
    expect(first.log()).toMatch(/moved \d+ rows of \d+ tables/)
    expect(await first.canvases()).toContain('Été')
    await first.add('After')
    const pid = postmaster(dir)
    first.child.kill()
    expect(await first.exit).toBe(0)
    expect(alive(pid)).toBe(false)
    expect(fingerprint(path.join(dir, 'data/pg'))).toBe(old)
    expect(readdirSync(path.join(dir, 'data')).filter((name) => /new|moving/.test(name))).toEqual([])

    const second = await run(dir)
    await second.up()
    expect(second.log()).not.toContain('moving the data')
    expect(await second.canvases()).toEqual(expect.arrayContaining(['After', 'Été']))
  })

  it('starts without an old install', async () => {
    const dir = folder()
    const server = await run(dir)
    await server.up()
    expect(existsSync(path.join(dir, 'data/pg'))).toBe(false)
  })

  it('ignores what PGOPTIONS and the other PG variables say about another database', async () => {
    const dir = folder(install)
    const server = await run(dir, {
      PGOPTIONS: '-c search_path=elsewhere',
      PGHOST: '/nonexistent',
      PGPORT: '1',
      PGUSER: 'other',
      PGDATABASE: 'other',
      PGPASSWORD: 'wrong',
      PGSSLMODE: 'require',
      PGSSLNEGOTIATION: 'direct',
      PGCLIENTENCODING: 'LATIN1',
      PGAPPNAME: 'other',
      PGCONNECT_TIMEOUT: '1',
      PGTZ: 'America/New_York',
      PGREPLICATION: 'database',
    })
    await server.up()
    expect(existsSync(path.join(dir, 'data/postgres'))).toBe(true)
    expect(server.log()).not.toContain('PGlite is used as before')
    expect(await server.canvases()).toContain('Été')
    await server.add('With PG variables')
  })

  it('does not stop Postgres before the last writes on Ctrl+C', async () => {
    const dir = folder(install)
    const server = await run(dir)
    await server.up()
    await server.add('Last')
    server.child.kill('SIGINT')
    expect(await server.exit).toBe(0)
    expect(server.log()).not.toContain('failed')
    const again = await run(dir)
    await again.up()
    expect(await again.canvases()).toContain('Last')
  })

  it('ends its Postgres when the signal comes twice', async () => {
    const dir = folder(install)
    const server = await run(dir)
    await server.up()
    await server.add('Last')
    const pid = postmaster(dir)
    server.child.kill('SIGINT')
    const again = setInterval(() => server.child.kill('SIGINT'), 5)
    expect(await server.exit).toBe(0)
    clearInterval(again)
    expect(alive(pid)).toBe(false)
  })

  it('finishes the writes it has already answered for when it stops', async () => {
    const dir = folder(install)
    const server = await run(dir)
    await server.up()
    const slow = await sql(dir)
    await slow.query('begin; lock table canvases in access exclusive mode')
    await server.add('Answered for')
    server.child.kill()
    await new Promise((resolve) => setTimeout(resolve, 500))
    await slow.query('commit').catch(() => {})
    await slow.end().catch(() => {})
    expect(await server.exit).toBe(0)
    const again = await run(dir)
    await again.up()
    expect(await again.canvases()).toContain('Answered for')
  })

  /** The signal that stops everything at once, as systemd sends it. */
  async function stopPostgres(dir: string) {
    const pid = postmaster(dir)
    const { stdout } = await promisify(execFile)('ps', ['-A', '-o', 'pid=,ppid='])
    const children = stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number))
      .flatMap(([child, parent]) => (child && parent === pid ? [child] : []))
    return () => [pid, ...children].forEach((one) => process.kill(one, 'SIGTERM'))
  }

  /** A server with a canvas, whose next writes wait in the database. */
  async function heldBack(dir: string) {
    const server = await run(dir)
    await server.up()
    const slow = await sql(dir)
    const canvas = await server.add('Drawing')
    const written = async () => (await slow.query(`select 1 from canvases where name = 'Drawing'`)).rowCount
    await until(written, 'the first canvas to be written', 40_000)
    await slow.query('begin; lock table canvases, frames, workspaces in access exclusive mode')
    return { server, canvas, slow }
  }

  it.each([
    ['canvas', 'at the same time'],
    ['frame', 'at the same time'],
    ['workspace', 'at the same time'],
    ['canvas', 'first'],
  ])('keeps the last %s when the signal reaches Postgres %s', async (last, when) => {
    const dir = folder(install)
    const { server, canvas, slow } = await heldBack(dir)
    if (last === 'canvas') await server.add('Last')
    else if (last === 'frame') await server.addFrame(canvas, 'Last')
    else await server.addWorkspace('Last')
    const stop = await stopPostgres(dir)
    if (when === 'at the same time') server.child.kill()
    stop()
    if (when === 'first') {
      await server.says('[db] write failed')
      server.child.kill()
    }
    await slow.end().catch(() => {})
    expect(await server.exit).toBe(0)
    expect(server.log()).toContain('[postgres] stopped')
    const again = await run(dir)
    await again.up()
    const kept = { canvas: again.canvases, frame: () => again.frames(canvas), workspace: again.workspaces }[last]
    expect(await kept?.()).toContain('Last')
  })

  it('stops without a word of the frames when Postgres does not come back', async () => {
    const dir = folder(install)
    const { server, canvas, slow } = await heldBack(dir)
    await server.addFrame(canvas, 'Last')
    const stop = await stopPostgres(dir)
    appendFileSync(path.join(dir, 'data/postgres/postgresql.conf'), '\nnot a setting\n')
    server.child.kill()
    stop()
    await slow.end().catch(() => {})
    expect(await server.exit).toBe(0)
    expect(server.log()).toContain('[db] write did not land on stop (frames)')
    expect(server.log()).not.toContain('<p>Hi</p>')
  })

  it('accepts nothing after its last save, even with a Home tab open', async () => {
    const dir = folder(install)
    const server = await run(dir)
    await server.up()
    const home = await server.events()
    const slow = await sql(dir)
    await slow.query('begin; lock table canvases in access exclusive mode')
    await server.add('Accepted before the stop')
    server.child.kill('SIGINT')
    const during = server.add('Accepted during the stop').then(
      () => true,
      () => false,
    )
    const refused = () =>
      new Promise<boolean>((resolve) => {
        const socket = connect(server.port, '127.0.0.1')
        socket.once('connect', () => {
          socket.destroy()
          resolve(false)
        })
        socket.once('error', () => resolve(true))
      })
    await until(refused, 'the server to refuse connections before its last save')
    await slow.query('commit').catch(() => {})
    await slow.end().catch(() => {})
    expect(await server.exit).toBe(0)
    await home.text().catch(() => {})
    const again = await run(dir)
    await again.up()
    const kept = await again.canvases()
    expect(kept).toContain('Accepted before the stop')
    expect(kept.includes('Accepted during the stop')).toBe(await during)
  })

  it('takes over from a Diazo killed at once', async () => {
    const dir = folder(install)
    const killed = await run(dir)
    await killed.up()
    await killed.add('Before the kill')
    const client = await sql(dir)
    const stored = async () =>
      (await client.query(`select 1 from canvases where name = 'Before the kill'`)).rowCount === 1
    await until(stored, 'the canvas to be stored')
    await client.end()
    const pid = postmaster(dir)
    killed.child.kill('SIGKILL')
    await killed.exit
    expect(alive(pid)).toBe(true)

    const next = await run(dir)
    await next.up()
    await until(() => !alive(pid), 'the first Postgres to end')
    expect(await next.canvases()).toContain('Before the kill')
  })

  /** Frozen, it keeps Postgres from ending when it is asked to stop. */
  async function freezeCheckpointer(dir: string) {
    const client = await sql(dir)
    const { rows } = await client.query(`select pid from pg_stat_activity where backend_type = 'checkpointer'`)
    await client.end()
    process.kill(rows[0].pid, 'SIGSTOP')
  }

  it('takes over from a Postgres that does not stop when asked', async () => {
    const dir = folder(install)
    const killed = await run(dir)
    await killed.up()
    await freezeCheckpointer(dir)
    const pid = postmaster(dir)
    killed.child.kill('SIGKILL')
    await killed.exit

    const next = await run(dir)
    await next.up()
    expect(alive(pid)).toBe(false)
    expect(await next.canvases()).toContain('Été')
  })

  it('leaves no Postgres behind when it does not stop as asked', async () => {
    const dir = folder(install)
    const server = await run(dir)
    await server.up()
    await freezeCheckpointer(dir)
    const pid = postmaster(dir)
    server.child.kill('SIGTERM')
    expect(await server.exit).toBe(0)
    expect(alive(pid)).toBe(false)

    const next = await run(dir)
    await next.up()
    expect(await next.canvases()).toContain('Été')
  })

  it('starts Postgres again when it is killed', async () => {
    const dir = folder(install)
    const server = await run(dir)
    await server.up()
    const pid = postmaster(dir)
    process.kill(pid, 'SIGKILL')
    await server.says('[postgres] stopped')
    await until(
      async () => (await server.canvases().catch((): string[] => [])).includes('Été'),
      'the canvases to come back',
    )
    expect(postmaster(dir)).not.toBe(pid)
    await server.add('After the kill')
  })

  it.each([
    ['its group', 0o2770],
    ['everyone', 0o755],
  ])('starts when its folder has been opened to %s', async (_, mode) => {
    const dir = folder(install)
    const first = await run(dir)
    await first.up()
    first.child.kill()
    expect(await first.exit).toBe(0)
    const postgres = path.join(dir, 'data/postgres')
    chmodSync(postgres, mode)
    expect(statSync(postgres).mode & 0o7777).toBe(mode)
    const second = await run(dir)
    await second.up()
    expect(await second.canvases()).toContain('Été')
    expect(statSync(postgres).mode & 0o7777).toBe(0o700)
  })

  it('leaves the folder to the Diazo that uses it', async () => {
    const dir = folder(install)
    const first = await run(dir)
    await first.up()
    const second = await run(dir)
    expect(await second.exit).toBe(1)
    expect(second.log()).toContain('another Diazo is using')
    expect(await first.canvases()).toContain('Été')
  })

  it('lets one of two Diazos make the move, and the other does not start', async () => {
    const dir = folder(install)
    const both = await Promise.all([run(dir), run(dir)])
    const refused = await Promise.race(both.map(({ exit }, i) => exit.then((code) => ({ i, code }))))
    expect(refused.code).toBe(1)
    expect(both[refused.i]?.log()).toContain('another Diazo is using')
    const other = both[1 - refused.i]!
    await other.up()
    expect(await other.canvases()).toContain('Été')
  })

  it('does not move the data under a Diazo that is still on PGlite', async () => {
    const dir = folder(install)
    const old = await run(dir, { EMBEDDED_POSTGRES_BIN: '' })
    await old.up()
    const next = await run(dir)
    expect(await next.exit).toBe(1)
    expect(next.log()).toContain('another Diazo is using')
    expect(existsSync(path.join(dir, 'data/postgres'))).toBe(false)
    await old.add('Still here')
  })

  it('keeps the folder when a process of Postgres is killed', async () => {
    const dir = folder(install)
    const first = await run(dir)
    await first.up()
    const client = await sql(dir)
    const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid')
    process.kill(rows[0]!.pid, 'SIGKILL')
    await until(async () => (await first.canvases().catch((): string[] => [])).includes('Été'), 'the canvases')
    const pid = postmaster(dir)
    const second = await run(dir)
    expect(await second.exit).toBe(1)
    expect(postmaster(dir)).toBe(pid)
    await first.add('After')
  })

  it('takes over when the folder of the socket is gone', async () => {
    const dir = folder(install)
    const killed = await run(dir)
    await killed.up()
    const pid = postmaster(dir)
    killed.child.kill('SIGKILL')
    await killed.exit
    rmSync(socketsOf(dir), { recursive: true })
    const next = await run(dir)
    await next.up()
    expect(alive(pid)).toBe(false)
    expect(await next.canvases()).toContain('Été')
  })

  it('takes over in a folder with an accent, without a locale', async () => {
    const dir = path.join(folder(), 'Zoé')
    cpSync(install, dir, { recursive: true })
    const plain = { LANG: '', LC_ALL: '', LC_CTYPE: '' }
    const killed = await run(dir, plain)
    await killed.up()
    const pid = postmaster(dir)
    killed.child.kill('SIGKILL')
    await killed.exit
    const next = await run(dir, plain)
    await next.up()
    expect(alive(pid)).toBe(false)
    expect(await next.canvases()).toContain('Été')
  })

  it('goes on when Postgres is killed during a transaction', async () => {
    const dir = folder(install)
    const url = JSON.stringify(pathToFileURL(path.resolve('server/db/index.ts')).href)
    const script = `
      const { readFileSync } = await import('node:fs')
      const database = await import(${url})
      await database.initDb()
      const { db, closeDb } = database
      const pid = Number(readFileSync('data/postgres/postmaster.pid', 'utf8').split('\\n')[0])
      const cut = await db.transaction(async (tx) => {
        await tx.execute('select 1')
        process.kill(pid, 'SIGKILL')
        await new Promise((resolve) => setTimeout(resolve, 300))
        await tx.execute('select 1')
      }).then(() => 'no', () => 'yes')
      for (let i = 0; i < 100; i++) {
        const back = await db.execute('select 1').then(() => true, () => false)
        if (back) { console.log('REFUSED ' + cut + ', BACK'); break }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      await closeDb()
      process.exit()`
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', TSX, '--input-type=module', '-e', script],
      {
        cwd: dir,
        env: { ...process.env, NODE_ENV: 'development', DATABASE_URL: '', EMBEDDED_POSTGRES_BIN: bin },
      },
    )
    expect(stdout).toContain('REFUSED yes, BACK')
  })

  it('goes on when the connection is cut as a transaction begins', async () => {
    const url = JSON.stringify(pathToFileURL(path.resolve('server/db/index.ts')).href)
    const script = `
      const database = await import(${url})
      await database.initDb()
      const { db, closeDb } = database
      const { rows } = await db.execute('select pg_backend_pid() as pid')
      process.kill(rows[0].pid, 'SIGSTOP')
      let began = 'no'
      const cut = db.transaction(async () => { began = 'yes' }).then(() => 'no', () => 'yes')
      await new Promise((resolve) => setTimeout(resolve, 300))
      process.kill(rows[0].pid, 'SIGKILL')
      console.log('BEGAN ' + began + ', REFUSED ' + (await cut))
      setTimeout(() => { console.log('STUCK'); process.exit(1) }, 15_000)
      while (!(await db.execute('select 1').then(() => true, () => false))) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      await db.transaction((tx) => tx.execute('select 1'))
      console.log('BACK')
      await closeDb()
      process.exit()`
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      ['--import', TSX, '--input-type=module', '-e', script],
      {
        cwd: folder(),
        env: { ...process.env, NODE_ENV: 'development', DATABASE_URL: '', EMBEDDED_POSTGRES_BIN: bin },
      },
    )
    expect(stdout).toContain('BEGAN no, REFUSED yes\nBACK')
    expect(stderr).toContain('a connection in use was lost')
  })

  it('does not go back to PGlite once the data has moved', async () => {
    const dir = folder(install)
    const broken = folder()
    symlinkSync(path.join(bin, '..', 'lib'), path.join(broken, 'lib'))
    symlinkSync(path.join(bin, '..', 'share'), path.join(broken, 'share'))
    mkdirSync(path.join(broken, 'bin'))
    /* works for the move, and not after it */
    const script = (line: string) => `#!/bin/sh\n${line}\n`
    writeFileSync(path.join(broken, 'bin/initdb'), script(`exec '${bin}/initdb' "$@"`), { mode: 0o755 })
    const postgres = `case "$2" in */data/postgres) exit 3;; esac\nexec '${bin}/postgres' "$@"`
    writeFileSync(path.join(broken, 'bin/postgres'), script(postgres), { mode: 0o755 })

    const server = await run(dir, { EMBEDDED_POSTGRES_BIN: path.join(broken, 'bin') })
    expect(await server.exit).toBe(1)
    expect(server.log()).toMatch(/moved \d+ rows/)
    expect(server.log()).not.toContain('PGlite is used as before')
    const next = await run(dir)
    await next.up()
    expect(await next.canvases()).toContain('Été')
  })

  it('saves in the order it was asked to', async () => {
    const dir = folder(install)
    /* through the server, the requests arrive too far apart to cross */
    const url = (file: string) => JSON.stringify(pathToFileURL(path.resolve(file)).href)
    const script = `
      const { initDb, closeDb, db } = await import(${url('server/db/index.ts')})
      const { saveCanvas } = await import(${url('server/db/persist.ts')})
      await initDb()
      for (let canvas = 0; canvas < 100; canvas++)
        for (let save = 1; save <= 5; save++)
          saveCanvas({ id: 'canvas ' + canvas, name: 'save ' + save, frames: [], createdAt: 1, updatedAt: save })
      await closeDb()
      const { startEmbedded, stopEmbedded } = await import(${url('server/db/embeddedPostgres.ts')})
      const { default: pg } = await import('${pathToFileURL(createRequire(import.meta.url).resolve('pg')).href}')
      const client = new pg.Client({ connectionString: await startEmbedded(process.env.EMBEDDED_POSTGRES_BIN, process.cwd() + '/data', async () => {}) })
      await client.connect()
      const { rows } = await client.query("select name, count(*)::int from canvases where name like 'save%' group by name")
      console.log('SAVED ' + JSON.stringify(rows))
      await client.end()
      await stopEmbedded()
      process.exit()`
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', TSX, '--input-type=module', '-e', script],
      {
        cwd: dir,
        env: { ...process.env, NODE_ENV: 'development', DATABASE_URL: '', EMBEDDED_POSTGRES_BIN: bin },
      },
    )
    expect(stdout).toContain('SAVED [{"name":"save 5","count":100}]')
  })

  it('keeps what people wrote out of the log', async () => {
    const dir = folder(install)
    const server = await run(dir)
    await server.up()
    const client = await sql(dir)
    await expect(client.query(`insert into canvases (id, name) values (null, 'my secret')`)).rejects.toThrow(
      'null value',
    )
    await expect(client.query(`select 'my secret'::int`)).rejects.toThrow('my secret')
    await client.end()
    server.child.kill()
    await server.exit
    expect(server.log()).not.toContain('my secret')
  })

  it.each([0, 400, 900, 1_600])('starts the move again when it is killed %i ms in', async (ms) => {
    const dir = folder(install)
    const killed = await run(dir)
    await killed.says('moving the data')
    await new Promise((resolve) => setTimeout(resolve, ms))
    killed.child.kill('SIGKILL')
    await killed.exit
    const next = await run(dir)
    await next.up()
    expect(await next.canvases()).toContain('Été')
    expect(readdirSync(path.join(dir, 'data')).filter((name) => /new|moving/.test(name))).toEqual([])
  })

  it('stays on PGlite when the move fails, and says why', async () => {
    const dir = folder(install)
    const old = new PGlite(path.join(dir, 'data/pg'))
    await old.exec('create table added_by_hand (id int)')
    await old.close()
    const server = await run(dir)
    await server.up()
    expect(server.log()).toContain('PGlite is used as before')
    expect(server.log()).toContain('added_by_hand')
    expect(await server.canvases()).toContain('Été')
    expect(readdirSync(path.join(dir, 'data')).filter((name) => /postgres|moving/.test(name))).toEqual([])
  })

  it('stays on PGlite when Postgres dies during the copy', async () => {
    const dir = folder(install)
    const server = await run(dir)
    await server.says('moving the data')
    const holder = await sql(dir, 'postgres.new')
    await holder.query('begin; lock table canvases in access exclusive mode')
    const waits = async () => (await holder.query('select 1 from pg_locks where not granted')).rowCount
    await until(waits, 'the copy to wait for the table', 40_000)
    process.kill(postmaster(dir, 'postgres.new'), 'SIGKILL')
    await holder.end().catch(() => {})
    await server.up()
    expect(server.log()).toContain('PGlite is used as before')
    expect(await server.canvases()).toContain('Été')
    expect(readdirSync(path.join(dir, 'data')).filter((name) => /postgres|moving/.test(name))).toEqual([])
  })

  it('stays on PGlite when Postgres cannot start', async () => {
    const server = await run(folder(install), { EMBEDDED_POSTGRES_BIN: '/nowhere' })
    await server.up()
    expect(server.log()).toContain('PGlite is used as before')
    expect(await server.canvases()).toContain('Été')
  })

  it('starts when the PG variables are set for another database', async () => {
    const server = await run(folder(install), {
      PGPORT: '6543',
      PGSSLMODE: 'require',
      PGSSLNEGOTIATION: 'direct',
    })
    await server.up()
    expect(server.log()).toMatch(/moved \d+ rows of \d+ tables/)
    expect(await server.canvases()).toContain('Été')
  })

  it('says so when Postgres takes long to start', async () => {
    const dir = folder()
    const slow = folder()
    symlinkSync(path.join(bin, '..', 'lib'), path.join(slow, 'lib'))
    symlinkSync(path.join(bin, '..', 'share'), path.join(slow, 'share'))
    mkdirSync(path.join(slow, 'bin'))
    writeFileSync(path.join(slow, 'bin/initdb'), `#!/bin/sh\nexec '${bin}/initdb' "$@"\n`, { mode: 0o755 })
    const postgres = `#!/bin/sh\n[ "$1" = -D ] && sleep 11\nexec '${bin}/postgres' "$@"\n`
    writeFileSync(path.join(slow, 'bin/postgres'), postgres, { mode: 0o755 })
    const server = await run(dir, { EMBEDDED_POSTGRES_BIN: path.join(slow, 'bin') })
    await server.says('[postgres] no answer after 10 s, still waiting')
    await server.up()
  })

  it('does not open the old data once it has moved', async () => {
    const dir = folder(install)
    const moved = await run(dir)
    await moved.up()
    moved.child.kill()
    await moved.exit

    const unset = await run(dir, { EMBEDDED_POSTGRES_BIN: '' })
    expect(await unset.exit).toBe(1)
    expect(unset.log()).toContain('set EMBEDDED_POSTGRES_BIN again')

    const broken = await run(dir, { EMBEDDED_POSTGRES_BIN: '/nowhere' })
    expect(await broken.exit).toBe(1)

    renameSync(path.join(dir, 'data/postgres'), path.join(dir, 'data/aside'))
    const back = await run(dir, { EMBEDDED_POSTGRES_BIN: '' })
    await back.up()
    expect(await back.canvases()).toContain('Été')
  })
})

describe.skipIf(!bin)('the copy from PGlite', () => {
  const TABLES = `
    create table parent (id serial primary key, name text);
    create table child (id int primary key, "Parent id" int not null references parent (id), body text, json jsonb,
      float float8, number numeric, at timestamptz, plain timestamp, bytes bytea, list text[]);
    create index child_body on child (left(body, 10));`
  const ROWS = `
    insert into parent (name) values ('one'), ('two');
    insert into child values
      (1, 2, E'é😀\\\\N\\t\\n\\r\\\\.', '{"a": "\\u00e9", "n": 1.10}', 'NaN', '123456789012345678901234567890.123456789',
       'infinity', '2026-03-29 02:30:00.123456', '\\x00ff', array['a,b', null, '"']),
      (2, 1, '', 'null', '-infinity', 'NaN', '0044-03-15 12:00:00+00 BC', '-infinity', '', '{}'),
      (3, 1, '\\N', null, 5e-324, null, '2026-01-01 00:00:00+05:30', null, null, null);
    insert into child (id, "Parent id", body)
      select i, 1, (select string_agg(md5(i || '-' || k), '') from generate_series(1, 32768) k)
      from generate_series(10, 60) i;`

  let old: PGlite
  let dir: string
  let url: string
  let client: pg.Client

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-copy-'))
    old = new PGlite()
    await old.exec(TABLES)
    await old.exec(ROWS)
    url = await startEmbedded(bin, dir, async () => {})
  })
  afterAll(async () => {
    await stopEmbedded()
    await old?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  afterEach(() => client?.end())

  const copyTo = async (tables: string) => {
    client = new pg.Client({ connectionString: url })
    await client.connect()
    await client.query(`drop schema public cascade; create schema public; ${tables}`)
    const scratch = path.join(dir, 'scratch')
    mkdirSync(scratch, { recursive: true })
    return movePglite(old, url, scratch)
  }

  it('keeps every value, and the next number of a sequence', async () => {
    expect(await copyTo(TABLES)).toEqual({ tables: 2, rows: 56 })
    const { rows } = await client.query<{ body: string }>('select body from child where id = 1')
    expect(rows[0]?.body).toBe('é😀\\N\t\n\r\\.')
    const next = await client.query<{ id: number }>(`insert into parent (name) values ('three') returning id`)
    expect(next.rows[0]?.id).toBe(3)
  })

  it('starts from what the old database holds, not from rows the migrations wrote', async () => {
    expect(await copyTo(`${TABLES} insert into parent (name) values ('from a migration')`)).toMatchObject({ rows: 56 })
  })

  it('orders and folds letters as PGlite does', async () => {
    client = new pg.Client({ connectionString: url })
    await client.connect()
    const sql = `select lower('ÉŒİ') as lower, 'É' ilike 'é' as same,
      array(select x from unnest(array['b', 'A', 'é', 'a', 'Z', '_', '1']) x order by x) as sorted`
    expect((await client.query(sql)).rows).toEqual((await old.query(sql)).rows)
  })

  it.each([
    ['an index', TABLES.replace(/create index.*;/, '')],
    ['a type', TABLES.replace('float float8', 'float float4')],
    ['a reference', TABLES.replace('references parent (id)', '')],
  ])('refuses tables that differ by %s', async (_, tables) => {
    await expect(copyTo(tables)).rejects.toThrow('the tables: not the same')
  })

  it('refuses rows that changed on the way', async () => {
    const changed = `${TABLES}
      create function change() returns trigger language plpgsql as $$ begin new.name = 'x'; return new; end $$;`
    const trigger = `create trigger change before insert on parent for each row execute function change();
      alter table parent enable always trigger change;`
    await old.exec(changed.slice(TABLES.length) + trigger.replace(' enable always ', ' disable '))
    try {
      await expect(copyTo(changed + trigger)).rejects.toThrow('public.parent is not the same')
    } finally {
      await old.exec('drop trigger change on parent; drop function change()')
    }
  })
})
