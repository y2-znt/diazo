import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Client } from './harness.ts'

/**
 * A model that says what the test wants: a small local HTTP server speaking
 * the Chat Completions protocol, connected to an account as a custom provider
 * (the server under test needs DOOP_CUSTOM_PROVIDER_PRIVATE_HOSTS). It speaks
 * the Messages API too, to stand in for the server's own tier (`tierEnv`), the
 * one whose tasks are metered. Each request of the agent loop goes to `reply`
 * with the conversation so far; a reply is text, tool calls or both. Resolve
 * it later to hold a turn open.
 */

export interface StubCall {
  name: string
  args: Record<string, unknown>
}

export interface StubReply {
  text?: string
  calls?: StubCall[]
}

export interface StubTurn {
  /** the model it was asked as */
  model: string
  /** the system prompt */
  system: string
  /** the first user message: what the agent was asked, with its context */
  kickoff: string
  /** what came after it: the assistant's calls and the tools' results, as text */
  since: string[]
  /** the tools on offer */
  tools: string[]
  /** the images of the first user message, as data URLs */
  images: string[]
  /** how hard it was told to think, when the request says */
  effort?: string
}

/** Thrown by a script: the model answers with this HTTP status (500 for any
 *  other error). */
export class StubRefusal extends Error {
  constructor(readonly status: number) {
    super(`refused with ${status}`)
  }
}

export type StubScript = (turn: StubTurn) => StubReply | Promise<StubReply>

interface WireMessage {
  role: string
  content?: string | { type: string; text?: string; image_url?: { url: string } }[] | null
  tool_calls?: { function: { name: string; arguments: string } }[]
}

function textOf(message: WireMessage): string {
  const said =
    typeof message.content === 'string'
      ? message.content
      : (message.content ?? []).map((part) => part.text ?? '').join('\n')
  const called = (message.tool_calls ?? []).map((call) => `${call.function.name}(${call.function.arguments})`)
  return [said, ...called].filter(Boolean).join('\n')
}

function imagesOf(message: WireMessage | undefined): string[] {
  if (!message || !Array.isArray(message.content)) return []
  return message.content.flatMap((part) => (part.image_url ? [part.image_url.url] : []))
}

type StubCallSent = StubCall & { id: string }

/** One protocol the stub speaks: how a request reads and how a reply is written. */
interface Wire {
  read: (body: string) => StubTurn
  write: (res: http.ServerResponse, reply: StubReply, calls: StubCallSent[]) => void
}

const chatCompletions: Wire = {
  read(body) {
    const { model, messages, tools, reasoning_effort } = JSON.parse(body) as {
      model: string
      messages: WireMessage[]
      tools?: { function: { name: string } }[]
      reasoning_effort?: string
    }
    const [system, kickoff, ...since] = messages.map(textOf)
    return {
      model,
      system: system ?? '',
      kickoff: kickoff ?? '',
      since,
      tools: (tools ?? []).map((tool) => tool.function.name),
      images: imagesOf(messages[1]),
      ...(reasoning_effort ? { effort: reasoning_effort } : {}),
    }
  },
  write(res, reply, calls) {
    const tool_calls = calls.map(({ id, name, args }) => ({
      id,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    }))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        model: 'stub-1',
        usage: { prompt_tokens: 100, completion_tokens: 10 },
        choices: [
          {
            finish_reason: calls.length ? 'tool_calls' : 'stop',
            message: { content: reply.text ?? null, ...(calls.length ? { tool_calls } : {}) },
          },
        ],
      }),
    )
  },
}

interface MessagesBlock {
  type: string
  text?: string
  name?: string
  input?: unknown
  content?: string | MessagesBlock[]
  source?: { media_type: string; data: string }
}

const blocksOf = (content: string | MessagesBlock[] | undefined): MessagesBlock[] =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : (content ?? [])

function wordsOf(content: string | MessagesBlock[] | undefined): string {
  return blocksOf(content)
    .map((block) =>
      block.type === 'tool_use'
        ? `${block.name}(${JSON.stringify(block.input)})`
        : block.type === 'tool_result'
          ? wordsOf(block.content)
          : (block.text ?? ''),
    )
    .filter(Boolean)
    .join('\n')
}

