import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canvasGate, RUST_CANVAS_OFF } from '../server/canvasOwnerMode.ts'
import { store } from '../server/store.ts'
import { auditNodeTableWrite, RustOwnedTableWrite } from '../server/db/writeAudit.ts'
import { rustBinary } from './rustParityRig.ts'
import { TSX } from './harness.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

afterEach(unstubAllEnvs)

function run(
  command: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`timed out waiting for ${command}: ${output}`))
    }, 20_000)
    child.once('error', reject)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve({ code, output })
    })
  })
}

describe('CANVAS_OWNER mode', { timeout: 30_000 }, () => {
  it('maps Node canvas routes and disabled features', () => {
    expect(canvasGate('GET', '/api/canvases')).toBe('owned')
    expect(canvasGate('POST', '/api/canvases/c1/duplicate')).toBe('owned')
    expect(canvasGate('PATCH', '/api/frames/f1/')).toBe('owned')
    expect(canvasGate('POST', '/api/comments/c1/replies')).toBe('owned')
    expect(canvasGate('GET', '/API/Canvases/c1')).toBe('owned')
    expect(canvasGate('POST', '/api/canvases/c1/assets')).toBeNull()
    expect(canvasGate('GET', '/api/me')).toBeNull()
    expect(canvasGate('GET', '/healthz')).toBeNull()
    expect(canvasGate('POST', '/api/runs/r1/decision')).toBe('off')
    expect(canvasGate('GET', '/api/library')).toBe('off')
    expect(canvasGate('GET', '/api/home/activity')).toBe('off')
    expect(canvasGate('GET', '/api/image-descriptions')).toBe('off')
    expect(canvasGate('GET', '/api/webhooks')).toBe('off')
    expect(canvasGate('POST', '/webhooks/ext')).toBe('off')
    expect(canvasGate('GET', '/api/integrations/linear')).toBe('off')
    expect(canvasGate('GET', '/api/speech/voices')).toBe('off')
    expect(canvasGate('GET', '/api/blender/status')).toBe('off')
    expect(canvasGate('POST', '/ingest/dk_00000000000000000000000000')).toBe('off')
    expect(canvasGate('OPTIONS', '/ingest/dk_00000000000000000000000000')).toBe('off')
    expect(canvasGate('POST', '/local-agent/mcp/run')).toBe('off')
    expect(canvasGate('POST', '/gemini-cloud/mcp/run')).toBe('off')
  })

  it('audits Node writes to canvas tables in owner mode', () => {
    stubEnv('CANVAS_OWNER', 'node')
    expect(() => auditNodeTableWrite('frames')).not.toThrow()
    stubEnv('CANVAS_OWNER', 'rust')
    expect(() => auditNodeTableWrite('frames')).toThrow(RustOwnedTableWrite)
    expect(() => auditNodeTableWrite('canvases')).toThrow(RustOwnedTableWrite)
    expect(() => auditNodeTableWrite('assets')).not.toThrow()
    expect(() => auditNodeTableWrite(undefined)).not.toThrow()
  })

  it('refuses an invalid CANVAS_OWNER when Node starts', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'diazo-owner-env-'))
    try {
      const result = await run(
        process.execPath,
        ['--import', TSX, path.resolve('server/index.ts')],
        {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          NODE_ENV: 'development',
          CANVAS_OWNER: 'both',
          BETTER_AUTH_SECRET: 'x',
          BETTER_AUTH_URL: 'http://localhost:4400',
          POSTHOG_KEY: '',
        },
        cwd,
      )
      expect(result.code).not.toBe(0)
      expect(result.output).toContain('CANVAS_OWNER')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('refuses CANVAS_OWNER=rust on Node without Rust or a database', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'diazo-owner-start-'))
    try {
      const result = await run(
        process.execPath,
        ['--import', TSX, path.resolve('server/index.ts')],
        {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          NODE_ENV: 'development',
          CANVAS_OWNER: 'rust',
          BETTER_AUTH_SECRET: 'x',
          BETTER_AUTH_URL: 'http://localhost:4400',
          POSTHOG_KEY: '',
        },
        cwd,
      )
      expect(result.code).not.toBe(0)
      expect(result.output).toContain('CANVAS_OWNER=rust needs RUST_SERVER_BIN and DATABASE_URL')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('refuses separate workers with CANVAS_OWNER=rust on Node and in the worker', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'diazo-owner-worker-'))
    try {
      const env = {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        NODE_ENV: 'development',
        CANVAS_OWNER: 'rust',
        DOOP_AGENT_RUNNER: 'separate',
        RUST_SERVER_BIN: '/bin/true',
        DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x',
        BETTER_AUTH_SECRET: 'x',
        BETTER_AUTH_URL: 'http://localhost:4400',
        POSTHOG_KEY: '',
      }
      const node = await run(process.execPath, ['--import', TSX, path.resolve('server/index.ts')], env, cwd)
      expect(node.code).not.toBe(0)
      expect(node.output).toContain('DOOP_AGENT_RUNNER=separate is not supported with CANVAS_OWNER=rust yet')
      const worker = await run(process.execPath, ['--import', TSX, path.resolve('server/worker.ts')], env, cwd)
      expect(worker.code).not.toBe(0)
      expect(worker.output).toContain('DOOP_AGENT_RUNNER=separate is not supported with CANVAS_OWNER=rust yet')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it.skipIf(!rustBinary())('refuses an invalid CANVAS_OWNER or missing pieces when Rust starts', async () => {
    const binary = path.resolve(rustBinary()!)
    const cwd = mkdtempSync(path.join(tmpdir(), 'diazo-owner-rust-'))
    const base = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }
    try {
      const invalid = await run(binary, [], { ...base, CANVAS_OWNER: 'both' }, cwd)
      expect(invalid.code).not.toBe(0)
      expect(invalid.output).toContain('CANVAS_OWNER')

      const noVersions = await run(
        binary,
        [],
        { ...base, CANVAS_OWNER: 'rust', NODE_SERVER_URL: 'http://127.0.0.1:9' },
        cwd,
      )
      expect(noVersions.code).not.toBe(0)
      expect(noVersions.output).toContain('CANVAS_VERSIONS_FILE')

      const file = path.join(cwd, 'versions')
      writeFileSync(file, Buffer.concat([Buffer.from('DIAZOCV1'), Buffer.alloc(64), Buffer.alloc(8 * 65_536)]))
      const noDatabase = await run(
        binary,
        [],
        {
          ...base,
          CANVAS_OWNER: 'rust',
          NODE_SERVER_URL: 'http://127.0.0.1:9',
          CANVAS_VERSIONS_FILE: file,
          BETTER_AUTH_SECRET: 'x',
          BETTER_AUTH_URL: 'http://localhost:4400',
        },
        cwd,
      )
      expect(noDatabase.code).not.toBe(0)
      expect(noDatabase.output).toContain('DATABASE_URL')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('refuses creating or duplicating a canvas in memory while Rust owns canvases', async () => {
    stubEnv('CANVAS_OWNER', 'rust')
    const before = store.canvases.size
    expect(() => store.createCanvas('Ghost')).toThrow(RUST_CANVAS_OFF)
    expect(store.canvases.size).toBe(before)
    await expect(store.duplicateCanvas('any', 'user', 'Owner')).rejects.toThrow(RUST_CANVAS_OFF)
    expect(store.canvases.size).toBe(before)
  })
})
