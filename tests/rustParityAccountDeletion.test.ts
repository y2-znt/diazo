/*
 * Deleting an account empties the tables of its settings and of its keys, on
 * Node alone and with Rust in front, which then owns the settings (ADR 0019).
 * Nobody else loses a row, and with Rust away nothing is deleted at all.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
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

/** OpenAI's device sign-in: pending until `approved`, then a ChatGPT account. */
async function startOpenAI() {
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'acct', chatgpt_plan_type: 'plus' } }
  const state = { approved: false, polls: 0 }
  const http = createServer((req, res) => {
    const answer = (status: number, body: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (req.url?.endsWith('/deviceauth/usercode')) {
      return answer(200, { device_auth_id: 'device', user_code: 'ABCD-1234', interval: 1 })
    }
    if (req.url?.endsWith('/deviceauth/token')) {
      state.polls += 1
      return state.approved ? answer(200, { authorization_code: 'code', code_verifier: 'verifier' }) : answer(403, {})
    }
    answer(200, {
      access_token: 'access',
      refresh_token: 'refresh',
      id_token: `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`,
    })
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return { state, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, close: () => http.close() }
}

describe.skipIf(!binary).each([
  { name: 'Node alone', bin: undefined },
  { name: 'Rust in front', bin: binary },
])('$name', ({ bin }) => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server
  let openai: Awaited<ReturnType<typeof startOpenAI>>
  let pids: string
  let broken: string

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
    pids = path.join(dir, 'pids')
    broken = path.join(dir, 'broken')
    const launcher = path.join(dir, 'rust')
    writeFileSync(
      launcher,
      `#!/bin/sh\necho $$ >> '${pids}'\n[ -e '${broken}' ] && exit 1\nexec '${path.resolve(binary as string)}'\n`,
    )
    chmodSync(launcher, 0o755)
    database = await startDatabase()
    openai = await startOpenAI()
    server = await boot(
      {
        ...(bin ? { RUST_SERVER_BIN: launcher } : {}),
        CHATGPT_OAUTH_ISSUER: openai.url,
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
    openai?.close()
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

  it('writes no account back when a ChatGPT sign-in is approved after the deletion', async () => {
    const connectLater = async (name: string) => {
      const person = await signUp(name)
      expect((await person.client.post('/api/model-account/chatgpt/device')).status).toBe(200)
      return person
    }
    const connected = (id: string) =>
      database.pg.query("select 1 from model_accounts where user_id = $1 and kind = 'chatgpt'", [id])
    const leaving = await connectLater('leaving-device')
    const staying = await connectLater('staying-device')
    await until(async () => openai.state.polls >= 2 || undefined, 'both sign-ins are polled')

    expect((await leaving.client.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)
    openai.state.approved = true

    await until(async () => (await connected(staying.id)).length > 0 || undefined, 'the other sign-in connects')
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(await tablesNaming(leaving.id)).toEqual([])
  })

  it.runIf(bin)('deletes nothing while Rust is away', async () => {
    const { client, id } = await signUp('kept')
    writeFileSync(broken, '')
    process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    await until(async () => {
      const res = await client.put('/api/agent-runners/default', { provider: 'openai-key' }).catch(() => undefined)
      return res?.status === 503 || undefined
    }, 'Node answers in place of Rust')

    const refused = await client.post('/api/auth/delete-user', { password: 'password12345' })

    expect(refused.status).toBe(500)
    expect(await tablesNaming(id)).toEqual(Object.keys(ROWS))
    expect(((await (await client.get('/api/me')).json()) as { id: string }).id).toBe(id)
  })
})
