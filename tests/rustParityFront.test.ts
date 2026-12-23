/*
 * The Rust server in front of Node (NODE_SERVER_URL, ADR 0017): what comes
 * through it is what Node sends. The whole suite also runs this way, with
 * DIAZO_FRONT_BIN (./harness.ts); here are the cases it does not look at.
 */
import { once } from 'node:events'
import { createServer, request, type IncomingMessage, type RequestListener, type Server as HttpServer } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { Client, startServer, until, type Server } from './harness.ts'
import { differences, rustBinary, send, startRust, type RustServer } from './rustParityRig.ts'

vi.setConfig({ testTimeout: 30_000 })

const binary = rustBinary()
const startFront = (node: number, env: Record<string, string> = {}) =>
  startRust(binary as string, { env: { NODE_SERVER_URL: `http://127.0.0.1:${node}`, ...env } })

describe.skipIf(!binary)('the app through the Rust server', () => {
  let node: Server | undefined
  let front: RustServer | undefined
  let owner: Client
  let canvasId: string

  beforeAll(async () => {
    node = await startServer()
    front = await startFront(node.port)
    owner = await new Client(node).signUp('front@example.com', 'Front')
    const canvas = (await (await owner.post('/api/canvases', { name: 'Front' })).json()) as { id: string }
    canvasId = canvas.id
  }, 90_000)

  afterAll(() => {
    front?.child.kill()
    node?.stop()
  })

  const both = async (method: string, url: string, headers = {}) => {
    const direct = await send(node!.port, method, url, headers)
    const through = await send(front!.port, method, url, headers)
    return { direct, through, differ: differences(direct, through) }
  }

  it.each([
    ['GET', '/', 200],
    ['HEAD', '/', 200],
    ['GET', '/healthz', 200],
    ['GET', '/HEALTHZ/', 200],
    ['POST', '/healthz', 404],
    ['GET', '/bg/none.webp', 404],
    ['GET', '/bg/%', 400],
    ['GET', '/a/none.png', 404],
    ['PUT', '/u/none', 410],
    ['GET', '/api/me', 401],
    ['GET', '/api//me', 401],
    ['GET', '/api/%2e%2e/me?x=%20&x', 401],
    ['OPTIONS', '/api/canvases', 401],
    ['DELETE', '/api/canvases/none', 401],
    ['GET', '/api/auth/get-session', 200],
    ['GET', '/mcp', 405],
  ])('%s %s', async (method, url, status) => {
    const { through, differ } = await both(method, url)
    expect(differ).toEqual([])
    /* `/` is the web build, which a checkout may not have */
    if (url !== '/') expect(through.status).toBe(status)
  })

  it('gives a member the same canvas, compressed or not, and the same 304', async () => {
    const cookie = owner.header()
    const url = `/api/canvases/${canvasId}`
    const plain = await both('GET', url, { cookie })
    expect(plain.differ).toEqual([])
    expect(plain.through.status).toBe(200)
    const packed = await both('GET', '/api/me', { cookie, 'accept-encoding': 'gzip' })
    expect(packed.differ).toEqual([])
    const again = await both('GET', url, { cookie, 'if-none-match': plain.direct.headers.etag })
    expect(again.differ).toEqual([])
    expect(again.through.status).toBe(304)
  })

  it('signs in with every cookie Node sets', async () => {
    const through = new Client({ ...node!, base: `http://127.0.0.1:${front!.port}`, port: front!.port })
    const res = await through.req('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { origin: node!.base },
      body: JSON.stringify({ email: 'front@example.com', password: 'password12345', rememberMe: false }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.getSetCookie().length).toBeGreaterThan(1)
    expect((await through.get(`/api/canvases/${canvasId}`)).status).toBe(200)
  })

  const joinedWith = async (port: number, cookie: string, id: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } })
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId: id, clientId: 'c', name: 'n', kind: 'user' })))
    const answer = await new Promise<string>((resolve) => {
      ws.once('message', (data) => resolve((JSON.parse(String(data)) as { type: string }).type))
      ws.once('close', (code, reason) => resolve(`${code} ${String(reason)}`))
    })
    return { answer, extensions: ws.extensions, ws }
  }

  it.each([
    ['its owner', true, true, 'init'],
    ['nobody signed in', false, true, '4401 unauthorized'],
    ['a canvas that is not there', true, false, '4404 not found'],
  ])('opens the room, or closes it with the same code: %s', async (_name, signedIn, real, expected) => {
    const cookie = signedIn ? owner.header() : ''
    for (const port of [node!.port, front!.port]) {
      const { answer, extensions, ws } = await joinedWith(port, cookie, real ? canvasId : 'none')
      ws.close()
      expect(answer).toBe(expected)
      expect(extensions).toContain('permessage-deflate')
    }
  })

  it('tells the room when someone leaves without a goodbye', async () => {
    const room = await owner.room(canvasId)
    const { ws } = await joinedWith(front!.port, owner.header(), canvasId)
    ws.terminate()
    await until(() => room.messages.some((message) => message.type === 'presence:leave'), 'the leave')
    room.close()
  })

  it('refuses a socket elsewhere as Node does', async () => {
    const statuses = [node!.port, front!.port].map(async (port) => {
      const [, res] = (await once(new WebSocket(`ws://127.0.0.1:${port}/elsewhere`), 'unexpected-response')) as [
        unknown,
        IncomingMessage,
      ]
      return res.statusCode
    })
    expect(await Promise.all(statuses)).toEqual([400, 400])
  })
})

