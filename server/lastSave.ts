import { setTimeout as sleep } from 'node:timers/promises'
import type { Frame } from '../shared/types.ts'
import { loggable, WriteLost } from './db/failure.ts'
import * as persist from './db/persist.ts'
import * as runFrames from './runFrames.ts'
import * as runs from './runs.ts'

/** What a stop gives our own Postgres to come back and take what it refused. */
export const LAST_SAVE_MS = 5_000

/** The signal that stops this process may have reached the Postgres it started,
 *  as systemd does. It then ends, starts again (embeddedPostgres.ts), and is
 *  asked again for what it refused in between. Needs `followAll`. */
export async function saveAgain(getFrame: (id: string) => Frame | undefined): Promise<void> {
  const deadline = Date.now() + LAST_SAVE_MS
  for (;;) {
    const ids = runs.heldRunIds()
    const results = [
      ...(await Promise.allSettled([persist.allLanded(getFrame), ...ids.map(runs.landed)])),
      ...(await Promise.allSettled([runFrames.landed(ids)])),
    ]
    const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []))
    const passing = errors.find((error) => !(error instanceof WriteLost))
    if (!passing) {
      for (const error of errors) console.error('[db] a write was lost during the stop', loggable(error))
      return
    }
    if (Date.now() > deadline) throw passing
    await sleep(100)
  }
}
