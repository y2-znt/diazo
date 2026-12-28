import type Anthropic from '@anthropic-ai/sdk'
import { createHash, randomBytes } from 'node:crypto'
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { and, eq, isNull } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { db } from './db/index.ts'
import { agentJobs } from './db/schema.ts'
import type { CallAnswer, LoopHost, LoopOutcome, Pause, TurnReport } from './agentLoop.ts'
import {
  CALL_ID,
  DONE,
  HALT,
  JOBS_PATH,
  nextAnswerSchema,
  openAnswerSchema,
  type OpenAnswer,
  type ProgressBatch,
  type ProgressEvent,
  type SettleRequest,
} from './jobContract.ts'

/**
 * The canvas side of one run, seen from a worker (docs/runs.md, Modes): the
 * loop's host over HTTP. A request the web process did not answer (it is down,
 * restarting, or the answer got lost) is sent again, the same one, until it
 * answers or the run is no longer this worker's.
 */

/** Text waits this long for more of it before it is sent. */
const TEXT_BATCH_MS = 100
/** The most events of one batch. */
const BATCH_EVENTS = 1_000
/** One request waits this long; the same one sent again joins the first. */
const REQUEST_TIMEOUT_MS = 60_000
const RETRY_FIRST_MS = 200
const RETRY_MAX_MS = 5_000
/** A request that goes unanswered is said at once, then this often. */
const SAY_AGAIN_MS = 60_000
/** the web process restarting, or a proxy in front of it */
const TRY_AGAIN = new Set([408, 425, 429, 502, 503, 504])
/** this worker has no access to the run any more */
const REFUSED = new Set([401, 403, 410])

const rpcAnswerSchema = z.object({ result: z.unknown(), error: z.object({ message: z.string() }).optional() })

/** The run is over for this worker: stopped, settled, or another one's. */
class JobOver extends Error {
  constructor() {
    super('the run is over')
  }
}

/** What came of sending a request once. */
type Sent = { answer: unknown } | { status: number; page?: boolean } | { unanswered: string }

/** Why a request got no answer. Its code or its name: the message of an error
 *  may quote the request. */
function whyNot(err: unknown): string {
  const { cause, name } = err as { cause?: { code?: unknown }; name?: string }
  if (typeof cause?.code === 'string') return cause.code
  return name === 'TimeoutError' ? `nothing for ${REQUEST_TIMEOUT_MS / 1000} s` : (name ?? 'unknown')
}

const isJson = (res: Response) => /^application\/json\b/i.test(res.headers.get('content-type') ?? '')

/** A tool result as the model's protocol has it. */
function toolResult(id: string, result: CallToolResult): Anthropic.ToolResultBlockParam {
  const content = result.content.flatMap(
    (block): Extract<Anthropic.ToolResultBlockParam['content'], unknown[]>[number][] => {
      if (block.type === 'text') return [{ type: 'text', text: block.text }]
      if (block.type !== 'image') return []
      const media_type = block.mimeType as Anthropic.Base64ImageSource['media_type']
      return [{ type: 'image', source: { type: 'base64', media_type, data: block.data } }]
    },
  )
  const [only] = content
  return {
    type: 'tool_result',
    tool_use_id: id,
    content: content.length === 1 && only?.type === 'text' ? only.text : content,
    ...(result.isError ? { is_error: true } : {}),
  }
}

export class JobClient implements LoopHost {
  private readonly loop = new AbortController()
  /** no request is worth sending any more */
  private readonly gone = new AbortController()
  readonly signal = this.loop.signal
  /** the status the web process, or something in front of it, refused this
   *  worker with */
  refused: number | undefined
  private outbox: ProgressEvent[] = []
  private batches = 0
  /** sent, and not answered yet: the same batch is sent until it is */
  private batch: ProgressBatch | undefined
  private sending: Promise<void> | undefined
  private textTimer: ReturnType<typeof setTimeout> | undefined
  /** text went out during the current model turn */
  private streamed = false
  /** requests with an id, counted: no two of a job share one */
  private requests = 0

  private constructor(
    private readonly id: string,
    private readonly runId: string,
    private readonly base: string,
    private readonly token: string,
  ) {}

  /** Get access to a run this worker holds the lease of. Being able to write
   *  the row is what gives it; the database keeps a hash of the token only. */
  static async access(webUrl: string, runId: string, owner: string): Promise<JobClient> {
    const id = nanoid()
    const token = randomBytes(32).toString('base64url')
    const tokenHash = createHash('sha256').update(token).digest('hex')
    await db.insert(agentJobs).values({ id, runId, owner, tokenHash, createdAt: Date.now() })
    return new JobClient(id, runId, `${webUrl}${JOBS_PATH}/${id}`, token)
  }

  async open(): Promise<OpenAnswer> {
    return openAnswerSchema.parse(await this.post('open', {}))
  }

  async refreshChatgpt(): Promise<void> {
    const result = rpcAnswerSchema.parse(await this.post('refresh-chatgpt', {}))
    if (result.error) throw new Error(result.error.message)
  }

  /** Give the access up when the web process never opened the run with it, and
   *  so does not know it. */
  async discard(): Promise<void> {
    await db.delete(agentJobs).where(and(eq(agentJobs.id, this.id), isNull(agentJobs.state), isNull(agentJobs.endedAt)))
  }

  /** The run is no longer this worker's: whatever is under way is dropped. */
  drop() {
    this.stop()
    this.gone.abort()
  }

  /** End the loop, and nothing else: `end` can still say why. */
  stop() {
    clearTimeout(this.textTimer)
    this.loop.abort()
  }

