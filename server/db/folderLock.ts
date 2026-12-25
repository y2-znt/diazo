/*
 * One Diazo at a time on a data folder. The system holds the lock, for as long
 * as this process lives, and containers that share the folder see it. SQLite is
 * here only for that: Node has no file lock of its own.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'

/** A Diazo that is stopping still has it for a moment. */
const WAIT_MS = 5_000
const SQLITE_BUSY = 5

export class FolderInUse extends Error {}

/** The folder cannot hold a lock: some network disks answer every file lock
 *  with ENOLCK, which SQLite reports as busy like another Diazo would. */
export class FolderNotLockable extends Error {}

const busy = (error: unknown) => (error as { errcode?: number }).errcode === SQLITE_BUSY

/** Referenced for good: closing it lets the lock go, and so does opening and
 *  closing the file again anywhere in this process. */
let held: DatabaseSync | undefined

/** `alone` refuses every other Diazo. Without it, only one that is alone. */
export async function lockFolder(data: string, { alone }: { alone: boolean }): Promise<void> {
  if (held) return
  const { DatabaseSync } = await import('node:sqlite')
  mkdirSync(data, { recursive: true })
  const lock = new DatabaseSync(path.join(data, 'diazo.lock'))
  try {
    const deadline = Date.now() + WAIT_MS
    let begun = alone
    let probed = false
    for (;;) {
      try {
        if (!begun) {
          lock.exec('begin')
          begun = true
        }
        lock.exec(alone ? 'begin exclusive' : 'select 1 from sqlite_master')
        held = lock
        return
      } catch (error) {
        if (!busy(error)) throw error
        if (!probed) {
          probed = true
          if (refusesLocks(data, DatabaseSync)) throw new FolderNotLockable(`this folder cannot lock files: ${data}`)
        }
        if (Date.now() < deadline) {
          await sleep(100)
          continue
        }
        throw new FolderInUse(`another Diazo is using ${data}`)
      }
    }
  } catch (error) {
    lock.close()
    throw error
  }
}

/** Whether even a file nobody else knows is "busy". Any other error (a full
 *  disk, no right to write) says nothing about locks. */
function refusesLocks(data: string, DatabaseSync: typeof import('node:sqlite').DatabaseSync): boolean {
  const file = path.join(data, `.diazo-probe-${process.pid}-${randomBytes(4).toString('hex')}`)
  let probe: DatabaseSync | undefined
  try {
    probe = new DatabaseSync(file)
    probe.exec('begin exclusive')
    return false
  } catch (error) {
    return busy(error)
  } finally {
    try {
      probe?.close()
    } finally {
      rmSync(file, { force: true })
    }
  }
}
