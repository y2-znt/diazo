/*
 * Workspaces and their members, written by Rust (ADR 0019): Node and Rust
 * give the same answers and write the same rows for every role, a removed
 * member loses their canvases and open rooms at once, and two simultaneous
 * changes never leave a workspace without its owner.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type OutgoingHttpHeaders } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import WebSocket from 'ws'
import { boot, Client, until, type Server } from './harness.ts'
import { differences, rustBinary, startRust, writtenBy, type Answer, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()

/* waiting for Rust to come back and for Node to take the port */
vi.setConfig({ testTimeout: 60_000 })

const ONLY_EXPRESS = ['header:x-powered-by']
const AWAY = { error: 'the server is not available, try again' }
const DEFAULT_STATUSES = [
  { id: 'draft', name: 'Draft', color: '#9298a2', category: 'draft' },
  { id: 'changes', name: 'Changes requested', color: '#e5322d', category: 'draft' },
  { id: 'review', name: 'Ready for review', color: '#d97706', category: 'review' },
  { id: 'approved', name: 'Approved', color: '#16a34a', category: 'approved' },
  { id: 'done', name: 'Implemented', color: '#1f5fff', category: 'done' },
]
const CUSTOM_STATUSES = [
  { id: 'todo', name: '  To   do ', color: '#9298A2', category: 'draft' },
  { id: 'review', name: 'Review', color: '#d97706', category: 'review' },
  { id: 'ship', name: 'Shipped', color: '#1F5FFF', category: 'done' },
  { id: 'ok', name: 'Approved', color: '#16a34a', category: 'approved' },
]

type Database = Awaited<ReturnType<typeof startDatabase>>

function ask(
  port: number,
  method: string,
  url: string,
  cookie: string,
  body?: unknown,
  headers: OutgoingHttpHeaders = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: url,
        headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      },
      (res) => {
        let text = ''
        res.setEncoding('latin1')
        res.on('data', (chunk: string) => (text += chunk))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
      },
    )
    outgoing.on('error', reject)
    outgoing.end(body === undefined || typeof body === 'string' ? body : JSON.stringify(body))
  })
}

const json = <T = Record<string, unknown>>(answer: Answer) =>
  JSON.parse(Buffer.from(answer.body, 'latin1').toString()) as T
const idOf = async (client: Client) => ((await (await client.get('/api/me')).json()) as { id: string }).id

