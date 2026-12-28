/*
 * What Rust writes on a Postgres that is slow or shared, which PGlite, with its
 * single connection, cannot show: a lock held by someone else, a commit that
 * takes long, two keys created at once.
 *
 * Needs the built binary in DIAZO_SERVER_BIN and the programs of Postgres:
 * EMBEDDED_POSTGRES_BIN=$(node scripts/fetch-postgres.mjs). Skipped without them.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'

const binary = rustBinary()
const bin = process.env.EMBEDDED_POSTGRES_BIN ?? ''

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

const WRITING = `select 1 from pg_locks where relation = $1::regclass and mode = 'RowExclusiveLock' and granted`
const FAVORITES = [{ provider: 'chatgpt', model: 'm' }]

describe.skipIf(!binary || !bin)('Rust on a slow Postgres', () => {
  let data: string
  let url: string
  let server: Server
  let database: pg.Client

  beforeAll(async () => {
    data = mkdtempSync(path.join(tmpdir(), 'diazo-slow-'))
    url = await startEmbedded(bin, data, async () => {})
    const env = {
      RUST_SERVER_BIN: path.resolve(binary as string),
      EMBEDDED_POSTGRES_BIN: '',
      DATABASE_URL: url,
      BETTER_AUTH_SECRET: 'slow-secret-slow-secret-slow-secret',
    }
    server = await boot(env, undefined, inject('templateDir'))
    database = new pg.Client(url)
    await database.connect()
    await database.query(
      `create function dawdle() returns trigger language plpgsql as $$ begin perform pg_sleep(6); return null; end $$`,
    )
  })

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.end()
    await stopEmbedded()
    if (data) rmSync(data, { recursive: true, force: true })
  })

  async function signUp(name: string) {
    const client = await new Client(server).signUp(`${name}@test.dev`, name)
    const { id } = (await (await client.get('/api/me')).json()) as { id: string }
    return { client, id }
  }

  const rowsOf = async (table: string, id: string) =>
    (await database.query(`select * from ${table} where user_id = $1`, [id])).rows as unknown[]

  /** While someone else holds `table`. Tells how many still wait for it at the end. */
  async function whileLocked(table: string, work: () => Promise<void>) {
    const holder = new pg.Client(url)
    await holder.connect()
    try {
      await holder.query(`begin; lock table ${table} in exclusive mode`)
      await work()
      const waiting = await database.query('select 1 from pg_locks where not granted')
      return waiting.rowCount
    } finally {
      await holder.end()
    }
  }

  /** While each commit that writes to `table` takes 6 s. */
  async function whileCommitsAreSlow<T>(table: string, work: () => Promise<T>) {
    await database.query(
      `create constraint trigger dawdle after insert or update or delete on ${table}
       deferrable initially deferred for each row execute function dawdle()`,
    )
    try {
      return await work()
    } finally {
      await database.query(`drop trigger dawdle on ${table}`)
    }
  }

  /** Makes each insert into `table` last, until the function is dropped. */
  const linger = (table: string, seconds: number) =>
    database.query(
      `create function linger() returns trigger language plpgsql as
         $$ begin perform pg_sleep(${seconds}); return new; end $$;
       create trigger linger before insert on ${table} for each row execute function linger()`,
    )

  it('leaves nothing waiting in Postgres, and writes nothing, once it answers that a setting is not saved', async () => {
    const { client, id } = await signUp('locked')
    const waiting = await whileLocked('agent_preferences', async () => {
      const answer = await client.put('/api/agent-preferences/favorites', { favorites: FAVORITES })
      expect(answer.status).toBe(500)
    })
    expect(waiting).toBe(0)
    expect(await rowsOf('agent_preferences', id)).toEqual([])
    expect((await client.put('/api/agent-preferences/favorites', { favorites: FAVORITES })).status).toBe(200)
  })

  it('keeps the settings of an account whose deletion fails', async () => {
    const { client, id } = await signUp('stays')
    await client.put('/api/agent-preferences/favorites', { favorites: FAVORITES })
    await client.post('/api/agent-keys', { name: 'CI' })
    const waiting = await whileLocked('agent_defaults', async () => {
      const refused = await client.post('/api/auth/delete-user', { password: 'password12345' })
      expect(refused.status).toBe(500)
    })
    expect(waiting).toBe(0)
    expect(await rowsOf('agent_preferences', id)).toHaveLength(1)
    expect(await rowsOf('agent_keys', id)).toHaveLength(1)
    expect((await client.get('/api/me')).status).toBe(200)
  })

  it('discards a model-account write blocked in Postgres', async () => {
    const { client, id } = await signUp('locked-model')
    const route = '/api/model-account/openrouter-key'
    const body = { apiKey: 'sk-or-local-test-never-sent' }
    const waiting = await whileLocked('model_accounts', async () => {
      expect((await client.post(route, body)).status).toBe(503)
    })
    expect(waiting).toBe(0)
    expect(await rowsOf('model_accounts', id)).toEqual([])
    expect((await client.post(route, body)).status).toBe(200)
    expect(await rowsOf('model_accounts', id)).toEqual([
      expect.objectContaining({ kind: 'openrouter-key', api_key: expect.stringMatching(/^enc:v1:/) }),
    ])
  })

  it('gives the secret of a key whose commit is slow', async () => {
    const { client, id } = await signUp('slow-key')
    const created = await whileCommitsAreSlow('agent_keys', () => client.post('/api/agent-keys', { name: 'CI' }))
    expect(created.status).toBe(200)
    expect(await created.json()).toMatchObject({ name: 'CI', secret: expect.stringMatching(/^dpk_/) as string })
    expect(await rowsOf('agent_keys', id)).toHaveLength(1)
  })

  it('deletes the account whose settings are slow to go', async () => {
    const { client, id } = await signUp('slow-leaver')
    await client.put('/api/agent-preferences/favorites', { favorites: FAVORITES })
    const deleted = await whileCommitsAreSlow('agent_preferences', () =>
      client.post('/api/auth/delete-user', { password: 'password12345' }),
    )
    expect(deleted.status).toBe(200)
    expect(await rowsOf('agent_preferences', id)).toEqual([])
    expect((await database.query('select 1 from "user" where id = $1', [id])).rowCount).toBe(0)
  })

  it('answers with what it saved, although the table can no longer be read', async () => {
    const { client } = await signUp('saved')
    const lastPick = { provider: 'chatgpt', model: 'm' }
    expect((await client.put('/api/agent-preferences/last-pick', { pick: lastPick })).status).toBe(200)
    const holder = new pg.Client(url)
    await holder.connect()
    await linger('agent_preferences', 1)
    try {
      const saving = client.put('/api/agent-preferences/favorites', { favorites: FAVORITES })
      await until(async () => (await database.query(WRITING, ['agent_preferences'])).rowCount === 1, 'the write')
      await holder.query('begin')
      /* granted as soon as the write is committed */
      const held = holder.query('lock table agent_preferences in access exclusive mode')
      const saved = await saving
      await held
      expect(saved.status).toBe(200)
      expect(await saved.json()).toEqual({ favorites: FAVORITES, lastPick })
    } finally {
      await holder.end()
      await database.query('drop function linger() cascade')
    }
  })

  it('removes a private canvas edited while its owner deletes the account', async () => {
    const { client, id } = await signUp('edited-during-deletion')
    const created = (await (await client.post('/api/canvases', { name: 'mine' })).json()) as { id: string }
    expect((await client.post(`/api/canvases/${created.id}/frames`, { name: 'f0', html: '<p>x</p>' })).status).toBe(200)
    await database.query('create sequence hold_owner_seq')
    await database.query(
      `create function hold_owner() returns trigger language plpgsql as $$
       begin
         if old.id = '${id}' then
           perform nextval('hold_owner_seq');
           perform pg_sleep(0.6);
         end if;
         return old;
       end $$`,
    )
    await database.query('create trigger hold_owner before delete on "user" for each row execute function hold_owner()')
    try {
      const deletion = client.post('/api/auth/delete-user', { password: 'password12345' })
      await until(async () => {
        const [row] = (await database.query('select is_called, last_value::int as n from hold_owner_seq')).rows as {
          is_called: boolean
          n: number
        }[]
        return (row?.is_called && row.n >= 2) || undefined
      }, 'the real deletion holds the user row')
      await Promise.all([
        client.patch(`/api/canvases/${created.id}`, { name: 'renamed late' }),
        client.post(`/api/canvases/${created.id}/frames`, { name: 'late frame', html: '<p>LATE</p>' }),
      ])
      const deleted = await deletion
      expect(deleted.status).toBe(200)
      await until(async () => {
        const canvases = await database.query('select 1 from canvases where id = $1', [created.id])
        const frames = await database.query('select 1 from frames where canvas_id = $1', [created.id])
        return (canvases.rowCount === 0 && frames.rowCount === 0) || undefined
      }, 'the late edits and the canvas to be gone')
    } finally {
      await database.query('drop function hold_owner() cascade')
    }
  })

  it('stops at 25 keys when they are created at once', async () => {
    const { client, id } = await signUp('limit')
    await database.query(
      `insert into agent_keys (user_id, id, secret_hash, name, start, created_at)
       select $1, 'seed' || n, 'hash' || n, 'seed', 'dpk_', n from generate_series(1, 24) n`,
      [id],
    )
    /* each insert lasts long enough for the others to count the keys before it */
    await linger('agent_keys', 0.2)
    try {
      const answers = await Promise.all(Array.from({ length: 4 }, () => client.post('/api/agent-keys', { name: 'CI' })))
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 400, 400, 400])
      expect(await rowsOf('agent_keys', id)).toHaveLength(25)
    } finally {
      await database.query('drop function linger() cascade')
    }
  })
})

