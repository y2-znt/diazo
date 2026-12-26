/*
 * ADR 0019: the tables Rust owns once it stands in front of Node with
 * Postgres. Node still answers their routes when Rust hands a request over or
 * when Rust is off; it answers 503 while it holds the public port itself,
 * Rust being away.
 */
import { versionsSecret } from './canvasVersions.ts'
import { databaseUrl } from './db/index.ts'
import { env } from './env.ts'
import { rustIsInFront } from './rustFront.ts'

/** Settings Rust writes itself, in front and with Postgres: `agent_preferences`, `notification_prefs`,
 *  `local_agent_preferences`, `acp_agent_preferences`, `agent_defaults`. */
export function rustOwnsSettings(): boolean {
  return Boolean(env.RUST_SERVER_BIN) && Boolean(databaseUrl)
}

/** Node holds the public port while Rust owns this route: it must not answer it. */
export function rustAway(): boolean {
  return rustOwnsSettings() && !rustIsInFront()
}

/** `purgeUserData` asks Rust to forget the person's preferences; throws when Rust does not answer. */
export async function forgetPreferencesInRust(userId: string): Promise<void> {
  const secret = versionsSecret()
  if (!secret || !rustIsInFront()) throw new Error('Rust owns agent preferences and is not answering')
  let answer: Response
  try {
    answer = await fetch(
      `http://127.0.0.1:${env.PORT}/internal/users/${encodeURIComponent(userId)}/agent-preferences`,
      {
        method: 'DELETE',
        headers: { 'x-diazo-secret': secret },
        signal: AbortSignal.timeout(5_000),
      },
    )
  } catch (error) {
    throw new Error(`Rust did not answer: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!answer.ok) throw new Error(`Rust answered ${answer.status}`)
}
