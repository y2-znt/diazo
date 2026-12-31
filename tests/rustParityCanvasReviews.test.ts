/*
 * DIA-206: Review Ink in the Rust owner. Draft marks, sending a review,
 * settling marks on resolve, frame statuses, room messages and the review
 * table live in Rust under CANVAS_OWNER=rust, with Node only keeping its
 * memory in step.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres, type TestDatabase } from './realPostgres.ts'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = Boolean(binary && (url || process.env.EMBEDDED_POSTGRES_BIN))
const BIN = binary ? path.resolve(binary) : ''
const AUTH = 'canvas-reviews-owner-secret-for-tests'
const SECRET = Buffer.alloc(64, 'c')
const PASSWORD = 'password12345'

type WireReview = {
  id: string
  status: string
  pageId: string
  authorName: string
  authorUserId?: string
  createdAt: number
  sentAt?: number
  doneAt?: number
}
type WireComment = {
  id: string
  reviewId?: string
  ink?: Record<string, unknown>
  intent?: string
  text: string
  from?: string
  parentId?: string
  resolvedAt?: number
  resolvedBy?: string
}
type WireFrame = { id: string; name: string; updatedAt: number; approval?: Record<string, unknown> | null }

describe.skipIf(!available)('canvas Review Ink under CANVAS_OWNER=rust', () => {
  let local: LocalPostgres | undefined
  let dir: string
  let fileCount = 0

  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-reviews-'))
  })

  afterAll(async () => {
    await local?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  function versionsFile(): string {
    const file = path.join(dir, `versions-${++fileCount}`)
    writeFileSync(file, Buffer.concat([Buffer.from('DIAZOCV1'), SECRET, Buffer.alloc(8 * 65_536)]))
    return file
  }

  const ownerEnv = (db: TestDatabase, file: string, extra: Record<string, string> = {}) => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH,
    CANVAS_VERSIONS_FILE: file,
    CANVAS_OWNER: 'rust',
    RUST_SERVER_BIN: BIN,
    RESIDENT_TASK_LIMIT: '25',
    DOOP_RUNNER_LEASE_MS: '1200',
    ...extra,
  })

  const nodeEnv = (db: TestDatabase, file: string) => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: AUTH,
    CANVAS_VERSIONS_FILE: file,
    DIAZO_TEST_CANVAS_OWNER: '',
    RUST_SERVER_BIN: '',
    RESIDENT_TASK_LIMIT: '25',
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

  async function auditWrites(db: TestDatabase) {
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
    for (const table of ['reviews', 'comments']) {
      await db.pg.query(
        `create trigger writer_audit_${table} after insert or update or delete on ${table}
         for each row execute function record_writer()`,
      )
    }
  }

  async function writers(db: TestDatabase, table: string): Promise<string[]> {
    const rows = await db.pg.query<{ writer: string }>(
      'select distinct writer from writer_audit where tbl=$1 order by writer',
      [table],
    )
    return rows.map((row) => row.writer)
  }

  const stroke = (x1: number, y1: number, x2: number, y2: number) => [
    {
      kind: 'pen',
      points: [
        { x: x1, y: y1 },
        { x: x2, y: y2 },
      ],
    },
  ]

  it('draws, edits, sends and settles marks through Rust only', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    let server: Server | undefined
    try {
      await auditWrites(db)
      server = await boot(ownerEnv(db, file), undefined, inject('templateDir'))
      const owner = await signIn(server, 'reviews-owner@test.dev', 'Owner')
      const other = await signIn(server, 'reviews-other@test.dev', 'Other')
      const canvas = (await (await owner.post('/api/canvases', { name: 'Ink' })).json()) as {
        id: string
        pages: { id: string }[]
      }
      const id = canvas.id
      const pageId = canvas.pages[0]!.id
      const base = `/api/canvases/${id}`
      const make = async (name: string, x: number) =>
        (await (
          await owner.post(`${base}/frames`, { name, width: 400, height: 300, x, y: 0, html: `<h1>${name}</h1>` })
        ).json()) as WireFrame
      const home = await make('Home', 0)
      const pricing = await make('Pricing', 500)
      const about = await make('About', 1000)
      const signoff = await make('Signoff', 1500)
      const approved = await owner.put(`/api/frames/${signoff.id}/approval`, {
        statusId: 'approved',
        expectedUpdatedAt: signoff.updatedAt,
      })
      expect(approved.status, await approved.clone().text()).toBe(200)
      expect((await approved.json()).approval).toMatchObject({ statusId: 'approved', category: 'approved' })

      const add = (body: Record<string, unknown>) => owner.post(`${base}/marks`, { pageId, ...body })
      const homeMark = await add({
        frameId: home.id,
        color: 'red',
        intent: 'fix',
        note: '  Bigger title  ',
        strokes: stroke(20, 20, 120, 60),
        targets: [
          {
            frameId: home.id,
            kind: 'element',
            relation: 'crosses',
            selector: 'body > h1',
            tag: 'H1',
            text: 'Home',
            bbox: { x: 10, y: 12, width: 100, height: 20 },
          },
        ],
        refs: [],
      })
      expect(homeMark.status, await homeMark.clone().text()).toBe(200)
      const homeDraft = (await homeMark.json()) as WireComment
      const reviewId = homeDraft.reviewId!
      expect(homeDraft).toMatchObject({
        from: 'Owner',
        snippet: '',
        pageId,
        text: 'Bigger title',
        x: 20,
        y: 20,
        intent: 'fix',
        reviewId,
        ink: {
          color: 'red',
          bbox: { x: 20, y: 20, width: 100, height: 40 },
          frameId: home.id,
          frameVersion: home.updatedAt,
          localBbox: { x: 20, y: 20, width: 100, height: 40 },
        },
        targets: [
          {
            frameId: home.id,
            kind: 'element',
            relation: 'crosses',
            selector: 'body > h1',
            tag: 'h1',
            text: 'Home',
            bbox: { x: 10, y: 12, width: 100, height: 20 },
          },
        ],
        refs: [],
      })
      expect(
        await db.pg.query('select status, author_name, author_user_id from reviews where id=$1', [reviewId]),
      ).toEqual([{ status: 'draft', author_name: 'Owner', author_user_id: expect.any(String) }])
      const room = await owner.room(id)
      try {
        const init = room.messages.find((m) => m.type === 'init') as { reviews?: WireReview[] } | undefined
        expect(init?.reviews).toContainEqual(expect.objectContaining({ id: reviewId, status: 'draft', pageId }))

        const roomMark = (body: Record<string, unknown>) => add(body).then((r) => r.json() as Promise<WireComment>)
        const pricingDraft = await roomMark({
          frameId: pricing.id,
          color: 'green',
          intent: 'keep',
          text: '',
          strokes: stroke(520, 20, 620, 60),
        })
        const aboutDraft = await roomMark({
          frameId: about.id,
          color: 'blue',
          note: 'Annual toggle?',
          strokes: stroke(1020, 20, 1120, 60),
        })
        const signoffDraft = await roomMark({
          frameId: signoff.id,
          color: 'green',
          intent: 'keep',
          strokes: stroke(1520, 20, 1620, 60),
        })
        const edited = await owner.req('/api/comments/' + homeDraft.id + '/mark', {
          method: 'PATCH',
          body: JSON.stringify({ note: '  @brand bigger title  ', intent: 'fix' }),
        })
        expect(edited.status, await edited.clone().text()).toBe(200)
        expect(await edited.json()).toMatchObject({ id: homeDraft.id, text: '@brand bigger title', intent: 'fix' })

        await owner.patch(base, { linkAccess: 'edit' })
        const otherEdit = await other.req('/api/comments/' + homeDraft.id + '/mark', {
          method: 'PATCH',
          body: JSON.stringify({ note: 'not mine' }),
        })
        expect([otherEdit.status, await otherEdit.json()]).toEqual([
          403,
          { error: 'only the person who drew a mark can change it' },
        ])
        const otherDelete = await other.delete('/api/comments/' + homeDraft.id + '/mark')
        expect([otherDelete.status, await otherDelete.json()]).toEqual([
          403,
          { error: 'only the person who drew a mark can change it' },
        ])
        const otherSend = await other.post(`${base}/reviews/${reviewId}/send`)
        expect([otherSend.status, await otherSend.json()]).toEqual([
          403,
          { error: 'only its author can send a review' },
        ])
        const wrongOne = await add({ frameId: pricing.id, color: 'red', strokes: stroke(1, 1, 2, 2) })
        const wrongDraft = (await wrongOne.json()) as WireComment
        expect(wrongDraft.reviewId).toBe(reviewId)
        const removeWrong = await owner.delete('/api/comments/' + wrongDraft.id + '/mark')
        expect([removeWrong.status, await removeWrong.json()]).toEqual([200, { ok: true }])

        const invalid = await add({ frameId: home.id, color: 'purple', strokes: [] })
        expect([invalid.status, await invalid.json()]).toEqual([400, { error: 'color must be red, green or blue' }])
        const missingFrame = await add({ frameId: 'nope', color: 'red', strokes: stroke(1, 1, 2, 2) })
        expect([missingFrame.status, await missingFrame.json()]).toEqual([
          400,
          { error: 'frame not found on this canvas' },
        ])
        const emptyPatch = await owner.req('/api/comments/' + homeDraft.id + '/mark', { method: 'PATCH', body: '{}' })
        expect([emptyPatch.status, await emptyPatch.json()]).toEqual([400, { error: 'note or intent required' }])

        const allowance = async () => (await (await owner.get('/api/agent-allowance')).json()) as { used: number }
        const usedBefore = (await allowance()).used
        const sent = await owner.post(`${base}/reviews/${reviewId}/send`)
        expect(sent.status, await sent.clone().text()).toBe(200)
        expect(await sent.json()).toMatchObject({ id: reviewId, status: 'sent', sentAt: expect.any(Number) })
        expect((await allowance()).used).toBe(usedBefore + 1)
        const marks = await db.pg.query<{ id: string; for_agent: boolean; target_agent: string | null }>(
          'select id, for_agent, target_agent from comments where review_id=$1 order by at',
          [reviewId],
        )
        expect(marks.every((mark) => mark.for_agent)).toBe(true)
        expect(marks.map((mark) => mark.id)).toEqual([homeDraft.id, pricingDraft.id, aboutDraft.id, signoffDraft.id])
        const frames = await db.pg.query<{
          name: string
          approval: { statusId?: string; category?: string; approvedBy?: string } | null
        }>('select name, approval from frames where canvas_id=$1 order by x', [id])
        expect(frames).toEqual([
          {
            name: 'Home',
            approval: expect.objectContaining({ statusId: 'changes', category: 'draft', approvedBy: 'Owner' }),
          },
          { name: 'Pricing', approval: null },
          { name: 'About', approval: null },
          { name: 'Signoff', approval: expect.objectContaining({ statusId: 'approved', category: 'approved' }) },
        ])

        const closedEdit = await owner.req('/api/comments/' + homeDraft.id + '/mark', {
          method: 'PATCH',
          body: JSON.stringify({ note: 'after send' }),
        })
        expect([closedEdit.status, await closedEdit.json()]).toEqual([
          409,
          { error: 'only a mark of a review not yet sent can change' },
        ])
        const closedDelete = await owner.delete('/api/comments/' + homeDraft.id + '/mark')
        expect([closedDelete.status, await closedDelete.json()]).toEqual([
          409,
          { error: 'only a mark of a review not yet sent can change' },
        ])
        const sentAgain = await owner.post(`${base}/reviews/${reviewId}/send`)
        expect([sentAgain.status, await sentAgain.json()]).toEqual([409, { error: 'this review was already sent' }])

        const resolve = async (comment: WireComment, name?: string, statusId?: string) => {
          const response = await owner.post('/api/comments/' + comment.id + '/resolve')
          expect(response.status, await response.clone().text()).toBe(200)
          expect(await response.json()).toMatchObject({
            id: comment.id,
            resolvedBy: 'Owner',
            resolvedAt: expect.any(Number),
          })
          const [row] = await db.pg.query<{ resolved: boolean; approval: Record<string, unknown> | null }>(
            `select c.resolved_at is not null as resolved, f.approval
             from comments c left join frames f on f.id = $2 where c.id=$1`,
            [
              comment.id,
              name === 'Home' ? home.id : name === 'Pricing' ? pricing.id : name === 'About' ? about.id : signoff.id,
            ],
          )
          expect(row?.resolved, name).toBe(true)
          if (statusId) expect(row?.approval, name).toMatchObject({ statusId, approvedBy: 'Owner' })
        }
        await resolve(homeDraft, 'Home', 'review')
        expect(await db.pg.query('select status from reviews where id=$1', [reviewId])).toEqual([{ status: 'sent' }])
        await resolve(pricingDraft, 'Pricing', 'review')
        await resolve(aboutDraft, 'About', 'review')
        await resolve(signoffDraft, 'Signoff', 'approved')
        const review = await db.pg.query<{ status: string; done_at: number | null }>(
          'select status, done_at from reviews where id=$1',
          [reviewId],
        )
        expect(review).toEqual([{ status: 'done', done_at: expect.any(Number) }])

        await vi.waitFor(
          () => {
            const kinds = room.messages.map((m) => m.type)
            expect(kinds).toContain('review')
            expect(kinds).toContain('comment:deleted')
            expect(kinds).toContain('frame:updated')
          },
          { timeout: 5000 },
        )
        const sentReview = room.messages.find((m) => m.type === 'review' && (m.review as WireReview).status === 'done')
        expect(sentReview?.review).toMatchObject({ id: reviewId, status: 'done', doneAt: expect.any(Number) })
        const sentMark = room.messages.find(
          (m) =>
            m.type === 'comment' &&
            (m.comment as WireComment).id === homeDraft.id &&
            (m.comment as { forAgent?: boolean; resolvedAt?: number }).forAgent === true &&
            (m.comment as { resolvedAt?: number }).resolvedAt === undefined,
        )
        expect(sentMark?.comment).toMatchObject({ targetAgent: 'Brand Compliance', text: '@brand bigger title' })
        const resolvedHome = room.messages.find(
          (m) =>
            m.type === 'comment' &&
            (m.comment as WireComment).id === homeDraft.id &&
            (m.comment as WireComment).resolvedAt,
        )
        expect(resolvedHome?.comment).toMatchObject({ resolvedBy: 'Owner' })
        const frameMessages = room.messages.filter((m) => m.type === 'frame:updated') as { frame?: WireFrame }[]
        expect(
          frameMessages.some(
            (m) =>
              m.frame?.id === home.id && (m.frame.approval as { statusId?: string } | null)?.statusId === 'changes',
          ),
        ).toBe(true)
        expect(
          frameMessages.some(
            (m) => m.frame?.id === home.id && (m.frame.approval as { statusId?: string } | null)?.statusId === 'review',
          ),
        ).toBe(true)
        expect(
          frameMessages.some(
            (m) =>
              m.frame?.id === signoff.id && (m.frame.approval as { statusId?: string } | null)?.statusId !== 'approved',
          ),
        ).toBe(false)
        expect(await writers(db, 'reviews')).toEqual(['rust'])
        expect(await writers(db, 'comments')).toEqual(['rust'])
      } finally {
        room.close()
      }
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('drops a review with its last draft mark', async () => {
    const db = await freshDatabase()
    const file = versionsFile()
    let server: Server | undefined
    try {
      await auditWrites(db)
      server = await boot(ownerEnv(db, file), undefined, inject('templateDir'))
      const owner = await signIn(server, 'reviews-empty@test.dev', 'Owner')
      const canvas = (await (await owner.post('/api/canvases', { name: 'Empty' })).json()) as {
        id: string
        pages: { id: string }[]
      }
      const pageId = canvas.pages[0]!.id
      const base = `/api/canvases/${canvas.id}`
      const frame = (await (
        await owner.post(`${base}/frames`, { name: 'One', html: '<h1>One</h1>' })
      ).json()) as WireFrame
      const marked = await owner.post(`${base}/marks`, {
        pageId,
        frameId: frame.id,
        color: 'red',
        strokes: stroke(10, 10, 30, 30),
      })
      expect(marked.status).toBe(200)
      const mark = (await marked.json()) as WireComment
      expect(await db.pg.query('select id from reviews where id=$1', [mark.reviewId])).toHaveLength(1)
      const removed = await owner.delete('/api/comments/' + mark.id + '/mark')
      expect([removed.status, await removed.json()]).toEqual([200, { ok: true }])
      expect(await db.pg.query('select id from comments where id=$1', [mark.id])).toEqual([])
      expect(await db.pg.query('select id from reviews where id=$1', [mark.reviewId])).toEqual([])
      expect(await writers(db, 'reviews')).toEqual(['rust'])
      expect(await writers(db, 'comments')).toEqual(['rust'])
    } finally {
      if (server) {
        server.stop()
        await server.stopped
      }
      await db.remove()
    }
  })

  it('matches Node on draft mark errors and basic review state', async () => {
    const db = await freshDatabase()
    const rustFile = versionsFile()
    const nodeFile = versionsFile()
    let rust: Server | undefined
    let node: Server | undefined
    try {
      rust = await boot(ownerEnv(db, rustFile), undefined, inject('templateDir'))
      node = await boot(nodeEnv(db, nodeFile), undefined, inject('templateDir'))
      const rustOwner = await signIn(rust, 'reviews-parity@test.dev', 'Owner')
      const nodeOwner = new Client(node)
      nodeOwner.cookies = new Map(rustOwner.cookies)
      const setup = async (client: Client) => {
        const canvas = (await (await client.post('/api/canvases', { name: 'Parity' })).json()) as {
          id: string
          pages: { id: string }[]
        }
        const base = `/api/canvases/${canvas.id}`
        const pageId = canvas.pages[0]!.id
        const frame = (await (
          await client.post(`${base}/frames`, {
            name: 'Card',
            width: 300,
            height: 200,
            x: 0,
            y: 0,
            html: '<h1>Card</h1>',
          })
        ).json()) as WireFrame
        return { base, pageId, frame }
      }
      const r = await setup(rustOwner)
      const n = await setup(nodeOwner)
      const send = async (client: Client, route: string, method: string, body?: unknown) => {
        const response = await client.req(route, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        return [response.status, await response.json()]
      }
      const badCases: Array<[string, unknown]> = [
        ['POST', {}],
        ['POST', { pageId: r.pageId, color: 'purple', strokes: [] }],
        ['POST', { pageId: r.pageId, color: 'red', strokes: [] }],
        ['POST', { pageId: r.pageId, color: 'red', strokes: [{ kind: 'pen', points: [] }] }],
        ['POST', { pageId: r.pageId, color: 'red', strokes: stroke(1, 2, 3, 4), intent: 'bad' }],
        ['POST', { pageId: r.pageId, color: 'red', strokes: stroke(1, 2, 3, 4), note: 4 }],
        ['POST', { pageId: 'missing', color: 'red', strokes: stroke(1, 2, 3, 4) }],
      ]
      for (const [, body] of badCases) {
        const rustBody = body as Record<string, unknown>
        const nodeBody = { ...rustBody }
        if (nodeBody.pageId === r.pageId) nodeBody.pageId = n.pageId
        if (nodeBody.frameId === r.frame.id) nodeBody.frameId = n.frame.id
        expect(await send(rustOwner, `${r.base}/marks`, 'POST', rustBody), JSON.stringify(rustBody)).toEqual(
          await send(nodeOwner, `${n.base}/marks`, 'POST', nodeBody),
        )
      }
      expect(await send(rustOwner, '/api/comments/missing/mark', 'PATCH', {})).toEqual(
        await send(nodeOwner, '/api/comments/missing/mark', 'PATCH', {}),
      )
      expect(await send(rustOwner, '/api/comments/missing/mark', 'DELETE')).toEqual(
        await send(nodeOwner, '/api/comments/missing/mark', 'DELETE'),
      )
      expect(await send(rustOwner, `${r.base}/reviews/missing/send`, 'POST')).toEqual(
        await send(nodeOwner, `${n.base}/reviews/missing/send`, 'POST'),
      )
      const rustOther = await signIn(rust, 'reviews-parity-other@test.dev', 'Other')
      const nodeOther = new Client(node)
      nodeOther.cookies = new Map(rustOther.cookies)
      const sentMarks: Array<{ client: Client; other: Client; info: typeof r; mark: WireComment }> = []
      for (const [client, other, setupInfo] of [
        [rustOwner, rustOther, r],
        [nodeOwner, nodeOther, n],
      ] as const) {
        expect((await client.patch(setupInfo.base, { linkAccess: 'edit' })).status).toBe(200)
        const add = await send(client, `${setupInfo.base}/marks`, 'POST', {
          pageId: setupInfo.pageId,
          frameId: setupInfo.frame.id,
          color: 'red',
          note: 'Change it',
          strokes: stroke(10, 10, 50, 50),
        })
        expect(add[0]).toBe(200)
        const mark = add[1] as WireComment
        expect(mark).toMatchObject({ text: 'Change it', intent: 'fix', from: 'Owner', x: 10, y: 10 })
        expect(mark.ink?.bbox as { width: number; height: number }).toEqual({ x: 10, y: 10, width: 40, height: 40 })
        const wrongEdit = await send(other, `/api/comments/${mark.id}/mark`, 'PATCH', { note: 'mine' })
        expect(wrongEdit).toEqual([403, { error: 'only the person who drew a mark can change it' }])
        const wrongSend = await send(other, `${setupInfo.base}/reviews/${mark.reviewId}/send`, 'POST')
        expect(wrongSend).toEqual([403, { error: 'only its author can send a review' }])
        const sent = await send(client, `${setupInfo.base}/reviews/${mark.reviewId}/send`, 'POST')
        expect(sent[0]).toBe(200)
        expect(sent[1]).toMatchObject({ id: mark.reviewId, status: 'sent', sentAt: expect.any(Number) })
        const closedEdit = await send(client, `/api/comments/${mark.id}/mark`, 'PATCH', { note: 'late' })
        expect(closedEdit).toEqual([409, { error: 'only a mark of a review not yet sent can change' }])
        const closedDelete = await send(client, `/api/comments/${mark.id}/mark`, 'DELETE')
        expect(closedDelete).toEqual([409, { error: 'only a mark of a review not yet sent can change' }])
        const again = await send(client, `${setupInfo.base}/reviews/${mark.reviewId}/send`, 'POST')
        expect(again).toEqual([409, { error: 'this review was already sent' }])
        sentMarks.push({ client, other, info: setupInfo, mark })
      }
      for (const { client, info, mark } of sentMarks) {
        const resolved = await send(client, `/api/comments/${mark.id}/resolve`, 'POST', {})
        expect(resolved[0]).toBe(200)
        expect(resolved[1]).toMatchObject({ id: mark.id, resolvedBy: 'Owner', resolvedAt: expect.any(Number) })
        await until(
          async () =>
            (await db.pg.query<{ status: string }>('select status from reviews where id=$1', [mark.reviewId]))[0]
              ?.status === 'done',
          'review done',
        )
        expect(await db.pg.query('select status, done_at from reviews where id=$1', [mark.reviewId])).toEqual([
          { status: 'done', done_at: expect.any(Number) },
        ])
        await until(
          async () =>
            (
              await db.pg.query<{ approval: { statusId?: string } | null }>('select approval from frames where id=$1', [
                info.frame.id,
              ])
            )[0]?.approval?.statusId === 'review',
          'frame ready for review',
        )
        expect(await db.pg.query('select approval from frames where id=$1', [info.frame.id])).toEqual([
          { approval: expect.objectContaining({ statusId: 'review', category: 'review', approvedBy: 'Owner' }) },
        ])
      }
    } finally {
      if (rust) {
        rust.stop()
        await rust.stopped
      }
      if (node) {
        node.stop()
        await node.stopped
      }
      await db.remove()
    }
  })
})
