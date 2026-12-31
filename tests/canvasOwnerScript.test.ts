import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { freePort } from './freePort.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const SCRIPT = path.join(ROOT, 'scripts', 'canvas-owner.sh')
const SECRET = 's'.repeat(64)

interface Rig {
  dir: string
  port: number
  base: string
  pidFile: string
  logFile: string
  fakeServer: string
  fakeBin: string
  versions: string
  env: Record<string, string>
  start: (owner: 'node' | 'rust') => Promise<ChildProcess>
  cleanup: () => Promise<void>
}

const rigs: Rig[] = []

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function makeRig(): Promise<Rig> {
  const dir = mkdtempSync(path.join(tmpdir(), 'diazo-owner-script-'))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const pidFile = path.join(dir, 'server.pid')
  const logFile = path.join(dir, 'server.log')
  const versions = path.join(dir, 'versions')
  writeFileSync(versions, Buffer.concat([Buffer.from('DIAZOCV1'), Buffer.from(SECRET), Buffer.alloc(8 * 65_536)]))
  const fakeServer = path.join(dir, 'fake-server.mjs')
  writeFileSync(
    fakeServer,
    `import http from 'node:http'
const owner = process.env.CANVAS_OWNER || 'node'
const port = Number(process.env.FAKE_PORT)
const secret = process.env.FAKE_SECRET
const log = process.env.FAKE_LOG
const note = (line) => {
  if (log) import('node:fs').then((fs) => fs.appendFileSync(log, line + '\\n'))
}
http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, owner }))
    return
  }
  if (req.url === '/internal/canvas-drain' && req.method === 'POST') {
    const sent = req.headers['x-diazo-secret'] === secret
    note('drain:' + (sent ? 'authorized' : 'refused'))
    res.writeHead(sent ? 200 : 404, { 'content-type': 'application/json' })
    res.end(sent ? '{"ok":true}' : '{"ok":false,"failed":[]}')
    return
  }
  if (req.url === '/internal/canvas-owner/health') {
    if (owner === 'rust' && req.headers['x-diazo-secret'] === secret) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"budgetBytes":1,"queues":{"depth":0}}')
      return
    }
    res.writeHead(404).end()
    return
  }
  if (req.url === '/api/canvases') {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end('{"error":"unauthorized"}')
    return
  }
  res.writeHead(404).end()
}).listen(port, '127.0.0.1')
`,
  )
  const fakeBin = path.join(dir, 'fake-diazo-server')
  writeFileSync(fakeBin, '#!/bin/sh\nprintf \'{"ok":true,"canvases":0,"refused":[]}\\n\'\n')
  chmodSync(fakeBin, 0o755)
  const env = {
    ...process.env,
    BASE_URL: base,
    CANVAS_VERSIONS_FILE: versions,
    DIAZO_SERVER_BIN: fakeBin,
    NODE_BIN: process.execPath,
    FAKE_PORT: String(port),
    FAKE_SECRET: SECRET,
    FAKE_SERVER: fakeServer,
    FAKE_LOG: logFile,
    FAKE_PID: pidFile,
    FAKE_DIR: dir,
    CANVAS_OWNER_STOP_SECONDS: '1',
    CANVAS_OWNER_START_SECONDS: '2',
    STOP_CMD: 'kill -TERM "$(cat "$FAKE_PID")" 2>/dev/null || true',
    START_CMD: '(cd "$FAKE_DIR" && exec nohup "$NODE_BIN" "$FAKE_SERVER" >>"$FAKE_LOG" 2>&1 & echo $! > "$FAKE_PID")',
  } as Record<string, string>
  let spawned: ChildProcess | undefined
  const rig: Rig = {
    dir,
    port,
    base,
    pidFile,
    logFile,
    fakeServer,
    fakeBin,
    versions,
    env,
    async start(owner) {
      const child = spawn(process.execPath, [fakeServer], {
        env: { ...env, CANVAS_OWNER: owner },
        stdio: 'ignore',
      })
      spawned = child
      writeFileSync(pidFile, String(child.pid))
      await waitFor(async () => {
        try {
          return (await fetch(`${base}/healthz`)).ok
        } catch {
          return false
        }
      }, `fake ${owner} server`)
      return child
    },
    async cleanup() {
      for (const child of [spawned]) child?.kill('SIGKILL')
      try {
        const pid = Number(readFileSync(pidFile, 'utf8').trim())
        if (pid && alive(pid)) process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
      rmSync(dir, { recursive: true, force: true })
    },
  }
  rigs.push(rig)
  return rig
}

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.cleanup()
})

