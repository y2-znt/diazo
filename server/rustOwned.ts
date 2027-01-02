/*
 * ADR 0019: the tables Rust owns once it stands in front of Node with
 * Postgres. Node still answers their routes when Rust hands a request over or
 * when Rust is off; it answers 503 while it holds the public port itself,
 * Rust being away.
 */
import { APIError } from 'better-auth/api'
import { versionsSecret } from './canvasVersions.ts'
import { databaseUrl } from './db/index.ts'
import { env } from './env.ts'
import { rustIsInFront, rustLeavesDatabase } from './rustFront.ts'

/** Settings Rust writes itself, in front and with Postgres: `agent_preferences`, `notification_prefs`,
 *  `local_agent_preferences`, `acp_agent_preferences`, `agent_defaults`, `agent_keys`, `model_accounts`. Node keeps
 *  them when Rust says it opens no database, an `sslmode` it does not know for instance. */
export function rustOwnsSettings(): boolean {
  return Boolean(env.RUST_SERVER_BIN) && Boolean(databaseUrl) && !rustLeavesDatabase()
}

/** Automations, read and written by Rust under the same rules as the settings.
 *  Node keeps the run engine, approval ticks and an internal call from Rust for
 *  the scheduled trigger and the cleanup after a delete. */
export function rustOwnsAutomations(): boolean {
  return Boolean(env.RUST_SERVER_BIN) && Boolean(databaseUrl) && !rustLeavesDatabase()
}

/** Node holds the public port while Rust owns the automation routes. */
export function automationsAway(): boolean {
  return rustOwnsAutomations() && !rustIsInFront()
}

/** Workspaces, their members and invites, written by Rust under the same rules as the settings. */
export function rustOwnsWorkspaces(): boolean {
  return Boolean(env.RUST_SERVER_BIN) && Boolean(databaseUrl) && !rustLeavesDatabase()
}

/** Node holds the public port while Rust owns this route: it must not answer it. */
export function rustAway(): boolean {
  return rustOwnsSettings() && !rustIsInFront()
}

/** Connections, written by Rust under the same rules as the settings: `integrations`, `linear_oauth_states` and `slack_oauth_states`. */
export function rustOwnsConnections(): boolean {
  return Boolean(env.RUST_SERVER_BIN) && Boolean(databaseUrl) && !rustLeavesDatabase()
}

/** Node holds the public port while Rust owns the connection writes. */
export function connectionsAway(): boolean {
  return rustOwnsConnections() && !rustIsInFront()
}

/** The worker accesses (`agent_jobs`, `/agent-jobs`), owned by Rust under the same rules. */
export function rustOwnsJobs(): boolean {
  return Boolean(env.RUST_SERVER_BIN) && Boolean(databaseUrl) && !rustLeavesDatabase()
}

/** Node holds the public port while Rust owns the worker job routes. */
export function jobsAway(): boolean {
  return rustOwnsJobs() && !rustIsInFront()
}

export interface AgentJobFields {
  state?: unknown
  lastCall?: unknown
  progress?: number
}

/** The writes of `agent_jobs` and the worker notifications go through Rust
 *  when it owns the job host. */
export async function writeAgentJobInRust(id: string, fields: AgentJobFields): Promise<void> {
  await askRustJson<void>('POST', `/internal/agent-jobs/${encodeURIComponent(id)}/write`, fields)
}

export async function closeAgentJobInRust(id: string, now: number): Promise<void> {
  await askRustJson<void>('POST', `/internal/agent-jobs/${encodeURIComponent(id)}/close`, { now })
}

export async function closeAgentRunJobsInRust(runId: string, exceptId: string | undefined, now: number): Promise<void> {
  await askRustJson<void>('POST', `/internal/agent-jobs/run/${encodeURIComponent(runId)}/close`, {
    now,
    ...(exceptId ? { except: exceptId } : {}),
  })
}

export async function closeEndedAgentJobsInRust(now: number): Promise<void> {
  await askRustJson<void>('POST', '/internal/agent-jobs/close-ended', { now })
}

export async function deleteAgentJobInRust(id: string): Promise<void> {
  await askRustJson<void>('POST', `/internal/agent-jobs/${encodeURIComponent(id)}/delete`)
}

export async function clearAgentJobsInRust(): Promise<void> {
  await askRustJson<void>('POST', '/internal/agent-jobs/clear')
}

