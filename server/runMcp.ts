import type Anthropic from '@anthropic-ai/sdk'
import type { Request, Response } from 'express'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { finishRequestWork, holdRequestWork } from './requestWork.ts'
import { CallToolRequestSchema, ListToolsRequestSchema, type ContentBlock } from '@modelcontextprotocol/sdk/types.js'

/**
 * The tools of one run over MCP, for a model loop that runs outside this
 * process: a desktop connection, the Gemini cloud worker, a worker
 * (docs/runs.md, Modes). Stateless: each request stands alone, and the
 * caller has checked that it may use this run.
 */

export interface RunToolCall {
  name: string
  input: Record<string, unknown>
  /** what the client sent along with the call */
  meta: Record<string, unknown>
}

export interface RunToolAnswer {
  result: Pick<Anthropic.ToolResultBlockParam, 'content' | 'is_error'>
  meta?: Record<string, unknown>
}

function mcpContent(content: Anthropic.ToolResultBlockParam['content']): ContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return (content ?? []).flatMap((block): ContentBlock[] => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }]
    if (block.type === 'image' && block.source.type === 'base64')
      return [{ type: 'image', data: block.source.data, mimeType: block.source.media_type }]
    return []
  })
}

export async function serveRunTools(
  req: Request,
  res: Response,
  tools: readonly Anthropic.Tool[],
  call: (call: RunToolCall) => Promise<RunToolAnswer>,
  /** answer in plain JSON rather than an event stream */
  options: { json?: boolean } = {},
): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).end()
    return
  }
  const server = new Server({ name: 'doop', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.input_schema,
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const release = holdRequestWork(res)
    try {
      const { result, meta } = await call({
        name: params.name,
        input: params.arguments ?? {},
        meta: params._meta ?? {},
      })
      return { content: mcpContent(result.content), isError: !!result.is_error, ...(meta ? { _meta: meta } : {}) }
    } finally {
      release()
    }
  })
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    ...(options.json ? { enableJsonResponse: true } : {}),
  })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  try {
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } finally {
    finishRequestWork(res)
  }
}
