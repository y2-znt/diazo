/*
 * DIA-60-9: a resident agent edits a Rust-owned canvas through the owner
 * while two people edit the same frame. Every confirmed edit lands once, the
 * room hears each once, no Node write touches a canvas table, and a Rust
 * killed mid-edit leaves the frame whole and fails the run.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres, type TestDatabase } from './realPostgres.ts'
import { StubModel } from './stubModel.ts'

const binary = rustBinary()
const embedded = process.env.EMBEDDED_POSTGRES_BIN ?? ''
const reviewUrl = process.env.REVIEW_PG_URL ?? ''
const available = Boolean(binary && (embedded || reviewUrl))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-agent-secret-for-tests'
const SECRET = Buffer.alloc(64, 'a')
const PASSWORD = 'password12345'

const CANVAS_TABLES = [
  'asset_refs',
  'canvas_members',
  'canvas_skills',
  'canvases',
  'comments',
  'components',
  'composition_versions',
  'compositions',
  'design_tokens',
  'frame_versions',
  'frames',
  'guideline_versions',
  'guidelines',
  'memory_references',
  'render_jobs',
  'scene_media',
]

const frameHtml = (id: string) =>
  `<!doctype html><html><head><title>Frame ${id}</title></head><body style="margin:0"><main style="padding:40px"><h1>Frame ${id}</h1><p>HUMAN_A HUMAN_B AGENT_SLOT</p></main></body></html>`

describe.skipIf(!available)('agent edits a Rust-owned canvas through the owner', () => {
  let localPostgres: LocalPostgres | undefined
  let stub: StubModel
  let dir: string

  beforeAll(async () => {
    if (!reviewUrl) localPostgres = await startLocalPostgres()
    stub = await StubModel.start()
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-agent-owner-'))
  }, 120_000)

  afterAll(async () => {
    await stub?.stop()
    await localPostgres?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  async function freshDatabase(): Promise<TestDatabase> {
    return startPostgresDatabase(reviewUrl || localPostgres!.url)
  }

  let fileCount = 0
  function versionsFile(): string {
    const file = path.join(dir, `versions-${++fileCount}`)
    writeFileSync(file, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 65_536)]))
    return file
  }

  const nodeEnv = (db: TestDatabase, file: string) => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH,
    CANVAS_VERSIONS_FILE: file,
    CANVAS_OWNER: 'rust',
    RUST_SERVER_BIN: BIN,
    RESIDENT_TASK_LIMIT: '1',
    DOOP_RUNNER_LEASE_MS: '1200',
    ...stub.tierEnv(),
  })

  async function signIn(server: Server, email: string, name: string): Promise<Client> {
    const client = new Client(server)
    const res = await client.post('/api/auth/sign-up/email', { email, password: PASSWORD, name })
    if (res.status !== 200) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`)
    return client
  }

  async function seed(db: TestDatabase, canvas: string, frameCount: number) {
    const pages = JSON.stringify([{ id: `${canvas}:p1`, name: 'One' }])
    await db.pg.query(
      `insert into canvases (id, name, pages, created_at, updated_at) values ($1, 'Agent canvas', $2::jsonb, 1, 2)`,
      [canvas, pages],
    )
    for (let i = 1; i <= frameCount; i++) {
      const id = i === 1 ? `${canvas}-f1` : `${canvas}-f${i}`
      await db.pg.query(
        `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
         values ($1, $2, $3, $4, $5, $6, 800, 600, $7, $8, $9, 'Seed')`,
        [id, canvas, `${canvas}:p1`, `Frame ${i}`, i * 10, i * 10, frameHtml(id), 100 + i, 100 + i],
      )
    }
    const now = Date.now()
    await db.pg.query(
      `insert into tasks (id, canvas_id, agent_name, color, status, started_at, auto, queued_by, pipeline, stage)
       values ($1, $2, '', '#E8650A', 'Edit the hero frame', $3, false, 'Owner', 'doop', 0)`,
      [`${canvas}-task`, canvas, now],
    )
    await db.pg.query(
      `insert into runs (id, canvas_id, kind, agent, owner_name, state, title, attempt, tokens_in, tokens_out, created_at, task_id, lease_until)
       values ($1, $2, 'task', 'Diazo', 'Owner', 'queued', 'Edit the hero frame', 1, 0, 0, $3, $4, 0)`,
      [`${canvas}-run`, canvas, now - 10, `${canvas}-task`],
    )
  }

  async function seedQueue(db: TestDatabase, canvas: string, count: number) {
    const pages = JSON.stringify([{ id: `${canvas}:p1`, name: 'One' }])
    await db.pg.query(
      `insert into canvases (id, name, pages, created_at, updated_at) values ($1, 'Queued canvas', $2::jsonb, 1, 2)`,
      [canvas, pages],
    )
    await db.pg.query(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
       values ($1, $2, $3, 'Frame 1', 10, 10, 800, 600, $4, 101, 101, 'Seed')`,
      [`${canvas}-f1`, canvas, `${canvas}:p1`, frameHtml(`${canvas}-f1`)],
    )
    const now = Date.now()
    for (let i = 1; i <= count; i++) {
      const taskId = `${canvas}-task-${i}`
      const at = now - 10_000 + i
      await db.pg.query(
        `insert into tasks (id, canvas_id, agent_name, color, status, started_at, auto, queued_by, queued_by_user_id, pipeline, stage)
         values ($1, $2, '', '#E8650A', $3, $4, false, 'Owner', $5, 'doop', 0)`,
        [taskId, canvas, `Queue card ${i}`, at, `queue-user-${i}`],
      )
      await db.pg.query(
        `insert into runs (id, canvas_id, kind, agent, owner_name, state, title, attempt, tokens_in, tokens_out, created_at, task_id, lease_until)
         values ($1, $2, 'task', 'Diazo', 'Owner', 'queued', $3, 1, 0, 0, $4, $5, 0)`,
        [`${canvas}-run-${i}`, canvas, `Queue card ${i}`, at, taskId],
      )
    }
  }

  async function watchWriters(db: TestDatabase) {
    await db.pg.query('create table if not exists writer_audit (tbl text, op text, writer text)')
    await db.pg.query(
      `create or replace function record_writer() returns trigger language plpgsql as $$
       begin
         insert into writer_audit values (
           tg_table_name,
           tg_op,
           case current_setting('statement_timeout') when '4s' then 'rust' else 'node' end);
         return coalesce(new, old);
       end $$`,
    )
    for (const table of CANVAS_TABLES) {
      await db.pg.query(
        `create trigger writer_audit after insert or update or delete on ${table}
         for each row execute function record_writer()`,
      )
    }
  }

  async function waitForRun(db: TestDatabase, runId: string, states: string[], ms = 25_000) {
    return until(
      async () => {
        const [row] = await db.pg.query<{ state: string; error: string | null }>(
          'select state, error from runs where id = $1',
          [runId],
        )
        return row && states.includes(row.state) ? row : undefined
      },
      `run ${runId} to be ${states.join(' or ')}`,
      ms,
    )
  }

  async function humanEdit(client: Client, frameId: string, from: string, to: string): Promise<number> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const current = (await (await client.get(`/api/frames/${frameId}`)).json()) as {
        html: string
        updatedAt: number
      }
      const body = { expectedUpdatedAt: current.updatedAt, html: current.html.replaceAll(from, to) }
      const answer = await client.patch(`/api/frames/${frameId}`, body)
      if (answer.status === 200) return answer.status
      if (answer.status !== 409) return answer.status
      await sleep(10)
    }
    return 409
  }

  async function concurrentCase(frameCount: number) {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = `agent-${frameCount}`
    const frameId = `${canvas}-f1`
    const runId = `${canvas}-run`
    let server: Server | undefined
    try {
      await seed(db, canvas, frameCount)
      await watchWriters(db)
      let go!: () => void
      const gate = new Promise<void>((resolve) => (go = resolve))
      stub.says(async (turn) => {
        if (turn.since.length === 0) {
          await gate
          return {
            calls: [
              {
                name: 'edit_frame_html',
                args: { frame_id: frameId, find: 'AGENT_SLOT', replace: 'AGENT_EDIT' },
              },
            ],
          }
        }
        if (turn.tools.length === 0) return { text: 'Done.' }
        const toolResult = turn.since.at(-1) ?? ''
        if (toolResult.includes('applied')) return { text: 'Done.' }
        return { text: `Tool said: ${toolResult}` }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const alice = await signIn(server, `alice-${frameCount}@test.dev`, 'Alice')
      const bob = await signIn(server, `bob-${frameCount}@test.dev`, 'Bob')
      const room = await alice.room(canvas)
      const roomB = await bob.room(canvas)
      try {
        await until(() => room.messages.some((m) => m.type === 'init'), 'Alice room init')
        await until(() => roomB.messages.some((m) => m.type === 'init'), 'Bob room init')
        go()
        const [a, b] = await Promise.all([
          humanEdit(alice, frameId, 'HUMAN_A', 'ALICE_EDIT'),
          humanEdit(bob, frameId, 'HUMAN_B', 'BOB_EDIT'),
        ])
        expect(a, 'Alice edit status').toBe(200)
        expect(b, 'Bob edit status').toBe(200)
        const run = await waitForRun(db, runId, ['needs_review', 'done', 'failed']).catch(async (error) => {
          const rows = await db.pg.query('select id, state, error, lease_owner, lease_until from runs where id = $1', [
            runId,
          ])
          const tasks = await db.pg.query(
            'select id, status, agent_name, ended_at, failed_at, failure_reason from tasks where id = $1',
            [`${canvas}-task`],
          )
          const agentRuns = await db.pg.query('select id, outcome from agent_runs where canvas_id = $1', [canvas])
          throw new Error(
            `${error} runs=${JSON.stringify(rows)} tasks=${JSON.stringify(tasks)} agentRuns=${JSON.stringify(agentRuns)}`,
            { cause: error },
          )
        })
        expect(run).toMatchObject({ state: expect.stringMatching(/needs_review|done/), error: null })
        const [frame] = await db.pg.query<{ html: string }>('select html from frames where id = $1', [frameId])
        expect(frame!.html).toContain('ALICE_EDIT')
        expect(frame!.html).toContain('BOB_EDIT')
        expect(frame!.html).toContain('AGENT_EDIT')
        await until(
          () =>
            room.messages.filter((m) => m.type === 'frame:updated' && (m.frame as { id?: string })?.id === frameId)
              .length >= 3,
          'three frame:updated broadcasts in Alice room',
        )
        const updates = () =>
          room.messages
            .filter((m) => m.type === 'frame:updated' && (m.frame as { id?: string })?.id === frameId)
            .map((m) => (m.actor as { name?: string })?.name)
        await until(() => new Set(updates()).size >= 3, 'each editor broadcast once')
        expect(updates().sort()).toEqual(['Alice', 'Bob', 'Diazo'])
        await until(async () => {
          const rows = await db.pg.query<{ n: number }>('select count(*)::int as n from run_frames where run_id = $1', [
            runId,
          ])
          return (rows[0]?.n ?? 0) === 1
        }, 'run_frames record')
        const [record] = await db.pg.query<{
          before_version_id: string | null
          created: boolean
          executions: string[]
        }>('select before_version_id, created, executions from run_frames where run_id = $1', [runId])
        expect(record?.before_version_id).toBeTruthy()
        expect(record?.created).toBe(false)
        if (record?.before_version_id) {
          const [version] = await db.pg.query<{ id: string; run_id: string | null; saved_by_kind: string | null }>(
            'select id, run_id, saved_by_kind from frame_versions where id = $1',
            [record.before_version_id],
          )
          expect(version?.run_id).toBe(record.executions[0])
        }
        const authors = await db.pg.query<{ writer: string }>('select distinct writer from writer_audit')
        expect(authors.map((row) => row.writer).sort()).toEqual(['rust'])
      } finally {
        room.close()
        roomB.close()
      }
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }

  it('lets two people and the agent edit the same frame without losing any edit', async () => {
    await concurrentCase(1)
  }, 120_000)

  it('does the same on a 500-frame canvas', async () => {
    await concurrentCase(500)
  }, 150_000)

  it('runs the page, token, frame and comment tools through the owner', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = 'agent-tools'
    const frameId = `${canvas}-f1`
    let server: Server | undefined
    try {
      await seed(db, canvas, 1)
      await db.pg.query(
        `insert into comments (id, canvas_id, page_id, x, y, snippet, from_name, text, at)
         values ('agent-comment', $1, $2, 10, 10, '', 'Ann', 'Make it blue', $3)`,
        [canvas, `${canvas}:p1`, Date.now()],
      )
      await watchWriters(db)
      const brandHtml =
        '<!doctype html><html><head><title>Brand</title></head><body style="margin:0"><main style="padding:40px"><h1>Brand</h1></main></body></html>'
      stub.says((turn) => {
        if (turn.since.length === 0) {
          return {
            calls: [
              { name: 'create_canvas_page', args: { name: 'Second' } },
              {
                name: 'create_tokens',
                args: { tokens: [{ name: '--color-brand', type: 'color', value: '#123456' }] },
              },
              { name: 'reply_to_comment', args: { comment_id: 'agent-comment', text: 'On it' } },
            ],
          }
        }
        if (!turn.since.some((line) => line.includes('create_frame'))) {
          return {
            calls: [{ name: 'create_frame', args: { name: 'Brand', width: 800, height: 600, html: brandHtml } }],
          }
        }
        return { text: 'Done.' }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const run = await waitForRun(db, `${canvas}-run`, ['needs_review', 'done', 'failed'])
      expect(run).toMatchObject({ state: expect.stringMatching(/needs_review|done/), error: null })
      const [pageRow] = await db.pg.query<{ pages: { name: string }[] }>('select pages from canvases where id = $1', [
        canvas,
      ])
      expect(pageRow?.pages.map((page) => page.name)).toContain('Second')
      const tokens = await db.pg.query<{ name: string }>('select name from design_tokens where canvas_id = $1', [
        canvas,
      ])
      expect(tokens.map((token) => token.name)).toEqual(['--color-brand'])
      const frames = await db.pg.query<{ name: string; html: string }>(
        'select name, html from frames where canvas_id = $1 and id <> $2',
        [canvas, frameId],
      )
      expect(frames).toEqual([{ name: 'Brand', html: brandHtml }])
      const comments = await db.pg.query<{ from_name: string; from_user_id: string | null; text: string }>(
        `select from_name, from_user_id, text from comments where canvas_id = $1 and parent_id = 'agent-comment'`,
        [canvas],
      )
      expect(comments).toEqual([{ from_name: 'Diazo', from_user_id: null, text: 'On it' }])
      const authors = await db.pg.query<{ writer: string }>('select distinct writer from writer_audit')
      expect(authors.map((row) => row.writer)).toEqual(['rust'])
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }, 120_000)

  it("refreshes the snapshot before each tool so a full rewrite keeps a person's edit", async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = 'stale'
    const frameId = `${canvas}-f1`
    let server: Server | undefined
    try {
      await seed(db, canvas, 1)
      let step = 0
      let release!: () => void
      let reached!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      const at = new Promise<void>((resolve) => (reached = resolve))
      let secondRead = ''
      stub.says(async (turn) => {
        step++
        if (step === 1) return { calls: [{ name: 'get_frame_html', args: { frame_id: frameId } }] }
        if (step === 2) {
          reached()
          await gate
          return { calls: [{ name: 'get_frame_html', args: { frame_id: frameId } }] }
        }
        if (step === 3) {
          secondRead = turn.since.at(-1) ?? ''
          const start = secondRead.indexOf('<!doctype html>')
          const end = secondRead.indexOf('</html>') + '</html>'.length
          const doc = secondRead.slice(start, end).replace('AGENT_SLOT', 'AGENT_EDIT')
          return { calls: [{ name: 'set_frame_html', args: { frame_id: frameId, html: doc } }] }
        }
        return { text: 'Done.' }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const alice = await signIn(server, 'alice-stale@test.dev', 'Alice')
      await at
      expect(await humanEdit(alice, frameId, 'HUMAN_A', 'ALICE_EDIT')).toBe(200)
      release()
      const run = await waitForRun(db, `${canvas}-run`, ['needs_review', 'done', 'failed'])
      expect(run).toMatchObject({ state: expect.stringMatching(/needs_review|done/), error: null })
      expect(secondRead).toContain('ALICE_EDIT')
      const [frame] = await db.pg.query<{ html: string }>('select html from frames where id = $1', [frameId])
      expect(frame!.html).toContain('ALICE_EDIT')
      expect(frame!.html).toContain('AGENT_EDIT')
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }, 120_000)

  it('keeps the agent edit when a human moves the frame before the lint note lands', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = 'lint'
    const frameId = `${canvas}-f1`
    let server: Server | undefined
    try {
      await seed(db, canvas, 1)
      let step = 0
      let stopHammer = false
      let reached!: () => void
      const at = new Promise<void>((resolve) => (reached = resolve))
      const results: string[] = []
      stub.says(async (turn) => {
        step++
        if (step === 1) {
          reached()
          await sleep(300)
        }
        if (step > 1 && step <= 7) results.push(turn.since.at(-1) ?? '')
        if (step <= 6) {
          return {
            calls: [
              {
                name: 'edit_frame_html',
                args: {
                  frame_id: frameId,
                  find: step === 1 ? 'AGENT_SLOT' : `AGENT_${step - 1}.`,
                  replace: `AGENT_${step}.`,
                },
              },
            ],
          }
        }
        stopHammer = true
        return { text: 'Done.' }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const alice = await signIn(server, 'alice-lint@test.dev', 'Alice')
      const hammer = (async () => {
        await at
        for (let i = 0; !stopHammer && i < 3000; i++) {
          await humanEdit(alice, frameId, i ? `HUMAN_A${i - 1}x` : 'HUMAN_A', `HUMAN_A${i}x`)
        }
      })()
      const run = await waitForRun(db, `${canvas}-run`, ['needs_review', 'done', 'failed'])
      stopHammer = true
      await hammer
      expect(run).toMatchObject({ state: expect.stringMatching(/needs_review|done/), error: null })
      expect(results).toHaveLength(6)
      for (const result of results) expect(result).toContain('applied')
      expect(results.join('\n')).not.toContain('changed since this verdict')
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }, 120_000)

  it('files a before version and a run_frames row when the agent fills a blank frame', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = 'blank'
    const frameId = `${canvas}-f1`
    let server: Server | undefined
    try {
      await seed(db, canvas, 1)
      await db.pg.query("update frames set html = '' where id = $1", [frameId])
      let step = 0
      stub.says(() => {
        step++
        if (step === 1) {
          return { calls: [{ name: 'set_frame_html', args: { frame_id: frameId, html: frameHtml('new') } }] }
        }
        return { text: 'Done.' }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const run = await waitForRun(db, `${canvas}-run`, ['needs_review', 'done', 'failed'])
      expect(run).toMatchObject({ state: 'needs_review', error: null })
      const [frame] = await db.pg.query<{ html: string }>('select html from frames where id = $1', [frameId])
      expect(frame!.html).toContain('Frame new')
      const [record] = await db.pg.query<{
        before_version_id: string | null
        created: boolean
        executions: string[]
      }>('select before_version_id, created, executions from run_frames where run_id = $1', [`${canvas}-run`])
      expect(record).toMatchObject({ before_version_id: expect.any(String), created: false })
      const [version] = await db.pg.query<{ run_id: string | null }>(
        'select run_id from frame_versions where id = $1',
        [record?.before_version_id],
      )
      expect(version?.run_id).toBe(record?.executions[0])
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }, 120_000)

  it('lets the agent add pages when a person changed the page list mid run', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = 'pages'
    let server: Server | undefined
    try {
      await seed(db, canvas, 1)
      let step = 0
      let release!: () => void
      let reached!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      const at = new Promise<void>((resolve) => (reached = resolve))
      const results: string[] = []
      stub.says(async (turn) => {
        step++
        if (step === 1) {
          reached()
          await gate
        }
        if (step > 1) results.push(turn.since.at(-1) ?? '')
        if (step <= 3) return { calls: [{ name: 'create_canvas_page', args: { name: `AgentPage${step}` } }] }
        return { text: 'Done.' }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      const alice = await signIn(server, 'alice-pages@test.dev', 'Alice')
      await at
      const current = (await (await alice.get(`/api/canvases/${canvas}`)).json()) as {
        pages: { id: string; name: string }[]
      }
      const added = await alice.put(`/api/canvases/${canvas}/pages`, {
        pages: [...current.pages, { id: 'humanpage1', name: 'Human' }],
        expectedPages: current.pages,
      })
      expect(added.status, await added.clone().text()).toBe(200)
      release()
      const run = await waitForRun(db, `${canvas}-run`, ['needs_review', 'done', 'failed'])
      expect(run).toMatchObject({ state: expect.stringMatching(/needs_review|done/), error: null })
      expect(results).toHaveLength(3)
      expect(results.join('\n')).not.toContain('Pages changed')
      const [pageRow] = await db.pg.query<{ pages: { id: string; name: string }[] }>(
        'select pages from canvases where id = $1',
        [canvas],
      )
      const names = pageRow?.pages.map((page) => page.name) ?? []
      expect(names).toEqual(['One', 'Human', 'AgentPage1', 'AgentPage2', 'AgentPage3'])
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }, 120_000)

  it('waits for Rust before picking up queued work', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = 'slow-rust'
    const frameId = `${canvas}-f1`
    let server: Server | undefined
    try {
      await seed(db, canvas, 1)
      const slow = path.join(dir, 'slow-rust.sh')
      writeFileSync(slow, `#!/bin/sh\nsleep 1\nexec "${BIN}" "$@"\n`)
      chmodSync(slow, 0o755)
      let step = 0
      stub.says(() => {
        step++
        if (step === 1) {
          return {
            calls: [
              { name: 'edit_frame_html', args: { frame_id: frameId, find: 'AGENT_SLOT', replace: 'AGENT_EDIT' } },
            ],
          }
        }
        return { text: 'Done.' }
      })
      server = await boot({ ...nodeEnv(db, file), RUST_SERVER_BIN: slow }, undefined, inject('templateDir'))
      const run = await waitForRun(db, `${canvas}-run`, ['needs_review', 'done', 'failed'])
      expect(run).toMatchObject({ state: expect.stringMatching(/needs_review|done/), error: null })
      const [frame] = await db.pg.query<{ html: string }>('select html from frames where id = $1', [frameId])
      expect(frame!.html).toContain('AGENT_EDIT')
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }, 120_000)

  async function sigkillCase(frameCount: number) {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = `kill-${frameCount}`
    const frameId = `${canvas}-f1`
    const runId = `${canvas}-run`
    let server: Server | undefined
    let holder: pg.Client | undefined
    try {
      await seed(db, canvas, frameCount)
      await watchWriters(db)
      await db.pg.query(
        `create or replace function test_hold_agent_write() returns trigger language plpgsql as $$
         begin
           if NEW.updated_by = 'Diazo' then
             perform pg_advisory_xact_lock(987654321);
           end if;
           return NEW;
         end $$`,
      )
      await db.pg.query(
        `create trigger test_hold_agent_write before update on frames
         for each row execute function test_hold_agent_write()`,
      )
      holder = new pg.Client({ connectionString: db.pg.url })
      await holder.connect()
      await holder.query('select pg_advisory_lock(987654321)')
      stub.says((turn) => {
        if (turn.since.length === 0) {
          return {
            calls: [
              {
                name: 'edit_frame_html',
                args: { frame_id: frameId, find: 'AGENT_SLOT', replace: 'AGENT_EDIT' },
              },
            ],
          }
        }
        return { text: 'Done.' }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      await until(
        async () => {
          const rows = await db.pg.query<{ n: number }>(
            `select count(*)::int as n from pg_locks
           where locktype = 'advisory' and not granted`,
          )
          return (rows[0]?.n ?? 0) > 0
        },
        'the agent edit to reach the owner transaction',
        25_000,
      )
      const children = execFileSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number)
      expect(children.length).toBeGreaterThan(0)
      for (const pid of children) process.kill(pid, 'SIGKILL')
      await holder.query('select pg_advisory_unlock(987654321)')
      await holder.end()
      holder = undefined
      let run: { state: string; error: string | null }
      try {
        run = await until(
          async () => {
            const [row] = await db.pg.query<{ state: string; error: string | null }>(
              'select state, error from runs where id = $1',
              [runId],
            )
            return row?.state === 'failed' ? row : undefined
          },
          'the run to fail cleanly after Rust dies',
          25_000,
        )
      } catch (error) {
        const rows = await db.pg.query('select id, state, error, lease_owner from runs where id = $1', [runId])
        const tasks = await db.pg.query(
          'select id, status, agent_name, ended_at, failed_at, failure_reason from tasks where id = $1',
          [`${canvas}-task`],
        )
        throw new Error(`${error} runs=${JSON.stringify(rows)} tasks=${JSON.stringify(tasks)}`, { cause: error })
      }
      expect(run.error).toBeTruthy()
      const [frame] = await db.pg.query<{ html: string }>('select html from frames where id = $1', [frameId])
      expect(frame!.html).toContain('AGENT_SLOT')
      expect(frame!.html).not.toContain('AGENT_EDIT')
      const versions = await db.pg.query<{ n: number }>(
        'select count(*)::int as n from frame_versions where frame_id = $1',
        [frameId],
      )
      expect(versions[0]?.n ?? 0).toBe(0)
      const authors = await db.pg.query<{ writer: string }>('select distinct writer from writer_audit')
      expect(authors.map((row) => row.writer)).not.toContain('node')
    } finally {
      if (holder) await holder.end().catch(() => {})
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }

  it('fails the run cleanly when Rust is killed mid-edit', async () => {
    await sigkillCase(1)
  }, 120_000)

  it('does the same when Rust is killed mid-edit on a 500-frame canvas', async () => {
    await sigkillCase(500)
  }, 150_000)

  it('keeps queued runs waiting while Rust is away and finishes them when it is back', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = 'queue'
    const frameId = `${canvas}-f1`
    let server: Server | undefined
    let go!: () => void
    const gate = new Promise<void>((resolve) => (go = resolve))
    try {
      await seedQueue(db, canvas, 6)
      let reached!: () => void
      const at = new Promise<void>((resolve) => (reached = resolve))
      stub.says(async (turn) => {
        const card = /Queue card (\d+)/.exec(turn.kickoff)?.[1]
        if (card === '1' && turn.since.length === 0) {
          reached()
          await gate
          return {
            calls: [
              { name: 'edit_frame_html', args: { frame_id: frameId, find: 'AGENT_SLOT', replace: 'AGENT_EDIT' } },
            ],
          }
        }
        if (turn.since.length === 0) {
          return {
            calls: [
              {
                name: 'create_frame',
                args: {
                  name: `Queue result ${card ?? '?'}`,
                  width: 800,
                  height: 600,
                  html: frameHtml(`queue-result-${card ?? '?'}`),
                },
              },
            ],
          }
        }
        return { text: 'Done.' }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      await at
      const children = execFileSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number)
      expect(children.length).toBeGreaterThan(0)
      for (const pid of children) process.kill(pid, 'SIGKILL')
      await until(
        async () => {
          try {
            const res = await fetch(`${server!.base}/healthz`)
            return res.ok && (await res.text()).includes('"runner"')
          } catch {
            return false
          }
        },
        'Node to take the public port after Rust stops',
        25_000,
      )
      go()
      const running = await until(
        async () => {
          const [row] = await db.pg.query<{ state: string; error: string | null }>(
            'select state, error from runs where id = $1',
            [`${canvas}-run-1`],
          )
          return row && ['failed', 'needs_input', 'done', 'needs_review'].includes(row.state) ? row : undefined
        },
        'the running request to settle after Rust stops',
        25_000,
      )
      expect(['failed', 'needs_input']).toContain(running.state)
      if (running.state === 'failed') expect(running.error).toBeTruthy()
      const [task1] = await db.pg.query<{ failed_at: number | null; ended_at: number | null }>(
        'select failed_at, ended_at from tasks where id = $1',
        [`${canvas}-task-1`],
      )
      expect(task1?.ended_at).toBeNull()
      await sleep(1_200)
      const pendingTasks = await db.pg.query<{ id: string; failed_at: number | null; ended_at: number | null }>(
        `select id, failed_at, ended_at from tasks
         where canvas_id = $1 and queued_by is not null and id <> $2 order by id`,
        [canvas, `${canvas}-task-1`],
      )
      expect(pendingTasks.filter((row) => row.failed_at !== null || row.ended_at !== null)).toEqual([])
      const pendingRuns = await db.pg.query<{ id: string; state: string; error: string | null }>(
        'select id, state, error from runs where canvas_id = $1 and id <> $2 order by id',
        [canvas, `${canvas}-run-1`],
      )
      expect(pendingRuns.map((row) => [row.id, row.state, row.error])).toEqual(
        [2, 3, 4, 5, 6].map((i) => [`${canvas}-run-${i}`, 'queued', null]),
      )

      /* In owner mode Node never restarts Rust itself: Rust comes back with the server. */
      server.stop()
      await server.stopped
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      await until(
        async () => {
          const rows = await db.pg.query<{ state: string }>(
            'select state from runs where canvas_id = $1 and id <> $2',
            [canvas, `${canvas}-run-1`],
          )
          return rows.length === 5 && rows.every((row) => row.state === 'needs_review' || row.state === 'done')
            ? rows
            : undefined
        },
        'queued runs to finish once Rust is back',
        60_000,
      )
      const [frame] = await db.pg.query<{ html: string }>('select html from frames where id = $1', [frameId])
      expect(frame!.html).toContain('AGENT_SLOT')
      expect(frame!.html).not.toContain('AGENT_EDIT')
      const frames = await db.pg.query<{ name: string }>('select name from frames where canvas_id = $1 order by name', [
        canvas,
      ])
      expect(frames.map((row) => row.name)).toEqual([
        'Frame 1',
        'Queue result 2',
        'Queue result 3',
        'Queue result 4',
        'Queue result 5',
        'Queue result 6',
      ])
    } finally {
      go()
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }, 180_000)

  it('keeps queued runs waiting while Rust is frozen and finishes them when it resumes', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = 'frozen'
    let server: Server | undefined
    let go!: () => void
    const gate = new Promise<void>((resolve) => (go = resolve))
    let frozen: number[] = []
    try {
      await seedQueue(db, canvas, 4)
      let reached!: () => void
      const at = new Promise<void>((resolve) => (reached = resolve))
      stub.says(async (turn) => {
        const card = /Queue card (\d+)/.exec(turn.kickoff)?.[1]
        if (card === '1' && turn.since.length > 0) {
          reached()
          await gate
          return { text: 'Done.' }
        }
        if (turn.since.length === 0) {
          return {
            calls: [
              {
                name: 'create_frame',
                args: {
                  name: `Frozen result ${card ?? '?'}`,
                  width: 800,
                  height: 600,
                  html: frameHtml(`frozen-result-${card ?? '?'}`),
                },
              },
            ],
          }
        }
        return { text: 'Done.' }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      await at
      frozen = execFileSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number)
      expect(frozen.length).toBeGreaterThan(0)
      for (const pid of frozen) process.kill(pid, 'SIGSTOP')
      go()
      const first = await waitForRun(db, `${canvas}-run-1`, ['needs_review', 'done', 'failed'], 25_000)
      expect(first.state).toBe('needs_review')
      expect(first.error).toBeNull()
      /* two owner timeouts (20 s each): covers the retry at the sweep's first
         health check and the retry before each run; without the fix the sweep
         picks the next card and fails it while Rust is frozen */
      await sleep(50_000)
      const pendingTasks = await db.pg.query<{ id: string; failed_at: number | null; ended_at: number | null }>(
        `select id, failed_at, ended_at from tasks
         where canvas_id = $1 and queued_by is not null and id <> $2 order by id`,
        [canvas, `${canvas}-task-1`],
      )
      expect(pendingTasks.filter((row) => row.failed_at !== null || row.ended_at !== null)).toEqual([])
      const pendingRuns = await db.pg.query<{ id: string; state: string; error: string | null }>(
        'select id, state, error from runs where canvas_id = $1 and id <> $2 order by id',
        [canvas, `${canvas}-run-1`],
      )
      expect(pendingRuns.map((row) => [row.id, row.state, row.error])).toEqual(
        [2, 3, 4].map((i) => [`${canvas}-run-${i}`, 'queued', null]),
      )
      for (const pid of frozen) process.kill(pid, 'SIGCONT')
      const finished = await until(
        async () => {
          const rows = await db.pg.query<{ id: string; state: string; error: string | null }>(
            'select id, state, error from runs where canvas_id = $1 and id <> $2 order by id',
            [canvas, `${canvas}-run-1`],
          )
          return rows.length === 3 && rows.every((row) => ['needs_review', 'done'].includes(row.state) && !row.error)
            ? rows
            : undefined
        },
        'queued runs to finish once Rust resumes',
        60_000,
      )
      expect(finished.map((row) => row.id)).toEqual([`${canvas}-run-2`, `${canvas}-run-3`, `${canvas}-run-4`])
      const frames = await db.pg.query<{ name: string }>('select name from frames where canvas_id = $1 order by name', [
        canvas,
      ])
      expect(frames.map((row) => row.name)).toEqual([
        'Frame 1',
        'Frozen result 1',
        'Frozen result 2',
        'Frozen result 3',
        'Frozen result 4',
      ])
    } finally {
      go()
      for (const pid of frozen) {
        try {
          process.kill(pid, 'SIGCONT')
        } catch {
          /* the process already ended */
        }
      }
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }, 180_000)

  it('resumes the queue when Rust freezes before the run makes its first change', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    const canvas = 'frozen-midrun'
    let server: Server | undefined
    let go!: () => void
    const gate = new Promise<void>((resolve) => (go = resolve))
    let frozen: number[] = []
    try {
      await seedQueue(db, canvas, 4)
      let reached!: () => void
      const at = new Promise<void>((resolve) => (reached = resolve))
      stub.says(async (turn) => {
        const card = /Queue card (\d+)/.exec(turn.kickoff)?.[1]
        if (card === '1' && turn.since.length === 0) {
          reached()
          await gate
        }
        if (turn.since.length === 0) {
          return {
            calls: [
              {
                name: 'create_frame',
                args: {
                  name: `Frozen midrun result ${card ?? '?'}`,
                  width: 800,
                  height: 600,
                  html: frameHtml(`frozen-midrun-result-${card ?? '?'}`),
                },
              },
            ],
          }
        }
        return { text: 'Done.' }
      })
      server = await boot(nodeEnv(db, file), undefined, inject('templateDir'))
      await at
      frozen = execFileSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number)
      expect(frozen.length).toBeGreaterThan(0)
      for (const pid of frozen) process.kill(pid, 'SIGSTOP')
      go()
      const active = await waitForRun(db, `${canvas}-run-1`, ['failed', 'needs_review', 'done'], 25_000)
      expect(active.state).toBe('failed')
      expect(active.error).toBeTruthy()
      /* longer than one owner timeout (20 s): the retry after owner-down has to
         come back and probe the owner without taking a queued card meanwhile */
      await sleep(27_000)
      const pendingTasks = await db.pg.query<{ id: string; failed_at: number | null; ended_at: number | null }>(
        `select id, failed_at, ended_at from tasks
         where canvas_id = $1 and queued_by is not null and id <> $2 order by id`,
        [canvas, `${canvas}-task-1`],
      )
      expect(pendingTasks.filter((row) => row.failed_at !== null || row.ended_at !== null)).toEqual([])
      const pendingRuns = await db.pg.query<{ id: string; state: string; error: string | null }>(
        'select id, state, error from runs where canvas_id = $1 and id <> $2 order by id',
        [canvas, `${canvas}-run-1`],
      )
      expect(pendingRuns.map((row) => [row.id, row.state, row.error])).toEqual(
        [2, 3, 4].map((i) => [`${canvas}-run-${i}`, 'queued', null]),
      )
      for (const pid of frozen) process.kill(pid, 'SIGCONT')
      const finished = await until(
        async () => {
          const rows = await db.pg.query<{ id: string; state: string; error: string | null }>(
            'select id, state, error from runs where canvas_id = $1 and id <> $2 order by id',
            [canvas, `${canvas}-run-1`],
          )
          return rows.length === 3 && rows.every((row) => ['needs_review', 'done'].includes(row.state) && !row.error)
            ? rows
            : undefined
        },
        'queued runs to finish once Rust resumes',
        60_000,
      )
      expect(finished.map((row) => row.id)).toEqual([`${canvas}-run-2`, `${canvas}-run-3`, `${canvas}-run-4`])
      const frames = await db.pg.query<{ name: string }>('select name from frames where canvas_id = $1', [canvas])
      expect(frames.map((row) => row.name)).toEqual(
        expect.arrayContaining(['Frozen midrun result 2', 'Frozen midrun result 3', 'Frozen midrun result 4']),
      )
    } finally {
      go()
      for (const pid of frozen) {
        try {
          process.kill(pid, 'SIGCONT')
        } catch {
          /* the process already ended */
        }
      }
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  }, 180_000)
})
