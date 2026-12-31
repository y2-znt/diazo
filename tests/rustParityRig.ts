/*
 * What the Node/Rust comparisons share (ADR 0017): starting the Rust binary,
 * sending one request, and naming how two answers differ.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { freePort } from './freePort.ts'

export interface Answer {
  status: number
  headers: IncomingHttpHeaders
  /** one character per byte, so an image compares like text */
  body: string
}

export interface RustServer {
  child: ChildProcess
  port: number
  /** what it wrote to its log so far */
  log(): string
}

/** The built binary, or undefined to skip the comparison. */
export function rustBinary(): string | undefined {
  const file = process.env.DIAZO_SERVER_BIN
  // The CI job built to compare must not pass by skipping.
  if (!file && process.env.GITHUB_JOB === 'parity') throw new Error('DIAZO_SERVER_BIN is not set')
  return file
}

/** They describe the connection or the clock, not the answer. */
const IGNORED_HEADERS = new Set(['date', 'connection', 'keep-alive'])

export const POWERED_BY = 'Express names itself; the Rust server does not'

/** Which of the two wrote this answer, Rust in front or not. */
export const writtenBy = ({ headers }: Answer) => (headers['x-powered-by'] ? 'node' : 'rust')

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
 * Starts the binary on a free port, and waits until it says it is there.
 * It gets no variable but `env`, and looks for its files under `cwd`.
 */
export async function startRust(
  file: string,
  { cwd, env = {} }: { cwd?: string; env?: Record<string, string> } = {},
): Promise<RustServer> {
  const child = spawn(path.resolve(file), {
    cwd,
    env: { PORT: String(await freePort()), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stderr.on('data', (chunk: Buffer) => {
    log += chunk.toString()
    process.stderr.write(chunk)
  })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`the Rust server exited with ${code}`)))
    child.stdout.once('data', (chunk: Buffer) => {
      const port = /:(\d+)(?:, database left to node)?\s*$/.exec(chunk.toString())?.[1]
      if (port) resolve({ child, port: Number(port), log: () => log })
      else {
        child.kill()
        reject(new Error(`unexpected first line: ${chunk.toString()}`))
      }
    })
  })
}

/** Between Rust in front and Node. */
export interface Middle {
  url: string
  /** what Rust asks for itself, not what it passes on */
  asked: string[]
  /** the URLs whose answer has gone on whole */
  answered: string[]
  /** answers with this in Node's place to what Rust asks for itself, */
  failsWith?: number
  /** and with this to what Rust leaves to Node */
  standsInWith?: number
  /** ms before an answer goes on */
  delay: number
  /** answers to these URLs wait until their release resolves */
  holds: { match: RegExp; release: Promise<void> }[]
  close(): void
}

export async function startMiddle(nodePort: () => number): Promise<Middle> {
  const server = createServer((req, res) => {
    const forRust = req.url!.startsWith('/internal/')
    if (forRust) middle.asked.push(req.url!)
    const instead = forRust ? middle.failsWith : middle.standsInWith
    if (instead) return void res.writeHead(instead).end()
    const { host: _host, ...headers } = req.headers
    const url = req.url!
    const passed = request(
      { host: '127.0.0.1', port: nodePort(), method: req.method, path: url, headers },
      (answer) => {
        const held = middle.holds.filter((hold) => hold.match.test(url)).map((hold) => hold.release)
        void Promise.all(held).then(() =>
          setTimeout(() => {
            res.writeHead(answer.statusCode!, answer.headers)
            answer.pipe(res)
            res.once('finish', () => middle.answered.push(url))
          }, middle.delay),
        )
      },
    )
    passed.on('error', () => res.destroy())
    req.pipe(passed)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const middle: Middle = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked: [],
    answered: [],
    delay: 0,
    holds: [],
    close: () => server.close(),
  }
  return middle
}
