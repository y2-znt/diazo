/*
 * DIA-60-10 room measure: 50 sessions in one room, on a canvas of 4 pages,
 * 500 frames of 20 KB HTML, tokens, guides, guidelines and comments.
 *
 *   npx tsx benchmarks/room50.ts seed --base http://127.0.0.1:4532 --out dataset.json
 *   npx tsx benchmarks/room50.ts run --base http://127.0.0.1:4530 --mode rust \
 *     --dataset dataset.json --out rust-1.json --node-pid 1234 --versions-file /path/versions \
 *     --pg-url postgres://postgres@127.0.0.1:45432/diazo_room50_rust \
 *     --commit "$(git rev-parse HEAD)" --binary target/release/diazo-server
 *   npx tsx benchmarks/room50.ts report --rust rust-1.json,rust-2.json --node node-1.json,node-2.json
 *
 * By default one worker sends an HTML frame edit and it is reported as
 * `agent-substitute`, outside the agent. With `--agent-runs N --agent-gate-dir
 * <dir>`, that substitute is replaced by N real agent runs through DIA-60-9:
 * queue them before the server starts with `queue-agent`, run the local test
 * model with `room50AgentStub.ts`, and the bench opens each run's gate during
 * the recording phase (see docs/runbooks/room-50.md).
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, loadavg, platform, release, totalmem } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import pg from 'pg'
import WebSocket from 'ws'
import {
  ROOM50,
  compareResults,
  markdownComparison,
  processStats,
  roomFrameHtml,
  summarize,
  type AgentRunSample,
  type Dataset,
  type ResourceSample,
  type Room50Mode,
  type Room50Result,
  type Stats,
} from './lib/room50.ts'
import { readUsage, rustPid } from './lib/server.ts'

type JsonObject = Record<string, unknown>
interface ApiFrame {
  id: string
  pageId?: string
  name: string
  x: number
  y: number
  width: number
  height: number
  html: string
  updatedAt: number
  hidden?: boolean
  locked?: boolean
  z?: number
  rotation?: number
}
interface ApiPage {
  id: string
  name: string
  background?: string | null
}
interface ApiToken {
  name: string
  type: string
  value: string
}
interface ApiGuideline {
  name: string
  markdown: string
  title?: string
  x?: number
  y?: number
}
interface ApiGuide {
  id: string
  pageId: string
  axis: 'v' | 'h'
  at: number
}
interface ApiCanvas {
  id: string
  name: string
  frames: ApiFrame[]
  pages?: ApiPage[]
  guides?: ApiGuide[]
  tokens?: ApiToken[]
  guidelines?: ApiGuideline[]
}
interface Reply {
  ok: boolean
  status: number
  text: string
  json: unknown
  error?: string
}

const isObj = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const asObj = (value: unknown): JsonObject | undefined => (isObj(value) ? value : undefined)
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
const pad2 = (n: number) => String(n).padStart(2, '0')
const userEmail = (i: number) => `room50-${pad2(i)}@example.com`
const userPassword = ROOM50.password

class Session {
  cookie = ''
  constructor(private readonly base: string) {}
  async call(method: string, pathname: string, body?: unknown, timeoutMs = 30_000): Promise<Reply> {
    const started = performance.now()
    try {
      const res = await fetch(this.base + pathname, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Origin: this.base,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(this.cookie ? { Cookie: this.cookie } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      const set = res.headers.getSetCookie()
      if (set.length) this.cookie = set.map((value) => value.split(';')[0]).join('; ')
      let json: unknown
      if (text) {
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
      }
      return { ok: res.ok, status: res.status, text, json }
    } catch (error) {
      return {
        ok: false,
        status: 0,
        text: '',
        json: undefined,
        error: `${error instanceof Error ? error.name : 'Error'}: ${error instanceof Error ? error.message : String(error)} (${Math.round(performance.now() - started)} ms)`,
      }
    }
  }
  get(pathname: string, timeoutMs = 30_000) {
    return this.call('GET', pathname, undefined, timeoutMs)
  }
  post(pathname: string, body?: unknown, timeoutMs = 30_000) {
    return this.call('POST', pathname, body, timeoutMs)
  }
  put(pathname: string, body?: unknown, timeoutMs = 30_000) {
    return this.call('PUT', pathname, body, timeoutMs)
  }
  patch(pathname: string, body?: unknown, timeoutMs = 30_000) {
    return this.call('PATCH', pathname, body, timeoutMs)
  }
  delete(pathname: string, timeoutMs = 30_000) {
    return this.call('DELETE', pathname, undefined, timeoutMs)
  }
}

function must(reply: Reply, what: string): unknown {
  if (!reply.ok) throw new Error(`${what}: HTTP ${reply.status} ${reply.text.slice(0, 300)} ${reply.error ?? ''}`)
  return reply.json
}

function guideMarkdown(name: string, bytes = 4 * 1024, marker = ''): string {
  const head = `# ${name}\n\n${marker ? `${marker}\n\n` : ''}`
  const line = `- Rule ${name}: keep spacing on the 8 px grid and name tokens by role.\n`
  return head + line.repeat(Math.ceil(bytes / line.length)).slice(0, Math.max(0, bytes - head.length))
}

function seedGuideNames(): string[] {
  return ['brand-rules', 'tone-of-voice', 'layout-grid', 'components']
}

function tokenValue(index: number): { name: string; type: string; value: string } {
  const cycle = index % 7
  if (cycle === 0)
    return {
      name: `--color-room-${index}`,
      type: 'color',
      value: `#${(0x111111 + index * 0x010203).toString(16).slice(0, 6)}`,
    }
  if (cycle === 1) return { name: `--radius-room-${index}`, type: 'radius', value: `${4 + (index % 8)}px` }
  if (cycle === 2) return { name: `--spacing-room-${index}`, type: 'spacing', value: `${4 + (index % 12) * 4}px` }
  if (cycle === 3) return { name: `--font-room-${index}`, type: 'fontFamily', value: 'Inter, sans-serif' }
  if (cycle === 4)
    return { name: `--font-weight-room-${index}`, type: 'fontWeight', value: String(400 + (index % 5) * 100) }
  if (cycle === 5) return { name: `--text-room-${index}`, type: 'fontSize', value: `${12 + (index % 8) * 2}px` }
  return { name: `--leading-room-${index}`, type: 'lineHeight', value: `${1.1 + (index % 5) * 0.1}` }
}

async function seed(base: string, out: string): Promise<void> {
  const owner = new Session(base)
  let nextUser = 0
  let ownerReady = false
  const signUpWorker = async () => {
    for (;;) {
      const i = nextUser
      nextUser++
      if (i >= ROOM50.users) return
      const session = new Session(base)
      const reply = await session.post('/api/auth/sign-up/email', {
        email: userEmail(i),
        name: `Room user ${i}`,
        password: userPassword,
      })
      must(reply, `sign-up ${userEmail(i)}`)
      if (i === 0) {
        owner.cookie = session.cookie
        ownerReady = true
      }
    }
  }
  await Promise.all(Array.from({ length: 5 }, signUpWorker))
  if (!ownerReady) throw new Error('owner sign-up did not run')

  const created = must(await owner.post('/api/canvases', { name: ROOM50.canvasName }), 'create canvas') as ApiCanvas
  const canvasId = created.id
  const current = must(await owner.get(`/api/canvases/${canvasId}`), 'read canvas') as ApiCanvas
  const pages: ApiPage[] = Array.from({ length: ROOM50.pages }, (_, i) => ({
    id: `${canvasId}:p${i + 1}`,
    name: `Page ${i + 1}`,
  }))
  const pageReply = await owner.put(`/api/canvases/${canvasId}/pages`, {
    pages,
    expectedPages: (current.pages ?? []).map((p) => ({ id: p.id, name: p.name })),
  })
  must(pageReply, 'set pages')

  const members = Array.from({ length: ROOM50.users - 1 }, (_, i) => i + 1)
  let nextMember = 0
  const memberWorker = async () => {
    for (;;) {
      const i = members[nextMember]
      nextMember++
      if (i === undefined) return
      must(await owner.post(`/api/canvases/${canvasId}/members`, { email: userEmail(i) }), `add member ${i}`)
    }
  }
  await Promise.all(Array.from({ length: 4 }, memberWorker))

  const frames: Dataset['frames'] = new Array(ROOM50.pages * ROOM50.framesPerPage).fill(undefined)
  let nextFrame = 0
  const frameWorker = async () => {
    for (;;) {
      const i = nextFrame
      nextFrame++
      if (i >= ROOM50.pages * ROOM50.framesPerPage) return
      const pageId = pages[i % pages.length]!.id
      const reply = await owner.post(
        `/api/canvases/${canvasId}/frames`,
        {
          name: `Frame ${i}`,
          pageId,
          x: (i % 25) * 820,
          y: Math.floor(i / 25) * 1020,
          width: 720,
          height: 520,
          html: roomFrameHtml(i, ROOM50.htmlBytes),
        },
        60_000,
      )
      const frame = must(reply, `create frame ${i}`) as ApiFrame
      frames[i] = { id: frame.id, pageId, name: frame.name, index: i }
    }
  }
  await Promise.all(Array.from({ length: 8 }, frameWorker))

  const tokens = Array.from({ length: ROOM50.tokens }, (_, i) => tokenValue(i))
  const tokenReply = must(await owner.post(`/api/canvases/${canvasId}/tokens`, { tokens }), 'create tokens') as {
    results?: { result?: string; name?: string }[]
  }
  const failedToken = (tokenReply.results ?? []).find((item) => item.result === 'error')
  if (failedToken) throw new Error(`token refused: ${JSON.stringify(failedToken)}`)

  const guidelineNames = seedGuideNames()
  for (const [i, name] of guidelineNames.entries()) {
    must(
      await owner.put(`/api/canvases/${canvasId}/guidelines/${name}`, {
        markdown: guideMarkdown(name, 4 * 1024),
        x: 200 + i * 360,
        y: 160 + i * 260,
        title: `Guide ${name}`,
      }),
      `create guideline ${name}`,
    )
  }

  for (let i = 0; i < 4; i++) {
    must(
      await owner.put(`/api/canvases/${canvasId}/guides/seed-guide-${i + 1}`, {
        pageId: pages[i % pages.length]!.id,
        axis: i % 2 === 0 ? 'v' : 'h',
        at: 120 + i * 180,
      }),
      `create guide ${i}`,
    )
  }

  const comments: string[] = []
  for (let i = 0; i < ROOM50.comments; i++) {
    const reply = must(
      await owner.post(`/api/canvases/${canvasId}/comments`, {
        pageId: pages[i % pages.length]!.id,
        x: 120 + i * 17,
        y: 140 + i * 11,
        text: `Seed comment ${i}: check the spacing and the heading weight on this page.`,
      }),
      `create comment ${i}`,
    ) as { id?: string }
    if (!reply.id) throw new Error(`comment ${i} has no id`)
    comments.push(reply.id)
    if (i < 5) {
      must(
        await owner.post(`/api/comments/${reply.id}/replies`, { text: `Seed reply ${i}: noted, updated on Page 2.` }),
        `reply ${i}`,
      )
    }
  }

  const hotFrameIds = frames.slice(0, 4).map((frame) => frame.id)
  const coldFrameIds = frames.slice(4).map((frame) => frame.id)
  const dataset: Dataset = {
    schema: 1,
    createdAt: new Date().toISOString(),
    canvasId,
    canvasName: ROOM50.canvasName,
    password: userPassword,
    users: Array.from({ length: ROOM50.users }, (_, i) => ({ email: userEmail(i), name: `Room user ${i}` })),
    pages: pages.map((page) => ({ id: page.id, name: page.name })),
    frames,
    hotFrameIds,
    coldFrameIds,
    tokens: tokens.map((token) => token.name),
    guidelines: guidelineNames,
    comments,
    htmlBytes: ROOM50.htmlBytes,
  }
  mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
  writeFileSync(out, JSON.stringify(dataset, null, 2))
  console.log(
    `seeded ${canvasId}: ${dataset.users.length} users, ${frames.length} frames on ${pages.length} pages, ${tokens.length} tokens, ${guidelineNames.length} guidelines, ${comments.length} comments`,
  )
  console.log(`dataset written to ${path.resolve(out)}`)
}

function agentRunSpec(dataset: Dataset, n: number): { runId: string; taskId: string; marker: string; frameId: string } {
  return {
    runId: `room50-agent-run-${n}`,
    taskId: `room50-agent-task-${n}`,
    marker: `room50-real-agent-${n}`,
    frameId: dataset.hotFrameIds[(n - 1) % dataset.hotFrameIds.length]!,
  }
}

async function queueAgent(options: { pgUrl: string; datasetPath: string; count: number }): Promise<void> {
  const dataset = JSON.parse(readFileSync(options.datasetPath, 'utf8')) as Dataset
  const client = new pg.Client({ connectionString: options.pgUrl })
  await client.connect()
  try {
    for (let n = 1; n <= options.count; n++) {
      const spec = agentRunSpec(dataset, n)
      const payer = dataset.users[n % dataset.users.length]!.email
      const found = await client.query<{ id: string }>('select id from "user" where email = $1', [payer])
      const userId = found.rows[0]?.id
      if (!userId) throw new Error(`queue-agent: user ${payer} not found`)
      const now = Date.now()
      const prompt = `ROOM50_AGENT marker=${spec.marker} frame=${spec.frameId}`
      await client.query(
        `insert into tasks (id, canvas_id, agent_name, color, status, started_at, auto, queued_by, queued_by_user_id, pipeline, stage)
         values ($1, $2, '', '#E8650A', $3, $4, false, 'Owner', $5, 'doop', 0)`,
        [spec.taskId, dataset.canvasId, prompt, now + n, userId],
      )
      await client.query(
        `insert into runs (id, canvas_id, kind, agent, owner_name, state, title, attempt, tokens_in, tokens_out, created_at, task_id, lease_until)
         values ($1, $2, 'task', 'Diazo', 'Owner', 'queued', $3, 1, 0, 0, $4, $5, 0)`,
        [spec.runId, dataset.canvasId, prompt, now + n, spec.taskId],
      )
    }
    console.log(`queued ${options.count} agent run(s) on canvas ${dataset.canvasId}`)
  } finally {
    await client.end()
  }
}

type PresenceType = 'cursor' | 'viewport' | 'editing' | 'frame:drag'
const PRESENCE_TYPES = new Set<string>(['cursor', 'viewport', 'editing', 'frame:drag'])
const BROADCAST_TYPES = new Set<string>([
  'frame:updated',
  'frame:created',
  'frame:deleted',
  'canvas:pages',
  'guide',
  'tokens',
  'guidelines',
  'comment',
])

interface FrameMeta {
  updatedAt: number
  x: number
  y: number
  width: number
  height: number
  name: string
  pageId: string | null
  hidden: boolean
  locked: boolean
  z: number | null
  rotation: number
}
const frameMeta = (frame: ApiFrame): FrameMeta => ({
  updatedAt: Number(frame.updatedAt),
  x: frame.x,
  y: frame.y,
  width: frame.width,
  height: frame.height,
  name: frame.name,
  pageId: frame.pageId ?? null,
  hidden: frame.hidden === true,
  locked: frame.locked === true,
  z: typeof frame.z === 'number' ? frame.z : null,
  rotation: typeof frame.rotation === 'number' ? frame.rotation : 0,
})
const pagesCanonical = (pages: unknown): string =>
  JSON.stringify(
    asArray(pages)
      .map((raw) => {
        const p = asObj(raw)
        return {
          id: asString(p?.id) ?? '',
          name: asString(p?.name) ?? '',
          background: asString(p?.background) ?? null,
        }
      })
      .sort((a, b) => a.id.localeCompare(b.id)),
  )
const tokensCanonical = (tokens: unknown): string =>
  JSON.stringify(
    asArray(tokens)
      .map((raw) => {
        const t = asObj(raw)
        return { name: asString(t?.name) ?? '', type: asString(t?.type) ?? '', value: asString(t?.value) ?? '' }
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
  )
const guidelinesCanonical = (guidelines: unknown): string =>
  JSON.stringify(
    asArray(guidelines)
      .map((raw) => {
        const g = asObj(raw)
        return {
          name: asString(g?.name) ?? '',
          markdown: asString(g?.markdown) ?? '',
          title: asString(g?.title) ?? null,
          x: asNumber(g?.x) ?? null,
          y: asNumber(g?.y) ?? null,
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
  )
const guidesCanonical = (guides: unknown): string =>
  JSON.stringify(
    asArray(guides)
      .map((raw) => {
        const g = asObj(raw)
        return {
          id: asString(g?.id) ?? '',
          pageId: asString(g?.pageId) ?? '',
          axis: asString(g?.axis) ?? '',
          at: asNumber(g?.at) ?? 0,
        }
      })
      .sort((a, b) => a.id.localeCompare(b.id)),
  )

interface ClientState {
  index: number
  email: string
  session: Session
  ws: WebSocket | null
  clientId: string
  joined: boolean
  expectClose: boolean
  connecting: boolean
  frames: Map<string, FrameMeta>
  pages: string
  tokens: string
  guidelines: string
  guides: string
  presenceSeen: Map<string, number>
  loadAwaiter?: LoadAwaiter
}

interface LoadAwaiter {
  expected: Set<string>
  seen: Set<string>
  resolve: () => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface PendingBroadcast {
  op: string
  type: string
  sentAt: number
  ackedAt: number | null
  remaining: number
  lastArrival: number
  done: boolean
  received: Set<number>
  matches: (msg: JsonObject) => boolean
}

interface PresenceRecord {
  type: PresenceType
  sentAt: number
  remaining: number
  lastArrival: number
  sent: number
  done: boolean
}

interface PresenceSenderState {
  records: PresenceRecord[]
}

interface Expectations {
  hot: Map<string, Map<string, unknown>>
  hotHtml: Map<string, string>
  cold: Map<string, Map<string, unknown>>
  createdAlive: Map<string, { name: string; x: number; y: number }>
  deletedFrames: Set<string>
  pages: { id: string; name: string; background: string | null }[]
  guides: Map<string, ApiGuide>
  expectedGuideDeleted: Set<string>
  fixedTokenValue: string
  guidelineMarkers: Map<string, string>
  guidelineMeta: Map<string, { title: string; x: number; y: number }>
  recentComments: { root: string; reply?: string }[]
}

function normalizeExpectedPages(pages: ApiPage[]): { id: string; name: string; background: string | null }[] {
  return pages.map((page) => ({ id: page.id, name: page.name, background: page.background ?? null }))
}

async function runMeasure(options: {
  base: string
  mode: Room50Mode
  datasetPath: string
  out: string
  durationSec: number
  warmupSec: number
  nodePid?: number
  rustPidValue?: number
  versionsFile?: string
  pgUrl?: string
  commit?: string
  binary?: string
  agentRuns?: number
  agentGateDir?: string
}): Promise<Room50Result> {
  const { base, mode, durationSec, warmupSec } = options
  const agentRunCount = options.agentRuns ?? 0
  const agentGateDir = options.agentGateDir ?? ''
  if (agentRunCount > 0) {
    if (!agentGateDir) throw new Error('--agent-runs needs --agent-gate-dir')
    if (!options.pgUrl) throw new Error('--agent-runs needs --pg-url')
    mkdirSync(agentGateDir, { recursive: true })
  }
  const dataset = JSON.parse(readFileSync(options.datasetPath, 'utf8')) as Dataset
  if (dataset.schema !== 1 || !dataset.canvasId) throw new Error('unknown dataset format')
  const wsBase = base.replace(/^http/, 'ws')
  const startedAt = new Date().toISOString()
  const machineLoadBefore: [number, number, number] = [loadavg()[0]!, loadavg()[1]!, loadavg()[2]!]
  let loadDuringMax1 = machineLoadBefore[0]

  // Metrics start empty; warmup runs the same mutation workers without recording latencies.
  let recording = false
  const httpSamples = new Map<string, number[]>()
  const httpAll: number[] = []
  const httpStatuses: Record<string, number> = {}
  const httpErrors: string[] = []
  let httpTotal = 0
  let httpOk = 0
  let httpErrorCount = 0
  let httpTimeouts = 0
  let requestExceptions = 0
  const broadcastAll: number[] = []
  const broadcastEndToEnd: number[] = []
  const broadcastByType = new Map<string, number[]>()
  let broadcastTotal = 0
  let broadcastMissed = 0
  let broadcastMissingDeliveries = 0
  const presenceAll: number[] = []
  const presenceByType = new Map<string, number[]>()
  let presenceSent = 0
  let presenceCompleted = 0
  let presenceMissed = 0
  let presenceMissingDeliveries = 0
  const framesLoadSamples: number[] = []
  let framesLoadErrors = 0
  const joinInitialSamples: number[] = []
  let joinInitialErrors = 0
  const joinReconnectSamples: number[] = []
  let joinReconnectErrors = 0
  let unexpectedDisconnects = 0
  let wsErrors = 0
  let parseErrors = 0
  const notes: string[] = []
  let seq = 0
  const nextSeq = () => ++seq

  const clients: ClientState[] = []
  const closeCodes: Record<string, number> = {}
  const connected = new Set<ClientState>()
  const pendingBroadcasts = new Map<number, PendingBroadcast>()
  let pendingBroadcastSeq = 0
  const presenceSenders = new Map<string, PresenceSenderState>()
  let presenceActive: PresenceRecord[] = []

  // Initial canvas read: expectations start from the state the instances were restored from.
  const probe = new Session(base)
  const probeIn = await probe.post('/api/auth/sign-in/email', {
    email: dataset.users[0]!.email,
    password: dataset.password,
  })
  must(probeIn, 'probe sign-in')
  const initialCanvas = must(await probe.get(`/api/canvases/${dataset.canvasId}`), 'initial canvas read') as ApiCanvas
  const initialPages = normalizeExpectedPages(initialCanvas.pages ?? dataset.pages)
  const initialTokens = new Map((initialCanvas.tokens ?? []).map((token) => [token.name, token.value]))
  const initialGuides = new Map((initialCanvas.guides ?? []).map((guide) => [guide.id, { ...guide }]))
  const initialGuidelines = new Map((initialCanvas.guidelines ?? []).map((doc) => [doc.name, doc]))
  if (!initialTokens.has('--color-room-0')) throw new Error('dataset has no --color-room-0 token')
  const expectations: Expectations = {
    hot: new Map(),
    hotHtml: new Map(),
    cold: new Map(),
    createdAlive: new Map(),
    deletedFrames: new Set(),
    pages: initialPages,
    guides: initialGuides,
    expectedGuideDeleted: new Set(),
    fixedTokenValue: initialTokens.get('--color-room-0')!,
    guidelineMarkers: new Map(),
    guidelineMeta: new Map(
      [...initialGuidelines.values()].map((doc) => [
        doc.name,
        { title: doc.title ?? '', x: doc.x ?? 0, y: doc.y ?? 0 },
      ]),
    ),
    recentComments: [],
  }
  const agentSamples: AgentRunSample[] = []
  const agentRuntime = new Map<string, { seen: Set<number>; releasePerf: number | null }>()
  for (let n = 1; n <= agentRunCount; n++) {
    const spec = agentRunSpec(dataset, n)
    agentSamples.push({
      runId: spec.runId,
      frameId: spec.frameId,
      marker: spec.marker,
      releasedAtMs: null,
      appliedMs: null,
      lastClientMs: null,
      deliveredClients: 0,
      runState: null,
      runError: null,
      ok: false,
      detail: null,
    })
    agentRuntime.set(spec.marker, { seen: new Set(), releasePerf: null })
    if (agentGateDir) rmSync(path.join(agentGateDir, spec.marker), { force: true })
  }

  // ------------------------------------------------------------------ signing in 50 sessions
  let nextSignIn = 0
  const signInWorker = async () => {
    for (;;) {
      const i = nextSignIn
      nextSignIn++
      if (i >= dataset.users.length) return
      const user = dataset.users[i]!
      let cookie = ''
      for (let attempt = 0; attempt < 4; attempt++) {
        const session = new Session(base)
        const reply = await session.post(
          '/api/auth/sign-in/email',
          { email: user.email, password: dataset.password },
          30_000,
        )
        if (reply.ok) {
          cookie = session.cookie
          break
        }
        if (reply.status === 429) {
          await sleep(400 * (attempt + 1))
          continue
        }
        throw new Error(`sign-in ${user.email}: HTTP ${reply.status} ${reply.text.slice(0, 200)}`)
      }
      if (!cookie) throw new Error(`sign-in ${user.email}: rate limited`)
      const session = new Session(base)
      session.cookie = cookie
      clients[i] = {
        index: i,
        email: user.email,
        session,
        ws: null,
        clientId: `room50-${pad2(i)}`,
        joined: false,
        expectClose: false,
        connecting: false,
        frames: new Map(),
        pages: '[]',
        tokens: '[]',
        guidelines: '[]',
        guides: '[]',
        presenceSeen: new Map(),
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, signInWorker))
  if (clients.length !== dataset.users.length) throw new Error('not every session was created')

  function applyInit(client: ClientState, canvas: ApiCanvas): void {
    client.frames = new Map((canvas.frames ?? []).map((frame) => [frame.id, frameMeta(frame)]))
    client.pages = pagesCanonical(canvas.pages)
    client.tokens = tokensCanonical(canvas.tokens)
    client.guidelines = guidelinesCanonical(canvas.guidelines)
    client.guides = guidesCanonical(canvas.guides)
    client.presenceSeen = new Map()
    for (const [senderId, state] of presenceSenders) client.presenceSeen.set(senderId, state.records.length)
  }

  function handleMessage(client: ClientState, msg: JsonObject, raw: string): void {
    void raw
    const type = asString(msg.type)
    if (!type) return
    if (type === 'init') {
      const canvas = asObj(msg.canvas) as unknown as ApiCanvas | undefined
      if (canvas) applyInit(client, canvas)
      client.joined = true
      client.connecting = false
      connected.add(client)
      return
    }
    if (type === 'frames:html') {
      const awaiter = client.loadAwaiter
      if (awaiter) {
        for (const rawFrame of asArray(msg.frames)) {
          const id = asString(asObj(rawFrame)?.id)
          if (id && awaiter.expected.has(id)) awaiter.seen.add(id)
        }
        if (awaiter.seen.size === awaiter.expected.size) {
          awaiter.resolve()
        }
      }
      return
    }
    if (type === 'frame:updated' || type === 'frame:created') {
      const frame = asObj(msg.frame) as unknown as ApiFrame | undefined
      if (frame?.id) client.frames.set(frame.id, frameMeta(frame))
      const html = asString(frame?.html) ?? ''
      if (agentSamples.length && asObj(msg.actor)?.kind === 'agent' && html.includes('room50-real-agent-')) {
        for (const sample of agentSamples) {
          const runtime = agentRuntime.get(sample.marker)!
          if (runtime.releasePerf === null || runtime.seen.has(client.index)) continue
          if (frame?.id === sample.frameId && html.includes(`<!--${sample.marker}-->`)) {
            runtime.seen.add(client.index)
            sample.deliveredClients = runtime.seen.size
            sample.lastClientMs = Math.round((performance.now() - runtime.releasePerf) * 1000) / 1000
          }
        }
      }
    } else if (type === 'frame:deleted') {
      const id = asString(msg.frameId)
      if (id) client.frames.delete(id)
    } else if (type === 'canvas:pages') {
      client.pages = pagesCanonical(msg.pages)
    } else if (type === 'tokens') {
      client.tokens = tokensCanonical(msg.tokens)
    } else if (type === 'guidelines') {
      const name = asString(msg.name)
      if (name) {
        const current = JSON.parse(client.guidelines) as {
          name: string
          markdown: string
          title: string | null
          x: number | null
          y: number | null
        }[]
        const rest = current.filter((doc) => doc.name !== name)
        const doc = asObj(msg.doc)
        if (doc) {
          rest.push({
            name,
            markdown: asString(doc.markdown) ?? '',
            title: asString(doc.title) ?? null,
            x: asNumber(doc.x) ?? null,
            y: asNumber(doc.y) ?? null,
          })
        }
        client.guidelines = JSON.stringify(rest.sort((a, b) => a.name.localeCompare(b.name)))
      }
    } else if (type === 'guide') {
      const id = asString(msg.id)
      if (id) {
        const current = JSON.parse(client.guides) as { id: string; pageId: string; axis: string; at: number }[]
        const rest = current.filter((guide) => guide.id !== id)
        const guide = asObj(msg.guide)
        if (guide) {
          rest.push({
            id,
            pageId: asString(guide.pageId) ?? '',
            axis: asString(guide.axis) ?? '',
            at: asNumber(guide.at) ?? 0,
          })
        }
        client.guides = JSON.stringify(rest.sort((a, b) => a.id.localeCompare(b.id)))
      }
    }
    if (recording && type && BROADCAST_TYPES.has(type)) {
      const now = performance.now()
      for (const pending of pendingBroadcasts.values()) {
        if (pending.received.has(client.index)) continue
        if (pending.matches(msg)) {
          pending.received.add(client.index)
          pending.remaining--
          pending.lastArrival = Math.max(pending.lastArrival, now)
          if (pending.remaining === 0 && pending.ackedAt !== null) finishBroadcast(pending)
          break
        }
      }
    }
    if (recording && PRESENCE_TYPES.has(type)) {
      const senderId = asString(msg.clientId)
      if (!senderId) return
      const state = presenceSenders.get(senderId)
      /* a resident agent's own presence (agent:Diazo) is not one of the 50 senders */
      if (!state && senderId.startsWith('agent:')) return
      const seen = client.presenceSeen.get(senderId) ?? 0
      client.presenceSeen.set(senderId, seen + 1)
      const record = state?.records[seen]
      if (!record || record.type !== type) {
        parseErrors++
        if (notes.length < 40)
          notes.push(`presence mismatch from ${senderId}: expected ${record?.type ?? 'none'}, got ${type}`)
        return
      }
      if (record.done) {
        parseErrors++
        return
      }
      record.remaining--
      record.lastArrival = Math.max(record.lastArrival, performance.now())
      if (record.remaining === 0) {
        record.done = true
        presenceCompleted++
        const latency = record.lastArrival - record.sentAt
        presenceAll.push(latency)
        const list = presenceByType.get(type) ?? []
        list.push(latency)
        presenceByType.set(type, list)
      }
    }
  }

  function connectClient(client: ClientState, phase: 'initial' | 'reconnect' | 'unplanned'): Promise<number> {
    return new Promise((resolve, reject) => {
      let settled = false
      let joinSentAt = 0
      const ws = new WebSocket(`${wsBase}/ws`, {
        headers: { Cookie: client.session.cookie, Origin: base },
      })
      client.ws = ws
      client.connecting = true
      client.joined = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        ws.terminate()
        reject(new Error('join/init timed out'))
      }, 20_000)
      ws.on('open', () => {
        const page = dataset.pages[client.index % dataset.pages.length]!
        joinSentAt = performance.now()
        ws.send(
          JSON.stringify({
            type: 'join',
            canvasId: dataset.canvasId,
            clientId: client.clientId,
            name: `Room user ${client.index}`,
            kind: 'user',
            deferHtml: true,
            pageId: page.id,
          }),
        )
      })
      ws.on('message', (data: Buffer | string) => {
        const text = typeof data === 'string' ? data : data.toString('utf8')
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          parseErrors++
          return
        }
        const msg = asObj(parsed)
        if (!msg) return
        if (!settled && msg.type === 'init') {
          settled = true
          clearTimeout(timer)
          handleMessage(client, msg, text)
          client.connecting = false
          const ms = performance.now() - joinSentAt
          if (phase === 'initial') joinInitialSamples.push(ms)
          else joinReconnectSamples.push(ms)
          resolve(ms)
          return
        }
        if (!client.joined && msg.type !== 'init') return
        handleMessage(client, msg, text)
        void phase
      })
      ws.on('error', () => {
        if (!settled || client.expectClose) return
        wsErrors++
      })
      ws.on('close', (code: number) => {
        if (client.ws !== ws) return
        const wasJoined = client.joined
        closeCodes[String(code)] = (closeCodes[String(code)] ?? 0) + 1
        client.ws = null
        client.joined = false
        client.connecting = false
        connected.delete(client)
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error(`closed ${code} before init`))
          return
        }
        if (client.expectClose) {
          client.expectClose = false
          return
        }
        if (wasJoined) {
          unexpectedDisconnects++
          if (notes.length < 40) notes.push(`unexpected close ${code} on client ${client.index}`)
          void recoverClient(client)
        }
      })
    })
  }

  async function recoverClient(client: ClientState): Promise<void> {
    await sleep(1000).catch(() => undefined)
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await connectClient(client, 'unplanned')
        return
      } catch (error) {
        if (notes.length < 40) notes.push(`recover client ${client.index}: ${String(error)}`)
        await sleep(500)
      }
    }
  }

  // ------------------------------------------------------------------ broadcast/presence helpers
  function registerBroadcast(
    op: string,
    type: string,
    matches: (msg: JsonObject) => boolean,
  ): PendingBroadcast | undefined {
    if (!recording) return undefined
    const pending: PendingBroadcast = {
      op,
      type,
      sentAt: performance.now(),
      ackedAt: null,
      remaining: connected.size,
      lastArrival: 0,
      done: false,
      received: new Set(),
      matches,
    }
    // connected may change only on unexpected closes; snapshot now
    pendingBroadcasts.set(++pendingBroadcastSeq, pending)
    return pending
  }
  function finishBroadcast(pending: PendingBroadcast): void {
    if (pending.done) return
    pending.done = true
    for (const [key, value] of pendingBroadcasts) {
      if (value === pending) {
        pendingBroadcasts.delete(key)
        break
      }
    }
    if (pending.ackedAt === null || pending.remaining > 0) return
    broadcastTotal++
    const latency = pending.lastArrival - pending.ackedAt
    broadcastAll.push(latency)
    broadcastEndToEnd.push(pending.lastArrival - pending.sentAt)
    const list = broadcastByType.get(pending.type) ?? []
    list.push(latency)
    broadcastByType.set(pending.type, list)
  }
  function ackBroadcast(pending: PendingBroadcast | undefined, ackedAt: number): void {
    if (!pending) return
    pending.ackedAt = ackedAt
    if (pending.remaining === 0) finishBroadcast(pending)
  }
  function cancelBroadcast(pending: PendingBroadcast | undefined): void {
    if (!pending) return
    pending.done = true
    for (const [key, value] of pendingBroadcasts) {
      if (value === pending) {
        pendingBroadcasts.delete(key)
        break
      }
    }
  }

  function sendPresence(client: ClientState, message: { type: PresenceType } & Record<string, unknown>): void {
    if (!client.joined || client.ws?.readyState !== WebSocket.OPEN) return
    if (recording) {
      if (connected.size <= 1) return
      let state = presenceSenders.get(client.clientId)
      if (!state) {
        state = { records: [] }
        presenceSenders.set(client.clientId, state)
      }
      const record: PresenceRecord = {
        type: message.type,
        sentAt: performance.now(),
        remaining: connected.size - 1,
        lastArrival: 0,
        sent: 0,
        done: false,
      }
      state.records.push(record)
      presenceActive.push(record)
      presenceSent++
    }
    client.ws.send(JSON.stringify(message))
  }

  // ------------------------------------------------------------------ HTTP mutation runner
  async function perform(
    client: ClientState,
    op: string,
    method: string,
    pathname: string,
    body: unknown,
    match?: { type: string; matches: (msg: JsonObject) => boolean },
    timeoutMs = 20_000,
  ): Promise<Reply> {
    const pending = match ? registerBroadcast(op, match.type, match.matches) : undefined
    const started = performance.now()
    const reply = await client.session.call(method, pathname, body, timeoutMs)
    const ended = performance.now()
    if (reply.ok) {
      if (recording) {
        httpTotal++
        httpOk++
        httpAll.push(ended - started)
        const list = httpSamples.get(op) ?? []
        list.push(ended - started)
        httpSamples.set(op, list)
      }
      ackBroadcast(pending, ended)
      return reply
    }
    cancelBroadcast(pending)
    if (reply.status >= 300 || reply.status === 0) {
      if (reply.status !== 0) {
        httpStatuses[String(reply.status)] = (httpStatuses[String(reply.status)] ?? 0) + 1
        httpErrorCount++
        if (httpErrors.length < 20) httpErrors.push(`${op}: HTTP ${reply.status} ${reply.text.slice(0, 180)}`)
      } else if (reply.error?.startsWith('TimeoutError')) {
        httpTimeouts++
        if (httpErrors.length < 20) httpErrors.push(`${op}: timeout`)
      } else {
        requestExceptions++
        if (httpErrors.length < 20) httpErrors.push(`${op}: ${reply.error ?? 'request failed'}`)
      }
    }
    return reply
  }

  // ------------------------------------------------------------------ connect the room
  const connectAll = async (phase: 'initial' | 'reconnect', indices: number[]) => {
    const results = await Promise.allSettled(indices.map((index) => connectClient(clients[index]!, phase)))
    for (const [i, result] of results.entries()) {
      if (result.status === 'fulfilled') continue
      if (phase === 'initial') joinInitialErrors++
      else joinReconnectErrors++
      if (notes.length < 40) notes.push(`join ${phase} client ${indices[i]}: ${String(result.reason)}`)
    }
  }
  await connectAll(
    'initial',
    clients.map((client) => client.index),
  )
  if (connected.size !== clients.length) {
    throw new Error(`only ${connected.size}/${clients.length} clients joined: ${notes.join('; ')}`)
  }
  // ------------------------------------------------------------------ sampling helpers
  const resourceSamples: ResourceSample[] = []
  const resourceStart = performance.now()
  const nodePid = options.nodePid
  let childPid = options.rustPidValue
  if (mode === 'rust' && nodePid && !childPid) {
    childPid = await rustPid(nodePid).catch(() => undefined)
  }
  let previousNode: { at: number; cpu: number } | null = null
  let previousRust: { at: number; cpu: number } | null = null
  let previousGenerator: { at: number; cpu: number } | null = null
  const sampleController = new AbortController()
  let generatorCpu: number | null = null
  const generatorSamples: number[] = []
  const resourceLoop = async () => {
    while (!sampleController.signal.aborted) {
      const at = performance.now()
      const sample: ResourceSample = { t: at - resourceStart }
      const load1 = loadavg()[0] ?? 0
      if (load1 > loadDuringMax1) loadDuringMax1 = load1
      if (nodePid) {
        const usage = await readUsage(nodePid).catch(() => undefined)
        if (usage) {
          sample.nodeRssMb = Math.round((usage.rssBytes / 1024 ** 2) * 100) / 100
          if (previousNode && at > previousNode.at) {
            const pct = ((usage.cpuSeconds - previousNode.cpu) / ((at - previousNode.at) / 1000)) * 100
            if (Number.isFinite(pct) && pct >= 0) sample.nodeCpuPct = Math.round(pct * 100) / 100
          }
          previousNode = { at, cpu: usage.cpuSeconds }
        }
      }
      if (childPid) {
        const usage = await readUsage(childPid).catch(() => undefined)
        if (usage) {
          sample.rustRssMb = Math.round((usage.rssBytes / 1024 ** 2) * 100) / 100
          if (previousRust && at > previousRust.at) {
            const pct = ((usage.cpuSeconds - previousRust.cpu) / ((at - previousRust.at) / 1000)) * 100
            if (Number.isFinite(pct) && pct >= 0) sample.rustCpuPct = Math.round(pct * 100) / 100
          }
          previousRust = { at, cpu: usage.cpuSeconds }
        }
      }
      const gen = process.cpuUsage()
      const genTotal = (gen.user + gen.system) / 1e6
      if (previousGenerator && at > previousGenerator.at) {
        const pct = ((genTotal - previousGenerator.cpu) / ((at - previousGenerator.at) / 1000)) * 100
        if (Number.isFinite(pct) && pct >= 0) {
          generatorCpu = Math.round(pct * 100) / 100
          generatorSamples.push(generatorCpu)
        }
      }
      previousGenerator = { at, cpu: genTotal }
      resourceSamples.push(sample)
      await sleep(1000, undefined, { signal: sampleController.signal }).catch(() => undefined)
    }
  }

  let pgClient: pg.Client | null = null
  if (options.pgUrl) {
    pgClient = new pg.Client({ connectionString: options.pgUrl })
    await pgClient.connect()
  }
  const dbState = { samples: 0, connectionsMax: 0, activeMax: 0, waitingLocksMax: 0 }
  const dbLoop = async () => {
    if (!pgClient) return
    while (!sampleController.signal.aborted) {
      try {
        const result = await pgClient.query<{ connections: number; active: number; locks: number }>(
          `select count(*)::int as connections,
                  count(*) filter (where state = 'active')::int as active,
                  count(*) filter (where wait_event_type = 'Lock')::int as locks
             from pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid()`,
        )
        const row = result.rows[0]
        if (row) {
          dbState.samples++
          dbState.connectionsMax = Math.max(dbState.connectionsMax, row.connections)
          dbState.activeMax = Math.max(dbState.activeMax, row.active)
          dbState.waitingLocksMax = Math.max(dbState.waitingLocksMax, row.locks)
        }
      } catch (error) {
        if (notes.length < 40) notes.push(`db sample: ${String(error)}`)
      }
      await sleep(500, undefined, { signal: sampleController.signal }).catch(() => undefined)
    }
  }

  const healthSecret =
    mode === 'rust' && options.versionsFile ? readFileSync(options.versionsFile).subarray(8, 72).toString('latin1') : ''
  const health = {
    samples: 0,
    bytesStart: null as number | null,
    bytesPeak: null as number | null,
    bytesEnd: null as number | null,
    canvasesPeak: null as number | null,
    loadsPeak: null as number | null,
    evictions: null as number | null,
    reloadsAfterDoubt: null as number | null,
    uncertainPeak: null as number | null,
    queueDepthPeak: null as number | null,
    queueWaitMsPeak: null as number | null,
    queueMaxDepth: null as number | null,
    queueMaxWaitMs: null as number | null,
  }
  const healthLoop = async () => {
    if (!healthSecret) return
    while (!sampleController.signal.aborted) {
      try {
        const res = await fetch(`${base}/internal/canvas-owner/health`, {
          headers: { 'x-diazo-secret': healthSecret },
          signal: AbortSignal.timeout(2000),
        })
        if (res.ok) {
          const body = asObj(await res.json())
          if (body) {
            health.samples++
            const bytes = asNumber(body.bytes) ?? null
            if (health.bytesStart === null) health.bytesStart = bytes
            health.bytesPeak = Math.max(health.bytesPeak ?? 0, bytes ?? 0)
            health.bytesEnd = bytes
            health.canvasesPeak = Math.max(health.canvasesPeak ?? 0, asNumber(body.canvases) ?? 0)
            health.loadsPeak = Math.max(health.loadsPeak ?? 0, asNumber(body.loads) ?? 0)
            health.evictions = asNumber(body.evictions) ?? health.evictions
            health.reloadsAfterDoubt = asNumber(body.reloadsAfterDoubt) ?? health.reloadsAfterDoubt
            health.uncertainPeak = Math.max(health.uncertainPeak ?? 0, asNumber(body.uncertain) ?? 0)
            const queues = asObj(body.queues)
            if (queues) {
              health.queueDepthPeak = Math.max(health.queueDepthPeak ?? 0, asNumber(queues.depth) ?? 0)
              health.queueWaitMsPeak = Math.max(health.queueWaitMsPeak ?? 0, asNumber(queues.maxWaitMs) ?? 0)
              health.queueMaxDepth = Math.max(health.queueMaxDepth ?? 0, asNumber(queues.maxDepth) ?? 0)
              health.queueMaxWaitMs = Math.max(health.queueMaxWaitMs ?? 0, asNumber(queues.waitMs) ?? 0)
            }
          }
        }
      } catch (error) {
        if (notes.length < 40) notes.push(`health sample: ${String(error)}`)
      }
      await sleep(1000, undefined, { signal: sampleController.signal }).catch(() => undefined)
    }
  }

  // ------------------------------------------------------------------ workers
  const workerAbort = new AbortController()
  const workerSignal = workerAbort.signal
  const workers: Promise<void>[] = []
  const pause = async (ms: number) => {
    await sleep(ms, undefined, { signal: workerSignal }).catch(() => undefined)
  }
  const randomBetween = (min: number, max: number) => min + Math.random() * (max - min)
  const hotFrameIds = dataset.hotFrameIds
  const frameById = new Map(dataset.frames.map((frame) => [frame.id, frame]))
  const pageIds = dataset.pages.map((page) => page.id)
  const frameName = (id: string) => frameById.get(id)?.name ?? id

  const HOT_FIELDS = ['x', 'y', 'width', 'height', 'rotation', 'z', 'name'] as const
  for (let w = 0; w < HOT_FIELDS.length; w++) {
    const field = HOT_FIELDS[w]!
    const session = clients[w % clients.length]!
    workers.push(
      (async () => {
        while (!workerSignal.aborted) {
          const frameId = hotFrameIds[Math.floor(Math.random() * hotFrameIds.length)]!
          const n = nextSeq()
          let value: string | number
          if (field === 'x') value = 100 + n * 7.13
          else if (field === 'y') value = 200 + n * 3.17
          else if (field === 'width') value = 720 + n * 0.5
          else if (field === 'height') value = 520 + n * 0.5
          else if (field === 'rotation') value = (((n * 37) % 1790) + 10) / 10
          else if (field === 'z') value = n
          else value = `Hot ${frameName(frameId)} ${field} ${n}`
          const reply = await perform(
            session,
            'hot-patch',
            'PATCH',
            `/api/frames/${frameId}`,
            { [field]: value },
            {
              type: 'frame:updated',
              matches: (msg) => {
                if (msg.type !== 'frame:updated') return false
                const frame = asObj(msg.frame)
                return frame?.id === frameId && frame[field] === value
              },
            },
          )
          if (reply.ok) {
            let byFrame = expectations.hot.get(field)
            if (!byFrame) {
              byFrame = new Map()
              expectations.hot.set(field, byFrame)
            }
            byFrame.set(frameId, value)
          }
          await pause(randomBetween(280, 480))
        }
      })(),
    )
  }

  // Agent substitute: one HTML frame edit a second, outside the agent (60-9 is not in this pass).
  if (agentRunCount === 0) {
    const session = clients[clients.length - 1]!
    workers.push(
      (async () => {
        while (!workerSignal.aborted) {
          const frameId = hotFrameIds[Math.floor(Math.random() * hotFrameIds.length)]!
          const n = nextSeq()
          const marker = `room50-agent-${n}`
          const html = roomFrameHtml(n, ROOM50.htmlBytes, `<!--${marker}-->`)
          const reply = await perform(
            session,
            'agent-substitute',
            'PATCH',
            `/api/frames/${frameId}`,
            { html },
            {
              type: 'frame:updated',
              matches: (msg) => {
                if (msg.type !== 'frame:updated') return false
                const frame = asObj(msg.frame)
                return frame?.id === frameId && asString(frame.html)?.includes(marker) === true
              },
            },
          )
          if (reply.ok) expectations.hotHtml.set(frameId, marker)
          await pause(randomBetween(850, 1150))
        }
      })(),
    )
  }

  // Cold frames: each worker owns a partition, so every frame's fields have one writer.
  const COLD_WORKERS = 4
  for (let w = 0; w < COLD_WORKERS; w++) {
    const session = clients[(w + 8) % clients.length]!
    const partition = dataset.coldFrameIds.filter((_, index) => index % COLD_WORKERS === w)
    workers.push(
      (async () => {
        let cursor = w * 37
        while (!workerSignal.aborted) {
          cursor = (cursor + 1) % partition.length
          const frameId = partition[cursor]!
          const field = (['x', 'y', 'name'] as const)[nextSeq() % 3]!
          const n = nextSeq()
          const value =
            field === 'x' ? 150 + n * 5.17 : field === 'y' ? 250 + n * 2.31 : `Cold ${frameName(frameId)} ${n}`
          const reply = await perform(
            session,
            'cold-patch',
            'PATCH',
            `/api/frames/${frameId}`,
            { [field]: value },
            {
              type: 'frame:updated',
              matches: (msg) => {
                if (msg.type !== 'frame:updated') return false
                const frame = asObj(msg.frame)
                return frame?.id === frameId && frame[field] === value
              },
            },
          )
          if (reply.ok) {
            let byField = expectations.cold.get(frameId)
            if (!byField) {
              byField = new Map()
              expectations.cold.set(frameId, byField)
            }
            byField.set(field, value)
          }
          await pause(randomBetween(500, 760))
        }
      })(),
    )
  }

  // Creates and deletes: keep a small queue of live frames; delete the oldest when full.
  {
    const session = clients[12]!
    const createdQueue: { id: string; name: string; x: number; y: number }[] = []
    workers.push(
      (async () => {
        while (!workerSignal.aborted) {
          const n = nextSeq()
          const name = `Load frame ${n}`
          const x = 1000 + n * 3
          const y = 3000 + n * 2
          const reply = await perform(
            session,
            'frame-create',
            'POST',
            `/api/canvases/${dataset.canvasId}/frames`,
            {
              name,
              pageId: pageIds[n % pageIds.length]!,
              x,
              y,
              width: 720,
              height: 520,
              html: roomFrameHtml(n, 4096),
            },
            {
              type: 'frame:created',
              matches: (msg) => {
                if (msg.type !== 'frame:created') return false
                return asObj(msg.frame)?.name === name
              },
            },
          )
          if (reply.ok) {
            const frame = asObj(reply.json)
            const id = asString(frame?.id)
            if (id) {
              const entry = { id, name, x, y }
              createdQueue.push(entry)
              expectations.createdAlive.set(id, { name, x, y })
            }
          }
          if (createdQueue.length > 4) {
            const old = createdQueue.shift()!
            const deleted = await perform(session, 'frame-delete', 'DELETE', `/api/frames/${old.id}`, undefined, {
              type: 'frame:deleted',
              matches: (msg) => msg.type === 'frame:deleted' && asString(msg.frameId) === old.id,
            })
            if (deleted.ok) {
              expectations.createdAlive.delete(old.id)
              expectations.deletedFrames.add(old.id)
            }
          }
          await pause(randomBetween(700, 1000))
        }
      })(),
    )
  }

  // Pages: add a temporary page, paint page 1, remove the temporary page and rename page 4.
  {
    const session = clients[13]!
    workers.push(
      (async () => {
        while (!workerSignal.aborted) {
          const n = nextSeq()
          const tempId = `room50-temp-${n}`
          const tempName = `Temp page ${n}`
          const beforeAdd = expectations.pages.map((page) => ({ id: page.id, name: page.name }))
          const addReply = await perform(
            session,
            'page-add',
            'PUT',
            `/api/canvases/${dataset.canvasId}/pages`,
            { pages: [...beforeAdd, { id: tempId, name: tempName }], expectedPages: beforeAdd },
            {
              type: 'canvas:pages',
              matches: (msg) =>
                msg.type === 'canvas:pages' && asArray(msg.pages).some((raw) => asObj(raw)?.name === tempName),
            },
          )
          if (addReply.ok)
            expectations.pages = [...expectations.pages, { id: tempId, name: tempName, background: null }]
          await pause(350)
          const color = `#${(0x100000 + ((n * 7919) % 0xdfffff)).toString(16).slice(0, 6)}`
          const page4NameBeforeRename = expectations.pages.find((page) => page.id === pageIds[pageIds.length - 1])?.name
          const bgReply = await perform(
            session,
            'page-background',
            'PUT',
            `/api/canvases/${dataset.canvasId}/pages/${pageIds[0]}/background`,
            { color },
            {
              type: 'canvas:pages',
              matches: (msg) =>
                msg.type === 'canvas:pages' &&
                asArray(msg.pages).some((raw) => asObj(raw)?.id === pageIds[0] && asObj(raw)?.background === color) &&
                asArray(msg.pages).some(
                  (raw) => asObj(raw)?.id === pageIds[pageIds.length - 1] && asObj(raw)?.name === page4NameBeforeRename,
                ),
            },
          )
          if (bgReply.ok) expectations.pages[0]!.background = color
          await pause(300)
          const renamed = `Page ${dataset.pages.length} v${n}`
          const base = expectations.pages
            .filter((page) => page.id !== tempId)
            .map((page) =>
              page.id === pageIds[pageIds.length - 1]
                ? { id: page.id, name: renamed }
                : { id: page.id, name: page.name },
            )
          const current = expectations.pages.map((page) => ({ id: page.id, name: page.name }))
          const removeReply = await perform(
            session,
            'page-remove',
            'PUT',
            `/api/canvases/${dataset.canvasId}/pages`,
            { pages: base, expectedPages: current },
            {
              type: 'canvas:pages',
              matches: (msg) =>
                msg.type === 'canvas:pages' && asArray(msg.pages).some((raw) => asObj(raw)?.name === renamed),
            },
          )
          if (removeReply.ok) {
            expectations.pages = expectations.pages
              .filter((page) => page.id !== tempId)
              .map((page) => (page.id === pageIds[pageIds.length - 1] ? { ...page, name: renamed } : page))
          }
          await pause(7000)
        }
      })(),
    )
  }

  // Guides: add one guide on a page, remove the previous one.
  {
    const session = clients[14]!
    let previous: string | undefined
    workers.push(
      (async () => {
        while (!workerSignal.aborted) {
          const n = nextSeq()
          const id = `room50-guide-${n}`
          const pageId = pageIds[n % pageIds.length]!
          const axis: 'v' | 'h' = n % 2 === 0 ? 'v' : 'h'
          const at = 100 + (n % 400) * 3
          const putReply = await perform(
            session,
            'guide-put',
            'PUT',
            `/api/canvases/${dataset.canvasId}/guides/${id}`,
            { pageId, axis, at },
            {
              type: 'guide',
              matches: (msg) => {
                if (msg.type !== 'guide' || asString(msg.id) !== id) return false
                const guide = asObj(msg.guide)
                return guide !== undefined && asNumber(guide.at) === at
              },
            },
          )
          if (putReply.ok) expectations.guides.set(id, { id, pageId, axis, at })
          if (previous) {
            const old = previous
            const delReply = await perform(
              session,
              'guide-delete',
              'DELETE',
              `/api/canvases/${dataset.canvasId}/guides/${old}`,
              undefined,
              {
                type: 'guide',
                matches: (msg) => msg.type === 'guide' && asString(msg.id) === old && msg.guide === null,
              },
            )
            if (delReply.ok) {
              expectations.guides.delete(old)
              expectations.expectedGuideDeleted.add(old)
            }
          }
          previous = id
          await pause(4500)
        }
      })(),
    )
  }

  // Tokens: add a temporary token, update the first seeded token, delete the temporary one.
  {
    const session = clients[15]!
    workers.push(
      (async () => {
        while (!workerSignal.aborted) {
          const n = nextSeq()
          const temp = `--room-temp-${n}`
          const previousFixed = expectations.fixedTokenValue
          const addReply = await perform(
            session,
            'token-add',
            'POST',
            `/api/canvases/${dataset.canvasId}/tokens`,
            { name: temp, type: 'color', value: '#123456' },
            {
              type: 'tokens',
              matches: (msg) =>
                msg.type === 'tokens' &&
                asArray(msg.tokens).some((raw) => asObj(raw)?.name === temp) &&
                asArray(msg.tokens).some(
                  (raw) => asObj(raw)?.name === '--color-room-0' && asObj(raw)?.value === previousFixed,
                ),
            },
          )
          if (addReply.ok) {
            const color = `#${(0x200000 + ((n * 3331) % 0xdfffff)).toString(16).slice(0, 6)}`
            const updateReply = await perform(
              session,
              'token-update',
              'PUT',
              `/api/canvases/${dataset.canvasId}/tokens/--color-room-0`,
              { value: color },
              {
                type: 'tokens',
                matches: (msg) =>
                  msg.type === 'tokens' &&
                  asArray(msg.tokens).some(
                    (raw) => asObj(raw)?.name === '--color-room-0' && asObj(raw)?.value === color,
                  ) &&
                  asArray(msg.tokens).some((raw) => asObj(raw)?.name === temp),
              },
            )
            if (updateReply.ok) expectations.fixedTokenValue = color
            await pause(300)
            const delReply = await perform(
              session,
              'token-delete',
              'DELETE',
              `/api/canvases/${dataset.canvasId}/tokens/${temp}`,
              undefined,
              {
                type: 'tokens',
                matches: (msg) =>
                  msg.type === 'tokens' && !asArray(msg.tokens).some((raw) => asObj(raw)?.name === temp),
              },
            )
            void delReply
          }
          await pause(13000)
        }
      })(),
    )
  }

  // Guidelines: alternate content edits and metadata edits, preserving the other fields.
  {
    const session = clients[16]!
    const names = dataset.guidelines
    workers.push(
      (async () => {
        let n = 0
        while (!workerSignal.aborted) {
          n++
          const name = names[n % names.length]!
          const meta = expectations.guidelineMeta.get(name) ?? { title: `Guide ${name}`, x: 0, y: 0 }
          if (n % 2 === 0) {
            const marker = `room50-guideline-${nextSeq()}`
            const markdown = guideMarkdown(name, 4 * 1024, marker)
            const reply = await perform(
              session,
              'guideline-update',
              'PUT',
              `/api/canvases/${dataset.canvasId}/guidelines/${name}`,
              { markdown, title: meta.title, x: meta.x, y: meta.y },
              {
                type: 'guidelines',
                matches: (msg) => {
                  if (msg.type !== 'guidelines' || asString(msg.name) !== name) return false
                  const doc = asObj(msg.doc)
                  return doc !== undefined && (asString(doc.markdown)?.includes(marker) ?? false)
                },
              },
            )
            if (reply.ok) expectations.guidelineMarkers.set(name, marker)
          } else {
            const title = `Guide ${name} ${nextSeq()}`
            const x = 200 + n * 13
            const y = 160 + n * 17
            const reply = await perform(
              session,
              'guideline-meta',
              'PUT',
              `/api/canvases/${dataset.canvasId}/guidelines/${name}`,
              { title, x, y },
              {
                type: 'guidelines',
                matches: (msg) => {
                  if (msg.type !== 'guidelines' || asString(msg.name) !== name) return false
                  const doc = asObj(msg.doc)
                  return doc !== undefined && doc.title === title && doc.x === x && doc.y === y
                },
              },
            )
            if (reply.ok) expectations.guidelineMeta.set(name, { title, x, y })
          }
          await pause(3500)
        }
      })(),
    )
  }

  // Comments: a canvas comment and its reply.
  {
    const session = clients[17]!
    workers.push(
      (async () => {
        while (!workerSignal.aborted) {
          const n = nextSeq()
          const root = `Room load comment ${n}`
          const replyText = `Room load reply ${n}`
          const pageId = pageIds[n % pageIds.length]!
          const reply = await perform(
            session,
            'comment-create',
            'POST',
            `/api/canvases/${dataset.canvasId}/comments`,
            { pageId, x: 120 + (n % 900), y: 140 + (n % 700), text: root },
            {
              type: 'comment',
              matches: (msg) => {
                if (msg.type !== 'comment') return false
                const comment = asObj(msg.comment)
                if (!comment || comment.text !== root) return false
                return !asArray(comment.replies).length
              },
            },
          )
          if (reply.ok) {
            const id = asString(asObj(reply.json)?.id)
            if (id) {
              await pause(250)
              const replyReply = await perform(
                session,
                'comment-reply',
                'POST',
                `/api/comments/${id}/replies`,
                { text: replyText },
                {
                  type: 'comment',
                  matches: (msg) => {
                    if (msg.type !== 'comment') return false
                    const comment = asObj(msg.comment)
                    if (!comment) return false
                    if (comment.text === replyText) return true
                    return asArray(comment.replies).some((raw) => asObj(raw)?.text === replyText)
                  },
                },
              )
              expectations.recentComments.push({ root, reply: replyReply.ok ? replyText : undefined })
              if (expectations.recentComments.length > 10) expectations.recentComments.shift()
            }
          }
          await pause(1600)
        }
      })(),
    )
  }

  // ------------------------------------------------------------------ frames:load bursts and presence loops
  const loadBurstClients = () => clients.slice(0, 8)
  async function framesLoadBurst(round: number): Promise<void> {
    const selected = loadBurstClients()
    await Promise.allSettled(
      selected.map(async (client) => {
        if (!client.joined || !client.ws || client.ws.readyState !== WebSocket.OPEN) return
        const targetPageIndex = (client.index + round + 1) % pageIds.length
        const targetPage = pageIds[targetPageIndex]!
        const expectedIds = dataset.frames.filter((frame) => frame.pageId === targetPage).map((frame) => frame.id)
        const usePageId = (client.index + round) % 2 === 0
        const expected = new Set(usePageId ? expectedIds : expectedIds.slice(0, 80))
        const started = performance.now()
        const promise = new Promise<void>((resolve, reject) => {
          const waiter: LoadAwaiter = {
            expected,
            seen: new Set(),
            resolve: () => {
              clearTimeout(waiter.timer)
              if (client.loadAwaiter === waiter) client.loadAwaiter = undefined
              resolve()
            },
            reject,
            timer: undefined as unknown as NodeJS.Timeout,
          }
          waiter.timer = setTimeout(() => {
            if (client.loadAwaiter === waiter) client.loadAwaiter = undefined
            reject(new Error('frames:load timed out'))
          }, 15_000)
          client.loadAwaiter = waiter
        })
        const message = usePageId
          ? { type: 'frames:load', pageId: targetPage }
          : { type: 'frames:load', frameIds: [...expected] }
        client.ws.send(JSON.stringify(message))
        try {
          await promise
          if (recording) framesLoadSamples.push(performance.now() - started)
        } catch (error) {
          if (recording) framesLoadErrors++
          if (notes.length < 40) notes.push(`frames:load client ${client.index}: ${String(error)}`)
          const awaiter = client.loadAwaiter
          if (awaiter) {
            clearTimeout(awaiter.timer)
            client.loadAwaiter = undefined
          }
        }
      }),
    )
  }

  const presenceAbort = new AbortController()
  const presenceSignal = presenceAbort.signal
  const presenceLoops: Promise<void>[] = []
  const startPresence = () => {
    for (const client of clients) {
      presenceLoops.push(
        (async () => {
          let n = 0
          while (!presenceSignal.aborted) {
            await sleep(randomBetween(250, 450), undefined, { signal: presenceSignal }).catch(() => undefined)
            if (presenceSignal.aborted) return
            n++
            sendPresence(client, {
              type: 'cursor',
              x: client.index * 19 + ((n * 37) % 900),
              y: 40 + ((n * 53) % 700),
            })
          }
        })(),
        (async () => {
          while (!presenceSignal.aborted) {
            await sleep(randomBetween(1400, 2600), undefined, { signal: presenceSignal }).catch(() => undefined)
            if (presenceSignal.aborted) return
            sendPresence(client, {
              type: 'viewport',
              viewport: {
                x: Math.random() * 200,
                y: Math.random() * 120,
                zoom: 0.7 + Math.random() * 0.8,
                width: 1440,
                height: 900,
                pageId: pageIds[Math.floor(Math.random() * pageIds.length)]!,
              },
            })
          }
        })(),
        (async () => {
          while (!presenceSignal.aborted) {
            await sleep(randomBetween(3500, 8500), undefined, { signal: presenceSignal }).catch(() => undefined)
            if (presenceSignal.aborted) return
            const frameId = dataset.frames[Math.floor(Math.random() * dataset.frames.length)]!.id
            sendPresence(client, { type: 'editing', frameId: Math.random() < 0.25 ? null : frameId })
          }
        })(),
        (async () => {
          while (!presenceSignal.aborted) {
            await sleep(randomBetween(7000, 15000), undefined, { signal: presenceSignal }).catch(() => undefined)
            if (presenceSignal.aborted) return
            const frameId = hotFrameIds[Math.floor(Math.random() * hotFrameIds.length)]!
            sendPresence(client, {
              type: 'frame:drag',
              frameId,
              x: 100 + Math.random() * 300,
              y: 200 + Math.random() * 200,
              width: 720,
              height: 520,
              rotation: 0,
            })
          }
        })(),
      )
    }
  }

  const broadcastSweep = setInterval(() => {
    const now = performance.now()
    for (const pending of [...pendingBroadcasts.values()]) {
      if (pending.done) continue
      if (pending.ackedAt !== null && now - pending.ackedAt > 3000) {
        pending.done = true
        broadcastMissed++
        broadcastMissingDeliveries += pending.remaining
        if (notes.length < 40) notes.push(`broadcast missed: ${pending.op} ${pending.remaining} client(s)`)
        for (const [key, value] of pendingBroadcasts) {
          if (value === pending) {
            pendingBroadcasts.delete(key)
            break
          }
        }
      }
    }
    const stillActive: PresenceRecord[] = []
    for (const record of presenceActive) {
      if (record.done) continue
      if (now - record.sentAt > 3000) {
        record.done = true
        presenceMissed++
        presenceMissingDeliveries += record.remaining
        if (notes.length < 40) notes.push(`presence missed: ${record.type} ${record.remaining} client(s)`)
      } else stillActive.push(record)
    }
    presenceActive = stillActive
  }, 250)

  // Real agent runs: notice the frame carrying the marker as soon as it is committed.
  const agentLoop = async () => {
    if (!pgClient || agentSamples.length === 0) return
    while (!sampleController.signal.aborted) {
      for (const sample of agentSamples) {
        if (sample.appliedMs !== null) continue
        const runtime = agentRuntime.get(sample.marker)!
        if (runtime.releasePerf === null) continue
        const row = (
          await pgClient
            .query<{ html: string }>('select html from frames where id = $1', [sample.frameId])
            .catch(() => undefined)
        )?.rows[0]
        if (row?.html.includes(`<!--${sample.marker}-->`)) {
          sample.appliedMs = Math.round((performance.now() - runtime.releasePerf) * 1000) / 1000
          expectations.hotHtml.set(sample.frameId, sample.marker)
        }
      }
      await sleep(25, undefined, { signal: sampleController.signal }).catch(() => undefined)
    }
  }

  // ------------------------------------------------------------------ warmup and stable phase
  await sleep(warmupSec * 1000)
  const samplers = [resourceLoop(), dbLoop(), healthLoop(), agentLoop()]
  recording = true
  startPresence()
  const stableStarted = performance.now()
  const agentTimers = agentSamples.map((sample, index) =>
    setTimeout(
      () => {
        const runtime = agentRuntime.get(sample.marker)!
        runtime.releasePerf = performance.now()
        sample.releasedAtMs = Math.round((runtime.releasePerf - stableStarted) * 100) / 100
        writeFileSync(path.join(agentGateDir, sample.marker), `go ${sample.releasedAtMs}\n`)
      },
      Math.round(durationSec * 1000 * (0.2 + (0.4 * index) / Math.max(1, agentSamples.length - 1))),
    ),
  )
  const burstIntervalMs = Math.max(8_000, Math.min(15_000, (durationSec * 1000) / 5))
  const burstLoop = (async () => {
    let round = 0
    while (!workerAbort.signal.aborted) {
      await framesLoadBurst(round)
      round++
      await sleep(burstIntervalMs, undefined, { signal: workerAbort.signal }).catch(() => undefined)
    }
  })()
  await sleep(durationSec * 1000)
  for (const timer of agentTimers) clearTimeout(timer)
  workerAbort.abort()
  await Promise.allSettled(workers)
  presenceAbort.abort()
  await Promise.allSettled(presenceLoops)
  await Promise.allSettled([burstLoop])
  const stableDuration = (performance.now() - stableStarted) / 1000
  const presenceSentAtStableEnd = presenceSent

  // let the last broadcasts and presence messages land, then stop recording
  const drainDeadline = performance.now() + 4500
  while (performance.now() < drainDeadline) {
    if (pendingBroadcasts.size === 0 && presenceActive.filter((record) => !record.done).length === 0) break
    await sleep(100)
  }
  recording = false
  for (const pending of [...pendingBroadcasts.values()]) {
    pending.done = true
    broadcastMissed++
    broadcastMissingDeliveries += pending.remaining
    pendingBroadcasts.delete(pendingBroadcastSeq)
  }
  for (const record of presenceActive) {
    if (record.done) continue
    record.done = true
    presenceMissed++
    presenceMissingDeliveries += record.remaining
  }
  clearInterval(broadcastSweep)

  // Real agent runs: wait for each run to finish and its edit to reach every client.
  if (agentSamples.length && pgClient) {
    for (const sample of agentSamples) {
      const runtime = agentRuntime.get(sample.marker)!
      if (runtime.releasePerf === null) {
        sample.detail = 'gate was never opened'
        continue
      }
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline) {
        const runRow = (
          await pgClient.query<{ state: string; error: string | null }>('select state, error from runs where id = $1', [
            sample.runId,
          ])
        ).rows[0]
        const frameRow = (
          await pgClient.query<{ html: string }>('select html from frames where id = $1', [sample.frameId])
        ).rows[0]
        const html = frameRow?.html ?? ''
        if (sample.appliedMs === null && html.includes(`<!--${sample.marker}-->`)) {
          sample.appliedMs = Math.round((performance.now() - runtime.releasePerf) * 1000) / 1000
          expectations.hotHtml.set(sample.frameId, sample.marker)
        }
        sample.runState = runRow?.state ?? null
        sample.runError = runRow?.error ?? null
        const terminal = ['needs_review', 'done', 'failed', 'cancelled'].includes(sample.runState ?? '')
        if (terminal && sample.appliedMs !== null && sample.deliveredClients === clients.length) break
        await sleep(25)
      }
      const runFrames = (
        await pgClient.query<{ n: number }>('select count(*)::int as n from run_frames where run_id = $1', [
          sample.runId,
        ])
      ).rows[0]?.n
      sample.ok =
        sample.appliedMs !== null &&
        (sample.runState === 'needs_review' || sample.runState === 'done') &&
        sample.runError === null &&
        sample.deliveredClients === clients.length &&
        (runFrames ?? 0) > 0
      if (!sample.ok) {
        sample.detail = `state=${sample.runState} error=${sample.runError} applied=${sample.appliedMs} clients=${sample.deliveredClients}/${clients.length} runFrames=${runFrames ?? 0}`
      }
      notes.push(
        `agent ${sample.runId}: ${sample.ok ? 'ok' : 'FAILED'} applied=${sample.appliedMs} ms clients=${sample.deliveredClients}/${clients.length} lastClient=${sample.lastClientMs} ms state=${sample.runState}`,
      )
    }
  }

  // ------------------------------------------------------------------ snapshots and checks
  const finalState = {
    ok: false,
    apiMismatches: 0,
    dbMismatches: 0,
    clientMismatches: 0,
    clientsChecked: clients.length,
    framesChecked: 0,
    checks: 0,
    samples: [] as string[],
  }
  const mismatch = (kind: string, detail: string) => {
    if (finalState.samples.length < 30) finalState.samples.push(`${kind}: ${detail}`)
  }
  for (const sample of agentSamples) {
    if (sample.ok) continue
    finalState.apiMismatches++
    mismatch('agent', `${sample.runId}: ${sample.detail ?? 'failed'}`)
  }

  async function readCanvas(): Promise<ApiCanvas> {
    const reply = await clients[0]!.session.get(`/api/canvases/${dataset.canvasId}`, 60_000)
    return must(reply, 'final canvas read') as ApiCanvas
  }

  function checkApi(canvas: ApiCanvas): void {
    const frames = new Map(canvas.frames.map((frame) => [frame.id, frame]))
    for (const [field, byFrame] of expectations.hot) {
      for (const [frameId, value] of byFrame) {
        finalState.checks++
        const frame = frames.get(frameId)
        if (!frame) {
          finalState.apiMismatches++
          mismatch('api', `hot ${frameId}.${field}: frame missing`)
          continue
        }
        const actual = (frame as unknown as JsonObject)[field]
        if (actual !== value) {
          finalState.apiMismatches++
          mismatch('api', `hot ${frameId}.${field}: expected ${String(value)} got ${String(actual)}`)
        }
      }
    }
    for (const [frameId, marker] of expectations.hotHtml) {
      finalState.checks++
      const frame = frames.get(frameId)
      if (!frame || !frame.html.includes(marker)) {
        finalState.apiMismatches++
        mismatch('api', `hot ${frameId}.html: marker ${marker} missing`)
      }
    }
    for (const [frameId, byField] of expectations.cold) {
      for (const [field, value] of byField) {
        finalState.checks++
        const frame = frames.get(frameId)
        if (!frame) {
          finalState.apiMismatches++
          mismatch('api', `cold ${frameId} missing`)
          continue
        }
        const actual = (frame as unknown as JsonObject)[field]
        if (actual !== value) {
          finalState.apiMismatches++
          mismatch('api', `cold ${frameId}.${field}: expected ${String(value)} got ${String(actual)}`)
        }
      }
    }
    for (const [id, expected] of expectations.createdAlive) {
      finalState.checks++
      const frame = frames.get(id)
      if (!frame || frame.name !== expected.name) {
        finalState.apiMismatches++
        mismatch('api', `created frame ${id} missing or renamed`)
      }
    }
    for (const id of expectations.deletedFrames) {
      finalState.checks++
      if (frames.has(id)) {
        finalState.apiMismatches++
        mismatch('api', `deleted frame ${id} is still present`)
      }
    }
    finalState.checks++
    const pagesActual = JSON.stringify(
      normalizeExpectedPages(canvas.pages ?? []).sort((a, b) => a.id.localeCompare(b.id)),
    )
    const pagesExpected = JSON.stringify([...expectations.pages].sort((a, b) => a.id.localeCompare(b.id)))
    if (pagesActual !== pagesExpected) {
      finalState.apiMismatches++
      mismatch('api', `pages differ: expected ${pagesExpected} got ${pagesActual}`)
    }
    finalState.checks++
    const guidesActual = guidesCanonical(canvas.guides)
    const guidesExpected = guidesCanonical([...expectations.guides.values()])
    if (guidesActual !== guidesExpected) {
      finalState.apiMismatches++
      mismatch('api', `guides differ: expected ${guidesExpected} got ${guidesActual}`)
    }
    finalState.checks++
    const tokens = canvas.tokens ?? []
    const expectedFixed = expectations.fixedTokenValue
    const actualFixed = tokens.find((token) => token.name === '--color-room-0')?.value
    const tempTokens = tokens.filter((token) => token.name.startsWith('--room-temp-'))
    if (actualFixed !== expectedFixed || tempTokens.length) {
      finalState.apiMismatches++
      mismatch('api', `tokens differ: fixed ${actualFixed} vs ${expectedFixed}, temp left ${tempTokens.length}`)
    }
    for (const [name, meta] of expectations.guidelineMeta) {
      finalState.checks++
      const doc = (canvas.guidelines ?? []).find((guideline) => guideline.name === name)
      if (!doc) {
        finalState.apiMismatches++
        mismatch('api', `guideline ${name} missing`)
        continue
      }
      const marker = expectations.guidelineMarkers.get(name)
      if (marker && !doc.markdown.includes(marker)) {
        finalState.apiMismatches++
        mismatch('api', `guideline ${name} markdown marker ${marker} missing`)
      }
      if ((doc.title ?? '') !== meta.title || (doc.x ?? 0) !== meta.x || (doc.y ?? 0) !== meta.y) {
        finalState.apiMismatches++
        mismatch(
          'api',
          `guideline ${name} meta differs: expected ${JSON.stringify(meta)} got ${JSON.stringify({ title: doc.title, x: doc.x, y: doc.y })}`,
        )
      }
    }
  }

  function compareClientShadows(canvas: ApiCanvas, label: string): void {
    const finalFrames = new Map(canvas.frames.map((frame) => [frame.id, frame]))
    const finalPages = pagesCanonical(canvas.pages)
    const finalTokens = tokensCanonical(canvas.tokens)
    const finalGuidelines = guidelinesCanonical(canvas.guidelines)
    const finalGuides = guidesCanonical(canvas.guides)
    for (const client of clients) {
      if (!client.joined) {
        finalState.clientMismatches++
        mismatch('client', `${label} client ${client.index} not joined`)
        continue
      }
      if (client.frames.size !== finalFrames.size) {
        finalState.clientMismatches++
        mismatch(
          'client',
          `${label} client ${client.index} has ${client.frames.size} frames, expected ${finalFrames.size}`,
        )
      }
      for (const [id, frame] of finalFrames) {
        finalState.framesChecked++
        const seen = client.frames.get(id)
        const expectedMeta = JSON.stringify(frameMeta(frame))
        if (!seen || JSON.stringify(seen) !== expectedMeta) {
          finalState.clientMismatches++
          mismatch('client', `${label} client ${client.index} frame ${id} differs`)
        }
      }
      finalState.checks++
      if (client.pages !== finalPages) {
        finalState.clientMismatches++
        mismatch('client', `${label} client ${client.index} pages differ`)
      }
      finalState.checks++
      if (client.tokens !== finalTokens) {
        finalState.clientMismatches++
        mismatch('client', `${label} client ${client.index} tokens differ`)
      }
      finalState.checks++
      if (client.guidelines !== finalGuidelines) {
        finalState.clientMismatches++
        mismatch('client', `${label} client ${client.index} guidelines differ`)
      }
      finalState.checks++
      if (client.guides !== finalGuides) {
        finalState.clientMismatches++
        mismatch('client', `${label} client ${client.index} guides differ`)
      }
    }
  }

  async function compareDb(canvas: ApiCanvas): Promise<{ mismatches: number; samples: string[] }> {
    if (!pgClient) return { mismatches: 0, samples: [] }
    let mismatches = 0
    const localSamples: string[] = []
    const sample = (detail: string) => {
      mismatches++
      if (localSamples.length < 20) localSamples.push(detail)
    }
    const frames = new Map(canvas.frames.map((frame) => [frame.id, frame]))
    const rows = await pgClient.query<{
      id: string
      page_id: string | null
      name: string
      x: number
      y: number
      width: number
      height: number
      hidden: boolean | null
      locked: boolean | null
      z: number | null
      rotation: number | null
      updated_at: string | number
      html: string
    }>(
      `select id, page_id, name, x, y, width, height, hidden, locked, z, rotation, updated_at, html
         from frames where canvas_id = $1`,
      [dataset.canvasId],
    )
    if (rows.rows.length !== canvas.frames.length)
      sample(`frames count ${rows.rows.length} vs API ${canvas.frames.length}`)
    for (const row of rows.rows) {
      const api = frames.get(row.id)
      if (!api) {
        sample(`frame ${row.id} in DB only`)
        continue
      }
      if (
        Number(row.updated_at) !== Number(api.updatedAt) ||
        row.name !== api.name ||
        row.page_id !== (api.pageId ?? null) ||
        row.x !== api.x ||
        row.y !== api.y ||
        row.width !== api.width ||
        row.height !== api.height ||
        (row.hidden === true) !== (api.hidden === true) ||
        (row.locked === true) !== (api.locked === true) ||
        (row.z ?? null) !== (api.z ?? null) ||
        (row.rotation ?? 0) !== (api.rotation ?? 0) ||
        row.html !== api.html
      ) {
        sample(`frame ${row.id} differs between DB and API`)
      }
    }
    const canvasRows = await pgClient.query<{ pages: unknown; guides: unknown }>(
      'select pages, guides from canvases where id = $1',
      [canvas.id],
    )
    const canvasRow = canvasRows.rows[0]
    if (!canvasRow) sample('canvas row missing in DB')
    else {
      if (pagesCanonical(canvasRow.pages) !== pagesCanonical(canvas.pages))
        sample('canvas pages differ between DB and API')
      if (guidesCanonical(canvasRow.guides) !== guidesCanonical(canvas.guides))
        sample('canvas guides differ between DB and API')
    }
    const tokenRows = await pgClient.query<{ name: string; type: string; value: string }>(
      'select name, type, value from design_tokens where canvas_id = $1 order by name',
      [dataset.canvasId],
    )
    if (
      JSON.stringify(tokenRows.rows) !==
      JSON.stringify(
        [...(canvas.tokens ?? [])]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(({ name, type, value }) => ({ name, type, value })),
      )
    ) {
      sample('design_tokens differ between DB and API')
    }
    const guidelineRows = await pgClient.query<{
      name: string
      markdown: string
      title: string | null
      x: number | null
      y: number | null
    }>('select name, markdown, title, x, y from guidelines where canvas_id = $1 order by name', [dataset.canvasId])
    const apiGuidelines = [...(canvas.guidelines ?? [])]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, markdown, title, x, y }) => ({ name, markdown, title: title ?? null, x: x ?? null, y: y ?? null }))
    if (JSON.stringify(guidelineRows.rows) !== JSON.stringify(apiGuidelines))
      sample('guidelines differ between DB and API')
    return { mismatches, samples: localSamples }
  }

  // Stable snapshot: API expectations, DB persistence and all 50 client shadows before reconnect.
  const stableCanvas = await readCanvas()
  checkApi(stableCanvas)
  compareClientShadows(stableCanvas, 'stable')
  let dbMismatches = 0
  if (pgClient) {
    const deadline = performance.now() + 5000
    let dbSamples: string[] = []
    for (;;) {
      const compared = await compareDb(stableCanvas)
      dbMismatches = compared.mismatches
      dbSamples = compared.samples
      if (dbMismatches === 0 || performance.now() > deadline) break
      await sleep(200)
    }
    if (dbMismatches > 0) for (const detail of dbSamples) mismatch('db', detail)
  }
  finalState.dbMismatches += dbMismatches

  // Fresh join reads the comment window to check the latest threads were committed.
  if (expectations.recentComments.length) {
    const verify = connectionsForVerify(
      clients[0]!.session,
      wsBase,
      dataset.canvasId,
      pageIds[0]!,
      `verify-${Date.now()}`,
    )
    try {
      const init = await verify
      const commentsJson = JSON.stringify(init.comments ?? [])
      for (const { root, reply } of expectations.recentComments) {
        finalState.checks++
        if (!commentsJson.includes(root)) {
          finalState.apiMismatches++
          mismatch('api', `comment root missing from init: ${root}`)
        }
        if (reply && !commentsJson.includes(reply)) {
          finalState.apiMismatches++
          mismatch('api', `comment reply missing from init: ${reply}`)
        }
      }
    } catch (error) {
      finalState.apiMismatches++
      mismatch('api', `verify join failed: ${String(error)}`)
    }
  }

  // ------------------------------------------------------------------ reconnect waves (no recording)
  const reconnectState = { waves: 0, closedClients: 0 }
  const reconnectWave = async (indices: number[]) => {
    reconnectState.waves++
    reconnectState.closedClients += indices.length
    for (const index of indices) {
      const client = clients[index]!
      if (client.ws && (client.ws.readyState === WebSocket.OPEN || client.ws.readyState === WebSocket.CONNECTING)) {
        client.expectClose = true
        client.ws.terminate()
      }
    }
    await sleep(1200)
    const stagger = indices.map(async (index) => {
      await sleep(Math.random() * 250)
      try {
        await connectClient(clients[index]!, 'reconnect')
      } catch (error) {
        joinReconnectErrors++
        if (notes.length < 40) notes.push(`reconnect client ${index}: ${String(error)}`)
      }
    })
    await Promise.allSettled(stagger)
    await sleep(500)
  }
  const half = clients.filter((client) => client.index % 2 === 1).map((client) => client.index)
  await reconnectWave(half)
  await reconnectWave(clients.map((client) => client.index))
  if (connected.size !== clients.length) {
    notes.push(`after reconnect only ${connected.size}/${clients.length} clients are connected`)
  }
  const finalCanvas = await readCanvas()
  compareClientShadows(finalCanvas, 'after-reconnect')

  finalState.ok =
    finalState.apiMismatches === 0 &&
    finalState.dbMismatches === 0 &&
    finalState.clientMismatches === 0 &&
    connected.size === clients.length

  // ------------------------------------------------------------------ stop sampling and collect
  sampleController.abort()
  await Promise.allSettled(samplers)
  if (pgClient) await pgClient.end().catch(() => undefined)
  for (const client of clients) {
    client.expectClose = true
    client.ws?.terminate()
  }

  // ------------------------------------------------------------------ build result
  const stats = (values: number[]): Stats => summarize(values)
  const byMap = (map: Map<string, number[]>): Record<string, Stats> => {
    const out: Record<string, Stats> = {}
    for (const [key, list] of map) out[key] = stats(list)
    return out
  }
  const nodeStats = processStats(resourceSamples, 'node')
  const rustStats = processStats(resourceSamples, 'rust')
  const generatorAvg = generatorSamples.length
    ? Math.round((generatorSamples.reduce((total, value) => total + value, 0) / generatorSamples.length) * 100) / 100
    : null

  const binarySha256 = options.binary ? createHash('sha256').update(readFileSync(options.binary)).digest('hex') : null
  const result: Room50Result = {
    schema: 1,
    mode,
    base,
    startedAt,
    durationSec: Math.round(stableDuration * 1000) / 1000,
    warmupSec,
    agent: agentSamples.length ? 'real-agent' : 'substitute-outside-agent',
    ...(agentSamples.length ? { agentRuns: agentSamples } : {}),
    build: {
      commit: options.commit ?? null,
      binary: options.binary ?? null,
      binarySha256,
    },
    dataset: {
      canvasId: dataset.canvasId,
      users: dataset.users.length,
      pages: dataset.pages.length,
      frames: dataset.frames.length,
      htmlBytes: dataset.htmlBytes,
      tokens: dataset.tokens.length,
      guidelines: dataset.guidelines.length,
      comments: dataset.comments.length,
    },
    machine: {
      cpus: cpus().length,
      totalMemBytes: totalmem(),
      platform: `${platform()} ${release()}`,
      loadBefore: machineLoadBefore,
      loadAfter: [loadavg()[0]!, loadavg()[1]!, loadavg()[2]!],
      loadDuringMax1,
    },
    throughput: {
      durationSec: Math.round(stableDuration * 1000) / 1000,
      httpEdits: httpTotal,
      editsPerSec: stableDuration > 0 ? Math.round((httpTotal / stableDuration) * 100) / 100 : 0,
      presenceMessages: presenceSentAtStableEnd,
      presencePerSec: stableDuration > 0 ? Math.round((presenceSentAtStableEnd / stableDuration) * 100) / 100 : 0,
    },
    http: {
      total: httpTotal,
      ok: httpOk,
      errors: httpErrorCount,
      timeouts: httpTimeouts,
      byStatus: httpStatuses,
      errorSamples: httpErrors,
      all: stats(httpAll),
      byOp: byMap(httpSamples),
    },
    broadcast: {
      total: broadcastTotal,
      missed: broadcastMissed,
      missingDeliveries: broadcastMissingDeliveries,
      all: stats(broadcastAll),
      endToEnd: stats(broadcastEndToEnd),
      byType: byMap(broadcastByType),
    },
    presence: {
      sent: presenceSent,
      completed: presenceCompleted,
      missed: presenceMissed,
      missingDeliveries: presenceMissingDeliveries,
      fanout: stats(presenceAll),
      byType: byMap(presenceByType),
    },
    framesLoad: {
      total: framesLoadSamples.length + framesLoadErrors,
      errors: framesLoadErrors,
      latency: stats(framesLoadSamples),
    },
    join: {
      initial: { n: joinInitialSamples.length, errors: joinInitialErrors, latency: stats(joinInitialSamples) },
      reconnect: { n: joinReconnectSamples.length, errors: joinReconnectErrors, latency: stats(joinReconnectSamples) },
    },
    reconnect: { ...reconnectState, closeCodes },
    db: options.pgUrl ? dbState : null,
    ownerHealth: healthSecret ? health : null,
    resources: {
      node: nodeStats,
      rust: rustStats,
      generatorCpuPct: generatorAvg,
      samples: resourceSamples,
    },
    finalState,
    errors: {
      unexpectedDisconnects,
      wsErrors,
      requestExceptions,
      parseErrors,
      notes,
    },
  }
  mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true })
  writeFileSync(options.out, JSON.stringify(result, null, 2))
  return result
}

