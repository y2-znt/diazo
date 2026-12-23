/*
 * Passes some routes to the experimental Rust server (ADR 0017). Off unless
 * RUST_SERVER_URL is set. Whenever Rust cannot answer, Node answers itself:
 * that is safe for a read, and would not be for a write.
 */
import type { NextFunction, Request, Response } from 'express'
import { env } from './env.ts'

/** Below the 1 s a Kubernetes probe waits by default (deploy/k3s/doop.yaml). */
const TIMEOUT_MS = 500

/** Express also matches /HEALTHZ and escaped names, which stay with Node. */
const FORWARDED = env.BUCKET
  ? /^\/healthz\/?$/ // Rust only reads the images from disk
  : /^\/(healthz|bg\/[\w-]+\.webp)\/?$/

const REQUEST_HEADERS = ['if-none-match', 'if-modified-since', 'cache-control']
const ANSWER_HEADERS = ['content-type', 'content-length', 'etag', 'cache-control', 'x-content-type-options']

export async function forwardToRust<P>(req: Request<P>, res: Response, next: NextFunction): Promise<void> {
  const origin = env.RUST_SERVER_URL
  if (!origin || !FORWARDED.test(req.path)) return next()

  // fetch unpacks a compressed body, which the copied length would not match. It
  // also adds `no-cache` to a revalidation that names no cache-control.
  const headers: Record<string, string> = { 'accept-encoding': 'identity', 'cache-control': 'max-age=0' }
  for (const name of REQUEST_HEADERS) {
    const value = req.get(name)
    if (value) headers[name] = value
  }

  let answer: globalThis.Response
  let body: Buffer
  try {
    answer = await fetch(origin + req.originalUrl, {
      method: req.method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    // An image Rust does not have: anyone can ask for one, so it is not logged.
    if (answer.status === 404) return next()
    if (!answer.ok && answer.status !== 304) throw new Error(`status ${answer.status}`)
    body = Buffer.from(await answer.arrayBuffer())
  } catch (error) {
    console.warn(`[rust] ${req.path} answered by Node: ${error instanceof Error ? error.message : String(error)}`)
    return next()
  }

  // Axum gives the 304 of a HEAD a length of 0, which is not the image's.
  const kept = answer.status === 304 ? ANSWER_HEADERS.filter((name) => name !== 'content-length') : ANSWER_HEADERS
  for (const name of kept) {
    const value = answer.headers.get(name)
    if (value) res.setHeader(name, value)
  }
  res.status(answer.status).end(body)
}
