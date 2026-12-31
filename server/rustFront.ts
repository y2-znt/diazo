/*
 * Starts the Rust server in front of this one (ADR 0017). Off unless
 * RUST_SERVER_BIN is set. Rust then holds the public port, and Node listens
 * where only this machine can reach it. Whenever Rust is not there, Node holds
 * the public port itself, and tries Rust again later.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server as HttpServer } from 'node:http'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** From its start to the line that says it listens. Nobody answers meanwhile. */
const START_TIMEOUT_MS = 3_000
const FIRST_WAIT_MS = 1_000
const LONGEST_WAIT_MS = 60_000

/** Rust gives open requests 5 s to finish (crates/diazo-server/src/main.rs). */
export const RUST_DRAIN_MS = 6_000

interface Front {
  bin: string
  port: number
  /** all it is given: it does not see the other secrets of this process */
  env: Record<string, string | undefined>
  /** CANVAS_OWNER=rust: if Rust stops, Node keeps the port and never restarts it. */
  ownerMode?: boolean
}

let rust: ChildProcess | undefined
/** Holds the public port while Rust is not there. */
let direct: Server | undefined
let stopping = false
let inFront = false
let leavesDatabase = false

/** Whether Rust holds the public port now: what Node hears came through it. */
export const rustIsInFront = () => inFront

/** Whether Rust said, the last time it listened, that it opens no database. */
export const rustLeavesDatabase = () => leavesDatabase

/** Where Node notes the changes of a canvas when no file is named. */
export function temporaryVersionsFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'diazo-'))
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'canvas-versions')
}

/** `ready` runs once, when somebody answers on the public port. */
export function listenBehindRust(server: HttpServer, front: Front, ready: () => void): void {
  process.once('exit', () => rust?.kill('SIGKILL'))
  server.listen(0, '127.0.0.1', () => void keepRustInFront(server, front, ready))
}

/** Rust finishes the requests it has, and nobody holds the public port any more. */
export async function stopRust(): Promise<void> {
  stopping = true
  direct?.close()
  if (!rust) return
  const gone = exited(rust)
  rust.kill('SIGTERM')
  await gone
}

async function keepRustInFront(
  server: HttpServer,
  { bin, port, env, ownerMode }: Front,
  ready: () => void,
): Promise<void> {
  const node = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  let wait = FIRST_WAIT_MS
  let announce = () => {
    announce = () => {}
    ready()
  }
  while (!stopping) {
    const since = Date.now()
    const { started, reason } = await runRust(bin, { ...env, PORT: String(port), NODE_SERVER_URL: node }, () => {
      inFront = true
      console.log('⟡ rust server       in front of node')
      announce()
    })
    inFront = false
    if (stopping) return

    direct = await listenDirectly(server, port)
    if (stopping) return void direct.close()
    announce()
    /* Owner mode: Rust died while owning the canvases. Node keeps the public
       port and answers 503 on every owned route; it must not start Rust again. */
    if (ownerMode) {
      console.error(
        `[rust] ${started ? 'stopped' : 'did not start'} (${reason}): node holds the port, canvas routes answer 503 until restart`,
      )
      return
    }
    if (Date.now() - since > LONGEST_WAIT_MS) wait = FIRST_WAIT_MS
    console.error(`[rust] ${started ? 'stopped' : 'did not start'} (${reason}): node answers, next try in ${wait} ms`)
    await sleep(wait)
    wait = Math.min(wait * 2, LONGEST_WAIT_MS)
    // The connections it has already accepted go on.
    if (!stopping) direct.close()
  }
}

/** Until it ends. `inFront` is called once it listens. */
async function runRust(bin: string, env: Front['env'], inFront: () => void) {
  let child: ChildProcess
  try {
    child = spawn(bin, { env, stdio: ['ignore', 'pipe', 'inherit'] })
  } catch (error) {
    // Only some failures are events: a path that ends with a slash, or a file
    // still being copied, are thrown.
    return { started: false, reason: (error as Error).message }
  }
  rust = child
  const gone = exited(child)
  const started = await says(child, 'diazo-server http')
  if (started) inFront()
  const reason = await gone
  rust = undefined
  return { started, reason }
}

/** The same HTTP server on a second port. One already taken stops the process,
 *  as it does without Rust. */
function listenDirectly(server: HttpServer, port: number): Promise<Server> {
  const listener = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => server.emit('connection', socket))
  return new Promise((resolve) => listener.listen(port, () => resolve(listener)))
}

/** Why it ended, or never began. */
const exited = (child: ChildProcess) =>
  new Promise<string>((resolve) => {
    child.once('error', (error) => resolve(error.message))
    child.once('exit', (code, signal) => resolve(signal ?? `exit code ${code}`))
  })

/** Whether its first line starts with these words. If not, it is killed. */
function says(child: ChildProcess, words: string): Promise<boolean> {
  return new Promise((resolve) => {
    const answer = (found: boolean) => {
      clearTimeout(timer)
      child.stdout?.resume()
      if (!found) child.kill('SIGKILL')
      resolve(found)
    }
    const timer = setTimeout(() => answer(false), START_TIMEOUT_MS)
    child.stdout?.once('data', (chunk: Buffer) => {
      const line = chunk.toString()
      const listens = line.startsWith(words)
      if (listens) leavesDatabase = line.includes('database left to node')
      answer(listens)
    })
    child.once('error', () => answer(false))
    child.once('exit', () => answer(false))
  })
}
