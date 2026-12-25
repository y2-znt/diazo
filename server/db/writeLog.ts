import { AsyncLocalStorage } from 'node:async_hooks'
import { QueryPromise } from 'drizzle-orm'
import { env } from '../env.ts'
import { loggable, refusal, WriteLost } from './failure.ts'

/**
 * The writes the live path does not wait for (server/db/persist.ts).
 *
 * One that fails is logged, and what it said is lost: memory stays right, and
 * the next write of the same row brings the database up to date. That is not
 * enough for a run a worker executes (server/jobHost.ts), which is told that
 * its work is stored. So the writes asked for by a job's requests are followed:
 * `landed` makes the refused ones again, and throws while they are refused.
 * So are all of them once the process stops: no next write will come. Those
 * refused just before count too: the signal may have reached Postgres first.
 */

interface Write {
  /** the followed job whose request asked for it */
  job?: string
  /** the same write, once more; none when it cannot be repeated */
  again?: () => Promise<unknown>
  /** resolves once the database took it or refused it */
  done: Promise<void>
  settled: boolean
  /** why the job does not have it yet: a `WriteLost` is for good */
  refused?: { error: unknown }
  /** refused with no job to tell, and kept until then in case the process stops */
  recent?: { error: unknown; until: number }
}

/** How long before the signal a refusal can be due to the same stop. */
export const RECENT_MS = 5_000

/** the writes since the oldest one still under way, or refused to a job */
const writes: Write[] = []
const followed = new Set<string>()
const asking = new AsyncLocalStorage<string>()
let mending: Promise<void> | undefined
let stopping = false

const isRecent = ({ recent }: Write) => recent !== undefined && Date.now() < recent.until

function prune() {
  if (mending) return
  while (writes[0]?.settled && !writes[0].refused && !isRecent(writes[0])) writes.shift()
}

/** the last write of each queue */
const queues = new Map<string, Promise<void>>()

/** A write that takes longer lets the next ones go: its connection may be dead,
 *  and they must not wait for it for ever. */
export const WRITE_TURN_MS = 10_000

const turn = (write: Promise<unknown>) =>
  new Promise<void>((over) => {
    const timer = setTimeout(over, WRITE_TURN_MS)
    const end = () => {
      clearTimeout(timer)
      over()
    }
    write.then(end, end)
  })

/** Do this write once the ones asked for before it, under the same name, are
 *  over. With DATABASE_URL there are several connections, and two queries sent
 *  one after the other can cross; the other databases have a single one. */
export function inOrder<T>(name: string, write: () => Promise<T>): Promise<T> {
  const run = async () => write()
  if (!env.DATABASE_URL) return run()
  const prior = queues.get(name)
  const done = prior ? prior.then(run) : run()
  const over = prior ? prior.then(() => turn(done)) : turn(done)
  queues.set(name, over)
  void over.then(() => {
    if (queues.get(name) === over) queues.delete(name)
  })
  return done
}

/** Settles once every write asked for so far, or those of one queue, are over or
 *  have had their turn. */
export async function ordered(name?: string): Promise<void> {
  await (name === undefined ? Promise.all(queues.values()) : queues.get(name))
}

/** Let a write go on by itself. `again` repeats it, for one that is more than
 *  a single query; it must leave the same rows however often it runs. */
export function swallow(query: Promise<unknown>, again?: () => Promise<unknown>) {
  const asked = asking.getStore()
  const job = asked !== undefined && followed.has(asked) ? asked : undefined
  const repeat = again ?? (query instanceof QueryPromise ? () => query.execute() as Promise<unknown> : undefined)
  const write: Write = {
    ...(job ? { job } : {}),
    ...(repeat ? { again: repeat } : {}),
    settled: false,
    done: query
      .then(
        () => {},
        (error: unknown) => {
          console.error('[db] write failed', loggable(error))
          const reason = repeat ? refusal(error) : new WriteLost(error)
          if (stopping || (job && followed.has(job))) write.refused = { error: reason }
          else if (!(reason instanceof WriteLost)) write.recent = { error: reason, until: Date.now() + RECENT_MS }
        },
      )
      .then(() => {
        write.settled = true
        prune()
      }),
  }
  writes.push(write)
}

/** `inOrder`, for a write whose caller waits and is told if it fails. It is only
 *  made again after an older one that is, which would otherwise undo it. */
export function waitedFor<T>(name: string, write: () => Promise<T>, again: () => Promise<unknown> = write): Promise<T> {
  const query = inOrder(name, write)
  const kept: Write = {
    again,
    settled: false,
    done: query
      .then(
        () => {},
        () => {
          delete kept.again
        },
      )
      .then(() => {
        kept.settled = true
        prune()
      }),
  }
  writes.push(kept)
  return query
}

/** From now on, `landed` answers for the writes this job asks for. */
export function follow(job: string) {
  followed.add(job)
}

/** From now on, `allLanded` answers for every write, those under way and those
 *  refused a moment ago included. */
export function followAll() {
  stopping = true
  for (const write of writes) if (write.recent && isRecent(write)) write.refused ??= { error: write.recent.error }
}

/** Nobody waits for this job's writes any more: the refused ones are given up. */
export function unfollow(job: string) {
  followed.delete(job)
  giveUp(writes.filter((write) => write.job === job))
}

function giveUp(given: readonly Write[]) {
  for (const write of given) delete write.refused
  prune()
}

/** Do some work as a job: what it writes is that job's. */
export const asJob = <T>(job: string, work: () => T): T => asking.run(job, work)

/** The refused writes are made again, and with them everything written since,
 *  in order: whoever wrote a row last still has the last word on it. */
async function mend(): Promise<void> {
  for (let i = writes.findIndex((write) => write.refused); i >= 0 && i < writes.length; i++) {
    const write = writes[i]!
    await write.done
    if (!write.again) continue
    try {
      await write.again()
      delete write.refused
      delete write.recent
    } catch (err) {
      const error = refusal(err)
      if (!(error instanceof WriteLost)) throw error
      if (write.refused) write.refused = { error }
    }
  }
}

/** Everything this job asked for is in the database. Throws when it is not, and
 *  may then be called again. A `WriteLost` is said once: that write is given up. */
export const landed = (job: string): Promise<void> => land(writes.filter((write) => write.job === job))

/** The same for every write since `followAll`. */
export const allLanded = (): Promise<void> => land([...writes])

async function land(mine: readonly Write[]): Promise<void> {
  await Promise.all(mine.map((write) => write.done))
  if (!mine.some((write) => write.refused)) return
  mending ??= mend().finally(() => {
    mending = undefined
    prune()
  })
  await mending
  const left = mine.flatMap((write) => write.refused ?? [])
  const passing = left.find(({ error }) => !(error instanceof WriteLost))
  if (passing) throw passing.error
  giveUp(mine)
  if (left[0]) throw left[0].error
}