describe.skipIf(!binary)('what the Rust server passes, as it passes', () => {
  let handle: RequestListener
  let node: HttpServer
  let front: RustServer | undefined

  beforeAll(async () => {
    node = createServer((req, res) => handle(req, res))
    await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve))
    front = await startFront((node.address() as AddressInfo).port)
  })

  afterAll(() => {
    front?.child.kill()
    node?.close()
  })

  const ask = (method: string, headers = {}) =>
    request({ host: '127.0.0.1', port: front!.port, method, path: '/', headers })

  it('each part of a stream when it is written, and the client leaving', async () => {
    let left = false
    let write = (_: string) => {}
    handle = (req, res) => {
      write = (part) => void res.write(part)
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write('one')
      req.on('close', () => (left = true))
    }
    const req = ask('GET').end()
    req.on('error', () => {})
    const [res] = (await once(req, 'response')) as [IncomingMessage]
    expect(String((await once(res, 'data'))[0])).toBe('one')
    write('two')
    expect(String((await once(res, 'data'))[0])).toBe('two')
    res.on('error', () => {})
    req.destroy()
    await until(() => left, 'Node to see it')
  })

  it('a large body both ways, whole', async () => {
    const sent = Buffer.alloc(20 * 1024 * 1024, 'diazo')
    handle = (req, res) => void req.pipe(res)
    const req = ask('POST')
    req.end(sent)
    const [res] = (await once(req, 'response')) as [IncomingMessage]
    const received = Buffer.concat((await res.toArray()) as Buffer[])
    expect(received.equals(sent)).toBe(true)
  })

  it('a body cut short as cut short', async () => {
    handle = (_req, res) => {
      res.writeHead(200, { 'content-length': '100' }).write('half')
      setTimeout(() => res.destroy(), 50)
    }
    const [res] = (await once(ask('GET').end(), 'response')) as [IncomingMessage]
    await expect(res.toArray()).rejects.toThrow('aborted')
  })

  it('a refusal sent before the end of an upload', async () => {
    /* as PUT /u/:token does past its limit (server/index.ts) */
    handle = (req, res) => {
      res.writeHead(413, { 'content-type': 'application/json' }).end('{"error":"too big"}')
      req.destroy()
    }
    const req = ask('PUT', { 'content-length': String(50 * 1024 * 1024) })
    req.on('error', () => {})
    req.write('the first bytes')
    const [res] = (await once(req, 'response')) as [IncomingMessage]
    expect(res.statusCode).toBe(413)
    req.destroy()
  })

  it('no request twice, when Node closes the connection it would reuse', async () => {
    let seen = 0
    handle = (_req, res) => {
      seen++
      res.end('ok', () => setImmediate(() => res.socket?.destroy()))
    }
    let ok = 0
    for (let attempt = 0; attempt < 100; attempt++) if ((await send(front!.port, 'GET', '/')).status === 200) ok++
    expect(ok).toBe(100)
    expect(seen).toBe(100)
  })

  it('nothing back to Rust from Node, with both settings on', async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const picked = (probe.address() as AddressInfo).port
        probe.close(() => resolve(picked))
      })
    })
    const real = await startServer({ RUST_SERVER_URL: `http://127.0.0.1:${port}` })
    const rust = await startFront(real.port, { PORT: String(port) })
    try {
      const answer = await send(port, 'GET', '/healthz')
      expect(answer.status).toBe(200)
      expect(answer.headers['x-powered-by']).toBe('Express')
    } finally {
      rust.child.kill()
      real.stop()
    }
  })

  it('one request where two lengths could hide a second', async () => {
    const seen: string[] = []
    handle = (req, res) => {
      seen.push(`${req.url} ${req.headers['content-length']}`)
      req.resume().on('end', () => res.end())
    }
    const socket = connect(front!.port, '127.0.0.1')
    socket.write(
      'POST /first HTTP/1.1\r\nHost: a\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n' +
        'GET /second HTTP/1.1\r\nHost: a\r\n\r\n',
    )
    await once(socket.resume(), 'close')
    expect(seen).toEqual(['/first undefined'])
  })
})