describe.skipIf(!binary)('Node and Rust write the same workspaces', () => {
  let dir: string
  let database: Database
  let node: Server
  let rust: RustServer
  let owner: Client
  let admin: Client
  let member: Client
  let viewer: Client
  let stranger: Client
  let ownerId: string
  let adminId: string
  let memberId: string
  let viewerId: string
  let strangerId: string

  const clearWorkspaces = async () => {
    await database.pg.query('delete from workspace_invites')
    await database.pg.query('delete from workspace_members')
    await database.pg.query('delete from workspaces')
  }

  const snapshot = async (workspaceId: string) => {
    const workspace = await database.pg.query<Record<string, unknown>>(
      `select name, owner_id, status, plan, interval, seats, stripe_customer_id, stripe_subscription_id,
              current_period_end, cancel_at_period_end, billing_event_at, frame_statuses::text as frame_statuses
       from workspaces where id = $1`,
      [workspaceId],
    )
    const members = await database.pg.query<Record<string, unknown>>(
      `select user_id, role, added_by from workspace_members where workspace_id = $1 order by user_id`,
      [workspaceId],
    )
    const invites = await database.pg.query<Record<string, unknown>>(
      `select email, role, invited_by from workspace_invites where workspace_id = $1 order by email`,
      [workspaceId],
    )
    members.sort((a, b) => String(a.user_id).localeCompare(String(b.user_id)))
    return { workspace, members, invites }
  }

  /** A time or a generated id differs by range, never by shape. */
  const normalize = (value: unknown, workspaceId: string, inviteIds: string[] = []): unknown => {
    if (Array.isArray(value)) return value.map((item) => normalize(item, workspaceId, inviteIds))
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (['createdAt', 'updatedAt', 'addedAt'].includes(key) && typeof item === 'number') out[key] = 0
        else out[key] = normalize(item, workspaceId, inviteIds)
      }
      return out
    }
    if (typeof value === 'string') {
      if (value === workspaceId) return '<workspace>'
      if (inviteIds.includes(value)) return '<invite>'
    }
    return value
  }

  /** The same sequence on either server; every answer and the rows it wrote. */
  async function runFlow(
    port: number,
    cookies: {
      owner: string
      admin: string
      member: string
      viewer: string
      stranger: string
    },
  ) {
    const steps: { label: string; status: number; body: unknown }[] = []
    const created = await ask(port, 'POST', '/api/workspaces', cookies.owner, { name: 'Studio' })
    expect(created.status).toBe(200)
    const workspaceId = json<{ id: string }>(created).id
    const inviteIds: string[] = []
    const saveNormalized = async (label: string, answer: Answer) => {
      const body = json(answer)
      if (body && typeof body === 'object' && 'invite' in body) {
        const invite = (body as { invite: { id: string } }).invite
        inviteIds.push(invite.id)
      }
      steps.push({ label, status: answer.status, body: normalize(body, workspaceId, inviteIds) })
      return answer
    }
    await saveNormalized('create', created)
    const base = `/api/workspaces/${workspaceId}`
    const run = async (label: string, method: string, url: string, cookie: string, body?: unknown) =>
      saveNormalized(label, await ask(port, method, url, cookie, body))

    await run('owner sees the new workspace', 'GET', base, cookies.owner)
    await run('stranger does not', 'GET', base, cookies.stranger)
    await run('owner adds admin', 'POST', `${base}/members`, cookies.owner, {
      email: 'ws-admin@test.dev',
      role: 'admin',
    })
    await run('owner adds member', 'POST', `${base}/members`, cookies.owner, { email: 'ws-member@test.dev' })
    await run('owner adds viewer', 'POST', `${base}/members`, cookies.owner, { email: 'ws-viewer@test.dev' })
    await run('owner invites a new email', 'POST', `${base}/members`, cookies.owner, {
      email: 'Later@Test.dev',
      role: 'admin',
    })
    await run('inviting again keeps one invite', 'POST', `${base}/members`, cookies.owner, {
      email: 'later@test.dev',
      role: 'member',
    })
    await run('a bad email is refused', 'POST', `${base}/members`, cookies.owner, { email: 'nope' })
    await run('owner already a member', 'POST', `${base}/members`, cookies.owner, { email: 'ws-owner@test.dev' })
    await run('owner sees everyone and invites', 'GET', base, cookies.owner)
    await run('a member sees people, not invites', 'GET', base, cookies.member)
    await run('a member cannot rename', 'PATCH', base, cookies.member, { name: 'Nope' })
    await run('a member cannot invite', 'POST', `${base}/members`, cookies.viewer, {
      email: 'ws-stranger@test.dev',
    })
    await run('a member cannot change a role', 'PATCH', `${base}/members/${viewerId}`, cookies.member, {
      role: 'admin',
    })
    await run('a member cannot remove someone', 'DELETE', `${base}/members/${viewerId}`, cookies.member)
    await run('renaming needs a name', 'PATCH', base, cookies.owner, { name: '   ' })
    await run('owner renames', 'PATCH', base, cookies.owner, { name: '  Studio   Two ' })
    await run('admin renames', 'PATCH', base, cookies.admin, { name: 'Studio Three' })
    await run('role must be admin or member', 'PATCH', `${base}/members/${viewerId}`, cookies.admin, {
      role: 'owner',
    })
    await run('the owner keeps the owner role', 'PATCH', `${base}/members/${ownerId}`, cookies.owner, {
      role: 'member',
    })
    await run('admin promotes member', 'PATCH', `${base}/members/${memberId}`, cookies.admin, { role: 'admin' })
    await run('admin demotes viewer and back', 'PATCH', `${base}/members/${viewerId}`, cookies.admin, {
      role: 'admin',
    })
    await run('admin demotes viewer', 'PATCH', `${base}/members/${viewerId}`, cookies.admin, { role: 'member' })
    await run('not a member cannot change role', 'PATCH', `${base}/members/nobody`, cookies.owner, {
      role: 'member',
    })
    await run('a new member signs up and joins', 'POST', `${base}/members`, cookies.owner, {
      email: 'ws-later@test.dev',
    })
    await run('admin removes viewer', 'DELETE', `${base}/members/${viewerId}`, cookies.admin)
    await run('removed viewer is gone', 'GET', base, cookies.viewer)
    await run('owner adds viewer back', 'POST', `${base}/members`, cookies.owner, { email: 'ws-viewer@test.dev' })
    await run('viewer leaves', 'DELETE', `${base}/members/${viewerId}`, cookies.viewer)
    await run('owner cannot leave', 'DELETE', `${base}/members/${ownerId}`, cookies.owner)
    await run('admin cannot remove the owner', 'DELETE', `${base}/members/${ownerId}`, cookies.admin)
    await run('a member cannot delete the workspace', 'DELETE', base, cookies.member)
    await run('an admin cannot delete the workspace', 'DELETE', base, cookies.admin)
    await run('invalid statuses are refused', 'PUT', `${base}/frame-statuses`, cookies.owner, {
      statuses: [{ id: 'x', name: 'X', color: '#000000', category: 'draft' }],
    })
    await run('custom statuses are saved', 'PUT', `${base}/frame-statuses`, cookies.owner, {
      statuses: CUSTOM_STATUSES,
    })
    await run('statuses back to defaults', 'PUT', `${base}/frame-statuses`, cookies.owner, { statuses: null })
    const detail = await ask(port, 'GET', base, cookies.owner)
    steps.push({
      label: 'detail with the invite left',
      status: detail.status,
      body: normalize(json(detail), workspaceId, inviteIds),
    })
    const invite = (json<{ invites: { id: string; email: string }[] }>(detail).invites ?? []).find(
      (candidate) => candidate.email === 'later@test.dev',
    )
    if (invite) await run('admin deletes the invite', 'DELETE', `${base}/invites/${invite.id}`, cookies.admin)
    await run('owner deletes the workspace', 'DELETE', base, cookies.owner)
    await run('deleted workspace is gone', 'GET', base, cookies.owner)
    return { workspaceId, steps }
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-workspaces-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
      SMTP_HOST: '',
    }
    node = await boot(env, undefined, inject('templateDir'))
    owner = new Client(node)
    admin = new Client(node)
    member = new Client(node)
    viewer = new Client(node)
    stranger = new Client(node)
    await owner.signUp('ws-owner@test.dev', 'Owner')
    await admin.signUp('ws-admin@test.dev', 'Admin')
    await member.signUp('ws-member@test.dev', 'Member')
    await viewer.signUp('ws-viewer@test.dev', 'Viewer')
    await stranger.signUp('ws-stranger@test.dev', 'Stranger')
    ownerId = await idOf(owner)
    adminId = await idOf(admin)
    memberId = await idOf(member)
    viewerId = await idOf(viewer)
    strangerId = await idOf(stranger)
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: node.base },
    })
    /* Rust resyncs Node's memory as it starts, and its own writes wait for that:
       once this one is answered, no older snapshot can hide a workspace. */
    const warmUp = await ask(rust.port, 'POST', '/api/workspaces', owner.header(), { name: 'Warm-up' })
    expect(warmUp.status).toBe(200)
    const removed = await ask(rust.port, 'DELETE', `/api/workspaces/${json<{ id: string }>(warmUp).id}`, owner.header())
    expect(removed.status).toBe(200)
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('answers the same list and detail, byte for byte', async () => {
    await clearWorkspaces()
    /* clean Node's memory too: fresh rows are loaded through a new workspace
       created by each server, after which both see the same two rows. */
    const byNode = await ask(node.port, 'POST', '/api/workspaces', owner.header(), { name: 'Studio' })
    expect(byNode.status).toBe(200)
    expect(writtenBy(byNode)).toBe('node')
    const nodeWs = json<{ id: string }>(byNode).id
    await new Promise((resolve) => setTimeout(resolve, 5))
    const byRust = await ask(rust.port, 'POST', '/api/workspaces', owner.header(), { name: 'Studio' })
    expect(byRust.status).toBe(200)
    expect(writtenBy(byRust)).toBe('rust')
    const rustWs = json<{ id: string }>(byRust).id

    const body = json<Record<string, unknown>>(byRust)
    expect(Object.keys(body)).toEqual([
      'id',
      'name',
      'ownerId',
      'role',
      'status',
      'active',
      'plan',
      'interval',
      'seats',
      'memberCount',
      'canvasCount',
      'cancelAtPeriodEnd',
      'frameStatuses',
      'frameStatusesCustom',
      'createdAt',
      'updatedAt',
    ])
    expect(body).toMatchObject({
      name: 'Studio',
      ownerId,
      role: 'owner',
      status: 'inactive',
      active: true,
      plan: null,
      interval: null,
      seats: 0,
      memberCount: 1,
      canvasCount: 0,
      cancelAtPeriodEnd: false,
      frameStatuses: DEFAULT_STATUSES,
      frameStatusesCustom: false,
    })
    expect(await snapshot(rustWs)).toMatchObject({
      workspace: [
        {
          name: 'Studio',
          owner_id: ownerId,
          status: 'inactive',
          plan: null,
          interval: null,
          seats: 0,
          frame_statuses: null,
        },
      ],
      members: [{ user_id: ownerId, role: 'owner', added_by: ownerId }],
      invites: [],
    })

    for (const ws of [nodeWs, rustWs]) {
      const [fromNode, fromRust] = await Promise.all([
        ask(node.port, 'GET', `/api/workspaces/${ws}`, owner.header()),
        ask(rust.port, 'GET', `/api/workspaces/${ws}`, owner.header()),
      ])
      expect(fromNode.status).toBe(200)
      expect(fromRust.status).toBe(200)
      expect(writtenBy(fromRust)).toBe('rust')
      expect(differences(fromNode, fromRust)).toEqual(ONLY_EXPRESS)
      expect(Object.keys(json(fromRust))).toEqual([...Object.keys(body), 'members', 'invites', 'billing'])
    }
    const [listNode, listRust] = await Promise.all([
      ask(node.port, 'GET', '/api/workspaces', owner.header()),
      ask(rust.port, 'GET', '/api/workspaces', owner.header()),
    ])
    expect(writtenBy(listRust)).toBe('rust')
    expect(differences(listNode, listRust)).toEqual(ONLY_EXPRESS)
    expect(json(listRust)).toEqual({ workspaces: expect.any(Array), billing: { enabled: false } })
    expect(json<{ workspaces: { id: string }[] }>(listRust).workspaces.map((w) => w.id)).toEqual([nodeWs, rustWs])

    await ask(rust.port, 'DELETE', `/api/workspaces/${nodeWs}`, owner.header())
    await ask(rust.port, 'DELETE', `/api/workspaces/${rustWs}`, owner.header())
  })

  it('gives every role the same answers and writes the same rows', async () => {
    const nodeFlow = await runFlow(node.port, {
      owner: owner.header(),
      admin: admin.header(),
      member: member.header(),
      viewer: viewer.header(),
      stranger: stranger.header(),
    })
    const rustFlow = await runFlow(rust.port, {
      owner: owner.header(),
      admin: admin.header(),
      member: member.header(),
      viewer: viewer.header(),
      stranger: stranger.header(),
    })
    expect(rustFlow.steps.map(({ label, status, body }) => ({ label, status, body }))).toEqual(
      nodeFlow.steps.map(({ label, status, body }) => ({ label, status, body })),
    )
    expect(rustFlow.steps.find((step) => step.label === 'a member cannot rename')).toMatchObject({
      status: 403,
      body: { error: 'only workspace admins can do that' },
    })
    expect(rustFlow.steps.find((step) => step.label === 'stranger does not')).toMatchObject({
      status: 404,
      body: { error: 'workspace not found' },
    })
    expect(rustFlow.steps.find((step) => step.label === 'the owner keeps the owner role')).toMatchObject({
      status: 400,
      body: { error: 'the owner keeps the owner role' },
    })
    expect(rustFlow.steps.find((step) => step.label === 'owner cannot leave')).toMatchObject({
      status: 400,
      body: { error: 'delete the workspace instead of leaving it' },
    })
    expect(rustFlow.steps.find((step) => step.label === 'a member cannot delete the workspace')).toMatchObject({
      status: 403,
      body: { error: 'only workspace owners can do that' },
    })
    const custom = rustFlow.steps.find((step) => step.label === 'custom statuses are saved')
    expect(custom?.body).toMatchObject({
      frameStatusesCustom: true,
      frameStatuses: [
        { id: 'todo', name: 'To do', color: '#9298a2', category: 'draft' },
        { id: 'review', name: 'Review', color: '#d97706', category: 'review' },
        { id: 'ok', name: 'Approved', color: '#16a34a', category: 'approved' },
        { id: 'ship', name: 'Shipped', color: '#1f5fff', category: 'done' },
      ],
    })
    expect(await snapshot(nodeFlow.workspaceId)).toEqual(await snapshot(rustFlow.workspaceId))
    expect(await snapshot(rustFlow.workspaceId)).toEqual({ workspace: [], members: [], invites: [] })
  })

  it('adds an existing account and keeps the invite rows', async () => {
    const created = await ask(rust.port, 'POST', '/api/workspaces', owner.header(), { name: 'Invites' })
    const workspaceId = json<{ id: string }>(created).id
    const base = `/api/workspaces/${workspaceId}`
    const added = await ask(rust.port, 'POST', `${base}/members`, owner.header(), {
      email: 'ws-stranger@test.dev',
    })
    expect(added.status).toBe(200)
    expect(json<{ member: { userId: string; role: string; name: string } }>(added).member).toMatchObject({
      userId: strangerId,
      role: 'member',
      name: 'Stranger',
    })
    const invite = await ask(rust.port, 'POST', `${base}/members`, owner.header(), {
      email: 'ws-future@test.dev',
      role: 'admin',
    })
    expect(invite.status).toBe(200)
    expect(json<{ emailed: boolean }>(invite).emailed).toBe(false)
    const inviteId = json<{ invite: { id: string } }>(invite).invite.id
    expect(await snapshot(workspaceId)).toEqual({
      workspace: [
        {
          name: 'Invites',
          owner_id: ownerId,
          status: 'inactive',
          plan: null,
          interval: null,
          seats: 0,
          stripe_customer_id: null,
          stripe_subscription_id: null,
          current_period_end: null,
          cancel_at_period_end: false,
          billing_event_at: null,
          frame_statuses: null,
        },
      ],
      members: [
        { user_id: ownerId, role: 'owner', added_by: ownerId },
        { user_id: strangerId, role: 'member', added_by: ownerId },
      ].sort((a, b) => a.user_id.localeCompare(b.user_id)),
      invites: [{ email: 'ws-future@test.dev', role: 'admin', invited_by: ownerId }],
    })
    const again = await ask(rust.port, 'POST', `${base}/members`, owner.header(), {
      email: 'ws-future@test.dev',
      role: 'member',
    })
    expect(again.status).toBe(200)
    expect(json<{ invite: { id: string; role: string } }>(again).invite).toMatchObject({
      id: inviteId,
      role: 'member',
    })
    expect((await ask(rust.port, 'DELETE', `${base}/invites/${inviteId}`, owner.header())).status).toBe(200)
    expect((await snapshot(workspaceId)).invites).toEqual([])
    expect((await ask(rust.port, 'DELETE', base, owner.header())).status).toBe(200)
  })

  it('keeps the workspaces when the settings purge fails, Node alone', async () => {
    const leaving = await new Client(node).signUp('node-failed-leaving@test.dev', 'Node Leaving')
    const userId = await idOf(leaving)
    const solo = ((await (await leaving.post('/api/workspaces', { name: 'Node Solo' })).json()) as { id: string }).id
    const shared = ((await (await leaving.post('/api/workspaces', { name: 'Node Shared' })).json()) as { id: string })
      .id
    expect(
      (
        await leaving.post(`/api/workspaces/${shared}/members`, {
          email: 'ws-member@test.dev',
          role: 'admin',
        })
      ).status,
    ).toBe(200)
    await database.pg.query(
      "create function stop_settings_dia56() returns trigger language plpgsql as $$ begin raise exception 'test refusal'; end $$",
    )
    await database.pg.query(
      'create trigger stop_settings_dia56 before delete on agent_preferences for each statement execute function stop_settings_dia56()',
    )
    try {
      expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(500)
      expect((await leaving.get('/api/me')).status).toBe(200)
      const rows = await database.pg.query(
        'select name, owner_id = $1 as still_mine from workspaces where id in ($2, $3) order by name',
        [userId, solo, shared],
      )
      expect(rows).toEqual([
        { name: 'Node Shared', still_mine: true },
        { name: 'Node Solo', still_mine: true },
      ])
    } finally {
      await database.pg.query('drop trigger stop_settings_dia56 on agent_preferences')
      await database.pg.query('drop function stop_settings_dia56()')
    }
  })

  it('accepts an invite atomically with its stored role, never after it was revoked', async () => {
    const created = await ask(rust.port, 'POST', '/api/workspaces', owner.header(), { name: 'Invite race' })
    const workspaceId = json<{ id: string }>(created).id
    const base = `/api/workspaces/${workspaceId}`
    const inviteA = json<{ invite: { id: string } }>(
      await ask(rust.port, 'POST', `${base}/members`, owner.header(), { email: 'race-a@test.dev' }),
    ).invite.id
    expect((await ask(rust.port, 'DELETE', `${base}/invites/${inviteA}`, owner.header())).status).toBe(200)
    const secret = readFileSync(path.join(dir, 'versions')).toString('latin1', 8, 72)
    const accept = (invite: string, userId: string) =>
      fetch(`http://127.0.0.1:${rust.port}/internal/workspaces/${workspaceId}/invites/${invite}/accept`, {
        method: 'POST',
        headers: { 'x-diazo-secret': secret, 'content-type': 'application/json' },
        body: JSON.stringify({ userId, addedAt: Date.now() }),
      })
    const revoked = await accept(inviteA, viewerId)
    expect(revoked.status).toBe(200)
    expect(await revoked.json()).toEqual({ inserted: false })
    expect(
      await database.pg.query('select role from workspace_members where workspace_id = $1 and user_id = $2', [
        workspaceId,
        viewerId,
      ]),
    ).toEqual([])

    const inviteB = json<{ invite: { id: string } }>(
      await ask(rust.port, 'POST', `${base}/members`, owner.header(), { email: 'race-b@test.dev', role: 'member' }),
    ).invite.id
    await database.pg.query("update workspace_invites set role = 'admin' where id = $1", [inviteB])
    const accepted = await accept(inviteB, viewerId)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ inserted: true })
    expect(
      await database.pg.query('select role from workspace_members where workspace_id = $1 and user_id = $2', [
        workspaceId,
        viewerId,
      ]),
    ).toEqual([{ role: 'admin' }])
    expect((await ask(rust.port, 'DELETE', base, owner.header())).status).toBe(200)
  })

  it('a removed member loses their canvases at once, open rooms included', async () => {
    const created = await ask(rust.port, 'POST', '/api/workspaces', owner.header(), { name: 'Rooms' })
    const workspaceId = json<{ id: string }>(created).id
    const base = `/api/workspaces/${workspaceId}`
    expect(
      (await ask(rust.port, 'POST', `${base}/members`, owner.header(), { email: 'ws-viewer@test.dev' })).status,
    ).toBe(200)
    const canvas = await owner.post('/api/canvases', { name: 'Shared room', workspaceId })
    expect(canvas.status).toBe(200)
    const canvasId = ((await canvas.json()) as { id: string }).id

    const room = await openRoom(rust.port, viewer.header(), canvasId)
    try {
      expect(await viewer.joinWs(canvasId)).toEqual({ kind: 'init' })
      const removed = await ask(rust.port, 'DELETE', `${base}/members/${viewerId}`, owner.header())
      expect(removed.status).toBe(200)
      expect(writtenBy(removed)).toBe('rust')
      expect(await room.closed).toBe(4403)
      const access = await ask(rust.port, 'GET', `/api/canvases/${canvasId}`, viewer.header())
      expect(access.status).toBe(403)
      const list = await ask(rust.port, 'GET', '/api/workspaces', viewer.header())
      expect(json<{ workspaces: unknown[] }>(list).workspaces).toEqual([])
    } finally {
      room.ws.close()
    }
    expect((await ask(rust.port, 'GET', `/api/canvases/${canvasId}`, owner.header())).status).toBe(200)
  })

  it('deleting a workspace closes the rooms of its former members', async () => {
    const created = await ask(rust.port, 'POST', '/api/workspaces', owner.header(), { name: 'Closing' })
    const workspaceId = json<{ id: string }>(created).id
    const base = `/api/workspaces/${workspaceId}`
    expect(
      (await ask(rust.port, 'POST', `${base}/members`, owner.header(), { email: 'ws-viewer@test.dev' })).status,
    ).toBe(200)
    const canvasId = (await (await owner.post('/api/canvases', { name: 'Team room', workspaceId })).json()).id as string
    const room = await openRoom(rust.port, viewer.header(), canvasId)
    try {
      const deleted = await ask(rust.port, 'DELETE', base, owner.header())
      expect(deleted.status).toBe(200)
      expect(writtenBy(deleted)).toBe('rust')
      expect(await room.closed).toBe(4403)
      expect((await ask(rust.port, 'GET', `/api/canvases/${canvasId}`, viewer.header())).status).toBe(403)
      const owned = await ask(rust.port, 'GET', `/api/canvases/${canvasId}`, owner.header())
      expect(owned.status).toBe(200)
      expect(json<{ workspaceId?: string }>(owned).workspaceId).toBeUndefined()
    } finally {
      room.ws.close()
    }
  })

  it('two simultaneous changes never leave a workspace without an owner', async () => {
    const created = await ask(rust.port, 'POST', '/api/workspaces', owner.header(), { name: 'Race' })
    const workspaceId = json<{ id: string }>(created).id
    const base = `/api/workspaces/${workspaceId}`
    expect(
      (await ask(rust.port, 'POST', `${base}/members`, owner.header(), { email: 'ws-admin@test.dev', role: 'admin' }))
        .status,
    ).toBe(200)
    expect(
      (await ask(rust.port, 'POST', `${base}/members`, owner.header(), { email: 'ws-member@test.dev' })).status,
    ).toBe(200)
    expect(
      (await ask(rust.port, 'POST', `${base}/members`, owner.header(), { email: 'ws-viewer@test.dev' })).status,
    ).toBe(200)

    const requests: Promise<Answer>[] = []
    for (let i = 0; i < 12; i += 1) {
      requests.push(ask(rust.port, 'DELETE', `${base}/members/${ownerId}`, owner.header()))
      requests.push(ask(rust.port, 'DELETE', `${base}/members/${ownerId}`, admin.header()))
      requests.push(ask(rust.port, 'PATCH', `${base}/members/${ownerId}`, owner.header(), { role: 'member' }))
      requests.push(
        ask(rust.port, 'PATCH', `${base}/members/${memberId}`, admin.header(), { role: i % 2 ? 'admin' : 'member' }),
      )
      requests.push(
        ask(rust.port, 'PATCH', `${base}/members/${viewerId}`, owner.header(), { role: i % 2 ? 'member' : 'admin' }),
      )
      if (i % 3 === 0) requests.push(ask(rust.port, 'DELETE', `${base}/members/${viewerId}`, owner.header()))
      if (i % 3 === 1)
        requests.push(ask(rust.port, 'POST', `${base}/members`, owner.header(), { email: 'ws-viewer@test.dev' }))
      if (i % 4 === 0) requests.push(ask(rust.port, 'PATCH', base, admin.header(), { name: `Race ${i}` }))
    }
    const answers = await Promise.all(requests)
    expect(answers.filter((answer) => answer.status >= 500)).toEqual([])
    const ownerRow = await database.pg.query(
      'select role from workspace_members where workspace_id = $1 and user_id = $2',
      [workspaceId, ownerId],
    )
    expect(ownerRow).toEqual([{ role: 'owner' }])
    const workspaceRow = await database.pg.query('select owner_id from workspaces where id = $1', [workspaceId])
    expect(workspaceRow).toEqual([{ owner_id: ownerId }])

    for (let round = 0; round < 8; round += 1) {
      const made = await ask(rust.port, 'POST', '/api/workspaces', owner.header(), { name: `Delete race ${round}` })
      const id = json<{ id: string }>(made).id
      const pathBase = `/api/workspaces/${id}`
      expect(
        (
          await ask(rust.port, 'POST', `${pathBase}/members`, owner.header(), {
            email: 'ws-admin@test.dev',
            role: 'admin',
          })
        ).status,
      ).toBe(200)
      const together = await Promise.all([
        ask(rust.port, 'DELETE', pathBase, owner.header()),
        ask(rust.port, 'POST', `${pathBase}/members`, admin.header(), { email: 'ws-viewer@test.dev' }),
        ask(rust.port, 'PATCH', pathBase, admin.header(), { name: 'Renamed during delete' }),
        ask(rust.port, 'PATCH', `${pathBase}/members/${adminId}`, admin.header(), { role: 'member' }),
      ])
      expect(together.filter((answer) => answer.status >= 500)).toEqual([])
      const kept = await database.pg.query('select owner_id from workspaces where id = $1', [id])
      if (kept.length) {
        expect(kept).toEqual([{ owner_id: ownerId }])
        const owner = await database.pg.query(
          'select role from workspace_members where workspace_id = $1 and user_id = $2',
          [id, ownerId],
        )
        expect(owner).toEqual([{ role: 'owner' }])
      } else {
        const members = await database.pg.query('select 1 from workspace_members where workspace_id = $1', [id])
        const invites = await database.pg.query('select 1 from workspace_invites where workspace_id = $1', [id])
        expect(members).toEqual([])
        expect(invites).toEqual([])
      }
    }
  })
})

