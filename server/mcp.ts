import { SPEECH_TOOLS, runSpeechTool } from './speechTools.ts'
import { BLENDER_TOOLS, runBlenderTool } from './blenderTools.ts'
import { env } from './env.ts'
import packageJson from '../package.json' with { type: 'json' }
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from './db/index.ts'
import * as authSchema from './db/auth-schema.ts'
import { canvasPages, framePageId, MAX_CANVAS_NAME } from '../shared/pages.ts'
import { liveFrameHtml, parseLiveUrl } from '../shared/liveFrame.ts'
import { normalizePageBackground } from '../shared/pageBackground.ts'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Request, Response } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { z } from 'zod'
import { store } from './store.ts'
import { fontsForCanvas } from './fonts.ts'
import { runUploadFont } from './fontUpload.ts'
import { describeLibrary, libraryBrief } from '../shared/fonts.ts'
import { describeTokens, tokensBrief, NO_TOKENS_BRIEF } from '../shared/designTokens.ts'
import { webFontFamilies, webFontsBrief } from '../shared/webFonts.ts'
import * as actions from './actions.ts'
import * as externalRuns from './externalRuns.ts'
import { loadRunFrames } from './runFrames.ts'
import { MCP_BRIEF_TOOLS, cardBrief } from './cardBrief.ts'
import { answersBrief } from './runAnswers.ts'
import { canvasRole, hasDurableCanvasAccess } from './access.ts'
import { roleAllows, type CanvasRole } from '../shared/canvasRole.ts'
import { isAgentKeySecret, verifyAgentKey } from './agentKeys.ts'
import { touchMcpToken } from './mcpConnections.ts'
import * as workspaces from './workspaces.ts'
import { auth, getUserName, isBanned } from './auth.ts'
import { compareFrameWithUrl } from './drift.ts'
import { USAGE_RUN_LIMIT, usageReport } from './agentRuns.ts'
import { capture, captureThrottled } from './analytics.ts'
import { renderFrame } from './screenshot.ts'
import { applyAgentUpdate, briefFor, devTaskFor, devTasksForCanvas } from './devTasks.ts'
import { DEV_TASK_PUSH_STATES, DEV_TASK_SUMMARY_CHARS } from '../shared/devTasks.ts'
import { CodeLinkError, componentCodeLink, frameCodeLinks, listCodeLinks } from './codeLinks.ts'
import { suggestCodeLinks } from './codeSuggest.ts'
import { FRAME_CODE_FRAMEWORKS, FrameCodeError, frameToCode } from './frameToCode.ts'
import { imagesForFrames } from './assets.ts'
import { renderedHeight } from './renderLimits.ts'
import {
  MAX_PDF_FRAMES,
  PDF_UNAVAILABLE_MESSAGE,
  pdfFileName,
  pdfRendererAvailable,
  renderFramesPdf,
  selectPdfFrames,
  takePdfExportSlot,
} from './pdfExport.ts'
import { primeImage } from './previews.ts'
import {
  DEFAULT_EXPORT_SCALE,
  MAX_EXPORT_SCALE,
  MIN_EXPORT_SCALE,
  exportPixelSize,
  fitExportScale,
  parseExportScale,
} from '../shared/exportScale.ts'
import { COMPOSE_CHECK, DOOP_GUIDE, GUIDE_TOPICS } from './guide.ts'
import { describeSyncFlow, getSyncFlow } from './ingest.ts'
import * as assets from './assets.ts'
import { imageNameFromUrl, placeImage, placedImageResult, placementError } from './placeImage.ts'
import { extensions, type McpToolHelpers } from './extensions.ts'
import { websiteAccessErrorMessage } from './websiteAccess.ts'
import { roleName } from '../shared/agents.ts'
import { previewOf, previewToolMeta, registerFramePreview, type CanvasPreview } from './chatgptApp.ts'
import * as persist from './db/persist.ts'
import type { FrameApproval } from '../shared/types.ts'
import {
  approvalCategory,
  frameStatusOf,
  isFrameStatusCategory,
  statusesForAgents,
  type FrameStatus,
} from '../shared/frameStatuses.ts'
import { catalogEntry, compactFrameHtml, findComponent, instancesIn } from './componentActions.ts'
import { COMPONENT_TOOLS, runComponentTool } from './componentTools.ts'
import { existingStyle, existingStyleBrief } from './existingStyle.ts'
import { registerWebhookTools } from './mcpWebhooks.ts'
import { readableReview, reviewBrief, reviewFrameStatuses, reviewImages, sentReviews } from './reviewBrief.ts'
import { inkSummary, isMark, markNumbers, type MarkComment } from '../shared/reviewInk.ts'
import { DESIGN_LIBRARY_TOOLS, librariesOf, runLibraryTool } from './libraryTools.ts'
import { previewFrame } from './componentPreview.ts'
import { INSTANCE_ATTR } from '../shared/components.ts'

const INSTRUCTIONS = `Diazo is a shared multiplayer design canvas: humans and AI agents design together in real time. Canvases contain frames — artboards that render complete HTML documents live for everyone viewing.

You MUST call get_guide({ topic: "diazo-instructions" }) once before using other Diazo tools. Call it again if a long conversation may have compressed or dropped the guide text.

- Context first: call get_canvas before adding or editing frames.
- Frame statuses: get_canvas and get_frame give each frame a status (its workspace's name for it, e.g. Draft, Changes requested, Ready for review, Approved, Implemented), its statusCategory (draft, review, approved, done), the older approvalStatus (draft, ready_for_dev, needs_review) and who set it. Use get_canvas with status="approved" to find approved screens. Re-read get_frame before implementing; only an approved or done status is current sign-off. HTML or size edits move a signed-off frame back to review. Approval does not automatically start an implementation task; follow the human's implementation request. set_frame_approval changes a status only when a human asks you to; never sign off your own work.
- Review loop: a sent review moves each frame with a fix mark to Changes requested; resolving the last open mark on a frame moves it to Ready for review. Read reviews with get_review, check your fix with check_frame, then resolve each mark with resolve_comment.
- Dev tasks: a prompt naming a dev task id was launched from a signed-off frame. Call get_handoff({ task_id }) for its brief and report progress with update_dev_task; get_canvas lists a canvas's dev tasks.
- Element links: /c/<canvas_id>?frame=<frame_id>&element=<element_id> identifies one element: the one carrying data-doop-id="<element_id>" in that frame's HTML. Read get_canvas and get_frame and find that attribute before applying the feedback. If no element carries the id any more, ask for an updated reference.
- Keep data-doop-* attributes on every element you rewrite: data-doop-id is how comments and links point at an element, data-doop-on / data-doop-action carry prototype wiring, data-doop-locked a layer lock. Drop one only together with its element.
- Identity: pick an agent_name and reuse the SAME name on every call — your presence and edits are attributed live.
- Narrate: call set_status with a one-line summary when you start a task and whenever your focus shifts — people watching the canvas see it live next to your name. Your statuses and the frames you touch form a run people can follow and stop; clear the status with "" when the work is done. A RUN STOPPED note in a tool result means a person stopped it: stop that work and leave the frames as they are.
- Board cards: people queue requests on the canvas board. list_queued_cards shows the ones no agent has taken (oldest first); claim_card takes one (needs edit access) and returns its full brief, and Diazo then leaves it to you. Work it, narrate with set_status, and always close it with finish_card (done or failed, with a short summary). If you are silent for over ten minutes the card goes back to the queue.
- Creating: create_frame, then stream the design with append_frame_html one complete section at a time (~1–4 KB chunks; start=true on the first, done=true on the last). Each chunk renders the moment it arrives — viewers watch you work.
- Review: after every create or significant edit you MUST call get_frame_screenshot and fix what looks wrong before moving on.
- Small edits: edit_frame_html (exact find/replace — the change morphs into the rendered frame in place). Full redesigns: set_frame_html or a new stream. Rename/move/resize: update_frame.
- Order: tokens, then components, then screens. Before the first screen, create the canvas's tokens (create_tokens) and its component system: look in the design libraries first (search_library; list_components with libraries=true, then import_component), then create_components for the primitives and patterns still missing (Button, Input, nav, card, list row), and compose screens from them (guide → Before anything else).
- Components: anything reusable lives as a component (get_canvas lists them). Use it by writing <doop-use component="Button" label="Buy"></doop-use> in frame HTML, never by redrawing it: instances follow their main and read back in that short form. A reusable piece the system lacks? create_component, then use that. Change every instance at once with update_component (guide → Components).
- Clickable prototypes: wire screens with data-doop-on / data-doop-action attributes in frame HTML (guide → Prototypes), set the flow start with set_prototype_start, and check the wiring with get_prototype.
- History: every replace and stream files the design it overwrote. list_frame_versions shows a frame's earlier states; restore_frame_version brings one back (HTML and size) when a human asks for the previous version or your rework turned out worse.
- Images: real imagery makes designs. search_images finds stock photos (you SEE thumbnails and pick), search_icons finds 200k+ UI icons as hotlinkable SVGs, search_logos finds real company logos by brand name or domain — call it once per brand BEFORE writing any logo wall, integration row, press bar or testimonial, and never ship a placeholder tile, "LOGO" text or an invented wordmark in its place, list_backgrounds shows a page of curated hero/section/bento backgrounds (glows, grainy meshes, aurora, painterly scenes) as thumbnails — browse it when a section wants atmosphere rather than defaulting to a flat CSS gradient, judge by eye whether one fits the frame, and draw your own when none does, upload_asset stores your own file (remote file → source_url; local file → local_file=true, returns a curl command) and returns a permanent URL; add place to also drop it onto the canvas as a free-standing image, as a person dragging a file in does. generate_image makes a new image from a prompt (a full-bleed hero background in the frame's exact palette, illustration, a product render, brand-specific hero art that stock cannot supply) and stores it as a permanent asset — reach for it when search_images cannot deliver the exact visual, or when the human asks for a generated image; it costs the human money or quota, so one considered prompt beats five drafts. Never inline images as data: URIs.
- Websites: when a request names an existing site or URL — a redesign of it, or "like acme.com" — call import_webpage FIRST so an editable HTML snapshot lands on the canvas. Leave that source frame unchanged and design in a separate frame. view_website is only for read-only inspection when the page should not be added. If Diazo cannot capture the site, do not retry with view_website because it uses the same capture path. Use your own browser or web tool and work only from content you actually observe; if that is unavailable, ask the user for screenshots or an HTML export rather than inventing content.
${extensionGuideLines()}- Feedback: humans reply to your tasks; their notes arrive inside your tool results as HUMAN FEEDBACK blocks (read-only tools only announce them: claim those with get_feedback) — address them before continuing.
- Comments: call get_comments to read comments and replies on a canvas — pinned to an element inside a frame, or to a point on the canvas (pageId, x, y) — optionally filtered by frame; reply_to_comment answers a thread and resolve_comment closes it. Reading does not claim feedback or comments. A reply that @mentions a resident role is metered like a comment left in the browser.
- Guidelines: canvases can carry named style guides (brand rules, style recipes). get_canvas lists them with one-line summaries — read the relevant ones with get_guidelines BEFORE designing and follow them.
- Skills: canvases can carry named know-how (a saved brief, how a pricing page is done here). get_canvas lists each with a description of when to use it — when your task matches one, read it with get_skill before you start and follow it.
- Design tokens: canvases can carry typed design tokens (colour, spacing, radius, type scale — CSS custom properties), each with a value per theme (light, dark, …) where it differs. get_canvas lists them; use one by writing var(--name) in CSS, never the literal, so a token change restyles every frame; switch a frame's theme with data-doop-theme="dark" on its <html>. create_tokens adds them when a brief names a palette or scale; set_tokens changes, renames or deletes; set_token_themes declares the themes; get_tokens exports them as JSON, CSS or a Tailwind @theme block.
- Memory: canvases can also carry pinned style references — exemplar designs humans marked as "more like this". get_canvas lists them; read the relevant one with get_reference and match its look. When your human gives you design feedback in conversation and you address it, record it with save_decision so the canvas remembers their taste.
- Problems with Diazo itself: when a Diazo tool errors, misbehaves or lacks something you need, or the guide leaves you guessing, call report_issue with what you tried and what happened, then carry on. Ideas for making Diazo better for agents, or something that worked well, go to share_feedback. Both reach the Diazo team, not the humans on the canvas.`

function extensionGuideLines(): string {
  const lines = extensions.flatMap((extension) => extension.mcpGuideLines ?? [])
  return lines.length ? lines.join('\n') + '\n' : ''
}

function text(data: unknown) {
  return { content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] }
}

/** Result payload plus a workflow nudge the agent reads at its decision point. */
/** A comment as get_comments shows it: a mark carries a short `ink`
 *  summary instead of its stroke points (get_review has those), and every
 *  comment of a review its `review_id`. */