function run(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [SCRIPT, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.once('error', reject)
    child.once('exit', (code) => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

const pidOf = (rig: Rig) => Number(readFileSync(rig.pidFile, 'utf8').trim())

describe('scripts/canvas-owner.sh', () => {
  it('drains with the secret on stdin and succeeds without an unbound variable', async () => {
    const rig = await makeRig()
    await rig.start('node')
    const result = await run(['drain'], rig.env)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('{"ok":true}')
    expect(result.stderr).not.toContain('unbound variable')
    expect(readFileSync(rig.logFile, 'utf8')).toContain('drain:authorized')
  })

  it('drains repeatedly without reporting a false refusal', async () => {
    const rig = await makeRig()
    await rig.start('node')
    const rounds = /version 5\.3\./.test(execFileSync('bash', ['--version'], { encoding: 'utf8' })) ? 100 : 10
    for (let i = 0; i < rounds; i++) {
      const result = await run(['drain'], rig.env)
      expect(result.code, `round ${i}: ${result.stderr}`).toBe(0)
      expect(result.stdout).toContain('{"ok":true}')
    }
  }, 30_000)

  it('refuses drain and health when the versions file cannot yield the secret', async () => {
    const rig = await makeRig()
    await rig.start('node')
    const versionsDir = path.join(rig.dir, 'versions-dir')
    mkdirSync(versionsDir)
    const env = { ...rig.env, CANVAS_VERSIONS_FILE: versionsDir }
    const drain = await run(['drain'], env)
    expect(drain.code).not.toBe(0)
    expect(drain.stdout).toBe('')
    expect(drain.stderr).toContain('secret header is incomplete')
    const health = await run(['health'], env)
    expect(health.code).not.toBe(0)
    expect(health.stdout).toBe('')
    expect(health.stderr).toContain('secret header is incomplete')
  }, 15_000)

  it('refuses return-to-node when the secret is missing and keeps the owner in place', async () => {
    const rig = await makeRig()
    const old = await rig.start('rust')
    const short = path.join(rig.dir, 'short-versions')
    writeFileSync(short, 'DIAZOCV1')
    const result = await run(['return-to-node'], { ...rig.env, CANVAS_VERSIONS_FILE: short })
    expect(result.code).not.toBe(0)
    expect(result.stdout).not.toContain('Node owns every canvas')
    expect(result.stderr).toContain('drain refused')
    expect(result.stderr).not.toContain('unbound variable')
    expect(alive(old.pid!)).toBe(true)
  }, 15_000)

  it('refuses to read a Rust 404 as Node when the secret disappears after the drain', async () => {
    const rig = await makeRig()
    await rig.start('rust')
    const result = await run(['return-to-node'], {
      ...rig.env,
      CANVAS_OWNER: 'node',
      STOP_CMD:
        'kill -TERM "$(cat "$FAKE_PID")" 2>/dev/null || true; rm -f "$CANVAS_VERSIONS_FILE"; mkdir "$CANVAS_VERSIONS_FILE"',
      START_CMD:
        '(cd "$FAKE_DIR" && exec nohup env CANVAS_OWNER=rust "$NODE_BIN" "$FAKE_SERVER" >>"$FAKE_LOG" 2>&1 & echo $! > "$FAKE_PID")',
    })
    expect(result.code).not.toBe(0)
    expect(result.stdout).not.toContain('Node owns every canvas')
    expect(result.stderr).toContain('expected Node owner')
    expect(result.stderr).toContain('secret header is incomplete')
    expect(readFileSync(rig.logFile, 'utf8')).toContain('drain:authorized')
    await waitFor(() => alive(pidOf(rig)), 'the Rust server left in place')
    const health = await fetch(`${rig.base}/internal/canvas-owner/health`, {
      headers: { 'x-diazo-secret': SECRET },
    })
    expect(health.status).toBe(200)
  }, 15_000)

  it('refuses to claim Rust ownership when the secret disappears after the drain', async () => {
    const rig = await makeRig()
    await rig.start('node')
    const result = await run(['flip-to-rust'], {
      ...rig.env,
      CANVAS_OWNER: 'rust',
      RUST_SERVER_BIN: rig.fakeBin,
      DATABASE_URL: 'postgres://copy@127.0.0.1:5432/diazo_copy',
      STOP_CMD:
        'kill -TERM "$(cat "$FAKE_PID")" 2>/dev/null || true; rm -f "$CANVAS_VERSIONS_FILE"; mkdir "$CANVAS_VERSIONS_FILE"',
      START_CMD:
        '(cd "$FAKE_DIR" && exec nohup env CANVAS_OWNER=rust "$NODE_BIN" "$FAKE_SERVER" >>"$FAKE_LOG" 2>&1 & echo $! > "$FAKE_PID")',
    })
    expect(result.code).not.toBe(0)
    expect(result.stdout).not.toContain('Rust owns every canvas')
    expect(result.stderr).toContain('Rust owner health check failed')
    expect(result.stderr).toContain('secret header is incomplete')
    expect(readFileSync(rig.logFile, 'utf8')).toContain('drain:authorized')
  }, 15_000)

  it('flips to Rust, verifies the old process is gone and the new owner answers', async () => {
    const rig = await makeRig()
    const old = await rig.start('node')
    const result = await run(['flip-to-rust'], {
      ...rig.env,
      CANVAS_OWNER: 'rust',
      RUST_SERVER_BIN: rig.fakeBin,
      DATABASE_URL: 'postgres://copy@127.0.0.1:5432/diazo_copy',
    })
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('Rust owns every canvas at')
    expect(result.stderr).not.toContain('unbound variable')
    expect(alive(old.pid!)).toBe(false)
    const next = pidOf(rig)
    expect(next).not.toBe(old.pid)
    await waitFor(() => alive(next), 'the new Rust server')
    const health = await fetch(`${rig.base}/internal/canvas-owner/health`, {
      headers: { 'x-diazo-secret': SECRET },
    })
    expect(health.status).toBe(200)
    expect(readFileSync(rig.logFile, 'utf8')).toContain('drain:authorized')
  })

  it('returns to Node, verifies the old process is gone and the new owner answers', async () => {
    const rig = await makeRig()
    const old = await rig.start('rust')
    const result = await run(['return-to-node'], { ...rig.env, CANVAS_OWNER: 'node' })
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('Node owns every canvas at')
    expect(result.stderr).not.toContain('unbound variable')
    expect(alive(old.pid!)).toBe(false)
    const next = pidOf(rig)
    expect(next).not.toBe(old.pid)
    await waitFor(() => alive(next), 'the new Node server')
    const health = await fetch(`${rig.base}/internal/canvas-owner/health`, {
      headers: { 'x-diazo-secret': SECRET },
    })
    expect(health.status).toBe(404)
    expect((await fetch(`${rig.base}/healthz`)).status).toBe(200)
  })

  it('refuses to claim success when the old owner was not stopped', async () => {
    const rig = await makeRig()
    const old = await rig.start('node')
    const result = await run(['flip-to-rust'], {
      ...rig.env,
      CANVAS_OWNER: 'rust',
      RUST_SERVER_BIN: rig.fakeBin,
      DATABASE_URL: 'postgres://copy@127.0.0.1:5432/diazo_copy',
      STOP_CMD: ':',
      START_CMD: ':',
    })
    expect(result.code).not.toBe(0)
    expect(result.stdout).not.toContain('Rust owns every canvas')
    expect(result.stderr).toContain('still answers')
    expect(alive(old.pid!)).toBe(true)
  })

  it('fails when the start command leaves no server answering', async () => {
    const rig = await makeRig()
    const old = await rig.start('node')
    const result = await run(['flip-to-rust'], {
      ...rig.env,
      CANVAS_OWNER: 'rust',
      RUST_SERVER_BIN: rig.fakeBin,
      DATABASE_URL: 'postgres://copy@127.0.0.1:5432/diazo_copy',
      START_CMD: ':',
    })
    expect(result.code).not.toBe(0)
    expect(result.stdout).not.toContain('Rust owns every canvas')
    expect(result.stderr).toContain('did not answer /healthz')
    expect(alive(old.pid!)).toBe(false)
  })

  it('rejects an invalid command and keeps the usage text', async () => {
    const rig = await makeRig()
    const result = await run(['nope'], rig.env)
    expect(result.code).toBe(2)
    expect(result.stdout).toContain('Usage: scripts/canvas-owner.sh')
  })
})
