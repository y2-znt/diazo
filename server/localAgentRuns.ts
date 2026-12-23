import { randomBytes, randomUUID } from 'node:crypto'
import type Anthropic from '@anthropic-ai/sdk'
import type { ClaudeCatalogModel, LocalAgentJob, LocalAgentResult } from '../shared/localAgent.ts'
import type { AcpAgent, AcpCatalogModel } from '../shared/acpAgent.ts'

/** Which desktop agent a run goes to: the Claude Plan, or an ACP agent. */
export type LocalAgentKind = 'claude' | AcpAgent

/** What one run is started with on the desktop. */
export interface LocalRunSettings {
  agent?: LocalAgentKind
  model: string
  effort?: LocalAgentJob['effort']
}

export interface LocalHarnessRequest {
  canvasId: string
  prompt: string
  system: string
  tools: Anthropic.Tool[]
  maxTurns: number
  /** Stops this canvas run without canceling other work for the account. */
  isCanceled?: () => boolean
  /** fires when the run's work is stopped, so the run ends now rather than
   *  on the next expiry sweep */
  signal?: AbortSignal
  execute: (block: Anthropic.ToolUseBlockParam) => Promise<Anthropic.ToolResultBlockParam>
}

interface Run {
  userId: string
  agent: LocalAgentKind
  deviceId?: string
  job: LocalAgentJob
  request: LocalHarnessRequest
  lastSeen: number
  startedAt: number
  closing: boolean
  tail: Promise<unknown>
  resolve: (result: LocalAgentResult) => void
}

/** The models each desktop agent's CLI lists, as the page reports them. */
export interface LocalCatalogs {
  claude: ClaudeCatalogModel[]
  devin: AcpCatalogModel[]
  grok: AcpCatalogModel[]
}

/** A list outlives the desktop that gave it: the menu still reads while the
 *  computer sleeps, and its next poll brings the list up to date. */
const CATALOG_TTL_MS = 7 * 24 * 60 * 60_000

/** Devices poll per agent, so a desktop running Devin is not the one
 *  holding the Claude Plan by accident. */
const deviceKey = (userId: string, agent: LocalAgentKind) => (agent === 'claude' ? userId : `${agent}:${userId}`)

/** A single server process owns each live canvas sweep, as with resident.ts.
 * Tokens expire with the run. No CLI credentials pass through this relay. */
export class LocalAgentRuns {
  private runs = new Map<string, Run>()
  /** `heard`: it sent its list, or polled again after it was asked for one */
  private devices = new Map<string, { id: string; at: number; heard: boolean }>()
  /** what each desktop's CLI lists, as it last reported it */
  private catalogs = new Map<string, { deviceId: string; models: LocalCatalogs[LocalAgentKind]; at: number }>()

  private seen(userId: string, now: number, agent: LocalAgentKind) {
    return now - (this.devices.get(deviceKey(userId, agent))?.at ?? 0) < 30_000
  }

  /** Whether work can be sent to the desktop now. Devin has an id per model and
   *  effort, which its list alone gives: until that is in, one poll after this
   *  process started, its work waits as it does for a desktop that is away. */
  online(userId: string, now = Date.now(), agent: LocalAgentKind = 'claude') {
    if (!this.seen(userId, now, agent)) return false
    return agent !== 'devin' || !!this.devices.get(deviceKey(userId, agent))?.heard
  }

  /** What the desktop's CLI listed last: empty when it answered nothing,
   *  undefined when no desktop has said (none seen, or an app that never asks). */
  catalog<A extends LocalAgentKind>(userId: string, agent: A): LocalCatalogs[A] | undefined {
    return this.catalogs.get(deviceKey(userId, agent))?.models as LocalCatalogs[A] | undefined
  }

  /** Whether this device has a list to send: it runs the person's work now and
   *  the server holds none of its own (a restart, another computer's). */
  wantsCatalog(userId: string, deviceId: string, agent: LocalAgentKind = 'claude'): boolean {
    const key = deviceKey(userId, agent)
    return this.devices.get(key)?.id === deviceId && this.catalogs.get(key)?.deviceId !== deviceId
  }

  poll<A extends LocalAgentKind = 'claude'>(
    userId: string,
    deviceId: string,
    now = Date.now(),
    agent: A = 'claude' as A,
    catalog?: LocalCatalogs[A],
  ): LocalAgentJob | null {
    const key = deviceKey(userId, agent)
    const device = this.devices.get(key)
    if (device && device.id !== deviceId && this.seen(userId, now, agent)) return null
    const held = this.catalogs.get(key)
    const heard = !!catalog || held?.deviceId === deviceId || device?.id === deviceId
    this.devices.set(key, { id: deviceId, at: now, heard })
    if (catalog) this.catalogs.set(key, { deviceId, models: catalog, at: now })
    else if (held?.deviceId === deviceId) held.at = now
    const run = [...this.runs.values()].find(
      (r) => r.userId === userId && r.agent === agent && !r.closing && !r.request.isCanceled?.(),
    )
    if (!run || (run.deviceId && run.deviceId !== deviceId)) return null
    run.deviceId = deviceId
    run.lastSeen = now
    return run.job
  }

