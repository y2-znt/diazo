import { workerExecutor } from './agentWorker.ts'
import { initDb } from './db/index.ts'
import { env } from './env.ts'
import { followControl, openChannel } from './runBridge.ts'
import { Runner, runnerName } from './runner.ts'

/**
 * `bun run worker`: executes the Diazo Agent's runs when the web process is
 * started with DOOP_AGENT_RUNNER=separate (docs/runs.md, Modes). It claims
 * them from the queue in Postgres, runs the model loop here, and calls the web
 * process for what touches the canvas (server/agentWorker.ts). Start as many
 * as the work needs: a run is only ever one worker's.
 */

if (!env.DATABASE_URL) {
  console.error('[worker] separate mode needs DATABASE_URL: an embedded PGlite cannot be shared by two processes.')
  process.exit(1)
}
if (env.DOOP_AGENT_RUNNER !== 'separate') {
  console.error('[worker] DOOP_AGENT_RUNNER is not `separate`: the web process runs the agent itself.')
  process.exit(1)
}
if (env.CANVAS_OWNER === 'rust') {
  console.error(
    '[worker] DOOP_AGENT_RUNNER=separate is not supported with CANVAS_OWNER=rust yet: keep DOOP_AGENT_RUNNER=inline.',
  )
  process.exit(1)
}

const webUrl = env.DOOP_WEB_URL ?? `http://127.0.0.1:${env.PORT}`
await initDb({ migrate: false })
const runner = new Runner({
  executor: workerExecutor({ webUrl, timeoutMs: env.DOOP_RUN_TIMEOUT_MS }),
  owner: runnerName('worker'),
  claim: true,
  leaveExpired: true,
  onePerCanvas: true,
  cap: env.DOOP_RUNNER_CONCURRENCY,
  timeoutMs: env.DOOP_RUN_TIMEOUT_MS,
  graceMs: env.DOOP_RUNNER_GRACE_MS,
  maxResumes: env.DOOP_RUN_MAX_RESUMES,
  leaseMs: env.DOOP_RUNNER_LEASE_MS,
})
const channel = await openChannel(() => void runner.poke())
await followControl(channel, runner)
runner.start()
console.log(`[worker] up: ${runner.owner}, ${runner.cap} slot(s), web process at ${webUrl}`)

/* one stray rejection must not take down the other runs held here */
process.on('unhandledRejection', (reason) => console.error('[unhandled-rejection]', reason))

/* a run still going after the grace gives its lease back: the web process puts
   it in the queue again, and the next worker takes it */
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    setTimeout(() => process.exit(0), env.DOOP_RUNNER_GRACE_MS + 5_000).unref()
    runner
      .drain()
      .then(() => channel.close())
      .catch((err: unknown) => console.error('[worker] shutdown failed', err))
      .finally(() => process.exit(0))
  })
}