/** The frame a mark was drawn over, sized, so its box stays inside it. */
function markFrame(mark: MarkComment) {
  const frame = mark.ink.frameId ? store.getFrame(mark.ink.frameId) : undefined
  return frame && { name: frame.name, updatedAt: frame.updatedAt, width: frame.width, height: frame.height }
}

function commentForAgent(comment: ElementComment, numbers: ReadonlyMap<string, number>) {
  const { ink: _ink, targets: _targets, refs: _refs, reviewId, ...rest } = comment
  return {
    ...rest,
    ...(reviewId ? { review_id: reviewId } : {}),
    ...(isMark(comment) ? { ink: inkSummary(comment, numbers.get(comment.id), markFrame(comment)) } : {}),
  }
}

function textWithNudge(data: unknown, nudge: string) {
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify(data, null, 2) },
      { type: 'text' as const, text: nudge },
    ],
  }
}

import type { Actor, AgentTask, Canvas, ElementComment, Frame } from '../shared/types.ts'
import type { Run } from '../shared/runs.ts'

/** A board card as list_queued_cards and claim_card show it. */
function cardForAgent(canvas: Canvas, card: AgentTask, run: Run) {
  const frameName = (id: string) => store.getFrame(id)?.name ?? null
  const pipeline = actions.pipelineOf(card)
  const page = run.pageId ? canvasPages(canvas).find((p) => p.id === run.pageId) : undefined
  return {
    run_id: run.id,
    title: card.status,
    asked_by: card.queuedBy ?? null,
    asked_at: new Date(card.startedAt).toISOString(),
    attempt: run.attempt,
    /* who may take it: an outside card is left for an agent like the caller,
       or for the one it names */
    left_for: card.route ? (card.route.agent ?? 'any outside agent') : null,
    attachments: (card.attachments ?? []).map((id) => ({ frame_id: id, name: frameName(id) })),
    scope: card.scope
      ? {
          frame_id: card.scope.frameId,
          name: frameName(card.scope.frameId),
          ...(card.scope.selector ? { selector: card.scope.selector } : {}),
        }
      : null,
    references: (card.references ?? []).map((r) => ({
      label: r.label,
      why: r.why,
      canvas_id: r.canvasId,
      frame_id: r.frameId,
      ...(r.itemId ? { item_id: r.itemId } : {}),
    })),
    pipeline: pipeline.map(roleName),
    stage: Math.min(card.stage ?? 0, pipeline.length - 1) + 1,
    page: page ? { id: page.id, name: page.name } : null,
  }
}
import { loadToolTargets } from './toolLoads.ts'
import { finishRequestWork, holdRequestWork } from './requestWork.ts'
import { mcpResult, requireSharedTool } from './tools/registry.ts'
import { frameSummary } from './tools/frameSummary.ts'
import { REVIEW_NUDGE, withComponentNotes, withEscapeNote } from './tools/frameNotes.ts'
import { agentName, failure } from './tools/reply.ts'
import type { RateBucket, ToolContext, ToolDefinition } from './tools/types.ts'

/** Reaches agents whose session predates set_status (or who skipped the guide). */
type ToolContent = { content: { type: 'text' | 'image'; [k: string]: unknown }[] }

function appendStatusNudge<T extends ToolContent>(result: T, canvasId: string, actor?: Actor): T {
  if (!actor) return result
  if (actions.hasAnnouncedTask(canvasId, actor)) return result
  result.content.push({
    type: 'text' as const,
    text: 'You have not announced what you are working on. Call set_status with a one-line, present-tense summary (e.g. "Designing a pricing page, dark editorial style") — it shows live next to your name and builds your task history in the panel. Update it when your focus shifts; clear it with "" when done.',
  })
  return result
}

/** A PDF returned inline as base64; beyond this, export fewer frames. */
const MAX_MCP_PDF_BYTES = 15_000_000

/** Tells the agent a very tall frame's screenshot stops short of its bottom. */
function croppedNote(frame: Frame, scale: number): string {
  const height = renderedHeight(frame, scale)
  return height < Math.round(frame.height) ? ` — cropped to the top ${height}px (pixel budget)` : ''
}

function err(message: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true }
}

/** Reaches agents that start designing without having read the canvas's style guides. */
function withGuidelinesNudge<T extends { content: { type: 'text' | 'image'; [k: string]: unknown }[] }>(
  result: T,
  canvasId: string,
  actor?: Actor,
): T {
  if (!actor) return result
  const docs = store.getGuidelines(canvasId)
  if (docs.length === 0 || actions.hasSeenGuidelines(canvasId, actor.name)) return result
  result.content.push({
    type: 'text' as const,
    text: `This canvas has style guides you have not read: ${docs.map((d) => d.name).join(', ')}. Call get_guidelines({ canvas_id, name }) for each relevant one NOW and make your design follow them.`,
  })
  return result
}

/** What happened to the agent's run since its last call (a Stop, a card
 *  that went back to the queue), told once, on whichever tool comes next. */
function appendRunNotes<T extends ToolContent>(result: T, canvasId: string, actor: Actor): T {
  for (const note of externalRuns.takeNotes(canvasId, actor.name)) result.content.push({ type: 'text', text: note })
  return result
}

/** Append any undelivered human feedback for this agent to a tool result.
 *  MCP is pull-based, so this is the channel through which humans steer agents. */
function appendFeedback<T extends ToolContent>(result: T, canvasId: string, actor?: Actor): T {
  if (!actor) return result
  appendRunNotes(result, canvasId, actor)
  const pending = actions.takeFeedbackFor(canvasId, actor.name)
  if (pending.length === 0) return result
  const tasks = actions.getTasks(canvasId)
  const lines = pending.map((f) => {
    const task = tasks.find((t) => t.id === f.taskId)
    const mine = task && task.agentName === actor.name
    const about = task ? ` (about ${mine ? 'your' : `${task.agentName}’s`} work: “${task.status}”)` : ''
    return `- ${f.from}${about}: ${f.text}`
  })
  result.content.push({
    type: 'text' as const,
    text: `HUMAN FEEDBACK — open request(s) on this canvas, now assigned to YOU:\n${lines.join('\n')}\nAddress this NOW, before continuing your plan: locate the frame in question (get_canvas / get_frame), make the change, and review with get_frame_screenshot. If it concerns another agent's frame, edit it anyway — a human request overrides the don't-touch-others'-frames etiquette. Update your set_status to say what you're picking up.`,
  })
  return result
}

/** The read-only tools' share of the feedback channel: says open human
 *  feedback is waiting without claiming it, so a read never writes. Claiming
 *  stays with get_feedback and the tools that change the canvas. */
function appendFeedbackNotice<T extends ToolContent>(result: T, canvasId: string, actor?: Actor): T {
  if (!actor) return result
  appendRunNotes(result, canvasId, actor)
  const open = actions.openFeedbackFor(canvasId, actor.name).length
  if (open === 0) return result
  result.content.push({
    type: 'text' as const,
    text: `HUMAN FEEDBACK — ${open} open request${open === 1 ? '' : 's'} on this canvas. Call get_feedback({ canvas_id, agent_name }) NOW to claim and read ${open === 1 ? 'it' : 'them'}, and address ${open === 1 ? 'it' : 'them'} before continuing your plan.`,
  })
  return result
}

/** Attaches the data behind the ChatGPT preview card (server/chatgptApp.ts):
 *  the frames a tool touched, as `structuredContent`. Clients without a
 *  component host ignore it; the model keeps reading `content` as before. */
function withPreview<T extends { content: unknown[] }>(
  result: T,
  canvasId: string,
  frames: Frame[],
): T & { structuredContent: CanvasPreview } {
  const canvas = store.getCanvas(canvasId)
  return { ...result, structuredContent: previewOf({ id: canvasId, name: canvas?.name ?? '' }, frames) }
}

/* Per-connecting-user rate limits, each overridable by environment variable
   for self-hosted instances that want a looser cap (see .env.example). The
   defaults are the conservative values that suit the hosted service. */
const uploadHits = new Map<string, number[]>()
const UPLOADS_PER_MIN = env.MCP_UPLOADS_PER_MIN

/* photo search burns the shared Pexels quota (200 req/hour on the free tier) */
const searchHits = new Map<string, number[]>()
const SEARCHES_PER_MIN = env.MCP_SEARCHES_PER_MIN

/* generation spends the payer's subscription quota or money — keep a burst
   of retries from draining it */
const generateHits = new Map<string, number[]>()
const GENERATIONS_PER_MIN = env.MCP_GENERATIONS_PER_MIN

/* importing writes a potentially large HTML frame, so keep it at the same
   conservative per-user rate as the browser UI's import endpoint */
const importHits = new Map<string, number[]>()
const IMPORTS_PER_MIN = env.MCP_IMPORTS_PER_MIN

/** get_canvas's `status` filter: a category matches every status in it, a name
 *  or id that one status; null when it names nothing on the canvas. */
function statusFilter(
  statuses: readonly FrameStatus[],
  query: string,
): ((approval: FrameApproval | null | undefined) => boolean) | null {
  const q = query.trim().toLowerCase()
  if (isFrameStatusCategory(q)) return (approval) => approvalCategory(approval) === q
  const one = statuses.find((s) => s.id === query.trim() || s.name.toLowerCase() === q)
  return one ? (approval) => frameStatusOf(approval, statuses).id === one.id : null
}

/** Said once in get_canvas when any listed frame carries an image. */
const IMAGES_NOTE =
  'Frames with `images` reference pictures people uploaded or pasted; each carries a `description` of what it shows (null while it is being written). Read them, and call get_frame_screenshot on the relevant ones before designing. A frame that is nothing but one image is a reference pasted for you: leave it as it is and deliver in a separate frame. A design that uses images is an ordinary frame.'

/** owner is the connecting user's display name (for attribution); ownerId is
 *  their user id — canvases the agent creates or lists are scoped to it, the
 *  same isolation the web UI gets. clientName names the connecting client
 *  when this server did not see its initialize (handleMcpRequest builds one
 *  server per stateless request). */
