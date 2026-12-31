/*
 * An account whose deletion fails keeps its settings and its keys, and an
 * account can be deleted when Rust stands in front without a database of its
 * own: Node then keeps the settings (ADR 0019).
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { TLSSocket } from 'node:tls'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const SECRET = 'deletion-secret-deletion-secret-deletion'

const SETTINGS = {
  agent_preferences: 'insert into agent_preferences (user_id, updated_at) values ($1, 1)',
  notification_prefs: 'insert into notification_prefs (user_id, updated_at) values ($1, 1)',
  local_agent_preferences: 'insert into local_agent_preferences (user_id) values ($1)',
  acp_agent_preferences: "insert into acp_agent_preferences (user_id, agent) values ($1, 'devin')",
  agent_defaults: "insert into agent_defaults (user_id, provider, updated_at) values ($1, 'openai-key', 1)",
}
const TABLES = [...Object.keys(SETTINGS), 'agent_keys']

type Database = Awaited<ReturnType<typeof startDatabase>>

async function signUp(server: Server, database: Database, name: string) {
  const client = await new Client(server).signUp(`${name}@test.dev`, name)
  const { id } = (await (await client.get('/api/me')).json()) as { id: string }
  for (const insert of Object.values(SETTINGS)) await database.pg.query(insert, [id])
  const created = await client.post('/api/agent-keys', { name: 'CI' })
  expect(created.status).toBe(200)
  const { secret } = (await created.json()) as { secret: string }
  return { client, id, secret }
}

async function tablesNaming(database: Database, id: string) {
  const named: string[] = []
  for (const table of TABLES) {
    const rows = await database.pg.query(`select 1 from ${table} where user_id = $1`, [id])
    if (rows.length > 0) named.push(table)
  }
  return named
}

const deleteAccount = (client: Client) => client.post('/api/auth/delete-user', { password: 'password12345' })

/** The database behind TLS, with a certificate nobody vouches for. */
async function behindTls(url: string, dir: string) {
  const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')]
  const made = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]
  execFileSync('openssl', made, { stdio: 'ignore' })
  const identity = { key: readFileSync(key), cert: readFileSync(cert) }
  const target = Number(new URL(url).port)
  const server = createServer((client) => {
    client.on('error', () => {})
    client.once('data', () => {
      client.write('S')
      const clear = new TLSSocket(client, { isServer: true, ...identity })
      const database = connect(target, '127.0.0.1')
      clear.on('error', () => database.destroy())
      database.on('error', () => clear.destroy())
      clear.pipe(database).pipe(clear)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = new URL(url)
  address.port = String((server.address() as AddressInfo).port)
  return { url: address.href, close: () => server.close() }
}

const FRONTS: { name: string; front: Record<string, string> }[] = [
  { name: 'Node alone', front: {} },
  { name: 'Rust in front', front: { RUST_SERVER_BIN: path.resolve(binary ?? '') } },
]

describe.skipIf(!binary).each(FRONTS)('a step of the deletion fails, $name', ({ front }) => {
  let database: Database
  let server: Server

  beforeAll(async () => {
    database = await startDatabase()
    const env = { ...front, DATABASE_URL: database.pg.url, BETTER_AUTH_SECRET: SECRET }
    server = await boot(env, undefined, inject('templateDir'))
    await database.pg.query(
      `create function refuse() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`,
    )
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
  })

  it.each(['slack_oauth_states', 'live_activities', 'model_accounts'])(
    'keeps the settings and the keys when %s refuses',
    async (table) => {
      const { client, id } = await signUp(server, database, table.replaceAll('_', '-'))
      await database.pg.query(
        `create trigger refuse before delete on ${table} for each statement execute function refuse()`,
      )

      const refused = await deleteAccount(client)
      const kept = await tablesNaming(database, id)
      await database.pg.query(`drop trigger refuse on ${table}`)

      expect(refused.status).toBe(500)
      expect(kept).toEqual(TABLES)
      expect((await client.get('/api/me')).status).toBe(200)

      expect((await deleteAccount(client)).status).toBe(200)
      expect(await tablesNaming(database, id)).toEqual([])
    },
  )
})

const DATABASES: { name: string; tls: boolean }[] = [
  { name: 'Rust has its database (control)', tls: false },
  { name: 'sslmode=no-verify', tls: true },
]

describe.skipIf(!binary).each(DATABASES)('Rust in front, $name', ({ tls }) => {
  let dir: string
  let database: Database
  let server: Server
  let stopRust: () => void
  let encrypted: Awaited<ReturnType<typeof behindTls>> | undefined

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-deletion-'))
    database = await startDatabase()
    if (tls) encrypted = await behindTls(database.pg.url, dir)
    const url = encrypted ? `${encrypted.url}?sslmode=no-verify` : database.pg.url
    const [launcher, pids, broken] = [path.join(dir, 'rust'), path.join(dir, 'pids'), path.join(dir, 'broken')]
    writeFileSync(
      launcher,
      `#!/bin/sh\necho $$ >> '${pids}'\n[ -e '${broken}' ] && exit 1\nexec '${path.resolve(binary as string)}'\n`,
    )
    chmodSync(launcher, 0o755)
    stopRust = () => {
      writeFileSync(broken, '')
      process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    }
    server = await boot(
      { RUST_SERVER_BIN: launcher, DATABASE_URL: url, BETTER_AUTH_SECRET: SECRET },
      undefined,
      inject('templateDir'),
    )
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    encrypted?.close()
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('deletes the account with its settings and its keys', async () => {
    const leaving = await signUp(server, database, 'leaving')
    const staying = await signUp(server, database, 'staying')

    expect((await deleteAccount(leaving.client)).status).toBe(200)

    expect(await tablesNaming(database, leaving.id)).toEqual([])
    expect(await tablesNaming(database, staying.id)).toEqual(TABLES)
  })

  it('notes that a key was used', async () => {
    const { id, secret } = await signUp(server, database, 'agent')

    await fetch(`${server.base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${secret}` } })

    await until(async () => {
      const used = await database.pg.query('select 1 from agent_keys where user_id = $1 and last_used_at is not null', [
        id,
      ])
      return used.length > 0 || undefined
    }, 'the use of the key is noted')
  })

  it('answers for the settings without Rust only when they are its own', async () => {
    const { client } = await signUp(server, database, 'alone')
    stopRust()

    const status = await until(
      () =>
        client.post('/api/agent-keys', { name: 'Later' }).then(
          (res) => res.status,
          () => undefined,
        ),
      'Node answers in place of Rust',
    )

    expect(status).toBe(tls ? 200 : 503)
  })
})