const messagesApi: Wire = {
  read(body) {
    const { model, system, messages, tools } = JSON.parse(body) as {
      model: string
      system?: string | MessagesBlock[]
      messages: { content: string | MessagesBlock[] }[]
      tools?: { name: string }[]
    }
    const [kickoff, ...since] = messages.map((message) => wordsOf(message.content))
    return {
      model,
      system: wordsOf(system),
      kickoff: kickoff ?? '',
      since,
      tools: (tools ?? []).map((tool) => tool.name),
      images: blocksOf(messages[0]?.content).flatMap(({ source }) =>
        source ? [`data:${source.media_type};base64,${source.data}`] : [],
      ),
    }
  },
  write(res, reply, calls) {
    const message = { id: 'msg_stub', type: 'message', role: 'assistant', model: 'stub-1', content: [] }
    const blocks = [
      ...(reply.text ? [{ start: { type: 'text', text: '' }, delta: { type: 'text_delta', text: reply.text } }] : []),
      ...calls.map(({ id, name, args }) => ({
        start: { type: 'tool_use', id, name, input: {} },
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) },
      })),
    ]
    const events = [
      { type: 'message_start', message: { ...message, usage: { input_tokens: 100, output_tokens: 1 } } },
      ...blocks.flatMap(({ start, delta }, index) => [
        { type: 'content_block_start', index, content_block: start },
        { type: 'content_block_delta', index, delta },
        { type: 'content_block_stop', index },
      ]),
      {
        type: 'message_delta',
        delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' },
        usage: { output_tokens: 10 },
      },
      { type: 'message_stop' },
    ]
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  },
}

export class StubModel {
  readonly turns: StubTurn[] = []
  private script: StubScript = () => ({ text: 'Nothing to say.' })
  private calls = 0
  private readonly server: http.Server

  private constructor() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      const wire = req.url?.endsWith('/messages') ? messagesApi : chatCompletions
      req.on('end', () => void this.answer(wire, Buffer.concat(chunks).toString('utf8'), res))
    })
  }

  static async start(port = 0): Promise<StubModel> {
    const stub = new StubModel()
    await new Promise<void>((resolve) => stub.server.listen(port, '127.0.0.1', resolve))
    return stub
  }

  /** What it answers from now on. */
  says(script: StubScript) {
    this.script = script
  }

  private get origin(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  /** The environment of a server whose own tier runs on this model: what
   *  people without an account of their own ask on, a task at a time. It sees
   *  images, as every model of that tier does. */
  tierEnv(): Record<string, string> {
    return { DOOP_AGENT_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'stub', ANTHROPIC_BASE_URL: this.origin }
  }

  /** Connect it to this person's account, as the provider their asks run on.
   *  Text only unless `vision`: a card then needs no screenshot (and no
   *  Chrome) to finish. `efforts`: the levels its models take, none by default. */
  async connect(
    client: Client,
    {
      vision = false,
      name = 'Stub model',
      models = ['stub-1'],
      efforts,
    }: { vision?: boolean; name?: string; models?: string[]; efforts?: string[] } = {},
  ): Promise<void> {
    const res = await client.post('/api/custom-providers', {
      name,
      apiType: 'openai-chat',
      baseUrl: `${this.origin}/v1`,
      apiKey: 'stub',
      models: models.map((id) => ({ id, vision, ...(efforts ? { efforts } : {}) })),
    })
    if (res.status !== 200) throw new Error(`could not connect the stub model: ${res.status} ${await res.text()}`)
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  private async answer(wire: Wire, body: string, res: http.ServerResponse) {
    const turn = wire.read(body)
    this.turns.push(turn)
    try {
      const reply = await this.script(turn)
      const calls = (reply.calls ?? []).map((call) => ({ ...call, id: `stub_${++this.calls}_${process.pid}` }))
      wire.write(res, reply, calls)
    } catch (err) {
      res.writeHead(err instanceof StubRefusal ? err.status : 500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : 'stub failed' } }))
    }
  }
}

/** A turn that never answers: the run stays mid-flight until it is cut. */
export const hang = () => new Promise<StubReply>(() => {})
