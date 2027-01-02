import { createServer, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { PGlite } from '@electric-sql/pglite'

/**
 * A Postgres two processes can share, for the tests of separate mode: an
 * embedded PGlite behind a small server that speaks the wire protocol, so the
 * web process and `bun run worker` connect with a DATABASE_URL like anywhere
 * else. PGlite is one backend: the server gives it one client's batch at a
 * time, keeps a client's transaction to itself, and hands each notification to
 * the clients that LISTEN.
 */

const SSL_REQUEST = 80877103
const GSS_REQUEST = 80877104
/** 'I' outside a transaction, 'T' inside one, 'E' in a failed one */
const IDLE = 0x49

const message = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(5)
  head.write(type)
  head.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([head, body])
}
const parameter = (name: string, value: string) => message('S', Buffer.from(`${name}\0${value}\0`))

const HELLO = Buffer.concat([
  message('R', Buffer.alloc(4)),
  parameter('server_version', '16.4'),
  parameter('server_encoding', 'UTF8'),
  parameter('client_encoding', 'UTF8'),
  parameter('standard_conforming_strings', 'on'),
  parameter('integer_datetimes', 'on'),
  message('K', Buffer.alloc(8)),
  message('Z', Buffer.from('I')),
])

/** The whole messages at the start of `bytes`, and what is left. */
function split(bytes: Buffer): { messages: Buffer[]; rest: Buffer } {
  const messages: Buffer[] = []
  let at = 0
  while (bytes.length - at >= 5) {
    const end = at + 1 + bytes.readInt32BE(at + 1)
    if (end > bytes.length) break
    messages.push(bytes.subarray(at, end))
    at = end
  }
  return { messages, rest: bytes.subarray(at) }
}

const typeOf = (msg: Buffer) => String.fromCharCode(msg[0] ?? 0)

/** Prefixes every non-empty statement or portal name, so that two clients of
    the one PGlite backend do not share its prepared statements as real
    Postgres sessions do not. */
function scopedNames(msg: Buffer, prefix: string): Buffer {
  const tag = typeOf(msg)
  if (!'PBDCE'.includes(tag)) return msg
  const body = msg.subarray(5)
  let parts: Buffer[] = []
  let at = 0
  const named = (count: number, withType: boolean) => {
    parts = []
    if (withType) {
      parts.push(body.subarray(0, 1))
      at = 1
    }
    for (let i = 0; i < count; i++) {
      const end = body.indexOf(0, at)
      if (end < 0) return false
      const name = body.subarray(at, end)
      parts.push(name.length ? Buffer.concat([Buffer.from(prefix), name]) : name, Buffer.from([0]))
      at = end + 1
    }
    parts.push(body.subarray(at))
    return true
  }
  if (tag === 'P' || tag === 'B') {
    if (tag === 'P' && !named(1, false)) return msg
    if (tag === 'B' && !named(2, false)) return msg
  } else if (tag === 'D' || tag === 'C') {
    if (!named(1, true)) return msg
  } else if (tag === 'E') {
    if (!named(1, false)) return msg
  } else {
    return msg
  }
  return message(tag, Buffer.concat(parts))
}

export interface PgServer {
  url: string
  /** the same database, read by the test itself */
  query<T>(sql: string, params?: unknown[]): Promise<T[]>
  /** drop every connection, as a database that restarts does */
  cut(): void
  /** stop answering on the connections open now, without closing them, as a
      network that loses them does */
  silence(): void
  stop(): Promise<void>
}

export async function startPgServer(dataDir: string): Promise<PgServer> {
  const pg = await PGlite.create(dataDir)
  const clients = new Map<Socket, Set<string>>()
  const silenced = new WeakSet<Socket>()
  let nextClient = 0
  /** one batch, or one transaction, at a time */
  let turn: Promise<void> = Promise.resolve()
  const takeTurn = (): Promise<() => void> => {
    const before = turn
    let done!: () => void
    turn = new Promise((resolve) => (done = resolve))
    return before.then(() => done)
  }

  /** Run one batch; the client gets its answer, the listeners what was notified. */
  const run = async (client: Socket, batch: Buffer): Promise<boolean> => {
    const { messages } = split(Buffer.from(await pg.execProtocolRaw(batch)))
    const answer = messages.filter((msg) => typeOf(msg) !== 'A')
    client.write(Buffer.concat(answer))
    for (const note of messages.filter((msg) => typeOf(msg) === 'A')) {
      const channel = note.subarray(9, note.indexOf(0, 9)).toString()
      for (const [listener, channels] of clients) if (channels.has(channel)) listener.write(note)
    }
    return answer.at(-1)?.at(5) !== IDLE
  }

  const serve = (client: Socket) => {
    // Answer every pipelined request at once instead of waiting on Nagle.
    client.setNoDelay(true)
    const scope = `c${++nextClient}_`
    let bytes: Buffer = Buffer.alloc(0)
    let greeted = false
    let batch: Buffer[] = []
    /** set while this client is inside a transaction */
    let endTurn: (() => void) | undefined
    let work = Promise.resolve()
    const execute = (whole: Buffer) => {
      work = work.then(async () => {
        endTurn ??= await takeTurn()
        let open = false
        try {
          open = !client.destroyed && (await run(client, whole))
        } catch (err) {
          console.error('[pglite-server] a batch failed', err)
          client.destroy()
        }
        if (open) return
        endTurn()
        endTurn = undefined
      })
    }
    clients.set(client, new Set())
    client.on('error', () => {})
    client.on('close', () => {
      clients.delete(client)
      work = work.then(async () => {
        if (!endTurn) return
        await pg.exec('ROLLBACK')
        endTurn()
      })
    })
    client.on('data', (chunk: Buffer) => {
      if (silenced.has(client)) return
      bytes = Buffer.concat([bytes, chunk])
      while (!greeted && bytes.length >= 8 && bytes.length >= bytes.readInt32BE(0)) {
        const code = bytes.readInt32BE(4)
        bytes = bytes.subarray(bytes.readInt32BE(0))
        if (code === SSL_REQUEST || code === GSS_REQUEST) client.write('N')
        else {
          greeted = true
          client.write(HELLO)
        }
      }
      if (!greeted) return
      const { messages, rest } = split(bytes)
      bytes = rest
      for (const msg of messages) {
        const type = typeOf(msg)
        if (type === 'X') return void client.end()
        batch.push(scopedNames(msg, scope))
        if (type !== 'Q' && type !== 'S') continue
        const listen = type === 'Q' && /^LISTEN (\w+)/.exec(msg.subarray(5).toString())
        if (listen && listen[1]) clients.get(client)?.add(listen[1])
        execute(Buffer.concat(batch))
        batch = []
      }
    })
  }

  const server = createServer(serve)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const cut = () => {
    for (const client of clients.keys()) client.destroy()
  }
  return {
    url: `postgres://doop:doop@127.0.0.1:${port}/doop`,
    async query<T>(sql: string, params?: unknown[]) {
      const endTurn = await takeTurn()
      try {
        return (await pg.query<T>(sql, params)).rows
      } finally {
        endTurn()
      }
    },
    cut,
    silence() {
      for (const client of clients.keys()) silenced.add(client)
    },
    async stop() {
      cut()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await turn
      await pg.close()
    },
  }
}
