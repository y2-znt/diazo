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
const OPTIONS = 'Express answers OPTIONS by itself; only GET and HEAD would be forwarded'
/* forwarding must keep this true: an Express route also matches /HEALTHZ */
const CASE = 'Express ignores case; nothing calls the route in upper case, so it must not be forwarded'

const json = { 'header:x-powered-by': POWERED_BY, 'header:etag': ETAG, 'header:content-length': RUNNER }
const found = { ...json, body: RUNNER }

const wrongMethod = {
  status: METHOD,
  body: METHOD,
  'header:x-powered-by': POWERED_BY,
  'header:allow': METHOD,
  'header:content-type': METHOD,
  'header:content-length': METHOD,
  'header:content-security-policy': METHOD,
  'header:x-content-type-options': METHOD,
}

/** What Rust answers, in full: a declared difference must not hide a wrong value. */
const OK: Answer = {
  status: 200,
  headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': '11' },
  body: '{"ok":true}',
}
const REFUSED: Answer = { status: 405, headers: { allow: 'GET,HEAD', 'content-length': '0' }, body: '' }
const MISSING: Answer = { status: 404, headers: { 'content-length': '0' }, body: '' }

const CASES: { method: string; url: string; rust: Answer; accepted: Record<string, string> }[] = [
  { method: 'GET', url: '/healthz', rust: OK, accepted: found },
  { method: 'GET', url: '/healthz?probe=1', rust: OK, accepted: found },
  { method: 'GET', url: '/healthz/', rust: OK, accepted: found },
  { method: 'HEAD', url: '/healthz', rust: { ...OK, body: '' }, accepted: json },
  {
    method: 'GET',
    url: '/HEALTHZ',
    rust: MISSING,
    accepted: {
      status: CASE,
      body: CASE,
      'header:x-powered-by': POWERED_BY,
      'header:etag': ETAG,
      'header:content-type': CASE,
      'header:content-length': CASE,
    },
  },
  { method: 'POST', url: '/healthz', rust: REFUSED, accepted: wrongMethod },
  { method: 'DELETE', url: '/healthz', rust: REFUSED, accepted: wrongMethod },
  {
    method: 'OPTIONS',
    url: '/healthz',
    rust: REFUSED,
    accepted: {
      status: OPTIONS,
      body: OPTIONS,
      'header:x-powered-by': POWERED_BY,
      'header:etag': ETAG,
      'header:content-type': OPTIONS,
      'header:content-length': OPTIONS,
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
      else {
        child.kill()
        reject(new Error(`unexpected first line: ${chunk.toString()}`))
      }
    })
  })
}

// The CI job built to compare must not pass by skipping.
if (!binary && process.env.GITHUB_JOB === 'parity') throw new Error('DIAZO_SERVER_BIN is not set')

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

  it('answers /healthz through Express when the setting points at it', async () => {
    const front = await startServer({ RUST_SERVER_URL: `http://127.0.0.1:${rust!.port}` })
    try {
      expect(await (await fetch(`${front.base}/healthz`)).text()).toBe(OK.body)
    } finally {
      front.stop()
    }
  })

  it.each(CASES)('$method $url', async ({ method, url, rust: expected, accepted }) => {
    const [fromNode, fromRust] = await Promise.all([send(node!.port, method, url), send(rust!.port, method, url)])
    expect(differences(fromNode, fromRust)).toEqual(Object.keys(accepted).sort())
    expect(differences(expected, fromRust)).toEqual([])
  })

  /* the body differs as a whole; this is the part that must not */
  it.each(CASES.filter(({ rust: expected }) => expected === OK))(
    'agrees on the body of $url apart from the runner counters',
    async ({ url }) => {
      const { runner, ...rest } = JSON.parse((await send(node!.port, 'GET', url)).body)
      expect(runner).toBeDefined()
      expect(JSON.parse(OK.body)).toEqual(rest)
    },
  )
})
