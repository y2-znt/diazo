import { spawn } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { inject } from 'vitest'
import { boot, TSX, until, type Server } from './harness.ts'
import { startPgServer, type PgServer } from './pgliteServer.ts'
import { startPostgresDatabase } from './realPostgres.ts'
import { RUN_ENV } from './runRig.ts'

/**
 * Separate mode for real (docs/runs.md, Modes): a web process and as many
 * `bun run worker` processes as a test starts, each a process of its own, on
 * one database (./pgliteServer.ts).
 */

export interface Worker {
  /** what it printed so far */
  log(): string
  /** SIGKILL: it hands nothing back */
  kill(): Promise<void>
  /** SIGTERM, as a deploy sends it */
  stop(): Promise<void>
}

/** A copy of the migrated database, served to every process that asks. With
 *  REVIEW_PG_URL, a fresh database in that real cluster instead. */
export async function startDatabase(): Promise<{ pg: PgServer; remove(): Promise<void> }> {
  const real = process.env.REVIEW_PG_URL
  if (real) {
    const database = await startPostgresDatabase(real)
    const closed = (what: string) => () => {
      throw new Error(`${what} needs the PGlite server, not REVIEW_PG_URL`)
    }
    return {
      pg: {
        url: database.pg.url,
        query: database.pg.query,
        cut: closed('cut'),
        silence: closed('silence'),
        stop: database.remove,
      },
      remove: database.remove,
    }
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'doop-test-pg-'))
  cpSync(path.join(inject('templateDir'), 'data', 'pg'), dir, { recursive: true })
  const pg = await startPgServer(dir)
  return {
    pg,
    async remove() {
      await pg.stop()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function spawnWorker(web: Server, env: Record<string, string>): Promise<Worker> {
  const proc = spawn(process.execPath, ['--import', TSX, path.join(process.cwd(), 'server', 'worker.ts')], {
    cwd: web.dataDir,
    env: {
      ...process.env,
      NODE_ENV: undefined as unknown as string,
      DOOP_WEB_URL: `http://127.0.0.1:${web.port}`,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let printed = ''
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
  await new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      printed += chunk.toString()
      if (printed.includes('[worker] up')) resolve()
    }
    proc.stdout.on('data', read)
    proc.stderr.on('data', read)
    void exited.then(() => reject(new Error(`the worker did not start: ${printed}`)))
  })
  return {
    log: () => printed,
    async kill() {
      proc.kill('SIGKILL')
      await exited
    },
    async stop() {
      proc.kill()
      await exited
    },
  }
}

export class SeparateRig {
  private readonly workers: Worker[] = []

  private constructor(
    private readonly database: Awaited<ReturnType<typeof startDatabase>>,
    public web: Server,
    private readonly env: Record<string, string>,
  ) {}

  static async start(env: Record<string, string> = {}): Promise<SeparateRig> {
    const database = await startDatabase()
    const shared = { ...RUN_ENV, DOOP_AGENT_RUNNER: 'separate', DATABASE_URL: database.pg.url, ...env }
    const web = await boot(shared, undefined, inject('templateDir'))
    return new SeparateRig(database, web, shared)
  }

  get pg(): PgServer {
    return this.database.pg
  }

  /** The web process again on the same port, once the one before it is gone. */
  async startWeb(env: Record<string, string> = {}): Promise<void> {
    this.web = await boot({ ...this.env, ...env }, this.web.dataDir)
  }

  async startWorker(env: Record<string, string> = {}): Promise<Worker> {
    const worker = await spawnWorker(this.web, { ...this.env, ...env })
    this.workers.push(worker)
    return worker
  }

  /** From now on the database refuses every write to this table, for a reason
   *  that can pass. What this gives waits for it to have refused one, then lets
   *  them through again. */
  async refuseWrites(table: 'frames' | 'runs' | 'run_events' | 'chat_messages'): Promise<() => Promise<void>> {
    /* a sequence keeps its count through the rollback of what is refused */
    await this.pg.query('create sequence refused_writes')
    await this.pg.query(
      `create or replace function refuse_write() returns trigger language plpgsql as
       $$ begin perform nextval('refused_writes'); raise exception 'the database is away'; end $$`,
    )
    await this.pg.query(
      `create trigger refuse_write before insert or update on ${table} for each row execute function refuse_write()`,
    )
    return async () => {
      await until(
        async () => (await this.pg.query('select 1 from refused_writes where is_called')).length > 0,
        'a write to be refused',
      )
      await this.pg.query(`drop trigger refuse_write on ${table}`)
      await this.pg.query('drop sequence refused_writes')
    }
  }

  async stop(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.kill()))
    await this.web.crash()
    await this.database.remove()
    rmSync(this.web.dataDir, { recursive: true, force: true })
  }
}

/* ---- the other tests, on separate mode (startServer in ./harness.ts) ---- */

const databases = new Map<string, Awaited<ReturnType<typeof startDatabase>>>()

/** A server as `startServer` gives it, with its database and its worker. */
export async function startSeparate(env: Record<string, string>, reuseDir?: string): Promise<Server> {
  const database = (reuseDir && databases.get(reuseDir)) || (await startDatabase())
  const shared = { DOOP_AGENT_RUNNER: 'separate', ...env, DATABASE_URL: database.pg.url }
  const web = await boot(shared, reuseDir, inject('templateDir'))
  databases.set(web.dataDir, database)
  const worker = await spawnWorker(web, shared)
  return {
    ...web,
    stop(opts) {
      void worker.stop()
      web.stop(opts)
      if (!opts?.keepData) void web.stopped.then(() => database.remove())
    },
    async crash() {
      await Promise.all([worker.kill(), web.crash()])
    },
  }
}
