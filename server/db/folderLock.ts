/*
 * One Diazo at a time on a data folder. The system holds the lock, for as long
 * as this process lives, and containers that share the folder see it. SQLite is
 * here only for that: Node has no file lock of its own.
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'

/** A Diazo that is stopping still has it for a moment. */
const WAIT_MS = 5_000
const SQLITE_BUSY = 5

export class FolderInUse extends Error {}

/** Referenced for good: closing it lets the lock go, and so does opening and
 *  closing the file again anywhere in this process. */
let held: DatabaseSync | undefined

/** `alone` refuses every other Diazo. Without it, only one that is alone. */
export async function lockFolder(data: string, { alone }: { alone: boolean }): Promise<void> {
  if (held) return
  const { DatabaseSync } = await import('node:sqlite')
  mkdirSync(data, { recursive: true })
  const lock = new DatabaseSync(path.join(data, 'diazo.lock'))
  if (!alone) lock.exec('begin')
  const deadline = Date.now() + WAIT_MS
  for (;;) {
    try {
      lock.exec(alone ? 'begin exclusive' : 'select 1 from sqlite_master')
      held = lock
      return
    } catch (error) {
      const busy = (error as { errcode?: number }).errcode === SQLITE_BUSY
      if (busy && Date.now() < deadline) {
        await sleep(100)
        continue
      }
      lock.close()
      throw busy ? new FolderInUse(`another Diazo is using ${data}`) : error
    }
  }
}