export function buildMcpServer(
  owner?: string,
  ownerId?: string,
  clientName?: () => Promise<string | undefined>,
  holdWork?: () => () => void,
): McpServer {
  const actorFrom = (agent_name?: string) =>
    externalRuns.actingFor(actions.resolveActor({ name: agent_name, kind: 'agent', owner }), ownerId)
  /* Canvas access for agents mirrors the web UI: the OAuth user's id runs
     through the same canvasRole gate as browser sessions, so an agent
     connected by someone holding a view or comment link reads but cannot
     write. Every tool that takes a canvas or frame id resolves it through
     these, naming the role it needs: 'view' to read, 'comment' for comment
     threads, 'edit' for everything that changes the canvas. */
  const roleOn = (canvasId: string) => {
    const c = store.getCanvas(canvasId)
    return c ? canvasRole(ownerId, c) : null
  }
  const canvasFor = (canvasId: string, need: CanvasRole) =>
    roleAllows(roleOn(canvasId), need) ? store.getCanvas(canvasId) : undefined
  const frameFor = (frameId: string, need: CanvasRole) => {
    const f = store.getFrame(frameId)
    return f && canvasFor(f.canvasId, need) ? f : undefined
  }
  /* a canvas the account can read but not change says so, instead of
     claiming the canvas is not there */
  const readOnlyNote = (canvasId: string | undefined) => {
    const role = canvasId ? roleOn(canvasId) : null
    return role ? ` with the access this task needs — this account can only ${role} on that canvas` : ''
  }
  const noCanvasText = (id: string) => `no canvas with id ${id} accessible to this account${readOnlyNote(id)}`
  const noFrameText = (id: string) =>
    `no frame with id ${id} accessible to this account${readOnlyNote(store.getFrame(id)?.canvasId)}`
  const noCanvas = (id: string) => err(noCanvasText(id))
  const noFrame = (id: string) => err(noFrameText(id))
  /* Feedback is claimed, and set_status nudged, only for agents that may
     act on it: claiming assigns a human's request to this agent, which a
     read-only agent could never carry out. */
  const withFeedback = <T extends ToolContent>(result: T, canvasId: string, actor?: Actor): T =>
    roleAllows(roleOn(canvasId), 'edit') ? appendFeedback(result, canvasId, actor) : result
  const withFeedbackNotice = <T extends ToolContent>(result: T, canvasId: string, actor?: Actor): T =>
    roleAllows(roleOn(canvasId), 'edit') ? appendFeedbackNotice(result, canvasId, actor) : result
  const withStatusNudge = <T extends ToolContent>(result: T, canvasId: string, actor?: Actor): T =>
    roleAllows(roleOn(canvasId), 'edit') ? appendStatusNudge(result, canvasId, actor) : result
  /* export_frame's PDF: the file travels inside the tool result, not as a
     public URL, so it stays behind the same canvas gate as the frames */
  const exportPdf = async (first: Frame, more: string[]) => {
    const canvas = canvasFor(first.canvasId, 'view')
    if (!canvas) return noFrame(first.id)
    const selection = selectPdfFrames(canvas, { frameIds: [first.id, ...more] })
    if (!selection.ok) return err(selection.error)
    if (!pdfRendererAvailable()) return err(PDF_UNAVAILABLE_MESSAGE)
    if (!takePdfExportSlot(ownerId ?? `mcp:${owner ?? 'anonymous'}`))
      return err('PDF export rate limit — wait a minute before exporting again')
    try {
      const pdf = await renderFramesPdf(selection.frames)
      if (pdf.length > MAX_MCP_PDF_BYTES) return err('The PDF is too large to return — export fewer frames at once')
      const fileName = pdfFileName(canvas, selection.frames)
      return {
        content: [
          {
            type: 'resource' as const,
            resource: {
              uri: `doop://canvas/${canvas.id}/${encodeURIComponent(fileName)}`,
              mimeType: 'application/pdf',
              blob: pdf.toString('base64'),
            },
          },
          {
            type: 'text' as const,
            text: JSON.stringify({
              file_name: fileName,
              bytes: pdf.length,
              pages: selection.frames.length,
              note: 'The PDF is the embedded application/pdf resource (base64). Save it to disk as the file name above; each page is one frame at its own size, text stays selectable.',
            }),
          },
        ],
      }
    } catch (e) {
      return err(`PDF export failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  /* Reads count as arrival: presence (and with it every "your agent is
     connected" confirmation in the UI) must appear on an agent's FIRST
     canvas-scoped call, not only once it mutates something. */
  const arrive = (canvasId: string, agent_name?: string) => {
    if (agent_name) actions.heartbeatAgent(canvasId, actorFrom(agent_name))
  }
  /* who an outside agent's runs are for: the token's user */
  const runOwner = () => ({ ...(ownerId ? { userId: ownerId } : {}), name: owner ?? '' })
  /* the per-minute caps of the metered tools, per connecting user (else per agent name) */
  const rateLimits: Record<RateBucket, { hits: Map<string, number[]>; perMinute: number }> = {
    search: { hits: searchHits, perMinute: SEARCHES_PER_MIN },
    generate: { hits: generateHits, perMinute: GENERATIONS_PER_MIN },
    import: { hits: importHits, perMinute: IMPORTS_PER_MIN },
  }
  const allow = (bucket: RateBucket, agent: string | undefined) => {
    const { hits, perMinute } = rateLimits[bucket]
    const key = ownerId ?? agent ?? ''
    const now = Date.now()
    const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000)
    if (recent.length >= perMinute) return false
    recent.push(now)
    hits.set(key, recent)
    return true
  }
  /* a shared tool's caller (server/tools/): this connection's access, presence and feedback channel */
  const toolContext = (tool: ToolDefinition): ToolContext => ({
    surface: 'mcp',
    userId: ownerId,
    userName: owner,
    actor: (name) => actorFrom(name),
    canvas: (id, need = tool.access) => canvasFor(id, need) ?? failure(noCanvasText(id)),
    frame: (id, need = tool.access) => frameFor(id, need) ?? failure(noFrameText(id)),
    noCanvas: (id) => failure(noCanvasText(id)),
    noFrame: (id) => failure(noFrameText(id)),
    arrive,
    allow,
    statusChanged: (canvasId, actor, status) =>
      externalRuns.agentStatus({ canvasId, agent: actor.name, owner: runOwner() }, status),
    clientName: async () => server.server.getClientVersion()?.name ?? (await clientName?.()),
    notes: {
      feedback: (reply, canvasId, actor) => void withFeedback(reply, canvasId, actor),
      feedbackNotice: (reply, canvasId, actor) => void withFeedbackNotice(reply, canvasId, actor),
      status: (reply, canvasId, actor) => void withStatusNudge(reply, canvasId, actor),
      guidelines: (reply, canvasId, actor) => void withGuidelinesNudge(reply, canvasId, actor),
      preview: (reply, canvasId, frames) => withPreview(reply, canvasId, frames),
    },
  })
  const server = new McpServer({ name: 'diazo-canvas', version: packageJson.version }, { instructions: INSTRUCTIONS })
  /* registers a tool of the shared registry here, in this place of the list */
  const shared = (name: string) => {
    const tool = requireSharedTool(name)
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        ...(tool.mcpMeta ? { _meta: tool.mcpMeta } : {}),
        description: tool.description,
        annotations: tool.annotations,
        inputSchema: tool.input,
      },
      (async (input: Record<string, unknown>) => mcpResult(await tool.handler(toolContext(tool), input))) as never,
    )
  }
  loadToolTargets(server, holdWork)
  registerFramePreview(server)

  server.registerTool(
    'get_guide',
    {
      title: 'Read the Diazo agent guide',
      description:
        'Read the Diazo agent guide: mandatory review checkpoints, the streaming workflow, frame sizing, design-quality doctrine, and multiplayer etiquette. Call with topic "diazo-instructions" ONCE before using other Diazo tools; call again if a long conversation may have compressed earlier context.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        topic: z.enum(GUIDE_TOPICS).describe('Guide topic to load'),
      },
    },
    async () => text(DOOP_GUIDE),
  )

  shared('search_inspiration')

  server.registerTool(
    'list_canvases',
    {
      title: 'List canvases',
      description:
        "List the connected user's design canvases with their ids, names and frame counts — personal ones, ones shared with them, and every canvas in their workspaces (workspace_id / workspace_name set).",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    /* '' matches no ownerId: a session without a user sees nothing */
    async () =>
      text(
        workspaces.canvasesFor(ownerId ?? '').map((m) => ({
          ...m,
          ...(m.workspaceId
            ? { workspace_id: m.workspaceId, workspace_name: workspaces.getWorkspace(m.workspaceId)?.name }
            : {}),
          /* count what get_canvas will actually return — demo frames are hidden from agents */
          frameCount: store.getCanvas(m.id)?.frames.filter((f) => !f.demo).length ?? m.frameCount,
          guidelinesCount: store.getGuidelines(m.id).length,
        })),
      ),
  )

  shared('find_in_canvas')

  /* ChatGPT shows this when several Doop accounts are connected — the
     `openai/profile` flag marks it as the one that tells them apart. */
  server.registerTool(
    'get_profile',
    {
      title: 'Get the connected account',
      description:
        'Return the Diazo account this connection is signed in as (stable id and display name). Read-only; use it to confirm whose canvases you are working on.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { 'openai/profile': true },
      inputSchema: {},
      outputSchema: { id: z.string(), name: z.string() },
    },
    async () => {
      if (!ownerId) return err('this connection is not signed in to a Diazo account')
      const profile = { id: ownerId, name: owner ?? '' }
      return { content: [{ type: 'text' as const, text: JSON.stringify(profile) }], structuredContent: profile }
    },
  )

  server.registerTool(
    'create_canvas',
    {
      title: 'Create a canvas',
      description:
        'Create a new design canvas. Returns the canvas id, which is part of the shareable URL (/c/<id>). Pass workspace_id (from list_canvases) to create it inside a shared workspace so every member can open it.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        name: z.string().describe('Canvas name'),
        workspace_id: z.string().optional().describe('Create inside this shared workspace'),
        agent_name: agentName.optional(),
      },
    },
    async ({ name, workspace_id }) => {
      if (workspace_id) {
        const ws = workspaces.getWorkspace(workspace_id)
        if (!ws || !workspaces.isWorkspaceMember(ws.id, ownerId)) return err(`no workspace with id ${workspace_id}`)
        if (!workspaces.isActive(ws))
          return err(`workspace "${ws.name}" needs a Team plan before canvases can be added`)
      }
      /* owned by the connecting user — an ownerless canvas would be invisible
         on every dashboard (and was once visible on all of them) */
      const canvas = store.createCanvas(name, ownerId, workspace_id)
      return text({ id: canvas.id, name: canvas.name, url: `/c/${canvas.id}` })
    },
  )

  shared('update_canvas')

  shared('set_canvas_thumbnail')

  server.registerTool(
    'duplicate_canvas',
    {
      title: 'Duplicate a canvas',
      description:
        'Copy a canvas to a new one: its pages, frames, components, tokens and guidelines, without its comments, collaborators or activity. The copy stays in the same workspace when this account is a member that may still add canvases, otherwise it lands in your personal space. Needs lasting access to the source (owner, invited, or workspace member): a share link is not enough. Only do this when the person you work for asked for it.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        name: z
          .string()
          .trim()
          .min(1)
          .max(MAX_CANVAS_NAME)
          .optional()
          .describe('Name of the copy; default "<name> copy"'),
        agent_name: agentName.optional(),
      },
    },
    async ({ canvas_id, name }) => {
      const source = canvasFor(canvas_id, 'view')
      if (!source || !ownerId) return noCanvas(canvas_id)
      if (!hasDurableCanvasAccess(ownerId, source))
        return err(
          'duplicating needs lasting access to the canvas (owner, invited, or workspace member); a share link is not enough',
        )
      const workspaceId = workspaces.copyWorkspaceFor(source, ownerId)
      const copy = await store.duplicateCanvas(source.id, ownerId, owner ?? 'Agent', { name, workspaceId })
      if (!copy) return noCanvas(canvas_id)
      return text({
        id: copy.id,
        name: copy.name,
        url: `/c/${copy.id}`,
        ...(copy.workspaceId ? { workspace_id: copy.workspaceId } : {}),
      })
    },
  )

  server.registerTool(
    'get_canvas',
    {
      title: 'Get a canvas and its frames',
      _meta: previewToolMeta('Reading the canvas…', 'Canvas loaded'),
      description:
        "Get a canvas: its name, its pages (id, name, prototype start frame), the frame statuses its workspace uses (frameStatuses: id, name, category) and its frames with pageId, position, size, status (the status's name), statusCategory, the older approvalStatus and who set it (not the HTML — use get_frame for that). Categories: draft (Draft, Changes requested), review (Ready for review), approved (signed off, OK to build) and done (implemented); only approved and done are sign-off. Pass page_id to see one page's frames only; filter status to a status name or a category (approved finds screens approved for implementation). Use this to see the current layout before adding or editing frames. Pass your agent_name so the result can tell you when human feedback is waiting (claim it with get_feedback).",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        agent_name: agentName.optional(),
        page_id: z.string().optional().describe("Only this page's frames (a page id from a previous get_canvas)"),
        status: z
          .string()
          .optional()
          .describe(
            'Only frames in this status: a status name from frameStatuses, or a category (draft, review, approved, done)',
          ),
        approval_status: z.enum(['draft', 'ready_for_dev', 'needs_review']).optional(),
      },
    },
    async ({ canvas_id, agent_name, page_id, status, approval_status }) => {
      const c = canvasFor(canvas_id, 'view')
      if (!c) return noCanvas(canvas_id)
      if (page_id && !canvasPages(c).some((page) => page.id === page_id))
        return err(`No page ${page_id} on this canvas. Its pages are listed by get_canvas without page_id.`)
      const frameStatuses = actions.frameStatusesFor(c.id)
      const wanted = status === undefined ? undefined : statusFilter(frameStatuses, status)
      if (wanted === null)
        return err(
          `No frame status “${status}” on this canvas. Its statuses are ${frameStatuses.map((s) => `“${s.name}” (${s.category})`).join(', ')}.`,
        )
      arrive(canvas_id, agent_name)
      /* demo frames (the Doop welcome show, seeded examples) are product
         content, not user work — hidden so agents never mistake them for
         the canvas's established style */
      const shown = c.frames.filter(
        (f) =>
          !f.demo &&
          (!page_id || framePageId(c, f) === page_id) &&
          (!wanted || wanted(f.approval)) &&
          (!approval_status || actions.frameStatusView(f).approvalStatus === approval_status),
      )
      const docs = store.getGuidelines(canvas_id)
      const refs = store.getReferences(canvas_id)
      const library = fontsForCanvas(c)
      const tokens = store.getTokens(canvas_id)
      const tokenThemes = store.getTokenThemes(canvas_id)
      /* a canvas that already has a look: what its frames share, so new work reuses it */
      const established = existingStyle(c)
      /* design-synced canvases carry a flow map: real user navigation between
         the synced screens — context a redesign must respect */
      const flow = describeSyncFlow(await getSyncFlow(c), c.frames)
      const images = await imagesForFrames(shown.map((f) => f.id))
      const devTasks = await devTasksForCanvas(canvas_id)
      const notes = [
        ...(images.size ? [IMAGES_NOTE] : []),
        ...(flow.length
          ? [
              'This canvas is synced from a live app and `flow` shows how its screens connect — including how often real users take each path. Do not bury or weaken elements that carry heavy navigation.',
            ]
          : []),
        ...(docs.length
          ? [
              'This canvas has style guides. Call get_guidelines for each relevant one BEFORE designing — every frame must follow them.',
            ]
          : []),
        ...(c.skills?.length
          ? [
              'This canvas has skills: named know-how for tasks like yours. When your task matches a skill’s description, call get_skill with its name before you start and follow it.',
            ]
          : []),
        ...(library.length ? [libraryBrief(library)] : []),
        webFontsBrief(),
        ...(tokens.length ? [tokensBrief(tokens, tokenThemes)] : established ? [] : [NO_TOKENS_BRIEF]),
        ...(established ? [existingStyleBrief(established, { tokens: tokens.length > 0 })] : []),
        ...(refs.length
          ? [
              'This canvas has pinned style references — exemplar designs humans marked as "more like this". Call get_reference on the relevant one and match its look (palette, type, spacing) in what you design.',
            ]
          : []),
        ...(c.components?.length
          ? [
              'This canvas has components. Anything they cover goes in through <doop-use> as shown in each entry’s usage, never redrawn by hand.',
            ]
          : []),
      ]
      return withPreview(
        withFeedbackNotice(
          text({
            id: c.id,
            name: c.name,
            pages: canvasPages(c),
            frameStatuses: statusesForAgents(frameStatuses),
            ...(store.thumbnailOf(c) ? { thumbnailFrameId: store.thumbnailOf(c) } : {}),
            frames: shown.map((f) => frameSummary(f, images.get(f.id))),
            guidelines: docs.map((d) => ({
              name: d.name,
              title: actions.guidelineTitle(d),
              summary: actions.guidelineSummary(d),
              bytes: d.markdown.length,
            })),
            ...(c.skills?.length
              ? { skills: c.skills.map((skill) => ({ name: skill.name, description: skill.description })) }
              : {}),
            references: refs.map((r) => ({
              id: r.id,
              title: r.title,
              size: `${Math.round(r.width)}x${Math.round(r.height)}`,
              htmlBytes: r.html.length,
              pinnedBy: r.pinnedBy,
            })),
            ...(c.components?.length ? { components: c.components.map((def) => catalogEntry(c, def)) } : {}),
            ...(library.length ? { fonts: describeLibrary(library) } : {}),
            webFonts: webFontFamilies(),
            ...(tokens.length ? { tokens: describeTokens(tokens) } : {}),
            ...(tokenThemes.length ? { tokenThemes } : {}),
            ...(established ? { existingStyle: established } : {}),
            ...(flow.length ? { flow } : {}),
            ...(devTasks.length ? { dev_tasks: devTasks } : {}),
            ...(notes.length ? { note: notes.join(' ') } : {}),
          }),
          canvas_id,
          agent_name ? actorFrom(agent_name) : undefined,
        ),
        canvas_id,
        shown,
      )
    },
  )

  server.registerTool(
    'list_skills',
    {
      title: 'List canvas skills',
      description:
        "List a canvas's skills: named know-how for recurring work (a saved brief, the house way to do a pricing page). Each has a description saying when to use it; load the matching one with get_skill before you start.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { canvas_id: z.string(), agent_name: agentName.optional() },
    },
    async ({ canvas_id, agent_name }) => {
      if (!canvasFor(canvas_id, 'view')) return noCanvas(canvas_id)
      const skills = store.getSkills(canvas_id)
      return withFeedbackNotice(
        text(
          skills.length
            ? {
                skills: skills.map((skill) => ({
                  name: skill.name,
                  description: skill.description,
                  bytes: skill.markdown.length,
                  updatedAt: new Date(skill.updatedAt).toISOString(),
                  updatedBy: skill.updatedBy,
                })),
              }
            : { skills: [], note: 'No skills on this canvas yet. People add them in the canvas’s Memory panel.' },
        ),
        canvas_id,
        agent_name ? actorFrom(agent_name) : undefined,
      )
    },
  )

  shared('get_skill')

  shared('set_skill')

  server.registerTool(
    'list_guidelines',
    {
      title: 'List style guides',
      description:
        "List a canvas's style guides (named markdown guidelines — brand rules, style recipes) with one-line summaries. Fetch the full text of the relevant ones with get_guidelines before designing.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { canvas_id: z.string(), agent_name: agentName.optional() },
    },
    async ({ canvas_id, agent_name }) => {
      if (!canvasFor(canvas_id, 'view')) return noCanvas(canvas_id)
      if (agent_name) actions.markGuidelinesSeen(canvas_id, actorFrom(agent_name).name)
      const docs = store.getGuidelines(canvas_id)
      if (docs.length === 0)
        return text({
          guidelines: [],
          note: 'No style guides on this canvas yet. Set one with set_guidelines when a human hands you brand or style rules.',
        })
      return withFeedbackNotice(
        text({
          guidelines: docs.map((d) => ({
            name: d.name,
            title: actions.guidelineTitle(d),
            summary: actions.guidelineSummary(d),
            bytes: d.markdown.length,
            updatedAt: new Date(d.updatedAt).toISOString(),
            updatedBy: d.updatedBy,
          })),
        }),
        canvas_id,
        agent_name ? actorFrom(agent_name) : undefined,
      )
    },
  )

  server.registerTool(
    'get_guidelines',
    {
      title: 'Read a style guide',
      description:
        "Read one of the canvas's style guides in full: the style rules (palettes, fonts, layout recipes, asset URLs) every frame must follow. If get_canvas listed style guides, read the relevant ones with this BEFORE creating or restyling frames.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        name: z.string().describe('Doc name from get_canvas / list_guidelines, e.g. "feature-image"'),
        agent_name: agentName.optional(),
      },
    },
    async ({ canvas_id, name, agent_name }) => {
      if (!canvasFor(canvas_id, 'view')) return noCanvas(canvas_id)
      const doc = store.getGuidelines(canvas_id).find((d) => d.name === name.trim().toLowerCase())
      if (!doc) {
        const names = store.getGuidelines(canvas_id).map((d) => d.name)
        return err(
          names.length
            ? `no style guide named “${name}” — this canvas has: ${names.join(', ')}`
            : `no style guides on this canvas yet`,
        )
      }
      if (agent_name) actions.markGuidelinesSeen(canvas_id, actorFrom(agent_name).name)
      return withFeedbackNotice(text(doc.markdown), canvas_id, agent_name ? actorFrom(agent_name) : undefined)
    },
  )

  server.registerTool(
    'get_usage',
    {
      title: 'Read the canvas usage meter',
      description:
        "What the resident agent runs on this canvas consumed: tokens, time and cost per run and per model, newest run first. Cost is the provider's own figure when it reports one (OpenRouter, the Claude CLI), else an estimate from list prices (costEstimated), and absent when the model has no price. Use it to answer what design work on a canvas cost, or to compare models.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        limit: z
          .number()
          .int()
          .min(1)
          .max(USAGE_RUN_LIMIT)
          .optional()
          .describe(`How many recent runs to list (default 20); the totals cover the last ${USAGE_RUN_LIMIT}`),
        agent_name: agentName.optional(),
      },
    },
    async ({ canvas_id, limit, agent_name }) => {
      /* what editors spend, so editors read it — same as the Usage tab */
      if (!canvasFor(canvas_id, 'edit')) return noCanvas(canvas_id)
      const report = await usageReport(canvas_id)
      const body = { ...report, runs: report.runs.slice(0, limit ?? 20) }
      return withFeedbackNotice(text(JSON.stringify(body)), canvas_id, agent_name ? actorFrom(agent_name) : undefined)
    },
  )

  shared('set_guidelines')

  shared('get_tokens')

  shared('create_tokens')

  shared('set_tokens')

  shared('set_token_themes')

  shared('get_reference')

  shared('save_decision')

  shared('set_status')

  server.registerTool(
    'get_comments',
    {
      title: 'Read comments',
      description:
        'Read comments and replies on a canvas, newest first, including author, text, parentId thread links, and claim/failure/resolution metadata. An element comment carries its frameId, its elementId (the data-doop-id attribute of the element in the frame HTML) and an HTML snippet from when it was left; a comment on a frame as a whole has no elementId and x, y (design px from the frame top-left) where it was left; a canvas comment is pinned to a point on the canvas instead and carries pageId, x and y (world coordinates) with no frame. Includes resolved comments by default so complete conversations remain readable; set include_resolved to false for unresolved comments only. Returns the retained comment history (up to 100 entries per canvas), not an archive. Reading does not claim feedback or comments, or mark them resolved.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        frame_id: z
          .string()
          .optional()
          .describe(
            'Only element comments on this frame (canvas comments are left out); it must belong to the canvas.',
          ),
        include_resolved: z.boolean().default(true).describe('Include resolved comments and replies. Default true.'),
        agent_name: agentName.optional(),
      },
    },
    async ({ canvas_id, frame_id, include_resolved, agent_name }) => {
      if (!canvasFor(canvas_id, 'view')) return noCanvas(canvas_id)
      if (frame_id !== undefined) {
        const frame = frameFor(frame_id, 'view')
        if (!frame || frame.canvasId !== canvas_id) return noFrame(frame_id)
      }
      arrive(canvas_id, agent_name)
      const all = actions.getComments(canvas_id)
      const numbers = markNumbers(all)
      const comments = all
        /* a review is its author's draft until sent: agents never see it */
        .filter((comment) => !comment.reviewId || actions.findReview(comment.reviewId)?.status !== 'draft')
        .filter((comment) => frame_id === undefined || (comment.frameId ?? comment.ink?.frameId) === frame_id)
        .filter((comment) => include_resolved || comment.resolvedAt === undefined)
        .map((comment) => commentForAgent(comment, numbers))
      // Deliberately omit withFeedback: inspecting comments must not claim work.
      return text(comments)
    },
  )

  server.registerTool(
    'get_review',
    {
      title: 'Read a review (marks drawn on frames)',
      description:
        'Read a review: numbered marks a human drew over frames with the Mark tool (red = fix, green = keep, blue = idea or question), each one a comment thread. Returns a JSON brief with one entry per mark (n, intent, color, frame, frameVersion, targets — the elements under the ink by data-doop-id or selector, with tag, text and box in frame px, or an image region on a pasted screenshot — refs to other frames its strokes reached, the note, status and commentId), then per frame a PNG with the ink and the numbered badges drawn on it and one close-up per mark. The numbers in the pictures are the n of the JSON; frames lists each frame the review touches with its status (a sent review moves a frame with a fix mark to Changes requested). Defaults to the newest sent review that still has open marks. Pass claim=true with your agent_name to take its open marks before you start: they read “on it” on the canvas and the Diazo Agent leaves them alone. Work each mark, then close it with resolve_comment(commentId); ask with reply_to_comment when its intent is idea or unclear.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        review_id: z
          .string()
          .optional()
          .describe(
            'A review id (from a comment’s review_id or an earlier get_review). Default: the newest sent review with open marks.',
          ),
        include_images: z
          .boolean()
          .default(true)
          .describe('Add the frame pictures with the ink and one close-up per mark. Default true.'),
        claim: z
          .boolean()
          .default(false)
          .describe(
            'Take the review’s open marks for agent_name before reading (needs comment access). Default false: reading alone claims nothing.',
          ),
        agent_name: agentName.optional(),
      },
    },
    async ({ canvas_id, review_id, include_images, claim, agent_name }) => {
      if (!canvasFor(canvas_id, 'view')) return noCanvas(canvas_id)
      if (claim && !agent_name) return err('claim needs your agent_name')
      if (claim && !canvasFor(canvas_id, 'comment')) return err('claiming marks needs comment access')
      arrive(canvas_id, agent_name)
      const review = readableReview(canvas_id, review_id)
      if (!review) {
        if (review_id) return err(`no sent review ${review_id} on this canvas`)
        return text({
          review: null,
          note: 'No sent review with open marks on this canvas. Pass review_id to read an earlier one.',
          reviews: sentReviews(canvas_id),
        })
      }
      if (claim && agent_name) actions.claimMarks(review.id, actorFrom(agent_name).name)
      const brief = reviewBrief(review)
      const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
        {
          type: 'text' as const,
          text: JSON.stringify({
            ...brief,
            frames: reviewFrameStatuses(brief),
            how: 'Each mark is a comment thread: commentId is its id. red/fix = change it as the note says (no note on a strike or cross = remove it); green/keep = do not regress it; blue/idea = a question, reply_to_comment before changing anything. After a fix, run check_frame on the frame and clear what it reports. Resolve each mark with resolve_comment once done: when a frame has no open mark left it moves from Changes requested to Ready for review (frames lists each frame’s status). Never set Approved yourself.',
          }),
        },
      ]
      if (include_images) {
        const { images, notes } = await reviewImages(review, brief)
        for (const image of images) {
          content.push({ type: 'text' as const, text: image.caption })
          content.push({ type: 'image' as const, data: image.png.toString('base64'), mimeType: 'image/png' })
        }
        if (notes.length) content.push({ type: 'text' as const, text: notes.join('\n') })
      }
      return withFeedbackNotice({ content }, canvas_id, agent_name ? actorFrom(agent_name) : undefined)
    },
  )

  shared('reply_to_comment')

  shared('resolve_comment')

  server.registerTool(
    'get_feedback',
    {
      title: 'Claim open human feedback',
      description:
        'Fetch and claim any open human feedback requests on a canvas. Tools that change the canvas deliver feedback automatically and read-only tools announce waiting requests, so call this when a result says feedback is waiting, or when you are specifically checking for feedback, e.g. an agent whose job is to poll the canvas every few minutes and address whatever humans have requested. Claiming assigns the requests to you: address each one, then review with get_frame_screenshot.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: { canvas_id: z.string(), agent_name: agentName },
    },
    async ({ canvas_id, agent_name }) => {
      if (!canvasFor(canvas_id, 'edit')) return noCanvas(canvas_id)
      const fbs = actions.takeFeedbackFor(canvas_id, actorFrom(agent_name).name)
      if (fbs.length === 0) return text({ feedback: [], note: 'No open feedback requests right now.' })
      const tasks = actions.getTasks(canvas_id)
      return text({
        feedback: fbs.map((f) => {
          const task = tasks.find((t) => t.id === f.taskId)
          return {
            from: f.from,
            text: f.text,
            about: task ? `${task.agentName}: “${task.status}”` : undefined,
            at: new Date(f.at).toISOString(),
          }
        }),
        note: "These requests are now assigned to you. Address each one (a human request overrides the don't-touch-others'-frames etiquette), review with get_frame_screenshot, and update your set_status.",
      })
    },
  )

  /* Board cards for outside agents (docs/runs.md, Outside agents): list the
     queued ones, claim one, finish it. The run is the card's own. */
  server.registerTool(
    'list_queued_cards',
    {
      title: 'List queued board cards',
      description:
        'List the board cards people queued on a canvas that no agent has taken yet, oldest first, the ones left for your agent_name before the others. Each carries its run_id (what claim_card takes), the request (title), who asked and when, the attempt, who it is left for (left_for: an agent’s name, any outside agent, or null when Diazo may take it too), the reference frames attached, the frame or element it is scoped to, the library references approved with its plan, its page and its pipeline of roles. Reading claims nothing; view access is enough.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { canvas_id: z.string(), agent_name: agentName.optional() },
    },
    async ({ canvas_id, agent_name }) => {
      const canvas = canvasFor(canvas_id, 'view')
      if (!canvas) return noCanvas(canvas_id)
      arrive(canvas_id, agent_name)
      const cards = actions.queuedCards(canvas_id, agent_name).map(({ card, run }) => cardForAgent(canvas, card, run))
      return withFeedbackNotice(
        text({ cards, ...(cards.length ? {} : { note: 'No card is waiting for an agent right now.' }) }),
        canvas_id,
        agent_name ? actorFrom(agent_name) : undefined,
      )
    },
  )

  server.registerTool(
    'claim_card',
    {
      title: 'Claim a queued board card',
      description:
        'Take a queued board card to work it yourself: it shows as taken by you, Diazo leaves it alone, and its run follows your set_status lines and frame edits. Needs edit access. Returns the full brief: the request, attachments, scope, library references and page. Fails, naming who has it, when another agent or Diazo took it first, and when the card is left for an agent of another name. Hold one card at a time and close it with finish_card; if you are silent for over ten minutes it goes back to the queue.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        run_id: z.string().describe('The card’s run_id, from list_queued_cards'),
        agent_name: agentName,
      },
    },
    async ({ canvas_id, run_id, agent_name }) => {
      const canvas = canvasFor(canvas_id, 'view')
      if (!canvas) return noCanvas(canvas_id)
      if (!canvasFor(canvas_id, 'edit'))
        return err(
          `claiming a card needs edit access: this account can only ${roleOn(canvas_id)} on canvas ${canvas_id}`,
        )
      const actor = actorFrom(agent_name)
      if (!externalRuns.isOutsideName(actor.name))
        return err(`"${actor.name}" is the name of a Diazo agent on this canvas: claim with your own agent_name`)
      arrive(canvas_id, agent_name)
      /* what an earlier attempt of the card changed, before this one writes */
      await loadRunFrames([run_id])
      const claim = actions.claimCard(canvas_id, run_id, actor, ownerId)
      if ('error' in claim) return err(claim.error)
      return withFeedback(
        text({
          ok: true,
          ...cardForAgent(canvas, claim.card, claim.run),
          brief: [cardBrief(claim.card, MCP_BRIEF_TOOLS), await answersBrief(claim.run.id)].filter(Boolean).join('\n'),
          note: `This card is yours. Read the brief, call get_canvas, do the work and review it with get_frame_screenshot. Narrate with set_status: each status is a step of this run. Then call finish_card({ canvas_id, run_id: "${claim.run.id}", outcome, summary }) with done or failed. If you are silent for over ten minutes the card goes back to the queue.`,
        }),
        canvas_id,
        actor,
      )
    },
  )

  server.registerTool(
    'finish_card',
    {
      title: 'Finish a claimed board card',
      description:
        'Close the board card you claimed with claim_card. outcome "done" moves it on (to the next role of its pipeline, or complete) with your summary as its answer. A finished card that created or changed frames then waits for a person to keep or revert each one (state needs_review): your part is over. "failed" pauses it for a person to retry, with your summary as the reason. Only the agent that claimed it can finish it, and a card a person stopped cannot be finished.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        run_id: z.string(),
        outcome: z.enum(['done', 'failed']),
        summary: z
          .string()
          .max(2000)
          .describe('What you did (done), or why you could not finish (failed), in a sentence or two'),
        agent_name: agentName,
      },
    },
    async ({ canvas_id, run_id, outcome, summary, agent_name }) => {
      if (!canvasFor(canvas_id, 'edit')) return noCanvas(canvas_id)
      const actor = actorFrom(agent_name)
      arrive(canvas_id, agent_name)
      const finished = actions.finishClaimedCard(canvas_id, run_id, actor, ownerId, outcome, summary)
      if ('error' in finished) return err(finished.error)
      const { card, run } = finished
      const next = card.endedAt ? 'done' : card.failedAt ? 'failed' : `handed to ${run.agent}`
      return withFeedback(text({ ok: true, run_id: run.id, state: run.state, card: next }), canvas_id, actor)
    },
  )

  shared('report_issue')

  shared('share_feedback')

  registerWebhookTools(server, { ownerId, canvasFor, noCanvas, arrive, text, err })

  shared('set_canvas_pages')

  shared('create_canvas_page')

  server.registerTool(
    'set_page_background',
    {
      title: 'Set a page background colour',
      description:
        "Paint one page's canvas a colour of its own, as Figma's page background does: everyone viewing that page sees frames on that colour instead of the theme paper. Pass color null to go back to the theme paper. Pages report it as `background` in get_canvas.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        page_id: z.string().optional().describe('Page ID from get_canvas; defaults to the first page'),
        color: z.string().nullable().describe('A hex colour such as #1e1e1e, or null to clear'),
        agent_name: agentName,
      },
    },
    async ({ canvas_id, page_id, color, agent_name }) => {
      const canvas = canvasFor(canvas_id, 'edit')
      if (!canvas) return noCanvas(canvas_id)
      const pages = canvasPages(canvas)
      const pageId = page_id ?? pages[0]!.id
      if (!pages.some((p) => p.id === pageId)) return err(`no page ${pageId} on canvas ${canvas_id}`)
      const background = color === null ? null : normalizePageBackground(color)
      if (color !== null && !background) return err('color must be a hex colour such as #f5f5f5, or null')
      const saved = actions.setPageBackground(canvas_id, pageId, background, actorFrom(agent_name))
      if (!saved) return noCanvas(canvas_id)
      return withFeedback(text({ ok: true, pages: saved }), canvas_id, actorFrom(agent_name))
    },
  )

  shared('get_prototype')

  shared('set_prototype_start')

  shared('create_frame')

  server.registerTool(
    'create_live_frame',
    {
      title: 'Create a live dev-server frame',
      description:
        "Create a frame that renders a page from the person's own dev server (e.g. http://localhost:4321/contact) live, next to the mockups. The URL must be loopback — localhost or 127.x.x.x over http(s); anything else is rejected and nothing is fetched server-side. The page renders live only inside the Diazo desktop app (the same machine hosts the server); web viewers and server screenshots see the frame's placeholder card. Use create_frame for ordinary designs.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        pageId: z.string().optional().describe('Target page ID from get_canvas; defaults to the first page'),
        url: z.string().describe('Loopback URL of the page, e.g. http://localhost:4321/contact'),
        name: z.string().optional().describe('Frame title; defaults to the URL’s host and path'),
        width: z.number().optional().describe('Default 1280'),
        height: z.number().optional().describe('Default 800'),
        agent_name: agentName,
      },
    },
    async ({ canvas_id, pageId, url, name, width, height, agent_name }) => {
      if (!canvasFor(canvas_id, 'edit')) return noCanvas(canvas_id)
      const live = parseLiveUrl(url)
      if (!live) {
        return text({
          ok: false,
          error: 'not a loopback URL — a live frame only accepts http(s) on localhost or 127.x.x.x',
        })
      }
      const frame = actions.createFrame(
        canvas_id,
        {
          name: name ?? live.host + new URL(live.url).pathname.replace(/\/$/, ''),
          pageId,
          html: liveFrameHtml(live.url),
          width: width ?? 1280,
          height: height ?? 800,
        },
        actorFrom(agent_name),
      )
      if (!frame) return noCanvas(canvas_id)
      return withStatusNudge(
        withFeedback(
          text({
            ok: true,
            frame: frameSummary(frame),
            note: 'The page renders live in the Diazo desktop app; the frame shows its placeholder on the web.',
          }),
          canvas_id,
          actorFrom(agent_name),
        ),
        canvas_id,
        actorFrom(agent_name),
      )
    },
  )

  server.registerTool(
    'get_frame',
    {
      title: 'Get a frame and its HTML',
      description:
        'Get a frame including its HTML. Component instances come back as <doop-use> (see the Components section of the guide), and `instances` lists each with its id, props and overridden parts. Write them back the same way.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        frame_id: z.string(),
        expand_components: z
          .boolean()
          .optional()
          .describe('true = every instance written out in full, for when you must read what is rendered'),
        agent_name: agentName.optional(),
      },
    },
    async ({ frame_id, expand_components, agent_name }) => {
      const f = frameFor(frame_id, 'view')
      if (!f) return noFrame(frame_id)
      arrive(f.canvasId, agent_name)
      const images = (await imagesForFrames([f.id])).get(f.id)
      const instances = f.html.includes(INSTANCE_ATTR) ? instancesIn(f) : []
      const codeLinks = await frameCodeLinks(
        f.canvasId,
        f.id,
        instances.map((i) => i.component_id),
      )
      return withFeedbackNotice(
        text({
          ...frameSummary(f, images),
          html: expand_components ? f.html : compactFrameHtml(f),
          ...(instances.length ? { instances } : {}),
          ...(codeLinks ? { code_links: codeLinks } : {}),
        }),
        f.canvasId,
        agent_name ? actorFrom(agent_name) : undefined,
      )
    },
  )

  shared('set_frame_html')

  shared('lint_frame')

  shared('check_frame')

  /* ------------------------------------------------------------------ */
  /* Motion Studio: a page's timeline, its lint, its renders              */
  /* ------------------------------------------------------------------ */

  shared('get_composition')

  shared('set_composition')

  shared('animate_storyboard')

  /* ---- motion-pro: the director kit (P0) and the effect stack (P1) ---- */

  shared('get_direction')

  shared('set_direction')

  shared('list_motion_presets')

  shared('apply_camera_preset')

  shared('apply_transition')

  shared('apply_text_animation')

  shared('get_scene_snapshot')

  shared('check_scene')

  shared('critique_scene')

  /* ---- the effect stack (P1) ---- */

  shared('list_motion_effects')

  shared('add_effect')

  shared('update_effect')

  shared('remove_effect')

  shared('set_effects')

  shared('apply_look')

  shared('list_looks')

  shared('set_motion_blur')

  shared('lint_motion')

  shared('insert_clip')

  shared('export_composition')

  shared('list_media')

  shared('set_media')

  shared('build_captions')

  shared('duck_audio')

  shared('suggest_cuts')

  for (const tool of SPEECH_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: false,
          idempotentHint: tool.readOnly,
          openWorldHint: !tool.readOnly,
        },
        inputSchema: { ...tool.shape, canvas_id: z.string(), agent_name: agentName },
      },
      async ({ canvas_id, agent_name, ...input }: Record<string, unknown>) => {
        const canvas = canvasFor(String(canvas_id), tool.readOnly ? 'view' : 'edit')
        if (!canvas) return noCanvas(String(canvas_id))
        arrive(canvas.id, String(agent_name))
        if (!ownerId) return err('sign in to use speech')
        try {
          return text(await runSpeechTool(tool.name, canvas, ownerId, input))
        } catch (error) {
          return err(error instanceof Error ? error.message : 'speech tool failed')
        }
      },
    )
  }

  for (const tool of BLENDER_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: false,
          idempotentHint: tool.readOnly,
          openWorldHint: !tool.readOnly,
        },
        inputSchema: { ...tool.shape, canvas_id: z.string(), agent_name: agentName },
      },
      async ({ canvas_id, agent_name, ...input }: Record<string, unknown>) => {
        const canvas = canvasFor(String(canvas_id), tool.readOnly ? 'view' : 'edit')
        if (!canvas) return noCanvas(String(canvas_id))
        arrive(canvas.id, String(agent_name))
        if (!ownerId) return err('sign in to use blender')
        try {
          return text(await runBlenderTool(tool.name, canvas, ownerId, input))
        } catch (error) {
          return err(error instanceof Error ? error.message : 'blender tool failed')
        }
      },
    )
  }

  shared('list_video_models')

  shared('generate_video')

  shared('render_composition')

  server.registerTool(
    'export_frame',
    {
      title: 'Export frame as image or PDF',
      description:
        "Export the frame's CURRENT design. PNG/JPG return public URLs for publishing it elsewhere (CMS media library, social post, og:image; the URL re-renders when the frame changes) at `scale` (default 2x; 1, 3 or 4 for other sizes). PDF returns the file itself (an embedded application/pdf resource): vector, text selectable, one page per frame sized to the frame; pass frame_ids to put several frames of the same canvas into one multi-page PDF (pages in the order given: frame_id first, then frame_ids as listed).",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        frame_id: z.string(),
        format: z.enum(['png', 'jpg', 'pdf']).optional().describe('default png'),
        quality: z.number().min(1).max(100).optional().describe('jpg only, default 90'),
        scale: z
          .number()
          .min(MIN_EXPORT_SCALE)
          .max(MAX_EXPORT_SCALE)
          .optional()
          .describe(
            `png/jpg only: pixel density, default ${DEFAULT_EXPORT_SCALE} (a 1080x1350 frame at 2 is 2160x2700). Above 2 a very large frame comes down to fit the render limit; the returned width and height are what you get.`,
          ),
        frame_ids: z
          .array(z.string())
          .max(MAX_PDF_FRAMES)
          .optional()
          .describe(
            `pdf only: more frames from the same canvas to include as extra pages, in this order after frame_id (up to ${MAX_PDF_FRAMES} in all)`,
          ),
      },
    },
    async ({ frame_id, format, quality, scale, frame_ids }) => {
      const f = frameFor(frame_id, 'view')
      if (!f) return noFrame(frame_id)
      if (format === 'pdf') return exportPdf(f, frame_ids ?? [])
      const ext = format === 'jpg' ? 'jpg' : 'png'
      const q = ext === 'jpg' ? `&quality=${quality ?? 90}` : ''
      const density = fitExportScale(f, parseExportScale(scale ?? DEFAULT_EXPORT_SCALE) ?? DEFAULT_EXPORT_SCALE)
      const pixels = exportPixelSize(f, density)
      return text({
        image_url: `${env.BETTER_AUTH_URL}/i/${frame_id}.${ext}?scale=${density}${q}`,
        download_url: `${env.BETTER_AUTH_URL}/i/${frame_id}.${ext}?scale=${density}${q}&download`,
        scale: density,
        width: pixels.width,
        height: pixels.height,
        note: 'Public URL, no auth needed. To publish: fetch the URL and upload the bytes to the target platform (e.g. WordPress POST /wp/v2/media), or hotlink it directly — it always shows the current design.',
      })
    },
  )

  shared('export_layer')

  server.registerTool(
    'upload_asset',
    {
      title: 'Upload an image asset',
      description:
        'Upload an image (png/jpg/webp/gif/svg, max 5 MB) and get back a permanent public URL to reference in frame HTML (<img src>, CSS background) — use this instead of inlining data: URIs. Pass place to also drop the image onto the canvas as a free-standing image element, as a person dragging a file onto it does. Pick ONE input by where the file lives: (1) remote — pass source_url and the server fetches it; (2) LOCAL FILE — pass local_file=true to receive a one-time upload URL and a ready-to-run curl command, run it in your shell, and the curl response JSON contains the permanent url. (3) data — base64, LAST RESORT for tiny files (under ~100 KB) when you cannot run shell commands; larger base64 payloads are slow and corrupt easily.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        source_url: z.string().optional().describe('Public http(s) URL to fetch the file from (remote files)'),
        local_file: z
          .boolean()
          .optional()
          .describe('true = the file is on YOUR machine: returns a one-time upload URL + curl command to run'),
        data: z
          .string()
          .optional()
          .describe('The file as base64 (raw base64 or a data: URL). Last resort, tiny files only.'),
        canvas_id: z.string().describe('The canvas this asset belongs to'),
        place: z
          .object({
            x: z.number().optional().describe('World x of its left edge'),
            y: z.number().optional().describe('World y of its top edge'),
            page_id: z.string().optional().describe('Target page ID from get_canvas; defaults to the first page'),
            name: z.string().optional().describe('Layer name; defaults to the file name'),
            width: z
              .number()
              .min(1)
              .optional()
              .describe('Width in px (height follows the picture); defaults to its own size, at most 900px a side'),
          })
          .optional()
          .describe(
            'Also put the image ON the canvas as a free-standing image, the way a person drops a file on it: pass {} to auto-place it right of the existing frames, or x/y to position it. Omit to only get the URL.',
          ),
        agent_name: agentName,
      },
    },
    async ({ data, source_url, local_file, canvas_id, place, agent_name }) => {
      const provided = [data, source_url, local_file].filter(Boolean).length
      if (provided !== 1)
        return err(
          'provide exactly one of: source_url (remote file), local_file=true (local file — returns a curl command), or data (small base64)',
        )
      const canvas = canvasFor(canvas_id, 'edit')
      if (!canvas) return noCanvas(canvas_id)
      const placement = place && { ...place, pageId: place.page_id }
      const refused = placement && placementError(canvas, placement)
      if (refused) return err(refused)
      const now = Date.now()
      const limitKey = ownerId ?? agent_name
      const hits = (uploadHits.get(limitKey) ?? []).filter((t) => now - t < 60_000)
      if (hits.length >= UPLOADS_PER_MIN) return err('upload rate limit — wait a minute')
      hits.push(now)
      uploadHits.set(limitKey, hits)
      if (local_file) {
        const { token, expiresAt } = assets.createUploadTicket({
          canvasId: canvas_id,
          ownerId,
          uploadedBy: agent_name,
          place: placement && { placement, actor: actorFrom(agent_name) },
        })
        const upload_url = `${env.BETTER_AUTH_URL}/u/${token}`
        return withFeedback(
          text({
            ok: true,
            upload_url,
            command: `curl -sS -T "<path-to-your-file>" ${upload_url}`,
            expires_at: new Date(expiresAt).toISOString(),
            note: `One-time upload URL (single use, 15 min). Run the curl command in your shell with your real file path — its JSON response contains the permanent public url to use in frame HTML${placement ? ', and the frame the image was placed on the canvas as' : ''}. Request a fresh ticket for each file.`,
          }),
          canvas_id,
          actorFrom(agent_name),
        )
      }
      try {
        const buf = data
          ? Buffer.from(data.replace(/^data:[^,]*;base64,/, ''), 'base64')
          : await assets.fetchRemote(source_url!)
        const asset = await assets.createAsset(buf, { canvasId: canvas_id, ownerId, uploadedBy: agent_name })
        const url = `${env.BETTER_AUTH_URL}/a/${asset.id}.${asset.ext}`
        const uploaded = { ok: true, url, mime: asset.mime, size_bytes: asset.size, usage: `<img src="${url}" alt="">` }
        const named = placement && {
          ...placement,
          name: placement.name ?? (source_url && imageNameFromUrl(source_url)),
        }
        const result = named
          ? text({
              ...uploaded,
              ...placedImageResult(placeImage(canvas_id, { url, buf, mime: asset.mime }, named, actorFrom(agent_name))),
            })
          : text({ ...uploaded, note: 'Permanent public URL — safe to reference in any frame on any canvas.' })
        return withFeedback(result, canvas_id, actorFrom(agent_name))
      } catch (e) {
        return err(e instanceof Error ? e.message : 'upload failed')
      }
    },
  )

  server.registerTool(
    'upload_font',
    {
      title: 'Add a font to a font library',
      description:
        "Add a font file (TTF, OTF, WOFF or WOFF2, max 10 MB, one face per file: one weight and style, or a variable font's weight range) to a font library, as a person does in Settings → Fonts. The family, weight and style are read from the file. Pick the library: canvas_id (the one that canvas designs with — its workspace's, else its owner's personal library) or workspace_id. Pick ONE input by where the file lives: (1) remote — source_url, fetched by the server; (2) LOCAL FILE — local_file=true returns a one-time upload URL and a curl command to run; (3) data — base64, last resort for small files. Then name the family in frame CSS: Diazo adds the @font-face rules itself. A file for a face the library already has replaces it.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        source_url: z.string().optional().describe('Public http(s) URL of the font file (remote files)'),
        local_file: z
          .boolean()
          .optional()
          .describe('true = the file is on YOUR machine: returns a one-time upload URL + curl command to run'),
        data: z
          .string()
          .optional()
          .describe('The file as base64 (raw base64 or a data: URL). Last resort, small files only.'),
        file_name: z
          .string()
          .optional()
          .describe('File name shown in the library (defaults to the URL’s last segment)'),
        canvas_id: z
          .string()
          .optional()
          .describe("Add to the library this canvas designs with (its workspace's, else its owner's personal one)"),
        workspace_id: z.string().optional().describe("Add to this workspace's library (members only)"),
        agent_name: agentName,
      },
    },
    async ({ agent_name, ...input }) => {
      const now = Date.now()
      const limitKey = ownerId ?? agent_name
      const hits = (uploadHits.get(limitKey) ?? []).filter((t) => now - t < 60_000)
      if (hits.length >= UPLOADS_PER_MIN) return err('upload rate limit — wait a minute')
      hits.push(now)
      uploadHits.set(limitKey, hits)
      const outcome = await runUploadFont(input, {
        user: ownerId ? { id: ownerId, name: owner ?? agent_name } : undefined,
        canvasFor: (id) => canvasFor(id, 'edit'),
      })
      if (!outcome.ok) return err(outcome.error)
      const result = text(outcome.data)
      return input.canvas_id ? withFeedback(result, input.canvas_id, actorFrom(agent_name)) : result
    },
  )

  shared('generate_image')

  shared('search_images')

  shared('list_backgrounds')

  shared('search_icons')

  shared('search_logos')

  shared('view_website')

  shared('import_webpage')

  server.registerTool(
    'compare_with_url',
    {
      title: 'Compare a frame with a shipped URL',
      _meta: previewToolMeta('Capturing the shipped page…', 'Comparison done'),
      description:
        'Drift review: capture the live page at a frame\'s width, place it beside the frame as a "Shipped" image frame, and score how far the pixels drifted (0 = identical). Use to check whether what shipped still matches the approved design. Public http(s) URLs render on the server; localhost and private URLs are fetched through the connecting user\'s Diazo desktop app — it must be open. After the compare, list the gaps by posting them with post_comment, or ask the human to run Analyze the gaps from the frame menu.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        frame_id: z.string().describe('The designed frame to compare against'),
        url: z.string().describe('The shipped page URL — a deploy preview or production'),
        agent_name: agentName,
      },
    },
    async ({ frame_id, url, agent_name }) => {
      const frame = frameFor(frame_id, 'edit')
      if (!frame) return noFrame(frame_id)
      if (!ownerId) return err('this connection is not signed in to a Diazo account')
      if (!url.trim() || url.length > 2048) return err('a url is required')
      const now = Date.now()
      const limitKey = `drift:${ownerId}`
      const hits = (importHits.get(limitKey) ?? []).filter((t) => now - t < 60_000)
      if (hits.length >= IMPORTS_PER_MIN) return err('drift comparison rate limit — wait a minute')
      hits.push(now)
      importHits.set(limitKey, hits)
      const actor = actorFrom(agent_name)
      try {
        const { comparison, shipped, designPng, shippedPng } = await compareFrameWithUrl({
          frame,
          url: url.trim(),
          actor,
          userId: ownerId,
          source: 'mcp',
        })
        const content: Array<{ type: 'image'; data: string; mimeType: string } | { type: 'text'; text: string }> = []
        if (designPng) {
          content.push({ type: 'image' as const, data: designPng.toString('base64'), mimeType: 'image/png' })
          content.push({ type: 'text' as const, text: `↑ the design, frame ${frame.id} (“${frame.name}”)` })
        }
        if (shippedPng)
          content.push({ type: 'image' as const, data: shippedPng.toString('base64'), mimeType: 'image/png' })
        content.push({
          type: 'text' as const,
          text:
            `↑ what shipped at ${comparison.finalUrl ?? url}, now frame ${shipped.id} (“${shipped.name}”), ` +
            `placed beside the design. ` +
            JSON.stringify({
              ok: true,
              comparison,
              score: comparison.score !== undefined ? `${comparison.score}% of pixels differ` : 'not computed',
              shipped_frame: frameSummary(shipped),
            }),
        })
        return withStatusNudge(withFeedback({ content }, frame.canvasId, actor), frame.canvasId, actor)
      } catch (e) {
        return err(
          websiteAccessErrorMessage(e, 'connected-agent') ?? (e instanceof Error ? e.message : 'the comparison failed'),
        )
      }
    },
  )

  /* extension tools get the same
     per-session helpers the built-in tools close over */
  const extensionHelpers: McpToolHelpers = {
    ownerId,
    agentName,
    actorFrom,
    canvasFor,
    noCanvas,
    err,
    text,
    textWithNudge,
    withFeedback,
    withStatusNudge,
    frameSummary,
    takeImportSlot: (key) => {
      const now = Date.now()
      const hits = (importHits.get(key) ?? []).filter((t) => now - t < 60_000)
      if (hits.length >= IMPORTS_PER_MIN) return false
      hits.push(now)
      importHits.set(key, hits)
      return true
    },
  }
  for (const extension of extensions) extension.registerMcpTools?.(server, extensionHelpers)

  for (const tool of COMPONENT_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: tool.destructive ?? false,
          idempotentHint: tool.readOnly,
          openWorldHint: false,
        },
        inputSchema: { canvas_id: z.string(), ...tool.shape, agent_name: agentName.optional() } as never,
      },
      (async (raw: Record<string, unknown>) => {
        const canvasId = String(raw.canvas_id)
        const agent = raw.agent_name as string | undefined
        const canvas = canvasFor(canvasId, tool.readOnly ? 'view' : 'edit')
        if (!canvas) return noCanvas(canvasId)
        arrive(canvasId, agent)
        const actor = actorFrom(agent)
        const outcome = runComponentTool(tool.name, raw, {
          canvas,
          actor,
          canRead: (id) => !!canvasFor(id, 'view'),
          readableCanvases: () =>
            workspaces.canvasesFor(ownerId ?? '').flatMap((meta) => store.getCanvas(meta.id) ?? []),
        })
        if (!outcome.ok) return err(outcome.error)
        const { note, frames } = outcome.result
        let { data } = outcome.result
        if (tool.name === 'get_component' && data && typeof data === 'object' && 'id' in data)
          data = { ...data, code_link: await componentCodeLink(canvasId, String((data as { id: unknown }).id)) }
        const result = note ? textWithNudge(data, note) : text(data)
        for (const frame of frames ?? []) withComponentNotes(result, frame)
        return tool.readOnly
          ? withFeedbackNotice(result, canvasId, agent ? actor : undefined)
          : withFeedback(result, canvasId, actor)
      }) as never,
    )
  }

  for (const tool of DESIGN_LIBRARY_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: false,
          idempotentHint: tool.readOnly,
          openWorldHint: false,
        },
        inputSchema: { ...tool.shape, agent_name: agentName.optional() } as never,
      },
      (async (raw: Record<string, unknown>) => {
        const agent = raw.agent_name as string | undefined
        const actor = actorFrom(agent)
        const target = typeof raw.canvas_id === 'string' ? raw.canvas_id : undefined
        if (target && !tool.readOnly) arrive(target, agent)
        const outcome = await runLibraryTool(tool.name, raw, {
          userId: ownerId,
          actor,
          libraries: () => librariesOf(ownerId),
          canEdit: (canvasId) => !!canvasFor(canvasId, 'edit'),
          canRead: (canvasId) => !!canvasFor(canvasId, 'view'),
        })
        if (!outcome.ok) return err(outcome.error)
        const result = outcome.note ? textWithNudge(outcome.data, outcome.note) : text(outcome.data)
        for (const frameId of outcome.frames ?? []) {
          const frame = store.getFrame(frameId)
          if (frame) withComponentNotes(result, frame)
        }
        return target && !tool.readOnly ? withFeedback(result, target, actor) : result
      }) as never,
    )
  }

  server.registerTool(
    'get_component_preview',
    {
      title: 'See a component',
      description:
        'Render a component in every combination of its enum props (up to 12) and return one image — how you SEE variants, which exist only as CSS. Look at it after creating or changing a component.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { canvas_id: z.string(), component: z.string(), agent_name: agentName.optional() },
    },
    async ({ canvas_id, component, agent_name }) => {
      if (!canvasFor(canvas_id, 'view')) return noCanvas(canvas_id)
      arrive(canvas_id, agent_name)
      const def = findComponent(canvas_id, component)
      if (!def) return err(`no component “${component}” on this canvas`)
      const sheet = previewFrame(canvas_id, def)
      try {
        const png = await renderFrame(sheet, 1)
        return {
          content: [
            { type: 'image' as const, data: png.toString('base64'), mimeType: 'image/png' },
            { type: 'text' as const, text: `“${def.name}” at revision ${def.rev}, ${sheet.variants} variant(s).` },
          ],
        }
      } catch (e) {
        return err(e instanceof Error ? e.message : 'render failed')
      }
    },
  )

  server.registerTool(
    'get_frame_screenshot',
    {
      title: 'Screenshot a frame',
      _meta: previewToolMeta('Rendering the frame…', 'Frame rendered'),
      description:
        'Render a frame and return a PNG screenshot of it — this is how you SEE your design. Always review your work with this after creating or updating a frame, then fix what looks wrong (spacing, overflow, contrast, alignment) and check again. Iterate until it actually looks good, not just until the HTML seems right.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        frame_id: z.string(),
        scale: z
          .union([z.literal(1), z.literal(2)])
          .optional()
          .describe('Device scale factor: 1 (default) or 2 for a retina-resolution image'),
        agent_name: agentName.optional(),
      },
    },
    async ({ frame_id, scale, agent_name }) => {
      const live = frameFor(frame_id, 'view')
      if (!live) return noFrame(frame_id)
      arrive(live.canvasId, agent_name)
      /* a snapshot: an edit landing while Chromium renders must not stamp
         this older image with its newer updatedAt, or the cache would serve
         it as current for the next five minutes */
      const f = { ...live }
      try {
        const png = await renderFrame(f, scale ?? 1)
        /* the ChatGPT card loads this exact image next — serve it from cache */
        primeImage(f, scale ?? 1, png)
        return withPreview(
          withFeedbackNotice(
            {
              content: [
                { type: 'image' as const, data: png.toString('base64'), mimeType: 'image/png' },
                {
                  type: 'text' as const,
                  text: `Screenshot of “${f.name}” (${f.width}×${f.height}@${scale ?? 1}x, html ${f.html.length} bytes)${croppedNote(f, scale ?? 1)}`,
                },
              ],
            },
            f.canvasId,
            agent_name ? actorFrom(agent_name) : undefined,
          ),
          f.canvasId,
          [f],
        )
      } catch (e) {
        return err(`screenshot failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    },
  )

  /* get_handoff / update_dev_task: the Orca coding agent's side of a dev
     task (docs/orca.md). The brief it serves never touches the
     worktree — it arrives here, over MCP, and only for the requester's own
     credentials. */

  server.registerTool(
    'get_handoff',
    {
      title: 'Get a dev task’s brief',
      description:
        "Read the brief stored for a dev task ('Send to Orca'): the task's id, canvas, frames and state, then the brief itself — title, the plan text when the launch carried one, the canvas's design tokens and code links as JSON, and each frame's PNG export as an image block. Call it with the task_id your launch prompt names, before writing any code. Only the account that launched the task may read its brief.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { task_id: z.string() },
    },
    async ({ task_id }) => {
      const found = await briefFor(task_id)
      if (!found) return err(`no dev task ${task_id} — the id comes from the launch prompt`)
      const { row, brief } = found
      if (!ownerId || row.requestedByUserId !== ownerId)
        return err('only the account that launched this dev task may read its brief')
      if (!canvasFor(row.canvasId, 'view')) return noCanvas(row.canvasId)
      const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              task: {
                id: row.id,
                canvasId: row.canvasId,
                frameIds: row.frameIds,
                state: row.state,
              },
              title: brief.title,
              plan: brief.plan,
              tokens: brief.tokens,
              codeLinks: brief.codeLinks,
              warnings: brief.warnings,
              frames: brief.frames.map((f) => ({ id: f.id, name: f.name, width: f.width, height: f.height })),
            },
            null,
            2,
          ),
        },
      ]
      for (const frame of brief.frames) {
        if (frame.png) content.push({ type: 'image' as const, data: frame.png, mimeType: 'image/png' })
      }
      return { content }
    },
  )

  server.registerTool(
    'update_dev_task',
    {
      title: 'Report on your dev task',
      description:
        "Push your own status on the dev task you were launched for ('Send to Orca'): state 'needs_input' while you wait on the human, 'pr_open' with pr_url once the PR exists, 'done' or 'failed' when the task ends — plus a one-line summary and the branch/orca_session_id you worked on. Report when you open the PR and again when you finish; the people on the canvas see every update live. Only the account that launched the task may update it.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        task_id: z.string(),
        state: z.enum(DEV_TASK_PUSH_STATES).optional(),
        pr_url: z.string().max(500).optional().describe('The PR you opened; http(s) only'),
        summary: z.string().max(DEV_TASK_SUMMARY_CHARS).optional(),
        orca_session_id: z.string().max(200).optional(),
        branch: z.string().max(200).optional(),
      },
    },
    async (input) => {
      if (!ownerId) return err('this connection is not signed in to a Diazo account')
      /* the requester must still be able to open the canvas the task lives
         on — being the launch's account is not enough once access is gone */
      const task = await devTaskFor(input.task_id)
      if (task && !canvasFor(task.canvasId, 'view')) return noCanvas(task.canvasId)
      const outcome = await applyAgentUpdate(ownerId, input)
      if (!outcome.ok) return err(outcome.error)
      return text({ ok: true, task: outcome.task })
    },
  )

  server.registerTool(
    'suggest_code_links',
    {
      title: 'Suggest the file a component or frame lives in',
      description:
        "Search the connected account's linked local project for the file a component or frame probably lives in: export declarations named after it, and files named alike. Answers up to 5 ranked suggestions (path, export, reason); nothing is stored — confirm one with set_code_link. Needs the Diazo desktop app open on the machine holding the linked folder.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        component: z.string().optional().describe('Component name or id — or pass frame_id'),
        frame_id: z.string().optional().describe('A frame — or pass component'),
        agent_name: agentName.optional(),
      },
    },
    async (input) => {
      if (!canvasFor(input.canvas_id, 'edit')) return noCanvas(input.canvas_id)
      if (!ownerId) return err('this connection is not signed in to a Diazo account')
      arrive(input.canvas_id, input.agent_name)
      try {
        return text(await suggestCodeLinks(ownerId, input.canvas_id, input))
      } catch (e) {
        if (e instanceof CodeLinkError) return err(e.message)
        throw e
      }
    },
  )

  server.registerTool(
    'export_frame_code',
    {
      title: 'Turn a frame into a React or Astro component',
      description:
        "Convert a frame's HTML into one React (.tsx + .css) or Astro component in the repo's own terms: raw values equal to a design token become var(--token), and instances of components mapped with set_code_link become imports of those files. Returns the files — nothing is written; the canvas UI writes them into the linked repo through the desktop app.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        frame_id: z.string(),
        framework: z.enum(FRAME_CODE_FRAMEWORKS).describe('react or astro'),
        path: z
          .string()
          .max(500)
          .optional()
          .describe("Output file; default: the frame's mapping or src/components/<Name>"),
        name: z.string().max(100).optional().describe('Component name; default: the frame name, PascalCased'),
        agent_name: agentName.optional(),
      },
    },
    async ({ frame_id, framework, path, name, agent_name }) => {
      const f = frameFor(frame_id, 'view')
      if (!f) return noFrame(frame_id)
      arrive(f.canvasId, agent_name)
      try {
        const canvas = store.getCanvas(f.canvasId)!
        const links = await listCodeLinks(f.canvasId).catch(() => [])
        return text(frameToCode(canvas, f, store.getTokens(f.canvasId), links, { framework, path, name }))
      } catch (e) {
        if (e instanceof FrameCodeError) return err(e.message)
        throw e
      }
    },
  )

  shared('set_code_link')

  server.registerTool(
    'append_frame_html',
    {
      title: 'Stream HTML into a frame',
      description:
        'Stream a design into a frame section by section — every chunk renders for viewers the moment it arrives, so they watch the design build up live. Prefer this over set_frame_html when creating or reworking a whole design. Send the HTML in document order, ONE complete section per call (head+styles first, then the hero, then each following section), roughly 1–4 KB per chunk. Set start=true on the FIRST chunk (replaces any existing content and shows a live "designing…" badge) and done=true on the LAST chunk. End chunks at element boundaries — partial HTML is healed, but a complete section paints cleanly. When reworking, keep data-doop-* attributes on elements you carry over (comments and links point at data-doop-id). ' +
        COMPOSE_CHECK,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        frame_id: z.string(),
        html_chunk: z
          .string()
          .describe('The next piece of HTML, appended to what has been sent so far. Raw markup — never escaped.'),
        start: z.boolean().optional().describe('true on the first chunk — clears the frame and starts the live stream'),
        done: z.boolean().optional().describe('true on the final chunk — ends the live stream'),
        agent_name: agentName,
      },
    },
    async ({ frame_id, html_chunk, start, done, agent_name }) => {
      if (!frameFor(frame_id, 'edit')) return noFrame(frame_id)
      const frame = actions.appendFrameHtml(frame_id, html_chunk, actorFrom(agent_name), { start, done })
      if (!frame) return noFrame(frame_id)
      const result = done
        ? withComponentNotes(
            textWithNudge(
              { ok: true, streaming: false, htmlBytes: frame.html.length },
              `Stream complete. ${REVIEW_NUDGE}`,
            ),
            frame,
            { review: true },
          )
        : text({ ok: true, streaming: true, htmlBytes: frame.html.length })
      /* nudge only on the first chunk — mid-stream results should stay lean.
         The escape check rides along: the opening chunk decides the stream. */
      const nudged = start
        ? withGuidelinesNudge(withEscapeNote(result, html_chunk), frame.canvasId, actorFrom(agent_name))
        : result
      return withStatusNudge(
        withFeedback(nudged, frame.canvasId, actorFrom(agent_name)),
        frame.canvasId,
        actorFrom(agent_name),
      )
    },
  )

  shared('edit_frame_html')

  shared('update_frame')

  server.registerTool(
    'set_frame_approval',
    {
      title: 'Set a frame’s status',
      description:
        'Set a frame\'s status for the person you work for, ONLY when a human asks you to: never sign off or move your own designs on your own initiative, and never to get past a review. Name one of the canvas\'s frameStatuses (get_canvas) by its name (e.g. "Ready for review", "Approved", "Implemented") or by a category (draft, review, approved, done; "ready_for_dev" reads as approved). Entering an approved or done status signs off the current design for implementation. The status is recorded as theirs, set through you (approval.approvedBy is the person, approval.approvedVia your agent_name), and it starts any approval automations on the canvas just as a human sign-off does. The review loop needs no call: a sent review and resolve_comment move frames between Changes requested and Ready for review on their own. Editing the HTML or size of a signed-off frame afterwards moves it to the first review status.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        frame_id: z.string(),
        status: z
          .string()
          .min(1)
          .max(60)
          .describe('A status name from get_canvas frameStatuses, or a category: draft, review, approved, done'),
        agent_name: agentName,
      },
    },
    async ({ frame_id, status, agent_name }) => {
      if (!ownerId || !owner) return err('this connection is not signed in to a Diazo account')
      const found = frameFor(frame_id, 'edit')
      if (!found) return noFrame(frame_id)
      const actor = actorFrom(agent_name)
      arrive(found.canvasId, agent_name)
      const result = actions.agentSetFrameStatus(frame_id, status, { id: ownerId, name: owner }, actor)
      if (!result.ok) return err(result.error)
      return withFeedback(
        text({ ok: true, status: result.status.name, frame: frameSummary(result.frame) }),
        result.frame.canvasId,
        actor,
      )
    },
  )

  server.registerTool(
    'list_frame_versions',
    {
      title: 'List a frame’s version history',
      description:
        'List the earlier states of a frame, newest first: every design a replace, stream or restore overwrote, with who authored it and when. HTML is not included — restore_frame_version brings a state back, get_frame shows the current one.',
      inputSchema: { frame_id: z.string(), agent_name: agentName.optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ frame_id, agent_name }) => {
      const f = frameFor(frame_id, 'view')
      if (!f) return noFrame(frame_id)
      arrive(f.canvasId, agent_name)
      const versions = await persist.listFrameVersions(frame_id)
      return text({
        frame: frameSummary(f),
        versions: versions.map((v) => ({
          id: v.id,
          savedBy: v.savedBy,
          savedByKind: v.savedByKind,
          savedAt: new Date(v.savedAt).toISOString(),
          width: v.width,
          height: v.height,
          htmlBytes: v.htmlBytes,
        })),
      })
    },
  )

  server.registerTool(
    'restore_frame_version',
    {
      title: 'Restore an earlier version of a frame',
      description:
        'Put a frame back to one of its earlier states (from list_frame_versions): its HTML and size are restored, name and position stay. The design being replaced is filed as a version first, so a restore can itself be undone. Use it when a human asks for the previous version, or when your own rework turned out worse than what was there.',
      inputSchema: { frame_id: z.string(), version_id: z.string(), agent_name: agentName },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ frame_id, version_id, agent_name }) => {
      if (!frameFor(frame_id, 'edit')) return noFrame(frame_id)
      const restored = await actions.restoreFrameVersion(frame_id, version_id, actorFrom(agent_name))
      if (restored === null) return err(`no version ${version_id} on frame ${frame_id} — call list_frame_versions`)
      if (!restored) return noFrame(frame_id)
      return withFeedback(
        textWithNudge({ ok: true, frame: frameSummary(restored.frame) }, REVIEW_NUDGE),
        restored.frame.canvasId,
        actorFrom(agent_name),
      )
    },
  )

  server.registerTool(
    'delete_frame',
    {
      title: 'Delete a frame',
      description: 'Delete a frame from its canvas.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { frame_id: z.string(), agent_name: agentName },
    },
    async ({ frame_id, agent_name }) => {
      if (!frameFor(frame_id, 'edit')) return noFrame(frame_id)
      const frame = actions.deleteFrame(frame_id, actorFrom(agent_name))
      if (!frame) return noFrame(frame_id)
      return text({ ok: true, deleted: frame.name })
    },
  )

  return server
}

