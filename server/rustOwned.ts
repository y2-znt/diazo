/*
 * ADR 0019: the tables Rust owns once it stands in front of Node with
 * Postgres. Node still answers their routes when Rust hands a request over or
 * when Rust is off; it answers 503 while it holds the public port itself,
 * Rust being away.
 */
import { versionsSecret } from './canvasVersions.ts'
import { databaseUrl } from './db/index.ts'
import { env } from './env.ts'
import { rustIsInFront, rustLeavesDatabase } from './rustFront.ts'

/** Settings Rust writes itself, in front and with Postgres: `agent_preferences`, `notification_prefs`,
 *  `local_agent_preferences`, `acp_agent_preferences`, `agent_defaults`, `agent_keys`. Node keeps
 *  them when Rust says it opens no database, an `sslmode` it does not know for instance. */
export function rustOwnsSettings(): boolean {
  return Boolean(env.RUST_SERVER_BIN) && Boolean(databaseUrl) && !rustLeavesDatabase()
}

/** Node holds the public port while Rust owns this route: it must not answer it. */
export function rustAway(): boolean {
  return rustOwnsSettings() && !rustIsInFront()
}

/** `purgeUserData` asks Rust to forget the person's settings; throws when Rust does not answer. */
export function forgetSettingsInRust(userId: string): Promise<void> {
  return askRust('DELETE', `/internal/users/${encodeURIComponent(userId)}/settings`)
}

/** `verifyAgentKey` asks Rust to note that a key was used; throws when Rust does not answer. */
export function noteAgentKeyUseInRust(keyId: string): Promise<void> {
  return askRust('POST', `/internal/agent-keys/${encodeURIComponent(keyId)}/used`)
}

/** Longer than a write of Rust may take (5 s, then 10 s for its commit), to hear how it ended. */
const ANSWER_TIMEOUT_MS = 16_000

async function askRust(method: string, path: string): Promise<void> {
  const secret = versionsSecret()
  if (!secret || !rustIsInFront()) throw new Error('Rust owns the settings and is not answering')
  let answer: Response
  try {
    answer = await fetch(`http://127.0.0.1:${env.PORT}${path}`, {
      method,
      headers: { 'x-diazo-secret': secret },
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(`Rust did not answer: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!answer.ok) throw new Error(`Rust answered ${answer.status}`)
}
