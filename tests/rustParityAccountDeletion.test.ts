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

/** What a person connected in their own name: `$1` is the person. */
const PERSONAL = {
  integrations: `insert into integrations (id, user_id, provider, access_token, accounts, connected_at, updated_at)
    values ('i' || $1, $1, 'meta', 'token', '[]', 1, 1)`,
  oauth_access_token: `insert into oauth_access_token (id, access_token, refresh_token, client_id, user_id, scopes)
    values ('t' || $1, 'a' || $1, 'r' || $1, 'client', $1, 'openid')`,
  oauth_consent: `insert into oauth_consent (id, client_id, user_id, scopes, consent_given)
    values ('c' || $1, 'client', $1, 'openid', true)`,
  speech_custom_models: `insert into speech_custom_models (id, model, created_at)
    values ('m' || $1, jsonb_build_object('owner', $1::text, 'target', 'desktop', 'token', 'hf'), 1)`,
}

/** What is connected to a canvas: `$1` is the canvas, `$2` who connected it. */
const ON_CANVAS = {
  github_connections: `insert into github_connections (id, canvas_id, repo, branch, token, created_by, created_at)
    values ('g' || $1 || $2, $1, 'o/r', 'main', 'pat', $2, 1)`,
  built_hooks: `insert into built_hooks (canvas_id, id, secret, created_by, created_at)
    values ($1, 'b' || $1, 'secret', $2, 1)`,
  sync_keys: `insert into sync_keys (id, secret, canvas_id, name, created_by, created_at)
    values ('s' || $1, 'secret' || $1, $1, 'App', $2, 1)`,
  sync_links: `insert into sync_links (key_id, page, to_page, x, y, width, height)
    select 's' || $1, '/', '/a', 0, 0, 1, 1 where $2::text is not null`,
  sync_edges: `insert into sync_edges (key_id, from_page, to_page, last_at)
    select 's' || $1, '/', '/a', 1 where $2::text is not null`,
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

/** GitHub, which keeps its answers back while `held` is a list. */
async function startGitHub() {
  const state: { held?: (() => void)[] } = {}
  const http = createServer((_req, res) => {
    const answer = () => res.writeHead(200, { 'content-type': 'application/json' }).end('{"default_branch":"main"}')
    if (state.held) state.held.push(answer)
    else answer()
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return { state, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, close: () => http.close() }
}

describe.skipIf(!binary).each([
  { name: 'Node alone', bin: undefined, billing: false },
  { name: 'Rust in front', bin: binary, billing: false },
  { name: 'Node alone with Stripe', bin: undefined, billing: true },
  { name: 'Rust in front with Stripe', bin: binary, billing: true },
])('$name', ({ bin, billing }) => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let server: Server
  let openai: Awaited<ReturnType<typeof startOpenAI>>
  let github: Awaited<ReturnType<typeof startGitHub>>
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
    github = await startGitHub()
    if (billing) await new Promise<void>((resolve) => stripe.listen(0, '127.0.0.1', resolve))
    server = await boot(
      {
        ...(bin ? { RUST_SERVER_BIN: launcher } : {}),
        CHATGPT_OAUTH_ISSUER: openai.url,
        GITHUB_API_URL: github.url,
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: 'deletion-secret-deletion-secret-deletion',
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
        ...(billing
          ? {
              STRIPE_SECRET_KEY: 'sk_test_fake',
              STRIPE_WEBHOOK_SECRET,
              FAKE_STRIPE_PORT: String((stripe.address() as AddressInfo).port),
              NODE_OPTIONS: `--import ${import.meta.dirname}/fakeStripe.mjs`,
            }
          : { STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '' }),
      },
      undefined,
      inject('templateDir'),
    )
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    openai?.close()
    github?.close()
    if (billing) stripe.close()
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  if (billing) {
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

      expect((await client.post('/api/model-account/chatgpt/device')).status).toBe(200)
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

      expect(await (await client.get('/api/model-account/chatgpt/device')).json()).toMatchObject({ status: 'pending' })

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
    return
  }

  it('leaves no setting and no key behind, and touches nobody else', async () => {
    const leaving = await signUp('leaving')
    const staying = await signUp('staying')
    expect(await tablesNaming(leaving.id)).toEqual(Object.keys(ROWS))

    const deleted = await leaving.client.post('/api/auth/delete-user', { password: 'password12345' })

    expect(deleted.status).toBe(200)
    expect(await tablesNaming(leaving.id)).toEqual([])
    expect(await tablesNaming(staying.id)).toEqual(Object.keys(ROWS))
  })

  it('leaves no secret behind, and keeps what a shared canvas works with', async () => {
    const leaving = await signUp('leaving-secrets')
    const staying = await signUp('staying-secrets')
    const canvas = async (name: string) =>
      ((await (await leaving.client.post('/api/canvases', { name })).json()) as { id: string }).id
    const own = await canvas('Own')
    const shared = await canvas('Shared')
    const invited = await leaving.client.post(`/api/canvases/${shared}/members`, { email: 'staying-secrets@test.dev' })
    expect(invited.status).toBeLessThan(300)
    for (const { id, client } of [leaving, staying]) {
      for (const insert of Object.values(PERSONAL)) await database.pg.query(insert, [id])
      const hook = await client.post('/api/webhooks', { url: 'https://1.1.1.1/', events: ['comment.created'] })
      expect(hook.status).toBeLessThan(300)
    }
    /* `gone` was deleted before its secrets went with it */
    for (const id of [own, shared, 'gone']) {
      for (const insert of Object.values(ON_CANVAS)) await database.pg.query(insert, [id, leaving.id])
    }
    await database.pg.query(ON_CANVAS.github_connections, [shared, staying.id])
    await database.pg.query(ON_CANVAS.github_connections, [own, 'a former member'])
    const columns = async (query: string, parameters: string[]) =>
      (await database.pg.query(query, parameters)).map((row) => Object.values(row as object).join())
    const personal = (id: string) =>
      columns(
        `select 'integrations' from integrations where user_id = $1
         union all select 'webhooks' from webhooks where user_id = $1
         union all select 'tokens' from oauth_access_token where user_id = $1
         union all select 'consents' from oauth_consent where user_id = $1
         union all select 'models' from speech_custom_models where model->>'owner' = $1`,
        [id],
      )
    const everything = ['integrations', 'webhooks', 'tokens', 'consents', 'models']
    expect(await personal(leaving.id)).toEqual(everything)

    const deleted = await leaving.client.post('/api/auth/delete-user', { password: 'password12345' })

    expect(deleted.status).toBe(200)
    expect(await personal(leaving.id)).toEqual([])
    expect(await personal(staying.id)).toEqual(everything)
    const onCanvas = () =>
      columns(
        `select 'github', canvas_id, created_by from github_connections
         union all select 'hook', canvas_id, created_by from built_hooks
         union all select 'key', canvas_id, created_by from sync_keys
         union all select 'link', key_id, '' from sync_links
         union all select 'edge', key_id, '' from sync_edges`,
        [],
      )
    const left = [
      `github,${shared},${staying.id}`,
      `hook,${shared},${leaving.id}`,
      `key,${shared},${leaving.id}`,
      `link,s${shared},`,
      `edge,s${shared},`,
    ]
    /* the rows of a deleted canvas go in writes the answer does not wait for */
    await until(async () => (await onCanvas()).length <= left.length || undefined, 'the secrets of the canvas to go')
    expect(await onCanvas()).toEqual(left)
    expect((await staying.client.get(`/api/canvases/${shared}`)).status).toBe(200)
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

  it('keeps no access that was being created during the deletion', async () => {
    const leaving = await signUp('leaving-midway')
    const created = await leaving.client.post('/api/canvases', { name: 'Shared' })
    const { id: canvas } = (await created.json()) as { id: string }
    await signUp('staying-midway')
    await leaving.client.post(`/api/canvases/${canvas}/members`, { email: 'staying-midway@test.dev' })
    const held: (() => void)[] = []
    github.state.held = held
    const connecting = leaving.client.post(`/api/canvases/${canvas}/github`, { repo: 'o/r', token: 'pat' })
    await until(async () => held.length > 0 || undefined, 'GitHub is asked')
    let over = false
    const creating = (async () => {
      while (!over) {
        await leaving.client.post('/api/webhooks', { url: 'https://1.1.1.1/', events: ['comment.created'] })
        await leaving.client.post('/api/canvases', { name: 'Late' })
      }
    })()

    const deleted = await leaving.client.post('/api/auth/delete-user', { password: 'password12345' })
    over = true
    await creating
    delete github.state.held
    for (const answer of held) answer()

    expect(deleted.status).toBe(200)
    expect((await connecting).status).toBeGreaterThanOrEqual(400)
    expect(await database.pg.query('select 1 from github_connections where created_by = $1', [leaving.id])).toEqual([])
    expect(await database.pg.query('select 1 from webhooks where user_id = $1', [leaving.id])).toEqual([])
    await until(
      async () =>
        !(await database.pg.query("select 1 from canvases where owner_id = $1 and name = 'Late'", [leaving.id]))
          .length || undefined,
      'the canvases made meanwhile are gone',
    )
  })

  it('refuses to share a canvas while its secrets are being deleted for the account', async () => {
    const leaving = await signUp('closing-owner')
    const staying = await signUp('closing-friend')
    const created = await leaving.client.post('/api/canvases', { name: 'Closing' })
    const { id: canvas } = (await created.json()) as { id: string }
    expect((await leaving.client.post(`/api/canvases/${canvas}/sync-keys`, { name: 'keep' })).status).toBe(200)
    await database.pg.query('create sequence hold_keys_seq')
    await database.pg.query(
      `create function hold_keys() returns trigger language plpgsql as $$
       begin
         if old.canvas_id = '${canvas}' then
           perform nextval('hold_keys_seq');
           perform pg_sleep(0.3);
         end if;
         return old;
       end $$`,
    )
    await database.pg.query(
      'create trigger hold_keys before delete on sync_keys for each row execute function hold_keys()',
    )
    try {
      const deletion = leaving.client.post('/api/auth/delete-user', { password: 'password12345' })
      await until(async () => {
        const [row] = await database.pg.query<{ is_called: boolean; last_value: string }>(
          'select is_called, last_value from hold_keys_seq',
        )
        /* once in the preflight transaction, once when the deletion really runs */
        return (row?.is_called && Number(row.last_value) >= 2) || undefined
      }, 'the key of the canvas is being deleted')
      const invited = await leaving.client.post(`/api/canvases/${canvas}/members`, {
        email: 'closing-friend@test.dev',
      })
      const deleted = await deletion
      const read = await staying.client.get(`/api/canvases/${canvas}`)
      expect([404, 401]).toContain(invited.status)
      expect([deleted.status, read.status]).toEqual([200, 404])
      await until(
        async () => !(await database.pg.query('select 1 from canvases where id = $1', [canvas])).length || undefined,
        'the canvas row to go',
      )
      expect(await database.pg.query('select 1 from sync_keys where canvas_id = $1', [canvas])).toEqual([])
    } finally {
      await database.pg.query('drop trigger if exists hold_keys on sync_keys')
      await database.pg.query('drop function if exists hold_keys()')
      await database.pg.query('drop sequence if exists hold_keys_seq')
    }
  })

  it('keeps every canvas when a secret of one cannot be deleted', async () => {
    const { client, id } = await signUp('refused-second')
    const first = ((await (await client.post('/api/canvases', { name: 'First private' })).json()) as { id: string }).id
    const second = ((await (await client.post('/api/canvases', { name: 'Second private' })).json()) as { id: string })
      .id
    await database.pg.query(ON_CANVAS.sync_keys, [first, id])
    await database.pg.query(ON_CANVAS.sync_keys, [second, id])
    await database.pg.query(
      `create function refuse_second() returns trigger language plpgsql as $$
       begin
         if old.canvas_id = '${second}' then raise exception 'refused'; end if;
         return old;
       end $$`,
    )
    await database.pg.query(
      'create trigger refuse_second before delete on sync_keys for each row execute function refuse_second()',
    )
    const failed = await client.post('/api/auth/delete-user', { password: 'password12345' })
    await database.pg.query('drop trigger refuse_second on sync_keys')
    await database.pg.query('drop function refuse_second()')
    const statuses = await Promise.all(
      ['/api/me', `/api/canvases/${first}`, `/api/canvases/${second}`].map(
        async (path) => (await client.get(path)).status,
      ),
    )
    const friend = await signUp('after-failure')
    const invited = await client.post(`/api/canvases/${second}/members`, { email: 'after-failure@test.dev' })
    const rows = await database.pg.query('select 1 from canvases where id in ($1, $2)', [first, second])
    const retried = await client.post('/api/auth/delete-user', { password: 'password12345' })
    const keys = await friend.client.get(`/api/canvases/${second}/sync-keys`)

    expect([failed.status, ...statuses]).toEqual([500, 200, 200, 200])
    expect(rows).toHaveLength(2)
    expect([invited.status, retried.status, keys.status]).toEqual([200, 200, 200])
    expect(await keys.json()).toHaveLength(1)
  })

  it.each(['integrations', 'github_connections'])(
    'keeps its canvases and workspace access when deleting its %s is refused',
    async (table) => {
      const owner = await signUp(`refused-${table}`)
      const guest = await signUp(`guest-refused-${table}`)
      const workspace = (await (await guest.client.post('/api/workspaces', { name: 'Team' })).json()) as { id: string }
      expect(
        (await guest.client.post(`/api/workspaces/${workspace.id}/members`, { email: `refused-${table}@test.dev` }))
          .status,
      ).toBeLessThan(300)
      const make = async (client: typeof owner.client, name: string, workspaceId?: string) =>
        ((await (await client.post('/api/canvases', { name, workspaceId })).json()) as { id: string }).id
      const first = await make(owner.client, 'Design')
      const second = await make(owner.client, 'Prototype')
      const shared = await make(owner.client, 'Shared')
      const team = await make(guest.client, 'Team board', workspace.id)
      expect(
        (
          await owner.client.post(`/api/canvases/${shared}/members`, {
            email: `guest-refused-${table}@test.dev`,
          })
        ).status,
      ).toBe(200)
      if (table === 'integrations') await database.pg.query(PERSONAL.integrations, [owner.id])
      else await database.pg.query(ON_CANVAS.github_connections, [shared, owner.id])
      await database.pg.query(
        "create function refuse_personal() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$",
      )
      await database.pg.query(
        `create trigger refuse_personal before delete on ${table} for each row execute function refuse_personal()`,
      )
      const failed = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })
      await database.pg.query('drop function refuse_personal() cascade')
      const statuses = await Promise.all(
        [
          owner.client.get('/api/me'),
          owner.client.get(`/api/canvases/${first}`),
          owner.client.get(`/api/canvases/${second}`),
          owner.client.get(`/api/canvases/${team}`),
          guest.client.get(`/api/canvases/${shared}`),
          guest.client.get(`/api/canvases/${team}`),
        ].map(async (request) => (await request).status),
      )
      const rows = await database.pg.query('select 1 from canvases where id in ($1, $2)', [first, second])
      const seats = await database.pg.query('select 1 from workspace_members where user_id = $1', [owner.id])
      const retried = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })

      expect([failed.status, ...statuses]).toEqual([500, 200, 200, 200, 200, 200, 200])
      expect(rows).toHaveLength(2)
      expect(seats).toHaveLength(1)
      expect(retried.status).toBe(200)
    },
  )

  it.each(['session', 'account', 'user'])(
    'keeps the account and its access when Better Auth cannot delete its %s row',
    async (table) => {
      const owner = await signUp(`auth-refused-${table}`)
      const guest = await signUp(`guest-auth-refused-${table}`)
      const workspace = (await (await guest.client.post('/api/workspaces', { name: 'Team' })).json()) as { id: string }
      expect(
        (
          await guest.client.post(`/api/workspaces/${workspace.id}/members`, {
            email: `auth-refused-${table}@test.dev`,
          })
        ).status,
      ).toBeLessThan(300)
      const make = async (client: typeof owner.client, name: string, workspaceId?: string) =>
        ((await (await client.post('/api/canvases', { name, workspaceId })).json()) as { id: string }).id
      const first = await make(owner.client, 'Design')
      const second = await make(owner.client, 'Prototype')
      const team = await make(guest.client, 'Team board', workspace.id)
      await database.pg.query(
        "create function refuse_auth() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$",
      )
      await database.pg.query(
        `create trigger refuse_auth before delete on "${table}" for each row execute function refuse_auth()`,
      )
      const failed = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })
      await database.pg.query('drop function refuse_auth() cascade')
      const fresh = new Client(server)
      const login = await fresh.post('/api/auth/sign-in/email', {
        email: `auth-refused-${table}@test.dev`,
        password: 'password12345',
      })
      const active = login.ok ? fresh : owner.client
      const statuses = await Promise.all(
        [
          active.get('/api/me'),
          active.get(`/api/canvases/${first}`),
          active.get(`/api/canvases/${second}`),
          active.get(`/api/canvases/${team}`),
          guest.client.get(`/api/canvases/${team}`),
        ].map(async (request) => (await request).status),
      )
      const rows = await database.pg.query('select 1 from canvases where id in ($1, $2)', [first, second])
      const seats = await database.pg.query('select 1 from workspace_members where user_id = $1', [owner.id])

      expect([failed.status, login.status, ...statuses]).toEqual([500, 200, 200, 200, 200, 200, 200])
      expect(rows).toHaveLength(2)
      expect(seats).toHaveLength(1)
      expect(await tablesNaming(owner.id)).toEqual(Object.keys(ROWS))
    },
  )

  it.each(['session', 'user', 'workspace_members'])(
    'rolls everything back when Postgres refuses %s at commit',
    async (table) => {
      const owner = await signUp(`commit-refused-${table}`)
      const guest = await signUp(`guest-commit-refused-${table}`)
      const workspace = (await (await guest.client.post('/api/workspaces', { name: 'Team' })).json()) as { id: string }
      expect(
        (
          await guest.client.post(`/api/workspaces/${workspace.id}/members`, {
            email: `commit-refused-${table}@test.dev`,
          })
        ).status,
      ).toBeLessThan(300)
      const first = ((await (await owner.client.post('/api/canvases', { name: 'Design' })).json()) as { id: string }).id
      const second = (
        (await (await owner.client.post('/api/canvases', { name: 'Prototype' })).json()) as { id: string }
      ).id
      const team = (
        (await (
          await guest.client.post('/api/canvases', { name: 'Team board', workspaceId: workspace.id })
        ).json()) as {
          id: string
        }
      ).id
      await database.pg.query(
        "create function refuse_commit() returns trigger language plpgsql as $$ begin raise exception 'refused at commit'; end $$",
      )
      await database.pg.query(
        `create constraint trigger refuse_commit after delete on "${table}" deferrable initially deferred for each row execute function refuse_commit()`,
      )
      const failed = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })
      await database.pg.query('drop function refuse_commit() cascade')
      const fresh = new Client(server)
      const login = await fresh.post('/api/auth/sign-in/email', {
        email: `commit-refused-${table}@test.dev`,
        password: 'password12345',
      })
      const active = login.ok ? fresh : owner.client
      const statuses = await Promise.all(
        [
          active.get('/api/me'),
          active.get(`/api/canvases/${first}`),
          active.get(`/api/canvases/${second}`),
          active.get(`/api/canvases/${team}`),
          guest.client.get(`/api/canvases/${team}`),
        ].map(async (request) => (await request).status),
      )
      const rows = await database.pg.query('select 1 from canvases where id in ($1, $2)', [first, second])
      const seats = await database.pg.query('select 1 from workspace_members where user_id = $1', [owner.id])

      expect([failed.status, login.status, ...statuses]).toEqual([500, 200, 200, 200, 200, 200, 200])
      expect(rows).toHaveLength(2)
      expect(seats).toHaveLength(1)
    },
  )

  it('keeps a copied canvas when Postgres refuses to delete it, then deletes on a second try', async () => {
    const owner = await signUp('copy-refused')
    const source = (await (await owner.client.post('/api/canvases', { name: 'Source' })).json()) as { id: string }
    expect((await owner.client.post(`/api/canvases/${source.id}/frames`, { name: 'original' })).status).toBe(200)
    const copied = await owner.client.post(`/api/canvases/${source.id}/duplicate`)
    expect(copied.status).toBe(200)
    const copy = (await copied.json()) as { id: string }
    await database.pg.query(
      `create function refuse_copy() returns trigger language plpgsql as $$
       begin
         if old.id = '${copy.id}' then raise exception 'copy refused'; end if;
         return old;
       end $$`,
    )
    await database.pg.query(
      'create trigger refuse_copy before delete on canvases for each row execute function refuse_copy()',
    )
    const failed = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })
    const people = await database.pg.query('select 1 from "user" where id = $1', [owner.id])
    const rows = await database.pg.query('select 1 from canvases where id = $1', [copy.id])
    const frames = await database.pg.query('select 1 from frames where canvas_id = $1', [copy.id])
    await database.pg.query('drop function refuse_copy() cascade')
    const retried = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })

    expect([failed.status, people.length, rows.length, frames.length]).toEqual([500, 1, 1, 1])
    expect(retried.status).toBe(200)
    expect(await database.pg.query('select 1 from canvases where id = $1', [copy.id])).toEqual([])
  })

  it('keeps the Slack and Linear installations when the deletion is refused at commit, then deletes all', async () => {
    const owner = await signUp('agents-refused')
    await database.pg.query(
      "insert into slack_installations (team_id,user_id,bot_user_id,name,bot_token,connected_at) values ('T',$1,'B','test','fake',1)",
      [owner.id],
    )
    await database.pg.query(
      "insert into linear_installations (organization_id,user_id,app_user_id,name,access_token,refresh_token,expires_at,connected_at) values ('O',$1,'A','test','fake','fake',9999999999999,1)",
      [owner.id],
    )
    const tables = ['agent_preferences', 'agent_keys', 'model_accounts', 'slack_installations', 'linear_installations']
    const snapshot = async () =>
      Promise.all(
        tables.map(
          async (table) => (await database.pg.query(`select 1 from ${table} where user_id = $1`, [owner.id])).length,
        ),
      )
    const before = await snapshot()
    await database.pg.query('create sequence refused_at_commit')
    await database.pg.query(
      "create function fail_at_commit() returns trigger language plpgsql as $$ begin perform nextval('refused_at_commit'); raise exception 'refused'; end $$",
    )
    await database.pg.query(
      'create constraint trigger fail_at_commit after delete on "user" deferrable initially deferred for each row execute function fail_at_commit()',
    )
    const failed = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })
    await database.pg.query('drop function fail_at_commit() cascade')
    const after = await snapshot()
    const me = await owner.client.get('/api/me')
    const retried = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })
    const last = await snapshot()

    expect([failed.status, me.status, retried.status]).toEqual([500, 200, 200])
    expect(after).toEqual(before)
    expect(last.every((rows) => rows === 0)).toBe(true)
  })

  it('answers 200 and deletes no auth row twice after the transaction committed', async () => {
    const owner = await signUp('once-deleted')
    await database.pg.query('create sequence second_auth_delete')
    await database.pg.query(
      `create function refuse_after_commit() returns trigger language plpgsql as $$
       begin
         if pg_trigger_depth() = 1 and not exists (select 1 from "user" where email = 'once-deleted@test.dev') then
           perform nextval('second_auth_delete');
           raise exception 'post-commit delete';
         end if;
         return null;
       end $$`,
    )
    await database.pg.query(
      'create trigger refuse_after_commit before delete on "session" for each statement execute function refuse_after_commit()',
    )
    const deleted = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })
    await database.pg.query('drop function refuse_after_commit() cascade')
    const [attempts] = await database.pg.query<{ is_called: boolean }>('select is_called from second_auth_delete')
    const users = await database.pg.query('select 1 from "user" where id = $1', [owner.id])

    expect(deleted.status).toBe(200)
    expect(users).toEqual([])
    expect(attempts?.is_called).toBe(false)
  })

  it('stops serving a deleted private canvas that was opened by link', async () => {
    const owner = await signUp('cache-owner')
    const guest = await signUp('cache-guest')
    const created = (await (await owner.client.post('/api/canvases', { name: 'Linked' })).json()) as { id: string }
    expect(
      (await owner.client.post(`/api/canvases/${created.id}/frames`, { name: 'secretframe', html: '<p>SECRET</p>' }))
        .status,
    ).toBe(200)
    expect((await owner.client.patch(`/api/canvases/${created.id}`, { linkAccess: 'view' })).status).toBe(200)
    expect((await guest.client.get(`/api/canvases/${created.id}`)).status).toBe(200)
    expect((await guest.client.get(`/api/canvases/${created.id}`)).status).toBe(200)
    const deleted = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })

    expect(deleted.status).toBe(200)
    await until(
      async () => (await guest.client.get(`/api/canvases/${created.id}`)).status === 404 || undefined,
      'the deleted canvas to stop being served',
      5000,
    )
    expect(await database.pg.query('select 1 from canvases where id = $1', [created.id])).toEqual([])
  }, 60_000)

  it('says so when a secret of a canvas cannot be deleted, and can be asked again', async () => {
    const { client, id } = await signUp('refused')
    const created = await client.post('/api/canvases', { name: 'Own' })
    const { id: canvas } = (await created.json()) as { id: string }
    await database.pg.query(ON_CANVAS.built_hooks, [canvas, id])
    await database.pg.query(
      "create function refuse() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$",
    )
    await database.pg.query('create trigger refuse before delete on built_hooks for each row execute function refuse()')

    const refused = await client.post('/api/auth/delete-user', { password: 'password12345' })
    const still = await client.get(`/api/canvases/${canvas}`)
    await database.pg.query('drop function refuse cascade')
    const deleted = await client.post('/api/auth/delete-user', { password: 'password12345' })

    expect([refused.status, still.status, deleted.status]).toEqual([500, 200, 200])
    expect(await database.pg.query('select 1 from built_hooks where canvas_id = $1', [canvas])).toEqual([])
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
