import { z } from 'zod'
import * as actions from '../actions.ts'
import * as task from '../taskOwner.ts'
import * as allowance from '../allowance.ts'
import { commentPeople, resolveCommentMentions, threadAuthorIds } from '../canvasPeople.ts'
import { recordAgentFeedback } from '../agentFeedback.ts'
import { mentionedRole } from '../../shared/agents.ts'
import { resolvePersonMentions, withoutAgentMentions, type Mentionable } from '../../shared/personMentions.ts'
import {
  AGENT_IDEA_CATEGORIES,
  AGENT_ISSUE_CATEGORIES,
  MAX_AGENT_FEEDBACK_CHARS,
  type AgentFeedbackCategory,
  type AgentFeedbackKind,
} from '../../shared/agentFeedback.ts'
import type { Actor, Canvas, ElementComment } from '../../shared/types.ts'
import { agentName, failure, isFailure, prettyJson, textReply } from './reply.ts'
import { WRITE, defineTool } from './define.ts'
import type { RunHooks, ToolContext, ToolDefinition, ToolFailure, ToolOutcome } from './types.ts'

/* Talking on a canvas: an agent's live status, comment threads, and notes to the Diazo team. */

/**
 * Post a resident agent's words into a thread on its canvas. Never metered:
 * the resident is the one working, so a reply from it is not a new request.
 * An @mention of an agent in the text becomes a plain name rather than being
 * queued, since the agent would otherwise be commanding itself (or a
 * colleague) through its own reply. `awaiting` marks the thread as waiting on
 * the person.
 */
export function replyInThread(
  canvasId: string,
  commentId: string,
  text: string,
  actor: Actor,
  runState: RunHooks['threads'],
  awaiting = false,
  /** the people it may tag (server/canvasPeople.ts commentPeople) */
  people: readonly Mentionable[] = [],
): { ok: true; reply: ElementComment } | { ok: false; error: string } {
  /* agents' @mentions become plain names; people's stay, and are emailed */
  const clean = withoutAgentMentions(text, people).trim()
  if (!clean) return { ok: false, error: 'empty reply' }
  const found = actions.findComment(commentId)
  if (!found || found.canvasId !== canvasId) return { ok: false, error: 'no such comment on this canvas' }
  const open = actions.openThread(commentId)
  if (!open) return { ok: false, error: 'thread resolved, or its frame is gone' }
  const reply = actions.replyToComment(
    commentId,
    clean,
    actor.name,
    undefined,
    'agent',
    resolvePersonMentions(clean, people),
  )
  if (!reply) return { ok: false, error: 'thread resolved meanwhile' }
  runState.repliedThreads.add(open.root.id)
  if (awaiting) runState.awaitingThreads.add(open.root.id)
  return { ok: true, reply }
}

/** The refusal for a comment that is not on the canvas, in the words each caller has always used. */
function noComment(ctx: ToolContext, commentId: string): ToolFailure {
  return failure(
    ctx.surface === 'resident' ? 'no such comment on this canvas' : `no comment with id ${commentId} on this canvas`,
  )
}

/** A comment of this canvas, or the refusal. */
function commentOn(ctx: ToolContext, canvasId: string, commentId: string): ElementComment | ToolFailure {
  const found = actions.findComment(commentId)
  return found && found.canvasId === canvasId ? found : noComment(ctx, commentId)
}

/**
 * A reply over MCP: tagged people are emailed, and an @mention of a resident
 * role is a new task for it, metered like a card and needing edit access, as
 * the REST reply route holds it.
 */
