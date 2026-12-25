/*
 * The lock on data/ when the folder refuses file locks, as a network disk does
 * (ENOLCK, which SQLite reports as busy). Another Diazo holding it is not that.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ held: false, noLocks: false, noNewFile: false }))

vi.mock('node:sqlite', () => ({
  DatabaseSync: class {
    file: string
    constructor(file: string) {
      this.file = file
    }
    exec(sql: string) {
      if (state.noNewFile && !this.file.endsWith('diazo.lock'))
        throw Object.assign(new Error('unable to open database file'), { errcode: 14 })
      const lock = sql !== 'begin'
      const busy = state.noLocks || (state.held && lock && this.file.endsWith('diazo.lock'))
      if (busy) throw Object.assign(new Error('database is locked'), { errcode: 5 })
    }
    close() {}
  },
}))

import { FolderInUse, FolderNotLockable, lockFolder } from '../server/db/folderLock.ts'

describe('the lock on the data folder', () => {
  let data: string

  beforeEach(() => {
    data = mkdtempSync(path.join(tmpdir(), 'diazo-lock-'))
    state.held = false
    state.noLocks = false
    state.noNewFile = false
  })

  afterEach(() => rmSync(data, { recursive: true, force: true }))

  it('tells a folder that cannot lock files from another Diazo', async () => {
    state.noLocks = true
    await expect(lockFolder(data, { alone: false })).rejects.toBeInstanceOf(FolderNotLockable)
    await expect(lockFolder(data, { alone: true })).rejects.toBeInstanceOf(FolderNotLockable)
  }, 15_000)

  it('still refuses a folder another Diazo holds', async () => {
    state.held = true
    await expect(lockFolder(data, { alone: true })).rejects.toBeInstanceOf(FolderInUse)
  }, 15_000)

  it('refuses it too when it cannot create a file there', async () => {
    state.held = true
    state.noNewFile = true
    await expect(lockFolder(data, { alone: false })).rejects.toBeInstanceOf(FolderInUse)
  }, 15_000)

  it('locks a folder that can lock files', async () => {
    await expect(lockFolder(data, { alone: false })).resolves.toBeUndefined()
  })
})
