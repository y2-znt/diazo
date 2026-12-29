import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { reloadEnv } from '../server/env.ts'

const keys = [
  'NODE_ENV',
  'DIAZO_TEST_SESSION_WRITES',
  'DIAZO_TEST_PASSWORD_BIN',
  'DIAZO_TEST_CANVAS_LOAD',
  'DIAZO_TEST_CANVAS_EDITS',
  'DIAZO_TEST_CANVAS_OWNER',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
]
let saved: Record<string, string | undefined>

describe('local trial settings', () => {
  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    reloadEnv()
  })

  it('are refused at boot in production', () => {
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    process.env.NODE_ENV = 'production'
    process.env.BETTER_AUTH_SECRET = 'production-secret-long-enough-for-a-test'
    process.env.BETTER_AUTH_URL = 'https://diazo.example'
    process.env.DIAZO_TEST_SESSION_WRITES = '1'
    expect(() => reloadEnv()).toThrow(/DIAZO_TEST_SESSION_WRITES/)
    delete process.env.DIAZO_TEST_SESSION_WRITES
    process.env.DIAZO_TEST_PASSWORD_BIN = '/tmp/password-worker'
    expect(() => reloadEnv()).toThrow(/DIAZO_TEST_PASSWORD_BIN/)
    delete process.env.DIAZO_TEST_PASSWORD_BIN
    process.env.DIAZO_TEST_CANVAS_LOAD = '1'
    expect(() => reloadEnv()).toThrow(/DIAZO_TEST_CANVAS_LOAD/)
    delete process.env.DIAZO_TEST_CANVAS_LOAD
    process.env.DIAZO_TEST_CANVAS_EDITS = '1'
    expect(() => reloadEnv()).toThrow(/DIAZO_TEST_CANVAS_EDITS/)
    delete process.env.DIAZO_TEST_CANVAS_EDITS
    process.env.DIAZO_TEST_CANVAS_OWNER = '1'
    expect(() => reloadEnv()).toThrow(/DIAZO_TEST_CANVAS_OWNER/)
  })
})

const binary = process.env.DIAZO_SERVER_BIN
const release = binary?.replace(`${path.sep}debug${path.sep}`, `${path.sep}release${path.sep}`)

describe.skipIf(!release || !existsSync(release))('release build', () => {
  it('refuses the trial settings at startup', () => {
    for (const name of [
      'DIAZO_TEST_SESSION_WRITES',
      'DIAZO_TEST_SESSION_PREVIEW',
      'DIAZO_TEST_CANVAS_LOAD',
      'DIAZO_TEST_CANVAS_EDITS',
      'DIAZO_TEST_CANVAS_OWNER',
    ]) {
      const run = spawnSync(release!, [], {
        env: { PATH: process.env.PATH, [name]: '1' },
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect(run.status).not.toBe(0)
      expect(`${run.stdout}${run.stderr}`).toContain(name)
    }
  })
})

describe.skipIf(!binary || !existsSync(binary))('production build', () => {
  it('refuses the canvas trial settings in production at startup', () => {
    for (const name of ['DIAZO_TEST_CANVAS_LOAD', 'DIAZO_TEST_CANVAS_EDITS', 'DIAZO_TEST_CANVAS_OWNER']) {
      const run = spawnSync(binary!, [], {
        env: { PATH: process.env.PATH, NODE_ENV: 'production', [name]: '1' },
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect(run.status).not.toBe(0)
      expect(`${run.stdout}${run.stderr}`).toContain(name)
    }
  })
})
