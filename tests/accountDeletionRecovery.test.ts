import { mkdtempSync, rmSync } from 'node:fs'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { startEmbedded, stopEmbedded } from '../server/db/embeddedPostgres.ts'
import { boot, Client, until, type Server } from './harness.ts'

const bin = process.env.EMBEDDED_POSTGRES_BIN ?? ''
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

describe.skipIf(!bin)('account deletion recovery on Postgres', () => {
  let data: string
  let server: Server
  let proxy: net.Server
  let database: pg.Client
  let fault: 'armed' | 'recovering' | undefined

  beforeAll(async () => {
    data = mkdtempSync(path.join(tmpdir(), 'diazo-delete-recovery-'))
    const url = await startEmbedded(bin, data, async () => {})
    const socket = path.join(decodeURIComponent(new URL(url).hostname), '.s.PGSQL.5432')
    proxy = net.createServer((client) => {
      const postgres = net.connect(socket)
      let deletingUser = false
      client.on('close', () => postgres.destroy())
      postgres.on('close', () => client.destroy())
      client.on('error', () => postgres.destroy())
      postgres.on('error', () => client.destroy())
      client.on('data', (data) => {
        if (fault === 'recovering' && data.includes('for key share')) {
          client.destroy()
          return
        }
        if (data.includes('delete from "user"')) deletingUser = true
        if (data.includes('rollback')) deletingUser = false
        postgres.write(data)
      })
      postgres.on('data', (data) => {
        if (fault === 'armed' && deletingUser && data.includes('COMMIT\0')) {
          fault = 'recovering'
          client.destroy()
          return
        }
        client.write(data)
      })
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const { port } = proxy.address() as AddressInfo
    const proxied = `postgres://diazo@127.0.0.1:${port}/diazo?sslmode=disable`
    server = await boot(
      { RUST_SERVER_BIN: '', EMBEDDED_POSTGRES_BIN: '', DATABASE_URL: proxied, ADMIN_EMAILS: 'admin@test.dev' },
      undefined,
      inject('templateDir'),
    )
    database = new pg.Client(url)
    await database.connect()
  })

  afterAll(async () => {
    server?.stop()
    await server?.stopped
    if (proxy) await new Promise<void>((resolve) => proxy.close(() => resolve()))
    await database?.end()
    await stopEmbedded()
    if (data) rmSync(data, { recursive: true, force: true })
  })

  async function signUp(name: string) {
    const email = `${name}@test.dev`
    const client = await new Client(server).signUp(email, name)
    const { id } = (await (await client.get('/api/me')).json()) as { id: string }
    return { client, id, email }
  }

  it('refuses workspace changes until Node confirms a deletion whose commit reply was lost', async () => {
    const owner = await signUp('owner')
    const successor = await signUp('successor')
    const admin = await signUp('admin')
    const create = await owner.client.post('/api/workspaces', { name: 'Team' })
    expect(create.status).toBe(200)
    const { id } = (await create.json()) as { id: string }
    const workspace = `/api/workspaces/${id}`
    for (const { email } of [successor, admin]) {
      const invited = await owner.client.post(`${workspace}/members`, { email, role: 'admin' })
      expect(invited.status).toBe(200)
    }
    const unrelated = await admin.client.post('/api/workspaces', { name: 'Another team' })
    expect(unrelated.status).toBe(200)
    const { id: unrelatedId } = (await unrelated.json()) as { id: string }
    const anotherWorkspace = `/api/workspaces/${unrelatedId}`
    const invitedEmail = 'invited@test.dev'
    expect((await owner.client.post(`${workspace}/members`, { email: invitedEmail, role: 'admin' })).status).toBe(200)
    expect((await admin.client.post(`${anotherWorkspace}/members`, { email: invitedEmail })).status).toBe(200)
    const configured = await admin.client.patch('/api/admin/instance-settings', { defaultWorkspaceId: id })
    expect(configured.status).toBe(200)
    const membership = `${workspace}/members/${successor.id}`
    const demote = () => admin.client.patch(membership, { role: 'member' })
    const leave = () => successor.client.delete(membership)

    const invited = new Client(server)
    const defaultMember = new Client(server)
    fault = 'armed'
    try {
      const deletion = await owner.client.post('/api/auth/delete-user', { password: 'password12345' })
      expect(deletion.status).toBe(500)
      expect(fault).toBe('recovering')
      // A device sign-in can write from another connection after the transaction cleared this table.
      await database.query(
        `insert into model_accounts (user_id, kind, access_token, refresh_token, connected_at, updated_at)
        values ($1, 'chatgpt', 'late-access', 'late-refresh', 1, 1)`,
        [owner.id],
      )
      expect((await demote()).status).toBe(503)
      expect((await leave()).status).toBe(503)
      await invited.signUp(invitedEmail, 'Invited')
      await defaultMember.signUp('default@test.dev', 'Default member')
      expect((await invited.get(anotherWorkspace)).status).toBe(200)
      expect((await invited.get(workspace)).status).toBe(404)
      expect((await defaultMember.get(workspace)).status).toBe(404)
    } finally {
      fault = undefined
    }

    await until(async () => (await leave()).status === 400, 'Node to recognize the new owner')
    const lateAccount = await database.query('select 1 from model_accounts where user_id = $1', [owner.id])
    expect(lateAccount.rows).toEqual([])
    expect((await demote()).status).toBe(400)
    await until(async () => (await defaultMember.get(workspace)).status === 200, 'the delayed default membership')
    const inviteRoles = await database.query(
      `select m.role from workspace_members m join "user" u on u.id = m.user_id
       where workspace_id = $1 and u.email = $2`,
      [id, invitedEmail],
    )
    expect(inviteRoles.rows).toEqual([{ role: 'admin' }])
    const membershipInDb = await database.query(
      `select w.owner_id, m.role from workspaces w
       join workspace_members m on m.workspace_id = w.id and m.user_id = w.owner_id
       where w.id = $1`,
      [id],
    )
    expect(membershipInDb.rows).toEqual([{ owner_id: successor.id, role: 'owner' }])
  })
})
