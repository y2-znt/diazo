import { pickModel } from './agentModel.ts'
import { runLoop } from './agentLoop.ts'
import { loggable } from './db/failure.ts'
import { JobClient } from './jobClient.ts'
import type { OpenAnswer } from './jobContract.ts'
import type { Runner, RunExecutor } from './runner.ts'
import type { LeaseRow } from './runQueue.ts'

/**
 * What a worker does with a run it claimed (docs/runs.md, Modes): open it on
 * the web process, run the model loop here, and hand the lease back. The web
 * process holds the canvas and settles the work; the worker never writes a
 * run, only its lease and its access to it.
 */

/** A run that was not opened is left alone this long, twice as long each time
 *  it happens again, up to the most. */
const NOT_OPENED_MS = 5_000
const NOT_OPENED_MAX_MS = 60_000
const leftAloneFor = (times: number) => Math.min(NOT_OPENED_MAX_MS, NOT_OPENED_MS * 2 ** Math.min(times - 1, 10))
/** A run whose loop broke is left alone for this long. */
const AFTER_ERROR_MS = 30_000
/** Runs counted at most: one that never opens may also have left the queue. */
const COUNTED_RUNS = 1_000

type OpenedJob = Extract<OpenAnswer, { status: 'job' }>

interface Working {
  client: JobClient
  /** it went past its wall clock */
  timedOut: boolean
}

export interface WorkerOptions {
  /** the web process, as this one reaches it */
  webUrl: string
  /** the wall clock of a run, said when one goes past it */
  timeoutMs: number
}

export function workerExecutor({ webUrl, timeoutMs }: WorkerOptions): RunExecutor {
  const working = new Map<string, Working>()
  /** how many times in a row a run was not opened */
  const notOpened = new Map<string, number>()
  /** how many times in a row the web process gave no answer of its own */
  let unanswered = 0

  /** The web process's answer to `open`. None when this worker may not ask any
   *  more, or when something in between refused it. */
  const ask = async (runId: string, client: JobClient, runner: Runner): Promise<OpenAnswer | undefined> => {
    try {
      const answer = await client.open()
      unanswered = 0
      return answer
    } catch (err) {
      /* a person stopped it, or its lease is gone */
      if (client.over() && !client.refused) return undefined
      console.error(
        `[worker] could not open run ${runId}:`,
        client.refused ? `refused with ${client.refused}` : loggable(err),
      )
      /* what stands in its way stands before the other runs too */
      runner.rest(leftAloneFor(++unanswered))
      return { status: 'gone' }
    }
  }

  /** Open a run: its job, or how long to leave it alone. */
  const open = async (runId: string, client: JobClient, runner: Runner): Promise<OpenedJob | number> => {
    const answer = await ask(runId, client, runner)
    if (!answer) return 0
    if (answer.status === 'gone') {
      if (notOpened.size >= COUNTED_RUNS) notOpened.clear()
      const times = (notOpened.get(runId) ?? 0) + 1
      notOpened.set(runId, times)
      return leftAloneFor(times)
    }
    notOpened.delete(runId)
    if (answer.status === 'job') return answer
    return answer.status === 'wait' ? answer.retryMs : 0
  }

  const work = async ({ id }: LeaseRow, runner: Runner): Promise<number> => {
    const client = await JobClient.access(webUrl, id, runner.owner)
    const entry: Working = { client, timedOut: false }
    working.set(id, entry)
    let opened: OpenedJob | number = 0
    try {
      opened = await open(id, client, runner)
      if (typeof opened !== 'number') await loop(opened, client)
    } catch (err) {
      /* a run that was dropped has nothing to report */
      if (!client.over()) throw err
    } finally {
      try {
        if (entry.timedOut) await client.end({ end: 'timeout', afterMs: timeoutMs })
      } finally {
        client.drop()
        working.delete(id)
        if (typeof opened === 'number') await client.discard()
      }
    }
    return typeof opened === 'number' ? opened : 0
  }

  return {
    kinds: ['task', 'chat', 'duel', 'automation', 'review'],
    async execute({ run }, runner) {
      if (!run) return
      let waitMs = 0
      try {
        waitMs = await work(run, runner)
      } catch (err) {
        waitMs = AFTER_ERROR_MS
        throw err
      } finally {
        await runner.handBack(run.id, waitMs ? Date.now() + waitMs : 0)
      }
    },
    timeOut(runId) {
      const entry = working.get(runId)
      if (!entry) return
      entry.timedOut = true
      entry.client.stop()
    },
    stop(runId) {
      const entry = working.get(runId)
      entry?.client.drop()
      return entry !== undefined
    },
    lost: (runId) => working.get(runId)?.client.drop(),
    /* only the web process can put work back in the queue (`leaveExpired`) */
    resume: () => false,
    fail: () => {},
  }
}

async function loop({ job, model }: OpenedJob, client: JobClient): Promise<void> {
  /* the credentials are read here, from the database: they are no part of the job */
  const picked = await pickModel(model.payerId, model.pick, () => client.refreshChatgpt())
  if (picked && !picked.runHarness) return runLoop(job, picked, client)
  /* the account went away between the web process's look and this one */
  const message = 'The model connection of this run is not available any more.'
  await client.settle({ end: 'crashed', turns: 0, summary: '', error: { kind: 'other', message } })
}
