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
import Stripe from 'stripe'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const STRIPE_WEBHOOK_SECRET = 'whsec_fake'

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
  let stripeRefuses = true
  const stripeCalls: string[] = []
  const stripe = createServer((req, res) => {
    stripeCalls.push(`${req.method} ${req.url}`)
    req.resume()
    res.writeHead(stripeRefuses ? 400 : 200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify(
        stripeRefuses
          ? { error: { type: 'invalid_request_error', message: 'Cancellation refused' } }
          : { id: 'sub_deletion', object: 'subscription', status: 'canceled' },
      ),
    )
  })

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
    await new Promise<void>((resolve) => stripe.listen(0, '127.0.0.1', resolve))
    server = await boot(
      {
        ...(bin ? { RUST_SERVER_BIN: launcher } : {}),
        CHATGPT_OAUTH_ISSUER: openai.url,
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: 'deletion-secret-deletion-secret-deletion',
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
        STRIPE_SECRET_KEY: 'sk_test_fake',
        STRIPE_WEBHOOK_SECRET,
        FAKE_STRIPE_PORT: String((stripe.address() as AddressInfo).port),
        NODE_OPTIONS: `--import ${import.meta.dirname}/fakeStripe.mjs`,
      },
      undefined,
      inject('templateDir'),
    )
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    openai?.close()
    stripe.close()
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

  it('keeps account data when Stripe refuses, then deletes it on retry', async () => {
    const { client, id } = await signUp('stripe-refused')
    const personal = await client.post('/api/canvases', { name: 'Personal work' })
    expect(personal.status).toBe(200)
    const { id: canvasId } = (await personal.json()) as { id: string }
    const workspace = await client.post('/api/workspaces', { name: 'Paid workspace' })
    expect(workspace.status).toBe(200)
    const { id: workspaceId } = (await workspace.json()) as { id: string }
    const payload = JSON.stringify({
      type: 'customer.subscription.updated',
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'sub_deletion',
          customer: 'cus_deletion',
          cancel_at_period_end: false,
          status: 'active',
          metadata: { workspaceId },
          items: { data: [] },
        },
      },
    })
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_WEBHOOK_SECRET })
    const webhook = await fetch(`${server.base}/stripe/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature },
      body: payload,
    })
    expect(webhook.status).toBe(200)
    const pg = database.pg
    const account = () => pg.query('select id from "user" where id = $1', [id])
    const workspaces = () => pg.query('select stripe_subscription_id from workspaces where id = $1', [workspaceId])
    const canvases = () => pg.query('select id from canvases where id = $1', [canvasId])
    const oauth = () => pg.query('select hash from slack_oauth_states where user_id = $1', [id])
    await pg.query('insert into slack_oauth_states (hash, user_id, expires_at) values ($1, $2, $3)', [
      'stripe-test-state',
      id,
      String(Date.now() + 60_000),
    ])
    await until(async () => (await canvases()).length > 0 || undefined, 'personal canvas saved')
    expect(await workspaces()).toEqual([{ stripe_subscription_id: 'sub_deletion' }])

    const refused = await client.post('/api/auth/delete-user', { password: 'password12345' })

    expect(refused.status).toBe(500)
    expect(stripeCalls).toEqual(['DELETE /v1/subscriptions/sub_deletion'])
    expect(await account()).toEqual([{ id }])
    expect(await workspaces()).toEqual([{ stripe_subscription_id: 'sub_deletion' }])
    expect({
      canvas: (await client.get(`/api/canvases/${canvasId}`)).status,
      savedCanvas: await canvases(),
      settings: await tablesNaming(id),
      oauth: await oauth(),
    }).toEqual({
      canvas: 200,
      savedCanvas: [{ id: canvasId }],
      settings: Object.keys(ROWS),
      oauth: [{ hash: 'stripe-test-state' }],
    })
    expect(await refused.json()).toMatchObject({
      message: 'Could not cancel a workspace subscription. Try deleting your account again.',
    })

    stripeRefuses = false
    const deleted = await client.post('/api/auth/delete-user', { password: 'password12345' })

    expect(deleted.status).toBe(200)
    expect(stripeCalls).toEqual(Array(2).fill('DELETE /v1/subscriptions/sub_deletion'))
    await until(async () => (await canvases()).length === 0 || undefined, 'personal canvas deleted')
    expect(await account()).toEqual([])
    expect(await workspaces()).toEqual([])
    expect(await tablesNaming(id)).toEqual([])
    expect(await oauth()).toEqual([])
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
