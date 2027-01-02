import { loggable } from './db/failure.ts'
import { queueDeps } from './runQueue.ts'
import { requestStop, requestWake, type Channel } from './runBridge.ts'
import { controlWorkersInRust, rustOwnsJobs } from './rustOwned.ts'
import * as runs from './runs.ts'

/**
 * The web process's line to its workers in separate mode (docs/runs.md,
 * Modes): there is work, this run is over. Both only save time. A worker looks
 * at the queue by itself every few seconds, and every request it makes for a
 * run that is over is refused. With Rust owning the job host, Rust sends the
 * notification over Postgres.
 */

let channel: Channel | undefined

export function linkWorkers(to: Channel | undefined) {
  channel = to
}

const report = (err: unknown) => console.error('[worker-link] could not reach the workers', loggable(err))

/** A canvas has work waiting, also for a worker that was told to leave it. */
export async function callWorkers(canvasId: string): Promise<void> {
  if (!channel && !rustOwnsJobs()) return
  try {
    const waiting = runs.openRuns(canvasId).filter((run) => run.state === 'queued')
    /* asked for every canvas of a person whose desktop app comes online */
    if (!waiting.length) return
    await Promise.all(waiting.map((run) => runs.whenWritten(run.id)))
    await queueDeps.offerAgain(canvasId)
    if (rustOwnsJobs()) await controlWorkersInRust({ type: 'wake' })
    else await requestWake(channel!)
  } catch (err) {
    report(err)
  }
}

/** Tell the workers there is work waiting now. */
export async function wakeWorkers(): Promise<void> {
  if (rustOwnsJobs()) return controlWorkersInRust({ type: 'wake' })
  if (channel) await requestWake(channel)
}

/** A run ended here while a worker held it. */
export function dismissWorker(runId: string) {
  if (rustOwnsJobs()) {
    controlWorkersInRust({ type: 'stop', runId, by: '' }).catch(report)
    return
  }
  if (channel) requestStop(channel, runId, '').catch(report)
}
