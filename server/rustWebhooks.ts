import { env } from './env.ts'
import { versionsSecret } from './canvasVersions.ts'
import { rustIsInFront } from './rustFront.ts'
import type { WebhookDeliveryResult } from '../shared/webhooks.ts'

/**
 * Outgoing webhook network calls when Rust is in front (DIA-65): the URL
 * screening and the signed POST are Rust's (`webhook_outbound.rs`), while Node keeps
 * the registry, retries and health. The calls carry the versions secret.
 */

export const webhooksInRust = () => rustIsInFront()

async function askRust<T>(path: string, body: unknown): Promise<T> {
  const secret = versionsSecret()
  if (!secret || !rustIsInFront()) throw new Error('Rust is not in front')
  const answer = await fetch(`http://127.0.0.1:${env.PORT}${path}`, {
    method: 'POST',
    headers: { 'x-diazo-secret': secret, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(16_000),
  })
  if (!answer.ok) throw new Error(`Rust answered ${answer.status}`)
  return (await answer.json()) as T
}

export async function screenWebhookUrlInRust(url: string): Promise<string | null> {
  const { problem } = await askRust<{ problem: string | null }>('/internal/webhooks/screen', { url })
  return problem
}

export async function postWebhookInRust(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<WebhookDeliveryResult> {
  return askRust<WebhookDeliveryResult>('/internal/webhooks/post', { url, headers, body, timeoutMs: 10_000 })
}
