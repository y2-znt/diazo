import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import { boot, Client, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'

const binary = rustBinary()
const postgres = process.env.EMBEDDED_POSTGRES_BIN
const password = 'password12345'

/** Rust writes under `set local statement_timeout = '4s'`; Node sets none. */
const RECORD = `
  create table session_writers (op text, writer text, user_id text);
  create function record_session_writer() returns trigger language plpgsql as $$
  begin
    insert into session_writers values (
      tg_op,
      case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end,
      coalesce(new.user_id, old.user_id));
    return coalesce(new, old);
  end $$;
  create trigger record_session_writer after insert or update or delete on session
    for each row execute function record_session_writer();
`

describe.skipIf(!binary || !postgres)('session writes moved to Rust', () => {
  let dir: string
  let front: string
  let db: pg.Client
  let trial: Server
  let plain: Server
  let env: Record<string, string>

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-session-writes-'))
    const url = await startEmbedded(postgres!, path.join(dir, 'pg'), async () => {})
    db = new pg.Client(url)
    await db.connect()
    front = path.join(dir, 'front')
    symlinkSync(path.resolve(binary!), front)
    env = {
      DATABASE_URL: url,
      EMBEDDED_POSTGRES_BIN: '',
      SMTP_HOST: '',
      BETTER_AUTH_SECRET: 'session-writes-test-secret-no-production',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    }
    plain = await boot(env, undefined, inject('templateDir'))
    trial = await boot(
      { ...env, RUST_SERVER_BIN: front, DIAZO_TEST_SESSION_WRITES: '1' },
      undefined,
      inject('templateDir'),
    )
    await db.query(RECORD)
  }, 90_000)

  afterAll(async () => {
    trial?.stop()
    plain?.stop()
    await Promise.all([trial?.stopped, plain?.stopped])
    await db?.end()
    await stopEmbedded()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  const userId = async (email: string) =>
    (await db.query<{ id: string }>('select id from "user" where email = $1', [email])).rows[0]?.id
  const sessions = async (email: string) =>
    (
      await db.query(
        'select s.* from session s join "user" u on u.id = s.user_id where u.email = $1 order by s.created_at',
        [email],
      )
    ).rows
  const writers = async (email: string) =>
    (
      await db.query<{ op: string; writer: string }>('select op, writer from session_writers where user_id = $1', [
        await userId(email),
      ])
    ).rows.map(({ op, writer }) => `${op} ${writer}`)
  const signIn = async (server: Server, email: string, secret = password) => {
    const person = new Client(server)
    const answer = await person.post('/api/auth/sign-in/email', { email, password: secret })
    return { person, answer }
  }
  const whoIs = async (server: Server, person: Client) => {
    const res = await fetch(`${server.base}/api/auth/get-session?disableRefresh=true`, {
      headers: { cookie: person.header() },
    })
    return ((await res.json()) as { user: { email: string } } | null)?.user.email ?? null
  }
  const signUp = async (email: string) => {
    await new Client(plain).signUp(email, 'Session writes')
    await db.query('delete from session where user_id = $1', [await userId(email)])
    await db.query('delete from session_writers where user_id = $1', [await userId(email)])
  }
  async function withRustGone(run: () => Promise<void>) {
    renameSync(front, `${front}.offline`)
    try {
      execFileSync('pkill', ['-KILL', '-f', front])
      await sleep(500)
      await run()
    } finally {
      renameSync(`${front}.offline`, front)
    }
    await expect
      .poll(async () => (await signIn(trial, 'same-row@test.dev')).answer.status, { timeout: 60_000, interval: 1_000 })
      .toBe(200)
  }
  const versionsSecret = () => readFileSync(path.join(dir, 'versions')).subarray(8, 72).toString('latin1')
  const externalIPv4 = () =>
    Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && !entry.internal && entry.family === 'IPv4')?.address

  it('writes the same row as Node, and each server reads the other one', async () => {
    const email = 'same-row@test.dev'
    await signUp(email)
    const node = await signIn(plain, email)
    const rust = await signIn(trial, email)
    expect([node.answer.status, rust.answer.status]).toEqual([200, 200])
    expect(await writers(email)).toEqual(['INSERT node', 'INSERT rust'])

    const [first, second] = await sessions(email)
    const shape = (row: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value === null ? null : typeof value]))
    expect(shape(second!)).toEqual(shape(first!))
    expect(second!.user_agent).toBe(first!.user_agent)
    expect(second!.ip_address).toBe(first!.ip_address)
    const lifetime = (row: Record<string, unknown>) =>
      Math.round(((row.expires_at as Date).getTime() - (row.created_at as Date).getTime()) / 60_000)
    expect(lifetime(second!)).toBe(lifetime(first!))

    expect(await whoIs(plain, rust.person)).toBe(email)
    expect(await whoIs(trial, node.person)).toBe(email)
  })

  it('renews, lists, revokes and signs out through Rust', async () => {
    const email = 'lifecycle@test.dev'
    await signUp(email)
    const { person } = await signIn(trial, email)
    const other = (await signIn(trial, email)).person
    const third = (await signIn(trial, email)).person

    await db.query("update session set expires_at = now() at time zone 'utc' + interval '1 hour' where user_id = $1", [
      await userId(email),
    ])
    await db.query('delete from session_writers')
    const renewed = await person.req('/api/auth/get-session')
    expect(renewed.status).toBe(200)
    expect(await writers(email)).toEqual(['UPDATE rust'])
    const latest = Math.max(...(await sessions(email)).map((row) => (row.expires_at as Date).getTime()))
    expect(latest - Date.now()).toBeGreaterThan(5 * 24 * 60 * 60 * 1000)

    const token = (await sessions(email))[1]!.token as string
    expect((await person.post('/api/auth/revoke-session', { token })).status).toBe(200)
    expect(await whoIs(plain, other)).toBeNull()
    expect((await person.post('/api/auth/revoke-other-sessions')).status).toBe(200)
    expect(await whoIs(plain, third)).toBeNull()
    expect(await sessions(email)).toHaveLength(1)

    const changed = await person.post('/api/auth/change-password', {
      currentPassword: password,
      newPassword: 'another-password-12345',
      revokeOtherSessions: true,
    })
    expect(changed.status).toBe(200)
    expect(await sessions(email)).toHaveLength(1)
    expect((await person.post('/api/auth/revoke-sessions')).status).toBe(200)
    expect(await sessions(email)).toHaveLength(0)

    const again = await signIn(trial, email, 'another-password-12345')
    expect((await again.person.post('/api/auth/sign-out')).status).toBe(200)
    expect(await sessions(email)).toHaveLength(0)
    expect((await writers(email)).filter((write) => write.endsWith('node'))).toEqual([])
  })

  it('sends sign-up, impersonation and ban through Rust, and keeps account deletion on Node', async () => {
    const email = 'signed-up@test.dev'
    await new Client(trial).signUp(email, 'Signed up')
    expect(await writers(email)).toEqual(['INSERT rust'])

    const boss = 'boss@test.dev'
    await signUp(boss)
    await db.query(`update "user" set role = 'admin' where email = $1`, [boss])
    const admin = (await signIn(trial, boss)).person
    const id = await userId(email)

    await db.query('delete from session_writers')
    expect((await admin.post('/api/auth/admin/impersonate-user', { userId: id })).status).toBe(200)
    expect((await sessions(email)).map((row) => row.impersonated_by)).toContain(await userId(boss))
    expect((await admin.post('/api/auth/admin/stop-impersonating')).status).toBe(200)
    expect(await writers(email)).toEqual(['INSERT rust', 'DELETE rust'])

    await db.query('delete from session_writers')
    expect((await admin.post('/api/auth/admin/ban-user', { userId: id })).status).toBe(200)
    expect(await sessions(email)).toHaveLength(0)
    expect(await writers(email)).toEqual(['DELETE rust'])

    const leaving = 'leaving@test.dev'
    await signUp(leaving)
    const { person } = await signIn(trial, leaving)
    const gone = await userId(leaving)
    await db.query('delete from session_writers')
    expect((await person.post('/api/auth/delete-user', { password })).status).toBe(200)
    const writes = await db.query('select op, writer from session_writers where user_id = $1', [gone])
    expect(writes.rows).toEqual([{ op: 'DELETE', writer: 'node' }])
  })

  it('refuses the internal write without the secret, off loopback or with an unknown shape', async () => {
    const body = JSON.stringify({ op: 'delete_user', user_id: 'nobody' })
    const loopback = `http://127.0.0.1:${trial.port}/internal/session/writes`
    for (const headers of [{}, { 'x-diazo-secret': 'wrong' }] as Record<string, string>[]) {
      const res = await fetch(loopback, { method: 'POST', headers, body })
      expect(res.status).toBe(404)
    }
    const secret = { 'x-diazo-secret': versionsSecret() }
    expect(
      (await fetch(loopback, { method: 'POST', headers: secret, body: JSON.stringify({ op: 'probe' }) })).status,
    ).toBe(200)
    expect(
      (await fetch(loopback, { method: 'POST', headers: secret, body: JSON.stringify({ op: 'unknown_shape' }) }))
        .status,
    ).toBe(400)
    const external = externalIPv4()
    if (external) {
      const res = await fetch(`http://${external}:${trial.port}/internal/session/writes`, {
        method: 'POST',
        headers: secret,
        body: JSON.stringify({ op: 'probe' }),
      })
      expect(res.status).toBe(404)
    }
  })

  it('leaves no session and no cookie when Postgres refuses the row', async () => {
    const email = 'refused@test.dev'
    await signUp(email)
    await db.query(`
      create function refuse_session() returns trigger language plpgsql as
        $$ begin raise exception 'test: refused'; end $$;
      create trigger refuse_session before insert on session for each row execute function refuse_session();
    `)
    try {
      const refused = await signIn(trial, email)
      expect(refused.answer.ok).toBe(false)
      expect(refused.person.header()).not.toContain('better-auth.session_token=')
      expect(await sessions(email)).toHaveLength(0)
    } finally {
      await db.query('drop trigger refuse_session on session; drop function refuse_session()')
    }
    expect((await signIn(trial, email)).answer.status).toBe(200)
  })

  it('keeps the session and the cookie when sign-out cannot reach Rust, then recovers', async () => {
    const email = 'away@test.dev'
    await signUp(email)
    const { person } = await signIn(trial, email)
    const before = await sessions(email)
    await withRustGone(async () => {
      expect((await signIn(trial, email)).answer.status).toBe(503)
      const out = await person.post('/api/auth/sign-out')
      expect(out.status).toBe(503)
      expect(out.headers.getSetCookie()).toEqual([])
      expect(await sessions(email)).toEqual(before)
      expect((await writers(email)).filter((write) => write.endsWith('node'))).toEqual([])
    })
    expect(await whoIs(trial, person)).toBe(email)
    expect((await person.post('/api/auth/sign-out')).status).toBe(200)
    expect(await sessions(email)).toHaveLength(0)
  }, 90_000)

  it('refuses ban, password change and sign-up with 503 before any write while Rust is away', async () => {
    const victim = 'refuse-victim@test.dev'
    const changer = 'refuse-changer@test.dev'
    const boss = 'refuse-boss@test.dev'
    for (const email of [victim, changer, boss]) await signUp(email)
    await db.query(`update "user" set role = 'admin' where email = $1`, [boss])
    const admin = (await signIn(trial, boss)).person
    const person = (await signIn(trial, changer)).person
    const victimId = await userId(victim)
    const changerSessions = await sessions(changer)
    const victimSessions = await sessions(victim)
    await withRustGone(async () => {
      const banned = await admin.post('/api/auth/admin/ban-user', { userId: victimId })
      expect(banned.status).toBe(503)
      const [victimRow] = (await db.query('select banned from "user" where id = $1', [victimId])).rows
      expect(Boolean(victimRow?.banned)).toBe(false)
      expect(await sessions(victim)).toEqual(victimSessions)

      const changed = await person.post('/api/auth/change-password', {
        currentPassword: password,
        newPassword: 'brand-new-password-1',
        revokeOtherSessions: true,
      })
      expect(changed.status).toBe(503)
      expect(await sessions(changer)).toEqual(changerSessions)

      const signedUp = await new Client(trial).post('/api/auth/sign-up/email', {
        email: 'refuse-ghost@test.dev',
        password,
        name: 'Ghost',
      })
      expect(signedUp.status).toBe(503)
      expect((await db.query(`select 1 from "user" where email = $1`, ['refuse-ghost@test.dev'])).rows).toEqual([])
      expect(
        (
          await db.query(`select 1 from account a join "user" u on u.id = a.user_id where u.email = $1`, [
            'refuse-ghost@test.dev',
          ])
        ).rows,
      ).toEqual([])
    })
    expect((await signIn(trial, changer, password)).answer.status).toBe(200)
    expect((await signIn(trial, changer, 'brand-new-password-1')).answer.status).toBe(401)
    expect((await signIn(trial, victim, password)).answer.status).toBe(200)
  }, 120_000)

  it('answers 503 on /api/canvases when Rust is away and a session must renew or be cleaned up', async () => {
    const emails = ['fresh@test.dev', 'due@test.dev', 'expired@test.dev']
    for (const email of emails) await signUp(email)
    const fresh = (await signIn(trial, emails[0]!)).person
    const due = (await signIn(trial, emails[1]!)).person
    const expired = (await signIn(trial, emails[2]!)).person
    await db.query(`update session set expires_at = now() at time zone 'utc' + interval '1 hour' where user_id = $1`, [
      await userId(emails[1]!),
    ])
    await db.query(`update session set expires_at = now() at time zone 'utc' - interval '1 hour' where user_id = $1`, [
      await userId(emails[2]!),
    ])
    const dueBefore = await sessions(emails[1]!)
    const expiredBefore = await sessions(emails[2]!)
    await withRustGone(async () => {
      expect((await fresh.get('/api/canvases')).status).toBe(200)
      expect((await due.get('/api/canvases')).status).toBe(503)
      expect((await expired.get('/api/canvases')).status).toBe(503)
    })
    expect(await sessions(emails[1]!)).toEqual(dueBefore)
    expect(await sessions(emails[2]!)).toEqual(expiredBefore)
  }, 120_000)

  const releaseBinary = binary?.replace(`${path.sep}debug${path.sep}`, `${path.sep}release${path.sep}`)
  it.skipIf(!releaseBinary || !existsSync(releaseBinary))(
    'answers 503 without writing when a release binary refuses the trial setting',
    async () => {
      await signUp('release-sign-in@test.dev')
      const server = await boot(
        {
          ...env,
          CANVAS_VERSIONS_FILE: path.join(dir, 'release-versions'),
          RUST_SERVER_BIN: releaseBinary!,
          DIAZO_TEST_SESSION_WRITES: '1',
        },
        undefined,
        inject('templateDir'),
      )
      try {
        const signedUp = await new Client(server).post('/api/auth/sign-up/email', {
          email: 'release-refused@test.dev',
          password,
          name: 'Release',
        })
        expect(signedUp.status).toBe(503)
        expect((await db.query(`select 1 from "user" where email = $1`, ['release-refused@test.dev'])).rows).toEqual([])
        const signedIn = await new Client(server).post('/api/auth/sign-in/email', {
          email: 'release-sign-in@test.dev',
          password,
        })
        expect(signedIn.status).toBe(503)
        expect(await sessions('release-sign-in@test.dev')).toEqual([])
      } finally {
        server.stop()
        await server.stopped
      }
    },
    60_000,
  )
})
