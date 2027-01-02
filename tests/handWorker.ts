import { createHash, randomBytes } from 'node:crypto'
import { expect } from 'vitest'
import { until } from './harness.ts'
import type { SeparateRig } from './workerRig.ts'
import type { Run } from '../shared/runs.ts'

/**
 * A worker as another language would write one (docs/runs.md, Modes): SQL for
 * the lease and the access, JSON over HTTP for the rest, nothing of server/.
 * No model runs: the test is the loop.
 */

export interface Reply<T> {
  status: number
  body: T
}
export interface Opened {
  status: 'job' | 'wait' | 'kept' | 'gone'
  job: { kind: string; system: { text: string }[]; prompt: unknown; tools: { name: string }[]; maxTurns: number }
  model: { payerId?: string }
}
export interface ToolReply {
  result: { content: { type: string; text: string }[]; isError?: boolean; _meta?: Record<string, unknown> }
  error?: { message: string }
}

type WorkerRig = Pick<SeparateRig, 'pg' | 'web'>

/** A worker of twenty lines. */
export class HandWorker {
  private constructor(
    private readonly rig: WorkerRig,
    readonly run: Run,
    readonly jobId: string,
    readonly token: string,
  ) {}

  static readonly owner = 'runner:by-hand'

  /** Lease the run, then write the hash of a token of our own beside it. */
  static async take(rig: WorkerRig, run: Run): Promise<HandWorker> {
    const taken = await until(async () => {
      const at = Date.now()
      const rows = await rig.pg.query<{ id: string }>(
        `update runs set lease_owner = $1, lease_until = $2
           where id = $3 and state = 'queued' and lease_until <= $4 returning id`,
        [HandWorker.owner, at + 60_000, run.id, at],
      )
      return rows.length ? rows : undefined
    }, 'the run to be free')
    expect(taken).toHaveLength(1)
    const jobId = randomBytes(8).toString('hex')
    const token = randomBytes(32).toString('base64url')
    await rig.pg.query(
      'insert into agent_jobs (id, run_id, owner, token_hash, created_at) values ($1, $2, $3, $4, $5)',
      [jobId, run.id, HandWorker.owner, createHash('sha256').update(token).digest('hex'), Date.now()],
    )
    return new HandWorker(rig, run, jobId, token)
  }

  async post<T>(verb: string, body: unknown = {}, token = this.token): Promise<Reply<T>> {
    const res = await fetch(`${this.rig.web.base}/agent-jobs/${this.jobId}/${verb}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as T }
  }

  async open(): Promise<Opened> {
    const { status, body } = await this.post<Opened>('open')
    expect(status).toBe(200)
    return body
  }

  /** The access, as the database has it. */
  async row(): Promise<{ state: unknown; ended_at: number | null } | undefined> {
    const [row] = await this.rig.pg.query<{ state: unknown; ended_at: number | null }>(
      'select state, ended_at from agent_jobs where id = $1',
      [this.jobId],
    )
    return row
  }

  call(id: string, { name, args }: { name: string; args: unknown }): Promise<Reply<ToolReply>> {
    const params = { name, arguments: args, _meta: { 'doop/call': id } }
    return this.post('mcp', { jsonrpc: '2.0', id, method: 'tools/call', params })
  }

  finish(summary: string) {
    return this.post('settle', { end: 'finished', turns: 1, summary })
  }
}
