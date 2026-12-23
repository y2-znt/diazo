/*
 * Node starting the Rust server in front of itself (RUST_SERVER_BIN, ADR 0017):
 * one setting is enough, the instance answers without Rust, and a stop loses
 * nothing.
 *
 * What needs Rust is skipped without the built binary in DIAZO_SERVER_BIN.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { Client, startServer, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'

vi.setConfig({ testTimeout: 60_000 })

const binary = rustBinary()
const dir = mkdtempSync(path.join(tmpdir(), 'diazo-start-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function until(what: string, done: () => unknown): Promise<void> {
  const end = Date.now() + 20_000
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`still waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Notes each start in a file, refuses while `broken` exists, then runs Rust. */
function launcher(name: string) {
  const file = path.join(dir, name)
  const pids = `${file}.pids`
  const broken = `${file}.broken`
  const run = binary ? `exec '${path.resolve(binary)}'` : 'exit 1'
  writeFileSync(file, `#!/bin/sh\necho $$ >> '${pids}'\n[ -e '${broken}' ] && exit 1\n${run}\n`)
  chmodSync(file, 0o755)
  return {
    file,
    pids: () => (existsSync(pids) ? readFileSync(pids, 'utf8').trim().split('\n').map(Number) : []),
    breaks: () => writeFileSync(broken, ''),
    works: () => rmSync(broken),
  }
}

/** Node offers to keep the connection, and Rust drops that offer on its way.
 *  A new connection each time: one that is kept stays with who accepted it. */
function answeredBy(port: number): Promise<'node' | 'rust' | 'nobody'> {
  return new Promise((resolve) => {
    request({ port, path: '/healthz', agent: false, headers: { Connection: 'keep-alive' } }, (response) => {
      response.resume()
      resolve(response.headers['keep-alive'] ? 'node' : 'rust')
    })
      .on('error', () => resolve('nobody'))
      .end()
  })
}

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

describe('when Rust does not start', () => {
  it('answers without the file', async () => {
    const server = await startServer({ RUST_SERVER_BIN: path.join(dir, 'nowhere') })
    try {
      expect(await answeredBy(server.port)).toBe('node')
    } finally {
      server.stop()
    }
  })

  it('answers while it tries again', async () => {
    const rust = launcher('fails')
    rust.breaks()
    const server = await startServer({ RUST_SERVER_BIN: rust.file })
    try {
      const owner = await new Client(server).signUp('alone@example.com', 'Alone')
      expect((await owner.post('/api/canvases', { name: 'Alone' })).status).toBe(200)
      await until('a second try', () => rust.pids().length > 1)
      await until('Node', async () => (await answeredBy(server.port)) === 'node')
    } finally {
      server.stop()
    }
  })

  it('stops when the port is taken, as without Rust', async () => {
    const taken = createServer().listen(0)
    await new Promise((resolve) => taken.once('listening', resolve))
    const PORT = String((taken.address() as AddressInfo).port)
    try {
      await expect(startServer({ PORT, RUST_SERVER_BIN: path.join(dir, 'nowhere') })).rejects.toThrow('did not bind')
    } finally {
      taken.close()
    }
  })
})

describe.skipIf(!binary)('with Rust in front', () => {
  const rust = launcher('front')
  let server: Server
  let owner: Client
  let canvasId: string
  let frameId: string

  const frames = async () =>
    ((await (await owner.req(`/api/canvases/${canvasId}`)).json()) as { frames: { html: string }[] }).frames

  const enter = async () => {
    const ws = new WebSocket(`${server.base.replace('http', 'ws')}/ws`, { headers: { Cookie: owner.header() } })
    const room = { ws, heard: [] as string[], closed: false }
    ws.on('message', (data) => room.heard.push(String(data)))
    ws.on('error', () => {})
    ws.on('close', () => (room.closed = true))
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId, clientId: 'visitor' })))
    await until('the room', () => room.heard.length)
    return room
  }

  const rename = async (name: string) =>
    expect((await owner.patch(`/api/frames/${frameId}`, { name })).status).toBe(200)

  beforeAll(async () => {
    server = await startServer({ RUST_SERVER_BIN: rust.file })
    owner = await new Client(server).signUp('start@example.com', 'Start')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Start' })).json()) as { id: string }).id
    const added = await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Hero', html: '<p>one</p>' })
    frameId = ((await added.json()) as { id: string }).id
  }, 90_000)

  afterAll(() => server?.stop())

  it('needs one setting', async () => {
    expect(await answeredBy(server.port)).toBe('rust')
    const room = await enter()
    await rename('Through Rust')
    await until('the edit', () => room.heard.some((text) => text.includes('Through Rust')))
    room.ws.close()
  })

  it('goes on without Rust, then takes it back', async () => {
    const before = await enter()
    rust.breaks()
    process.kill(rust.pids().at(-1)!, 'SIGKILL')
    await until('Node', async () => (await answeredBy(server.port)) === 'node')
    await until('the end of the room', () => before.closed)

    const during = await enter()
    await rename('Without Rust')
    await until('the edit', () => during.heard.some((text) => text.includes('Without Rust')))

    rust.works()
    await until('Rust', async () => (await answeredBy(server.port)) === 'rust')
    const after = await enter()
    await rename('Rust again')
    for (const room of [during, after])
      await until('the edit', () => room.heard.some((text) => text.includes('Rust again')))
    expect(during.closed).toBe(false)
    during.ws.close()
    after.ws.close()
  })

  it('finishes a request before it stops, and keeps what it wrote', async () => {
    const body = JSON.stringify({ html: '<p>the last word</p>' })
    const headers = { Cookie: owner.header(), 'Content-Type': 'application/json', 'Content-Length': body.length }
    const url = `/api/frames/${frameId}`
    const last = request({ port: server.port, method: 'PATCH', path: url, headers })
    const answered = new Promise<number | undefined>((resolve, reject) => {
      last.on('response', (response) => resolve(response.resume().statusCode))
      last.on('error', reject)
    })
    last.write(body.slice(0, 10))
    await until('its first half', () => last.socket && !last.socket.connecting && !last.socket.writableLength)
    await new Promise((resolve) => setTimeout(resolve, 200))

    server.stop({ keepData: true })
    await until('a closed door', async () => (await answeredBy(server.port)) === 'nobody')
    last.end(body.slice(10))
    expect(await answered).toBe(200)
    await server.stopped
    expect(rust.pids().filter(isAlive)).toEqual([])

    server = await startServer({ RUST_SERVER_BIN: rust.file }, server.dataDir)
    const [frame] = await frames()
    expect(frame?.html).toContain('the last word')
  })
})