describe.skipIf(!bin)('Node workspace writes on Postgres', () => {
  let data: string
  let url: string
  let server: Server
  let database: pg.Client

  beforeAll(async () => {
    data = mkdtempSync(path.join(tmpdir(), 'diazo-workspace-delete-'))
    url = await startEmbedded(bin, data, async () => {})
    server = await boot(
      { RUST_SERVER_BIN: '', EMBEDDED_POSTGRES_BIN: '', DATABASE_URL: url },
      undefined,
      inject('templateDir'),
    )
    database = new pg.Client(url)
    await database.connect()
  })

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.end()
    await stopEmbedded()
    if (data) rmSync(data, { recursive: true, force: true })
  })

  it('transfers a workspace when its owner leaves during a membership insert', async () => {
    const owner = await new Client(server).signUp('departing-owner@test.dev', 'Owner')
    const member = await new Client(server).signUp('incoming-member@test.dev', 'Member')
    const created = await owner.post('/api/workspaces', { name: 'Team' })
    expect(created.status).toBe(200)
    const { id: workspaceId } = (await created.json()) as { id: string }
    const { id: memberId } = (await (await member.get('/api/me')).json()) as { id: string }

    const holder = new pg.Client(url)
    await holder.connect()
    try {
      await holder.query('begin; select pg_advisory_xact_lock(42)')
      await database.query(
        `create function pause_membership() returns trigger language plpgsql as
         $$ begin perform pg_advisory_xact_lock(42); return new; end $$;
         create trigger pause_membership before insert on workspace_members
         for each row execute function pause_membership()`,
      )
      const joining = owner.post(`/api/workspaces/${workspaceId}/members`, { email: 'incoming-member@test.dev' })
      await until(async () => {
        const { rowCount } = await database.query("select 1 from pg_locks where locktype = 'advisory' and not granted")
        return rowCount || undefined
      }, 'the membership insert is blocked')
      const deleting = owner.post('/api/auth/delete-user', { password: 'password12345' })
      await new Promise((resolve) => setTimeout(resolve, 300))
      await holder.query('commit')
      expect((await joining).status).toBe(200)
      expect((await deleting).status).toBe(200)
      expect((await member.get(`/api/workspaces/${workspaceId}`)).status).toBe(200)
      const workspace = await database.query('select owner_id from workspaces where id = $1', [workspaceId])
      const members = await database.query('select user_id, role from workspace_members where workspace_id = $1', [
        workspaceId,
      ])
      expect(workspace.rows).toEqual([{ owner_id: memberId }])
      expect(members.rows).toEqual([{ user_id: memberId, role: 'owner' }])
    } finally {
      await holder.end()
      await database.query('drop function if exists pause_membership() cascade')
    }
  })

  it('refuses a departure and a demotion queued for the new owner', async () => {
    const owner = await new Client(server).signUp('old-owner@test.dev', 'Owner')
    const successor = await new Client(server).signUp('new-owner@test.dev', 'Successor')
    const admin = await new Client(server).signUp('remaining-admin@test.dev', 'Admin')
    const team = await owner.post('/api/workspaces', { name: 'Succession' })
    expect(team.status).toBe(200)
    const { id } = (await team.json()) as { id: string }
    const route = `/api/workspaces/${id}/members`
    expect((await owner.post(route, { email: 'new-owner@test.dev', role: 'admin' })).status).toBe(200)
    expect((await owner.post(route, { email: 'remaining-admin@test.dev', role: 'admin' })).status).toBe(200)
    const { id: successorId } = (await (await successor.get('/api/me')).json()) as { id: string }

    await database.query('update workspace_members set added_at = 0 where workspace_id = $1 and user_id = $2', [
      id,
      successorId,
    ])

    await database.query(
      `create function pause_account_delete() returns trigger language plpgsql as
       $$ begin perform pg_sleep(0.8); return old; end $$;
       create trigger pause_account_delete before delete on "user"
       for each row execute function pause_account_delete()`,
    )
    try {
      const deleting = owner.post('/api/auth/delete-user', { password: 'password12345' })
      await until(async () => {
        const { rowCount } = await database.query("select 1 from pg_stat_activity where wait_event = 'PgSleep'")
        return rowCount || undefined
      }, 'the account deletion is under way')
      const [leaving, demoting] = await Promise.all([
        successor.delete(`${route}/${successorId}`),
        admin.patch(`${route}/${successorId}`, { role: 'member' }),
      ])
      expect((await deleting).status).toBe(200)
      expect(leaving.status).toBe(400)
      expect(demoting.status).toBe(400)
      expect((await database.query('select owner_id from workspaces where id = $1', [id])).rows).toEqual([
        { owner_id: successorId },
      ])
      expect(
        (
          await database.query('select role from workspace_members where workspace_id = $1 and user_id = $2', [
            id,
            successorId,
          ])
        ).rows,
      ).toEqual([{ role: 'owner' }])
    } finally {
      await database.query('drop function pause_account_delete() cascade')
    }
  })
})
