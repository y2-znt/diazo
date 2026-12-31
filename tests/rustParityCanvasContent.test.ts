import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import { rustBinary } from './rustParityRig.ts'
import { startLocalPostgres, startPostgresDatabase, type LocalPostgres } from './realPostgres.ts'

vi.setConfig({ testTimeout: 90000, hookTimeout: 180000 })
const binary = rustBinary()
const url = process.env.REVIEW_PG_URL
const available = binary && (url || process.env.EMBEDDED_POSTGRES_BIN)

describe.skipIf(!available)('Rust canvas content on Postgres', () => {
  let local: LocalPostgres | undefined
  let db: Awaited<ReturnType<typeof startPostgresDatabase>>
  let server: Server
  let owner: Client
  let other: Client
  const env = () => ({
    DATABASE_URL: db.pg.url,
    EMBEDDED_POSTGRES_BIN: '',
    SMTP_HOST: '',
    BETTER_AUTH_SECRET: 'canvas-content-tests-secret-only-for-testing',
    DIAZO_TEST_CANVAS_OWNER: '1',
    DIAZO_TEST_CANVAS_LOAD: '1',
    RESIDENT_TASK_LIMIT: '100',
  })
  beforeAll(async () => {
    if (!url) local = await startLocalPostgres()
    db = await startPostgresDatabase(url || local!.url)
    server = await boot({ ...env(), RUST_SERVER_BIN: path.resolve(binary!) }, undefined, inject('templateDir'))
    owner = await new Client(server).signUp('content@test.dev', 'Owner')
    other = await new Client(server).signUp('other@test.dev', 'Other')
  })
  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await db?.remove()
    await local?.stop()
  })
  async function canvas() {
    const res = await owner.post('/api/canvases', { name: 'Book' })
    const c = await res.json()
    expect(res.status, JSON.stringify(c)).toBe(200)
    return { base: '/api/canvases/' + c.id, id: c.id as string, pageId: c.pages[0].id as string }
  }
  it('keeps content and history together and publishes each change once', async () => {
    const { base, id } = await canvas()
    const room = await owner.room(id)
    try {
      const doc = base + '/guidelines/Brand'
      const write = await owner.put(doc, { markdown: 'Hello', x: 10, y: 15 })
      expect(await write.json()).toMatchObject({ doc: { name: 'brand', markdown: 'Hello', x: 10, y: 15 } })
      expect((await owner.put(doc, { title: '  New   title ', x: 20, y: 25 })).status).toBe(200)
      expect(await (await owner.get(base + '/styleguide.md')).text()).toBe(
        '# Book — styleguide\n\n## New title\n\nHello\n',
      )
      expect(await (await owner.put(doc, { markdown: '' })).json()).toEqual({ ok: true, deleted: true })
      expect(await (await owner.get(doc + '/history')).json()).toMatchObject([{ markdown: '' }, { markdown: 'Hello' }])
      await until(() => room.messages.filter((m) => m.type === 'guidelines').length >= 3, 'guideline messages')
      const changes = room.messages.filter((m) => m.type === 'guidelines')
      expect(changes).toHaveLength(3)
      expect(changes[0]).toMatchObject({ name: 'brand', actor: { name: 'Owner' } })
      expect(changes[2]).toMatchObject({ doc: null })
    } finally {
      room.close()
    }
  })
  it('checks slugs, UTF-16 lengths and document count', async () => {
    const { base } = await canvas()
    const doc = base + '/guidelines/'
    expect((await owner.put(doc + 'bad!', { markdown: 'bad' })).status).toBe(400)
    expect((await owner.put(doc + 'missing', { title: 'absent' })).status).toBe(404)
    expect((await owner.put(doc + 'long', { markdown: '🌿'.repeat(12000) + 'x' })).status).toBe(400)
    for (let i = 0; i < 20; i++) expect((await owner.put(doc + 'd' + i, { markdown: 'ok' })).status).toBe(200)
    expect((await owner.put(doc + 'extra', { markdown: 'no' })).status).toBe(400)
    expect((await owner.put(doc + 'd0', { markdown: '🌿'.repeat(12000) })).status).toBe(200)
  })
  it('upserts per page and asset without overwriting another canvas', async () => {
    const { base, pageId } = await canvas()
    const media = base + '/pages/' + pageId + '/media'
    const body = { kind: 'audio', trimIn: 1, trimOut: 3, cuts: [] }
    expect((await owner.put(media + '/clip', { kind: 'image' })).status).toBe(400)
    const { media: first } = await (await owner.put(media + '/clip', body)).json()
    expect(first).toMatchObject({ ...body, id: expect.stringMatching(/^[\w-]{10}$/) })
    const { media: next } = await (await owner.put(media + '/clip', { ...body, trimIn: 2 })).json()
    expect(next).toMatchObject({ id: first.id, createdAt: first.createdAt, trimIn: 2 })
    const second = await canvas()
    expect((await owner.put(second.base + '/pages/' + pageId + '/media/clip', body)).ok).toBe(false)
    expect(await (await owner.get(media)).json()).toEqual({ media: [next] })
    expect((await owner.delete(media + '/' + first.id)).status).toBe(200)
    expect((await owner.delete(media + '/' + first.id)).status).toBe(404)
  })
  it('sends pins once, preserves plain mentions and sees a thread resolved by Node', async () => {
    const { base, id, pageId } = await canvas()
    const room = await owner.room(id)
    try {
      const pin = { pageId, x: 4, y: 8, text: '@agent hello' }
      const root = await (await owner.post(base + '/comments', pin)).json()
      expect(root).toMatchObject({ ...pin, from: 'Owner' })
      const thread = '/api/comments/' + root.id
      expect(await (await owner.post(thread + '/replies', { text: ' yes ' })).json()).toMatchObject({
        parentId: root.id,
        text: 'yes',
      })
      await until(() => room.messages.filter((m) => m.type === 'comment').length >= 2, 'two comments')
      expect(room.messages.filter((m) => m.type === 'comment')).toMatchObject([
        { comment: root },
        { comment: { parentId: root.id } },
      ])
      expect((await owner.post(thread + '/resolve')).status).toBe(200)
      expect((await owner.post(thread + '/replies', { text: 'late' })).status).toBe(404)
    } finally {
      room.close()
    }
  })
  it('resolves threads and moves anchors in Rust', async () => {
    const { base, id, pageId } = await canvas()
    const frame = await (
      await owner.post(base + '/frames', { name: 'Card', width: 400, height: 300, html: '<p>Hi</p>' })
    ).json()
    const room = await owner.room(id)
    try {
      const pin = (text: string) => owner.post(base + '/comments', { pageId, x: 1, y: 2, text }).then((r) => r.json())
      const root = await pin('Pin')
      const thread = '/api/comments/' + root.id
      const one = await (await owner.post(thread + '/replies', { text: 'One' })).json()
      const two = await (await owner.post(thread + '/replies', { text: 'Two' })).json()
      const resolved = await owner.post(thread + '/resolve')
      expect(resolved.status).toBe(200)
      const resolvedBody = await resolved.json()
      expect(resolvedBody).toMatchObject({ id: root.id, resolvedBy: 'Owner', resolvedAt: expect.any(Number) })
      type WireComment = { id: string; resolvedAt?: number; frameId?: string }
      const commentOf = (m: Record<string, unknown>) => m.comment as WireComment
      const byId = <T extends { id: string }>(rows: readonly T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id))
      const closed = async (ids: string[]) =>
        byId(
          await db.pg.query<{ id: string; resolved_by: string | null; closed: boolean }>(
            `select id, resolved_by, resolved_at is not null as closed from comments
             where canvas_id=$1 and id = any($2::text[])`,
            [id, ids],
          ),
        )
      expect(await closed([root.id, one.id, two.id])).toEqual(
        byId([root.id, one.id, two.id].map((id) => ({ id, resolved_by: 'Owner', closed: true }))),
      )
      await until(
        () => room.messages.filter((m) => m.type === 'comment' && commentOf(m).resolvedAt).length === 3,
        'resolved comment messages',
      )
      const sent = room.messages.filter((m) => m.type === 'comment' && commentOf(m).resolvedAt)
      expect(sent.map((m) => commentOf(m).id).sort()).toEqual([root.id, one.id, two.id].sort())
      const before = room.messages.length
      expect(await (await owner.post(thread + '/resolve')).json()).toEqual(resolvedBody)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(room.messages.length).toBe(before)
      expect((await owner.post(thread + '/replies', { text: 'late' })).status).toBe(404)
      const nodeResolved = await owner.post('/api/comments/' + root.id + '/retry')
      expect(nodeResolved.status).toBe(200)
      expect(await nodeResolved.text()).toBe('')

      const root2 = await pin('Second')
      const reply2 = await (await owner.post('/api/comments/' + root2.id + '/replies', { text: 'Only me' })).json()
      const replyResolved = await owner.post('/api/comments/' + reply2.id + '/resolve')
      expect(replyResolved.status).toBe(200)
      expect(await replyResolved.json()).toMatchObject({ id: reply2.id, resolvedBy: 'Owner' })
      expect(await closed([root2.id, reply2.id])).toEqual(
        byId([
          { id: root2.id, resolved_by: null, closed: false },
          { id: reply2.id, resolved_by: 'Owner', closed: true },
        ]),
      )

      const root3 = await pin('Move me')
      const reply3 = await (await owner.post('/api/comments/' + root3.id + '/replies', { text: 'Me too' })).json()
      const versions = await db.pg.query<{ id: string }>('select id from frame_versions where frame_id=$1', [frame.id])
      const moved = await owner.req('/api/comments/' + root3.id + '/anchor', {
        method: 'PATCH',
        body: JSON.stringify({
          frameId: frame.id,
          selector: 'body > p',
          snippet: '<p>Hi</p>',
          x: 5,
          y: 6,
        }),
      })
      expect(moved.status).toBe(200)
      const movedBody = (await moved.json()) as Record<string, unknown> & { elementId: string }
      expect(movedBody).toMatchObject({
        id: root3.id,
        frameId: frame.id,
        snippet: '<p>Hi</p>',
        x: 5,
        y: 6,
      })
      expect(movedBody.elementId).toMatch(/^[a-z0-9]{6}$/)
      expect(movedBody.pageId).toBeUndefined()
      type MovedRow = {
        id: string
        frame_id: string | null
        element_id: string | null
        snippet: string
        x: number | null
        y: number | null
        page_id: string | null
      }
      const movedRows = await db.pg.query<MovedRow>(
        `select id, frame_id, element_id, snippet, x, y, page_id from comments
         where canvas_id=$1 and id = any($2::text[])`,
        [id, [root3.id, reply3.id]],
      )
      expect(byId(movedRows)).toEqual(
        byId(
          [reply3.id, root3.id].map((id) => ({
            id,
            frame_id: frame.id,
            element_id: movedBody.elementId,
            snippet: '<p>Hi</p>',
            x: 5,
            y: 6,
            page_id: null,
          })),
        ),
      )
      const frameRow = (await db.pg.query<{ html: string }>('select html from frames where id=$1', [frame.id])).at(0)
      expect(frameRow?.html).toContain(`data-doop-id="${movedBody.elementId}"`)
      expect(await db.pg.query<{ id: string }>('select id from frame_versions where frame_id=$1', [frame.id])).toEqual(
        versions,
      )
      await until(
        () => room.messages.filter((m) => m.type === 'comment' && commentOf(m).frameId === frame.id).length >= 2,
        'moved comment messages',
      )
      expect(
        room.messages.some(
          (m) => m.type === 'frame:updated' && (m.frame as { id?: string } | undefined)?.id === frame.id,
        ),
      ).toBe(true)

      const ontoPage = await owner.req('/api/comments/' + root3.id + '/anchor', {
        method: 'PATCH',
        body: JSON.stringify({ pageId, x: 7, y: 8 }),
      })
      expect(ontoPage.status).toBe(200)
      const pageBody = (await ontoPage.json()) as Record<string, unknown>
      expect(pageBody).toMatchObject({
        id: root3.id,
        canvasId: id,
        snippet: '',
        pageId,
        x: 7,
        y: 8,
        text: 'Move me',
        from: 'Owner',
        at: root3.at,
      })
      expect(pageBody.frameId).toBeUndefined()
      expect(pageBody.elementId).toBeUndefined()
      const nodeMoved = await owner.post('/api/comments/' + root3.id + '/retry')
      expect(nodeMoved.status).toBe(200)
      expect(await nodeMoved.json()).toMatchObject({ id: root3.id, pageId, x: 7, y: 8, snippet: '' })
      type PageRow = {
        id: string
        page_id: string | null
        frame_id: string | null
        element_id: string | null
        snippet: string
      }
      const pageRows = await db.pg.query<PageRow>(
        `select id, page_id, frame_id, element_id, snippet from comments
         where canvas_id=$1 and id = any($2::text[])`,
        [id, [root3.id, reply3.id]],
      )
      expect(byId(pageRows)).toEqual(
        byId(
          [reply3.id, root3.id].map((id) => ({
            id,
            page_id: pageId,
            frame_id: null,
            element_id: null,
            snippet: '',
          })),
        ),
      )
      for (const [body, status, error] of [
        [{}, 400, 'frameId or pageId required'],
        [{ frameId: frame.id, x: 'no', y: 2 }, 400, 'x and y must be numbers'],
        [{ pageId, x: 1 }, 400, 'x and y must be numbers'],
        [{ frameId: 'missing', x: 1, y: 2 }, 404, 'frame or page not found'],
        [{ pageId: 'missing', x: 1, y: 2 }, 404, 'frame or page not found'],
      ] as const) {
        const bad = await owner.req('/api/comments/' + root3.id + '/anchor', {
          method: 'PATCH',
          body: JSON.stringify(body),
        })
        expect([bad.status, await bad.json()], JSON.stringify(body)).toEqual([status, { error }])
      }
      await db.pg.query(
        `insert into comments(id, canvas_id, page_id, x, y, snippet, from_name, text, at, ink)
         values ('mark1', $1, $2, 0, 0, '', 'Owner', 'Note', $3, '{"points":[]}'::jsonb)`,
        [id, pageId, Date.now() + 1000],
      )
      const mark = await owner.req('/api/comments/mark1/anchor', {
        method: 'PATCH',
        body: JSON.stringify({ pageId, x: 1, y: 1 }),
      })
      expect([mark.status, await mark.json()]).toEqual([400, { error: 'a mark stays where it was drawn' }])
      const markResolve = await owner.post('/api/comments/mark1/resolve')
      expect([markResolve.status, await markResolve.json()]).toEqual([
        200,
        expect.objectContaining({ id: 'mark1', resolvedBy: 'Owner', resolvedAt: expect.any(Number) }),
      ])
      expect(
        await db.pg.query('select id from comments where id=$1 and resolved_at is not null', ['mark1']),
      ).toHaveLength(1)

      const agentComment = 'agent-' + id
      await db.pg.query(
        `insert into comments(id, canvas_id, page_id, x, y, snippet, from_name, text, at, for_agent)
         values ($1, $2, $3, 0, 0, '', 'Owner', '@agent hello', $4, true)`,
        [agentComment, id, pageId, Date.now() + 2000],
      )
      const agentResolve = await owner.post('/api/comments/' + agentComment + '/resolve')
      expect([agentResolve.status, await agentResolve.json()]).toEqual([
        503,
        { error: 'resolving an agent comment is not available yet' },
      ])
      expect(
        await db.pg.query('select id from comments where id=$1 and resolved_at is not null', [agentComment]),
      ).toEqual([])

      const timed = 'timed-' + id
      await db.pg.query(
        `insert into comments(id, canvas_id, page_id, x, y, snippet, from_name, text, at, time_start, time_end)
         values ($1, $2, $3, 1, 2, '', 'Owner', 'Timed', $4, 1, 2)`,
        [timed, id, pageId, Date.now() + 3000],
      )
      const timedMove = await owner.req('/api/comments/' + timed + '/anchor', {
        method: 'PATCH',
        body: JSON.stringify({
          frameId: frame.id,
          selector: 'body > p',
          snippet: '<p>Hi</p>',
          x: 9,
          y: 10,
          elementOrigin: { x: 1.5, y: 2.5 },
        }),
      })
      expect(timedMove.status).toBe(200)
      const timedBody = await timedMove.json()
      expect(timedBody).toMatchObject({
        id: timed,
        frameId: frame.id,
        snippet: '<p>Hi</p>',
        x: 9,
        y: 10,
        timeStart: 1,
        timeEnd: 2,
        elementOrigin: { x: 1.5, y: 2.5 },
      })
      expect(timedBody.elementId).toMatch(/^[a-z0-9]{6}$/)
      expect(
        await db.pg.query<{ element_origin: unknown; time_start: number; time_end: number }>(
          'select element_origin, time_start, time_end from comments where id=$1',
          [timed],
        ),
      ).toEqual([{ element_origin: { x: 1.5, y: 2.5 }, time_start: 1, time_end: 2 }])

      const root4 = await pin('Fallback')
      const fallback = await owner.req('/api/comments/' + root4.id + '/anchor', {
        method: 'PATCH',
        body: JSON.stringify({
          frameId: frame.id,
          selector: '#missing',
          snippet: '<p>gone</p>',
          x: 11,
          y: 12,
          elementOrigin: { x: 1, y: 1 },
        }),
      })
      expect(fallback.status).toBe(200)
      const fallbackBody = await fallback.json()
      expect(fallbackBody).toMatchObject({ id: root4.id, frameId: frame.id, snippet: '', x: 11, y: 12 })
      expect(fallbackBody.elementId).toBeUndefined()
      expect(fallbackBody.elementOrigin).toBeUndefined()

      const orphan = 'orphan-' + id
      await db.pg.query(
        `insert into comments(id, canvas_id, parent_id, page_id, x, y, snippet, from_name, text, at)
         values ($1, $2, 'missing-root', $3, 1, 2, '', 'Owner', 'Child', $4)`,
        [orphan, id, pageId, Date.now() + 4000],
      )
      const orphanBadBody = await owner.req('/api/comments/' + orphan + '/anchor', {
        method: 'PATCH',
        body: JSON.stringify({}),
      })
      expect([orphanBadBody.status, await orphanBadBody.json()]).toEqual([400, { error: 'frameId or pageId required' }])
      const orphanMove = await owner.req('/api/comments/' + orphan + '/anchor', {
        method: 'PATCH',
        body: JSON.stringify({ frameId: frame.id, x: 1, y: 2 }),
      })
      expect([orphanMove.status, await orphanMove.json()]).toEqual([404, { error: 'frame or page not found' }])

      const anonymous = await new Client(server).post('/api/comments/' + root3.id + '/resolve')
      expect(anonymous.status).toBe(401)
      expect((await other.patch('/api/comments/' + root3.id + '/anchor', { pageId, x: 1, y: 1 })).status).toBe(403)
      expect((await owner.patch(base, { linkAccess: 'view' })).status).toBe(200)
      expect((await other.patch('/api/comments/' + root3.id + '/anchor', { pageId, x: 1, y: 1 })).status).toBe(403)
      expect((await other.post('/api/comments/' + root3.id + '/resolve')).status).toBe(403)
    } finally {
      room.close()
    }
  })
  it('annotates without a new version, reuses the id and handles a frame pin', async () => {
    const { base } = await canvas()
    const frame = await (
      await owner.post(base + '/frames', { name: 'Card', width: 400, height: 300, html: '<p>Hi</p>' })
    ).json()
    const f = '/api/frames/' + frame.id
    const versions = () => db.pg.query('select id from frame_versions where frame_id=$1', [frame.id])
    const before = await versions()
    const selector = 'body > p:nth-of-type(1)'
    const comment = await (await owner.post(f + '/comments', { selector, text: 'Here', snippet: '<p>Hi</p>' })).json()
    expect(comment.elementId).toMatch(/^[a-z0-9]{6}$/)
    expect(await (await owner.post(f + '/element-id', { selector })).json()).toMatchObject({
      elementId: comment.elementId,
    })
    expect(await versions()).toEqual(before)
    expect(await (await owner.post(f + '/comments', { text: 'Pin', x: 1, y: 2 })).json()).toMatchObject({
      frameId: frame.id,
      x: 1,
      y: 2,
    })
    expect((await owner.post(f + '/element-id', {})).status).toBe(400)
    expect((await owner.post(f + '/element-id', { selector: '#none' })).status).toBe(409)
  })
  const upload = (client: Client, base: string) =>
    client.req(base + '/assets', {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'),
    })
  it('requires Rust edit access for uploads and respects view and comment links', async () => {
    const { base, pageId } = await canvas()
    expect((await upload(other, base)).status).toBe(403)
    for (const linkAccess of ['view', 'comment', 'edit']) {
      expect((await owner.patch(base, { linkAccess })).status).toBe(200)
      expect((await upload(other, base)).status).toBe(linkAccess === 'edit' ? 200 : 403)
      expect((await other.put(base + '/guidelines/doc', { markdown: 'doc' })).status).toBe(
        linkAccess === 'edit' ? 200 : 403,
      )
      expect((await other.post(base + '/comments', { pageId, x: 1, y: 2, text: 'Pin' })).status).toBe(
        linkAccess === 'view' ? 403 : 200,
      )
      expect((await other.get(base + '/styleguide.md')).status).toBe(200)
    }
  })
  it('stores nothing when the role bridge is offline', async () => {
    const { base, id } = await canvas()
    const offline = await boot({ ...env(), RUST_SERVER_BIN: '' }, undefined, inject('templateDir'))
    try {
      const client = new Client(offline)
      client.cookies = owner.cookies
      expect((await upload(client, base)).status).toBe(503)
      expect(await db.pg.query('select id from assets where canvas_id=$1', [id])).toEqual([])
    } finally {
      offline.stop()
      await offline.stopped
    }
  })
  it('rolls back the document or stamp if the accompanying insert fails', async () => {
    const { base, id } = await canvas()
    const frame = await (
      await owner.post(base + '/frames', { name: 'Card', width: 400, height: 300, html: '<p>Original</p>' })
    ).json()
    const q = db.pg.query
    await q("alter table guideline_versions add constraint refuse_version check (markdown <> 'reject')")
    await q("alter table comments add constraint refuse_comment check (text <> 'reject')")
    try {
      expect((await owner.put(base + '/guidelines/doc', { markdown: 'reject' })).status).toBe(503)
      expect(await q('select name from guidelines where canvas_id=$1', [id])).toEqual([])
      expect(
        (await owner.post('/api/frames/' + frame.id + '/comments', { selector: 'body > p', text: 'reject' })).status,
      ).toBe(503)
      expect(await q('select html from frames where id=$1', [frame.id])).toEqual([{ html: '<p>Original</p>' }])
      expect(await q('select id from comments where canvas_id=$1', [id])).toEqual([])
    } finally {
      await q('alter table comments drop constraint refuse_comment')
      await q('alter table guideline_versions drop constraint refuse_version')
    }
  })
  it('keeps an open review beyond the latest hundred and refreshes external writes', async () => {
    const { base, id, pageId } = await canvas()
    const q = db.pg.query
    const doc = base + '/guidelines/doc'
    expect((await owner.put(doc, { markdown: 'original' })).status).toBe(200)
    await q("update guidelines set markdown='changed' where canvas_id=$1", [id])
    expect((await owner.put(doc, { title: 'Retitled' })).status).toBe(200)
    expect(await q('select markdown from guidelines where canvas_id=$1', [id])).toEqual([{ markdown: 'changed' }])
    await q("insert into reviews (id,canvas_id,page_id,author_name,created_at) values ('active',$1,$2,'Owner',1)", [
      id,
      pageId,
    ])
    await q(
      `insert into comments(id,canvas_id,page_id,x,y,snippet,from_name,text,at,review_id)
      select 'pin-'||n,$1,$2,0,0,'','Owner','test',n,case when n=1 then 'active' end from generate_series(1,102) n`,
      [id, pageId],
    )
    const reply = (n: number) => owner.post('/api/comments/pin-' + n + '/replies', { text: 'reply' })
    expect((await reply(2)).status).toBe(404)
    expect((await reply(1)).status).toBe(200)
    expect((await reply(3)).status).toBe(404)
    expect((await reply(102)).status).toBe(200)
  })
  it('matches Node responses for invalid inputs, guests and a link viewer', async () => {
    const { base, pageId } = await canvas()
    const frame = await (
      await owner.post(base + '/frames', { name: 'Card', width: 400, height: 300, html: '<p>Text</p>' })
    ).json()
    const f = '/api/frames/' + frame.id
    const media = base + '/pages/' + pageId + '/media'
    const doc = base + '/guidelines/doc'
    expect((await owner.patch(base, { linkAccess: 'view' })).status).toBe(200)
    expect(
      (await owner.put(base + '/guidelines/brand', { markdown: '  Hello\r\nworld ', title: 'Brand' })).status,
    ).toBe(200)
    expect(
      (
        await owner.put(media + '/video', {
          kind: 'video',
          transcript: { language: 'en', words: [{ text: 'Yes', start: 0, end: 1 }] },
        })
      ).status,
    ).toBe(200)
    const stamp = await (
      await owner.post(f + '/comments', {
        text: 'Hello',
        selector: 'body > p',
        x: 3,
        y: 4,
        elementOrigin: { x: 1, y: 2 },
      })
    ).json()
    expect(stamp.elementId).toMatch(/^[a-z0-9]{6}$/)
    expect(await db.pg.query('select element_origin from comments where id=$1', [stamp.id])).toEqual([
      { element_origin: { x: 1, y: 2 } },
    ])
    const control = await boot(
      { ...env(), RUST_SERVER_BIN: '', DIAZO_TEST_CANVAS_OWNER: '' },
      undefined,
      inject('templateDir'),
    )
    try {
      const node = new Client(control)
      node.cookies = owner.cookies
      const read = async (client: Client) => (await client.get(base)).json()
      expect(await read(owner)).toEqual(await read(node))
      expect(await (await owner.get(media)).json()).toEqual(await (await node.get(media)).json())
      const cases: [Client, string, string, unknown?][] = [
        [owner, 'PUT', doc + '!', { markdown: 'bad' }],
        [owner, 'PUT', doc, { x: 1 }],
        [owner, 'GET', base + '/styleguide.md'],
        [owner, 'GET', doc + '/history'],
        [owner, 'GET', base + '/guidelines/brand/history'],
        [owner, 'PUT', media + '/a', { kind: 'video', trimIn: 2, trimOut: 1 }],
        [owner, 'DELETE', media + '/missing'],
        [owner, 'POST', base + '/comments', { pageId, x: 1, y: 2, text: ' ' }],
        [owner, 'POST', base + '/comments', { pageId, x: 1, y: 2, timeStart: 1, text: 'hi' }],
        [owner, 'POST', f + '/comments', { text: '' }],
        [owner, 'POST', f + '/element-id', { selector: '#unknown' }],
        [owner, 'POST', '/api/comments/missing/replies', { text: 'reply' }],
        [owner, 'POST', '/api/comments/missing/resolve', {}],
        [owner, 'PATCH', '/api/comments/' + stamp.id + '/anchor', {}],
        [owner, 'PATCH', '/api/comments/' + stamp.id + '/anchor', { frameId: frame.id, x: 1 }],
        [owner, 'PATCH', '/api/comments/' + stamp.id + '/anchor', { frameId: 'missing', x: 1, y: 2 }],
        [other, 'POST', '/api/comments/' + stamp.id + '/resolve'],
        [new Client(server), 'POST', '/api/comments/' + stamp.id + '/resolve'],
        [other, 'POST', f + '/comments', { text: 'denied' }],
        [other, 'POST', f + '/element-id', { selector: 'body > p' }],
        [other, 'PUT', media + '/a', { kind: 'audio' }],
        [other, 'PUT', doc, { markdown: 'denied' }],
        [new Client(server), 'GET', base + '/styleguide.md'],
        [new Client(server), 'POST', base + '/comments', { pageId, x: 1, y: 2, text: 'denied' }],
      ]
      for (const [client, method, route, body] of cases) {
        const reference = new Client(control)
        reference.cookies = client.cookies
        const send = async (c: Client) => {
          const response = await c.req(route, { method, body: JSON.stringify(body) })
          return [response.status, await response.text()]
        }
        expect(await send(client), method + ' ' + route).toEqual(await send(reference))
      }
    } finally {
      control.stop()
      await control.stopped
    }
  })
  it('matches browser snippets and preserves anchors like Node', async () => {
    const control = await boot(
      { ...env(), RUST_SERVER_BIN: '', DIAZO_TEST_CANVAS_OWNER: '' },
      undefined,
      inject('templateDir'),
    )
    try {
      const node = new Client(control)
      node.cookies = owner.cookies
      for (const client of [node, owner]) {
        const c = await (await client.post('/api/canvases', { name: 'Entities' })).json()
        for (const [html, selector, snippet] of [
          ['<p>Don&rsquo;t stop</p>', 'body > p', '<p>Don’t stop</p>'],
          ['<a href="/x">Next &rarr;</a>', 'body > a', '<a href="/x">Next →</a>'],
          ['<p>A &middot; B &bull; &eacute; &euro; &#150;</p>', 'body > p', '<p>A · B • é € –</p>'],
          [
            '<a href="/?a=1&copy=2" title="a\r\nb">Link</a>',
            'body > a',
            '<a href="/?a=1&amp;copy=2" title="a\nb">Link</a>',
          ],
          ['<svg><foreignObject><p>Text</p></foreignObject></svg>', 'body > svg > foreignObject > p', '<p>Text</p>'],
        ] as const) {
          for (const action of ['element-id', 'comments']) {
            const frame = await (
              await client.post('/api/canvases/' + c.id + '/frames', { name: 'Entity', width: 320, height: 200, html })
            ).json()
            const response = await client.post('/api/frames/' + frame.id + '/' + action, {
              selector,
              snippet,
              text: 'Here',
            })
            expect(response.status, html).toBe(200)
            expect((await response.json()).elementId, html).toMatch(/^[a-z0-9]{6}$/)
          }
        }
      }
    } finally {
      control.stop()
      await control.stopped
    }
  })
  it('persists a whole thread before acknowledging resolution', async () => {
    const { base, pageId, id } = await canvas()
    const root = await (await owner.post(base + '/comments', { pageId, x: 1, y: 2, text: 'Pin' })).json()
    const thread = '/api/comments/' + root.id
    for (let i = 0; i < 6; i++) expect((await owner.post(thread + '/replies', { text: 'Reply ' + i })).status).toBe(200)
    expect((await owner.post(thread + '/resolve')).status).toBe(200)
    expect(await db.pg.query('select id from comments where canvas_id=$1 and resolved_at is null', [id])).toEqual([])
    expect((await owner.post(thread + '/replies', { text: 'late' })).status).toBe(404)
  })
})
