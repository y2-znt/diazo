/*
 * A browser that leaves once its request is sent, as a tab closed right after a
 * setting is changed: what Rust writes itself is still written, as by Node.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { connect, createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary, startRust, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()

vi.setConfig({ testTimeout: 30_000 })

/* what each answer of Postgres takes, so the browser is gone before the write */
const DELAY = 50

const ROUTES = [
  ['PUT', '/api/notifications', { commentEmails: false }, 'notification_prefs'],
  [
    'PUT',
    '/api/agent-preferences/favorites',
    { favorites: [{ provider: 'chatgpt', model: 'm' }] },
    'agent_preferences',
  ],
  ['POST', '/api/agent-keys', { name: 'left' }, 'agent_keys'],
] as const

/** Postgres, far away. */
async function farFrom(url: string) {
  const target = new URL(url)
  const server = createServer((near) => {
    const far = connect(Number(target.port), target.hostname)
    near.pipe(far)
    far.on('data', (chunk) => setTimeout(() => near.write(chunk), DELAY))
    near.on('error', () => far.destroy())
    far.on('error', () => near.destroy())
    far.on('close', () => setTimeout(() => near.end(), DELAY))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const far = new URL(url)
  far.hostname = '127.0.0.1'
  far.port = String((server.address() as AddressInfo).port)
  return { url: far.toString(), close: () => server.close() }
}

function sendAndLeave(port: number, method: string, url: string, cookie: string, body: unknown): Promise<void> {
  const text = JSON.stringify(body)
  return new Promise((resolve) => {
    const outgoing = request({
      host: '127.0.0.1',
      port,
      method,
      path: url,
      headers: { cookie, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) },
    })
    outgoing.on('error', () => {})
    outgoing.on('close', () => resolve())
    outgoing.end(text, () => setTimeout(() => outgoing.destroy(), 20))
  })
}

describe.skipIf(!binary)('a browser that leaves before the answer', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let distant: Awaited<ReturnType<typeof farFrom>>
  let node: Server
  let rust: RustServer

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-client-left-'))
    database = await startDatabase()
    distant = await farFrom(database.pg.url)
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    }
    node = await boot(env, undefined, inject('templateDir'))
    rust = await startRust(binary as string, {
      env: { ...env, DATABASE_URL: distant.url, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: node.base },
    })
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    distant?.close()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it.each(ROUTES)('%s %s is still written', async (method, url, body, table) => {
    const client = await new Client(node).signUp(`left-${table}@test.dev`, 'Left')
    const { id } = (await (await client.get('/api/me')).json()) as { id: string }
    await sendAndLeave(rust.port, method, url, client.header(), body)
    await until(async () => {
      const rows = await database.pg.query(`select 1 from ${table} where user_id = $1`, [id])
      return rows.length === 1
    }, `the row in ${table}`)
  })
})
