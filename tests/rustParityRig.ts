/*
 * What the Node/Rust comparisons share (ADR 0017): starting the Rust binary,
 * sending one request, and naming how two answers differ.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http'
import path from 'node:path'

export interface Answer {
  status: number
  headers: IncomingHttpHeaders
  /** one character per byte, so an image compares like text */
  body: string
}

export interface RustServer {
  child: ChildProcess
  port: number
}

/** The built binary, or undefined to skip the comparison. */
export function rustBinary(): string | undefined {
  const file = process.env.DIAZO_SERVER_BIN
  // The CI job built to compare must not pass by skipping.
  if (!file && process.env.GITHUB_JOB === 'parity') throw new Error('DIAZO_SERVER_BIN is not set')
  return file
}

/** Builds `examples/<name>.rs` and says where it is: for a comparison of
 *  something the server itself does not serve yet. */
export function rustExample(name: string): string {
  const built = execFileSync(
    'cargo',
    ['build', '--locked', '--quiet', '-p', 'diazo-server', '--example', name, '--message-format', 'json'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  for (const line of built.split('\n').filter(Boolean)) {
    const { target, executable } = JSON.parse(line) as { target?: { name: string }; executable?: string | null }
    if (target?.name === name && executable) return executable
  }
  throw new Error(`cargo built no example named ${name}`)
}

/** They describe the connection or the clock, not the answer. */
const IGNORED_HEADERS = new Set(['date', 'connection', 'keep-alive'])

export const POWERED_BY = 'Express names itself; the Rust server does not'

export function send(port: number, method: string, url: string, headers: OutgoingHttpHeaders = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let body = ''
      res.setEncoding('latin1')
      res.on('data', (chunk: string) => (body += chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
      .on('error', reject)
      .end()
  })
}

/** Sorted: `status`, `body` and `header:<name>` for each part that differs. */
export function differences(node: Answer, rust: Answer): string[] {
  const names = new Set([...Object.keys(node.headers), ...Object.keys(rust.headers)])
  const headers = [...names]
    .filter((name) => !IGNORED_HEADERS.has(name))
    .filter((name) => String(node.headers[name]) !== String(rust.headers[name]))
    .map((name) => `header:${name}`)
  return [
    ...(node.status === rust.status ? [] : ['status']),
    ...(node.body === rust.body ? [] : ['body']),
    ...headers,
  ].sort()
}

/**
 * Starts the binary on a port the system picks, and reads which one it says.
 * It gets no variable but `env`, and looks for its files under `cwd`.
 */
export function startRust(
  file: string,
  { cwd, env = {} }: { cwd?: string; env?: Record<string, string> } = {},
): Promise<RustServer> {
  const child = spawn(path.resolve(file), { cwd, env: { PORT: '0', ...env }, stdio: ['ignore', 'pipe', 'inherit'] })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`the Rust server exited with ${code}`)))
    child.stdout?.once('data', (chunk: Buffer) => {
      const port = /:(\d+)\s*$/.exec(chunk.toString())?.[1]
      if (port) resolve({ child, port: Number(port) })
      else {
        child.kill()
        reject(new Error(`unexpected first line: ${chunk.toString()}`))
      }
    })
  })
}