export async function purgeAgentJobsInRust(before: number, createdBefore: number): Promise<void> {
  await askRustJson<void>('POST', '/internal/agent-jobs/purge', { before, createdBefore })
}

export async function controlWorkersInRust(
  message: { type: 'wake' } | { type: 'stop'; runId: string; by: string },
): Promise<void> {
  await askRustJson<void>('POST', '/internal/agent-jobs/control', message)
}

const canvasWriteTails = new Map<string, Promise<void>>()

function inCanvasOrder(canvasId: string, work: () => Promise<void>): Promise<void> {
  const previous = canvasWriteTails.get(canvasId) ?? Promise.resolve()
  const next = previous.then(work, work)
  canvasWriteTails.set(canvasId, next)
  void next.finally(() => {
    if (canvasWriteTails.get(canvasId) === next) canvasWriteTails.delete(canvasId)
  })
  return next
}

/** An activity line Node's own memory produced, written and broadcast by Rust. */
export function logCanvasActivityInRust(canvasId: string, item: unknown): Promise<void> {
  return inCanvasOrder(canvasId, () => askRustJson<void>('POST', '/internal/canvas-activity/log', { canvasId, item }))
}

/** A design decision Node's own memory produced, written by Rust; broadcast to the room when asked. */
export function writeCanvasDecisionInRust(canvasId: string, decision: unknown, broadcast: boolean): Promise<void> {
  return inCanvasOrder(canvasId, () =>
    askRustJson<void>('POST', '/internal/canvas-decisions/write', { canvasId, decision, broadcast }),
  )
}

type ModelAccountChange =
  | { op: 'save' | 'pick' | 'createCustom' | 'editCustom'; data: Record<string, unknown> }
  | { op: 'disconnect'; kind: string }
  | { op: 'refresh'; data: Record<string, unknown>; previous: string }

export class ModelAccountsUnavailable extends Error {
  constructor() {
    super('the server is not available, try again')
  }
}

export async function writeModelAccountInRust(userId: string, change: ModelAccountChange): Promise<boolean> {
  try {
    const { written } = await askRustJson<{ written: boolean }>(
      'POST',
      `/internal/model-accounts/${encodeURIComponent(userId)}`,
      change,
    )
    return written
  } catch {
    throw new ModelAccountsUnavailable()
  }
}

/** Node holds the public port while Rust owns the workspace routes. */
export function workspacesAway(): boolean {
  return rustOwnsWorkspaces() && !rustIsInFront()
}

/** `verifyAgentKey` asks Rust to note that a key was used; throws when Rust does not answer. */
export function noteAgentKeyUseInRust(keyId: string): Promise<void> {
  return askRust('POST', `/internal/agent-keys/${encodeURIComponent(keyId)}/used`)
}

