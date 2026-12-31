/*
 * DIA-208 under CANVAS_OWNER=rust: a real chat turn goes from the Rust route
 * to the Node worker and back, answers a waiting run, and every row of
 * chat_messages is written by Rust, never by Node.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres, type TestDatabase } from './realPostgres.ts'
import { hang, StubModel, StubRefusal } from './stubModel.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = Boolean(binary && (url || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-chat-owner-secret-for-tests'
const SECRET = Buffer.alloc(64, 'b')
const PASSWORD = 'password12345'

describe.skipIf(!available)('canvas chat under CANVAS_OWNER=rust', () => {
  let local: LocalPostgres | undefined
  let stub: StubModel
  let dir: string

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    stub = await StubModel.start()
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-chat-owner-'))
  }, 120_000)
  afterAll(async () => {
    await stub?.stop()
    await local?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  let fileCount = 0
  function versionsFile(): string {
    const file = path.join(dir, `versions-${++fileCount}`)
    writeFileSync(file, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 65_536)]))
    return file
  }
  const nodeEnv = (db: TestDatabase, file: string, extra: Record<string, string> = {}) => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH,
    CANVAS_VERSIONS_FILE: file,
    CANVAS_OWNER: 'rust',
    RUST_SERVER_BIN: BIN,
    RESIDENT_TASK_LIMIT: '25',
    DOOP_RUNNER_LEASE_MS: '1200',
    ...stub.tierEnv(),
    ...extra,
  })
  async function signIn(server: Server, email: string, name: string): Promise<Client> {
    const client = new Client(server)
    const res = await client.post('/api/auth/sign-up/email', { email, password: PASSWORD, name })
    if (res.status !== 200) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`)
    return client
  }
  async function freshDatabase(): Promise<TestDatabase> {
    return startPostgresDatabase(url || local!.url)
  }
  async function auditChatWriters(db: TestDatabase) {
    await db.pg.query('create table writer_audit (tbl text, op text, writer text)')
    await db.pg.query(
      `create function record_writer() returns trigger language plpgsql as $$
       begin
         insert into writer_audit values (
           tg_table_name,
           tg_op,
           case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end);
         return coalesce(new, old);
       end $$`,
    )
    await db.pg.query(
      `create trigger writer_audit after insert or update or delete on chat_messages
       for each row execute function record_writer()`,
    )
  }
  async function chatWriters(db: TestDatabase): Promise<string[]> {
    const rows = await db.pg.query<{ writer: string }>(
      "select distinct writer from writer_audit where tbl = 'chat_messages'",
    )
    return rows.map((row) => row.writer)
  }

  it('runs a chat ask and its answer through the Node worker without Node writing chat rows', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    let server: Server | undefined
    let calls = 0
    stub.says((turn) => {
      calls++
      if (calls === 1) {
        expect(turn.tools).toContain('ask_in_chat')
        return {
          calls: [
            {
              name: 'ask_in_chat',
              args: { question: 'Which colour?', options: ['Blue', 'Green'], suggested: 'Blue', why: 'pick one' },
            },
          ],
        }
      }
      expect(turn.kickoff).toContain('Blue')
      return { text: 'Blue it is.' }
    })
    try {
      await db.pg.query('create table writer_audit (tbl text, op text, writer text)')
      await db.pg.query(
        `create function record_writer() returns trigger language plpgsql as $$
         begin
           insert into writer_audit values (
             tg_table_name,
             tg_op,
             case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end);
           return coalesce(new, old);
         end $$`,
      )
      await db.pg.query(
        `create trigger writer_audit after insert or update or delete on chat_messages
         for each row execute function record_writer()`,
      )
      await db.pg.query(
        `create trigger writer_audit_runs after insert or update or delete on runs
         for each row execute function record_writer()`,
      )
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const owner = await signIn(server, 'chat-owner@test.dev', 'Owner')
      const created = await owner.post('/api/canvases', { name: 'Chat owner' })
      expect(created.status).toBe(200)
      const canvas = (await created.json()) as { id: string }
      const chat = `/api/canvases/${canvas.id}/chat`
      const asked = await owner.post(chat, { text: 'Design a header' })
      expect(asked.status, await asked.clone().text()).toBe(200)
      const root = await asked.json()
      expect(root).toMatchObject({ from: 'Owner', text: 'Design a header', forAgent: true, targetAgent: 'Diazo' })
      await until(async () => {
        const rows = await db.pg.query<{ text: string; agent: boolean }>(
          'select text, agent from chat_messages where canvas_id=$1 and agent=true',
          [canvas.id],
        )
        return rows.some((row) => row.text === 'Which colour?')
      }, 'agent question')
      const waiting = await until(async () => {
        const [row] = await db.pg.query<{ state: string }>(
          `select state from runs where canvas_id=$1 and chat_message_id=$2`,
          [canvas.id, root.id],
        )
        return row?.state === 'needs_input' ? row : undefined
      }, 'run waiting on the answer')
      expect(waiting).toEqual({ state: 'needs_input' })
      const answered = await owner.post(chat, { text: 'Blue', threadId: root.id })
      expect(answered.status, await answered.clone().text()).toBe(200)
      const answer = await answered.json()
      expect(answer.forAgent).toBeUndefined()
      expect(answer.targetAgent).toBeUndefined()
      await until(async () => {
        const rows = await db.pg.query<{ text: string; agent: boolean }>(
          'select text, agent from chat_messages where canvas_id=$1 order by at',
          [canvas.id],
        )
        return rows.some((row) => row.agent && row.text === 'Blue it is.')
      }, 'agent closing line')
      const run = await until(async () => {
        const [row] = await db.pg.query<{ state: string }>(
          'select state from runs where canvas_id=$1 and chat_message_id=$2',
          [canvas.id, root.id],
        )
        return row?.state === 'done' ? row : undefined
      }, 'run done')
      expect(run).toEqual({ state: 'done' })
      const history = await (await owner.get(chat)).json()
      expect(history.map((m: { text: string }) => m.text)).toEqual([
        'Blue it is.',
        'Blue',
        'Which colour?',
        'Design a header',
      ])
      const authors = await db.pg.query<{ writer: string }>(
        "select distinct writer from writer_audit where tbl = 'chat_messages'",
      )
      expect(authors.map((row) => row.writer)).toEqual(['rust'])
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('marks a failed chat ask through Rust, never Node', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    let server: Server | undefined
    stub.says(() => {
      throw new StubRefusal(400)
    })
    try {
      await db.pg.query('create table writer_audit (tbl text, op text, writer text)')
      await db.pg.query(
        `create function record_writer() returns trigger language plpgsql as $$
         begin
           insert into writer_audit values (
             tg_table_name,
             tg_op,
             case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end);
           return coalesce(new, old);
         end $$`,
      )
      await db.pg.query(
        `create trigger writer_audit after insert or update or delete on chat_messages
         for each row execute function record_writer()`,
      )
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const owner = await signIn(server, 'chat-fail@test.dev', 'Owner')
      const canvas = (await (await owner.post('/api/canvases', { name: 'Chat fail' })).json()) as { id: string }
      const chat = `/api/canvases/${canvas.id}/chat`
      const asked = await owner.post(chat, { text: 'Break please' })
      expect(asked.status, await asked.clone().text()).toBe(200)
      const root = await asked.json()
      const failed = await until(async () => {
        const [row] = await db.pg.query<{ failed_at: number | null; failure_reason: string | null }>(
          'select failed_at, failure_reason from chat_messages where id=$1',
          [root.id],
        )
        return row?.failed_at ? row : undefined
      }, 'failed ask')
      expect(failed.failure_reason).toMatch(/snag|turns|request/)
      const history = await (await owner.get(chat)).json()
      expect(history.find((m: { id: string }) => m.id === root.id)).toMatchObject({
        id: root.id,
        failedAt: failed.failed_at,
        failureReason: failed.failure_reason,
      })
      const authors = await db.pg.query<{ writer: string }>(
        "select distinct writer from writer_audit where tbl = 'chat_messages'",
      )
      expect(authors.map((row) => row.writer)).toEqual(['rust'])
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('fails a timed-out chat ask through Rust and keeps the server up', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    let server: Server | undefined
    stub.says(() => hang())
    try {
      await auditChatWriters(db)
      server = await boot(
        nodeEnv(db, file, { DOOP_RUN_TIMEOUT_MS: '1500', DOOP_RUNNER_GRACE_MS: '0' }),
        undefined,
        inject('templateDir'),
      )
      const owner = await signIn(server, 'chat-timeout@test.dev', 'Owner')
      const canvas = (await (await owner.post('/api/canvases', { name: 'Chat timeout' })).json()) as { id: string }
      const chat = `/api/canvases/${canvas.id}/chat`
      const asked = await owner.post(chat, { text: 'Take too long' })
      expect(asked.status, await asked.clone().text()).toBe(200)
      const root = await asked.json()
      const failed = await until(async () => {
        const [row] = await db.pg.query<{ failed_at: number | null; failure_reason: string | null }>(
          'select failed_at, failure_reason from chat_messages where id=$1',
          [root.id],
        )
        return row?.failed_at ? row : undefined
      }, 'timed-out ask failed')
      expect(failed.failure_reason).toMatch(
        /^Stopped after \d+ seconds?: a run may take at most that long\. Retry when you are ready\.$/,
      )
      const run = await until(async () => {
        const [row] = await db.pg.query<{ state: string; error: string | null }>(
          'select state, error from runs where chat_message_id=$1',
          [root.id],
        )
        return row?.state === 'failed' ? row : undefined
      }, 'timed-out run failed')
      expect(run).toMatchObject({ state: 'failed', error: failed.failure_reason })
      const alive = await owner.get(chat)
      expect(alive.status).toBe(200)
      const history = await alive.json()
      expect(history.find((m: { id: string }) => m.id === root.id)).toMatchObject({
        id: root.id,
        failedAt: failed.failed_at,
        failureReason: failed.failure_reason,
      })
      expect(await chatWriters(db)).toEqual(['rust'])
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('fails a chat ask lost across a restart instead of leaving it claimed', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    let server: Server | undefined
    let started = false
    stub.says(() => {
      started = true
      return hang()
    })
    try {
      await auditChatWriters(db)
      const env = nodeEnv(db, file, { DOOP_RUNNER_GRACE_MS: '0' })
      server = await boot(env, undefined, inject('templateDir'))
      let owner = await signIn(server, 'chat-restart@test.dev', 'Owner')
      const canvas = (await (await owner.post('/api/canvases', { name: 'Chat restart' })).json()) as { id: string }
      const chat = `/api/canvases/${canvas.id}/chat`
      const asked = await owner.post(chat, { text: 'Survive the restart' })
      expect(asked.status, await asked.clone().text()).toBe(200)
      const root = await asked.json()
      await until(() => started, 'model called')
      await until(async () => {
        const [row] = await db.pg.query<{ claimed_by: string | null; state: string }>(
          `select m.claimed_by, r.state from chat_messages m
           join runs r on r.chat_message_id = m.id where m.id=$1`,
          [root.id],
        )
        return row?.claimed_by && row.state === 'running' ? row : undefined
      }, 'ask taken by the worker')
      const cookies = new Map(owner.cookies)
      const dataDir = server.dataDir
      server.stop({ keepData: true })
      await server.stopped
      server = await boot(env, dataDir)
      owner = new Client(server)
      owner.cookies = cookies
      const failed = await until(async () => {
        const [row] = await db.pg.query<{ failed_at: number | null; failure_reason: string | null }>(
          'select failed_at, failure_reason from chat_messages where id=$1',
          [root.id],
        )
        return row?.failed_at ? row : undefined
      }, 'lost ask failed')
      expect(failed.failure_reason).toMatch(/Interrupted by a server restart/)
      const run = await until(async () => {
        const [row] = await db.pg.query<{ state: string; error: string | null }>(
          'select state, error from runs where chat_message_id=$1',
          [root.id],
        )
        return row?.state === 'failed' ? row : undefined
      }, 'lost run failed')
      expect(run).toMatchObject({ state: 'failed', error: failed.failure_reason })
      const historyResponse = await owner.get(chat)
      expect(historyResponse.status).toBe(200)
      const history = await historyResponse.json()
      expect(history.find((m: { id: string }) => m.id === root.id)).toMatchObject({
        id: root.id,
        failedAt: failed.failed_at,
        failureReason: failed.failure_reason,
      })
      expect(await chatWriters(db)).toEqual(['rust'])
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('finishes a run whose ask Rust answered before Node stopped', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    let server: Server | undefined
    let started = false
    stub.says(() => {
      started = true
      return hang()
    })
    try {
      const env = nodeEnv(db, file, { DOOP_RUNNER_GRACE_MS: '0' })
      server = await boot(env, undefined, inject('templateDir'))
      let owner = await signIn(server, 'chat-answered-restart@test.dev', 'Owner')
      const canvas = (await (await owner.post('/api/canvases', { name: 'Chat answered restart' })).json()) as {
        id: string
      }
      const chat = `/api/canvases/${canvas.id}/chat`
      const asked = await owner.post(chat, { text: 'Record the answer' })
      expect(asked.status, await asked.clone().text()).toBe(200)
      const root = await asked.json()
      await until(() => started, 'model called')
      await until(async () => {
        const [row] = await db.pg.query<{ claimed_by: string | null; state: string }>(
          `select m.claimed_by, r.state from chat_messages m
           join runs r on r.chat_message_id = m.id where m.id=$1`,
          [root.id],
        )
        return row?.claimed_by && row.state === 'running' ? row : undefined
      }, 'ask taken by the worker')
      const answeredAt = Date.now()
      await db.pg.query('update chat_messages set answered_at=$2 where id=$1', [root.id, answeredAt])
      const cookies = new Map(owner.cookies)
      const dataDir = server.dataDir
      server.stop({ keepData: true })
      await server.stopped
      server = await boot(env, dataDir)
      owner = new Client(server)
      owner.cookies = cookies
      const done = await until(async () => {
        const [row] = await db.pg.query<{ state: string; error: string | null }>(
          'select state, error from runs where chat_message_id=$1',
          [root.id],
        )
        return row?.state === 'done' ? row : undefined
      }, 'answered run done')
      expect(done.error).toBeNull()
      const [message] = await db.pg.query<{ answered_at: number | null; failed_at: number | null }>(
        'select answered_at, failed_at from chat_messages where id=$1',
        [root.id],
      )
      expect(message).toEqual({ answered_at: answeredAt, failed_at: null })
      const historyResponse = await owner.get(chat)
      expect(historyResponse.status).toBe(200)
      const history = await historyResponse.json()
      expect(history.find((m: { id: string }) => m.id === root.id)).toMatchObject({
        id: root.id,
        answeredAt,
      })
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('lets go of a stopped ask, and Retry asks the agent again', async () => {
    const db = await freshDatabase()
    let server: Server | undefined
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let working = 0
    stub.says(async () => {
      if (++working > 1) return { text: 'Second answer.' }
      await held
      return { text: 'Late answer.' }
    })
    try {
      server = await boot(nodeEnv(db, versionsFile(), { RESIDENT_TASK_LIMIT: '2' }), undefined, inject('templateDir'))
      const owner = await signIn(server, 'chat-stop@test.dev', 'Owner')
      const canvas = (await (await owner.post('/api/canvases', { name: 'Chat stop' })).json()) as { id: string }
      const chat = `/api/canvases/${canvas.id}/chat`
      const root = await (await owner.post(chat, { text: 'Think for a while' })).json()
      await until(() => working === 1, 'model called')
      expect((await owner.post(`/api/chat/${root.id}/stop`)).status).toBe(200)
      expect((await owner.post(`/api/chat/${root.id}/retry`)).status).toBe(200)
      expect(await (await owner.get('/api/agent-allowance')).json()).toMatchObject({ used: 2, limit: 2 })
      await until(() => working === 2, 'agent asked again')
      release()
      await until(async () => {
        const [run] = await db.pg.query<{ state: string }>('select state from runs where chat_message_id=$1', [root.id])
        return run?.state === 'done'
      }, 'retried run done')
      const history = (await (await owner.get(chat)).json()) as { text: string }[]
      expect(history.map((line) => line.text)).toEqual(['Second answer.', 'Think for a while'])
      const denied = await owner.post(`/api/chat/${root.id}/retry`)
      expect([denied.status, await denied.json()]).toEqual([403, { error: 'resident_limit', used: 2, limit: 2 }])
    } finally {
      release()
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('keeps a retried ask out of the previous batch', async () => {
    const db = await freshDatabase()
    let server: Server | undefined
    let unblock = () => {}
    let release = () => {}
    const first = new Promise<void>((resolve) => (unblock = resolve))
    const batch = new Promise<void>((resolve) => (release = resolve))
    const calls: string[] = []
    stub.says(async (turn) => {
      calls.push(turn.kickoff)
      if (calls.length === 1) {
        await first
        return { text: 'Ready.' }
      }
      if (calls.length === 2) {
        await batch
        return { text: 'Batch answer.' }
      }
      return { text: 'Retry answer.' }
    })
    try {
      server = await boot(nodeEnv(db, versionsFile()), undefined, inject('templateDir'))
      const owner = await signIn(server, 'chat-batch@test.dev', 'Owner')
      const canvas = (await (await owner.post('/api/canvases', { name: 'Chat batch' })).json()) as { id: string }
      const chat = `/api/canvases/${canvas.id}/chat`
      await owner.post(chat, { text: 'Hold this turn' })
      await until(() => calls.length === 1, 'first turn')
      const a = await (await owner.post(chat, { text: 'Ask A' })).json()
      const b = await (await owner.post(chat, { text: 'Ask B' })).json()
      unblock()
      await until(() => calls.length === 2, 'batch started')
      expect(calls[1]).toContain(a.id)
      expect(calls[1]).toContain(b.id)
      expect((await owner.post(`/api/chat/${a.id}/stop`)).status).toBe(200)
      expect((await owner.post(`/api/chat/${a.id}/retry`)).status).toBe(200)
      release()
      await until(async () => {
        const [row] = await db.pg.query<{ count: number }>(
          'select count(*) from chat_messages where canvas_id=$1 and agent=true',
          [canvas.id],
        )
        return row?.count === 3
      }, 'answers to both asks')
      const history = (await (await owner.get(chat)).json()) as { text: string; threadId?: string }[]
      expect(history.filter((m) => m.threadId === b.id).map((m) => m.text)).toEqual(['Batch answer.'])
      expect(history.filter((m) => m.threadId === a.id).map((m) => m.text)).toEqual(['Retry answer.'])
    } finally {
      unblock()
      release()
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })
})
