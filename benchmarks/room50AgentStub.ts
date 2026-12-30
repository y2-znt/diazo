/*
 * Local test model for the real agent edits of the 50-person room measure
 * (DIA-60-10 volet B, with benchmarks/room50.ts --agent-runs). It speaks the
 * Chat Completions and Messages API like tests/stubModel.ts and edits one
 * frame through the runner's own tools (edit_frame_html, DIA-60-9).
 *
 * A queued run's first turn waits until its gate file exists in --gate-dir:
 * the bench writes <marker> when the recording phase reaches that run.
 * Start it before the Diazo instance; no external call is made.
 */
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { StubModel } from '../tests/stubModel.ts'

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    'gate-dir': { type: 'string' },
  },
})
const port = Number(values.port ?? 0)
const gateDir = values['gate-dir'] ?? ''
if (!port || !gateDir) {
  console.error('usage: room50AgentStub.ts --port <port> --gate-dir <dir>')
  process.exit(2)
}
mkdirSync(gateDir, { recursive: true })

const stub = await StubModel.start(port)
const origin = (stub as unknown as { origin: string }).origin
stub.says(async (turn) => {
  const match = /ROOM50_AGENT marker=([A-Za-z0-9_-]+) frame=([A-Za-z0-9_-]+)/.exec(turn.kickoff)
  if (!match) return { text: 'Nothing to do.' }
  const marker = match[1]!
  const frameId = match[2]!
  if (turn.since.length === 0) {
    const gate = path.join(gateDir, marker)
    for (let i = 0; i < 2400 && !existsSync(gate); i++) await sleep(50)
    return {
      calls: [
        { name: 'edit_frame_html', args: { frame_id: frameId, find: '</main>', replace: `<!--${marker}--></main>` } },
      ],
    }
  }
  const last = turn.since.at(-1) ?? ''
  if (last.includes('applied')) return { text: 'Done.' }
  return { text: `Could not apply the edit: ${last.slice(0, 200)}` }
})
console.log(`room50 agent stub on ${origin} gate-dir=${gateDir}`)