  start(
    userId: string,
    { agent = 'claude', model, effort }: LocalRunSettings,
    request: LocalHarnessRequest,
  ): Promise<LocalAgentResult> {
    const id = randomUUID()
    return new Promise((resolve) => {
      const run: Run = {
        userId,
        agent,
        request,
        resolve,
        lastSeen: Date.now(),
        startedAt: Date.now(),
        closing: false,
        tail: Promise.resolve(),
        job: {
          id,
          token: randomBytes(32).toString('hex'),
          model,
          ...(effort ? { effort } : {}),
          prompt: request.prompt,
          system: request.system,
          maxTurns: request.maxTurns,
          /* absent for the Plan, so a shell from before ACP reads it unchanged */
          ...(agent !== 'claude' ? { agent, tools: request.tools.map((tool) => tool.name) } : {}),
        },
      }
      this.runs.set(id, run)
      request.signal?.addEventListener('abort', () => void this.close(run, { success: false, text: 'Task stopped.' }), {
        once: true,
      })
    })
  }

  authorized(id: string, token: string): Run | undefined {
    const run = this.runs.get(id)
    return run && !run.closing && !run.request.isCanceled?.() && run.deviceId && token === run.job.token
      ? run
      : undefined
  }

  async execute(id: string, token: string, name: string, input: Record<string, unknown>) {
    const run = this.authorized(id, token)
    if (!run || !run.request.tools.some((tool) => tool.name === name)) throw new Error('Run or tool unavailable')
    const result = run.tail.then(() => {
      if (run.closing || run.request.isCanceled?.()) throw new Error('Run ended')
      return run.request.execute({ type: 'tool_use', id: randomUUID(), name, input })
    })
    run.tail = result.catch(() => {})
    return result
  }

  async finish(id: string, userId: string, deviceId: string, result: LocalAgentResult) {
    const run = this.runs.get(id)
    if (!run || run.userId !== userId || run.deviceId !== deviceId || run.closing) return false
    await this.close(run, shellResult(result))
    return true
  }

  private async close(run: Run, result: LocalAgentResult) {
    if (run.closing) return
    run.closing = true
    await run.tail
    this.runs.delete(run.job.id)
    run.resolve(result)
  }

  async cancel(userId: string, agent: LocalAgentKind = 'claude') {
    this.devices.delete(deviceKey(userId, agent))
    this.catalogs.delete(deviceKey(userId, agent))
    const name = agent === 'claude' ? 'Claude' : agent === 'devin' ? 'Devin' : 'Grok'
    await Promise.all(
      [...this.runs.values()]
        .filter((r) => r.userId === userId && r.agent === agent && !r.closing)
        .map((r) => this.close(r, { success: false, text: `Local ${name} run stopped.` })),
    )
  }

  async expire(now = Date.now()) {
    await Promise.all(
      [...this.runs.values()]
        .filter(
          (r) =>
            !r.closing &&
            (r.request.isCanceled?.() ||
              (r.deviceId ? now - r.lastSeen > 45_000 : !this.seen(r.userId, now, r.agent)) ||
              now - r.startedAt > 30 * 60_000),
        )
        .map((r) =>
          this.close(r, {
            success: false,
            text: r.request.isCanceled?.()
              ? 'Task stopped.'
              : 'Desktop disconnected or local run timed out. Retry the task.',
          }),
        ),
    )
    for (const [key, device] of this.devices) if (now - device.at > 60_000) this.devices.delete(key)
    for (const [key, held] of this.catalogs) if (now - held.at > CATALOG_TTL_MS) this.catalogs.delete(key)
  }
}

/** A desktop shell from before the short model names refuses them with a bare
 *  "Invalid model"; say what the person can do about it. */
function shellResult(result: LocalAgentResult): LocalAgentResult {
  if (result.success || !/^invalid model$/i.test(result.text.trim())) return result
  return {
    success: false,
    text: 'The Diazo desktop app on this device is too old for that model. Update it, or type an exact model id in Settings.',
  }
}

export const localAgentRuns = new LocalAgentRuns()
const cleanup = setInterval(() => {
  void localAgentRuns.expire()
}, 5_000)
cleanup.unref()
