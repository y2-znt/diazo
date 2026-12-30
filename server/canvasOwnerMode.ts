/*
 * CANVAS_OWNER=rust (ADR 0019, DIA-60-8): Rust owns every canvas. Node stops
 * serving canvas routes and other features that would write the canvas tables.
 */
import { env } from './env.ts'

export const RUST_CANVAS_OFF = 'not available while Rust owns the canvases'
export const CANVAS_NOT_AVAILABLE = 'the server is not available, try again'

/** What Node answers on a path when Rust owns the canvases. */
export type CanvasGate = 'owned' | 'off' | null

const OFF_PREFIXES = [
  '/api/runs',
  '/api/chat',
  '/api/tasks',
  '/api/feedback',
  '/api/find',
  '/api/library',
  '/api/libraries',
  '/api/library-curations',
  '/api/community',
  '/mcp',
  '/api/home',
  '/api/image-descriptions',
  '/api/webhooks',
  '/webhooks',
  '/api/integrations',
  '/api/speech',
  '/api/blender',
  '/api/automations',
  '/api/renders',
  '/api/dev-tasks',
  '/api/code-links',
  '/api/github',
  '/ingest',
  '/local-agent/mcp',
  '/gemini-cloud/mcp',
]

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`)
}

/**
 * `owned`: a canvas route Rust owns; `off`: a feature not moved that cannot
 * work without a canvas; null: Node still answers. Asset upload stays on Node
 * under owner mode: it checks the edit role with Rust before storing.
 */
export function canvasGate(method: string, rawPath: string): CanvasGate {
  const path = rawPath.toLowerCase().replace(/\/+/g, '/').replace(/\/+$/, '') || '/'
  if (method.toUpperCase() === 'POST' && /^\/api\/canvases\/[^/]+\/assets$/.test(path)) return null
  if (under(path, '/api/canvases') || under(path, '/api/frames') || under(path, '/api/comments')) return 'owned'
  if (OFF_PREFIXES.some((prefix) => under(path, prefix))) return 'off'
  return null
}

export class RustCanvasUnavailable extends Error {
  constructor() {
    super(RUST_CANVAS_OFF)
    this.name = 'RustCanvasUnavailable'
  }
}

export function canvasWritesNotAllowedHere(): void {
  if (env.CANVAS_OWNER === 'rust') throw new RustCanvasUnavailable()
}
