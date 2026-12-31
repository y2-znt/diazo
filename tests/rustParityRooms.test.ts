/*
 * The rooms held by the Rust server (CANVAS_VERSIONS_FILE, ADR 0017): whoever
 * comes through it hears what the others hear, and is refused and cut alike.
 * The tests of the rooms themselves also run this way, with DIAZO_FRONT_BIN
 * (./harness.ts).
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket, { type ClientOptions } from 'ws'
import { Client, startServer, until, type RoomMessage, type Server } from './harness.ts'
import { rustBinary, startRust, type RustServer } from './rustParityRig.ts'

vi.setConfig({ testTimeout: 60_000 })

const binary = rustBinary()

/** Between Rust and Node, to see what is asked and to cut it. */
class Wire {
  readonly asked: string[] = []
  /** bytes Node sent over the links */
  told = 0
  refusesLinks = false
  private readonly links = new Set<Socket>()
  private readonly server = createServer((rust) => {
    const node = connect(this.nodePort, '127.0.0.1')
    let isLink = false
    rust.on('data', (chunk: Buffer) => {
      const url = /^GET (\S+)/.exec(chunk.toString('latin1', 0, 200))?.[1]
      if (url && !isLink) {
        this.asked.push(url)
        isLink = url === '/internal/rooms'
        if (isLink) this.links.add(rust)
        if (isLink && this.refusesLinks) return void rust.destroy()
      }
      node.write(chunk)
    })
    node.on('data', (chunk: Buffer) => {
      if (isLink) this.told += chunk.length
      rust.write(chunk)
    })
    rust.on('error', () => {}).on('close', () => (this.links.delete(rust), node.destroy()))
    node.on('error', () => {}).on('close', () => rust.destroy())
  })

  constructor(private readonly nodePort: number) {}

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    return (this.server.address() as AddressInfo).port
  }

  cut() {
    for (const link of this.links) link.destroy()
  }

  count = (url: string) => this.asked.filter((asked) => asked === url).length

  close() {
    this.cut()
    this.server.close()
  }
}

/** A frame as a browser sends it. */
function frame(
  first: number,
  data: string | Buffer = '',
  { masked = true, size = undefined as number | undefined } = {},
) {
  const body = Buffer.from(data)
  const length = size ?? body.length
  const head = [first]
  const bit = masked ? 0x80 : 0
  if (length < 126) head.push(bit | length)
  else if (length < 65_536) head.push(bit | 126, length >> 8, length & 0xff)
  else head.push(bit | 127, 0, 0, 0, 0, ...[24, 16, 8, 0].map((shift) => (length >>> shift) & 0xff))
  if (!masked) return Buffer.concat([Buffer.from(head), body])
  const mask = randomBytes(4)
  return Buffer.concat([Buffer.from(head), mask, body.map((byte, i) => byte ^ mask[i % 4]!)])
}

const packed = (text: string | Buffer) => deflateRawSync(text, { finishFlush: 2 }).subarray(0, -4)
const goodbye = (code: number, reason: string | Buffer = '') =>
  Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(reason)])

const FIN = 0x80
const PACKED = 0x40
const [CONTINUED, TEXT, BINARY, CLOSE, PING, PONG] = [0, 1, 2, 8, 9, 10] as const

/** how Node ends a visit nobody is signed in for, as hex */
const UNAUTHORIZED = frame(FIN | CLOSE, goodbye(4401, 'unauthorized'), { masked: false }).toString('hex')

const HANDSHAKE = {
  Host: 'localhost',
  Connection: 'Upgrade',
  Upgrade: 'websocket',
  'Sec-WebSocket-Version': '13',
  'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'Sec-WebSocket-Extensions': 'permessage-deflate; client_max_window_bits',
}

/** Sends `bytes` after a handshake, and returns all that comes back until the
 *  server closes: the head of the answer, then the rest as hex. */
