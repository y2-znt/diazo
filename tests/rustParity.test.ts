/*
 * Sends the same requests to the Node server and to the Rust one, and compares
 * status, headers and body (ADR 0017). Every difference is declared below with
 * its reason: an undeclared one fails, and so does one that no longer exists.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { request, type IncomingHttpHeaders } from 'node:http'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startServer, type Server } from './harness.ts'

const binary = process.env.DIAZO_SERVER_BIN

interface Answer {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

/** They describe the connection or the clock, not the answer. */
const IGNORED_HEADERS = new Set(['date', 'connection', 'keep-alive'])

const POWERED_BY = 'Express names itself; the Rust server does not'
const ETAG = 'Express tags the body; nothing revalidates a health check'
const RUNNER = 'the runner counters belong to the Node process that runs the agent'
const METHOD = 'Express has no 405: only GET and HEAD would be forwarded'
const CASE = 'Express ignores case; nothing calls the route in upper case'

const json = { 'header:x-powered-by': POWERED_BY, 'header:etag': ETAG, 'header:content-length': RUNNER }
const found = { ...json, body: RUNNER }

const wrongMethod = {
  status: METHOD,
  body: METHOD,
  'header:x-powered-by': METHOD,
  'header:allow': METHOD,
  'header:content-type': METHOD,
  'header:content-length': METHOD,
  'header:content-security-policy': METHOD,
  'header:x-content-type-options': METHOD,
}

const CASES: { method: string; url: string; accepted: Record<string, string> }[] = [
  { method: 'GET', url: '/healthz', accepted: found },
  { method: 'GET', url: '/healthz?probe=1', accepted: found },
  { method: 'GET', url: '/healthz/', accepted: found },
  { method: 'HEAD', url: '/healthz', accepted: json },
  {
    method: 'GET',
    url: '/HEALTHZ',
    accepted: {
      status: CASE,
      body: CASE,
      'header:x-powered-by': CASE,
      'header:etag': CASE,
      'header:content-type': CASE,
      'header:content-length': CASE,
    },
  },
  { method: 'POST', url: '/healthz', accepted: wrongMethod },
  { method: 'DELETE', url: '/healthz', accepted: wrongMethod },
  {
    method: 'OPTIONS',
    url: '/healthz',
    accepted: {
      status: METHOD,
      body: METHOD,
      'header:x-powered-by': METHOD,
      'header:etag': METHOD,
      'header:content-type': METHOD,
      'header:content-length': METHOD,
    },
  },
]

function send(port: number, method: string, url: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, method, path: url }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => (body += chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
      .on('error', reject)
      .end()
  })
}

function differences(node: Answer, rust: Answer): string[] {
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

/** Starts the binary on a port the system picks, and reads which one it says. */
function startRust(file: string): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(path.resolve(file), { env: { PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`the Rust server exited with ${code}`)))
    child.stdout?.once('data', (chunk: Buffer) => {
      const port = /:(\d+)\s*$/.exec(chunk.toString())?.[1]
      if (port) resolve({ child, port: Number(port) })
      else reject(new Error(`unexpected first line: ${chunk.toString()}`))
    })
  })
}

describe.skipIf(!binary)('Node and Rust answer the same', () => {
  let node: Server | undefined
  let rust: { child: ChildProcess; port: number } | undefined

  beforeAll(async () => {
    node = await startServer()
    rust = await startRust(binary as string)
  }, 90_000)

  afterAll(() => {
    rust?.child.kill()
    node?.stop()
  })

  it.each(CASES)('$method $url', async ({ method, url, accepted }) => {
    const [fromNode, fromRust] = await Promise.all([send(node!.port, method, url), send(rust!.port, method, url)])
    expect(differences(fromNode, fromRust)).toEqual(Object.keys(accepted).sort())
  })

  /* the body differs as a whole; this is the part that must not */
  it('agrees on the health body apart from the runner counters', async () => {
    const { runner, ...rest } = JSON.parse((await send(node!.port, 'GET', '/healthz')).body)
    expect(runner).toBeDefined()
    expect(JSON.parse((await send(rust!.port, 'GET', '/healthz')).body)).toEqual(rest)
  })
})
