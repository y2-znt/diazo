import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { findBrowserPath } from '../server/screenshot.ts'
import { TSX, until } from './harness.ts'

const screenshot = pathToFileURL(path.resolve('server/screenshot.ts')).href
const SCRIPT = `
  const { launchBrowser } = await import(${JSON.stringify(screenshot)})
  const browser = await launchBrowser()
  await (await browser.newPage()).screenshot()
  console.log(browser.process().pid)
  setInterval(() => {}, 1000)
`

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

/** Answers the first commands of a start and announces a tab, whose own
 *  commands it never answers: puppeteer waits for them without a limit. */
const STUCK_BROWSER = `#!${process.execPath}
const fs = require('node:fs')
const send = (message) => fs.writeSync(4, JSON.stringify(message) + '\\0')
const targetInfo = { targetId: 'tab', type: 'tab', title: '', url: '', attached: true, canAccessOpener: false }
let text = ''
fs.createReadStream(null, { fd: 3 }).on('data', (chunk) => {
  const messages = (text += chunk).split('\\0')
  text = messages.pop()
  for (const { id, method, sessionId } of messages.map((message) => JSON.parse(message))) {
    if (sessionId) continue
    if (method === 'Target.setAutoAttach')
      send({ method: 'Target.attachedToTarget', params: { sessionId: 'tab', targetInfo, waitingForDebugger: false } })
    send({ id, result: method === 'Target.getBrowserContexts' ? { browserContextIds: [] } : {} })
    if (method === 'Target.setAutoAttach') fs.writeFileSync(process.env.STUCK_PID_FILE, String(process.pid))
  }
})
`

describe.skipIf(!findBrowserPath())('the browser of a server', () => {
  it('ends with a server that is killed', async () => {
    const server = spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', SCRIPT], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let browser: number | undefined
    try {
      const ended = once(server, 'exit').then(() => {
        throw new Error('the server ended before its browser started')
      })
      const [line] = (await Promise.race([once(server.stdout, 'data'), ended])) as [Buffer]
      const pid = (browser = Number(line.toString()))
      expect(alive(pid)).toBe(true)
      server.kill('SIGKILL')
      await until(() => !alive(pid), 'the browser to end')
    } finally {
      server.kill('SIGKILL')
      if (browser && alive(browser)) process.kill(browser, 'SIGKILL')
    }
  }, 60_000)
})

describe.skipIf(process.platform === 'win32')('a browser that does not start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diazo-browser-'))

  async function launchWith(script: string) {
    const file = path.join(dir, 'chrome')
    fs.writeFileSync(file, script, { mode: 0o755 })
    vi.stubEnv('CHROME_PATH', file)
    vi.resetModules()
    return (await import('../server/screenshot.ts')).launchBrowser
  }

  afterEach(() => vi.unstubAllEnvs())
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('says what the browser printed', async () => {
    const launchBrowser = await launchWith('#!/bin/sh\necho "libnss3.so: cannot open" >&2\nexit 127\n')
    await expect(launchBrowser()).rejects.toThrow(/Failed to launch.*127[^]*libnss3\.so: cannot open/)
  })

  it('says that its executable cannot run', async () => {
    const launchBrowser = await launchWith('#!/no/such/interpreter\n')
    await expect(launchBrowser()).rejects.toThrow(/Failed to launch.*ENOENT/)
  })

  it('is given up and ended after the timeout', async () => {
    const pidFile = path.join(dir, 'pid')
    const launchBrowser = await launchWith(`#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`)
    await expect(launchBrowser({ timeout: 2_000, protocolTimeout: 30_000 })).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'The browser did not start within 2000ms',
    })
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))
    await until(() => !alive(pid), 'the browser to end')
  }, 10_000)

  it('is given up and ended when it stops answering during its start', async () => {
    const pidFile = path.join(dir, 'stuck')
    vi.stubEnv('STUCK_PID_FILE', pidFile)
    const launchBrowser = await launchWith(STUCK_BROWSER)
    await expect(launchBrowser({ timeout: 2_000 })).rejects.toMatchObject({ name: 'TimeoutError' })
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))
    await until(() => !alive(pid), 'the browser to end')
  }, 10_000)
})
