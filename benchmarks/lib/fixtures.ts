/* A signed-up user and two canvases of fixed content, created through the
   public API so the benchmark depends on no server internals. */

export const FRAME_HTML_BYTES = 20 * 1024

export interface Fixtures {
  cookie: string
  canvases: { small: string; large: string }
  /** frames of the small canvas, the targets of the write scenario */
  frameIds: string[]
}

/** Deterministic, markup-like and exactly `bytes` long (ASCII only). */
export function frameHtml(seed: number, bytes = FRAME_HTML_BYTES): string {
  const head = '<!doctype html><html><body>'
  const tail = '</body></html>'
  let body = ''
  for (let i = 0; head.length + body.length + tail.length < bytes; i++) {
    body += `<section class="card-${(seed * 31 + i) % 97}"><h2>Item ${i}</h2><p>Frame ${seed}</p></section>`
  }
  return head + body.slice(0, bytes - head.length - tail.length) + tail
}

export async function createFixtures(base: string, signal: AbortSignal): Promise<Fixtures> {
  let cookie = ''
  const post = async <T>(pathname: string, body: unknown): Promise<T> => {
    const res = await fetch(base + pathname, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`POST ${pathname} failed: ${res.status} ${await res.text()}`)
    const set = res.headers.getSetCookie()
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ')
    return (await res.json()) as T
  }

  await post('/api/auth/sign-up/email', {
    name: 'Bench',
    email: 'bench@example.com',
    password: 'benchmark-only-password',
  })

  const canvasWith = async (frames: number) => {
    const canvas = await post<{ id: string }>('/api/canvases', { name: `Bench ${frames}` })
    const frameIds: string[] = []
    for (let i = 0; i < frames; i++) {
      const frame = await post<{ id: string }>(`/api/canvases/${canvas.id}/frames`, {
        name: `Frame ${i}`,
        x: i * 800,
        y: 0,
        width: 720,
        height: 520,
        html: frameHtml(i),
      })
      frameIds.push(frame.id)
    }
    return { id: canvas.id, frameIds }
  }

  const small = await canvasWith(10)
  const large = await canvasWith(50)
  return { cookie, canvases: { small: small.id, large: large.id }, frameIds: small.frameIds }
}
