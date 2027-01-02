import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { APIError } from 'better-auth/api'

const MAX_WORKERS = 2
const MAX_WAITING = 16
const HASH_FORMAT = /^[a-f0-9]{32}:[a-f0-9]{128}$/

export function rustPasswords(binary: string) {
  if (!isAbsolute(binary)) throw new Error('DIAZO_TEST_PASSWORD_BIN must be an absolute path')
  let running = 0
  const waiting: (() => void)[] = []

  async function acquire(): Promise<void> {
    if (running < MAX_WORKERS) {
      running++
      return
    }
    if (waiting.length >= MAX_WAITING) throw new APIError('TOO_MANY_REQUESTS')
    await new Promise<void>((resolve) => waiting.push(resolve))
  }

  function release(): void {
    const next = waiting.shift()
    if (next) next()
    else running--
  }

  async function run(password: string, hash?: string): Promise<unknown> {
    await acquire()
    try {
      // Apply the same Unicode normalization and UTF-8 conversion as Better Auth before IPC.
      const utf8 = Buffer.from(password.normalize('NFKC')).toString('utf8')
      return await new Promise((resolve, reject) => {
        const child = execFile(
          binary,
          ['--password-worker'],
          { env: {}, timeout: 30_000, maxBuffer: 1024, killSignal: 'SIGKILL' },
          (error, stdout) => {
            if (error) return reject(new Error('Rust password worker failed'))
            try {
              resolve(JSON.parse(stdout))
            } catch {
              reject(new Error('Invalid Rust password worker response'))
            }
          },
        )
        child.stdin?.on('error', () => {}) // The process error is reported by execFile.
        child.stdin?.end(JSON.stringify({ password: utf8, hash }))
      })
    } finally {
      release()
    }
  }

  return {
    async hash(password: string): Promise<string> {
      const result = await run(password)
      if (typeof result !== 'string' || !HASH_FORMAT.test(result)) throw new Error('Invalid Rust password hash')
      return result
    },
    async verify({ password, hash }: { password: string; hash: string }): Promise<boolean> {
      return (await run(password, hash)) === true
    },
  }
}
