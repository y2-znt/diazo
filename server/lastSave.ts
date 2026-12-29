import { setTimeout as sleep } from 'node:timers/promises'
import type { Frame } from '../shared/types.ts'
import { verifyCanvasWrites } from './canvasDrain.ts'
import { sealWrites } from './db/writeLog.ts'

/** What a stop gives our own Postgres to come back and take what it refused. */
export const LAST_SAVE_MS = 5_000

/** The verified drain of a normal stop: nothing new may be written, every
 *  write is checked, and our own Postgres gets LAST_SAVE_MS to come back and
 *  take what it refused. A write that still did not land is logged, naming
 *  its table, before the process leaves. */
export async function finishCanvasWrites(
  ownPostgres: boolean,
  getFrame?: (id: string) => Frame | undefined,
): Promise<void> {
  sealWrites()
  const deadline = Date.now() + LAST_SAVE_MS
  let result = await verifyCanvasWrites(getFrame)
  while (!result.ok && ownPostgres && Date.now() < deadline) {
    await sleep(100)
    result = await verifyCanvasWrites(getFrame)
  }
  if (result.ok) return
  for (const failed of result.failed) {
    console.error(`[db] write did not land on stop (${failed.table}): ${failed.error}`)
  }
}
