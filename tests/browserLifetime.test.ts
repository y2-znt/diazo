import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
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

describe.skipIf(!findBrowserPath())('the browser of a server', () => {
  it('ends with a server that is killed', async () => {
    const server = spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', SCRIPT], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const [line] = (await once(server.stdout, 'data')) as [Buffer]
    const browser = Number(line.toString())
    try {
      expect(alive(browser)).toBe(true)
      server.kill('SIGKILL')
      await until(() => !alive(browser), 'the browser to end')
    } finally {
      server.kill('SIGKILL')
      if (alive(browser)) process.kill(browser, 'SIGKILL')
    }
  }, 60_000)
})