function connectionsForVerify(
  session: Session,
  wsBase: string,
  canvasId: string,
  pageId: string,
  clientId: string,
): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws`, {
      headers: { Cookie: session.cookie, Origin: wsBase.replace(/^ws/, 'http') },
    })
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('verification join timed out'))
    }, 15_000)
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'join',
          canvasId,
          clientId,
          name: 'Room verify',
          kind: 'user',
          deferHtml: true,
          pageId,
        }),
      )
    })
    ws.on('message', (data: Buffer | string) => {
      const text = typeof data === 'string' ? data : data.toString('utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return
      }
      const msg = asObj(parsed)
      if (msg?.type !== 'init') return
      clearTimeout(timer)
      ws.close()
      resolve(msg)
    })
    ws.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function rerunFromFiles(files: string[]): Promise<Room50Result[]> {
  return files.map((file) => JSON.parse(readFileSync(file, 'utf8')) as Room50Result)
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: 'string' },
    out: { type: 'string' },
    mode: { type: 'string' },
    dataset: { type: 'string' },
    duration: { type: 'string' },
    warmup: { type: 'string' },
    'node-pid': { type: 'string' },
    'rust-pid': { type: 'string' },
    'versions-file': { type: 'string' },
    'pg-url': { type: 'string' },
    commit: { type: 'string' },
    binary: { type: 'string' },
    'agent-runs': { type: 'string' },
    'agent-gate-dir': { type: 'string' },
    count: { type: 'string' },
    rust: { type: 'string', multiple: true },
    node: { type: 'string', multiple: true },
    help: { type: 'boolean' },
  },
})
const command = positionals[0]
const base = values.base ?? ''
const out = values.out ?? ''
const numberOr = (raw: string | undefined, fallback: number) => {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`expected a positive number, got ${raw}`)
  return value
}

try {
  if (values.help || !command) {
    console.log(`usage:
  room50.ts seed --base <url> --out <dataset.json>
  room50.ts run --base <url> --mode rust|node --dataset <dataset.json> --out <result.json>
                [--duration 90] [--warmup 10] [--node-pid <pid>] [--rust-pid <pid>]
                [--versions-file <canvas-versions>] [--pg-url <database url>]
                [--commit <sha>] [--binary <diazo-server path>]
                [--agent-runs <n> --agent-gate-dir <dir>]
  room50.ts queue-agent --pg-url <database url> --dataset <dataset.json> [--count 2]
  room50.ts report --rust <r1.json,r2.json> --node <n1.json,n2.json> [--out <report.md>]`)
    process.exit(0)
  }
  if (command === 'seed') {
    if (!base || !out) throw new Error('seed needs --base and --out')
    await seed(base, out)
  } else if (command === 'queue-agent') {
    if (!values['pg-url'] || !values.dataset) throw new Error('queue-agent needs --pg-url and --dataset')
    await queueAgent({ pgUrl: values['pg-url'], datasetPath: values.dataset, count: numberOr(values.count, 2) })
  } else if (command === 'run') {
    const mode = values.mode
    if (mode !== 'rust' && mode !== 'node') throw new Error('run needs --mode rust|node')
    if (!base || !out || !values.dataset) throw new Error('run needs --base, --dataset and --out')
    const result = await runMeasure({
      base,
      mode,
      datasetPath: values.dataset,
      out,
      durationSec: numberOr(values.duration, ROOM50.durationSec),
      warmupSec: numberOr(values.warmup, ROOM50.warmupSec),
      nodePid: values['node-pid'] ? Number(values['node-pid']) : undefined,
      rustPidValue: values['rust-pid'] ? Number(values['rust-pid']) : undefined,
      versionsFile: values['versions-file'],
      pgUrl: values['pg-url'],
      commit: values.commit,
      binary: values.binary,
      agentRuns: values['agent-runs'] ? numberOr(values['agent-runs'], 0) : 0,
      agentGateDir: values['agent-gate-dir'],
    })
    console.log(
      `${mode} pass: HTTP ${result.http.ok}/${result.http.total} ok, p95 ${result.http.all.p95 ?? 'n/a'} ms; broadcast p95 ${result.broadcast.all.p95 ?? 'n/a'} ms (missed ${result.broadcast.missed}); presence p95 ${result.presence.fanout.p95 ?? 'n/a'} ms (missed ${result.presence.missed}); final ${result.finalState.ok ? 'ok' : 'DIFFERS'}`,
    )
    if (!result.finalState.ok) process.exitCode = 1
  } else if (command === 'report') {
    const rustFiles = (values.rust ?? []).flatMap((value) => value.split(',')).filter(Boolean)
    const nodeFiles = (values.node ?? []).flatMap((value) => value.split(',')).filter(Boolean)
    if (!rustFiles.length || !nodeFiles.length) throw new Error('report needs --rust and --node files')
    const rustResults = await rerunFromFiles(rustFiles)
    const nodeResults = await rerunFromFiles(nodeFiles)
    const comparison = compareResults(rustResults, nodeResults)
    const markdown = markdownComparison(comparison, [...rustResults, ...nodeResults])
    if (out) {
      mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
      writeFileSync(out, markdown + '\n')
      console.log(`report written to ${path.resolve(out)}`)
    }
    console.log(markdown)
    if (!comparison.criteriaMet) process.exitCode = 1
  } else {
    throw new Error(`unknown command ${command}`)
  }
} catch (error) {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
  process.exit(1)
}
