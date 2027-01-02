import { env } from './env.ts'
import { versionsSecret } from './canvasVersions.ts'
import { rustIsInFront } from './rustFront.ts'

/**
 * Slack Web API calls when Rust is in front (DIA-65): the HTTP requests to
 * Slack leave from Rust (`slack_api.rs`). Node keeps the token, the error
 * mapping, the response schemas and the response_url fallback logic. The
 * calls carry the versions secret.
 */

export const slackInRust = () => rustIsInFront()

export interface SlackAnswer {
  status: number
  body: string
}

async function askRust(path: string, body: unknown): Promise<SlackAnswer> {
  const secret = versionsSecret()
  if (!secret || !rustIsInFront()) throw new Error('Rust is not in front')
  const answer = await fetch(`http://127.0.0.1:${env.PORT}${path}`, {
    method: 'POST',
    headers: { 'x-diazo-secret': secret, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  })
  if (!answer.ok) throw new Error(`Rust answered ${answer.status}`)
  return (await answer.json()) as SlackAnswer
}

export async function slackApiInRust(method: string, token: string, body: string): Promise<SlackAnswer> {
  return askRust('/internal/slack/api', { method, token, body })
}

export async function slackResponseInRust(url: string, body: string): Promise<SlackAnswer> {
  return askRust('/internal/slack/response', { url, body })
}
