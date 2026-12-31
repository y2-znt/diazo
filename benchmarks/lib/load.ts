/* Closed-loop load: `concurrency` workers, each sending its next request when
   the previous one has answered. undici is used rather than fetch because it
   never decompresses, so bytes are the bytes on the wire. The caller owns the
   pool, so warmup and runs share their connections. */
import { Pool } from 'undici'

export interface LoadRequest {
  method: 'GET' | 'PATCH'
  path: string
  headers?: Record<string, string>
  body?: string
}

export interface LoadResult {
  latenciesMs: number[]
  errors: number
  bytes: number
  seconds: number
}

export function createPool(base: string, concurrency: number): Pool {
  return new Pool(base, { connections: concurrency, pipelining: 1, headersTimeout: 30_000, bodyTimeout: 30_000 })
}

export async function runLoad(
  pool: Pool,
  concurrency: number,
  seconds: number,
  request: (worker: number) => LoadRequest,
  signal: AbortSignal,
): Promise<LoadResult> {
  const latenciesMs: number[] = []
  let errors = 0
  let bytes = 0
  const started = performance.now()
  const deadline = started + seconds * 1000

  const worker = async (index: number) => {
    while (!signal.aborted && performance.now() < deadline) {
      const before = performance.now()
      const options = request(index)
      try {
        const res = await pool.request({ ...options, signal })
        const body = await res.body.arrayBuffer()
        if (res.statusCode < 200 || res.statusCode >= 300) errors++
        else {
          latenciesMs.push(performance.now() - before)
          bytes += body.byteLength
        }
      } catch {
        errors++
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, (_, index) => worker(index)))
  signal.throwIfAborted()
  return { latenciesMs, errors, bytes, seconds: (performance.now() - started) / 1000 }
}
