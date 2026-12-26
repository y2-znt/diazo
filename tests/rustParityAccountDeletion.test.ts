/*
 * Deleting an account empties the tables of its settings and of its keys, on
 * Node alone and with Rust in front, which then owns the settings (ADR 0019).
 * Nobody else loses a row.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()

const ROWS = {
  agent_preferences: 'insert into agent_preferences (user_id, updated_at) values ($1, 1)',
  notification_prefs: 'insert into notification_prefs (user_id, updated_at) values ($1, 1)',
  local_agent_preferences: 'insert into local_agent_preferences (user_id) values ($1)',
  acp_agent_preferences: "insert into acp_agent_preferences (user_id, agent) values ($1, 'devin'), ($1, 'grok')",
  agent_defaults: "insert into agent_defaults (user_id, provider, updated_at) values ($1, 'openai-key', 1)",
  agent_keys:
    "insert into agent_keys (id, secret_hash, user_id, name, start, created_at) values ('k' || $1, 'h' || $1, $1, 'CI', 'dpk_abcd', 1)",
  model_accounts:
    "insert into model_accounts (user_id, kind, connected_at, updated_at) values ($1, 'openai-key', 1, 1), ($1, 'custom:abcd1234', 1, 1)",
}

describe.skipIf(!binary).each([
  { name: 'Node alone', bin: undefined },
  { name: 'Rust in front', bin: binary },
])('$name', ({ bin }) => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server

  async function signUp(name: string) {
    const client = await new Client(server).signUp(`${name}@test.dev`, name)
    const { id } = (await (await client.get('/api/me')).json()) as { id: string }
    for (const insert of Object.values(ROWS)) await database.pg.query(insert, [id])
    return { client, id }
  }

  async function tablesNaming(id: string) {
    const named: string[] = []
    for (const table of Object.keys(ROWS)) {
      const rows = await database.pg.query(`select 1 from ${table} where user_id = $1`, [id])
      if (rows.length > 0) named.push(table)
    }
    return named
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-deletion-'))
    database = await startDatabase()
    server = await boot(
      {
        ...(bin ? { RUST_SERVER_BIN: path.resolve(bin) } : {}),
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: 'deletion-secret-deletion-secret-deletion',
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      },
      undefined,
      inject('templateDir'),
    )
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('leaves no setting and no key behind, and touches nobody else', async () => {
    const leaving = await signUp('leaving')
    const staying = await signUp('staying')
    expect(await tablesNaming(leaving.id)).toEqual(Object.keys(ROWS))

    const deleted = await leaving.client.post('/api/auth/delete-user', { password: 'password12345' })

    expect(deleted.status).toBe(200)
    expect(await tablesNaming(leaving.id)).toEqual([])
    expect(await tablesNaming(staying.id)).toEqual(Object.keys(ROWS))
  })
})
