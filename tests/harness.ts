import { spawn, type ChildProcess } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { inject } from 'vitest'
import WebSocket from 'ws'
import { startRust } from './rustParityRig.ts'

/**
 * Shared rig for the integration tests: a REAL server, spawned as a child
 * process on a fresh PGlite database in a temp directory, exercised over HTTP
 * and WebSocket exactly like the browser and MCP clients. No mocks — this is
 * the same surface a self-hoster exposes to the internet.
 */

const ROOT = process.cwd() // vitest runs from the repo root

/* tsx as a loader, not its command: the command runs the server in a child of
   its own, and a test may only stop the process it started itself */
export const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href

/** the last process started on each data directory, so a reboot can wait for it */
const exits = new Map<string, Promise<void>>()

declare module 'vitest' {
  interface ProvidedContext {
    /** a data directory with every migration applied, built once per run by
     *  tests/globalSetup.ts; fresh servers copy it instead of replaying the
     *  journal on an empty PGlite (~1s per boot) */
    templateDir: string
  }
}

export interface Server {
  base: string
  port: number
  /** PGlite lives here; pass it back to startServer to reboot the same database */
  dataDir: string
  /** Resolves after the child process exits; useful before reopening its data directory. */
  stopped: Promise<void>
  stop(opts?: { keepData?: boolean }): void
  /** SIGKILL: the process gets no chance to drain, flush or say goodbye.
   *  The data directory stays; resolves once the process is gone. */
  crash(): Promise<void>
}

const isFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, () => probe.close(() => resolve(true)))
  })

/**
 * A port nobody uses, for a child to bind, and to bind again after a restart.
 * The system draws the ports of its own connections and of every `listen(0)`
 * from 32768 up (49152 on a Mac): one of those can be gone before a server is
 * back. So these are lower. The remainder by 16 is the number of the test
 * process: two that run together never draw the same port.
 */
export async function freePort(): Promise<number> {
  const own = Number(process.env.VITEST_POOL_ID ?? 0) % 16
  for (;;) {
    const port = 12_000 + 16 * Math.floor(Math.random() * 1_290) + own
    if (await isFree(port)) return port
  }
}

/**
 * Boot a server on a free port (or `env.PORT`, for a caller that had to know
 * it first). `env` overrides the process environment; BETTER_AUTH_URL
 * defaults to the server's own origin. Pass `reuseDir` (a previous server's
 * dataDir) to reboot the same database on the same port.
 *
 * With DOOP_TEST_RUNNER=separate in the shell the same tests run on separate
 * mode: every server gets a Postgres and a worker beside it (./workerRig.ts).
 *
 * With DIAZO_FRONT_BIN naming the Rust binary they run through it (ADR 0017):
 * it takes the port of the server, and Node answers behind it on another. With
 * separate mode too, Rust has a Postgres to read and opens the canvases itself.
 */
export async function startServer(env: Record<string, string> = {}, reuseDir?: string): Promise<Server> {
  if (process.env.DOOP_TEST_RUNNER === 'separate') {
    const { startSeparate } = await import('./workerRig.ts')
    return startSeparate(env, reuseDir)
  }
  return boot(env, reuseDir, inject('templateDir'))
}

