/*
 * Outbound email over SMTP (DIA-65): Node sends itself when it runs without
 * Rust in front; with Rust in front, the mailer asks Rust's `/internal/mail`
 * and Rust speaks SMTP over rustls. Both deliveries reach a local SMTP stub;
 * the parsed message (envelope, From, To, subject, UTF-8 text) must match.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()

vi.setConfig({ testTimeout: 120_000 })

interface Captured {
  from: string
  to: string[]
  raw: string
}

interface Stub {
  port: number
  messages: Captured[]
  close(): Promise<void>
}

function smtpStub(user: string, pass: string): Promise<Stub> {
  const messages: Captured[] = []
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.write('220 stub ESMTP\r\n')
    let buffer = ''
    let mode: 'command' | 'auth-user' | 'auth-pass' | 'data' = 'command'
    let authUser = ''
    let from = ''
    let to: string[] = []
    let dataLines: string[] = []
    const address = (line: string) => /<([^>]*)>/.exec(line)?.[1] ?? line.split(':').slice(1).join(':').trim()
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      for (;;) {
        const end = buffer.indexOf('\r\n')
        if (end === -1) break
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (mode === 'data') {
          if (line === '.') {
            mode = 'command'
            messages.push({ from, to: [...to], raw: dataLines.join('\r\n') + '\r\n' })
            dataLines = []
            socket.write('250 2.0.0 queued\r\n')
          } else {
            dataLines.push(line.startsWith('..') ? line.slice(1) : line)
          }
          continue
        }
        if (mode === 'auth-user') {
          authUser = Buffer.from(line, 'base64').toString('utf8')
          mode = 'auth-pass'
          socket.write('334 UGFzc3dvcmQ6\r\n')
          continue
        }
        if (mode === 'auth-pass') {
          const password = Buffer.from(line, 'base64').toString('utf8')
          mode = 'command'
          socket.write(authUser === user && password === pass ? '235 2.7.0 OK\r\n' : '535 5.7.8 no\r\n')
          continue
        }
        const upper = line.toUpperCase()
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-stub\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 10485760\r\n')
        } else if (upper.startsWith('AUTH PLAIN ')) {
          const decoded = Buffer.from(line.slice('AUTH PLAIN '.length), 'base64').toString('utf8')
          socket.write(decoded === `\0${user}\0${pass}` ? '235 2.7.0 OK\r\n' : '535 5.7.8 no\r\n')
        } else if (upper === 'AUTH LOGIN') {
          mode = 'auth-user'
          socket.write('334 VXNlcm5hbWU6\r\n')
        } else if (upper.startsWith('MAIL FROM:')) {
          from = address(line)
          to = []
          socket.write('250 2.1.0 OK\r\n')
        } else if (upper.startsWith('RCPT TO:')) {
          to.push(address(line))
          socket.write('250 2.1.5 OK\r\n')
        } else if (upper === 'DATA') {
          mode = 'data'
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 bye\r\n')
          socket.end()
        } else if (upper === 'RSET' || upper === 'NOOP') {
          socket.write('250 OK\r\n')
        } else {
          socket.write('500 5.5.1 unknown\r\n')
        }
      }
    })
    socket.on('error', () => {})
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        port: typeof address === 'object' && address ? address.port : 0,
        messages,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

function decodeQuotedPrintable(text: string): string {
  const bytes: number[] = []
  const input = text.replace(/=\r?\n/g, '')
  for (let index = 0; index < input.length; index++) {
    const character = input[index]!
    if (character === '=' && /^[0-9A-Fa-f]{2}$/.test(input.slice(index + 1, index + 3))) {
      bytes.push(Number.parseInt(input.slice(index + 1, index + 3), 16))
      index += 2
    } else {
      bytes.push(input.charCodeAt(index) & 0xff)
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

function decodeQWord(text: string): number[] {
  const bytes: number[] = []
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!
    if (character === '_') {
      bytes.push(0x20)
    } else if (character === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(index + 1, index + 3))) {
      bytes.push(Number.parseInt(text.slice(index + 1, index + 3), 16))
      index += 2
    } else {
      bytes.push(text.charCodeAt(index) & 0xff)
    }
  }
  return bytes
}

function decodeHeader(raw: string): string {
  const tokens = raw.match(/=\?[^?]+\?[bBqQ]\?[^?]*\?=|[^=]+|=/g) ?? []
  const parts: { encoded: boolean; value: string }[] = []
  for (const token of tokens) {
    const match = /^=\?([^?]+)\?([bBqQ])\?([^?]*)\?=$/.exec(token)
    if (match) {
      const [, charset = 'utf-8', encoding = 'b', payload = ''] = match
      const bytes = encoding.toLowerCase() === 'b' ? [...Buffer.from(payload, 'base64')] : decodeQWord(payload)
      parts.push({
        encoded: true,
        value: Buffer.from(bytes).toString(charset.toLowerCase() === 'utf-8' ? 'utf8' : 'latin1'),
      })
    } else {
      parts.push({ encoded: false, value: token })
    }
  }
  let decoded = ''
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!
    if (
      !part.encoded &&
      /^\s+$/.test(part.value) &&
      index > 0 &&
      index + 1 < parts.length &&
      parts[index - 1]!.encoded &&
      parts[index + 1]!.encoded
    ) {
      continue
    }
    decoded += part.value
  }
  return decoded
    .replace(/\r\n[ \t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseMail(raw: string) {
  const split = raw.indexOf('\r\n\r\n')
  const head = split === -1 ? raw : raw.slice(0, split)
  const body = split === -1 ? '' : raw.slice(split + 4)
  const headers = new Map<string, string>()
  let current = ''
  for (const line of head.split('\r\n')) {
    if (/^[ \t]/.test(line) && current) {
      headers.set(current, `${headers.get(current) ?? ''}\r\n${line}`)
      continue
    }
    const colon = line.indexOf(':')
    if (colon === -1) continue
    current = line.slice(0, colon).trim().toLowerCase()
    headers.set(current, line.slice(colon + 1).trim())
  }
  const encoding = (headers.get('content-transfer-encoding') ?? '7bit').toLowerCase()
  let text: string
  if (encoding === 'base64') {
    text = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
  } else if (encoding === 'quoted-printable') {
    text = decodeQuotedPrintable(body)
  } else {
    text = Buffer.from(body, 'latin1').toString('utf8')
  }
  return {
    from: decodeHeader(headers.get('from') ?? ''),
    to: decodeHeader(headers.get('to') ?? ''),
    subject: decodeHeader(headers.get('subject') ?? ''),
    text: text.replace(/\r\n/g, '\n').replace(/http:\/\/localhost:\d+\//g, 'BASE/'),
  }
}

const normalized = (mail: Captured) => ({
  envelopeFrom: mail.from,
  envelopeTo: mail.to,
  ...parseMail(mail.raw),
})

describe.skipIf(!binary)('Node and Rust send the same mail over SMTP', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let stub: Stub
  let node: Server
  let front: Server
  let env: Record<string, string>

  const invite = async (server: Server, ownerEmail: string, ownerName: string, invitee: string) => {
    const owner = await new Client(server).signUp(ownerEmail, ownerName)
    const created = await owner.post('/api/workspaces', { name: 'Atelier Éclat' })
    expect(created.status).toBe(200)
    const workspace = (await created.json()) as { id: string }
    const invited = await owner.post(`/api/workspaces/${workspace.id}/members`, { email: invitee })
    expect(invited.status).toBe(200)
    expect(((await invited.json()) as { emailed: boolean }).emailed).toBe(true)
    return until(() => stub.messages.find((message) => message.to.includes(invitee)), `the invite mail to ${invitee}`)
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-mail-'))
    database = await startDatabase()
    stub = await smtpStub('mailer', 'secret')
    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      ADMIN_EMAILS: 'boss@test.dev',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(stub.port),
      SMTP_USER: 'mailer',
      SMTP_PASS: 'secret',
      SMTP_SECURE: '',
      EMAIL_FROM: 'Diazo <no-reply@test.dev>',
      REQUIRE_EMAIL_VERIFICATION: 'false',
    }
    node = await boot(env, undefined, inject('templateDir'))
    front = await boot(
      {
        ...env,
        RUST_SERVER_BIN: path.resolve(binary as string),
        CANVAS_VERSIONS_FILE: path.join(dir, 'front-versions'),
      },
      undefined,
      inject('templateDir'),
    )
  }, 240_000)

  afterAll(async () => {
    front?.stop()
    await front?.stopped
    node?.stop()
    await node?.stopped
    await stub?.close()
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('sends the same UTF-8 invite email through nodemailer and through Rust', async () => {
    const byNode = await invite(node, 'mail-node@test.dev', 'Yoni É', 'invitee-node@test.dev')
    const byRust = await invite(front, 'mail-rust@test.dev', 'Yoni É', 'invitee-rust@test.dev')
    const left = normalized(byNode)
    const right = normalized(byRust)
    const sameRecipient = (value: string) => value.replace(/invitee-(node|rust)@/g, 'invitee@')
    expect(right.envelopeFrom).toBe(left.envelopeFrom)
    expect(right.envelopeFrom).toBe('no-reply@test.dev')
    expect(right.envelopeTo).toEqual(['invitee-rust@test.dev'])
    expect(left.envelopeTo).toEqual(['invitee-node@test.dev'])
    expect(right.envelopeTo.map(sameRecipient)).toEqual(left.envelopeTo.map(sameRecipient))
    expect(right.from).toBe(left.from)
    expect(sameRecipient(right.to)).toBe(sameRecipient(left.to))
    expect(right.subject).toBe(left.subject)
    expect(right.subject).toBe('Yoni É invited you to "Atelier Éclat" on Diazo')
    expect(right.text).toBe(left.text)
    expect(right.text).toContain('Yoni É invited you to the "Atelier Éclat" workspace on Diazo.')
    expect(right.text).toContain('BASE/')
  })
})