/** A membership removed by Node itself (account deletion); throws when Rust does not answer. */
export async function removeWorkspaceMemberInRust(workspaceId: string, userId: string): Promise<boolean> {
  const said = await askRustJson<{ removed: boolean }>(
    'DELETE',
    `/internal/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
  )
  return said.removed
}

/** A member added by Node itself (the default workspace on signup). */
export async function addWorkspaceMemberInRust(
  workspaceId: string,
  userId: string,
  role: string,
  addedBy: string,
  addedAt: number,
): Promise<boolean> {
  const said = await askRustJson<{ inserted: boolean }>(
    'POST',
    `/internal/workspaces/${encodeURIComponent(workspaceId)}/members`,
    { userId, role, addedBy, addedAt },
  )
  return said.inserted
}

/** An invite accepted by Node itself (signup hooks). */
export async function acceptWorkspaceInviteInRust(
  workspaceId: string,
  inviteId: string,
  userId: string,
  role: string,
  invitedBy: string,
  addedAt: number,
): Promise<boolean> {
  const said = await askRustJson<{ inserted: boolean }>(
    'POST',
    `/internal/workspaces/${encodeURIComponent(workspaceId)}/invites/${encodeURIComponent(inviteId)}/accept`,
    { userId, role, invitedBy, addedAt },
  )
  return said.inserted
}

/** An invite left on file after its workspace is gone. */
export async function deleteWorkspaceInviteInRust(inviteId: string): Promise<void> {
  await askRustJson('DELETE', `/internal/workspace-invites/${encodeURIComponent(inviteId)}`)
}

/** A workspace mutation met by Node while it renews a session. */
export async function actWorkspaceInRust(
  method: string,
  path: string,
  userId: string,
  body: unknown,
): Promise<{ status: number; body: string }> {
  return askRustJson('POST', '/internal/workspaces/act', { method, path, userId, body })
}

/** The billing mirror Stripe sends, written by Rust when it owns the workspace row. */
export async function writeWorkspaceBillingInRust(
  workspaceId: string,
  patch: Record<string, unknown> & { updatedAt: number },
): Promise<void> {
  await askRustJson('POST', `/internal/workspaces/${encodeURIComponent(workspaceId)}/billing`, patch)
}

export async function setWorkspaceCustomerInRust(workspaceId: string, stripeCustomerId: string): Promise<void> {
  await askRustJson('POST', `/internal/workspaces/${encodeURIComponent(workspaceId)}/customer`, { stripeCustomerId })
}

export async function setWorkspaceSeatsInRust(workspaceId: string, seats: number): Promise<void> {
  await askRustJson('POST', `/internal/workspaces/${encodeURIComponent(workspaceId)}/seats`, { seats })
}

export type SessionWrite =
  | { op: 'create'; session: Record<string, string | null> }
  | { op: 'renew'; token: string; expires_at: string | null; updated_at: string }
  | { op: 'delete_tokens'; tokens: string[] }
  | { op: 'delete_user'; user_id: string }
  | { op: 'probe' }

/** A write of `session` (local trial); answers 503 when Rust does not answer, and Node then writes nothing. */
export async function writeSessionInRust<T = number>(write: SessionWrite): Promise<T> {
  try {
    return await askRustJson<T>('POST', '/internal/session/writes', write)
  } catch {
    throw new APIError('SERVICE_UNAVAILABLE', { message: 'the server is not available, try again' })
  }
}

/** Longer than a write of Rust may take (5 s, then 10 s for its commit), to hear how it ended. */
const ANSWER_TIMEOUT_MS = 16_000

async function askRust(method: string, path: string, body?: unknown): Promise<void> {
  await askRustResponse(method, path, body)
}

/** Longer than an SMTP delivery may take (`crates/diazo-server/src/mail.rs` gives up at 60 s). */
const MAIL_TIMEOUT_MS = 65_000

/** `sendMail` on Node, when Rust is in front: the SMTP connection is Rust's. */
export async function sendMailInRust(mail: { to: string; subject: string; text: string }): Promise<void> {
  /* a text cut in the middle of an emoji is JSON that Rust refuses */
  const wellFormed = (value: string) => Buffer.from(value).toString()
  const body = { to: mail.to, subject: wellFormed(mail.subject), text: wellFormed(mail.text) }
  await askRustResponse('POST', '/internal/mail', body, {}, MAIL_TIMEOUT_MS)
}

export interface RustCanvasRole {
  exists: boolean
  role: 'view' | 'comment' | 'edit' | null
}

/** Whether the canvas exists and the role Rust decides for this request's
 *  session (DIA-60-5, assets upload bridge). Throws when Rust does not answer. */
export async function canvasRoleFromRust(canvasId: string, cookie: string | undefined): Promise<RustCanvasRole> {
  const answer = await askRustResponse(
    'GET',
    `/internal/canvas-owner/role/${encodeURIComponent(canvasId)}`,
    undefined,
    cookie ? { cookie } : {},
  )
  return (await answer.json()) as RustCanvasRole
}

async function askRustResponse(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
  timeoutMs = ANSWER_TIMEOUT_MS,
): Promise<Response> {
  const secret = versionsSecret()
  if (!secret || !rustIsInFront()) throw new Error('Rust owns the settings and is not answering')
  const headers: Record<string, string> = { 'x-diazo-secret': secret, ...extraHeaders }
  if (body !== undefined) headers['content-type'] = 'application/json'
  let answer: Response
  try {
    answer = await fetch(`http://127.0.0.1:${env.PORT}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`Rust did not answer: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!answer.ok) throw new Error(`Rust answered ${answer.status}`)
  return answer
}

async function askRustJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  const answer = await askRustResponse(method, path, body)
  const text = await answer.text()
  return (text ? JSON.parse(text) : undefined) as T
}
