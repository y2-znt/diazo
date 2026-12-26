/*
 * Passes one route to the experimental Rust server (ADR 0017). Off unless
 * RUST_SERVER_URL is set. Whenever Rust cannot answer, Node answers itself:
 * that is safe for a read, and would not be for a write.
 */
import type { NextFunction, Request, Response } from 'express'
import { env } from './env.ts'

/** Below the 1 s a Kubernetes probe waits by default (deploy/k3s/doop.yaml). */
const TIMEOUT_MS = 500

/** Express also matches /HEALTHZ, which the Rust server does not know. */
const FORWARDED = new Set(['/healthz', '/healthz/'])

/** In front of Node, the Rust server signs what it passes. Sending that back
 *  would go round until the timeout. */
const cameFromRust = (req: Request) => req.headers.via?.includes('diazo-server') === true

export async function forwardToRust(req: Request, res: Response, next: NextFunction): Promise<void> {
  const origin = env.RUST_SERVER_URL
  if (!origin || !FORWARDED.has(req.path) || cameFromRust(req)) return next()

  let answer: globalThis.Response
  let body: Buffer
  try {
    answer = await fetch(origin + req.originalUrl, {
      method: req.method,
      // fetch unpacks a compressed body, which the copied length would not match.
      headers: { 'accept-encoding': 'identity' },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!answer.ok) throw new Error(`status ${answer.status}`)
    body = Buffer.from(await answer.arrayBuffer())
  } catch (error) {
    console.warn(`[rust] ${req.path} answered by Node: ${error instanceof Error ? error.message : String(error)}`)
    return next()
  }

  for (const name of ['content-type', 'content-length']) {
    const value = answer.headers.get(name)
    if (value) res.setHeader(name, value)
  }
  res.status(answer.status).end(body)
}