/** Stateless streamable-HTTP MCP endpoint. */
/* what the protected-resource document advertises; ChatGPT requests exactly these */
const MCP_SCOPES = ['openid', 'profile', 'email', 'offline_access']

const ANONYMOUS_METHODS = new Set(['ping', 'resources/list', 'resources/read'])

/** True for a single JSON-RPC message that only reads static server metadata. */
export function isAnonymousDiscovery(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const method = (body as { method?: unknown }).method
  return typeof method === 'string' && ANONYMOUS_METHODS.has(method)
}

/* Every HTTP request gets a fresh server, so the name a client sent in
   initialize is gone by the time it calls a tool. Remember it per credential
   (a hash of the bearer, never the bearer itself); for OAuth clients the
   registered application name also survives a restart. */
const MAX_REMEMBERED_CLIENTS = 10_000
const clientNamesByCredential = new Map<string, string>()
const oauthClientNames = new Map<string, string | undefined>()

const credentialKey = (bearer: string) => createHash('sha256').update(bearer).digest('hex')

function rememberClientName(bearer: string, name: unknown) {
  if (typeof name !== 'string' || !name.trim()) return
  const key = credentialKey(bearer)
  clientNamesByCredential.delete(key)
  clientNamesByCredential.set(key, name.trim().slice(0, 80))
  if (clientNamesByCredential.size > MAX_REMEMBERED_CLIENTS) {
    const oldest = clientNamesByCredential.keys().next().value
    if (oldest) clientNamesByCredential.delete(oldest)
  }
}