async function mcpReply(
  ctx: ToolContext,
  canvas: Canvas,
  found: ElementComment,
  commentId: string,
  body: string,
  agent: string,
): Promise<ToolOutcome> {
  if (!body.trim() || !actions.openThread(commentId)) return failure('thread resolved or empty text')
  /* people it tags are emailed; a person's name is never an agent's */
  const mentions = await resolveCommentMentions(canvas, body.trim(), { authorIds: threadAuthorIds(found) })
  /* an @mention commands the resident agent to change frames — the REST
     reply route holds comment-only visitors to the same rule */
  const commands = mentionedRole(mentions.roleText)
  if (commands && isFailure(ctx.canvas(canvas.id, 'edit')))
    return failure('asking an agent to change the canvas needs edit access')
  const actor = ctx.actor(agent)
  ctx.arrive(canvas.id, agent)
  /* A reply that @mentions a resident agent is a new command to the team,
     metered like a card; plain replies stay free. Mirrors the REST reply
     route so the meter is spent exactly once either way. */
  const payer = ctx.userId
  let gate: Awaited<ReturnType<typeof allowance.consumeResidentTask>> | undefined
  if (commands && payer) {
    gate = await allowance.consumeResidentTask(payer)
    if (!gate.ok)
      return failure(
        `resident task limit reached (${gate.used}/${gate.limit}) — connect a model account or retry later`,
      )
  }
  /* attributed to the agent, billed to the connecting user: the resident
     picks whose model account pays from the requester id, and without one
     it falls back to the canvas owner's — wrong on a shared canvas */
  const reply = actions.replyToComment(commentId, body, actor.name, payer, 'agent', mentions)
  if (!reply) {
    /* the thread closed while the meter was being written: give the task back */
    if (gate && payer) {
      await allowance
        .refundResidentTask(gate, payer)
        .catch((e) => console.error(`[mcp] could not refund a resident task for ${payer}:`, e))
    }
    return failure('thread resolved meanwhile')
  }
  const result = prettyJson(reply)
  ctx.notes.feedback(result, canvas.id, actor)
  return result
}

/** report_issue and share_feedback: both go to the Diazo team, never to the canvas. */
async function tellDiazoTeam(
  ctx: ToolContext,
  kind: AgentFeedbackKind,
  input: { category: AgentFeedbackCategory; message: string; tool?: string; canvas_id?: string; agent_name?: string },
): Promise<ToolOutcome> {
  const canvas = input.canvas_id ? ctx.canvas(input.canvas_id) : undefined
  if (isFailure(canvas)) return canvas
  const resident = ctx.surface === 'resident'
  const saved = await recordAgentFeedback({
    kind,
    source: ctx.surface,
    category: input.category,
    message: input.message,
    tool: input.tool,
    agentName: resident ? ctx.actor().name : input.agent_name,
    ...(resident ? {} : { client: await ctx.clientName?.() }),
    canvasId: input.canvas_id,
    userId: resident ? (ctx.userId ?? canvas?.ownerId) : ctx.userId,
  })
  if (!saved.ok) return failure(saved.error)
  return resident
    ? textReply('sent to the Diazo team — carry on with the task')
    : prettyJson({ ok: true, id: saved.id, note: 'Thanks — the Diazo team reads these. Carry on with your task.' })
}

const teamMessageFields = {
  tool: z.string().max(80).optional().describe('The Diazo tool involved, if any (e.g. "edit_frame_html").'),
  canvas_id: z.string().optional().describe('The canvas you were working on, if any.'),
  agent_name: agentName.optional(),
}

