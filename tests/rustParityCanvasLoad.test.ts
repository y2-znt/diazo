/*
 * DIA-59-2: a whole canvas, its comments and a frame's version list read from
 * Postgres by Rust, byte for byte as Node writes them, behind
 * DIAZO_TEST_CANVAS_LOAD. Needs the built binary in DIAZO_SERVER_BIN.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { OutgoingHttpHeaders } from 'node:http'
import { connect, createServer as createTcp, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { boot, Client, until, type Server } from './harness.ts'
import {
  differences,
  POWERED_BY,
  rustBinary,
  send,
  startMiddle,
  startRust,
  writtenBy,
  type Answer,
  type Middle,
  type RustServer,
} from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()
const GZIP = { 'accept-encoding': 'gzip' }

describe.skipIf(!binary)('Node and Rust load the same canvas', () => {
  let dir: string
  let file: string
  let node: Server
  let rust: RustServer
  let database: Awaited<ReturnType<typeof startDatabase>>
  let env: Record<string, string>
  let middle: Middle
  let owner: Client
  let member: Client
  let mate: Client
  let link: Client
  let ownerId: string
  let memberId: string
  let mateId: string
  let secret: string
  let floatNumbers: number[] = []
  const FLOATS = 'floats'
  const RICH = 'rich'
  const OLD = 'old'
  const COMMENTS = 'comments'
  const BIG = 'big'
  const LIBRARY = 'library'
  const PRIVATE = 'private'

  const made = async <T>(response: Promise<Response>): Promise<T> => {
    const res = await response
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
    return (await res.json()) as T
  }
  const unpack = (answer: Answer) => {
    const bytes = Buffer.from(answer.body, 'latin1')
    return (answer.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes).toString()
  }
  const plain = (answer: Answer) => {
    const { 'content-length': _length, 'transfer-encoding': _chunked, ...headers } = answer.headers
    return { ...answer, headers, body: unpack(answer) }
  }
  const open = (port: number, id: string, person: Client, query = '', headers: OutgoingHttpHeaders = {}) =>
    send(port, 'GET', `/api/canvases/${id}${query}`, { cookie: person.header(), ...headers })
  const both = async (url: string, person: Client, headers: OutgoingHttpHeaders = {}) => {
    const asked = { cookie: person.header(), ...headers }
    const [a, b] = [await send(node.port, 'GET', url, asked), await send(rust.port, 'GET', url, asked)]
    expect(b.headers['content-encoding']).toBe(a.headers['content-encoding'])
    expect(differences(plain(a), plain(b)), POWERED_BY).toEqual(['header:x-powered-by'])
    return { by: writtenBy(b), answer: b, text: unpack(b) }
  }
  const canvasAskedDirectly = () =>
    middle.asked.filter((url) => url.includes('/internal/canvases/') && !url.includes('/role?'))
  const settled = (sql: string, params: unknown[]) =>
    until(async () => (await database.pg.query(sql, params)).length > 0, sql)

  const insert = async (table: string, row: Record<string, unknown>, jsonb: string[] = []) => {
    const names = Object.keys(row)
    const values = names.map((name) => row[name])
    const marks = names.map((name, i) => (jsonb.includes(name) ? `$${i + 1}::jsonb` : `$${i + 1}`))
    await database.pg.query(
      `insert into ${table} (${names.map((name) => `"${name}"`).join(',')}) values (${marks.join(',')})`,
      values,
    )
  }
  const json = (value: unknown) => JSON.stringify(value)

  async function seed() {
    const richPages = [
      { id: 'rich:p1', name: 'Page 1' },
      { id: 'rich:p2', name: 'Page 2' },
    ]
    await insert(
      'workspaces',
      {
        id: 'ws-1',
        name: 'Studio',
        owner_id: ownerId,
        frame_statuses: json([
          { id: 'idea', name: 'Idea', color: '#112233', category: 'draft' },
          { id: 'check', name: 'Check', color: '#223344', category: 'review' },
          { id: 'ship', name: 'Ship', color: '#334455', category: 'approved' },
          { id: 'live', name: 'Live', color: '#445566', category: 'done' },
        ]),
        created_at: 1,
        updated_at: 2,
      },
      ['frame_statuses'],
    )
    await insert(
      'canvases',
      {
        id: RICH,
        name: 'Été ✓',
        pages: json(richPages),
        guides: json([
          { pageId: 'rich:p1', axis: 'v', at: 12.5 },
          { pageId: 'rich:p2', axis: 'h', at: 0 },
        ]),
        token_themes: json(['light', 'dark']),
        owner_id: ownerId,
        link_access: 'comment',
        published_at: 0,
        description: '',
        category: 'not-a-category',
        copy_count: 0,
        workspace_id: 'ws-1',
        thumbnail_frame_id: '',
        created_at: 100,
        updated_at: 200,
      },
      ['pages', 'guides', 'token_themes'],
    )
    const frames = [
      {
        id: 'rich-f1',
        canvas_id: RICH,
        page_id: 'rich:p1',
        name: 'Hero',
        x: 1.5,
        y: -2.25,
        width: 1440,
        height: 900,
        html: `<div>é 👩‍🚀 "quote" \\ \u0001\u001f \u2028\u2029 ${'long '.repeat(400)}</div>`,
        created_at: 100,
        updated_at: 101,
        updated_by: 'Owner',
        demo: true,
        hidden: false,
        locked: null,
        z: 2,
        rotation: 45.5,
        approval: '{"status":"ready_for_dev","note":"old ✓","b":1.0,"a":-0,"big":9007199254740993}',
        lint: null,
        checks: '{"score":80,"issues":[],"ratio":1.0,"large":9007199254740993,"negative":-0,"tiny":0.10,"b":1,"a":2}',
      },
      {
        id: 'rich-f2',
        canvas_id: RICH,
        page_id: 'rich:p1',
        name: 'Second',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        html: '',
        created_at: 50,
        updated_at: 51,
        updated_by: 'Owner2',
        demo: null,
        hidden: true,
        locked: false,
        z: null,
        rotation: null,
        approval: null,
        lint: '{"rule":"x","n":1.0}',
        checks: null,
      },
      {
        id: 'rich-f3',
        canvas_id: RICH,
        page_id: 'rich:p2',
        name: 'Third',
        x: -10.5,
        y: 20,
        width: 320.25,
        height: 480,
        html: '<p>third</p>',
        created_at: 10,
        updated_at: 11,
        updated_by: 'Zoé',
        demo: false,
        hidden: null,
        locked: null,
        z: 1.5,
        rotation: 0,
        approval: '{"category":"draft","extra":[1,2.0,{"b":1,"a":2}]}',
        lint: null,
        checks: null,
      },
    ]
    for (const frame of frames) await insert('frames', frame, ['approval', 'lint', 'checks'])

    for (const userId of [memberId, mateId]) {
      await insert('canvas_members', {
        canvas_id: RICH,
        user_id: userId,
        added_by: ownerId,
        added_at: 20,
      })
    }
    await insert('memory_references', {
      id: 'ref-b',
      canvas_id: RICH,
      frame_id: 'rich-f1',
      title: 'Ref B',
      html: '<p>ref</p>',
      width: 1440.5,
      height: 900,
      pinned_by: 'Owner',
      pinned_at: 500,
    })
    await insert('memory_references', {
      id: 'ref-a',
      canvas_id: RICH,
      frame_id: 'rich-f3',
      title: 'Ref A',
      html: '',
      width: 0.1,
      height: 1e21,
      pinned_by: 'Zoé',
      pinned_at: 500,
    })
    for (const [id, code, source, mainFrame] of [
      ['comp-b', null, null, 'rich-f1'],
      ['comp-a', '{"ts":"x","v":1.0,"nested":{"b":1,"a":2}}', '{"id":"c","tags":["a","b"]}', null],
      ['comp-c', 'false', '""', 'rich-f2'],
    ] as const) {
      await insert(
        'components',
        {
          canvas_id: RICH,
          id,
          name: 'Card',
          description: id === 'comp-a' ? 'described' : '',
          template: '<div>{{slot}}</div>',
          css: '.x{color:red}',
          raw_css: '.x { color: red }',
          head: json(['<style>.x{}</style>']),
          props: json([{ name: 'title', type: 'string' }]),
          slots: json([{ name: 'default' }]),
          rev: 2,
          main_frame_id: mainFrame,
          code,
          source,
          history: json([{ rev: 1, note: 'old', n: 1.0, order: 2 }]),
          created_at: 10,
          updated_at: 20,
          updated_by: 'Owner',
        },
        ['head', 'props', 'slots', 'code', 'source', 'history'],
      )
    }
    await insert('guidelines', {
      canvas_id: RICH,
      name: 'tone',
      markdown: '# tone',
      title: null,
      updated_at: 10,
      updated_by: 'Owner',
      x: 0,
      y: -5,
    })
    await insert('guidelines', {
      canvas_id: RICH,
      name: 'voice',
      markdown: '',
      title: '',
      updated_at: 11,
      updated_by: 'Owner',
      x: null,
      y: null,
    })
    await insert('canvas_skills', {
      canvas_id: RICH,
      name: 'alpha',
      description: '',
      markdown: 'md 👩‍🚀',
      updated_at: 12,
      updated_by: 'Owner',
    })
    await insert(
      'compositions',
      {
        id: 'composition-1',
        canvas_id: RICH,
        page_id: 'rich:p1',
        duration: 6.5,
        fps: 30,
        width: 1920,
        height: 1080,
        poster_time: 0,
        tracks: '{"order":[2,1.0,0.10],"items":[{"b":1,"a":-0}]}',
        direction: '{"from":"a","to":"b","n":1.0}',
        motion_blur: '{"samples":8,"shutter":0.5}',
        revision: 2,
        created_at: 10,
        updated_at: 11,
        updated_by: 'Owner',
      },
      ['tracks', 'direction', 'motion_blur'],
    )
    await insert(
      'design_tokens',
      {
        canvas_id: RICH,
        name: '--color-primary',
        type: 'color',
        value: '#fff',
        themes: '{"dark":"#000","light":"#fff","b":1.0,"a":2,"10":3,"9":4}',
        description: '',
        order: 0,
        updated_at: 10,
        updated_by: 'Owner',
      },
      ['themes'],
    )
    await insert('design_tokens', {
      canvas_id: RICH,
      name: '--space',
      type: 'dimension',
      value: '8px',
      themes: null,
      description: null,
      order: 1.5,
      updated_at: 11,
      updated_by: 'Owner',
    })
    await insert(
      'design_tokens',
      {
        canvas_id: RICH,
        name: '--empty-themes',
        type: 'color',
        value: '#000',
        themes: '{}',
        description: null,
        order: 2,
        updated_at: 12,
        updated_by: 'Owner',
      },
      ['themes'],
    )

    await insert('canvases', {
      id: OLD,
      name: 'Old',
      pages: null,
      guides: null,
      token_themes: null,
      owner_id: null,
      link_access: null,
      published_at: null,
      description: null,
      category: null,
      copy_count: 0,
      workspace_id: null,
      thumbnail_frame_id: null,
      created_at: 1,
      updated_at: 2,
    })
    await insert('frames', {
      id: 'old-f1',
      canvas_id: OLD,
      page_id: 'old:page1',
      name: 'Old frame',
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      html: '',
      created_at: 1,
      updated_at: 2,
      updated_by: 'legacy',
      demo: null,
      hidden: null,
      locked: null,
      z: null,
      rotation: null,
      approval: null,
      lint: null,
      checks: null,
    })

    await insert('canvases', {
      id: LIBRARY,
      name: 'Library',
      pages: null,
      owner_id: ownerId,
      link_access: 'view',
      created_at: 30,
      updated_at: 40,
    })
    await insert(
      'libraries',
      {
        canvas_id: LIBRARY,
        description: 'A library',
        rules: '{}',
        taxonomy: '{}',
        visibility: 'public',
        index_state: '{"status":"done","total":2,"done":2,"rendered":2,"failed":0,"startedAt":1,"finishedAt":2}',
        rules_version: 3,
        disabled_at: null,
        describe_items: true,
        created_at: 30,
        updated_at: 40,
        updated_by: ownerId,
      },
      ['rules', 'taxonomy', 'index_state'],
    )
    for (const [itemId, parentId] of [
      ['item-1', null],
      ['variant-1', 'item-1'],
    ] as const) {
      await insert(
        'library_items',
        {
          canvas_id: LIBRARY,
          item_id: itemId,
          parent_id: parentId,
          frame_id: 'lib-f1',
          page_id: 'library:page1',
          position: 0,
          label: 'A',
          description: '',
          kind: 'frame',
          source: 'index',
          category: 'ui',
          tags: json(['a']),
          mode: 'static',
          locator: '{}',
          box: null,
          scripted: false,
          status: 'active',
          findings: '[]',
          hash: 'h1',
          rev: 1,
          search_text: 'a',
          indexed_at: 1,
        },
        ['tags', 'locator', 'findings'],
      )
    }
    await insert(
      'canvases',
      {
        id: PRIVATE,
        name: 'Private',
        pages: json([{ id: 'private:p1', name: 'P1' }]),
        owner_id: ownerId,
        link_access: null,
        created_at: 50,
        updated_at: 60,
      },
      ['pages'],
    )
    await insert('frames', {
      id: 'private-f1',
      canvas_id: PRIVATE,
      page_id: 'private:p1',
      name: 'Private frame',
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      html: '',
      created_at: 1,
      updated_at: 2,
      updated_by: 'Owner',
      demo: null,
      hidden: null,
      locked: null,
      z: null,
      rotation: null,
      approval: null,
      lint: null,
      checks: null,
    })
    await insert('canvases', {
      id: COMMENTS,
      name: 'Comments',
      pages: null,
      owner_id: ownerId,
      link_access: 'view',
      created_at: 10,
      updated_at: 20,
    })
    await insert('reviews', {
      id: 'rev-open',
      canvas_id: COMMENTS,
      page_id: 'comments:page1',
      status: 'sent',
      author_name: 'Owner',
      created_at: 1,
    })
    await insert('reviews', {
      id: 'rev-done',
      canvas_id: COMMENTS,
      page_id: 'comments:page1',
      status: 'done',
      author_name: 'Owner',
      created_at: 2,
    })
    await insert('reviews', {
      id: 'rev-unknown',
      canvas_id: COMMENTS,
      page_id: 'comments:page1',
      status: 'weird',
      author_name: 'Owner',
      created_at: 3,
    })
    const addComment = (id: string, at: number, extra: Record<string, unknown> = {}) =>
      insert(
        'comments',
        {
          id,
          canvas_id: COMMENTS,
          snippet: 'snip',
          from_name: 'Zoé',
          text: `comment ${id}`,
          at,
          ...extra,
        },
        ['element_origin', 'ink', 'targets', 'refs'],
      )
    for (let i = 0; i < 110; i++) {
      const n = String(i).padStart(3, '0')
      const extra: Record<string, unknown> = {}
      if (i === 109) {
        Object.assign(extra, {
          page_id: 'comments:page1',
          x: 0,
          y: 12.5,
          parent_id: 'parent-1',
          time_start: 0,
          time_end: 3.5,
          element_origin: '{"x":1.0,"y":2.5,"b":1,"a":2}',
          ink: '{"color":"red","strokes":[],"bbox":{"x":0,"y":0,"width":10,"height":10},"extra":{"b":1,"a":2}}',
          intent: 'fix',
          targets: '[{"kind":"element","selector":".a","relation":"points","n":1.0}]',
          refs: '[{"type":"url","value":"x","n":1.0}]',
          for_agent: true,
          from_user_id: ownerId,
        })
      } else if (i === 108) {
        Object.assign(extra, {
          element_id: 'el-1',
          target_agent: 'DOOP',
          claimed_by: 'doop',
          claimed_at: 100,
          resolved_by: 'y2',
          resolved_at: 200,
          intent: 'bogus',
        })
      } else if (i === 107) {
        Object.assign(extra, { selector: 'body', frame_id: 'some-frame' })
      } else if (i === 106) {
        Object.assign(extra, { failed_at: 300, failure_reason: 'failed', claimed_at: 250 })
      }
      await addComment(`reg-${n}`, 1000 + i, extra)
    }
    for (const id of ['tie-a', 'tie-b']) await addComment(id, 5000)
    for (let i = 1; i <= 5; i++) await addComment(`open-${i}`, i, { review_id: 'rev-open' })
    for (let i = 6; i <= 10; i++) await addComment(`done-${i}`, i, { review_id: 'rev-done' })
    for (const at of [-1, -2]) await addComment(`unknown-${at}`, at, { review_id: 'rev-unknown' })

    const bigPages = [
      { id: 'big:p1', name: 'P1' },
      { id: 'big:p2', name: 'P2' },
    ]
    await insert(
      'canvases',
      {
        id: BIG,
        name: 'Big',
        pages: json(bigPages),
        owner_id: ownerId,
        link_access: 'view',
        created_at: 1,
        updated_at: 2,
      },
      ['pages'],
    )
    await database.pg.query(
      `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by, z)
       select 'big-f-' || g, $1, case when g <= 250 then 'big:p1' else 'big:p2' end,
              'Frame ' || g, g, -g, 1440, 900,
              case when g = 1 then repeat('<div>é 👩‍🚀 ', 45000) || '</div>' else '<p>' || g || '</p>' end,
              1000 + g, 1000 + g, 'Owner', g
       from generate_series(1, 500) g`,
      [BIG],
    )
    await database.pg.query(
      `insert into frame_versions (id, frame_id, canvas_id, html, width, height, saved_at, saved_by, saved_by_kind, run_id)
       select 'big-v-' || lpad(g::text, 2, '0'), 'big-f-1', $1,
              'a' || repeat('😀', g::int) || 'b',
              case when g % 2 = 0 then 1440.5 else 1440 end,
              900, 2000 + g, 'Zoé',
              case when g % 3 = 0 then 'user' when g % 3 = 1 then 'agent' else 'robot' end,
              case when g % 4 = 0 then '' when g % 4 = 1 then null else 'run-' || g end
       from generate_series(1, 50) g`,
      [BIG],
    )
    await database.pg.query(
      `insert into comments (id, canvas_id, snippet, from_name, text, at)
       select 'big-c-' || lpad(g::text, 3, '0'), $1, '', 'Zoé', 'comment ' || g, 10000 + g
       from generate_series(1, 120) g`,
      [BIG],
    )

    await insert(
      'canvases',
      {
        id: FLOATS,
        name: 'Floats',
        pages: json([{ id: 'floats:p1', name: 'P1' }]),
        owner_id: ownerId,
        link_access: 'view',
        created_at: 1,
        updated_at: 2,
      },
      ['pages'],
    )
    let seed = 5959
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    floatNumbers = Array.from({ length: 2000 }, () => (random() - 0.5) * 4000 + random() / 1e6)
    await insert(
      'compositions',
      {
        id: 'floats-comp',
        canvas_id: FLOATS,
        page_id: 'floats:p1',
        duration: 1,
        fps: 30,
        width: 10,
        height: 10,
        poster_time: 0,
        tracks: json(floatNumbers),
        revision: 1,
        created_at: 1,
        updated_at: 1,
        updated_by: 'Owner',
      },
      ['tracks'],
    )
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'diazo-test-canvas-load-'))
    file = path.join(dir, 'versions')
    database = await startDatabase()
    env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: file,
    }
    node = await boot(env, undefined, inject('templateDir'))
    const signUp = (name: string) => new Client(node).signUp(`${name}@test.dev`, name)
    owner = await signUp('owner')
    member = await signUp('member')
    mate = await signUp('mate')
    link = await signUp('link')
    ownerId = (await made<{ id: string }>(owner.get('/api/me'))).id
    memberId = (await made<{ id: string }>(member.get('/api/me'))).id
    mateId = (await made<{ id: string }>(mate.get('/api/me'))).id
    const dataDir = node.dataDir
    node.stop({ keepData: true })
    await node.stopped
    await seed()
    node = await boot(env, dataDir, inject('templateDir'))
    middle = await startMiddle(() => node.port)
    rust = await startRust(binary as string, {
      env: {
        ...env,
        BETTER_AUTH_URL: node.base,
        NODE_SERVER_URL: middle.url,
        DIAZO_TEST_CANVAS_LOAD: '1',
      },
    })
    secret = readFileSync(file).subarray(8, 72).toString('latin1')
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    middle?.close()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes a rich canvas, old fields and every page identically', async () => {
    middle.asked = []
    for (const [id, person] of [
      [RICH, owner],
      [RICH, member],
      [RICH, link],
      [OLD, link],
    ] as const) {
      for (const query of ['', '?pageId=rich:p1', '?pageId=rich:p2']) {
        if (id !== RICH && query) continue
        for (const headers of [{}, GZIP, { 'accept-encoding': 'gzip;q=0' }]) {
          const { by } = await both(`/api/canvases/${id}${query}`, person, headers)
          expect(by).toBe('rust')
        }
      }
    }
    expect(canvasAskedDirectly()).toEqual([])
    const rich = JSON.parse((await both(`/api/canvases/${RICH}`, owner)).text) as {
      frames: { id: string; html: string; htmlDeferred?: boolean }[]
      role: string
      frameStatuses: { id: string }[]
      memberIds: string[]
    }
    expect(rich.frames.map((frame) => frame.id)).toEqual(['rich-f3', 'rich-f1', 'rich-f2'])
    expect(rich.frameStatuses.map((status) => status.id)).toEqual(['idea', 'check', 'ship', 'live'])
    expect(rich.memberIds).toHaveLength(2)
    const opened = JSON.parse((await both(`/api/canvases/${RICH}?pageId=rich:p1`, owner)).text) as typeof rich
    expect(opened.frames.find((frame) => frame.id === 'rich-f1')?.html).toContain('é')
    expect(opened.frames.find((frame) => frame.id === 'rich-f3')).toMatchObject({ html: '', htmlDeferred: true })
    expect((JSON.parse((await both(`/api/canvases/${RICH}`, link)).text) as { role: string }).role).toBe('comment')
    expect((JSON.parse((await both(`/api/canvases/${LIBRARY}`, link)).text) as { role: string }).role).toBe('view')
  })

  it('answers 400 for an unknown page, 304 and gzip as Node does', async () => {
    const missing = await both(`/api/canvases/${RICH}?pageId=nope`, owner)
    expect([missing.by, missing.answer.status, missing.text]).toEqual(['rust', 400, '{"error":"page not found"}'])
    const plainRich = await both(`/api/canvases/${RICH}`, owner)
    expect(JSON.parse(plainRich.text)).not.toHaveProperty('library')
    const etag = plainRich.answer.headers.etag!
    const same = await both(`/api/canvases/${RICH}`, owner, { 'if-none-match': etag })
    expect([same.by, same.answer.status, same.answer.body]).toEqual(['rust', 304, ''])
    const gz = await both(`/api/canvases/${RICH}`, owner, GZIP)
    expect(gz.answer.headers['content-encoding']).toBe('gzip')
  })

  it('leaves odd addresses to Node, unchanged', async () => {
    const cookie = owner.header()
    for (const url of [
      `/api/canvases/${RICH}/`,
      `/API/canvases/${RICH}`,
      `/api/canvases/${RICH}?pageId=`,
      `/api/canvases/${RICH}?pageId=rich:p1&pageId=rich:p2`,
      `/api/canvases/${RICH}?pageId[]=rich:p1`,
    ]) {
      const [a, b] = [await send(node.port, 'GET', url, { cookie }), await send(rust.port, 'GET', url, { cookie })]
      expect(differences(a, b), url).toEqual([])
      expect(writtenBy(b)).toBe('node')
    }
  })

  it('matches comments at room opening on the window and their fields', async () => {
    const room = await owner.room(COMMENTS)
    const init = room.messages.find((message) => message.type === 'init') as unknown as { comments: unknown[] }
    room.close()
    const expected = Buffer.from(JSON.stringify(init.comments))
    const answer = await send(rust.port, 'GET', `/internal/test/canvases/${COMMENTS}/comments`, {
      'x-diazo-secret': secret,
    })
    expect([writtenBy(answer), answer.status]).toEqual(['rust', 200])
    expect(Buffer.from(answer.body, 'latin1').equals(expected)).toBe(true)
    expect(init.comments).toHaveLength(107)
  })

  it('refuses the comments endpoint without the secret', async () => {
    for (const headers of [{}, { 'x-diazo-secret': 'wrong' }]) {
      const answer = await send(rust.port, 'GET', `/internal/test/canvases/${COMMENTS}/comments`, headers)
      expect(answer.status).toBe(404)
    }
  })

  it('lists versions exactly, including emoji length and odd kinds', async () => {
    const empty = await both('/api/frames/rich-f2/versions', owner)
    expect([empty.by, empty.answer.status, empty.text]).toEqual(['rust', 200, '[]'])
    for (const headers of [{}, GZIP, { 'accept-encoding': 'gzip;q=0' }]) {
      const list = await both('/api/frames/big-f-1/versions', owner, headers)
      expect(list.by).toBe('rust')
    }
    const list = JSON.parse((await both('/api/frames/big-f-1/versions', owner)).text) as {
      id: string
      savedAt: number
      savedByKind?: string
      htmlBytes: number
      runId?: string
      width: number
    }[]
    expect(list).toHaveLength(50)
    expect(list[0]!.savedAt).toBeGreaterThan(list[49]!.savedAt)
    expect(list.find((version) => version.id === 'big-v-50')?.htmlBytes).toBe(52)
    expect(list.find((version) => version.id === 'big-v-50')?.savedByKind).toBeUndefined()
    expect(list.find((version) => version.id === 'big-v-50')?.runId).toBe('run-50')
    expect(list.find((version) => version.id === 'big-v-49')).toMatchObject({ savedByKind: 'agent' })
    expect(list.find((version) => version.id === 'big-v-49')?.runId).toBeUndefined()
    expect(list.find((version) => version.id === 'big-v-48')).toMatchObject({ savedByKind: 'user' })
    expect(list.find((version) => version.id === 'big-v-48')?.runId).toBeUndefined()
    expect(list.find((version) => version.id === 'big-v-47')?.savedByKind).toBeUndefined()
    expect(list.find((version) => version.id === 'big-v-47')?.runId).toBe('run-47')
    expect(list.find((version) => version.id === 'big-v-02')?.width).toBe(1440.5)
  })

  it('leaves refused versions to Node, as they say', async () => {
    for (const [url, person, status, by] of [
      ['/api/frames/missing/versions', owner, 404, 'node'],
      ['/api/frames/rich-f1/versions', link, 200, 'rust'],
      ['/api/frames/private-f1/versions', link, 403, 'node'],
    ] as const) {
      const asked = { cookie: person.header() }
      const [a, b] = [await send(node.port, 'GET', url, asked), await send(rust.port, 'GET', url, asked)]
      expect(differences(a, b)).toEqual(by === 'rust' ? ['header:x-powered-by'] : [])
      expect([b.status, writtenBy(b)]).toEqual([status, by])
    }
  })

  it('serves the big canvas under 5 s and matches byte for byte', async () => {
    const started = performance.now()
    const answer = await open(rust.port, BIG, owner)
    const elapsed = performance.now() - started
    expect([writtenBy(answer), answer.status]).toEqual(['rust', 200])
    expect(elapsed).toBeLessThan(5000)
    const expected = await open(node.port, BIG, owner)
    expect(differences(plain(expected), plain(answer)), POWERED_BY).toEqual(['header:x-powered-by'])
    const page = await both(`/api/canvases/${BIG}?pageId=big:p2`, owner)
    expect(page.by).toBe('rust')
    const versionsStart = performance.now()
    const versions = await both('/api/frames/big-f-1/versions', owner)
    expect([versions.by, performance.now() - versionsStart < 5000]).toEqual(['rust', true])
    const commentsStart = performance.now()
    const comments = await send(rust.port, 'GET', `/internal/test/canvases/${BIG}/comments`, {
      'x-diazo-secret': secret,
    })
    expect([comments.status, performance.now() - commentsStart < 5000]).toEqual([200, true])
    expect(JSON.parse(Buffer.from(comments.body, 'latin1').toString())).toHaveLength(100)
    console.log(`canvas load big: ${elapsed.toFixed(0)} ms`)
  }, 60_000)

  it('gives up on a silent database after 5 s and lets Node answer the canvas', async () => {
    const silentProxy = async () => {
      const target = new URL(database.pg.url)
      let silent = false
      const sockets = new Set<Socket>()
      const proxy = createTcp((client) => {
        const up = connect(Number(target.port), '127.0.0.1')
        sockets.add(client)
        sockets.add(up)
        const close = () => {
          client.destroy()
          up.destroy()
          sockets.delete(client)
          sockets.delete(up)
        }
        client.on('error', close)
        up.on('error', close)
        client.on('close', close)
        up.on('close', close)
        client.on('data', (chunk) => {
          if (up.writable) up.write(chunk)
        })
        up.on('data', (chunk) => {
          if (!silent && client.writable) client.write(chunk)
        })
      })
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
      const url = new URL(database.pg.url)
      url.port = String((proxy.address() as AddressInfo).port)
      return {
        url,
        silence: () => {
          silent = true
        },
        close: () => {
          for (const socket of sockets) socket.destroy()
          proxy.close()
        },
      }
    }
    const proxiedEnv = (url: URL) => ({
      ...env,
      DATABASE_URL: url.href,
      BETTER_AUTH_URL: node.base,
      NODE_SERVER_URL: middle.url,
      DIAZO_TEST_CANVAS_LOAD: '1',
    })
    const canvasProxy = await silentProxy()
    const commentsProxy = await silentProxy()
    let slowCanvas: RustServer | undefined
    let slowComments: RustServer | undefined
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      slowCanvas = await startRust(binary as string, { env: proxiedEnv(canvasProxy.url) })
      slowComments = await startRust(binary as string, { env: proxiedEnv(commentsProxy.url) })
      // One open connection in the pool, so the next read starts a transaction instead of waiting for a new one.
      const warm = await send(slowComments.port, 'GET', `/internal/test/canvases/${BIG}/comments`, {
        'x-diazo-secret': secret,
      })
      expect([writtenBy(warm), warm.status]).toEqual(['rust', 200])
      middle.holds = [{ match: /\/role\?/, release: gate }]
      const askedBefore = middle.asked.length
      const timed = async (server: RustServer, path: string, headers: Record<string, string>) => {
        const started = performance.now()
        const guard = setTimeout(() => server.child.kill('SIGKILL'), 9000)
        try {
          const answer = await send(server.port, 'GET', path, headers)
          return { status: answer.status, by: writtenBy(answer), ms: performance.now() - started, answer }
        } finally {
          clearTimeout(guard)
        }
      }
      const canvasAnswer = timed(slowCanvas, `/api/canvases/${BIG}`, { cookie: owner.header() })
      await until(
        () => middle.asked.slice(askedBefore).some((url) => /\/role\?/.test(url)),
        'the canvas load to ask Node for its role',
      )
      canvasProxy.silence()
      commentsProxy.silence()
      const commentsAnswer = timed(slowComments, `/internal/test/canvases/${BIG}/comments`, {
        'x-diazo-secret': secret,
      })
      // The role takes 2 s, so only the bound on the whole load stops the canvas at 5 s: the read alone would end at 7 s.
      await new Promise((resolve) => setTimeout(resolve, 2000))
      release()
      const [canvas, comments] = await Promise.all([canvasAnswer, commentsAnswer])
      expect([canvas.by, canvas.status]).toEqual(['node', 200])
      expect([comments.by, comments.status]).toEqual(['rust', 503])
      expect(JSON.parse(Buffer.from(comments.answer.body, 'latin1').toString())).toEqual({
        error: 'the canvas load is not available, try again',
      })
      for (const ms of [canvas.ms, comments.ms]) {
        expect(ms).toBeGreaterThanOrEqual(4500)
        expect(ms).toBeLessThan(6500)
      }
    } finally {
      release()
      middle.holds = []
      canvasProxy.close()
      commentsProxy.close()
      slowCanvas?.child.kill()
      slowComments?.child.kill()
    }
  }, 20_000)

  it('serves a library with its counts and index from the database', async () => {
    const loaded = await both(`/api/canvases/${LIBRARY}`, link)
    expect(loaded.by).toBe('rust')
    const body = JSON.parse(loaded.text) as {
      library: { description: string; items: number; variants: number; rulesVersion: number }
    }
    expect(body.library).toMatchObject({ description: 'A library', items: 1, variants: 1, rulesVersion: 3 })
  })

  it('keeps every digit of 2000 fractional numbers', async () => {
    const loaded = await both(`/api/canvases/${FLOATS}`, owner)
    expect(loaded.by).toBe('rust')
    const body = JSON.parse(loaded.text) as { compositions: { tracks: number[] }[] }
    expect(body.compositions[0]?.tracks).toEqual(floatNumbers)
  })

  it('stops answering once access is removed', async () => {
    const id = (await made<{ id: string }>(owner.post('/api/canvases', { name: 'Public' }))).id
    await settled('select id from canvases where id = $1', [id])
    await made(owner.patch(`/api/canvases/${id}`, { linkAccess: 'view' }))
    await settled('select id from canvases where id = $1 and link_access = $2', [id, 'view'])
    const allowed = await send(rust.port, 'GET', `/api/canvases/${id}`, { cookie: link.header() })
    expect([writtenBy(allowed), allowed.status]).toEqual(['rust', 200])
    await made(owner.patch(`/api/canvases/${id}`, { linkAccess: 'none' }))
    await settled('select id from canvases where id = $1 and link_access is null', [id])
    const refused = await send(rust.port, 'GET', `/api/canvases/${id}`, { cookie: link.header() })
    expect([writtenBy(refused), refused.status]).toEqual(['node', 403])
  })

  describe('refuses what needs a repair, without writing anything', () => {
    const rowCounts = async (canvas: string) => {
      const rows = await database.pg.query<{ comments: number; frames: number }>(
        `select (select count(*) from comments where canvas_id = $1)::int as comments,
                (select count(*) from frames where canvas_id = $1)::int as frames`,
        [canvas],
      )
      return rows[0]!
    }
    const refusal = async (canvas: string, person: Client, codes: string[]) => {
      const before = await rowCounts(canvas)
      const answer = await send(rust.port, 'GET', `/api/canvases/${canvas}`, { cookie: person.header() })
      expect([writtenBy(answer), answer.status]).toEqual(['rust', 409])
      const text = unpack(answer)
      const body = JSON.parse(text) as { error: string; repairs: string[] }
      expect(body.error).toBe('canvas needs repair before Rust can load it')
      expect(body.repairs).toEqual(codes)
      expect(await rowCounts(canvas)).toEqual(before)
      const normal = await send(node.port, 'GET', `/api/canvases/${canvas}`, { cookie: person.header() })
      expect(normal.status).toBe(200)
      return answer
    }
    const newCanvas = async (name: string, linkAccess = 'view') => {
      const id = (await made<{ id: string }>(owner.post('/api/canvases', { name }))).id
      await settled('select id from canvases where id = $1', [id])
      await made(owner.patch(`/api/canvases/${id}`, { linkAccess }))
      if (linkAccess === 'none') await settled('select id from canvases where id = $1 and link_access is null', [id])
      else await settled('select id from canvases where id = $1 and link_access = $2', [id, linkAccess])
      return id
    }

    it('an orphan frame, a legacy anchor and an interrupted comment', async () => {
      const orphan = await newCanvas('orphan')
      const frame = (
        await made<{ id: string }>(owner.post(`/api/canvases/${orphan}/frames`, { name: 'f', html: '<p>x</p>' }))
      ).id
      await settled('select id from frames where id = $1 and page_id is not null', [frame])
      await database.pg.query('update frames set page_id = null where id = $1', [frame])
      await refusal(orphan, owner, ['orphan-frame'])

      const legacy = await newCanvas('legacy')
      await insert('comments', {
        id: 'legacy-1',
        canvas_id: legacy,
        frame_id: 'f1',
        element_id: null,
        selector: '.hero > div',
        snippet: '',
        from_name: 'Owner',
        text: 'old',
        at: 1,
      })
      await refusal(legacy, owner, ['legacy-comment-anchors'])
      const comments = await send(rust.port, 'GET', `/internal/test/canvases/${legacy}/comments`, {
        'x-diazo-secret': secret,
      })
      expect(comments.status).toBe(409)

      const interrupted = await newCanvas('interrupted')
      await insert('comments', {
        id: 'int-1',
        canvas_id: interrupted,
        snippet: '',
        from_name: 'Owner',
        text: 'waiting',
        at: 1,
        claimed_by: 'Diazo',
        claimed_at: 2,
      })
      await refusal(interrupted, owner, ['interrupted-comment'])
      const intComments = await send(rust.port, 'GET', `/internal/test/canvases/${interrupted}/comments`, {
        'x-diazo-secret': secret,
      })
      expect(intComments.status).toBe(409)
    })

    it('does not refuse selector body or a legacy anchor outside the window', async () => {
      const body = await newCanvas('body-selector')
      await insert('comments', {
        id: 'body-1',
        canvas_id: body,
        frame_id: 'f1',
        element_id: null,
        selector: 'body',
        snippet: '',
        from_name: 'Owner',
        text: 'not legacy',
        at: 1,
      })
      const ok = await send(rust.port, 'GET', `/api/canvases/${body}`, { cookie: owner.header() })
      expect([writtenBy(ok), ok.status]).toEqual(['rust', 200])

      const old = await newCanvas('old-legacy')
      await insert('comments', {
        id: 'old-legacy-1',
        canvas_id: old,
        frame_id: 'f1',
        element_id: null,
        selector: '.old',
        snippet: '',
        from_name: 'Owner',
        text: 'outside window',
        at: 1,
      })
      for (let i = 0; i < 100; i++) {
        await insert('comments', {
          id: `old-${i}`,
          canvas_id: old,
          snippet: '',
          from_name: 'Owner',
          text: 'inside',
          at: 10 + i,
        })
      }
      const legacyOut = await send(rust.port, 'GET', `/api/canvases/${old}`, { cookie: owner.header() })
      expect([writtenBy(legacyOut), legacyOut.status]).toEqual(['rust', 200])
      const list = await send(rust.port, 'GET', `/internal/test/canvases/${old}/comments`, {
        'x-diazo-secret': secret,
      })
      expect([list.status, (JSON.parse(Buffer.from(list.body, 'latin1').toString()) as unknown[]).length]).toEqual([
        200, 100,
      ])
    })

    it('a shape it cannot guarantee, and restores once Node repairs it', async () => {
      const shape = await newCanvas('shape')
      const answer = await send(rust.port, 'GET', `/api/canvases/${shape}`, { cookie: owner.header() })
      expect([writtenBy(answer), answer.status]).toEqual(['rust', 200])
      await database.pg.query(`update canvases set pages = '"oops"'::jsonb where id = $1`, [shape])
      await refusal(shape, owner, ['unsupported-shape'])
      await database.pg.query('update canvases set pages = null where id = $1', [shape])
      await settled('select id from canvases where id = $1 and pages is null', [shape])
      const repaired = await send(rust.port, 'GET', `/api/canvases/${shape}`, { cookie: owner.header() })
      expect([writtenBy(repaired), repaired.status]).toEqual(['rust', 200])
    })

    it('a frame whose z is NaN is refused as a shape it cannot order', async () => {
      const nan = await newCanvas('nan-frames')
      await database.pg.query(
        `insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by, z)
         select 'nan-f' || g, $1, $1 || ':page1', 'F' || g, 0, 0, 10, 10, '', g, g, 'Owner',
                case when g % 3 = 0 then 'NaN'::float8 else (100 - g)::float8 end
         from generate_series(1, 40) g`,
        [nan],
      )
      const refused = await refusal(nan, owner, ['unsupported-shape'])
      expect(JSON.parse(unpack(refused))).toEqual({
        error: 'canvas needs repair before Rust can load it',
        repairs: ['unsupported-shape'],
      })
    })
  })

  it('does not call the canvas cache at all', async () => {
    middle.asked = []
    await both(`/api/canvases/${RICH}`, owner)
    await both('/api/frames/big-f-1/versions', owner)
    expect(canvasAskedDirectly()).toEqual([])
  })

  it('does not let a refused canvas fall to the proxy', async () => {
    const answer = await send(rust.port, 'GET', `/api/canvases/${RICH}`, { cookie: owner.header() })
    expect(writtenBy(answer)).toBe('rust')
    expect(answer.headers['x-powered-by']).toBeUndefined()
    expect(answer.body.length).toBeGreaterThan(0)
  })

  it('keeps the cache path unchanged without the setting', async () => {
    middle.asked = []
    const plainRust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: middle.url },
    })
    try {
      const answer = await open(plainRust.port, RICH, owner)
      expect([writtenBy(answer), answer.status]).toEqual(['rust', 200])
      expect(middle.asked.some((url) => url.includes(`/internal/canvases/${RICH}?role=`))).toBe(true)
    } finally {
      plainRust.child.kill()
    }
  })
})
