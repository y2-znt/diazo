import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, freePort, until, type Server } from './harness.ts'

const ROOT = process.cwd()
const fixture = pathToFileURL(path.join(ROOT, 'tests/fixtures/busyServer.mjs')).href
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: { start: string } }
const docker = readFileSync('Dockerfile', 'utf8').match(/^CMD (\[.*\])$/m)
if (!docker) throw new Error('missing Docker CMD')
const commands = [
  { name: 'start', argv: ['sh', '-c', `exec env ${pkg.scripts.start}`] },
  { name: 'Docker CMD', argv: JSON.parse(docker[1]!) as string[] },
]

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function launch(argv: string[], dataDir: string, port: number) {
  const base = `http://localhost:${port}`
  const proc = spawn(argv[0]!, argv.slice(1), {
    cwd: dataDir,
    env: {
      PATH: `${path.join(ROOT, 'node_modules/.bin')}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: dataDir,
      NODE_OPTIONS: `--import=${fixture}`,
      NODE_ENV: 'production',
      PORT: String(port),
      BETTER_AUTH_URL: base,
      BETTER_AUTH_SECRET: 'shutdown-test-secret-never-used-outside-tests',
      DATABASE_URL: '',
      POSTHOG_KEY: '',
      VITE_POSTHOG_KEY: '',
      DOOP_RUNNER_GRACE_MS: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  proc.stdout.on('data', (data: Buffer) => (log += data.toString()))
  proc.stderr.on('data', (data: Buffer) => (log += data.toString()))
  const stopped = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
  const server: Server = {
    base,
    port,
    dataDir,
    stopped,
    stop: () => {
      proc.kill()
    },
    crash: async () => {
      proc.kill('SIGKILL')
      await stopped
    },
  }
  try {
    await until(
      async () => {
        if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(log)
        try {
          return (await fetch(`${base}/healthz`)).ok
        } catch {
          return false
        }
      },
      'production server to bind',
      60_000,
    )
  } catch (error) {
    proc.kill('SIGKILL')
    await stopped
    throw error
  }
  return { proc, server, log: () => log }
}

for (const command of commands) {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    it(`${command.name} preserves an acknowledged edit when busy at ${signal}`, async () => {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'diazo-shutdown-'))
      for (const name of ['server', 'shared', 'node_modules', 'package.json']) {
        symlinkSync(path.join(ROOT, name), path.join(dataDir, name))
      }
      const port = await freePort()
      let running: Awaited<ReturnType<typeof launch>> | undefined
      let childPid: number | undefined
      try {
        running = await launch(command.argv, dataDir, port)
        const owner = new Client(running.server)
        const signup = await owner.req('/api/auth/sign-up/email', {
          method: 'POST',
          headers: { Origin: running.server.base },
          body: JSON.stringify({ email: 'shutdown@test.dev', name: 'Shutdown', password: 'password12345' }),
        })
        expect(signup.status, await signup.text()).toBe(200)
        const canvas: Canvas = await (await owner.post('/api/canvases', { name: 'Shutdown' })).json()
        const frame: Frame = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Before' })).json()
        // A clean restart proves the baseline exists on disk before the edit.
        running.proc.kill('SIGTERM')
        await until(() => running!.proc.exitCode !== null || running!.proc.signalCode !== null, 'baseline stop')
        running = await launch(command.argv, dataDir, port)
        const client = new Client(running.server)
        client.cookies = owner.cookies
        const response = await client.req(`/api/frames/${frame.id}/append`, {
          method: 'POST',
          headers: { 'x-test-busy-after-response': 'yes' },
          body: JSON.stringify({ html_chunk: '<p>accepted-before-stop</p>', start: true }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ ok: true })
        await until(() => existsSync(path.join(dataDir, 'busy')), 'the server event loop to block')
        childPid = Number(readFileSync(path.join(dataDir, 'busy'), 'utf8'))
        running.proc.kill(signal)
        await until(() => running!.proc.exitCode !== null || running!.proc.signalCode !== null, 'launcher to exit')
        await until(() => !alive(childPid!), 'server child to exit')
        console.log(
          `${command.name} ${signal}: exit=${running.proc.exitCode}, signal=${running.proc.signalCode}, child gone`,
        )
        // A fresh process reads only the stored frame, never the old memory.
        running = await launch(command.argv, dataDir, port)
        const reader = new Client(running.server)
        reader.cookies = owner.cookies
        const loaded: Canvas = await (await reader.get(`/api/canvases/${canvas.id}`)).json()
        expect(loaded.frames.find((f) => f.id === frame.id)?.html).toContain('accepted-before-stop')
      } finally {
        if (running) await stop(running.proc, running.server.stopped)
        if (childPid && alive(childPid)) process.kill(childPid, 'SIGKILL')
        rmSync(dataDir, { recursive: true, force: true })
      }
    }, 90_000)
  }
}

async function stop(proc: ChildProcess, stopped: Promise<void>) {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  proc.kill('SIGTERM')
  const timer = setTimeout(() => proc.kill('SIGKILL'), 5000)
  try {
    await stopped
  } finally {
    clearTimeout(timer)
  }
}
