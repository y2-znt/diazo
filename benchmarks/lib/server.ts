import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const ENTRY = fileURLToPath(new URL('../../server/index.ts', import.meta.url))
const BOOT_TIMEOUT_MS = 60_000
const KILL_AFTER_MS = 5_000

export interface BenchServer {
  base: string
  pid: number
  dir: string
  exited: Promise<void>
  stop(): Promise<void>
}

export interface Usage {
  rssBytes: number
  cpuSeconds: number
}

/** Probed like the server listens: no host, so both IP families. */
const isFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, () => probe.close(() => resolve(true)))
  })

/** Below the ports the system hands out, and below those of tests/harness.ts. */
async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = 10_000 + Math.floor(Math.random() * 2_000)
    if (await isFree(port)) return port
  }
  throw new Error('no free port between 10000 and 11999')
}

/** `extra` gets the server's own directory, removed when it stops. */
export async function startBenchServer(
  signal: AbortSignal,
  extra: (dir: string) => Record<string, string> = () => ({}),
): Promise<BenchServer> {
  signal.throwIfAborted()
  const dir = mkdtempSync(path.join(tmpdir(), 'diazo-bench-'))
  let child: ChildProcess | undefined
  let exited: Promise<void> = Promise.resolve()
  let stopping: Promise<void> | undefined
  const killNow = () => void child?.kill('SIGKILL')
  const stop = () =>
    (stopping ??= (async () => {
      child?.kill()
      const force = setTimeout(killNow, KILL_AFTER_MS)
      await exited
      clearTimeout(force)
      process.off('exit', killNow)
      rmSync(dir, { recursive: true, force: true })
    })())

  try {
    const port = await freePort()
    const base = `http://127.0.0.1:${port}`
    /* Built from scratch: no DATABASE_URL, analytics key or API key from the
       developer's shell or home directory can reach the server under test. */
    const env = {
      HOME: dir,
      NODE_ENV: 'production',
      PORT: String(port),
      BETTER_AUTH_URL: base,
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
      DOOP_UPDATE_CHECK: 'false',
      ...extra(dir),
    }
    const proc = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), ENTRY], {
      cwd: dir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child = proc
    process.once('exit', killNow)

    let errors = ''
    let log = ''
    let listening = false
    let gone = false
    const keepTail = (chunk: Buffer) => {
      errors = (errors + chunk.toString()).slice(-4000)
    }
    proc.stderr.on('data', keepTail)
    proc.on('error', (error) => keepTail(Buffer.from(error.message)))
    /* only our child's own line proves that the port is its own */
    proc.stdout.on('data', (chunk: Buffer) => {
      if (listening) return
      log = (log + chunk.toString()).slice(-4000)
      listening = log.includes(`diazo server    http://localhost:${port}`)
    })
    exited = new Promise<void>((resolve) =>
      proc.once('close', () => {
        gone = true
        resolve()
      }),
    )

    const deadline = Date.now() + BOOT_TIMEOUT_MS
    while (!gone && Date.now() < deadline) {
      signal.throwIfAborted()
      if (listening) {
        const res = await fetch(`${base}/healthz`, {
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        }).catch(() => null)
        signal.throwIfAborted()
        if (res?.ok && !gone) return { base, pid: proc.pid!, dir, exited, stop }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`benchmark server did not boot:\n${errors}`)
  } catch (error) {
    await stop()
    throw error
  }
}

/** `ps` prints CPU time as [[dd-]hh:]mm:ss[.cc] depending on the platform. */
export function parseCpuTime(value: string): number {
  const [days, clock] = value.includes('-') ? value.split('-') : ['0', value]
  return clock!.split(':').reduce((total, part) => total * 60 + Number(part), 0) + Number(days) * 86_400
}

const run = promisify(execFile)
let ticksPerSecond: Promise<number> | undefined

/** Asynchronous, so sampling does not stall the load generator. Linux `ps`
 *  only counts whole seconds, hence /proc there. */
export async function readUsage(pid: number): Promise<Usage> {
  if (process.platform === 'linux') {
    ticksPerSecond ??= run('getconf', ['CLK_TCK']).then(({ stdout }) => Number(stdout))
    const [stat, status] = await Promise.all([
      readFile(`/proc/${pid}/stat`, 'utf8'),
      readFile(`/proc/${pid}/status`, 'utf8'),
    ])
    /* fields after the command name, which may itself hold spaces */
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return {
      rssBytes: Number(/VmRSS:\s+(\d+)/.exec(status)?.[1]) * 1024,
      cpuSeconds: (Number(fields[11]) + Number(fields[12])) / (await ticksPerSecond),
    }
  }
  const { stdout } = await run('ps', ['-o', 'rss=,time=', '-p', String(pid)])
  const [rss, time] = stdout.trim().split(/\s+/)
  return { rssBytes: Number(rss) * 1024, cpuSeconds: parseCpuTime(time!) }
}