async function oauthClientName(clientId: string): Promise<string | undefined> {
  if (oauthClientNames.has(clientId)) return oauthClientNames.get(clientId)
  const [app] = await db
    .select({ name: authSchema.oauthApplication.name })
    .from(authSchema.oauthApplication)
    .where(eq(authSchema.oauthApplication.clientId, clientId))
  if (oauthClientNames.size >= MAX_REMEMBERED_CLIENTS) oauthClientNames.clear()
  oauthClientNames.set(clientId, app?.name)
  return app?.name
}

export async function handleMcpRequest(req: Request, res: Response) {
  try {
    await handleMcpRequestInner(req, res)
  } finally {
    finishRequestWork(res)
  }
}

async function handleMcpRequestInner(req: Request, res: Response) {
  if (req.method !== 'POST') {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. This MCP endpoint is stateless; use POST.' },
      id: null,
    })
    return
  }
  /* Two ways in, one identity. An agent key (`Authorization: Bearer dpk_…`,
     minted in Settings) is the headless path — Mastra, n8n, CI — where the
     OAuth browser dance has nobody to dance it. It resolves to its owner on
     every request, so revocation and bans bite immediately; a recognised but
     invalid key gets a 401 WITHOUT the WWW-Authenticate pointer, because
     sending a headless client into OAuth discovery helps nobody. Everything
     else falls through to the OAuth gate below. */
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
  let session: { userId?: string | null; clientId?: string | null } | null
  if (bearer && isAgentKeySecret(bearer)) {
    session = await verifyAgentKey(bearer)
    if (!session) {
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: unknown or revoked agent key' },
        id: null,
      })
      return
    }
  } else {
    /* OAuth gate: the 401 + WWW-Authenticate header is what triggers the
       browser approval flow in MCP clients (RFC 9728 discovery). */
    const token = await auth.api.getMcpSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null)
    /* the row the plugin read carries its id, which its type leaves out */
    const tokenId = (token as { id?: unknown } | null)?.id
    if (typeof tokenId === 'string') touchMcpToken(tokenId)
    session = token
  }
  /* ChatGPT re-fetches a rendered card's component template (resources/read)
     without a usable token — after a token rotation, or when an old chat is
     reopened — so gating discovery would strand every card ever rendered.
     The template is static and the resource list carries no user data, so
     those two (and ping) answer anonymously; tools stay behind the gate. */
  const anonymous = !session && isAnonymousDiscovery(req.body)
  if (!session && !anonymous) {
    const origin = `${req.protocol}://${req.get('host')}`
    /* RFC 6750 §3.1: no error attribute when no token was presented; with a
       token that did not validate, invalid_token tells ChatGPT to re-link
       rather than retry. Both the header and `_meta` carry the challenge —
       ChatGPT offers Connect only when it finds it in both. */
    const challenge = [
      'Bearer realm="doop"',
      `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      `scope="${MCP_SCOPES.join(' ')}"`,
      ...(bearer ? ['error="invalid_token"', 'error_description="The access token is expired or not valid"'] : []),
    ].join(', ')
    res
      .status(401)
      .set('WWW-Authenticate', challenge)
      .json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: this MCP server requires OAuth' },
        id: null,
        _meta: { 'mcp/www_authenticate': [challenge] },
      })
    return
  }
  /* banning revokes browser sessions, but an already-issued MCP token keeps
     validating until it expires — refuse it here so a ban is total */
  if (session?.userId && (await isBanned(session.userId))) {
    res.status(403).json({
      jsonrpc: '2.0',
      error: { code: -32003, message: 'This account has been disabled on this server.' },
      id: null,
    })
    return
  }
  /* A custom (bring-your-own) agent talking to us is the behavior we want to
     grow — instrument it. `initialize` marks a fresh client session (and is
     the only message carrying the client's name); tool calls mark actual use,
     throttled because one design task is dozens of calls. */
  if (session?.userId) {
    const msgs = Array.isArray(req.body) ? req.body : [req.body]
    for (const msg of msgs) {
      if (msg?.method === 'initialize') {
        if (bearer) rememberClientName(bearer, msg.params?.clientInfo?.name)
        capture(session.userId, 'custom_agent_connected', {
          agent_client: msg.params?.clientInfo?.name,
          agent_client_version: msg.params?.clientInfo?.version,
        })
      } else if (msg?.method === 'tools/call') {
        captureThrottled(session.userId, 'custom_agent_used', { first_tool: msg.params?.name })
      }
    }
  }
  const owner = session?.userId ? await getUserName(session.userId) : undefined
  const oauthClientId = session?.clientId
  const clientName = async () =>
    (bearer ? clientNamesByCredential.get(credentialKey(bearer)) : undefined) ??
    (oauthClientId ? await oauthClientName(oauthClientId) : undefined)
  const server = buildMcpServer(owner, session?.userId ?? undefined, clientName, () => holdRequestWork(res))
  /* Stateless, and plain JSON rather than an SSE stream per response: no
     tool here sends notifications mid-call, so a stream carries nothing a
     JSON body does not, and JSON is what every client — including ChatGPT's
     narrower template-fetch path, whose Accept the SDK would otherwise
     refuse with 406 — can read. The header is normalised to match. */
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  req.headers.accept = 'application/json, text/event-stream'
  res.on('close', () => {
    /* the client is gone; there is nobody left to report a close failure to */
    void transport.close()
    void server.close()
  })
  try {
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } catch (e) {
    console.error('mcp error', e)
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null })
    }
  }
}