function talk(port: number, bytes: Buffer, headers: Record<string, string> = HANDSHAKE, url = '/ws') {
  return new Promise<{ head: string[]; frames: string }>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`)
    socket.write(`GET ${url} HTTP/1.1\r\n${lines.join('')}\r\n`)
    let answer = Buffer.alloc(0)
    let sent = false
    const end = () => {
      clearTimeout(timer)
      const at = answer.indexOf('\r\n\r\n')
      const head = answer.toString('latin1', 0, at).toLowerCase().split('\r\n')
      const [status = '', ...rest] = head
      resolve({
        head: [status, ...rest.filter((line) => !/^(date|via|content-length|connection):/.test(line)).sort()],
        frames: answer.toString('hex', at + 4),
      })
      socket.destroy()
    }
    const timer = setTimeout(() => reject(new Error(`still open after ${answer.toString('hex')}`)), 5_000)
    socket.on('data', (chunk) => {
      answer = Buffer.concat([answer, chunk])
      if (answer.toString('hex').endsWith(UNAUTHORIZED)) socket.write(frame(FIN | CLOSE, goodbye(4401)))
      if (sent || !answer.includes('\r\n\r\n')) return
      sent = true
      if (answer.toString('latin1', 9, 12) === '101') socket.write(bytes)
      else end()
    })
    socket.on('error', reject)
    socket.on('end', end)
  })
}

interface Visit {
  ws: WebSocket
  texts: string[]
  messages: RoomMessage[]
  closed?: number
  init: string
}

describe.skipIf(!binary)('the rooms on the Rust server', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'diazo-rooms-'))
  const versions = path.join(dir, 'versions')
  let node: Server
  let wire: Wire
  let rust: RustServer
  let owner: Client
  let canvasId: string
  let frameId: string

  const linked = (count: number) => until(() => wire.count('/internal/rooms') >= count, 'the link')

  /** Comes in by one of the two servers, and says so when it was not that one. */
  async function visit(
    port: number,
    {
      id = canvasId,
      as,
      options,
      ...join
    }: { id?: string; as?: Client; options?: ClientOptions } & Record<string, unknown> = {},
  ): Promise<Visit> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      ...options,
      headers: as ? { Cookie: as.header() } : {},
    })
    const visitor: Visit = { ws, texts: [], messages: [], init: '' }
    ws.on('message', (data) => {
      visitor.texts.push(String(data))
      visitor.messages.push(JSON.parse(String(data)) as RoomMessage)
    })
    ws.on('error', () => {})
    ws.on('close', (code) => (visitor.closed = code))
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId: id, clientId: 'visitor', ...join })))
    await until(() => visitor.texts.length || visitor.closed, 'an answer')
    visitor.init = visitor.texts[0] ?? ''
    return visitor
  }

  const heard = (visitor: Visit, type: string) => visitor.messages.filter((message) => message.type === type)

  beforeAll(async () => {
    node = await startServer({ CANVAS_VERSIONS_FILE: versions })
    wire = new Wire(node.port)
    rust = await startRust(binary as string, {
      env: { NODE_SERVER_URL: `http://127.0.0.1:${await wire.listen()}`, CANVAS_VERSIONS_FILE: versions },
    })
    await linked(1)
    owner = await new Client(node).signUp('rooms@example.com', 'Zoë 🦇')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Rooms' })).json()) as { id: string }).id
    const html = `<p>${'é✓ long enough to be packed '.repeat(4_000)}</p>`
    const added = await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Hero', html })
    frameId = ((await added.json()) as { id: string }).id
    expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })).status).toBe(200)
  }, 90_000)

  afterAll(() => {
    rust?.child.kill()
    wire?.close()
    node?.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  const both = async (bytes: Buffer, headers?: Record<string, string>, url?: string) => {
    const [direct, through] = await Promise.all([
      talk(node.port, bytes, headers, url),
      talk(rust.port, bytes, headers, url),
    ])
    return { direct, through }
  }

  /** Refused with 4401 once it is understood: nobody is signed in. */
  const join = JSON.stringify({ type: 'join', canvasId: 'none', clientId: 'é' })
  const long = JSON.stringify({ type: 'join', canvasId: 'none', clientId: 'x'.repeat(70_000) })

  it.each<[string, Buffer[], string]>([
    ['a text', [frame(FIN | TEXT, join)], '1131'],
    ['a long text', [frame(FIN | TEXT, long)], '1131'],
    ['a packed text', [frame(FIN | PACKED | TEXT, packed(join))], '1131'],
    ['a packed text with its last block', [frame(FIN | PACKED | TEXT, deflateRawSync(join))], '1131'],
    ['a binary message', [frame(FIN | BINARY, join)], '1131'],
    [
      'a message in parts, with a ping between',
      [
        frame(PACKED | TEXT, packed(join).subarray(0, 9)),
        frame(FIN | PING, 'here'),
        frame(CONTINUED),
        frame(FIN | CONTINUED, packed(join).subarray(9)),
      ],
      '1131',
    ],
    [
      'pings and pongs',
      [frame(FIN | PONG), frame(FIN | PING), frame(FIN | PING, 'a'.repeat(125)), frame(FIN | CLOSE)],
      '',
    ],
    [
      'what is not JSON',
      [frame(FIN | TEXT, '{'), frame(FIN | TEXT), frame(FIN | TEXT, 'null'), frame(FIN | CLOSE)],
      '',
    ],
    ['a goodbye', [frame(FIN | CLOSE, goodbye(1000, 'é'))], '03e8'],
    ['a goodbye of an app', [frame(FIN | CLOSE, goodbye(4999))], '1387'],
    ['a goodbye with a code never sent', [frame(FIN | CLOSE, goodbye(1005))], '03ea'],
    ['a goodbye with a code nobody has', [frame(FIN | CLOSE, goodbye(2999))], '03ea'],
    ['half a code', [frame(FIN | CLOSE, 'a')], '03ea'],
    ['a goodbye that is not text', [frame(FIN | CLOSE, goodbye(1000, Buffer.from([0xff])))], '03ef'],
    ['a goodbye too long', [frame(FIN | CLOSE, goodbye(1000, 'a'.repeat(124)))], '03ea'],
    ['no mask', [frame(FIN | TEXT, join, { masked: false })], '03ea'],
    ['a reserved bit', [frame(FIN | 0x20 | TEXT, join)], '03ea'],
    ['a kind nobody knows', [frame(FIN | 3, join)], '03ea'],
    ['a control kind nobody knows', [frame(FIN | 11)], '03ea'],
    ['a ping in parts', [frame(PING, 'a')], '03ea'],
    ['a packed ping', [frame(FIN | PACKED | PING, 'a')], '03ea'],
    ['a ping too long', [frame(FIN | PING, 'a'.repeat(126))], '03ea'],
    ['the end of nothing', [frame(FIN | CONTINUED, join)], '03ea'],
    ['a message inside another', [frame(TEXT, '{'), frame(FIN | TEXT, join)], '03ea'],
    ['a packed continuation', [frame(TEXT, '{'), frame(FIN | PACKED | CONTINUED, '}')], '03ea'],
    ['a text that is not UTF-8', [frame(FIN | TEXT, Buffer.from([0x22, 0xc3, 0x22]))], '03ef'],
    ['a packed text that is not UTF-8', [frame(FIN | PACKED | TEXT, packed(Buffer.from([0xff])))], '03ef'],
    ['a packed text that is not packed', [frame(FIN | PACKED | TEXT, 'not packed')], '03ef'],
    ['more than anybody may send', [frame(FIN | TEXT, '', { size: 2 ** 31 })], '03f1'],
  ])('answers %s as Node does', async (_, frames, code) => {
    const passed = wire.count('/ws')
    const { direct, through } = await both(Buffer.concat(frames))
    expect(through).toEqual(direct)
    expect(through.head[0]).toBe('http/1.1 101 switching protocols')
    expect(through.frames).toMatch(new RegExp(`88[0-7].${code}.*$`))
    expect(wire.count('/ws'), 'passed on to Node').toBe(passed)
  })

  it('takes the same browsers, packing or not, and leaves the rest to Node', async () => {
    const { 'Sec-WebSocket-Extensions': offer, ...plain } = HANDSHAKE
    const bytes = frame(FIN | TEXT, join)
    const packing = (value: string) => ({ ...plain, 'Sec-WebSocket-Extensions': value })
    const cases: [Record<string, string>, boolean, string?][] = [
      [plain, true],
      [plain, true, '/ws?x=1'],
      [packing(`${offer}, permessage-deflate`), true],
      [packing('permessage-deflate; server_max_window_bits=10'), false],
      [packing('something-else'), false],
      [{ ...HANDSHAKE, 'Sec-WebSocket-Protocol': 'chat' }, false],
      [{ ...HANDSHAKE, 'Sec-WebSocket-Version': '12' }, false],
      [{ ...HANDSHAKE, 'Sec-WebSocket-Key': 'short' }, false],
      [HANDSHAKE, false, '/ws/'],
      [HANDSHAKE, false, '/none'],
    ]
    for (const [headers, here, url] of cases) {
      const before = wire.asked.length
      const { direct, through } = await both(bytes, headers, url)
      expect(through, JSON.stringify([headers, url])).toEqual(direct)
      expect(wire.asked.length - before, JSON.stringify([headers, url])).toBe(here ? 0 : 1)
    }
    const unpacked = await both(frame(FIN | PACKED | TEXT, packed(join)), plain)
    expect(unpacked.through).toEqual(unpacked.direct)
    expect(unpacked.through.frames).toBe('880203ea')
  })

  it('answers random frames as Node does', async () => {
    const pick = <T>(from: readonly T[]) => from[Math.floor(Math.random() * from.length)]!
    const contents = [
      '[{}]',
      '{',
      '',
      'é',
      Buffer.from([0xc3]),
      packed('[1, 2]'),
      packed('{}'),
      goodbye(1000),
      goodbye(1004),
    ]
    const compare = async () => {
      const frames = Array.from({ length: 1 + Math.floor(Math.random() * 6) }, () =>
        frame(
          pick([FIN, FIN, FIN | PACKED, 0, PACKED, FIN | 0x10]) |
            pick([TEXT, TEXT, BINARY, CONTINUED, CONTINUED, PING, PONG, CLOSE]),
          pick(contents),
          { masked: Math.random() > 0.05 },
        ),
      )
      const bytes = Buffer.concat([...frames, frame(FIN | CLOSE)])
      const { direct, through } = await both(bytes)
      const [, before, refusal] = /^(.*)8802(03ea|03ef)$/.exec(direct.frames) ?? []
      const inParts = frames.some((one) => (one[0]! & (FIN | PACKED)) === PACKED)
      /* Node unpacks a message part by part and may refuse it early. Rust
         unpacks it whole, so it can answer what follows in the meantime. */
      if (refusal && inParts) {
        expect(through.frames.startsWith(before!), bytes.toString('hex')).toBe(true)
        expect(through.frames, bytes.toString('hex')).toMatch(/88(00|02.{4})$/)
      } else expect(through.frames, bytes.toString('hex')).toBe(direct.frames)
    }
    for (let round = 0; round < 40; round++) await Promise.all(Array.from({ length: 10 }, compare))
  })

  it('opens a canvas with the very text Node sends', async () => {
    for (const as of [owner, undefined]) {
      for (const deferHtml of [true, false]) {
        const direct = await visit(node.port, { as, deferHtml })
        direct.ws.close()
        await until(() => direct.closed, 'the first to leave')
        for (const options of [{}, { perMessageDeflate: false }]) {
          const through = await visit(rust.port, { as, deferHtml, options })
          expect(through.init === direct.init, `${!!as} ${deferHtml}`).toBe(true)
          expect(through.init.length).toBeGreaterThan(100_000)
          through.ws.close()
          await until(() => through.closed, 'the second to leave')
        }
      }
    }
  })

  it('shows a guest none of what a member opened just before', async () => {
    const id = ((await (await owner.post('/api/canvases', { name: 'Shared' })).json()) as { id: string }).id
    const viewer = await new Client(node).signUp('viewer@example.com', 'Viewer')
    await new Client(node).signUp('invited@example.com', 'Invited')
    const url = `/api/canvases/${id}`
    const frame = (await (await owner.post(`${url}/frames`, { name: 'F', html: '<p>f</p>' })).json()) as { id: string }
    for (const change of [
      owner.patch(url, { linkAccess: 'view' }),
      owner.put(`${url}/guidelines/tone`, { markdown: '# tone' }),
      owner.put(`${url}/skills/review`, { description: 'how to review', markdown: '# review' }),
      owner.post(`${url}/references`, { frameId: frame.id }),
      owner.post(`${url}/members`, { email: 'invited@example.com' }),
    ])
      expect((await change).status).toBe(200)
    const hidden = ['guidelines', 'skills', 'references', 'memberIds']
    /* the same role on the same page: only who they are tells them apart */
    for (const as of [viewer, undefined, viewer]) {
      const visitor = await visit(rust.port, { id, as })
      const { canvas } = visitor.messages[0] as unknown as { canvas: Record<string, unknown> }
      expect(canvas.role).toBe('view')
      expect(hidden.filter((name) => name in canvas)).toEqual(as ? hidden : [])
      visitor.ws.close()
    }
  })

  it('has Node write a canvas once until it changes', async () => {
    const id = ((await (await owner.post('/api/canvases', { name: 'Kept' })).json()) as { id: string }).id
    const html = randomBytes(150_000).toString('hex')
    const added = await owner.post(`/api/canvases/${id}/frames`, { name: 'Big', html })
    const big = ((await added.json()) as { id: string }).id
    const cost = async () => {
      const before = wire.told
      const visitor = await visit(rust.port, { id, as: owner })
      expect(visitor.init).toContain(html)
      visitor.ws.close()
      return { told: wire.told - before, name: /"name":"(Big\d?)"/.exec(visitor.init)?.[1] }
    }
    expect((await cost()).told).toBeGreaterThan(html.length)
    expect((await cost()).told).toBeLessThan(20_000)
    expect((await owner.patch(`/api/frames/${big}`, { name: 'Big2' })).status).toBe(200)
    const changed = await cost()
    expect(changed.told).toBeGreaterThan(html.length)
    expect(changed.name).toBe('Big2')
  })

  it('tells everyone the same, in the same order, wherever they came in', async () => {
    const direct = await visit(node.port, { as: owner, clientId: 'direct' })
    const through = await visit(rust.port, { as: owner, clientId: 'through' })
    const plain = await visit(rust.port, {
      as: owner,
      clientId: 'plain',
      options: { perMessageDeflate: false },
    })
    const people = [direct, through, plain]
    const guests = [await visit(node.port, { clientId: 'g1' }), await visit(rust.port, { clientId: 'g2' })]
    await until(
      () => heard(direct, 'presence:join').length + heard(through, 'presence:join').length === 3,
      'the others',
    )
    const pageId = (direct.messages[0]!.canvas as { pages: { id: string }[] }).pages[0]!.id
    const all = [...people, ...guests]
    for (const one of all) one.texts.length = one.messages.length = 0
    for (let i = 0; i < 40; i++) {
      /* over the size packed aside, then under it: they may not overtake */
      const html = i % 2 ? `<p>${i}</p>` : `<p>${`${i} é `.repeat(30_000)}</p>`
      expect((await owner.patch(`/api/frames/${frameId}`, { html })).status).toBe(200)
    }
    const comment = { pageId, x: 1, y: 1, text: 'for members' }
    expect((await owner.post(`/api/canvases/${canvasId}/comments`, comment)).status).toBe(200)
    await owner.patch(`/api/frames/${frameId}`, { name: 'last' })
    const last = (one: Visit) => one.texts.findIndex((text) => text.includes('"name":"last"'))
    await until(() => all.every((one) => last(one) >= 0), 'the last change')
    for (const one of all) one.texts.length = last(one) + 1
    for (const one of people.slice(1)) expect(one.texts.join('\n') === direct.texts.join('\n')).toBe(true)
    expect(guests[1]!.texts.join('\n') === guests[0]!.texts.join('\n')).toBe(true)
    expect(heard(through, 'comment')).toHaveLength(1)
    expect(heard(guests[1]!, 'comment')).toHaveLength(0)

    through.ws.send(JSON.stringify({ type: 'cursor', x: 3, y: 4 }))
    await until(() => heard(direct, 'cursor').length && heard(plain, 'cursor').length, 'the cursor')
    expect(heard(direct, 'cursor')).toEqual([{ type: 'cursor', clientId: 'through', x: 3, y: 4 }])
    expect(heard(through, 'cursor')).toEqual([])
    through.ws.terminate()
    await until(() => heard(direct, 'presence:leave').length, 'the departure')
    expect(heard(direct, 'presence:leave')).toEqual([{ type: 'presence:leave', clientId: 'through' }])
    for (const one of all) one.ws.close()
  })

  it('closes the door with the codes of Node, and on those already in', async () => {
    const stranger = await new Client(node).signUp('stranger@example.com', 'Stranger')
    const mine = ((await (await owner.post('/api/canvases', { name: 'Mine' })).json()) as { id: string }).id
    expect((await owner.patch(`/api/canvases/${mine}`, { linkAccess: 'none' })).status).toBe(200)
    expect((await visit(rust.port, { id: mine })).closed).toBe(4401)
    expect((await visit(rust.port, { id: mine, as: stranger })).closed).toBe(4403)
    expect((await visit(rust.port, { id: 'none', as: stranger })).closed).toBe(4404)
    expect((await owner.patch(`/api/canvases/${mine}`, { linkAccess: 'edit' })).status).toBe(200)
    const visitor = await visit(rust.port, { id: mine, as: stranger })
    expect((visitor.messages[0]!.canvas as { role: string }).role).toBe('edit')
    expect((await owner.patch(`/api/canvases/${mine}`, { linkAccess: 'none' })).status).toBe(200)
    await until(() => visitor.closed, 'the end of the visit')
    expect(visitor.closed).toBe(4403)
  })

  it('sends a page larger than what may wait for a browser', async () => {
    const id = ((await (await owner.post('/api/canvases', { name: 'Huge' })).json()) as { id: string }).id
    const html = `<p>${'a long page '.repeat(700_000)}</p>`
    for (let i = 0; i < 10; i++) {
      expect((await owner.post(`/api/canvases/${id}/frames`, { name: `F${i}`, html })).status).toBe(200)
    }
    const visitor = await visit(rust.port, { id, as: owner, deferHtml: true, options: { perMessageDeflate: false } })
    const { pages } = visitor.messages[0]!.canvas as { pages: { id: string }[] }
    const before = wire.told
    visitor.ws.pause()
    visitor.ws.send(JSON.stringify({ type: 'frames:load', pageId: pages[0]!.id }))
    await until(() => wire.told - before > 10 * html.length, 'all of it to wait')
    visitor.ws.resume()
    const loaded = () => heard(visitor, 'frames:html').flatMap((message) => message.frames as { html: string }[])
    await until(() => visitor.closed || loaded().length === 10, 'the page')
    expect(visitor.closed).toBeUndefined()
    expect(loaded().every((frame) => frame.html === html)).toBe(true)
    visitor.ws.close()
  })

  it('does not wait for one who stopped reading', async () => {
    const slow = await visit(rust.port, { as: owner, clientId: 'slow' })
    slow.ws.pause()
    const quick = await visit(rust.port, { as: owner, clientId: 'quick' })
    const html = randomBytes(1_000_000).toString('hex')
    for (let i = 0; i < 10; i++) {
      expect((await owner.patch(`/api/frames/${frameId}`, { html: `<p>${i}${html}</p>` })).status).toBe(200)
      await until(() => quick.texts.some((text) => text.includes(`${i}${html.slice(0, 9)}`)), `change ${i}`)
    }
    slow.ws.resume()
    await until(() => slow.texts.some((text) => text.includes(`9${html.slice(0, 9)}`)), 'the slow one')
    expect(slow.texts.filter((text) => text.startsWith('{"type":"frame:updated"'))).toHaveLength(10)
    slow.ws.close()
    quick.ws.close()
  })

  it('lets go of everyone when the link breaks, and leaves them to Node until it is back', async () => {
    const watcher = await visit(node.port, { as: owner, clientId: 'watcher' })
    const visitor = await visit(rust.port, { as: owner, clientId: 'cut' })
    const passed = wire.count('/ws')
    wire.refusesLinks = true
    wire.cut()
    await until(() => visitor.closed, 'the visitor to be let go')
    expect(visitor.closed).toBe(1006)
    await until(() => heard(watcher, 'presence:leave').length, 'the departure')
    const meanwhile = await visit(rust.port, { as: owner, clientId: 'meanwhile' })
    expect(meanwhile.init).toContain('"type":"init"')
    expect(wire.count('/ws')).toBe(passed + 1)
    wire.refusesLinks = false
    const links = wire.count('/internal/rooms')
    await linked(links + 1)
    await until(async () => {
      const before = wire.count('/ws')
      const visitor = await visit(rust.port, { as: owner, clientId: 'back' })
      visitor.ws.close()
      return visitor.init && wire.count('/ws') === before
    }, 'Rust to take them again')
    expect(meanwhile.closed).toBeUndefined()
    meanwhile.ws.close()
    watcher.ws.close()
  })

  it('links with nobody but the owner of the file', async () => {
    const secret = readFileSync(versions).toString('latin1', 8, 72)
    const asking = (value: string) => ({
      Host: 'localhost',
      Connection: 'Upgrade',
      Upgrade: 'diazo-rooms',
      'x-diazo-secret': value,
    })
    const none = Buffer.alloc(0)
    const { head } = await talk(node.port, none, asking(`${secret.slice(1)}0`), '/internal/rooms')
    expect(head[0]).toBe('http/1.1 400 bad request')
    /* Rust passes the request on like any other, and the secret with it */
    const outside = connect(rust.port, '127.0.0.1')
    outside.write('GET /internal/rooms HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: diazo-rooms\r\n\r\n')
    const [answer] = (await new Promise((resolve) => outside.once('data', (data) => resolve([data])))) as [Buffer]
    expect(answer.toString('latin1', 9, 12)).toBe('400')
    outside.destroy()
  })
})
