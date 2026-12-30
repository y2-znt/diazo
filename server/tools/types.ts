import type { z } from 'zod'
import type { Actor, Canvas, Frame } from '../../shared/types.ts'
import type { CanvasRole } from '../../shared/canvasRole.ts'
import type { FrameLint } from '../../shared/slopRules.ts'
import type { FramePlacement } from './placement.ts'
import type { OwnerRunCanvas } from '../ownerRun.ts'

/**
 * One canvas tool, defined once: what MCP clients list and call, and what the
 * resident agent is offered and runs. A caller (server/mcp.ts, server/resident.ts)
 * hands the handler a ToolContext; everything that belongs to one caller only
 * (MCP's feedback channel and nudges, a resident run's bookkeeping) reaches the
 * tool through that context, never through an import of the caller.
 * How to add a tool: docs/tools.md.
 */

/** Who calls a tool. */
export type ToolSurface = 'mcp' | 'resident'

/** The least access to the canvas a tool needs: read, comment, or change it. */
export type ToolAccess = CanvasRole

export interface ToolAnnotations {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

/** A block of a tool result, in MCP's shape; the resident converts images to its provider's. */
export type ToolBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

/** What a tool answers. */
export interface ToolReply {
  content: ToolBlock[]
  /** the frames a reply is about, for a client that draws a preview card (MCP's structuredContent) */
  structuredContent?: Record<string, unknown>
}

/** A refusal: MCP shows it as "Error: <message>", the resident as its tool error. */
export interface ToolFailure {
  error: string
}

export type ToolOutcome = ToolReply | ToolFailure

/** Rate buckets a caller may meter per user (MCP does; a resident run is metered as a run). */
export type RateBucket = 'search' | 'generate' | 'import'

/**
 * Notes a caller may add to a reply at the points a tool marks. Over MCP they
 * carry the human feedback channel and the workflow nudges (server/mcp.ts);
 * a resident run gets its feedback in its kickoff, so they do nothing there.
 */
export interface ToolNotes {
  /** after a change: hand the agent any human feedback waiting for it */
  feedback(reply: ToolReply, canvasId: string, actor: Actor): void
  /** after a read: say human feedback is waiting, without claiming it */
  feedbackNotice(reply: ToolReply, canvasId: string, actor?: Actor): void
  /** after a change: remind an agent that has not said what it is working on */
  status(reply: ToolReply, canvasId: string, actor: Actor): void
  /** after a design write: name the canvas's style guides the agent has not read */
  guidelines(reply: ToolReply, canvasId: string, actor: Actor): void
  /** the frames a reply is about, for a preview card */
  preview(reply: ToolReply, canvasId: string, frames: Frame[]): ToolReply
}

/**
 * What a resident run keeps across its calls (server/resident.ts, RunState):
 * the frames it changed and has not looked at since, its lint verdicts, the
 * work that counts as delivered, and its spend.
 */
export interface RunHooks {
  /** the canvas the run serves */
  readonly canvasId: string
  /** the account that pays for the run */
  payerId?: string
  /** the person who asked, when the run serves one */
  askerId?: string
  /** whether the model can see images */
  vision: boolean
  /** where a new frame goes when the model gives no position */
  placement?: FramePlacement
  /** a frame of the run's own changed: it counts as delivered and is unverified until looked at */
  frameChanged(frameId: string): void
  /** a frame is source material (an imported reference), or not */
  sourceFrame(frameId: string, source: boolean): void
  /** a source frame the run must look at before it finishes */
  verifyFrame(frameId: string): void
  /** lint a changed frame and phrase the verdict as a note ('' when lint could not run) */
  lintNote(frameId: string, actor: Actor): Promise<string>
  /** remember a lint verdict for the completion gate */
  lintResult(frameId: string, lint: FrameLint): void
  /** token writes that took */
  tokenWrites(count: number): void
  /** a page or frame arrangement write that took */
  arrangeWrite(): void
  /** images generated so far in this run */
  imagesGenerated(): number
  imageGenerated(): void
  /** the threads the run answered itself, and those it asked in and stopped */
  readonly threads: { repliedThreads: Set<string>; awaitingThreads: Set<string> }
  /** whether the run may read another canvas (the requester can open it) */
  canRead(canvasId: string): boolean
}

/** The caller of one tool call. */
export interface ToolContext {
  readonly surface: ToolSurface
  /** the account the call acts for: the MCP token's user, the resident run's payer */
  readonly userId?: string
  /** that account's display name, when the caller knows it */
  readonly userName?: string
  /** who acts: an MCP agent by the name it gave, the resident as its role */
  actor(agentName?: string): Actor
  /** the canvas, when the caller may act on it with `need` (the tool's access by default); else the refusal */
  canvas(canvasId: string, need?: CanvasRole): Canvas | ToolFailure
  /** the frame, likewise */
  frame(frameId: string, need?: CanvasRole): Frame | ToolFailure
  /** the refusal for a canvas that went away between the check and the write */
  noCanvas(canvasId: string): ToolFailure
  /** the refusal for a frame that went away between the check and the write */
  noFrame(frameId: string): ToolFailure
  /** presence: a canvas-scoped call counts as the agent arriving */
  arrive(canvasId: string, agentName?: string): void
  /** whether a metered call may go ahead now */
  allow(bucket: RateBucket, key: string | undefined): boolean
  /** an agent's status line changed: over MCP it feeds that agent's own run (server/externalRuns.ts) */
  statusChanged(canvasId: string, actor: Actor, status: string): void
  /** the connecting client's name, when the caller knows it */
  clientName?(): Promise<string | undefined>
  readonly notes: ToolNotes
  /** a resident run's bookkeeping; absent over MCP */
  readonly run?: RunHooks
  /** the Rust owner this run edits through, under CANVAS_OWNER=rust */
  readonly owner?: OwnerRunCanvas
}

/** One shared tool. `input` is the zod shape MCP registers and validates; the resident's schema is built from it. */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string
  title: string
  description: string
  /** MCP's `_meta` for the tool (a preview card template), when it has one */
  mcpMeta?: Record<string, unknown>
  /** a rule only the resident follows, appended to the description it reads */
  residentNote?: string
  input: S
  /** parameters a resident run already has, hidden from its schema and filled from its context */
  residentOmits?: readonly string[]
  /** parameters only the resident is offered */
  residentInput?: z.ZodRawShape
  annotations: ToolAnnotations
  access: ToolAccess
  handler(ctx: ToolContext, input: ToolInput<S>): ToolOutcome | Promise<ToolOutcome>
}

/** A handler's input: the parsed MCP shape, plus whatever the resident alone is offered. */
export type ToolInput<S extends z.ZodRawShape> = z.objectOutputType<S, z.ZodTypeAny> & Record<string, unknown>