  over(): boolean {
    return this.signal.aborted
  }

  text(delta: string) {
    this.streamed = true
    const last = this.outbox.at(-1)
    if (last?.type === 'text') last.text += delta
    else this.outbox.push({ type: 'text', text: delta })
    this.textTimer ??= setTimeout(() => {
      this.textTimer = undefined
      /* what fails here is tried again by the next request, which reports it */
      void this.flush().catch(() => {})
    }, TEXT_BATCH_MS)
  }

  interrupted(attempt: number) {
    this.outbox.push({ type: 'interrupted', attempt })
    void this.flush().catch(() => {})
  }

  async turn({ content, usage }: TurnReport): Promise<void> {
    /* a transport that could not stream has its words sent in one piece */
    const words = this.streamed
      ? ''
      : content.flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join('\n')
    this.streamed = false
    if (words.trim()) this.outbox.push({ type: 'text', text: words })
    this.outbox.push({ type: 'turn', ...(usage ? { usage } : {}) })
    await this.unlessOver(this.flush())
  }

  async call(block: Anthropic.ToolUseBlockParam): Promise<CallAnswer> {
    await this.flush()
    const id = this.requestId(block.id)
    const answer = rpcAnswerSchema.parse(
      await this.post('mcp', {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: block.name, arguments: block.input ?? {}, _meta: { [CALL_ID]: id } },
      }),
    )
    if (answer.error) throw new Error(`${block.name}: ${answer.error.message}`)
    const result = CallToolResultSchema.parse(answer.result)
    const halt = result._meta?.[HALT]
    return {
      result: toolResult(block.id, result),
      ...(typeof halt === 'string' ? { halt } : {}),
      ...(result._meta?.[DONE] === true ? { done: true } : {}),
    }
  }

  async next({ stopReason, words }: Pause): Promise<string | undefined> {
    await this.flush()
    return nextAnswerSchema.parse(await this.post('next', { id: this.requestId('next'), stopReason, words })).nudge
  }

  async settle({ error, ...outcome }: LoopOutcome): Promise<void> {
    await this.end({
      ...outcome,
      ...(error ? { error: { kind: error.kind, message: error.message.slice(0, 2_000) } } : {}),
    })
  }

  /** The last request. An answer that got lost leaves the access closed, which
   *  says the same thing: the run is settled. */
  async end(outcome: SettleRequest): Promise<void> {
    /* words that cannot be sent do not keep the run from being settled */
    await this.flush().catch(() => {})
    await this.unlessOver(this.post('settle', outcome, this.gone.signal))
  }

  private async unlessOver(work: Promise<unknown>): Promise<void> {
    try {
      await work
    } catch (err) {
      if (!(err instanceof JobOver)) throw err
    }
  }

  private requestId(name: string): string {
    return `${++this.requests}.${name}`
  }

  /** Send what is waiting, one numbered batch at a time. A batch that is not
   *  taken goes first the next time. */
  private flush(): Promise<void> {
    clearTimeout(this.textTimer)
    this.textTimer = undefined
    this.sending ??= (async () => {
      while (this.batch || this.outbox.length > 0) {
        this.batch ??= { n: ++this.batches, events: this.outbox.splice(0, BATCH_EVENTS) }
        await this.post('progress', this.batch)
        this.batch = undefined
      }
    })().finally(() => (this.sending = undefined))
    return this.sending
  }

  private async post(verb: string, body: unknown, until: AbortSignal = this.signal): Promise<unknown> {
    const request = JSON.stringify(body)
    let saidAt: number | undefined
    for (let attempt = 0; ; attempt++) {
      if (until.aborted) throw new JobOver()
      const sent = await this.send(verb, request, until)
      if ('unanswered' in sent) {
        if (until.aborted) throw new JobOver()
        if (saidAt === undefined || Date.now() - saidAt >= SAY_AGAIN_MS) {
          console.warn(`[worker] ${this.asking(verb)}: no answer (${sent.unanswered}), trying again`)
          saidAt = Date.now()
        }
        await pause(Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(attempt, 10)), until)
        continue
      }
      if (saidAt !== undefined) console.log(`[worker] ${this.asking(verb)}: answered again`)
      if ('answer' in sent) return sent.answer
      if (REFUSED.has(sent.status)) {
        this.refused = sent.status
        this.drop()
        throw new JobOver()
      }
      throw new Error(`the web process answered ${sent.status}${sent.page ? ', not in JSON,' : ''} to ${verb}`)
    }
  }

  /** What a log says of a request: never its token, nor what it carries. */
  private asking(verb: string): string {
    return `run ${this.runId}, ${verb} at ${new URL(this.base).origin}`
  }

  private async send(verb: string, body: string, until: AbortSignal): Promise<Sent> {
    let res: Response
    try {
      res = await fetch(`${this.base}/${verb}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body,
        /* a login page is no answer, and the token is for one address only */
        redirect: 'manual',
        signal: AbortSignal.any([until, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      })
    } catch (err) {
      return { unanswered: whyNot(err) }
    }
    if (TRY_AGAIN.has(res.status)) return { unanswered: String(res.status) }
    if (!res.ok) return { status: res.status }
    /* another server's page: the address is wrong, or something stands before it */
    if (!isJson(res)) return { status: res.status, page: true }
    /* the body can break off: the process died while it answered */
    return res.json().then(
      (answer: unknown) => ({ answer }),
      () => ({ unanswered: 'cut short' }),
    )
  }
}

/** Wait before the next try; `until` cuts it short. */
function pause(ms: number, until: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      until.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    until.addEventListener('abort', done, { once: true })
  })
}
