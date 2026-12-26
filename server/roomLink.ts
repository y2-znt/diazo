import { EventEmitter } from 'node:events'
import type { Duplex } from 'node:stream'
import { WebSocket } from 'ws'

/**
 * The Rust server (ADR 0017, crates/diazo-server/src/rooms.rs) can hold the
 * connections of everyone on a canvas. It passes on what each one says, over a
 * single connection, and each has a `LinkedSocket` here. A message for many of
 * them is written once, with the list of who hears it.
 *
 * Both ways a message is its size (4 bytes), its kind (1 byte), then its fields.
 */

/** The first byte, the same numbers as in rooms.rs. */
const FROM_RUST = { enters: 1, says: 2, left: 3 } as const
const TO_RUST = { tell: 1, keep: 2, forget: 3, tellAround: 4, close: 5 } as const

/** Bytes of opened canvases Rust keeps for the next person who opens them. */
const MAX_KEPT = 64 * 1024 * 1024

/** What a room needs of a connection: one of `ws`, or one that Rust holds. */
export interface RoomSocket {
  readonly readyState: number
  send(data: string | Buffer, options: { binary: boolean }): void
  close(code: number, reason: string): void
  on(event: 'message', listener: (data: unknown) => void): unknown
  on(event: 'close' | 'error', listener: () => void): unknown
}

class LinkedSocket extends EventEmitter implements RoomSocket {
  readyState: number = WebSocket.OPEN

  constructor(
    readonly link: RoomLink,
    readonly id: number,
  ) {
    super()
  }

  send(data: string | Buffer): void {
    this.link.tell([this.id], Buffer.from(data))
  }

  close(code: number, reason: string): void {
    if (this.readyState !== WebSocket.OPEN) return
    this.readyState = WebSocket.CLOSING
    this.link.close(this.id, code, reason)
  }
}

interface Kept {
  id: number
  version: string
  size: number
}

export class RoomLink {
  private readonly sockets = new Map<number, LinkedSocket>()
  /** by what they show, the least recently used first */
  private readonly kept = new Map<string, Kept>()
  private keptBytes = 0
  private lastKept = 0
  private unread: Buffer = Buffer.alloc(0)

  constructor(
    private readonly rust: Duplex,
    private readonly onEnter: (ws: RoomSocket, headers: Headers) => void,
  ) {
    rust.on('error', () => {})
    rust.on('data', (chunk: Buffer) => this.read(chunk))
    /* the http server leaves its half open */
    rust.on('end', () => rust.destroy())
    rust.on('close', () => {
      const sockets = [...this.sockets.values()]
      /* all of them first: nobody left can hear that the others leave */
      for (const socket of sockets) socket.readyState = WebSocket.CLOSED
      this.sockets.clear()
      for (const socket of sockets) socket.emit('close')
    })
  }

  tell(ids: number[], text: Buffer): void {
    this.write(TO_RUST.tell, [ids.length, ...ids], text)
  }

  /** `before`, `middle()`, then `after`. The middle is asked for only when Rust
   *  has not kept the one of this `key` and `version`. */
  tellAround(id: number, before: string, after: string, key: string, version: string, middle: () => string): void {
    let kept = this.kept.get(key)
    this.kept.delete(key)
    if (kept?.version !== version) {
      if (kept) this.forget(kept)
      const text = Buffer.from(middle())
      kept = { id: ++this.lastKept, version, size: text.length }
      this.keptBytes += kept.size
      this.write(TO_RUST.keep, [kept.id], text)
    }
    this.kept.set(key, kept)
    const start = Buffer.from(before)
    this.write(TO_RUST.tellAround, [id, kept.id, start.length], start, Buffer.from(after))
    for (const [oldKey, old] of this.kept) {
      if (this.keptBytes <= MAX_KEPT) break
      this.kept.delete(oldKey)
      this.forget(old)
    }
  }

  close(id: number, code: number, reason: string): void {
    const why = Buffer.alloc(2 + Buffer.byteLength(reason))
    why.writeUInt16BE(code)
    why.write(reason, 2)
    this.write(TO_RUST.close, [id], why)
  }

  private forget({ id, size }: Kept): void {
    this.keptBytes -= size
    this.write(TO_RUST.forget, [id])
  }

  private write(kind: number, numbers: number[], ...parts: Buffer[]): void {
    if (!this.rust.writable) return
    const head = Buffer.alloc(5 + 4 * numbers.length)
    const size = parts.reduce((sum, part) => sum + part.length, head.length - 4)
    head.writeUInt32BE(size)
    head.writeUInt8(kind, 4)
    numbers.forEach((number, i) => head.writeUInt32BE(number, 5 + 4 * i))
    this.rust.cork()
    for (const part of [head, ...parts]) this.rust.write(part)
    this.rust.uncork()
  }

  private read(chunk: Buffer): void {
    this.unread = this.unread.length ? Buffer.concat([this.unread, chunk]) : chunk
    while (this.unread.length >= 4) {
      const end = 4 + this.unread.readUInt32BE()
      if (this.unread.length < end) return
      const message = this.unread.subarray(4, end)
      this.unread = this.unread.subarray(end)
      this.hear(message.readUInt8(), message.readUInt32BE(1), message.subarray(5))
    }
  }

  private hear(kind: number, id: number, data: Buffer): void {
    if (kind === FROM_RUST.enters) {
      const socket = new LinkedSocket(this, id)
      this.sockets.set(id, socket)
      this.onEnter(socket, readHeaders(data))
      return
    }
    const socket = this.sockets.get(id)
    if (!socket) return
    if (kind === FROM_RUST.says) socket.emit('message', data)
    if (kind === FROM_RUST.left) {
      socket.readyState = WebSocket.CLOSED
      this.sockets.delete(id)
      socket.emit('close')
    }
  }
}

/** One `name:value` a line, as Node reads them from a request. */
function readHeaders(data: Buffer): Headers {
  const headers = new Headers()
  for (const line of data.toString('latin1').split('\n')) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const name = line.slice(0, colon)
    const value = line.slice(colon + 1)
    const cookies = name === 'cookie' && headers.get(name)
    if (cookies) headers.set(name, `${cookies}; ${value}`)
    else headers.append(name, value)
  }
  return headers
}

/** The same text for all of them, turned to bytes once. */
export function sendToAll(sockets: Iterable<RoomSocket>, text: string): void {
  const data = Buffer.from(text)
  const linked = new Map<RoomLink, number[]>()
  for (const socket of sockets) {
    if (socket.readyState !== WebSocket.OPEN) continue
    if (!(socket instanceof LinkedSocket)) {
      socket.send(data, { binary: false })
      continue
    }
    const ids = linked.get(socket.link)
    if (ids) ids.push(socket.id)
    else linked.set(socket.link, [socket.id])
  }
  for (const [link, ids] of linked) link.tell(ids, data)
}

/** `message` with `canvas` in it. The canvas is most of it, and Rust keeps it
 *  as `key` shows it until `version` moves on. */
export function sendWithCanvas(
  socket: RoomSocket,
  message: { canvas: object },
  { key, version }: { key: string; version: string },
): void {
  if (socket.readyState !== WebSocket.OPEN) return
  if (!(socket instanceof LinkedSocket)) {
    socket.send(JSON.stringify(message), { binary: false })
    return
  }
  /* no string can hold this: its quotes would be escaped */
  const place = '"canvas":null'
  const text = JSON.stringify({ ...message, canvas: null })
  const at = text.indexOf(place) + place.length
  const before = text.slice(0, at - 'null'.length)
  socket.link.tellAround(socket.id, before, text.slice(at), key, version, () => JSON.stringify(message.canvas))
}