export async function boot(
  env: Record<string, string>,
  reuseDir: string | undefined,
  templateDir?: string,
): Promise<Server> {
  const dataDir = reuseDir ?? mkdtempSync(path.join(tmpdir(), 'doop-test-'))
  /* a reboot on the same port: the previous process must be gone first, or
     /healthz answers from a server that is still flushing on its way out */
  if (reuseDir) await exits.get(reuseDir)
  if (!reuseDir && templateDir) cpSync(templateDir, dataDir, { recursive: true })
  /* a reboot keeps its port: clients created against the first server (and
     the BETTER_AUTH_URL baked into its sessions) stay valid across it */
  const portFile = path.join(dataDir, 'port')
  const fixed = env.PORT ?? (reuseDir ? readFileSync(portFile, 'utf8') : undefined)
  const front = process.env.DIAZO_FRONT_BIN
  const shared: Record<string, string> =
    front && env.DATABASE_URL
      ? {
          /* Node's own, in development */
          BETTER_AUTH_SECRET: 'doop-dev-secret-not-for-production',
          CANVAS_VERSIONS_FILE: path.join(dataDir, 'versions'),
          ...env,
        }
      : env
  /* The server must know its origin before it binds (BETTER_AUTH_URL is baked
     into responses), so the port is picked up front. Between that pick and
     the bind something else can take it; the child's own "bound" log line is
     the proof it won, and a child that died first (EADDRINUSE) is simply
     started again on another port. */
  for (let attempt = 1; ; attempt++) {
    const port = fixed ? Number(fixed) : await freePort()
    const base = `http://localhost:${port}`
    const nodePort = front ? await freePort() : port
    const proc: ChildProcess = spawn(process.execPath, ['--import', TSX, path.join(ROOT, 'server', 'index.ts')], {
      cwd: dataDir, // PGlite persists to <cwd>/data — isolated per run
      env: {
        ...process.env,
        PORT: String(nodePort),
        NODE_ENV: undefined as unknown as string,
        BETTER_AUTH_URL: base,
        /* always the embedded PGlite in dataDir, never a DATABASE_URL
             exported in the developer's shell */
        DATABASE_URL: '',
        /* never the live PostHog project: a key in a developer's shell or
             .env would turn every test signup into an account_created event,
             and the lifecycle-email workflows act on those */
        POSTHOG_KEY: '',
        VITE_POSTHOG_KEY: '',
        /* connecting a key asks its provider for its models: never the real
             one with a test's made-up key. A closed port, refused at once */
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
        OPENAI_MODELS_URL: 'http://127.0.0.1:9/models',
        GEMINI_MODELS_URL: 'http://127.0.0.1:9/models',
        CHATGPT_MODELS_URL: 'http://127.0.0.1:9/models',
        ...shared,
        ...(front ? { PORT: String(nodePort) } : {}),
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const processes = [proc]
    const kill = (signal?: NodeJS.Signals) => processes.forEach((child) => child.kill(signal))
    let stopped = exited(proc)
    exits.set(dataDir, stopped)
    let bound = await waitForBind(proc, nodePort)
    if (bound && front) {
      const rust = await startRust(front, {
        env: {
          BETTER_AUTH_URL: base,
          ...(shared === env ? {} : shared),
          PORT: String(port),
          NODE_SERVER_URL: `http://127.0.0.1:${nodePort}`,
        },
      }).catch(() => undefined)
      if (rust) {
        processes.push(rust.child)
        stopped = Promise.all([stopped, exited(rust.child)]).then(() => {})
        exits.set(dataDir, stopped)
      } else {
        kill()
        bound = false
      }
    }
    if (!bound) {
      if (fixed || attempt >= 5) throw new Error(`server did not bind port ${port}`)
      continue
    }
    writeFileSync(portFile, String(port))
    const deadline = Date.now() + 60_000
    for (;;) {
      try {
        const res = await fetch(`${base}/healthz`)
        if (res.ok) break
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error('server did not boot within 60s')
      await new Promise((r) => setTimeout(r, 50))
    }
    return {
      base,
      port,
      dataDir,
      stopped,
      stop({ keepData }: { keepData?: boolean } = {}) {
        kill()
        if (!keepData) rmSync(dataDir, { recursive: true, force: true })
      },
      async crash() {
        kill('SIGKILL')
        await stopped
      },
    }
  }
}

const exited = (child: ChildProcess) => new Promise<void>((resolve) => child.once('exit', () => resolve()))

/** Resolves true once the child logs that it is listening on `port`, false if
 *  it exits first. The log keeps draining afterwards so a full pipe can
 *  never stall the server. */
function waitForBind(proc: ChildProcess, port: number): Promise<boolean> {
  const out = proc.stdout
  if (!out) throw new Error('server stdout is not piped')
  return new Promise((resolve) => {
    let log = ''
    const onData = (chunk: Buffer) => {
      log += chunk.toString()
      if (!log.includes(`diazo server    http://localhost:${port}`)) return
      out.off('data', onData)
      out.resume()
      resolve(true)
    }
    out.on('data', onData)
    proc.once('exit', () => resolve(false))
  })
}

/** Build the per-run template: boot once on an empty directory so the server
 *  applies the migration journal, and keep the resulting data directory. */
export async function buildTemplate(dir: string): Promise<void> {
  const server = await boot({}, undefined)
  server.stop({ keepData: true })
  await server.stopped
  cpSync(server.dataDir, dir, { recursive: true })
  rmSync(server.dataDir, { recursive: true, force: true })
}

/** A room message as it came over the wire; each test reads the fields it is about. */
export type RoomMessage = { type: string } & Record<string, unknown>

export interface Room {
  messages: RoomMessage[]
  close(): void
}

/** Wait until `check` gives something truthy, and return it. */
export async function until<T>(
  check: () => T | Promise<T>,
  what: string,
  ms = 15_000,
): Promise<Exclude<T, false | null | undefined | 0 | ''>> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value as Exclude<T, false | null | undefined | 0 | ''>
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** Minimal cookie-jar client: better-auth drives everything through cookies. */
export class Client {
  cookies = new Map<string, string>()

  constructor(private server: Server) {}

  header() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  async req(pathname: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(this.server.base + pathname, {
      ...init,
      headers: { 'Content-Type': 'application/json', Cookie: this.header(), ...init.headers },
      redirect: 'manual',
    })
    for (const c of res.headers.getSetCookie()) {
      const [pair = ''] = c.split(';')
      const idx = pair.indexOf('=')
      this.cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
    }
    return res
  }

  get(p: string) {
    return this.req(p)
  }

  post(p: string, body?: unknown) {
    return this.req(p, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })
  }

  patch(p: string, body: unknown) {
    return this.req(p, { method: 'PATCH', body: JSON.stringify(body) })
  }

  put(p: string, body: unknown) {
    return this.req(p, { method: 'PUT', body: JSON.stringify(body) })
  }

  delete(p: string) {
    return this.req(p, { method: 'DELETE' })
  }

  async signUp(email: string, name: string) {
    const res = await this.post('/api/auth/sign-up/email', { email, password: 'password12345', name })
    if (res.status !== 200) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`)
    return this
  }

  /** Open a canvas room and keep everything it says until `close`. */
  async room(canvasId: string): Promise<Room> {
    const ws = new WebSocket(`ws://localhost:${this.server.port}/ws`, { headers: { Cookie: this.header() } })
    const messages: RoomMessage[] = []
    ws.on('message', (data) => messages.push(JSON.parse(String(data)) as RoomMessage))
    ws.on('error', () => {}) // a crashed server closes it: the messages so far stay readable
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `t-${Math.random()}`, name: 't', kind: 'user' })),
    )
    await until(() => messages.some((m) => m.type === 'init'), 'the room to open')
    return { messages, close: () => ws.close() }
  }

  /** join a canvas room over WS; resolves with how the server answered */
  joinWs(canvasId: string): Promise<{ kind: 'init' } | { kind: 'closed'; code: number }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${this.server.port}/ws`, { headers: { Cookie: this.header() } })
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new Error('ws join timed out'))
      }, 8000)
      ws.on('open', () =>
        ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `t-${Math.random()}`, name: 't', kind: 'user' })),
      )
      ws.on('message', (d) => {
        if (JSON.parse(String(d)).type === 'init') {
          clearTimeout(timer)
          ws.close()
          resolve({ kind: 'init' })
        }
      })
      ws.on('close', (code) => {
        clearTimeout(timer)
        resolve({ kind: 'closed', code })
      })
      ws.on('error', () => {}) // close event carries the verdict
    })
  }
}