describe.skipIf(!binary)("with Rust in front, the workspaces are Rust's", () => {
  let dir: string
  let database: Database
  let server: Server
  let pids: string
  let broken: string
  let owner: Client
  let member: Client
  let ownerId: string
  let memberId: string

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-workspaces-front-'))
    database = await startDatabase()
    pids = path.join(dir, 'pids')
    broken = path.join(dir, 'broken')
    const launcher = path.join(dir, 'rust')
    writeFileSync(
      launcher,
      `#!/bin/sh\necho $$ >> '${pids}'\n[ -e '${broken}' ] && exit 1\nexec '${path.resolve(binary as string)}'\n`,
    )
    chmodSync(launcher, 0o755)
    server = await boot(
      {
        RUST_SERVER_BIN: launcher,
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: 'front-secret-front-secret-front-secret',
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
        SMTP_HOST: '',
      },
      undefined,
      inject('templateDir'),
    )
    owner = new Client(server)
    member = new Client(server)
    await owner.signUp('front-owner@test.dev', 'Front Owner')
    await member.signUp('front-member@test.dev', 'Front Member')
    ownerId = await idOf(owner)
    memberId = await idOf(member)
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('answers workspace routes in Rust and revokes at once, then answers 503 without Rust', async () => {
    const created = await owner.post('/api/workspaces', { name: 'Front Co' })
    expect(created.status).toBe(200)
    expect(created.headers.get('x-powered-by')).toBeNull()
    const workspaceId = ((await created.json()) as { id: string }).id
    const base = `/api/workspaces/${workspaceId}`
    const added = await owner.post(`${base}/members`, { email: 'front-member@test.dev' })
    expect(added.status).toBe(200)
    const canvas = await owner.post('/api/canvases', { name: 'Front canvas', workspaceId })
    const canvasId = ((await canvas.json()) as { id: string }).id
    const room = await openRoom(server.port, member.header(), canvasId)
    try {
      const removed = await owner.delete(`${base}/members/${memberId}`)
      expect(removed.status).toBe(200)
      expect(removed.headers.get('x-powered-by')).toBeNull()
      expect(await room.closed).toBe(4403)
      expect((await member.get(`/api/canvases/${canvasId}`)).status).toBe(403)
    } finally {
      room.ws.close()
    }
    expect(ownerId).toBeTruthy()

    const again = await owner.post('/api/workspaces', { name: 'Kept' })
    const keptId = ((await again.json()) as { id: string }).id
    writeFileSync(broken, '')
    process.kill(Number(readFileSync(pids, 'utf8').trim().split('\n').at(-1)), 'SIGKILL')
    const away = await until(async () => {
      const res = await owner.get('/api/workspaces').catch(() => undefined)
      return res?.status === 503 ? res : undefined
    }, 'Node answers 503')
    expect(await away.json()).toEqual(AWAY)
    for (const [method, path, body] of [
      ['POST', '/api/workspaces', { name: 'Late' }],
      ['GET', `/api/workspaces/${keptId}`, undefined],
      ['PATCH', `/api/workspaces/${keptId}`, { name: 'Late' }],
      ['DELETE', `/api/workspaces/${keptId}`, undefined],
      ['POST', `/api/workspaces/${keptId}/members`, { email: 'front-member@test.dev' }],
      ['DELETE', `/api/workspaces/${keptId}/members/${ownerId}`, undefined],
    ] as const) {
      const res = await owner.req(path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      expect(res.status, `${method} ${path}`).toBe(503)
      expect(await res.json(), `${method} ${path}`).toEqual(AWAY)
    }
    const kept = await database.pg.query('select name from workspaces where id = $1', [keptId])
    expect(kept).toEqual([{ name: 'Kept' }])
    const untouched = await database.pg.query('select role from workspace_members where workspace_id = $1', [keptId])
    expect(untouched).toEqual([{ role: 'owner' }])
  })
})

describe.skipIf(!binary)('with Rust in front, session renewal and account deletion stay consistent', () => {
  let dir: string
  let database: Database
  let server: Server
  let owner: Client
  let member: Client
  let memberId: string

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-workspaces-owner-'))
    database = await startDatabase()
    server = await boot(
      {
        RUST_SERVER_BIN: path.resolve(binary as string),
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: 'owner-secret-owner-secret-owner-secret',
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
        SMTP_HOST: '',
        ADMIN_EMAILS: 'second-owner@test.dev',
      },
      undefined,
      inject('templateDir'),
    )
    owner = new Client(server)
    member = new Client(server)
    await owner.signUp('second-owner@test.dev', 'Second Owner')
    await member.signUp('successor@test.dev', 'Successor')
    memberId = await idOf(member)
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('runs a mutation through Rust when Node renews the session, and a refused write fails', async () => {
    const renew = await new Client(server).signUp('renew-owner@test.dev', 'Renew')
    const userId = await idOf(renew)
    const created = await renew.post('/api/workspaces', { name: 'Original' })
    const workspaceId = ((await created.json()) as { id: string }).id
    const base = `/api/workspaces/${workspaceId}`
    await database.pg.query("alter table workspaces add constraint refuse_name check(name <> 'Rejected')")
    try {
      expect((await renew.patch(base, { name: 'Rejected' })).status).toBe(500)
      await database.pg.query(`update "session" set expires_at = now() + interval '5 days' where user_id = $1`, [
        userId,
      ])
      const renewal = await renew.patch(base, { name: 'Rejected' })
      expect(renewal.status).toBeGreaterThanOrEqual(500)
      const rows = await database.pg.query('select name from workspaces where id = $1', [workspaceId])
      expect(rows).toEqual([{ name: 'Original' }])
      expect(((await (await renew.get(base)).json()) as { name: string }).name).toBe('Original')
    } finally {
      await database.pg.query('alter table workspaces drop constraint refuse_name')
    }
  })

  it('deleting an owner account transfers the workspace to a remaining member', async () => {
    const leaving = await new Client(server).signUp('leaving-owner@test.dev', 'Leaving')
    const created = await leaving.post('/api/workspaces', { name: 'Ownership' })
    const workspaceId = ((await created.json()) as { id: string }).id
    const base = `/api/workspaces/${workspaceId}`
    expect((await leaving.post(`${base}/members`, { email: 'successor@test.dev', role: 'admin' })).status).toBe(200)
    expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)
    const state = await database.pg.query<{ owner_id: string; role: string }>(
      'select w.owner_id, m.role from workspaces w join workspace_members m on m.workspace_id = w.id where w.id = $1',
      [workspaceId],
    )
    expect(state).toEqual([{ owner_id: memberId, role: 'owner' }])
    expect(((await (await member.get(base)).json()) as { role: string }).role).toBe('owner')
    expect((await member.delete(base)).status).toBe(200)
  })

  it('deletes the canvases of a workspace whose last owner account is deleted', async () => {
    const leaving = await new Client(server).signUp('last-owner@test.dev', 'Last Owner')
    const created = await leaving.post('/api/workspaces', { name: 'Solo can' })
    const workspaceId = ((await created.json()) as { id: string }).id
    const canvas = await leaving.post('/api/canvases', { name: 'Solo canvas', workspaceId })
    expect(canvas.status).toBe(200)
    const canvasId = ((await canvas.json()) as { id: string }).id
    expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)
    await until(
      async () => (await database.pg.query('select 1 from canvases where id = $1', [canvasId])).length === 0,
      'the canvas of the deleted workspace to be gone',
    )
    expect(await database.pg.query('select 1 from workspaces where id = $1', [workspaceId])).toEqual([])
  })

  it('keeps both workspaces when a later account deletion step fails', async () => {
    const leaving = await new Client(server).signUp('failed-leaving@test.dev', 'Failed Leaving')
    const userId = await idOf(leaving)
    const solo = ((await (await leaving.post('/api/workspaces', { name: 'Solo' })).json()) as { id: string }).id
    const shared = ((await (await leaving.post('/api/workspaces', { name: 'Shared' })).json()) as { id: string }).id
    expect(
      (
        await leaving.post(`/api/workspaces/${shared}/members`, {
          email: 'successor@test.dev',
          role: 'admin',
        })
      ).status,
    ).toBe(200)
    await database.pg.query(
      "create function stop_deletion_dia56() returns trigger language plpgsql as $$ begin raise exception 'test refusal'; end $$",
    )
    await database.pg.query(
      'create trigger stop_deletion_dia56 before delete on live_activities for each statement execute function stop_deletion_dia56()',
    )
    try {
      expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(500)
      expect((await leaving.get('/api/me')).status).toBe(200)
      const rows = await database.pg.query(
        'select name, owner_id = $1 as still_mine from workspaces where id in ($2, $3) order by name',
        [userId, solo, shared],
      )
      expect(rows).toEqual([
        { name: 'Shared', still_mine: true },
        { name: 'Solo', still_mine: true },
      ])
    } finally {
      await database.pg.query('drop trigger stop_deletion_dia56 on live_activities')
      await database.pg.query('drop function stop_deletion_dia56()')
    }
  })

  it('keeps both workspaces and their settings when the settings purge fails with Rust', async () => {
    const leaving = await new Client(server).signUp('rust-failed-leaving@test.dev', 'Rust Leaving')
    const userId = await idOf(leaving)
    const solo = ((await (await leaving.post('/api/workspaces', { name: 'Rust Solo' })).json()) as { id: string }).id
    const shared = ((await (await leaving.post('/api/workspaces', { name: 'Rust Shared' })).json()) as { id: string })
      .id
    expect(
      (
        await leaving.post(`/api/workspaces/${shared}/members`, {
          email: 'successor@test.dev',
          role: 'admin',
        })
      ).status,
    ).toBe(200)
    await database.pg.query(
      "create function stop_settings_rust_dia56() returns trigger language plpgsql as $$ begin raise exception 'test refusal'; end $$",
    )
    await database.pg.query(
      'create trigger stop_settings_rust_dia56 before delete on agent_preferences for each statement execute function stop_settings_rust_dia56()',
    )
    try {
      expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(500)
      expect((await leaving.get('/api/me')).status).toBe(200)
      const rows = await database.pg.query(
        'select name, owner_id = $1 as still_mine from workspaces where id in ($2, $3) order by name',
        [userId, solo, shared],
      )
      expect(rows).toEqual([
        { name: 'Rust Shared', still_mine: true },
        { name: 'Rust Solo', still_mine: true },
      ])
      expect(
        await database.pg.query('select role from workspace_members where workspace_id = $1 and user_id = $2', [
          shared,
          memberId,
        ]),
      ).toEqual([{ role: 'admin' }])
    } finally {
      await database.pg.query('drop trigger stop_settings_rust_dia56 on agent_preferences')
      await database.pg.query('drop function stop_settings_rust_dia56()')
    }
  })

  it('treats every spelling of the route case-insensitively, like Express', async () => {
    const author = await new Client(server).signUp('case-owner@test.dev', 'Case')
    const created = await author.post('/api/workspaces', { name: 'Original' })
    const workspaceId = ((await created.json()) as { id: string }).id
    await database.pg.query("alter table workspaces add constraint refuse_name check(name <> 'Rejected')")
    try {
      const mixed = await author.patch(`/api/Workspaces/${workspaceId}`, { name: 'Rejected' })
      expect(mixed.status).toBeGreaterThanOrEqual(400)
      expect(mixed.headers.get('x-powered-by')).toBeNull()
      const rows = await database.pg.query('select name from workspaces where id = $1', [workspaceId])
      expect(rows).toEqual([{ name: 'Original' }])
      const alias = await author.get(`/api/Workspaces/${workspaceId}`)
      expect(((await alias.json()) as { name: string }).name).toBe('Original')
    } finally {
      await database.pg.query('alter table workspaces drop constraint refuse_name')
    }
  })
})

