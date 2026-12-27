/*
 * A setting Rust owns has no Node to answer in its place: on a slow database,
 * both wait and answer the same.
 *
 * Needs the built binary in DIAZO_SERVER_BIN, and is skipped without it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'
import { boot, Client, type Server } from './harness.ts'
import { differences, rustBinary, send, startRust, writtenBy, type RustServer } from './rustParityRig.ts'
import { startDatabase } from './workerRig.ts'

const binary = rustBinary()

vi.setConfig({ testTimeout: 30_000 })

describe.skipIf(!binary)('a setting that takes long to read', () => {
  let dir: string
  let database: Awaited<ReturnType<typeof startDatabase>>
  let node: Server
  let rust: RustServer
  let cookie: string

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'doop-test-slow-reads-'))
    database = await startDatabase()
    const env = {
      DATABASE_URL: database.pg.url,
      BETTER_AUTH_SECRET: 'parity-secret-parity-secret-parity',
      CANVAS_VERSIONS_FILE: path.join(dir, 'versions'),
    }
    node = await boot(env, undefined, inject('templateDir'))
    rust = await startRust(binary as string, {
      env: { ...env, BETTER_AUTH_URL: node.base, NODE_SERVER_URL: node.base },
    })
    cookie = (await new Client(node).signUp('slow@test.dev', 'Slow')).header()
  }, 240_000)

  afterAll(async () => {
    rust?.child.kill()
    node?.stop()
    await node?.stopped
    await database?.remove()
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['/api/agent-preferences', 'agent_preferences'],
    ['/api/notifications', 'notification_prefs'],
    ['/api/local-agent', 'local_agent_preferences'],
    ['/api/local-agent/acp/devin', 'acp_agent_preferences'],
    ['/api/agent-keys', 'agent_keys'],
  ])('%s', async (url, table) => {
    await database.pg.query(`alter table ${table} rename to kept`)
    await database.pg.query(`create view ${table} as select kept.* from pg_sleep(0.8), kept`)
    try {
      const byNode = await send(node.port, 'GET', url, { cookie })
      const started = Date.now()
      const byRust = await send(rust.port, 'GET', url, { cookie })
      expect(Date.now() - started).toBeGreaterThan(600)
      expect(byRust.status).toBe(200)
      expect(writtenBy(byRust)).toBe('rust')
      expect(differences(byNode, byRust)).toEqual(['header:x-powered-by'])
    } finally {
      await database.pg.query(`drop view ${table}`)
      await database.pg.query(`alter table kept rename to ${table}`)
    }
  })
})
