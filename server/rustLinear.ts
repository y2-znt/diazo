import { env } from './env.ts'
import { versionsSecret } from './canvasVersions.ts'
import { rustIsInFront } from './rustFront.ts'

/**
 * Linear GraphQL calls when Rust is in front (DIA-65): the HTTP request to
 * Linear leaves from Rust (`linear_api.rs`). Node keeps the token, the query
 * and variables, the envelope and error mapping, and the schema validation.
 * The calls carry the versions secret.
 */

export const linearInRust = () => rustIsInFront()

export interface LinearAnswer {
  status: number
  body: string
}

export async function linearQueryInRust(token: string, body: string): Promise<LinearAnswer> {
  const secret = versionsSecret()
  if (!secret || !rustIsInFront()) throw new Error('Rust is not in front')
  const answer = await fetch(`http://127.0.0.1:${env.PORT}/internal/linear/query`, {
    method: 'POST',
    headers: { 'x-diazo-secret': secret, 'content-type': 'application/json' },
    body: JSON.stringify({ token, body }),
    signal: AbortSignal.timeout(25_000),
  })
  if (!answer.ok) throw new Error(`Rust answered ${answer.status}`)
  return (await answer.json()) as LinearAnswer
}