describe.skipIf(!binary)('a lost workspace notification is retried', () => {
  let dir: string
  let database: Database
  let server: Server
  let owner: Client
  let viewer: Client
  let viewerId: string
  let failNext = false
  let failEvents = false
  let dropped = 0
  const nodePort = () => Number(new URL(readFileSync(path.join(dir, 'origin'), 'utf8').trim()).port)
  const middle = createServer((req, res) => {
    if ((failNext || failEvents) && req.url === '/internal/workspaces/events') {
      failNext = false
      dropped += 1
      req.resume()
      res.writeHead(503).end()
      return
    }
    const passed = request(
      { host: '127.0.0.1', port: nodePort(), method: req.method, path: req.url, headers: req.headers },
      (answer) => {
        res.writeHead(answer.statusCode!, answer.headers)
        answer.pipe(res)
      },
    )
    passed.on('error', () => res.destroy())
    req.pipe(passed)
  })
  middle.on('upgrade', (req, socket, head) => {
    const target = connect(nodePort(), '127.0.0.1')
    target.on('error', () => socket.destroy())
    socket.on('error', () => target.destroy())
    const headers = req.rawHeaders.map((v, i) => (i % 2 === 0 ? `${v}: ` : `${v}\r\n`)).join('')
    target.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n`)
    target.write(head)
    target.pipe(socket).pipe(target)
  })

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-workspaces-events-'))
    database = await startDatabase()
    await new Promise<void>((resolve) => middle.listen(0, '127.0.0.1', resolve))
    const port = (middle.address() as AddressInfo).port
    const launcher = path.join(dir, 'rust')
    writeFileSync(
      launcher,
      `#!/bin/sh\necho "$NODE_SERVER_URL" > '${dir}/origin'\nexport NODE_SERVER_URL=http://127.0.0.1:${port}\nexec '${path.resolve(binary as string)}'\n`,
    )
    chmodSync(launcher, 0o755)
    server = await boot(
      {
        RUST_SERVER_BIN: launcher,
        DATABASE_URL: database.pg.url,
        BETTER_AUTH_SECRET: 'events-secret-events-secret-events',
        CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
        SMTP_HOST: '',
      },
      undefined,
      inject('templateDir'),
    )
    owner = new Client(server)
    viewer = new Client(server)
    await owner.signUp('retry-owner@test.dev', 'Owner')
    await viewer.signUp('retry-viewer@test.dev', 'Viewer')
    viewerId = await idOf(viewer)
  }, 240_000)

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    middle.close()
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it('revokes access and closes rooms despite one refused notification', async () => {
    const created = await owner.post('/api/workspaces', { name: 'Case' })
    const workspaceId = ((await created.json()) as { id: string }).id
    const base = `/api/workspaces/${workspaceId}`
    expect((await owner.post(`${base}/members`, { email: 'retry-viewer@test.dev' })).status).toBe(200)
    const canvas = await owner.post('/api/canvases', { name: 'Canvas', workspaceId })
    const canvasId = ((await canvas.json()) as { id: string }).id
    const room = await openRoom(server.port, viewer.header(), canvasId)
    try {
      failNext = true
      const removal = await owner.delete(`${base}/members/${viewerId}`)
      expect(removal.status).toBe(200)
      expect(dropped).toBe(1)
      const rows = await database.pg.query(
        'select role from workspace_members where workspace_id = $1 and user_id = $2',
        [workspaceId, viewerId],
      )
      expect(rows).toEqual([])
      expect((await viewer.get(`/api/canvases/${canvasId}`)).status).toBe(403)
      expect(await room.closed).toBe(4403)
      expect(await viewer.joinWs(canvasId)).toEqual({ kind: 'closed', code: 4403 })
    } finally {
      room.ws.close()
      failEvents = false
    }
  })

  it('falls back to a Postgres resync when notifications keep failing, and never confirms before access is gone', async () => {
    const created = await owner.post('/api/workspaces', { name: 'Outage' })
    const workspaceId = ((await created.json()) as { id: string }).id
    const base = `/api/workspaces/${workspaceId}`
    expect((await owner.post(`${base}/members`, { email: 'retry-viewer@test.dev' })).status).toBe(200)
    const canvas = await owner.post('/api/canvases', { name: 'Outage canvas', workspaceId })
    const canvasId = ((await canvas.json()) as { id: string }).id
    const room = await openRoom(server.port, viewer.header(), canvasId)
    try {
      failEvents = true
      const removal = await owner.delete(`${base}/members/${viewerId}`)
      expect(removal.status).toBe(200)
      expect((await viewer.get(`/api/canvases/${canvasId}`)).status).toBe(403)
      expect(await room.closed).toBe(4403)
      expect(await viewer.joinWs(canvasId)).toEqual({ kind: 'closed', code: 4403 })
    } finally {
      failEvents = false
      room.ws.close()
    }
  })

  it('deletes the canvas when the deleted notification falls back to resync', async () => {
    const leaving = await new Client(server).signUp('resync-purge@test.dev', 'Resync Purge')
    const created = await leaving.post('/api/workspaces', { name: 'Resync purge' })
    const workspaceId = ((await created.json()) as { id: string }).id
    const canvas = await leaving.post('/api/canvases', { name: 'Resync canvas', workspaceId })
    const canvasId = ((await canvas.json()) as { id: string }).id
    try {
      failEvents = true
      expect((await leaving.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)
      failEvents = false
      await until(
        async () => (await database.pg.query('select 1 from canvases where id = $1', [canvasId])).length === 0,
        'the canvas to be deleted by the resync fallback',
      )
      expect(await database.pg.query('select 1 from workspaces where id = $1', [workspaceId])).toEqual([])
    } finally {
      failEvents = false
    }
  })

  it('does not make a deleted user the successor when the add notification was lost', async () => {
    const departing = await new Client(server).signUp('retry-departing@test.dev', 'Departing')
    const temporary = await new Client(server).signUp('retry-temporary@test.dev', 'Temporary')
    const temporaryId = await idOf(temporary)
    const created = await departing.post('/api/workspaces', { name: 'Delayed' })
    const workspaceId = ((await created.json()) as { id: string }).id
    const base = `/api/workspaces/${workspaceId}`
    try {
      failEvents = true
      expect(
        (await departing.post(`${base}/members`, { email: 'retry-temporary@test.dev', role: 'admin' })).status,
      ).toBe(200)
      expect((await temporary.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)
      failEvents = false
      expect(
        await database.pg.query('select role from workspace_members where workspace_id = $1 and user_id = $2', [
          workspaceId,
          temporaryId,
        ]),
      ).toEqual([])
      expect((await departing.post('/api/auth/delete-user', { password: 'password12345' })).status).toBe(200)
      expect(await database.pg.query('select 1 from workspaces where id = $1', [workspaceId])).toEqual([])
    } finally {
      failEvents = false
    }
  })
})

function openRoom(port: number, cookie: string, canvasId: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
  const messages: ({ type: string } & Record<string, unknown>)[] = []
  let resolveClosed!: (code: number) => void
  const closed = new Promise<number>((resolve) => (resolveClosed = resolve))
  ws.on('error', () => {})
  ws.on('message', (data) => messages.push(JSON.parse(String(data)) as { type: string }))
  ws.on('close', (code) => resolveClosed(code))
  ws.on('open', () =>
    ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `t-${Math.random()}`, name: 't', kind: 'user' })),
  )
  return until(() => messages.some((message) => message.type === 'init'), 'the room to open').then(() => ({
    ws,
    messages,
    closed: Promise.race([
      closed,
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error('room stayed open')), 5_000)),
    ]),
  }))
}