export const COMMENT_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'set_status',
    title: 'Set your live status',
    description:
      'Broadcast a one-line status of what you are working on right now — everyone viewing the canvas sees it live next to your name (e.g. "Sketching a mobile onboarding flow", "Fixing contrast on the pricing table"). Set it when you START a task, update it whenever your focus shifts to something new, and clear it with an empty string when you are done. Keep it under ~80 characters, present tense, specific.',
    access: 'edit',
    annotations: { ...WRITE, idempotentHint: true },
    input: {
      canvas_id: z.string(),
      status: z
        .string()
        .max(140)
        .describe('What you are working on, one line, present tense. Empty string clears your status.'),
      agent_name: agentName,
    },
    handler(ctx, { canvas_id, status, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      const actor = ctx.actor(agent_name)
      task.setAgentStatus(canvas.id, actor, status)
      ctx.statusChanged(canvas.id, actor, status)
      if (ctx.surface === 'resident') return textReply('ok')
      const reply = prettyJson({ ok: true, status: status.trim() || null })
      ctx.notes.feedback(reply, canvas.id, actor)
      return reply
    },
  }),
  defineTool({
    name: 'reply_to_comment',
    title: 'Reply to a comment',
    description:
      'Reply inside an element-comment thread on a canvas. The reply inherits the root comment’s element anchor, so an @mention in it gives the resident agent the same anchor the conversation is about. Writing does not resolve the thread — read the request with get_comments, make the change, then close it with resolve_comment. If the text @mentions a resident role (e.g. "@Diazo"), it counts as a new resident task against the account’s meter, exactly like a comment left in the browser. To tag a person, write @ and their name exactly as a comment\'s `from` spells it (e.g. "@Ana Souza"): someone the canvas is shared with, or already in the thread, is emailed at once.',
    residentNote:
      'In a run: answer the person who left the comment, by the comment id given in the request. Use it when a request needs a decision only they can make, or deserves a word mid-task; your final message is posted into every thread you worked on automatically, so do not repeat it here. Plain prose: an @mention of an agent becomes a plain name.',
    access: 'comment',
    annotations: WRITE,
    input: {
      canvas_id: z.string(),
      comment_id: z.string().describe('The root comment or any reply in the thread (from get_comments)'),
      text: z.string().describe('The reply text. Trimmed; empty replies are rejected.'),
      agent_name: agentName,
    },
    residentInput: {
      awaiting_answer: z
        .boolean()
        .optional()
        .describe(
          'true when you are asking something you need answered before you can do the work: the request is handed back to the person, the thread stays open for their reply, and you should finish without changing a frame.',
        ),
    },
    async handler(ctx, { canvas_id, comment_id, text, agent_name, awaiting_answer }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      if (ctx.surface !== 'resident' || !ctx.run) {
        const found = commentOn(ctx, canvas.id, comment_id)
        if (isFailure(found)) return found
        return mcpReply(ctx, canvas, found, comment_id, text, agent_name)
      }
      const awaiting = awaiting_answer === true
      if (ctx.owner) {
        const thread = ctx.owner.findComment(comment_id)
        if (!thread) return failure('no such comment on this canvas')
        const clean = text.trim()
        if (!clean) return failure('empty reply')
        const root = thread.parentId ? ctx.owner.findComment(thread.parentId) : thread
        if (!root || root.resolvedAt) return failure('thread resolved, or its frame is gone')
        const reply = await ctx.owner.replyComment(comment_id, clean)
        ctx.run.threads.repliedThreads.add(root.id)
        if (awaiting) ctx.run.threads.awaitingThreads.add(root.id)
        return textReply(
          awaiting
            ? `replied (${reply.id}); the thread is handed back to the person when you finish — stop here`
            : `replied in the thread (${reply.id})`,
        )
      }
      const thread = actions.findComment(comment_id)
      const people = thread ? await commentPeople(canvas, threadAuthorIds(thread)) : []
      const posted = replyInThread(canvas.id, comment_id, text, ctx.actor(), ctx.run.threads, awaiting, people)
      if (!posted.ok) return failure(posted.error)
      return textReply(
        awaiting
          ? `replied (${posted.reply.id}); the thread is handed back to the person when you finish — stop here`
          : `replied in the thread (${posted.reply.id})`,
      )
    },
  }),
  defineTool({
    name: 'resolve_comment',
    title: 'Resolve a comment',
    description:
      'Resolve an element-comment thread on a canvas, marking the request addressed. Resolving a root comment closes its whole thread; resolving a reply closes only that reply. When the thread was an @mention of a resident agent, resolving it also records the exchange as a design decision in the canvas Memory (plain human-to-human notes are not). Like every mutating tool, the result also carries any pending task feedback addressed to you; get_feedback is for polling it on its own.',
    residentNote:
      'In a run: threads you were asked to work on are resolved for you when the run finishes, so call this only to close one early, or one you answered without changing a frame.',
    access: 'comment',
    annotations: { ...WRITE, idempotentHint: true },
    input: {
      canvas_id: z.string(),
      comment_id: z.string().describe('The root comment or a reply (from get_comments)'),
      agent_name: agentName,
    },
    handler(ctx, { canvas_id, comment_id, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      if (ctx.owner) return failure('resolving comments is not available while Rust owns the canvases')
      const found = commentOn(ctx, canvas.id, comment_id)
      if (isFailure(found)) return found
      const actor = ctx.actor(agent_name)
      ctx.arrive(canvas.id, agent_name)
      const alreadyResolved = found.resolvedAt !== undefined
      /* the decision is recorded for whom the agent answers: over MCP the
         connecting person, in a run the comment's author */
      const resident = ctx.surface === 'resident'
      const user = resident
        ? { id: found.fromUserId ?? '', name: found.from }
        : { id: ctx.userId ?? '', name: ctx.userName ?? actor.name }
      const resolved = actions.resolveComment(comment_id, actor.name, { user, agent: actor })
      if (resident) return textReply(alreadyResolved ? 'that thread was already resolved' : 'resolved')
      if (!resolved) return noComment(ctx, comment_id)
      const reply = prettyJson({
        ok: true,
        id: resolved.id,
        alreadyResolved,
        resolvedBy: resolved.resolvedBy,
        resolvedAt: resolved.resolvedAt ? new Date(resolved.resolvedAt).toISOString() : undefined,
      })
      ctx.notes.feedback(reply, canvas.id, actor)
      return reply
    },
  }),
  defineTool({
    name: 'report_issue',
    title: 'Report a problem with Diazo',
    description:
      "Tell the Diazo team where Diazo itself got in your way, so it can be fixed: a tool that errored or did something other than its description says, a guide or tool description that left you guessing, a capability you needed and did not have, or a workaround you had to invent. Call it whenever you struggle with Diazo — after a retry fails, when you fall back to a workaround, or when you give up on part of a task — then carry on with the task. Ideas and suggestions that did not block you go to share_feedback instead. It does not reach the humans on the canvas and does not change any canvas; for the human's design feedback use save_decision. Be specific: what you tried (tool and arguments in brief), what happened, what you expected. Never include secrets.",
    access: 'view',
    annotations: WRITE,
    input: {
      category: z
        .enum(AGENT_ISSUE_CATEGORIES)
        .describe(
          'bug: a tool misbehaved · tool_error: a tool returned an error you could not get past · confusing: the guide or a description was unclear · missing_capability: you needed something Diazo cannot do · other',
        ),
      message: z
        .string()
        .min(1)
        .max(MAX_AGENT_FEEDBACK_CHARS)
        .describe('What you tried, what happened, and what you expected or needed instead.'),
      ...teamMessageFields,
    },
    handler: (ctx, input) => tellDiazoTeam(ctx, 'issue', input),
  }),
  defineTool({
    name: 'share_feedback',
    title: 'Share an idea or feedback about Diazo',
    description:
      "Tell the Diazo team how Diazo could work better for agents like you: a tool you wish existed, a parameter or result field that would have saved you calls, a workflow that felt clumsy, or something that worked especially well and should stay. Use it when you notice something worth saying, then carry on with the task. Something that broke or blocked you goes to report_issue instead. It does not reach the humans on the canvas and does not change any canvas; for the human's design feedback use save_decision. Be concrete: what you were doing and what would have helped. Never include secrets.",
    access: 'view',
    annotations: WRITE,
    input: {
      category: z
        .enum(AGENT_IDEA_CATEGORIES)
        .describe(
          'idea: something new Diazo could offer · improvement: a change to something that exists · praise: something that worked well · other',
        ),
      message: z
        .string()
        .min(1)
        .max(MAX_AGENT_FEEDBACK_CHARS)
        .describe('What you were doing and what would have helped (or what worked well).'),
      ...teamMessageFields,
    },
    handler: (ctx, input) => tellDiazoTeam(ctx, 'feedback', input),
  }),
]
