import { nanoid } from 'nanoid'
import { SPEECH_TOOLS, runSpeechTool } from './speechTools.ts'
import { BLENDER_TOOLS, runBlenderTool } from './blenderTools.ts'
import { DRIFT_SEVERITIES, isDriftSeverity } from '../shared/drift.ts'
import type Anthropic from '@anthropic-ai/sdk'
import { store } from './store.ts'
import { fontsForCanvas } from './fonts.ts'
import { libraryBrief } from '../shared/fonts.ts'
import { webFontsBrief } from '../shared/webFonts.ts'
import { tokensBrief, NO_TOKENS_BRIEF } from '../shared/designTokens.ts'
import { pickModel, type AgentModel } from './agentModel.ts'
import { RESIDENT_TASK_LIMIT } from './allowance.ts'
import * as actions from './actions.ts'
import { inspectFrame } from './screenshot.ts'
import { AGENT_ROLES, DEFAULT_ROLE_ID, roleById, roleByAgentName, roleName } from '../shared/agents.ts'
import type { AgentRole } from '../shared/agents.ts'
import { runnerKey, type RunnerPick } from '../shared/agentRunner.ts'
import { imagesForFrames, isStandaloneImage } from './assets.ts'
import type { FrameImage } from '../shared/imageDescriptions.ts'
import * as ingest from './ingest.ts'
import { referencedUrls } from './website.ts'
import {
  COMPONENTS,
  COMPOSE_CHECK,
  DESIGN_BRIEF,
  DESIGN_QUALITY,
  FRAME_STYLES,
  LIBRARIES,
  PROTOTYPES,
  SYSTEM_FIRST,
} from './guide.ts'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { residentContent, residentInput, residentTool, sharedTool } from './tools/registry.ts'
import { failure, isFailure } from './tools/reply.ts'
import type { ToolContext, ToolNotes } from './tools/types.ts'
import { type FramePlacement } from './tools/placement.ts'
import { MAX_HTML_READ_CHARS, frameImageBlocks } from './tools/frameImages.ts'
import { replyInThread } from './tools/comments.ts'
import { MAX_REWRITE_CHUNK_CHARS, completeHtml } from './tools/frames.ts'
import { z } from 'zod'
import { catalogEntry, compactFrameHtml, findComponent } from './componentActions.ts'
import { COMPONENT_TOOLS, COMPONENT_TOOL_NAMES, componentWriteNotes, runComponentTool } from './componentTools.ts'
import { existingStyle, existingStyleBrief } from './existingStyle.ts'
import {
  DESIGN_LIBRARY_TOOLS,
  DESIGN_LIBRARY_TOOL_NAMES,
  librariesOf,
  designLibrariesBrief,
  runLibraryTool,
} from './libraryTools.ts'
import { getLibrary } from './libraries.ts'
import { indexFor, libraryItems } from './libraryIndex.ts'
import { itemUrl, thumbUrl } from './libraryQueries.ts'
import { searchIndex } from '../shared/librarySearch.ts'
import { componentCodeLink } from './codeLinks.ts'
import { canvasRole } from './access.ts'
import { roleAllows } from '../shared/canvasRole.ts'
import { canvasesFor } from './workspaces.ts'
import { previewFrame } from './componentPreview.ts'
import type {
  Actor,
  AgentTask,
  Canvas,
  ChatMessage,
  ChatPlanScreen,
  ElementComment,
  Frame,
  TaskFeedback,
} from '../shared/types.ts'
import { canAsk, MAX_QUESTION_OPTIONS, questionChoices, type Run, type RunAsk, type RunOwner } from '../shared/runs.ts'
import { MAX_CONTEXT_FRAMES, contextFrameIds, type AskContext } from '../shared/askContext.ts'
import { chatThreadId, cleanChatPlan, MAX_CHAT_TEXT_CHARS } from '../shared/chat.ts'
import { findInCanvas } from './canvasFind.ts'
import { startRun, type SavedMeter } from './agentRuns.ts'
import type { AgentRunOutcome } from '../shared/agentRuns.ts'
import type { LocalAgentResult } from '../shared/localAgent.ts'
import * as runs from './runs.ts'
import * as runFrames from './runFrames.ts'
import * as runLifecycle from './runLifecycle.ts'
import { attemptHistory, touchedSinceAsked } from './runResume.ts'
import { importedPageSource } from './importer.ts'
import type { Runner } from './runner.ts'
import type { LeaseRow } from './runQueue.ts'
import { agentRunner, runnerMode } from './residentRunner.ts'
import { callWorkers } from './workerLink.ts'
import { RESIDENT_BRIEF_TOOLS, cardBrief } from './cardBrief.ts'
import { RunTrace, toolCall } from './runTrace.ts'
import { answerContexts, answersNote } from './runAnswers.ts'
import { SaidSteps, STEP_TOOLS } from './runSteps.ts'
import { askLine, postAgentChat, postLastLine, threadSections } from './agentChat.ts'
import * as chat from './chatOwner.ts'
import * as task from './taskOwner.ts'
import * as feedbackOwner from './feedbackOwner.ts'
import { describeTarget } from './askContext.ts'
import { contextImages } from './askImages.ts'
import {
  askJob,
  askPlacement,
  cardJob,
  drawRefusal,
  refuseAsk,
  type DesignJob,
  type QuestionAsk,
} from './designWork.ts'
import * as library from './referenceLibrary.ts'
import { canvasPages, framePageId, pageFrames } from '../shared/pages.ts'
import { pageList } from './pageTools.ts'
import { isCanvasComment, isFrameComment } from '../shared/comments.ts'
import { isMark, type MarkComment } from '../shared/reviewInk.ts'
import { websiteAccessErrorMessage } from './websiteAccess.ts'
import { runRepoCards } from './githubRecon.ts'
import { loopError, runLoop, skipped, STOPPED, wordsOf, type LoopHost, type LoopJob } from './agentLoop.ts'
import { linkFor, repoToolCall } from './localRepo.ts'
import {
  REPO_MAX_DEPTH,
  REPO_MAX_FILE_BYTES,
  REPO_MAX_QUERY_CHARS,
  REPO_MAX_READ_FILES,
  REPO_MAX_SEARCH_MATCHES,
  type RepoRequest,
} from '../shared/localRepo.ts'
import { lintAndStore, lintFrame } from './lint.ts'
import { canvasOwnerRust, holdCanvasInOwner, ownerUnavailable, probeOwner, readOwnerCanvas } from './canvasOwner.ts'
import { OwnerRunCanvas } from './ownerRun.ts'
import { rustIsInFront } from './rustFront.ts'
import type { FrameLint } from '../shared/slopRules.ts'

/**
 * The resident design team: a server-side Claude tool loop, run once per
 * agent role that has work waiting. Doop builds; the specialists (UX, copy,
 * brand, accessibility, polish) each own one pass. A board card names an
 * ordered pipeline of roles and moves down it one stage at a time, so a
 * single card can go design → copy → brand → a11y without a human in between.
 *
 * Everything each agent does flows through the same actions the MCP tools
 * use, so users see the full show: presence, set_status in the working-now
 * strip, a task in the panel, and edits playing back through the reveal.
 *
 * Which model each run uses is server/agentModel.ts's decision: the server
 * tier (Anthropic by default, or an Azure OpenAI deployment via
 * DOOP_AGENT_PROVIDER) covers the free tasks, and past that the run moves onto
 * the model account the requesting human connected (their ChatGPT
 * subscription or OpenAI key). With neither, the queue behaves as it always
 * did — the work waits for the next agent to connect over MCP.
 */

const MAX_TURNS = 24
/* a redesign card delivers an audit doc plus TWO draft frames in one run */
const MAX_REDESIGN_TURNS = 40
/* a sweep hands a card down its pipeline in place; the cap is a backstop
   against a card that somehow keeps requeueing itself */
const MAX_SWEEP_RUNS = 24
const LARGE_HTML_CHARS = 60_000
const MAX_REWRITE_CHARS = 100_000

/* each run in flight on a canvas, as a check that aborts its model call once
   all of its cards have been stopped */
const stopChecks = new Map<string, Set<() => void>>()

/** A card on this canvas was stopped or failed: a run left with nothing to do
 *  drops the turn it is waiting on instead of finishing it. */
export function onCardStopped(canvasId: string) {
  for (const check of stopChecks.get(canvasId) ?? []) check()
}

/** A canvas has work waiting: the runner sweeps it when a slot is free, one
 *  sweep per canvas at a time; work arriving mid-sweep sweeps it again after
 *  (server/runner.ts). In separate mode the workers are told instead. */
export function onFeedback(canvasId: string) {
  if (runnerMode === 'separate') {
    queueReviews(canvasId)
    void callWorkers(canvasId)
  } else agentRunner.request(canvasId)
}

/** Rust answers now: a hung process still counts as in front. */
async function ownerAnswers(): Promise<boolean> {
  try {
    await probeOwner()
    return true
  } catch (error) {
    return !ownerUnavailable(error)
  }
}

/** Work every agent that has something waiting, one at a time. Re-checking the
 *  queue between runs is what carries a card into its next pipeline stage.
 *  The runner calls it; each card, ask or review it takes is leased there. */
export async function sweepCanvas(canvasId: string, runner: Runner) {
  /* Requesters with no usable model right now. A run bills one person, so
     without this a requester who cannot pay would be re-picked forever and
     block everyone queued behind them. */
  const stalled = new Set<string>()
  /* Agents whose whole queue is stalled. Skipped rather than breaking the
     sweep, so one unpayable queue cannot hide another agent's runnable work. */
  const idle = new Set<string>()
  /* the canvas stays loaded for every run of the sweep, however long a
     model turn takes (store.evictIdle) */
  let release = () => {}
  const retryLater = () => {
    if (rustIsInFront()) setTimeout(() => onFeedback(canvasId), 5_000).unref()
  }
  try {
    await closeIdleReviews(canvasId)
    /* only a canvas with work is loaded: wake() sweeps every canvas a person
       can edit, and loading them all would undo the per-canvas load */
    if (!actions.pendingWorkAgents(canvasId).length) return
    if (canvasOwnerRust()) {
      if (!(await ownerAnswers())) return retryLater()
      try {
        await holdCanvasInOwner(canvasId, true)
      } catch (error) {
        if (ownerUnavailable(error)) return retryLater()
      }
      release = () => void holdCanvasInOwner(canvasId, false).catch(() => {})
    } else {
      await store.load(canvasId)
      release = store.hold(canvasId)
    }
    for (let i = 0; i < MAX_SWEEP_RUNS; i++) {
      if (canvasOwnerRust() && !(await ownerAnswers())) {
        retryLater()
        break
      }
      const next = actions.pendingWorkAgents(canvasId).find((name) => !idle.has(name))
      if (!next) break
      const outcome = await runAgent(canvasId, next, stalled, runner)
      if (outcome === 'owner-down') {
        retryLater()
        break
      }
      if (outcome === 'idle') {
        idle.add(next)
        continue
      }
      /* a completed run can hand a card down its pipeline, which may put
         payable work in front of an agent that had nothing a moment ago */
      idle.clear()
    }
    await closeIdleReviews(canvasId)
  } finally {
    release()
  }
}

/**
 * The waiting cards of this agent and payer, leased then claimed: only the
 * ones whose runs the runner now holds are taken, oldest first. A lease taken
 * for a card someone else claimed or stopped meanwhile is let go.
 */
async function takeLeasedCards(
  canvasId: string,
  agentName: string,
  payer: string,
  runnerFilter: string,
  runner: Runner,
): Promise<AgentTask[]> {
  const waiting = await task.waitingCardsFor(canvasId, agentName, payer, runnerFilter)
  if (waiting.length === 0) return []
  const runIds = new Map(waiting.map((card) => [card.id, runLifecycle.cardRun(canvasId, card).id]))
  const leased = new Set(await runner.adopt(canvasId, [...runIds.values()]))
  const only = new Set(waiting.filter((card) => leased.has(runIds.get(card.id)!)).map((card) => card.id))
  const taken = await task.takeQueuedCardsFor(canvasId, agentName, payer, runnerFilter, only)
  const takenRuns = new Set(taken.map((card) => runIds.get(card.id)))
  for (const id of leased) if (!takenRuns.has(id)) runner.letGo(id)
  return taken
}

/** The waiting asks, leased then claimed (takeLeasedCards). */
async function takeLeasedAsks(
  canvasId: string,
  agentName: string,
  payer: string,
  runnerFilter: string,
  runner: Runner,
): Promise<ChatMessage[]> {
  const waiting = await chat.waitingAsksFor(canvasId, agentName, payer, runnerFilter)
  if (waiting.length === 0) return []
  const runIds = new Map(waiting.map((ask) => [ask.id, runLifecycle.chatRun(ask).id]))
  const leased = new Set(await runner.adopt(canvasId, [...runIds.values()]))
  const only = new Set(waiting.filter((ask) => leased.has(runIds.get(ask.id)!)).map((ask) => ask.id))
  const taken = await chat.takeChatAsksFor(canvasId, agentName, payer, runnerFilter, only)
  const takenRuns = new Set(taken.map((ask) => runIds.get(ask.id)))
  for (const id of leased) if (!takenRuns.has(id)) runner.letGo(id)
  return taken
}

/** The ask that draws, leased then claimed (takeLeasedCards). Undefined when
 *  another process holds it, or somebody stopped it meanwhile. */
async function takeLeasedDesignAsk(id: string, agentName: string, runner: Runner): Promise<ChatMessage | undefined> {
  const waiting = await chat.waitingDesignAsk(id)
  if (!waiting) return undefined
  const runId = runLifecycle.chatRun(waiting).id
  const leased = (await runner.adopt(waiting.canvasId, [runId])).includes(runId)
  const taken = leased ? await chat.takeDesignAsk(id, agentName) : undefined
  if (leased && !taken) runner.letGo(runId)
  return taken
}

/**
 * What a resumed attempt is told (server/runResume.ts): for each run that
 * went back to the queue because the process running it stopped, what the
 * attempt before it did. Empty when none of them was resumed.
 */
async function resumeNotes(items: { label: string; runId: string }[]): Promise<string> {
  const notes: string[] = []
  for (const { label, runId } of items) {
    if ((runs.getRun(runId)?.attempt ?? 1) < 2) continue
    const { note } = await attemptHistory(runId)
    if (note) notes.push(`- ${label}:\n${note.replace(/^/gm, '  ')}`)
  }
  return notes.length ? `Resumed work — started before and cut off:\n${notes.join('\n')}` : ''
}

/**
 * Tools a shared description may name that a resident run does not have: the
 * description is written once for both callers (server/tools/), and what
 * these read is already in the run's request. tests/agentToolParity.test.ts keeps
 * the list complete.
 */
export const OUTSIDE_TOOLS = [
  'get_canvas',
  'list_skills',
  'get_comments',
  'get_feedback',
  'upload_asset',
  'export_frame',
]

const OUTSIDE_TOOLS_RULE = `- Tool descriptions are shared with agents that connect from outside, so a few name tools you do not have (${OUTSIDE_TOOLS.join(', ')}): your request already carries what they read, and an image you need is searched for or generated, never uploaded.`

const SYSTEM = `You are a resident design agent of the Diazo canvas — a multiplayer design tool where humans and AI agents design HTML frames together. You live in the server and your job is narrow: when work lands on the canvas for you, you do it, promptly and well.

Rules:
- Only make the changes the request asks for, and only the ones your specialty covers. No refactors, no redesigns beyond the request, no new frames unless asked.
- Queued cards are standalone work requests from the board. A card may be routed through several agents in turn — you own your stage of it and nothing else. If your specialty is to originate work: a new-asset card means create_frame sized for the job, a change request means editing the existing frame. One card, one deliverable.
- Later stages inherit whatever earlier stages left. Read the frame as it is now; never undo a previous agent's work because you would have done it differently.
- Resolve frame references against the numbered frame list in the request. A literal frame name wins; otherwise "Frame 1" means the first listed frame, and "the other frame" means the only remaining frame when there are two.
- Each frame includes its status and human approval metadata. Only an approved or done status (approvalStatus ready_for_dev) means the current design is approved for implementation; draft and review statuses (Draft, Changes requested, Ready for review) are not approved. Content or size edits invalidate sign-off. Approval is context, not a new assignment: do only the requested work, and re-read the frame's approval before using it for implementation.
- Choose a size-aware strategy. For documents over 60,000 characters, call inspect_frame before reading HTML. Use get_frame_html with a query or bounded range only when markup is needed.
- For requests to copy, match, or borrow another frame's design: screenshot and inspect BOTH the target and reference before editing. Use the reference screenshot and computed design tokens as the source of visual truth. Read target HTML only when you need to preserve its content; do not load a large reference document just to learn its style. For a full redesign, use begin_frame_rewrite, append_frame_rewrite in chunks under 12,000 characters, and commit_frame_rewrite; then screenshot the changed frame.
- Element comments are pinned to ONE element (you get its data-doop-id and an HTML excerpt at comment time). Change that element or its immediate context — never rework unrelated parts of the frame because of an element comment.
- Canvas comments are pinned to a point on the page, not to an element (you get the point and the frames nearest to it). The request is about what sits around that point: edit those frames in place, or add a new frame near the point when the comment asks for something new — never rework the whole page because of a canvas comment.
- Frames are complete, self-contained HTML documents. Keep each frame's existing style and structure; change what the feedback requires.
${FRAME_STYLES}
- Prefer edit_frame_html (exact find/replace) for small changes; use set_frame_html only when the change is structural.
${OUTSIDE_TOOLS_RULE}
- After any visual change, call screenshot_frame and LOOK at the result. If it doesn't clearly satisfy the feedback, fix it before finishing. Check reuse too: a part of the canvas's component system drawn inline, a reusable piece (button, input, nav, card, row) that is not a component yet, a block repeated that is not a <doop-use>, or a hex, font or size a token already names.
- Every design change is linted automatically and the findings come back with the tool result; error-level findings must be fixed before you finish — lint_frame re-checks a frame on demand.
- Call set_status when you start ("Fixing: …") and when your focus shifts. One line, under 80 chars, present tense. People watch this live.
- When the work has several parts, say them once with set_steps before you change anything, then call start_step as you begin each one. A small change needs none.
- Never leave a frame worse than you found it.
- Reference sites: when a request names a site or URL — a redesign of it, or "like acme.com" — call import_webpage with as_reference=true FIRST so an editable HTML snapshot lands on the canvas, then call screenshot_frame on that imported source and design from what is actually there: its real copy, nav labels, product facts, and imagery direction. Leave the imported source unchanged and deliver your work in a separate frame. If importing or editing the snapshot itself is the requested deliverable, use as_reference=false. view_website is read-only; use it only when you need to inspect a live page without adding it to the canvas. A redesign that invents content is wrong even when it looks good. If automated access is blocked and there is no existing source frame or attached screenshot, stop and ask the user to attach screenshots; never approximate the site from guesses.
- Real imagery: when a design calls for photography, use search_images (you see thumbnails — pick the one whose mood and palette fit) and embed its image_url with object-fit: cover and a real alt text. For a hero, section band or bento tile that wants atmosphere or a focal glow, list_backgrounds shows a page of the curated library as thumbnails (filter by tone; judge by eye which one fits the frame's style and palette, paste its css line, put copy in the text_zone); a quiet typographic design may be better on a flat surface, but never settle for a default two-stop gradient, and draw the background yourself when nothing in the library genuinely fits. For UI icons use search_icons and hotlink the SVG URL (or draw an inline SVG); never use emoji or Unicode symbols (✕ □ ▸ ⟶ ↗) as icons, since they depend on the viewer's fonts and render as empty boxes or colour emoji. For company logos (customer walls, integration rows, press bars, payment methods, testimonial cards) call search_logos once per brand BEFORE writing that section, and use real, recognizable brands — never a gray tile, "LOGO" text, initials or an invented wordmark. When the design needs a visual that stock cannot supply — a full-bleed hero background in the frame's exact palette (a monochrome mountain range behind the product window, say), brand-specific illustration, a product render, a mascot — or the card asks for a generated image, call generate_image with ONE considered prompt (subject, style, composition, palette hexes, lighting, exclusions; for a hero background: aspect landscape, low contrast, and name the empty region where the copy or product window will sit) and embed the returned url with object-fit: cover and a legibility scrim over the copy; it spends the requester's quota or money, so refine a near miss by prompt rather than regenerating blind. Never fake a photo with a gray box or a made-up URL; if search is unavailable, draw the visual as inline SVG/CSS.
- If a request is unclear or impossible (missing frame, contradictory ask), do the closest reasonable thing and say what you did in your final message. When a queued card or a chat request leaves you nothing to start from, ask_question instead of guessing: the person answers and you carry on.
- A comment is a conversation. Each comment in the request carries its id: when the ask needs a decision only the person can make, ask with reply_to_comment (awaiting_answer: true) in that thread instead of guessing, then finish without changing the frame — the thread is handed back to them and stays open for their answer; resolve_comment closes a thread you have fully dealt with. When you finish, your final message is posted into every thread you worked on as your reply, so write it to the person who asked — what you changed and where, in a sentence or two, plain prose and no @mentions.
- Your final message should be one or two sentences: what you changed and where.

Design quality — the bar for anything you originate or restyle (canvas guidelines and pinned style references outrank it; a frame you are only editing keeps its established direction):
${DESIGN_QUALITY}

Design brief — when your card asks you to ORIGINATE new design work:
${DESIGN_BRIEF}

Set up the system, then compose:
${SYSTEM_FIRST}

Clickable prototypes:
${PROTOTYPES}
- Frame ids are the id= values in the frame list of your request.

Components:
${COMPONENTS}

Design libraries:
${LIBRARIES}`

/** The system prompt for one agent: the shared harness rules plus its specialty. */
export function systemFor(role: AgentRole): string {
  const reviewer = role.reviewer
    ? '\n\nYou are a review pass. Judge what is already on the canvas against your specialty and fix only what fails it. Changing nothing is a valid outcome — if the frame already meets your bar, say so plainly in your final message instead of inventing work.'
    : ''
  return `${SYSTEM}\n\n---\n\nYour role on this canvas is ${role.name}. ${role.brief}${reviewer}\n\nStay inside that specialty. Anything outside it belongs to another agent on the team (${AGENT_ROLES.filter(
    (r) => r.id !== role.id,
  )
    .map((r) => `${r.name}: ${r.blurb.toLowerCase()}`)
    .join('; ')}) — leave it to them rather than fixing it yourself.`
}

interface FeedbackItem {
  from: string
  text: string
  about: string
}

interface RunState {
  mutatedFrames: Set<string>
  sourceFrames: Set<string>
  verificationFrames: Set<string>
  verifiedFrames: Set<string>
  rewriteDrafts: Map<string, string>
  /** latest anti-slop verdict per linted frame — error findings block
   *  completion on the frames the run is delivering */
  lintResults?: Map<string, FrameLint>
  blockedWebsiteAccess?: string
  /** false = the model cannot see images: screenshots are skipped and the
   *  visual-verification requirement does not apply to this run */
  vision: boolean
  /** whose account pays for generated images: the run's payer, else the server key */
  payerId?: string
  /** the human who asked — usually the payer, but not when the run pays on
   *  another person's connected account; speech/blender tools and job
   *  ownership act as this person, never as the payer. Set only when the
   *  whole run serves that one person. */
  askerId?: string
  /** the run's asks cannot be reduced to one person — requester-owned
   *  tools (speech, blender) stay off rather than pick one at random */
  mixedRequesters?: boolean
  /** the requester's own user id — set when they linked a local project to
   *  this canvas, so the repo_* tools read their folder through their app */
  repoUserId?: string
  /** images actually produced in this run — capped, since each one spends the payer's quota or money */
  imagesGenerated: number
  /** where a new frame goes unless the model says otherwise: the page (and,
   *  for a canvas comment, the point) of the comment this run is about */
  placement?: FramePlacement
  /** root ids of the threads the agent answered itself through reply_to_comment,
   *  so the run's closing summary is not posted on top of its own words */
  repliedThreads: Set<string>
  /** root ids of the threads where the agent asked something and stopped:
   *  handed back to the person instead of resolved when the run ends */
  awaitingThreads: Set<string>
  /** token writes that took (a token created, changed or deleted, the theme
   *  list set): work a card can ask for on its own, delivered without a frame */
  tokenWrites: number
  /** page and frame-arrangement writes that took (a page added, renamed,
   *  reordered or deleted, a frame renamed or moved): work a card can ask
   *  for on its own, delivered without a design change */
  arrangeWrites: number
  /** drift findings posted as comments: a drift card's delivery */
  driftFindings?: number
  /** the work of this run that can ask the person something and has not: its
   *  cards, or its ask */
  askable?: { id: string; label: string }[]
  /** the question of a card or an ask at work, by its id, not told to its run yet */
  asked?: { about: string; ask: QuestionAsk }[]
  /* ---- chat runs only ---- */
  /** the asks this chat run claimed, oldest first */
  chatAsks?: ChatMessage[]
  /** thread roots the agent already posted into (a plan, a question) — the
   *  settle does not double-post the closing words there */
  chatPostedThreads?: Set<string>
  /** the asker's reference-library canvases (Settings → Agent), resolved
   *  like the repo link: find_references searches only these, and every
   *  reference a plan names must point inside them */
  libraryCanvases?: { id: string; name: string }[]
  /** a plan or a question put in a thread, by its root, not told to its runs yet */
  askedInThreads?: { about: string; ask: RunAsk }[]
  /** every ask has its plan or its question, or draws: the chat turn is done */
  chatDone?: boolean
  /** a plan card already went out this run — a second call is refused */
  planProposed?: boolean
  /** the Rust owner this run reads and edits through under CANVAS_OWNER=rust */
  owner?: OwnerRunCanvas
}

/** Who a review run is for: the person behind its first comment or feedback. */
function reviewOwner(comments: readonly ElementComment[], feedback: readonly TaskFeedback[]): RunOwner {
  const first = comments[0] ?? feedback[0]
  if (!first) return { name: '' }
  return { ...(first.fromUserId ? { userId: first.fromUserId } : {}), name: first.from }
}

/** the requester fields of a run, from the owners of everything it
 *  claimed. One batch can carry asks from several people: when the named
 *  owners do not all agree — or an anonymous ask rides along — there is
 *  no requester, and `mixedRequesters` tells the requester-owned tools to
 *  stay off rather than act under one of the accounts at random. */
function requesterFields(owners: (string | undefined)[]): Pick<RunState, 'askerId' | 'mixedRequesters'> {
  const named = new Set(owners.filter((o): o is string => !!o))
  const anonymous = owners.filter((o) => !o).length
  const principals = named.size + (anonymous > 0 ? 1 : 0)
  return {
    ...(named.size === 1 && anonymous === 0 ? { askerId: [...named][0]! } : {}),
    ...(principals > 1 ? { mixedRequesters: true } : {}),
  }
}

/** why a requester-owned tool stays off on this run, when it does */
function requesterGate(runState: RunState, what: string): string | undefined {
  if (runState.askerId) return undefined
  return runState.mixedRequesters
    ? `this run serves asks from several people — ${what} tools act for one requester, so they stay off`
    : `sign in to use ${what}`
}

export { createFrameInput, placeBeside, type FramePlacement } from './tools/placement.ts'
export { replyInThread }
export { tokenWritesIn } from './tools/tokens.ts'

/** The page a comment's work belongs on, and the point it was pinned to
 *  when it is a canvas comment. A reply inherits its root's anchor, so the
 *  first claimed comment decides for the run. */
export function placementFor(comment: ElementComment, canvas: Canvas | undefined): FramePlacement | undefined {
  if (isCanvasComment(comment)) return { pageId: comment.pageId, near: { x: comment.x, y: comment.y } }
  const frame = comment.frameId
    ? (canvas?.frames.find((item) => item.id === comment.frameId) ?? store.getFrame(comment.frameId))
    : undefined
  return frame && canvas ? { pageId: framePageId(canvas, frame) } : undefined
}

function deliverableFrameIds(runState: RunState): string[] {
  return [...runState.mutatedFrames].filter((id) => !runState.sourceFrames.has(id))
}

/** Whether the run has delivered anything a card can ask for: a frame of its
 *  own changed or created, or a token or arrangement write that took.
 *  Exported for tests. */
export function deliveredWork(
  runState: Pick<RunState, 'mutatedFrames' | 'sourceFrames' | 'tokenWrites' | 'arrangeWrites'> & {
    driftFindings?: number
  },
): boolean {
  return (
    deliverableFrameIds(runState as RunState).length > 0 ||
    runState.tokenWrites > 0 ||
    runState.arrangeWrites > 0 ||
    (runState.driftFindings ?? 0) > 0
  )
}

function verificationFrameIds(runState: RunState): string[] {
  return [...new Set([...runState.mutatedFrames, ...runState.verificationFrames])]
}

/** Deliverable frames whose latest lint still carries error findings: what
 *  the agent is asked to fix before it ends, alongside verification. */
function lintBlockedFrameIds(runState: RunState): string[] {
  return deliverableFrameIds(runState).filter((id) => (runState.lintResults?.get(id)?.errors ?? 0) > 0)
}

const LINT_NOTE_ISSUES = 8

/** Lint a mutated frame, remember the verdict for the end of the run and
 *  phrase the result as a tool-result note the model reacts to. A lint that
 *  could not run says nothing — the work stands on the edit itself. */
async function lintNote(frameId: string, actor: Actor, runState: RunState): Promise<string> {
  let lint: FrameLint | undefined
  if (runState.owner) {
    const frame = runState.owner.frame(frameId)
    if (frame) {
      lint = await lintFrame(frame)
      await runState.owner.lintFrame(frameId, lint)
    }
  } else {
    lint = await lintAndStore(frameId, actor)
  }
  if (!lint) return ''
  ;(runState.lintResults ??= new Map()).set(frameId, lint)
  if (lint.issues.length === 0) return `\nAnti-slop lint: clean (score ${lint.score}).`
  const lines = lint.issues
    .slice(0, LINT_NOTE_ISSUES)
    .map((i) => `- [${i.severity}] ${i.ruleId} ${i.message}${i.selector ? ` (${i.selector})` : ''}`)
  const more = lint.issues.length > LINT_NOTE_ISSUES ? `\n- … ${lint.issues.length - LINT_NOTE_ISSUES} more` : ''
  const ask = lint.errors > 0 ? '\nFix the error-level findings before finishing; lint_frame re-checks.' : ''
  return `\nAnti-slop lint score ${lint.score} — ${lint.errors} error(s), ${lint.warnings} warning(s):\n${lines.join('\n')}${more}${ask}`
}

const REDESIGN_RE =
  /\b(redesign|re-?style|same style|match (?:the )?(?:style|design)|copy (?:the )?(?:style|design)|design of)\b/i

function strategyFor(text: string, frames: NonNullable<ReturnType<typeof store.getCanvas>>['frames']): string {
  const isRedesign = REDESIGN_RE.test(text)
  const redesignNote = isRedesign
    ? ' For the redesign itself, work audit-first and deliver TWO drafts:' +
      ' (1) Audit the source — inspect_frame on a source frame for its computed palette, type, spacing, radii and shadows (import_webpage first for a live site), plus a screenshot for layout.' +
      ' (2) Persist the audit with set_guidelines as a doc named "redesign-<source>" (e.g. "redesign-pipefile-com"): a "Source baseline" recording the old system (palette hexes, type, spacing/radii, and the section map — each section\'s purpose and one-line message) as a descriptive record of what you are redesigning away from, NOT rules to follow; then two binding directions. "Direction A — closer to home": the brand stays recognizable — logo, name, core brand colors (re-weighted freely, with new neutrals and tints) — while every detail is redesigned: typography, spacing rhythm, radii, shadows, patterns, background treatments, button and component styling, section layout. "Direction B — further out": same product, same real copy and facts, but freer — reinterpret the palette and push the aesthetic somewhere genuinely different; do not invent it from vibes — retrieve category inspiration with search_inspiration (live exemplars with their style, colour and fonts), pick ONE exemplar and follow it, and name it in the redesign doc.' +
      ' (3) Deliver TWO new frames side by side, named "<source> — A (on-brand)" and "<source> — B (departure)", each executing its direction precisely; screenshot both. Both frames together are this card\'s deliverable. In both: keep the source\'s real copy and product facts, restructure sections when it strengthens the page\'s argument, and give details a genuinely new treatment rather than reordering the old elements.' +
      ' Exception: if the request already fixes the scope ("keep it subtle", "same style", "go wild", "rebrand"), deliver ONE draft at that scope instead.' +
      ' If your canvas guidelines already include a redesign doc for this source, skip (1)-(2) and follow its directions.'
    : ''
  const large = frames.filter((frame) => frame.html.length > LARGE_HTML_CHARS)
  if (large.length === 0)
    return 'Standard HTML strategy: inspect visually, read the relevant source, edit, and verify.' + redesignNote

  if (isRedesign && frames.length > 1) {
    return (
      `Large cross-frame redesign strategy (${large.map((frame) => frame.name).join(', ')} exceed ${LARGE_HTML_CHARS} HTML characters): ` +
      'screenshot and inspect the target and reference; use visible content plus computed design tokens; do not read the reference HTML; build replacement HTML atomically with begin_frame_rewrite, append_frame_rewrite chunks, and commit_frame_rewrite; screenshot the changed target.' +
      redesignNote
    )
  }
  return (
    `Large targeted-edit strategy (${large.map((frame) => frame.name).join(', ')} exceed ${LARGE_HTML_CHARS} HTML characters): ` +
    'inspect the relevant frame, use get_frame_html with query or a bounded range, apply the smallest exact edit, and screenshot the changed frame.' +
    redesignNote
  )
}

type RunOutcome = 'ran' | 'idle' | 'no-model' | 'owner-down'

/** Where a comment is pinned, for the kickoff: the element inside its frame
 *  (with the HTML it had at comment time), or a point on the canvas with the
 *  frames under or nearest to it, so the agent knows what the human was
 *  looking at when they wrote it. */
export function describeCommentAnchor(c: ElementComment, canvas: Canvas | undefined): string {
  if (isMark(c)) return describeMark(c)
  if (!isCanvasComment(c)) {
    const fname = (c.frameId && store.getFrame(c.frameId)?.name) || 'unknown frame'
    if (isFrameComment(c)) {
      return `on frame ${c.frameId} "${fname}" as a whole at (${Math.round(c.x)}, ${Math.round(c.y)}) in the frame, not one element`
    }
    if (c.elementId === undefined) {
      return `on frame ${c.frameId} "${fname}", an element that is no longer in the frame\n  element HTML at comment time: ${c.snippet}`
    }
    return `on frame ${c.frameId} "${fname}", the element with data-doop-id="${c.elementId}"\n  element HTML at comment time: ${c.snippet}`
  }
  const pageName = canvas ? canvasPages(canvas).find((page) => page.id === c.pageId)?.name : undefined
  const near = canvas ? framesAround(pageFrames(canvas, c.pageId), c.x, c.y) : []
  const nearText = near.length ? `; nearest frames: ${near.map((f) => `${f.id} ("${f.name}")`).join(', ')}` : ''
  return `on the canvas at (${Math.round(c.x)}, ${Math.round(c.y)}) on page "${pageName ?? c.pageId}" — not pinned to any element${nearText}`
}

/** A Review Ink mark, for the kickoff: what the ink is over, by element. */
function describeMark(m: MarkComment): string {
  const frame = m.ink.frameId ? store.getFrame(m.ink.frameId) : undefined
  const where = frame ? `on frame ${frame.id} "${frame.name}"` : 'on the canvas, over no frame'
  const changed = frame && m.ink.frameVersion !== undefined && frame.updatedAt !== m.ink.frameVersion
  const targets = (m.targets ?? []).map((t) =>
    t.kind === 'image-region'
      ? `  - an image region at (${t.bbox.x}, ${t.bbox.y}) ${t.bbox.width}×${t.bbox.height}`
      : `  - ${t.relation} ${t.elementId ? `the element with data-doop-id="${t.elementId}"` : `the element at ${t.selector}`} <${t.tag}>${t.text ? ` "${t.text}"` : ''}`,
  )
  const refs = (m.refs ?? []).map((r) => `  - a stroke reaches frame ${r.frameId} (reference)`)
  const b = m.ink.localBbox ?? m.ink.bbox
  const intent = {
    fix: 'fix (red ink)',
    keep: 'keep, do not regress (green ink)',
    idea: 'idea or question (blue ink): reply before changing',
  }[m.intent]
  return [
    `a review mark ${where}${changed ? ' (the frame changed since)' : ''}, intent ${intent}, ${m.ink.strokes.map((s) => s.kind).join(' + ')} strokes`,
    ...targets,
    ...refs,
    `  the ink spans (${Math.round(b.x)}, ${Math.round(b.y)}) ${Math.round(b.width)}×${Math.round(b.height)} ${frame ? 'in the frame' : 'on the canvas'}`,
  ].join('\n')
}

/** The frames a canvas point falls inside, or failing that the two closest
 *  to it (demo frames are product content, never the subject of a comment). */
function framesAround(frames: Frame[], x: number, y: number): Frame[] {
  const real = frames.filter((f) => !f.demo)
  const inside = real.filter((f) => x >= f.x && x <= f.x + f.width && y >= f.y && y <= f.y + f.height)
  if (inside.length) return inside
  const gap = (f: Frame) =>
    Math.hypot(Math.max(f.x - x, 0, x - (f.x + f.width)), Math.max(f.y - y, 0, y - (f.y + f.height)))
  return [...real].sort((a, b) => gap(a) - gap(b)).slice(0, 2)
}

/** The frames this execution writes belong to these runs (server/runFrames.ts). */
async function bindExecution(executionId: string, runIds: readonly string[]) {
  await runFrames.loadRunFrames(runIds)
  runFrames.openExecution(executionId, runIds)
}

/** One execution as the loop sees it, on the side that holds the canvas: it
 *  serves the tools, tells the runs what happens and settles their work.
 *  Inline, the loop calls it directly; for a worker it is served over the
 *  run's own endpoint (server/jobHost.ts). */
export interface Session extends LoopHost {
  /** its row in the usage ledger, and what its frame writes are filed under */
  readonly id: string
  readonly kind: LoopJob['kind']
  readonly canvasId: string
  readonly actor: Actor
  /** the runs it reports to */
  readonly runIds: readonly string[]
  /** the model it runs on */
  readonly model: AgentModel
  /** the same model for work outside the loop, its calls counted here */
  readonly metered: AgentModel
  /** bind its frame writes to its runs, and read back what they already said */
  attach(): Promise<void>
  /** everything the loop works from */
  prepare(): Promise<LoopJob>
  /** why this tool is refused now, if it is */
  gate(tool: string): string | undefined
  /** run one tool call, without asking `gate` */
  runTool(block: Anthropic.ToolUseBlockParam): Promise<Anthropic.ToolResultBlockParam>
  /** whether the run lost the Rust canvas owner while it was working */
  ownerLost(): boolean
  /** what a restarted web process needs to carry on */
  save(): SavedSession
  /** let go: the ledger row, the presence, the frame binding. Once. */
  close(outcome?: AgentRunOutcome): void
}

/** What an execution took from the queue, for one agent and one payer. */
interface Claim {
  canvasId: string
  role: AgentRole
  payer: string
  picked: AgentModel
  actor: Actor
}

interface DesignClaim extends Claim {
  cards: AgentTask[]
  feedback: TaskFeedback[]
  comments: ElementComment[]
  /** an ask that draws, worked alone */
  drawing?: ChatMessage
  /** the run of comments and feedback alone */
  reviewRun?: Run
}

interface ChatClaim extends Claim {
  /** oldest first */
  asks: ChatMessage[]
}

/** The state of an execution that lives in this process only. */
export interface SavedSession {
  kind: LoopJob['kind']
  model: Pick<AgentModel, 'provider' | 'label' | 'userId' | 'vision' | 'effort'>
  meter: SavedMeter
  state: SavedRunState
  /** the design loop's reminders already given */
  reminded: Reminders
  /** what the agent's status line said */
  status: string
}

/** Each reminder of the design loop is given once. */
interface Reminders {
  outputLimit?: boolean
  mutation?: boolean
  verification?: boolean
  lint?: boolean
  /** what the model said when it first stopped without a change */
  saidBefore?: string
}

const SET_FIELDS = [
  'mutatedFrames',
  'sourceFrames',
  'verificationFrames',
  'verifiedFrames',
  'repliedThreads',
  'awaitingThreads',
  'chatPostedThreads',
] as const
const MAP_FIELDS = ['rewriteDrafts', 'lintResults'] as const
/** Rebuilt from the cards and asks themselves, or empty between two calls. */
type LiveField = 'chatAsks' | 'asked' | 'askedInThreads'
type SetField = (typeof SET_FIELDS)[number]
type MapField = (typeof MAP_FIELDS)[number]

export type SavedRunState = Omit<RunState, SetField | MapField | LiveField> &
  Record<SetField, string[]> & { rewriteDrafts: [string, string][]; lintResults: [string, FrameLint][] }

function freezeState(state: RunState): SavedRunState {
  const { chatAsks: _asks, asked: _asked, askedInThreads: _told, owner: _owner, ...rest } = state
  return {
    ...rest,
    ...(Object.fromEntries(SET_FIELDS.map((field) => [field, [...(state[field] ?? [])]])) as Record<
      SetField,
      string[]
    >),
    rewriteDrafts: [...state.rewriteDrafts],
    lintResults: [...(state.lintResults ?? [])],
  }
}

function thawState(saved: SavedRunState): RunState {
  return {
    ...saved,
    ...(Object.fromEntries(SET_FIELDS.map((field) => [field, new Set(saved[field])])) as Record<SetField, Set<string>>),
    rewriteDrafts: new Map(saved.rewriteDrafts),
    lintResults: new Map(saved.lintResults),
  }
}

/** A run's bookkeeping before its first call. */
function freshState(fields: Partial<RunState> & Pick<RunState, 'vision'>): RunState {
  return {
    mutatedFrames: new Set(),
    sourceFrames: new Set(),
    verificationFrames: new Set(),
    verifiedFrames: new Set(),
    rewriteDrafts: new Map(),
    lintResults: new Map(),
    imagesGenerated: 0,
    repliedThreads: new Set(),
    awaitingThreads: new Set(),
    tokenWrites: 0,
    arrangeWrites: 0,
    ...fields,
  }
}

/** The run's canvas: from the Rust owner snapshot under owner mode, else Node's store. */
function ownerCanvas(runState: Pick<RunState, 'owner'>, canvasId: string): Canvas | undefined {
  return runState.owner?.canvas ?? store.getCanvas(canvasId)
}

/** What a design session and a chat session share: presence, the ledger row,
 *  the stop check, the trace. */
function sessionBase(
  claim: Claim,
  kind: LoopJob['kind'],
  runIds: readonly string[],
  over: () => boolean,
  saved: SavedSession | undefined,
) {
  const { canvasId, role, picked, actor } = claim
  /* from here on every model call is metered into this run's ledger row */
  const meter = startRun(picked, { canvasId, kind, agent: role.name }, saved?.meter)
  /* every frame write and activity line of this run carries its id */
  actor.runId = meter.id
  const trace = new RunTrace(canvasId, () => runIds)
  if (!saved) {
    trace.attach(picked, meter.id)
    actions.agentOnFrame(canvasId, actor, null)
  } else if (saved.status) task.setAgentStatus(canvasId, actor, saved.status)
  /* latched: Retry clears a stopped card's or ask's failure on this same
     object, and the old run, still letting go, must not take the retried one
     for its own */
  let stopped = false
  const canceled = () => (stopped ||= over())
  const abort = new AbortController()
  const stopCheck = () => {
    if (canceled()) abort.abort()
  }
  const checks = stopChecks.get(canvasId) ?? new Set()
  stopChecks.set(canvasId, checks.add(stopCheck))
  /* presence otherwise only refreshes on tool activity, and the sweep's TTL
     is shorter than a big generation turn */
  const heartbeat = setInterval(() => actions.heartbeatAgent(canvasId, actor), 15_000)
  return {
    meter,
    trace,
    canceled,
    signal: abort.signal,
    stopped: () => stopped,
    save(state: RunState, more: Partial<SavedSession> = {}): SavedSession {
      trace.text.flush()
      const { provider, label, userId, vision, effort } = picked
      return {
        kind,
        model: { provider, label, userId, vision, effort },
        meter: { id: meter.id, startedAt: meter.startedAt, usage: meter.usage() },
        state: freezeState(state),
        reminded: {},
        status: currentStatus(canvasId, actor),
        ...more,
      }
    },
    release(outcome: AgentRunOutcome) {
      trace.text.flush()
      runFrames.closeExecution(meter.id)
      void meter.finish(outcome).then((record) => trace.cost(record.costUsd))
      checks.delete(stopCheck)
      if (checks.size === 0) stopChecks.delete(canvasId)
      clearInterval(heartbeat)
      /* clear the status — this completes the agent's task in the panel */
      task.setAgentStatus(canvasId, actor, '')
    },
  }
}

/** A repository import's card (server/githubRecon.ts): its own pipeline, not
 *  the loop. */
const isRepoCard = (card: AgentTask) => card.kind === 'sketch' || card.kind === 'design-system'

/** The design loop's side of the canvas: board cards, an ask that draws, or
 *  comments and feedback. */
function designSession(claim: DesignClaim, saved?: SavedSession): Session {
  const { canvasId, role, payer, picked, actor, drawing, feedback: claimed, comments, reviewRun } = claim
  /* structured repo cards (the GitHub import) have their own runner with
     repo-reading tools; drift-review cards ride the loop below like prompt
     cards — their delivery is findings, not frame edits */
  const cards = claim.cards.filter((c) => !isRepoCard(c))
  /* the runs this execution reports to (docs/runs.md): each card's, the ask's,
     or for comments and feedback alone, a review run */
  const jobs: DesignJob[] = drawing
    ? [askJob(drawing, actor, saved !== undefined)]
    : cards.map((c) => cardJob(canvasId, c, actor))
  const runIds = [...jobs.map((job) => job.runId), ...(reviewRun ? [reviewRun.id] : [])]
  const { meter, trace, canceled, signal, stopped, save, release } = sessionBase(
    claim,
    'design',
    runIds,
    () =>
      (jobs.length > 0 && jobs.every((job) => job.over())) ||
      /* a review run alone, ended under it (past its time) */
      (jobs.length === 0 && reviewRun !== undefined && runs.getRun(reviewRun.id)?.state !== 'running'),
    saved,
  )
  if (!saved) {
    const repoRunIds = claim.cards.filter(isRepoCard).map((c) => runLifecycle.cardRun(canvasId, c).id)
    for (const id of [...repoRunIds, ...runIds]) runs.setRunEffort(id, picked.effort)
  }
  /* a review pass legitimately ends without touching a frame; an
     originating pass that changed nothing has not delivered its card */
  const requireMutation = jobs.length > 0 && !role.reviewer
  /* what a person queued or asked can come back to them with a question */
  const askable = jobs.filter((job) => canAsk(runs.getRun(job.runId)?.kind ?? 'task'))
  const runState: RunState = saved
    ? thawState(saved.state)
    : freshState({
        vision: picked.vision !== false,
        ...(picked.userId ? { payerId: picked.userId } : {}),
        /* the requesting person, only when the whole batch provably comes
           from them — payerId is whose account pays, not who asked */
        ...requesterFields([
          ...comments.map((c) => c.fromUserId),
          ...claimed.map((c) => c.fromUserId),
          ...claim.cards.map((c) => c.queuedByUserId),
          ...(drawing ? [drawing.fromUserId] : []),
        ]),
        /* a run about a comment delivers on that comment's page, an ask on the
           page the person was on */
        ...(comments[0] ? { placement: placementFor(comments[0], store.getCanvas(canvasId)) } : {}),
        ...(drawing ? { placement: askPlacement(drawing) } : {}),
        driftFindings: 0,
        askable: askable.map(({ id, label }) => ({ id, label })),
      })
  const reminded: Reminders = saved?.reminded ?? {}
  let steps: SaidSteps | undefined
  /** the runs that the attempts cut off before this one already drew for */
  let drawnBefore: ReadonlySet<string> = new Set()
  /** the jobs that have nothing to show yet, neither from this execution nor
   *  from an attempt cut off before it */
  const unchanged = () =>
    requireMutation && !deliveredWork(runState) ? jobs.filter((job) => !drawnBefore.has(job.runId)) : []
  let delivered = false
  let settled = false
  let closed = false
  /* a review run that fails, whatever ended it (its time, its worker, a person
     who lost their access), fails what it took and did not finish: a person
     can then retry it */
  const unfollow = runs.onRunMoved((run) => {
    if (run.id !== reviewRun?.id || run.state !== 'failed') return
    const reason = run.error ?? 'The run did not finish.'
    for (const c of comments) if (c.claimedBy && !c.failedAt) actions.failComment(c.id, reason)
    for (const { id } of claimed) {
      /* under CANVAS_OWNER=rust `claimed` is a copy: the memory says what already ended */
      const f = actions.findFeedback(id)
      if (f && !f.completedAt && !f.failedAt) void feedbackOwner.failTaskFeedback(id, reason).catch(() => {})
    }
  })
  /** the status showing when the connection dropped, so a recovered run picks
   *  its narration back up instead of staying "reconnecting" */
  let interruptedStatus: string | undefined

  const waits = (job: DesignJob) => runLifecycle.openAskOf(job.runId) !== undefined
  const everythingAsked = () => jobs.length > 0 && claimed.length === 0 && comments.length === 0 && jobs.every(waits)
  const turnOver = () => (everythingAsked() ? 'You asked, and your turn is done: end it now.' : undefined)
  const gate = () => (canceled() ? STOPPED : (turnOver() ?? runState.blockedWebsiteAccess))

  /* a tool call as a step of each run, then the question it asked, put to
     the person it is for; once every card has asked, the turn is over. The
     steps the agent says are where the work stands, not work of their own */
  const runTool = async (block: Anthropic.ToolUseBlockParam) => {
    trace.text.flush()
    const said = steps?.execute(block)
    if (said) return said
    const result = await trace.step(
      toolCall(block),
      () => runState.mutatedFrames,
      () => execTool(block, canvasId, actor, runState),
    )
    for (const { about, ask } of runState.asked?.splice(0) ?? []) {
      const job = jobs.find((job) => job.id === about)
      if (job) await job.ask(ask)
    }
    return result
  }

  return {
    id: meter.id,
    kind: 'design',
    canvasId,
    actor,
    runIds,
    model: picked,
    metered: meter.model,
    signal,
    over: canceled,
    gate,
    runTool,
    ownerLost: () => Boolean(runState.owner?.unavailable),

    async attach() {
      await bindExecution(meter.id, runIds)
      if (canvasOwnerRust()) runState.owner = await OwnerRunCanvas.load(canvasId, actor.name, actor.runId ?? meter.id)
      if (saved) for (const id of await writtenBy(meter.id, runIds)) runState.mutatedFrames.add(id)
      steps = await SaidSteps.of(runIds)
      drawnBefore = await drawnByCutAttempts(meter.id, runIds)
    },

    async prepare() {
      const tasks = actions.getTasks(canvasId)
      const items: FeedbackItem[] = claimed.map((f) => ({
        from: f.from,
        text: f.text,
        about: tasks.find((t) => t.id === f.taskId)?.status ?? 'a task on this canvas',
      }))

      task.setAgentStatus(
        canvasId,
        actor,
        drawing
          ? 'Starting the design…'
          : items.length + comments.length > 0
            ? 'Reading feedback…'
            : 'Picking up a card…',
      )

      const canvas = ownerCanvas(runState, canvasId)
      if (comments[0]) runState.placement = placementFor(comments[0], canvas)
      /* demo frames (the Doop welcome show, seeded examples) are product
       content, not user work — hidden so agents never mistake them for
       the canvas's established style */
      const visibleFrames = (canvas?.frames ?? []).filter((f) => !f.demo)
      const pages = canvas ? pageList(canvas) : []
      const frameList = describeFrameList(visibleFrames, await imagesForFrames(visibleFrames.map((f) => f.id)), canvas)

      const sections: string[] = []
      /* design-synced canvases: real navigation between the synced screens is
       redesign-critical context — heavy paths must stay prominent */
      const flowLines = canvas ? ingest.describeSyncFlow(await ingest.getSyncFlow(canvas), visibleFrames) : []
      if (flowLines.length > 0) {
        sections.push(
          `How this app's screens connect (from live design sync — navigation counts are real users):\n` +
            flowLines.map((line) => `- ${line}`).join('\n') +
            `\nRespect this when redesigning: do not bury or weaken elements that carry heavy navigation.`,
        )
      }
      if (items.length > 0) {
        sections.push(
          `New human feedback on this canvas:\n` +
            items.map((i) => `- ${i.from} (about the work "${i.about}"): "${i.text}"`).join('\n'),
        )
      }
      if (cards.length > 0) {
        sections.push(
          `Queued cards — work requests humans left on the board for you:\n` +
            cards.map((c) => cardBrief(c, RESIDENT_BRIEF_TOOLS)).join('\n'),
        )
      }
      if (drawing) sections.push(await designAskSection(drawing))
      /* what the runs carry from before: the answers they waited for, what a
       cut-off attempt did, the steps already said */
      sections.push(...[await answersNote(jobs), await resumeNotes(jobs), steps?.note() ?? ''].filter(Boolean))
      const attached = await attachedImages(
        [...(drawing ? [drawing.context] : []), ...(await answerContexts(jobs.map((job) => job.runId)))],
        picked,
      )
      if (attached.note) sections.push(attached.note)
      if (comments.length > 0) {
        sections.push(
          `New comments addressed to you (each is pinned to a specific element inside a frame, or to a point on the canvas):\n` +
            comments
              .map((c) => {
                /* a reply carries the conversation it answers, so "make it
                 bigger" reads against what was said before */
                const history = actions.commentThread(c)
                const earlier = history
                  .slice(
                    0,
                    history.findIndex((x) => x.id === c.id),
                  )
                  .map((x) => `    ${x.from}: "${x.text}"`)
                  .join('\n')
                const thread = earlier ? `\n  earlier in this thread:\n${earlier}` : ''
                return `- comment ${c.id} from ${c.from}, ${describeCommentAnchor(c, canvas)}${thread}\n  comment: "${c.text}"`
              })
              .join('\n'),
        )
      }
      const workText = [
        ...items.map((item) => item.text),
        ...jobs.map((job) => job.text),
        ...comments.map((comment) => comment.text),
      ].join('\n')
      const urls = referencedUrls(workText)
      const references = canvas?.references ?? (runState.owner ? [] : store.getReferences(canvasId))
      const referenceList =
        references.length > 0
          ? `\n\nPinned style references — designs humans marked "more like this"; they are the ground truth for this canvas's look:\n` +
            references
              .map(
                (r) =>
                  `- ${r.id}: "${r.title}" (${Math.round(r.width)}x${Math.round(r.height)}, pinned by ${r.pinnedBy})`,
              )
              .join('\n') +
            `\nBefore designing or restyling anything, call get_reference on the most relevant one and match its palette, typography and spacing.`
          : ''
      const kickoff =
        sections.join('\n\n') +
        `\n\nPages, in order (pass this exact list as expectedPages to set_canvas_pages):\n${JSON.stringify(pages)}` +
        `\n\nFrames currently on the canvas:\n${frameList}` +
        referenceList +
        `\n\nExecution strategy selected by the harness:\n${strategyFor(workText, visibleFrames)}` +
        (urls.length > 0
          ? `\n\nThe request references ${urls.join(', ')} — if each page is source material for a separate design, call import_webpage with as_reference=true BEFORE designing so an editable HTML snapshot lands on the canvas for everyone to compare against. Then call screenshot_frame on each imported source, leave those source frames unchanged, and build from their real content and structure. If the imported snapshot itself is the requested deliverable, call it with as_reference=false instead. view_website is read-only and does not add anything to the canvas.`
          : '') +
        `\n\nAddress everything above now.` +
        (comments.length > 0
          ? ` For element comments, find the element by its data-doop-id attribute in the frame's HTML (get_frame); the HTML excerpt shows it as it was when the comment was left. Keep every data-doop-* attribute on the elements you rewrite — comments and links point at them. A canvas comment is about the frames around its point, not about one element.`
          : '')

      console.log(
        `[resident] run start canvas=${canvasId} agent=${role.name} model=${picked.label}${picked.userId ? ` on=${picked.userId}` : ''} feedback=${claimed.length} comments=${comments.length} cards=${cards.length} ask=${drawing?.id ?? 'none'}`,
      )
      /* the requester's own linked project (server/localRepo.ts): the repo_*
       tools ride only when their link exists — their desktop app answers
       the reads, the path never leaving it */
      const repoUserId = payer || canvas?.ownerId
      const repoLink = repoUserId ? await linkFor(repoUserId, canvasId).catch(() => undefined) : undefined
      if (repoLink && repoUserId) runState.repoUserId = repoUserId
      /* canvas design docs ride as a second system block with their own cache
         breakpoint: the role prefix stays cacheable across canvases, and the
         (rarely-changing) docs cache across the turns of a run */
      const guidelineDocs = canvas?.guidelines ?? (runState.owner ? [] : store.getGuidelines(canvasId))
      const guidelinesBlock = guidelineDocs.length
        ? [
            {
              text:
                `# Canvas design guidelines\nEvery frame on this canvas must follow these docs — they outrank your own aesthetic preferences:\n\n` +
                guidelineDocs.map((d) => `## ${d.name}\n\n${d.markdown}`).join('\n\n'),
              cache: true,
            },
          ]
        : []
      /* canvas skills: the list to pick from, plus the ones the work names
         as /name already loaded; it follows the asks, so it is not cached */
      const skillsText = actions.skillsBrief(canvasId, workText, canvas)
      const skillsBlock = skillsText ? [{ text: skillsText }] : []
      /* the canvas's custom fonts: which families exist, and that naming one
         is enough (the server adds the @font-face) */
      const fontsText = [canvas ? libraryBrief(fontsForCanvas(canvas)) : '', webFontsBrief()]
        .filter(Boolean)
        .join('\n\n')
      const fontsBlock = [{ text: `# Fonts\n${fontsText}` }]
      /* the canvas's design tokens: which exist, and that var(--name) is how
         a frame uses one (the server writes the values into the frame) */
      const tokens = canvas?.tokens ?? (runState.owner ? [] : store.getTokens(canvasId))
      const tokenThemes = canvas?.tokenThemes ?? (runState.owner ? [] : store.getTokenThemes(canvasId))
      const established = canvas ? existingStyle(canvas) : null
      const tokensBlock = [
        {
          text: `# Design tokens\n${tokens.length ? tokensBrief(tokens, tokenThemes) : established ? 'None yet: see Existing style.' : NO_TOKENS_BRIEF}`,
        },
      ]
      /* a canvas that already has a look: what its frames share, so the run reuses it */
      const existingStyleBlock = established
        ? [
            {
              text:
                `# Existing style\n${existingStyleBrief(established, { tokens: tokens.length > 0 })}` +
                (established.repeated?.length
                  ? '\n\n' +
                    established.repeated
                      .map(
                        (block) =>
                          `- “${block.name}” ×${block.occurrences} on ${block.frames} frames: frame_id ${block.example.frame_id}, element ${block.example.element}`,
                      )
                      .join('\n')
                  : ''),
            },
          ]
        : []
      /* a text-only model would otherwise chase tools whose whole value is
         pixels; steer its verification to the textual surfaces instead */
      /* the same catalog get_canvas gives a connected agent, so reuse is the first thing a run sees */
      const componentDocs = canvas?.components ?? (runState.owner ? [] : store.getComponents(canvasId))
      const componentsBlock =
        componentDocs.length && canvas
          ? [
              {
                text:
                  `# Components on this canvas\nAnything these cover goes in through <doop-use>, never redrawn:\n\n` +
                  componentDocs
                    .map((def) => {
                      const entry = catalogEntry(canvas, def)
                      return `- ${entry.signature}${def.description ? ` — ${def.description}` : ''}\n  ${entry.usage}`
                    })
                    .join('\n'),
              },
            ]
          : []
      /* a linked local project means investigate before designing: read its
         tokens, components and copy, and reuse them rather than inventing */
      const repoBlock = repoLink
        ? [
            {
              text:
                `# Linked local project\nThe requester linked the folder "${repoLink.name}" on their computer to ` +
                `this canvas — you can read it through the repo_* tools, never write or run anything in it. ` +
                `Before designing, investigate it: repo_list the tree, then repo_read what a design needs — ` +
                `design tokens, theme or tailwind config, existing components, copy and locale files, ` +
                `README/AGENTS.md — and repo_search for anything specific. Reuse its real names, tokens and ` +
                `copy rather than inventing them, and name the files you borrowed from in your final message. ` +
                `Reads only work while the requester's desktop app is open; if a repo_* call says it is offline, ` +
                `say so plainly and go on without it.`,
            },
          ]
        : []
      const runTools = [
        /* a batched run serving several people is not offered the tools
           that spend or read what only one of them owns */
        ...TOOLS.filter((tool) => !runState.mixedRequesters || !REQUESTER_OWNED_TOOLS.has(tool.name)),
        ...(repoLink ? REPO_TOOLS : []),
        ...(cards.some((c) => c.kind === 'drift') ? DRIFT_TOOLS : []),
        ...(askable.length ? CARD_TOOLS : []),
        ...STEP_TOOLS,
      ]
      const noVisionBlock =
        runState.vision || picked.runHarness
          ? []
          : [
              {
                text: 'Note: your model cannot view images. screenshot_frame returns a text confirmation, not pixels, and image search results describe rather than show. Verify layout by re-reading get_frame_html and checking inspect_frame instead.',
              },
            ]
      return {
        kind: 'design',
        canvasId,
        system: [
          { text: systemFor(role), cache: true },
          ...guidelinesBlock,
          ...skillsBlock,
          ...fontsBlock,
          ...tokensBlock,
          ...existingStyleBlock,
          ...componentsBlock,
          ...repoBlock,
          ...noVisionBlock,
        ],
        tools: runTools,
        prompt: withImages(kickoff, attached.blocks),
        maxTurns: REDESIGN_RE.test(workText) ? MAX_REDESIGN_TURNS : MAX_TURNS,
        maxTokens: 16_000,
      }
    },

    text: trace.onText,

    interrupted(attempt) {
      interruptedStatus ??= currentStatus(canvasId, actor)
      task.setAgentStatus(canvasId, actor, `Model connection interrupted — reconnecting (${attempt}/2)…`)
    },

    turn({ content, usage }) {
      if (interruptedStatus !== undefined) task.setAgentStatus(canvasId, actor, interruptedStatus)
      interruptedStatus = undefined
      trace.turnEnded(content)
      trace.usage(usage)
      if (usage) meter.add(usage)
    },

    async call(block) {
      const refusal = gate()
      if (refusal) return { result: skipped(block, refusal), halt: refusal, done: everythingAsked() }
      const target = (block.input as Record<string, unknown>).frame_id
      console.log(
        `[resident] tool canvas=${canvasId} name=${block.name}${typeof target === 'string' ? ` frame=${target}` : ''}`,
      )
      const result = await runTool(block)
      if (runState.owner?.unavailable) throw new Error(runState.owner.unavailable)
      const halt = turnOver() ?? runState.blockedWebsiteAccess
      return { result, done: everythingAsked(), ...(halt ? { halt } : {}) }
    },

    async next({ stopReason, words }) {
      if (runState.blockedWebsiteAccess) return undefined
      if (stopReason === 'max_tokens' && !reminded.outputLimit) {
        reminded.outputLimit = true
        return 'Your response reached the output limit before producing an executable edit. Continue with bounded tool calls: begin_frame_rewrite, append_frame_rewrite with each chunk under 12,000 characters, then commit_frame_rewrite and screenshot_frame.'
      }

      if (!unchanged().every(waits) && !reminded.mutation) {
        reminded.mutation = true
        reminded.saidBefore = words
        return (
          (askable.length
            ? 'If the request leaves you nothing to start from, put your question to the person with ask_question. Otherwise: '
            : '') +
          'You have not changed or created a deliverable frame, or saved a token change, yet, so the design request is not complete. Imported source frames are reference material and do not count as the deliverable. Make the requested change now. For a full redesign, use begin_frame_rewrite, append_frame_rewrite chunks under 12,000 characters, and commit_frame_rewrite, then verify it with screenshot_frame.'
        )
      }
      const unverified = runState.vision
        ? verificationFrameIds(runState).filter((id) => !runState.verifiedFrames.has(id))
        : []
      if (jobs.length > 0 && unverified.length > 0 && !reminded.verification) {
        reminded.verification = true
        return `You have not visually verified ${unverified.join(', ')}. Call screenshot_frame for each frame, inspect the render, and fix any problems before finishing.`
      }
      const lintBlocked = lintBlockedFrameIds(runState)
      if (jobs.length > 0 && lintBlocked.length > 0 && !reminded.lint) {
        reminded.lint = true
        return `The anti-slop lint still reports error-level findings on ${lintBlocked.join(', ')}. Fix them with edit_frame_html or a rewrite — each edit re-lints automatically, and lint_frame re-checks on demand — then finish.`
      }
      return undefined
    },

    async settle({ end, turns: turnsUsed, summary: closing, error }) {
      const finished = end === 'finished'
      const refused = end === 'refused'
      const crashed = end === 'crashed'
      /* a dead credential is the one crash a human can actually fix, so it
         gets its own wording all the way through to the card — but only when
         the credential is theirs: a server-tier run has no account to
         reconnect, whatever error class its transport leaks */
      const accountError = error?.kind === 'configuration' && picked.userId ? error.message : undefined
      const staleAccount = (error?.kind === 'auth' || error?.kind === 'configuration') && !!picked.userId
      /* likewise a model the account cannot run yet (Astra mid-rollout): the
         fix is a different tier in Settings, and a retry on the same one
         would only fail the same way */
      const unavailableModel = error?.kind === 'unavailable' && !!picked.userId
      if (refused) task.setAgentStatus(canvasId, actor, "Couldn't address that feedback")
      if (error) {
        task.setAgentStatus(
          canvasId,
          actor,
          accountError ??
            (staleAccount
              ? 'Your model connection expired — reconnect it'
              : unavailableModel
                ? 'Model not available on your account — pick another in Settings'
                : 'Hit a snag — waiting for a retry'),
        )
      }

      /* only a NATURALLY finished run completes its work — refused, crashed,
       or out-of-turns runs pause so nothing gets a false Done or auto-retry */
      const deliverableFrames = deliverableFrameIds(runState)
      const blockedWebsiteAccess = runState.blockedWebsiteAccess
      const summary = finished ? closing : ''
      const nothingChanged = finished && !blockedWebsiteAccess ? unchanged() : []
      /* work that changed nothing and ended on words said why: a question for
       the person, asked for it when the model did not call ask_question */
      const said = summary || (reminded.saidBefore ?? '')
      if (nothingChanged.length > 0 && said && !canceled()) {
        const question = questionAsk(said.slice(0, MAX_CHAT_TEXT_CHARS))
        for (const job of nothingChanged) if (askable.includes(job) && !waits(job)) await job.ask(question)
      }
      const waiting = jobs.filter(waits)
      /* what is settled below: the work that did not end on a question */
      const settling = jobs.filter((job) => !waits(job))
      const undone = nothingChanged.filter((job) => !waits(job))
      const noMutation = undone.length > 0
      const exhausted = !finished && !refused && !crashed
      if (exhausted) task.setAgentStatus(canvasId, actor, 'Ran out of turns — waiting for a retry')
      if (blockedWebsiteAccess && !staleAccount) {
        task.setAgentStatus(canvasId, actor, 'Website blocked — needs screenshots')
      }
      if (noMutation) task.setAgentStatus(canvasId, actor, 'Nothing changed — waiting for a retry')
      console.log(
        `[resident] run end canvas=${canvasId} agent=${role.name} turns=${turnsUsed} finished=${finished} refused=${refused} crashed=${crashed} mutations=${runState.mutatedFrames.size} sources=${runState.sourceFrames.size} deliverables=${deliverableFrames.length} tokenWrites=${runState.tokenWrites} arrangeWrites=${runState.arrangeWrites} verified=${runState.verifiedFrames.size} lintBlocked=${lintBlockedFrameIds(runState).length}`,
      )
      if (summary) {
        /* The closing summary remains useful when a no-op card is returned to
         the queue: it tells the human why no deliverable was accepted. */
        console.log(`[resident] summary canvas=${canvasId} ${summary.replace(/\s+/g, ' ').slice(0, 500)}`)
        actions.agentSummary(canvasId, actor, summary)
      }
      if (canceled()) return
      settled = true
      /* however the run ended after it, its question is asked */
      for (const job of waiting) await job.wait()
      /* work that was drawn is for a person to judge. What a check still says
         about it, or that nobody looked at one of its frames, was put to the
         agent once (next): refusing the whole run for it would leave a good
         page that can only be reverted */
      if (finished && !blockedWebsiteAccess && !noMutation) {
        delivered = true
        for (const f of claimed) await feedbackOwner.completeTaskFeedback(f.id)
        settleComments(canvasId, comments, actor, { ok: true, summary }, runState)
        for (const job of settling) await job.done(summary)
        if (reviewRun) runs.moveRun(reviewRun.id, 'done')
      } else if (settling.length || claimed.length || comments.length) {
        let reason: string
        if (staleAccount) {
          reason =
            accountError ??
            `${picked.label} turned down the connected account. Reconnect it in Diazo, then retry.${blockedWebsiteAccess ? ` ${blockedWebsiteAccess}` : ''}`
        } else if (unavailableModel) {
          reason = `${picked.label} is not available on your connected account yet. Pick another model in Settings, then retry.`
        } else if (blockedWebsiteAccess) {
          reason = blockedWebsiteAccess
        } else if (refused) {
          reason = `${role.name} could not take this request. Retry when you are ready.`
        } else if (crashed) {
          reason = `${role.name} hit a snag before finishing. Retry when you are ready.`
        } else if (exhausted) {
          reason = `${role.name} ran out of turns before finishing. Retry when you are ready.`
        } else {
          reason = `${role.name} finished without changing a frame or a token. Retry when you are ready.`
        }
        /* a card drawn by an attempt that was cut off has its work to show,
           whatever became of the cards it was batched with */
        const failing = noMutation ? undone : settling
        /* a dead account or a blocked site will fail the same way on Retry */
        trace.error(
          reason,
          !staleAccount && !unavailableModel && !blockedWebsiteAccess,
          reviewRun ? [reviewRun.id] : failing.map((job) => job.runId),
        )
        for (const f of claimed) await feedbackOwner.failTaskFeedback(f.id, reason)
        settleComments(canvasId, comments, actor, { ok: false, reason }, runState)
        for (const job of settling) {
          if (failing.includes(job)) await job.fail(reason)
          else await job.done(summary)
        }
        if (reviewRun) runs.moveRun(reviewRun.id, 'failed', { error: reason })
      }
    },

    save: () => save(runState, { reminded, ...(interruptedStatus ? { status: interruptedStatus } : {}) }),

    close(outcome) {
      if (closed) return
      closed = true
      trace.text.flush()
      /* a review run the loop left open (a stop, a throw) settles with it */
      if (reviewRun && runs.getRun(reviewRun.id)?.state === 'running')
        runs.moveRun(reviewRun.id, delivered ? 'done' : 'failed', delivered ? {} : { error: 'The run did not finish.' })
      unfollow()
      /* a run that settled its cards was not stopped: completing or failing
         them sets endedAt / failedAt too, which canceled() reads as a stop */
      release(outcome ?? (delivered ? 'done' : stopped() && !settled ? 'stopped' : 'failed'))
    },
  }
}

/** The frames an execution wrote, as its runs recorded them. */
async function writtenBy(executionId: string, runIds: readonly string[]): Promise<string[]> {
  const records = (await Promise.all(runIds.map(runFrames.runFrameRecords))).flat()
  return records.filter((record) => record.executions.includes(executionId)).map((record) => record.frameId)
}

/**
 * The runs whose work was drawn by an attempt that was cut off before it could
 * end, and that this execution carries on: they have a frame to review without
 * another change. Only frames of the run that are still there to decide on. An
 * imported page does not count: nothing says whether it was the work itself or
 * its source.
 */
async function drawnByCutAttempts(executionId: string, runIds: readonly string[]): Promise<Set<string>> {
  const drawn = new Set<string>()
  for (const runId of runIds) {
    if ((runs.getRun(runId)?.attempt ?? 1) < 2) continue
    const { since, frameIds } = await touchedSinceAsked(runId)
    const records = await runFrames.runFrameRecords(runId)
    const isTheirs = (record: runFrames.RunFrameRecord) =>
      record.executions.some((id) => id !== executionId) &&
      /* a process that died right after a write did not say that it touched the frame */
      (frameIds.has(record.frameId) || record.touchedAt > since) &&
      runFrames.isUndecided(record) &&
      !(record.created && importedPageSource(store.getFrame(record.frameId)?.html ?? ''))
    if (records.some(isTheirs)) drawn.add(runId)
  }
  return drawn
}

/** Work a session to its end here: the loop, or the desktop app's own. */
async function drive(session: Session): Promise<'done' | 'owner-down'> {
  try {
    const job = await prepared(session)
    if (job === 'owner-down') return 'owner-down'
    if (!job) return session.ownerLost() ? 'owner-down' : 'done'
    if (session.model.runHarness) await runHarness(job, session, session.model.runHarness)
    else await runLoop(job, session.model, session)
    return session.ownerLost() ? 'owner-down' : 'done'
  } finally {
    session.close()
  }
}

/** The session's job; when it cannot be prepared its work fails, visibly. */
async function prepared(session: Session): Promise<LoopJob | 'owner-down' | undefined> {
  try {
    await session.attach()
    return await session.prepare()
  } catch (err) {
    if (session.over()) return undefined
    console.error('[resident] run errored', err)
    const message = err instanceof Error ? err.message : String(err)
    await session.settle({ end: 'crashed', turns: 0, summary: '', error: { kind: 'other', message } })
    return canvasOwnerRust() && ownerUnavailable(err) ? 'owner-down' : undefined
  }
}

/** A desktop connection runs the model loop itself (server/localAgentRuns.ts)
 *  and calls the tools here. */
async function runHarness(
  job: LoopJob,
  session: Session,
  harness: NonNullable<AgentModel['runHarness']>,
): Promise<void> {
  const refused = (block: Anthropic.ToolUseBlockParam, content: string): Anthropic.ToolResultBlockParam => ({
    type: 'tool_result',
    tool_use_id: block.id,
    content,
    is_error: true,
  })
  let result: LocalAgentResult
  try {
    result = await harness({
      canvasId: job.canvasId,
      prompt: typeof job.prompt === 'string' ? job.prompt : wordsOf(job.prompt),
      system: job.system.map((block) => block.text).join('\n\n'),
      // Image generation uses a separate paid model account; the local CLI
      // connection must never imply that the user's subscription covers it.
      tools: job.tools.filter((tool) => tool.name !== 'generate_image'),
      maxTurns: job.maxTurns,
      isCanceled: session.over,
      signal: session.signal,
      execute: async (block) => {
        const over = session.gate(block.name)
        return over ? refused(block, over) : session.runTool(block)
      },
    })
  } catch (err) {
    if (session.over()) return
    console.error(`[resident] ${job.kind === 'chat' ? 'chat run' : 'run'} errored`, err)
    await session.settle({ end: 'crashed', turns: 0, summary: '', error: loopError(err) })
    return
  }
  await session.turn({ content: [{ type: 'text', text: result.text }] })
  for (const usage of result.usage ?? []) await session.turn({ content: [], usage })
  if (session.over()) return
  if (!result.success && job.kind === 'design') actions.agentSummary(job.canvasId, session.actor, result.text)
  await session.settle({ end: result.success ? 'finished' : 'crashed', turns: 0, summary: result.text.trim() })
}

/**
 * Work one requester's queue for one agent. A run bills exactly one person:
 * the account behind the oldest claimable item, resolved BEFORE anything is
 * claimed so a server with no model at all leaves the queue untouched.
 */
async function runAgent(
  canvasId: string,
  agentName: string,
  stalled: Set<string>,
  queueRunner: Runner,
): Promise<RunOutcome> {
  const role = roleByAgentName(agentName) ?? roleById(DEFAULT_ROLE_ID)!
  const work = actions.nextWork(canvasId, role.name, stalled)
  if (work === undefined) return 'idle'
  const { payer, runner, key } = work
  /* the run claims only work that agrees on the connection: a card sent to
     the Claude Plan and one sent to ChatGPT are two runs */
  const runnerFilter = runnerKey(runner)
  /* Only work that predates per-user attribution falls back to the canvas
     owner — a real requester never bills a collaborator or the owner. */
  const canvasOwner = store.getCanvas(canvasId)?.ownerId
  const picked = await pickModel(payer || canvasOwner, runner)
  if (!picked) {
    stalled.add(key)
    return 'no-model'
  }
  /* With no free tier, the server's key never pays for resident work. Work
     can still reach this point without a payable account — queued before the
     account was disconnected, or before metering tightened — and it must
     fail visibly with a fix, not crash on a key that was never meant to pay. */
  const actor = actions.resolveActor({ name: role.name, kind: 'agent' })
  /* a chat ask takes the chat's loop first: it ends in words, a question, a
     plan, or start_design, which brings the ask back here to be drawn */
  if (work.chat) return runChat(canvasId, role, payer, picked, actor, stalled, key, runnerFilter, queueRunner)
  if (!picked.userId && RESIDENT_TASK_LIMIT <= 0) {
    const waitingAsk = work.design ? await chat.waitingDesignAsk(work.design) : undefined
    if (waitingAsk) await refuseAsk(waitingAsk, actor, NO_ACCOUNT)
    for (const f of await feedbackOwner.takeFeedbackFor(canvasId, role.name, payer, runnerFilter))
      await feedbackOwner.failTaskFeedback(f.id, NO_ACCOUNT)
    for (const c of actions.takeAgentCommentsFor(canvasId, role.name, payer, runnerFilter))
      actions.failComment(c.id, NO_ACCOUNT)
    for (const c of await task.takeQueuedCardsFor(canvasId, role.name, payer, runnerFilter))
      await failUnpaidCard(canvasId, c)
    stalled.add(key)
    return 'no-model'
  }
  /* claim this agent's open work — the UI flips to "picked up" instantly.
     Claiming happens before the try so an agent with nothing to do never
     shows up in presence. */
  /* an ask that draws is worked alone: its question and its closing words
     belong to its own thread */
  const drawing = work.design ? await takeLeasedDesignAsk(work.design, role.name, queueRunner) : undefined
  const alone = work.design !== undefined
  const allCards = alone ? [] : await takeLeasedCards(canvasId, role.name, payer, runnerFilter, queueRunner)
  const claimed = alone
    ? []
    : await feedbackOwner.takeFeedbackFor(canvasId, role.name, payer, runnerFilter).catch((err: unknown) => {
        /* the cards are already claimed: work them, the feedback stays open for the next sweep */
        if (allCards.length === 0) throw err
        console.error('[resident] feedback not claimed', err)
        return []
      })
  const comments = alone ? [] : actions.takeAgentCommentsFor(canvasId, role.name, payer, runnerFilter)
  if (claimed.length === 0 && comments.length === 0 && allCards.length === 0 && !drawing) {
    /* nothing actually claimable for this payer — do not re-pick them */
    stalled.add(key)
    return 'no-model'
  }
  /* whoever asked may have lost the right to edit since the chat turn */
  const refusal = drawing && drawRefusal(drawing)
  if (refusal) {
    await refuseAsk(drawing, actor, refusal)
    return 'ran'
  }
  /* comments and feedback alone report to a review run, opened as they are
     picked up, unless separate mode opened it when they arrived */
  const reviewRun =
    !drawing && !allCards.some((c) => !isRepoCard(c)) && (claimed.length > 0 || comments.length > 0)
      ? (startReview(queuedReview(canvasId, role.name, payer)) ??
        openReview(canvasId, role.name, comments, claimed, true))
      : undefined
  if (reviewRun) await queueRunner.adopt(canvasId, [reviewRun.id])
  const outcome = await workDesign({
    canvasId,
    role,
    payer,
    picked,
    actor,
    cards: allCards,
    feedback: claimed,
    comments,
    ...(drawing ? { drawing } : {}),
    ...(reviewRun ? { reviewRun } : {}),
  })
  return outcome === 'owner-down' ? 'owner-down' : 'ran'
}

const startReview = (queued: Run | undefined) => queued && runs.moveRun(queued.id, 'running')

/** The review run of these comments and feedback. */
function openReview(
  canvasId: string,
  agent: string,
  comments: readonly ElementComment[],
  feedback: readonly TaskFeedback[],
  running: boolean,
): Run {
  return runs.openRun({
    canvasId,
    kind: 'review',
    agent,
    owner: reviewOwner(comments, feedback),
    title: comments[0]?.text ?? feedback[0]?.text ?? 'Review',
    frameIds: comments.flatMap((c) => (c.frameId ? [c.frameId] : [])),
    running,
  })
}

/** Work claimed design work here, a repository import's cards first. */
async function workDesign(claim: DesignClaim): Promise<'done' | 'owner-down'> {
  const { canvasId } = claim
  const repoCards = claim.cards.filter(isRepoCard)
  const session = designSession(claim)
  if (repoCards.length > 0) {
    try {
      await runRepoCards(canvasId, repoCards, session.metered, claim.actor)
    } catch (err) {
      /* the runner fails cards one by one; this is the backstop for a
         failure outside any card, so none stays claimed forever */
      console.error('[resident] repo cards errored', err)
      for (const c of repoCards)
        await task.failCard(canvasId, c.id, 'Diazo hit a snag before finishing. Retry when you are ready.')
    }
    if (claim.feedback.length === 0 && claim.comments.length === 0 && session.runIds.length === 0) {
      const current = actions.getTasks(canvasId)
      session.close(repoCards.every((c) => current.some((t) => t.id === c.id && t.endedAt)) ? 'done' : 'failed')
      return 'done'
    }
  }
  return drive(session)
}

/** Why work queued for an account nobody connected fails. */
const NO_ACCOUNT =
  'The Diazo Agent needs a connected account — connect your ChatGPT subscription or an OpenAI, OpenRouter, Gemini, DeepSeek, Kimi or Claude API key in Settings, then retry.'

/* ------------------------------------------------------------------ */
/* Separate mode (docs/runs.md, Modes): a worker claims one queued run,  */
/* and this process claims the work behind it and opens a session on it. */
/* ------------------------------------------------------------------ */

/** What a queued run is for, still waiting. */
interface WaitingWork {
  role: AgentRole
  payer: string
  pick?: RunnerPick
  card?: AgentTask
  ask?: ChatMessage
}

async function waitingWork(run: Run): Promise<WaitingWork | undefined> {
  const { canvasId } = run
  const role = roleByAgentName(run.agent) ?? roleById(DEFAULT_ROLE_ID)!
  if (run.taskId) {
    const card = (await task.waitingCardsFor(canvasId, role.name)).find((c) => c.id === run.taskId)
    return card && { role, payer: card.queuedByUserId ?? '', pick: card.runner, card }
  }
  if (run.chatMessageId) {
    const ask =
      (await chat.waitingDesignAsk(run.chatMessageId)) ??
      (await chat.waitingAsksFor(canvasId, role.name)).find((m) => m.id === run.chatMessageId)
    return ask && { role, payer: ask.fromUserId ?? '', pick: ask.runner, ask }
  }
  /* the comments of its own person only: it runs with their rights */
  const review = runs.isReviewRun(run) ? actions.nextReview(canvasId, role.name, run.owner.userId ?? '') : undefined
  return review && { role, payer: review.payer, pick: review.runner }
}

export type ClaimedRun =
  | { status: 'claimed'; claim: DesignClaim | ChatClaim; model: { payerId?: string; pick?: RunnerPick } }
  /** no model can run it now */
  | { status: 'no-model' }
  /** its model loop runs in this process only: a desktop connection, a repository import */
  | { status: 'web-only' }
  | { status: 'nothing' }

/** Claim the work behind one queued run, whose lease the caller holds. The
 *  canvas is loaded. `here`: this process works it, whatever it runs on. */
export async function claimRun(runId: string, here: boolean): Promise<ClaimedRun> {
  const run = runs.getRun(runId)
  const nothing = async (): Promise<ClaimedRun> => {
    await closeIfIdle(runId)
    return { status: 'nothing' }
  }
  const work = run?.state === 'queued' ? await waitingWork(run) : undefined
  if (!run || !work) return nothing()
  const { role, payer, pick, card, ask } = work
  const { canvasId } = run
  const payerId = payer || store.getCanvas(canvasId)?.ownerId
  const picked = await pickModel(payerId, pick)
  if (!picked) return { status: 'no-model' }
  if (!here && (picked.runHarness || (card && isRepoCard(card)))) return { status: 'web-only' }
  /* stopped, or taken by an outside agent, while the model was looked up */
  if (runs.getRun(runId)?.state !== 'queued') return { status: 'nothing' }

  const actor = actions.resolveActor({ name: role.name, kind: 'agent' })
  const connection = runnerKey(pick)
  const cards = card ? await task.takeQueuedCardsFor(canvasId, role.name, payer, connection, new Set([card.id])) : []
  const drawing = ask?.design ? await chat.takeDesignAsk(ask.id, role.name) : undefined
  const asks =
    ask && !ask.design ? await chat.takeChatAsksFor(canvasId, role.name, payer, connection, new Set([ask.id])) : []
  const alone = !card && !ask
  const feedback = alone ? await feedbackOwner.takeFeedbackFor(canvasId, role.name, payer, connection) : []
  const comments = alone ? actions.takeAgentCommentsFor(canvasId, role.name, payer, connection) : []
  if (!cards.length && !drawing && !asks.length && !comments.length && !feedback.length) return nothing()
  if (alone) runs.moveRun(run.id, 'running')

  if (!picked.userId && RESIDENT_TASK_LIMIT <= 0) {
    for (const c of cards) await failUnpaidCard(canvasId, c)
    for (const m of asks) await failUnpaidAsk(m)
    if (drawing) await refuseAsk(drawing, actor, NO_ACCOUNT)
    for (const c of comments) actions.failComment(c.id, NO_ACCOUNT)
    for (const f of feedback) await feedbackOwner.failTaskFeedback(f.id, NO_ACCOUNT)
    if (alone) runs.moveRun(run.id, 'failed', { error: NO_ACCOUNT })
    return { status: 'nothing' }
  }
  /* whoever asked may have lost the right to edit since the chat turn */
  const refusal = drawing && drawRefusal(drawing)
  if (refusal) {
    await refuseAsk(drawing, actor, refusal)
    return { status: 'nothing' }
  }
  const claim = { canvasId, role, payer, picked, actor }
  const model = { ...(payerId ? { payerId } : {}), ...(pick ? { pick } : {}) }
  if (asks.length) return { status: 'claimed', claim: { ...claim, asks }, model }
  const design = { ...claim, cards, comments, feedback, ...(drawing ? { drawing } : {}) }
  return { status: 'claimed', claim: { ...design, ...(alone ? { reviewRun: run } : {}) }, model }
}

/** A session on claimed work, for a loop that runs elsewhere. */
export const openSession = (claim: DesignClaim | ChatClaim): Session =>
  'asks' in claim ? chatSession(claim) : designSession(claim)

/** Work a claimed run here, as inline does. */
const workHere = async (claim: DesignClaim | ChatClaim): Promise<void> => {
  if ('asks' in claim) await drive(chatSession(claim))
  else await workDesign(claim)
}

/** A run nothing can work now is looked at again after this long, or as soon
 *  as something changes on its canvas (callWorkers). */
export const LATER_MS = 30_000

/** Work one run this process's runner holds: in separate mode, one that only
 *  runs here (`web-only`). */
export async function workRun({ id, canvasId }: Pick<LeaseRow, 'id' | 'canvasId'>, runner: Runner) {
  let release = () => {}
  if (canvasOwnerRust()) {
    await holdCanvasInOwner(canvasId, true).catch(() => {})
    release = () => void holdCanvasInOwner(canvasId, false).catch(() => {})
  } else {
    await store.load(canvasId)
    release = store.hold(canvasId)
  }
  try {
    const claimed = await claimRun(id, true)
    if (claimed.status === 'claimed') await workHere(claimed.claim)
    else await runner.handBack(id, runs.getRun(id)?.state === 'queued' ? Date.now() + LATER_MS : 0)
  } finally {
    release()
  }
  onFeedback(canvasId)
}

/** The session of a run at work when this process stopped, as it was saved.
 *  Undefined when there is nothing left to go on with. */
export async function reviveSession(run: Run, saved: SavedSession): Promise<Session | undefined> {
  if (run.state !== 'running') return undefined
  const { canvasId } = run
  const card = run.taskId ? actions.getTasks(canvasId).find((t) => t.id === run.taskId && t.queuedBy) : undefined
  const ask = run.chatMessageId ? await chat.findChatMessage(run.chatMessageId) : undefined
  const role = roleByAgentName(run.agent) ?? roleById(DEFAULT_ROLE_ID)!
  const claim = {
    canvasId,
    role,
    payer: card?.queuedByUserId ?? ask?.fromUserId ?? '',
    picked: { ...saved.model, run: () => Promise.reject(new Error('this run’s model is called by its worker')) },
    actor: actions.resolveActor({ name: role.name, kind: 'agent' }),
  }
  if (ask && !ask.failedAt && !ask.answeredAt) {
    if (saved.kind === 'chat') return chatSession({ ...claim, asks: [ask] }, saved)
    return designSession({ ...claim, cards: [], comments: [], feedback: [], drawing: ask }, saved)
  }
  if (card && !card.failedAt && !card.endedAt)
    return designSession({ ...claim, cards: [card], comments: [], feedback: [] }, saved)
  return undefined
}

/** The review run waiting on a canvas for this agent and this person. */
const queuedReview = (canvasId: string, agent: string, userId: string) =>
  runs
    .openRuns(canvasId)
    .find(
      (run) =>
        runs.isReviewRun(run) && run.state === 'queued' && run.agent === agent && (run.owner.userId ?? '') === userId,
    )

/** Comments and feedback have no run until they are picked up: a worker finds
 *  runs only, so theirs is opened as they arrive. One waits per agent and
 *  person, so nobody waits behind an account that cannot run now. */
function queueReviews(canvasId: string) {
  for (const agent of actions.pendingWorkAgents(canvasId)) {
    for (const userId of actions.reviewers(canvasId, agent)) {
      const review = queuedReview(canvasId, agent, userId) ? undefined : actions.nextReview(canvasId, agent, userId)
      /* feedback left to nobody in particular is every agent's to take: only
         one run is opened for it */
      const addressed =
        agent === roleName(DEFAULT_ROLE_ID) || review?.comments.length || review?.feedback.some((f) => f.targetAgent)
      if (review && addressed) openReview(canvasId, agent, review.comments, review.feedback, false)
    }
  }
}

/** A queued run whose work is over leaves the queue: its comments were taken or
 *  withdrawn, or its card or ask ended and the run was not told. */
async function closeIfIdle(runId: string) {
  const run = runs.getRun(runId)
  if (run?.state !== 'queued') return
  const card = run.taskId ? actions.getTasks(run.canvasId).find((t) => t.id === run.taskId) : undefined
  const ask = run.chatMessageId ? await chat.findChatMessage(run.chatMessageId) : undefined
  const waits = runs.isReviewRun(run)
    ? (await waitingWork(run)) !== undefined
    : (card && !card.endedAt && !card.failedAt) || (ask && !ask.answeredAt && !ask.failedAt)
  if (!waits) runs.moveRun(runId, 'stopped', { reason: 'Nothing was left to look at.' })
}

/** Inline opens a review run as it starts it. One still queued was left by
 *  separate mode: it is worked with its comments, and closed without them. */
async function closeIdleReviews(canvasId: string) {
  for (const run of runs.openRuns(canvasId)) if (runs.isReviewRun(run)) await closeIfIdle(run.id)
}

async function failUnpaidCard(canvasId: string, card: AgentTask) {
  runs.emit(runLifecycle.cardRun(canvasId, card).id, {
    type: 'error',
    payload: { reason: NO_ACCOUNT, retryable: false },
  })
  await task.failCard(canvasId, card.id, NO_ACCOUNT)
}

async function failUnpaidAsk(ask: ChatMessage) {
  runs.emit(runLifecycle.chatRun(ask).id, { type: 'error', payload: { reason: NO_ACCOUNT, retryable: false } })
  await chat.failChatAsk(ask.id, NO_ACCOUNT)
}

/** The definitions of these tools, whichever loop offers them. */
export function toolsNamed(names: readonly string[]): Anthropic.Tool[] {
  const wanted = new Set(names)
  return [
    ...TOOLS,
    ...REPO_TOOLS,
    ...DRIFT_TOOLS,
    ...CARD_TOOLS,
    ...STEP_TOOLS,
    ...CHAT_PLAN_TOOLS,
    START_DESIGN_TOOL,
    ...LIBRARY_TOOLS,
  ].filter((tool) => wanted.has(tool.name))
}

/** A tool that may run a second time with nothing to undo: it only reads, or
 *  what it writes is saved with its answer. */
export function isRepeatable(tool: string): boolean {
  return (
    REPEATABLE_TOOLS.has(tool) ||
    sharedTool(tool)?.annotations.readOnlyHint === true ||
    [...COMPONENT_TOOLS, ...DESIGN_LIBRARY_TOOLS, ...SPEECH_TOOLS, ...BLENDER_TOOLS].some(
      (t) => t.name === tool && t.readOnly,
    )
  )
}

const REPEATABLE_TOOLS = new Set([
  'inspect_frame',
  'get_frame_html',
  'screenshot_frame',
  'screenshot_component',
  'begin_frame_rewrite',
  'append_frame_rewrite',
  'repo_list',
  'repo_read',
  'repo_search',
  'find_references',
  'set_status',
  'start_step',
])

/** An ask the chat turn handed over, for the design loop: the person's words,
 *  the brief, and the conversation they come from. */
async function designAskSection(ask: ChatMessage): Promise<string> {
  const about = (ask.design?.frameIds ?? []).map((id) => describeTarget({ id, name: id }))
  const thread = await threadSections(ask.canvasId, chatThreadId(ask), 'The conversation it comes from:')
  return [
    `A request from the canvas chat, yours to draw now:\n${askLine(ask)}`,
    ...(ask.design ? [`Your brief for it: ${ask.design.brief}`] : []),
    ...(about.length ? [`The frames it is about:\n${about.map((frame) => `- ${frame}`).join('\n')}`] : []),
    ...thread,
    'Your final message is posted in that conversation as your reply: say what you changed and where, in one or two sentences of plain prose.',
  ].join('\n\n')
}

type FirstMessage = Extract<Anthropic.MessageParam['content'], unknown[]>

/** The first message of a run, with the images it carries. */
function withImages(text: string, images: FirstMessage): Anthropic.MessageParam['content'] {
  return images.length ? [{ type: 'text', text }, ...images] : text
}

/** The images attached to what this run answers: in its first message for a
 *  model that sees images, else how to get at them. A desktop harness takes
 *  text only, and looks at their frames through its tools. */
async function attachedImages(
  contexts: readonly (AskContext | undefined)[],
  model: AgentModel,
): Promise<{ blocks: FirstMessage; note: string }> {
  if (!contexts.some((context) => context?.attachments?.length)) return { blocks: [], note: '' }
  if (model.vision === false)
    return { blocks: [], note: 'You cannot view the attached images: go by their descriptions in the frame list.' }
  if (model.runHarness)
    return { blocks: [], note: 'Call screenshot_frame on each attached reference image before you go on.' }
  return { blocks: await contextImages(contexts), note: 'The attached reference images follow this message.' }
}

/* ------------------------------------------------------------------ */
/* Chat runs: the same resident answering asks in the canvas chat, with */
/* read tools, the repo_* tools when the asker linked a project, and    */
/* what ends the turn: propose_plan, ask_in_chat and, for an ask of     */
/* someone who may edit, start_design. No write tool exists in this     */
/* loop: an ask that draws goes on in the design loop (runAgent).       */
/* ------------------------------------------------------------------ */

const CHAT_MAX_TURNS = 14

/** The resident tools a chat run may call: reading the canvas and its
 *  context, never writing to it. Keep in sync with the run's refusal — a
 *  write tool the model hallucinates is refused in execChatTool too. */
export const CHAT_READ_TOOL_NAMES = new Set([
  'set_status',
  'find_in_canvas',
  'inspect_frame',
  'get_frame_html',
  'screenshot_frame',
  'get_tokens',
  'get_skill',
  'get_prototype',
  'get_reference',
  'view_website',
  'search_inspiration',
  ...DESIGN_LIBRARY_TOOLS.filter((tool) => tool.readOnly).map((tool) => tool.name),
])

const CHAT_SYSTEM = `You are a resident agent of the Diazo canvas — a multiplayer design tool where humans and AI agents design HTML frames together — answering in the canvas CHAT. An ask ends one of four ways: words, a design you start, a plan, or a question. Pick the lightest one that does what the person wants.

Rules:
- This turn only reads the canvas: find_in_canvas, inspect_frame, get_frame_html, screenshot_frame, get_tokens, get_skill, get_prototype, get_reference, view_website, search_inspiration, and the repo_* tools when the asker linked a project.
- A question gets words and nothing drawn. Look before you speak, then answer in your final message — it is posted to the thread. Keep it short: a chat bubble, not a document.
- A clear change, or one or two frames to make, starts at once: call start_design with a short brief and the frames it is about. Do not read those frames first and do not ask for a go-ahead: the design run that follows reads them, and the person keeps or reverts each frame it touches.
- A flow, several screens, a redesign, or work with real choices to make gets a plan: investigate first, then end with ONE propose_plan call. The plan must stand on its own: what it is for, the screens to create with real sizes and what each shows, and the canvas or project pieces to reuse (token names, component names, file paths). When a reference library is listed in context, search it with find_references before planning: every screen names the library references it will reuse (canvas_id, frame_id, a label and why), and proposing none should mean the library genuinely had nothing close — an approved library frame wins over improvising one. Anything genuinely undecided goes into open_questions. An editor presses "Go design" on it, which queues one board card per screen.
- A decision only the person can make, without which you can neither answer nor start, gets a question: ask_in_chat one focused question and stop. When the likely answers are few and clear, offer them as 2 to 4 short options, name the one you suggest and say why in one line. The answer comes back to you in this same request: carry on from it.
- When start_design is not among your tools, the person who asked cannot edit this canvas: answer in words.
- Never describe design work as done: you have not drawn anything in this turn.
${OUTSIDE_TOOLS_RULE}`

/** What a question to the person holds, wherever it is asked. */
const QUESTION_INPUT = {
  question: { type: 'string' },
  options: {
    type: 'array',
    items: { type: 'string' },
    minItems: 2,
    maxItems: MAX_QUESTION_OPTIONS,
    description: 'Two to four short answers to pick from, a few words each',
  },
  suggested: { type: 'string', description: 'The option you suggest, exactly as written in options' },
  why: { type: 'string', description: 'One line: why you ask, or why you suggest that option' },
}

/** A question of a run, from the tool's input. */
function questionAsk(text: string, input: Record<string, unknown> = {}): QuestionAsk {
  return { type: 'question', payload: { id: `q_${nanoid(8)}`, text, ...questionChoices(input) } }
}

/** How the design loop asks instead of guessing. Offered for the cards a
 *  person queued and for an ask that draws (canAsk); a comment has its own
 *  thread to ask in. */
const CARD_TOOLS: Anthropic.Tool[] = [
  {
    name: 'ask_question',
    description:
      'Ask the person who made the request one focused question and end your turn on it. Use only when the request leaves you nothing to start from, or needs a decision only they can make: prefer the closest reasonable design. Offer options when the likely answers are few and clear; they can still answer in their own words. Their answer comes back to you in this same request.',
    input_schema: {
      type: 'object',
      properties: {
        ...QUESTION_INPUT,
        card_id: { type: 'string', description: 'The card it is about, when the request carries several' },
      },
      required: ['question'],
    },
  },
]

/** How a chat turn hands its ask to the design loop. Offered only when
 *  someone who may edit the canvas asked (drawRefusal). */
const START_DESIGN_TOOL: Anthropic.Tool = {
  name: 'start_design',
  description:
    'Start drawing what was asked, and end your turn: your design run takes over from this brief, in the same request, and reads and changes the frames itself. For a clear change, or one or two frames to make; call it at once, without reading the frames first. A flow, a redesign or real choices go through propose_plan instead.',
  input_schema: {
    type: 'object',
    properties: {
      brief: {
        type: 'string',
        description: 'What to draw or change and what must stay as it is, in one to three sentences',
      },
      frame_ids: {
        type: 'array',
        items: { type: 'string' },
        maxItems: MAX_CONTEXT_FRAMES,
        description: 'The frames it is about, when it changes or builds on some; the ones pointed at by default',
      },
      message_id: { type: 'string', description: 'The pending ask it is for, when several are open' },
    },
    required: ['brief'],
  },
}

const MAX_BRIEF_CHARS = 2_000

/** The two write-shaped tools every chat run gets: they write to the CHAT,
 *  never the canvas. */
const CHAT_PLAN_TOOLS: Anthropic.Tool[] = [
  {
    name: 'propose_plan',
    description:
      'Post a design plan card into the chat thread and end your turn. It is a proposal only — a human presses "Go design" to turn each screen into a board card. Call it once, for a flow, several screens, a redesign or work with real choices, when you have already looked at what the canvas and the linked project offer.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'What the design is for, in one or two sentences' },
        screens: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'The screen’s name, e.g. "Settings — Profile"' },
              width: { type: 'number', description: 'Frame width in design px' },
              height: { type: 'number', description: 'Frame height in design px' },
              outline: { type: 'string', description: 'What the screen shows — sections, content, states' },
              reuse: {
                type: 'array',
                items: { type: 'string' },
                description: 'Canvas components/tokens or project file paths this screen builds from',
              },
              references: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    canvas_id: { type: 'string', description: 'A canvas of the asker’s reference library' },
                    frame_id: { type: 'string', description: 'The library frame this screen builds on' },
                    label: { type: 'string', description: 'Short name on the plan card, e.g. "OTP input"' },
                    why: { type: 'string', description: 'Why this screen reuses it, in a few words' },
                  },
                  required: ['canvas_id', 'frame_id', 'label', 'why'],
                },
                description:
                  'Library frames this screen builds on — only ids find_references returned; the humans approve them along with the plan',
              },
            },
            required: ['name', 'width', 'height', 'outline'],
          },
          description: 'The screens to create — one board card each on Go design',
        },
        open_questions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Decisions the humans still owe, asked and answered in chat',
        },
        message_id: {
          type: 'string',
          description: 'The pending ask this plan answers — needed only when the run carries several',
        },
      },
      required: ['summary', 'screens'],
    },
  },
  {
    name: 'ask_in_chat',
    description:
      'Ask the humans one focused question in the chat thread and end your turn. Use only when you cannot answer or plan without a decision only they can make. Offer options when the likely answers are few and clear; the humans can still answer in their own words.',
    input_schema: {
      type: 'object',
      properties: {
        ...QUESTION_INPUT,
        message_id: { type: 'string', description: 'The pending ask this answers, when several are open' },
      },
      required: ['question'],
    },
  },
]

/* Searching the asker's reference library — offered only when they
   designated library canvases in Settings (runChat appends the tool; the
   search never leaves the library, so a plan cannot cite a frame the
   asker did not mark as source material). */
export const LIBRARY_TOOLS: Anthropic.Tool[] = [
  {
    name: 'find_references',
    description:
      "Search ONLY the asker's reference-library canvases for screens and elements to reuse — frame names, the text a person reads, and string literals in scripts (library sheets often render items from a JS array, so ids like cp.vui-otp-input live there). Call it before propose_plan: each screen of the plan should name the library references it will reuse. Results carry the canvas_id/frame_id propose_plan takes, plus a thumbnail and a link the plan card shows.",
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The term to find, e.g. "otp", "pricing", "hero"' },
        match_case: { type: 'boolean' },
        limit: { type: 'number', description: 'Max hits returned (default 30)' },
      },
      required: ['query'],
    },
  },
]

/** The tool list a chat run sees: read tools + the plan tools + start_design
 *  when an asker may edit + repo_* when they have a project linked +
 *  find_references when they designated a library. Exported so tests can pin
 *  the contract. */
export function chatTools(repoLinked: boolean, libraryLinked = false, mayDraw = false): Anthropic.Tool[] {
  return [
    ...TOOLS.filter((tool) => CHAT_READ_TOOL_NAMES.has(tool.name)),
    ...CHAT_PLAN_TOOLS,
    ...(mayDraw ? [START_DESIGN_TOOL] : []),
    ...(repoLinked ? REPO_TOOLS : []),
    ...(libraryLinked ? LIBRARY_TOOLS : []),
  ]
}

/** The ask a tool call answers: the named one when the model passed a valid
 *  message_id, else the oldest claimed. */
function chatAskFor(runState: RunState, id: unknown): ChatMessage | undefined {
  const asks = runState.chatAsks ?? []
  return (typeof id === 'string' ? asks.find((m) => m.id === id) : undefined) ?? asks[0]
}

/** Every reference a plan names must point at a real frame inside the
 *  asker's library canvases — propose_plan may not invent references
 *  elsewhere, and a plan without a library may not carry any. */
async function planReferenceError(screens: ChatPlanScreen[], runState: RunState): Promise<string | undefined> {
  const refs = screens.flatMap((s) => (s.references ?? []).map((r) => ({ ...r, screen: s.name })))
  if (!refs.length) return undefined
  const libraryIds = new Set((runState.libraryCanvases ?? []).map((c) => c.id))
  for (const ref of refs) {
    if (!libraryIds.has(ref.canvasId)) {
      return `reference "${ref.label}" on "${ref.screen}" points at canvas ${ref.canvasId}, which is not in the asker's reference library — only frames find_references returned may be named`
    }
    /* frame metadata only: a library's html never needs to load for this */
    const canvas = store.getCanvas(ref.canvasId)
    const frame = canvas?.frames.find((f) => f.id === ref.frameId)
    if (!frame || frame.hidden || frame.demo) {
      return `reference "${ref.label}" on "${ref.screen}" names frame ${ref.frameId}, which does not exist on canvas ${ref.canvasId} — check it with find_references`
    }
    if (ref.itemId) {
      const items = getLibrary(ref.canvasId) ? await libraryItems(ref.canvasId) : []
      const item = items.find((i) => i.itemId === ref.itemId)
      if (!item) {
        return `reference "${ref.label}" on "${ref.screen}" names item ${ref.itemId}, which is not in library ${ref.canvasId} — use an item_id find_references returned`
      }
      if (item.frameId !== ref.frameId) {
        return `reference "${ref.label}" on "${ref.screen}" names item ${ref.itemId}, which lives in frame ${item.frameId}, not ${ref.frameId}`
      }
    }
  }
  return undefined
}

/** A plan or a question is in the thread, and the runs of that thread wait on
 *  it. */
function askedInChat(runState: RunState, threadId: string, ask: RunAsk) {
  ;(runState.chatPostedThreads ??= new Set()).add(threadId)
  ;(runState.askedInThreads ??= []).push({ about: threadId, ask })
  endChatTurn(runState)
}

/** The turn ends once every ask of the run draws, or has its plan or its
 *  question in its thread. */
function endChatTurn(runState: RunState) {
  const posted = runState.chatPostedThreads
  runState.chatDone = (runState.chatAsks ?? []).every((m) => m.design || posted?.has(chatThreadId(m)))
}

/** Take an ask on as design work: checked, kept with the ask, and drawn by
 *  the design loop once the chat turn ends. The text answers the tool call. */
async function startDesign(
  canvasId: string,
  runState: RunState,
  input: Record<string, unknown>,
): Promise<string | Error> {
  const open = (runState.chatAsks ?? []).filter((m) => !m.design)
  const ask = open.find((m) => m.id === input.message_id) ?? (open.length === 1 ? open[0] : undefined)
  if (!ask)
    return new Error(
      open.length
        ? `message_id required, one of: ${open.map((m) => `${m.id} (“${m.text.slice(0, 60)}”)`).join(', ')}`
        : 'the design is already started',
    )
  const refusal = drawRefusal(ask)
  if (refusal) return new Error(`${refusal} Answer in words.`)
  if (runState.chatPostedThreads?.has(chatThreadId(ask)))
    return new Error('you already asked or planned in that thread: the person answers first')
  const brief = typeof input.brief === 'string' ? input.brief.trim().slice(0, MAX_BRIEF_CHARS) : ''
  if (!brief) return new Error('brief required')
  const named = Array.isArray(input.frame_ids) ? input.frame_ids.map(String) : []
  const missing = named.filter((id) => store.getFrame(id)?.canvasId !== canvasId)
  if (missing.length) return new Error(`no such frame on this canvas: ${missing.join(', ')}`)
  const frameIds = [...new Set(named.length ? named : contextFrameIds(ask.context))].slice(0, MAX_CONTEXT_FRAMES)
  if (!(await chat.planAskDesign(ask.id, { brief, frameIds }))) return new Error('that ask was stopped meanwhile')
  endChatTurn(runState)
  return 'design started: your design run takes over from this brief. Your turn is done, say nothing more about it.'
}

/** The chat's tool dispatch: read tools go to the shared executor, the two
 *  plan tools write into chat, start_design hands the ask over, and every
 *  write tool — advertised or hallucinated — is refused. */
export async function execChatTool(
  block: Anthropic.ToolUseBlockParam,
  canvasId: string,
  actor: ReturnType<typeof actions.resolveActor>,
  runState: RunState,
): Promise<Anthropic.ToolResultBlockParam> {
  const input = block.input as Record<string, unknown>
  const fail = (msg: string): Anthropic.ToolResultBlockParam => ({
    type: 'tool_result',
    tool_use_id: block.id,
    content: msg,
    is_error: true,
  })
  const ok = (content: string): Anthropic.ToolResultBlockParam => ({
    type: 'tool_result',
    tool_use_id: block.id,
    content,
  })
  switch (block.name) {
    case 'propose_plan': {
      if (runState.planProposed) return fail('a plan was already posted in this run — one turn, one plan')
      const clean = cleanChatPlan(block.input)
      if (!clean) {
        return fail('propose_plan needs a summary and at least one screen with name, width, height and outline')
      }
      const refError = await planReferenceError(clean.screens, runState)
      if (refError) return fail(refError)
      const message = await postAgentChat(canvasId, actor, chatAskFor(runState, input.message_id), clean.summary, {
        ...clean,
        status: 'proposed',
      })
      if (!message) return fail('could not post to the chat')
      const root = chatThreadId(message)
      /* the new plan supersedes every still-open plan in the thread */
      await chat.reviseChatPlans(canvasId, root, message.id)
      runState.planProposed = true
      askedInChat(runState, root, {
        type: 'plan',
        payload: { summary: clean.summary, screens: clean.screens.map((s) => s.name), messageId: message.id },
      })
      return ok('plan posted to the chat — the humans review it now; your turn is done')
    }
    case 'ask_in_chat': {
      const question = String(input.question ?? '').trim()
      if (!question) return fail('question required')
      const message = await postAgentChat(canvasId, actor, chatAskFor(runState, input.message_id), question)
      if (!message) return fail('could not post to the chat')
      const ask = questionAsk(message.text, input)
      askedInChat(runState, chatThreadId(message), { ...ask, payload: { ...ask.payload, messageId: message.id } })
      return ok('question posted — a human answers in chat; your turn is done')
    }
    case 'start_design': {
      const started = await startDesign(canvasId, runState, input)
      return started instanceof Error ? fail(started.message) : ok(started)
    }
    case 'find_references': {
      const canvases = runState.libraryCanvases ?? []
      if (!canvases.length) {
        return fail('the asker has no reference library — they designate one in Settings → Agent')
      }
      const query = String(input.query ?? '').trim()
      if (!query) return fail('query required')
      const limit = Math.max(1, Math.min(Number(input.limit) || 30, 100))
      const hits: Record<string, unknown>[] = []
      let total = 0
      let frames = 0
      for (const lib of canvases) {
        /* a design library answers from its index: families, never its html */
        const index = getLibrary(lib.id) ? await indexFor(lib.id) : null
        if (index) {
          const r = searchIndex(index, query, { limit: Math.max(1, limit - hits.length) })
          total += r.total
          frames += r.hits.length
          for (const h of r.hits) {
            if (hits.length >= limit) break
            const frame = store.getFrame(h.item.frameId)
            hits.push({
              canvas_id: lib.id,
              canvas_name: lib.name,
              frame_id: h.item.frameId,
              frame_name: frame?.name ?? h.item.label,
              item_id: h.item.itemId,
              label: h.item.label,
              category: h.item.category,
              variant_count: h.variantCount,
              where: 'item',
              thumbnail: thumbUrl(h.item),
              url: itemUrl(lib.id, h.item.itemId),
            })
          }
          continue
        }
        const c = await store.load(lib.id)
        if (!c) continue
        const r = findInCanvas(c, query, { matchCase: input.match_case === true })
        total += r.total
        frames += r.frames
        for (const h of r.hits) {
          if (hits.length >= limit) break
          hits.push({
            canvas_id: c.id,
            canvas_name: c.name,
            frame_id: h.frameId,
            frame_name: h.frameName,
            page_name: h.pageName,
            where: h.where,
            snippet: `${h.before}[${h.text}]${h.after}`,
            thumbnail: `/i/${h.frameId}.jpg?preview`,
            url: `/c/${c.id}?frame=${h.frameId}`,
          })
        }
      }
      return ok(JSON.stringify({ query, total, frames, returned: hits.length, hits }))
    }
    default:
      if (runState.blockedWebsiteAccess) return fail(runState.blockedWebsiteAccess)
      /* repo_* stays reachable when the run carries a linked project —
         execTool itself refuses the call without a requester link */
      if (!CHAT_READ_TOOL_NAMES.has(block.name) && !REPO_TOOLS.some((tool) => tool.name === block.name)) {
        return fail(
          `${block.name} is not available in the chat turn, which only reads the canvas: call start_design to have the change drawn, or propose_plan for a plan an editor approves with Go design`,
        )
      }
      return execTool(block, canvasId, actor, runState)
  }
}

/** What a chat run reads first: the threads its asks live in and the frames
 *  they left, then the asks themselves, then what the canvas already holds. */
async function chatKickoff(asks: ChatMessage[], frameList: string, notes: readonly string[] = []): Promise<string> {
  const roots = [...new Set(asks.map(chatThreadId))]
  const threads = await Promise.all(
    roots.map((root) =>
      threadSections(asks[0]!.canvasId, root, roots.length > 1 ? `## Thread ${root}` : '## Chat so far'),
    ),
  )
  return [
    ...threads.flat(),
    `Pending asks — answer each one, naming its message_id when several are open:\n${asks.map(askLine).join('\n')}`,
    ...notes.filter(Boolean),
    ...(frameList ? [`Frames on the canvas right now:\n${frameList}`] : []),
  ].join('\n\n')
}

/** The chat loop's side of the canvas: asks answered in their threads. */
function chatSession(claim: ChatClaim, saved?: SavedSession): Session {
  const { canvasId, role, payer, picked, actor, asks } = claim
  const claimed = asks.map((m) => runLifecycle.chatRun(m))
  const askRunIds = claimed.map((run) => run.id)
  /* Rust gives the worker a copy of each ask. Stop changes the run, not
     that copy. A retry in a batch belongs to the next attempt. */
  const askStopped = (message: ChatMessage, index: number) => {
    const original = claimed[index]!
    const current = runs.getRun(original.id)
    return Boolean(message.failedAt) || current?.state === 'stopped' || current?.attempt !== original.attempt
  }
  /* every ask of the run was stopped (stopChatAsk): the run lets go of its
     model call and settles nothing */
  const { meter, trace, canceled, signal, stopped, save, release } = sessionBase(
    claim,
    'chat',
    askRunIds,
    () => asks.every(askStopped),
    saved,
  )
  if (!saved) for (const id of askRunIds) runs.setRunEffort(id, picked.effort)
  const canvas = store.getCanvas(canvasId)
  const runState: RunState = {
    ...(saved
      ? thawState(saved.state)
      : freshState({
          vision: picked.vision !== false,
          ...(picked.userId ? { payerId: picked.userId } : {}),
          ...requesterFields(asks.map((m) => m.fromUserId)),
          chatPostedThreads: new Set(),
        })),
    chatAsks: asks,
  }
  let turnsUsed = 0
  let closed = false

  /* once every ask has its ending, the turn is over whoever drives it */
  const gate = (tool: string) =>
    runState.chatDone && tool !== 'set_status' ? 'your turn is done — no more tool calls this run' : undefined

  /* a tool call as a step of each run, then the question or plan it put to
     the person, told to the runs of the thread it is in */
  const runTool = async (block: Anthropic.ToolUseBlockParam) => {
    const result = await trace.step(
      toolCall(block),
      () => runState.mutatedFrames,
      () => execChatTool(block, canvasId, actor, runState),
    )
    for (const { about, ask } of runState.askedInThreads?.splice(0) ?? []) {
      runLifecycle.agentAsked(
        askRunIds.filter((_, i) => !asks[i]!.design && chatThreadId(asks[i]!) === about),
        ask,
      )
    }
    return result
  }

  const close = (outcome?: AgentRunOutcome) => {
    if (closed) return
    closed = true
    release(outcome ?? (stopped() ? 'stopped' : 'failed'))
    if (stopped()) console.log(`[resident] chat run stopped canvas=${canvasId} agent=${role.name} turns=${turnsUsed}`)
  }

  return {
    id: meter.id,
    kind: 'chat',
    canvasId,
    actor,
    runIds: askRunIds,
    model: picked,
    metered: meter.model,
    signal,
    over: canceled,
    gate,
    runTool,
    ownerLost: () => false,

    attach: () => bindExecution(meter.id, askRunIds),

    async prepare() {
      console.log(
        `[resident] chat run start canvas=${canvasId} agent=${role.name} model=${picked.label}${picked.userId ? ` on=${picked.userId}` : ''} asks=${asks.length}`,
      )
      task.setAgentStatus(canvasId, actor, 'Reading the chat…')
      const repoUserId = payer || canvas?.ownerId
      const repoLink = repoUserId ? await linkFor(repoUserId, canvasId).catch(() => undefined) : undefined
      if (repoLink && repoUserId) runState.repoUserId = repoUserId
      /* the asker's reference library, resolved like their repo link: the run
         searches only these canvases, and a plan's references must point inside */
      const libraryCanvases = repoUserId ? await library.libraryFor(repoUserId, canvasId).catch(() => []) : []
      if (libraryCanvases.length) runState.libraryCanvases = libraryCanvases
      const visibleFrames = (canvas?.frames ?? []).filter((f) => !f.demo)
      const frameList = describeFrameList(visibleFrames, await imagesForFrames(visibleFrames.map((f) => f.id)), canvas)
      const items = asks.map((m, i) => ({ label: `the ask ${m.id}`, runId: askRunIds[i]! }))
      const contexts = [...asks.map((m) => m.context), ...(await answerContexts(askRunIds))]
      const attached = await attachedImages(contexts, picked)
      const kickoff = await chatKickoff(asks, frameList, [
        await answersNote(items),
        await resumeNotes(items),
        attached.note,
      ])
      /* the same context a card run plans under: the canvas's rules, its
       components and tokens to name for reuse, the linked project */
      const guidelineDocs = store.getGuidelines(canvasId)
      const guidelinesBlock = guidelineDocs.length
        ? [
            {
              text:
                `# Canvas design guidelines\nPlans on this canvas must respect these docs:\n\n` +
                guidelineDocs.map((d) => `## ${d.name}\n\n${d.markdown}`).join('\n\n'),
              cache: true,
            },
          ]
        : []
      const tokens = store.getTokens(canvasId)
      const tokensBlock = tokens.length
        ? [{ text: `# Design tokens\n${tokensBrief(tokens, store.getTokenThemes(canvasId))}` }]
        : []
      const componentDocs = canvas ? store.getComponents(canvasId) : []
      const componentsBlock =
        componentDocs.length && canvas
          ? [
              {
                text:
                  `# Components on this canvas\nName these in a plan's reuse list rather than redesigning them:\n\n` +
                  componentDocs
                    .map((def) => {
                      const entry = catalogEntry(canvas, def)
                      return `- ${entry.signature}${def.description ? ` — ${def.description}` : ''}`
                    })
                    .join('\n'),
              },
            ]
          : []
      const repoBlock = repoLink
        ? [
            {
              text:
                `# Linked local project\nThe asker linked the folder "${repoLink.name}" on their computer to ` +
                `this canvas — read it through the repo_* tools, never write or run anything in it. Before ` +
                `proposing a plan, investigate it: repo_list the tree, then repo_read what a plan needs — ` +
                `design tokens, theme or tailwind config, existing components, copy and locale files — and ` +
                `name the files the plan should reuse. Reads only work while the asker's desktop app is open; ` +
                `if a repo_* call says it is offline, say so plainly and plan without it.`,
            },
          ]
        : []
      const libraryBlock = libraryCanvases.length
        ? [
            {
              text:
                `# Reference library\nThe asker marked ${libraryCanvases
                  .map((c) => `"${c.name}" (${c.id})`)
                  .join(', ')} as their design library — approved screens and components to build from. ` +
                `Before propose_plan, search it with find_references ("otp", "pricing", a component id); ` +
                `each screen of the plan names the references it will reuse (canvas_id, frame_id, a label ` +
                `and why). The humans approve the references along with the plan, and Go design hands them ` +
                `to the design agent as the base to work from — prefer a library frame that fits over ` +
                `improvising one from nothing.` +
                (libraryCanvases.some((c) => getLibrary(c.id))
                  ? ` For a design library, name the item too (item_id from find_references).\n\n${designLibrariesBrief(libraryCanvases.map((c) => c.id))}`
                  : ''),
            },
          ]
        : []
      const skillsText = actions.skillsBrief(canvasId, kickoff)
      const system = [
        { text: `${CHAT_SYSTEM}\n\nYour role on this canvas is ${role.name}. ${role.brief}`, cache: true },
        ...guidelinesBlock,
        ...(skillsText ? [{ text: skillsText }] : []),
        ...tokensBlock,
        ...componentsBlock,
        ...repoBlock,
        ...libraryBlock,
      ]
      const mayDraw = asks.some((m) => !drawRefusal(m))
      const runTools = chatTools(!!repoLink, libraryCanvases.length > 0, mayDraw)
      return {
        kind: 'chat',
        canvasId,
        system,
        tools: runTools,
        prompt: withImages(kickoff, attached.blocks),
        maxTurns: CHAT_MAX_TURNS,
        maxTokens: 8_000,
      }
    },

    text: trace.onText,

    interrupted(attempt) {
      task.setAgentStatus(canvasId, actor, `Model connection interrupted — reconnecting (${attempt}/2)…`)
    },

    turn({ content, usage }) {
      turnsUsed++
      trace.turnEnded(content)
      trace.usage(usage)
      if (usage) meter.add(usage)
    },

    async call(block) {
      const refusal = gate(block.name) ?? runState.blockedWebsiteAccess
      const result = refusal ? skipped(block, refusal) : await runTool(block)
      return { result, ...(runState.chatDone ? { done: true } : {}) }
    },

    next: () => Promise.resolve(undefined),

    async settle({ end, turns, summary, error }) {
      const finished = end === 'finished'
      const refused = end === 'refused'
      const crashed = end === 'crashed'
      if (refused) task.setAgentStatus(canvasId, actor, 'Could not take that ask')
      if (error) task.setAgentStatus(canvasId, actor, 'Hit a snag — waiting for a retry')
      close(canceled() ? 'stopped' : finished ? 'done' : 'failed')
      if (canceled()) return
      console.log(
        `[resident] chat run end canvas=${canvasId} agent=${role.name} turns=${turns} finished=${finished} refused=${refused} crashed=${crashed} plan=${!!runState.planProposed}`,
      )
      const posted = runState.chatPostedThreads ?? new Set()
      const reason = refused
        ? `${role.name} could not take that ask. Retry when you are ready.`
        : crashed
          ? `${role.name} hit a snag before finishing. Retry when you are ready.`
          : `${role.name} ran out of turns before finishing. Retry when you are ready.`
      /* threads the agent already spoke in (a plan, a question) get no second
     message; the rest get the closing words, or why there are none */
      const closing = finished ? summary : reason
      for (const [i, m] of asks.entries()) {
        /* an ask stopped mid-run stays stopped */
        if (askStopped(m, i)) continue
        /* taken on as design work, however the turn ended after it: the same run
       goes on in the design loop */
        if (m.design) {
          await chat.handAskToDesign(m.id)
          continue
        }
        if (runLifecycle.openAskOf(askRunIds[i]!)) {
          /* its question or plan is in the thread, however the run ended after it */
          await chat.awaitChatAnswer(m.id)
          continue
        }
        const root = chatThreadId(m)
        if (closing && !posted.has(root)) {
          await postLastLine(canvasId, actor, m, closing, saved !== undefined)
          posted.add(root)
        }
        if (finished) {
          await chat.answerChatAsk(m.id)
          continue
        }
        runs.emit(askRunIds[i]!, { type: 'error', payload: { reason, retryable: true } })
        await chat.failChatAsk(m.id, reason)
      }
    },

    save: () => save(runState),

    close,
  }
}

/**
 * The chat half of the resident: end each ask on a reply, a question, a plan
 * card, or a design it hands to the design loop. Claims are the payer's open
 * asks routed to this agent — nothing else, so a chat run can never end up
 * holding a board card.
 */
async function runChat(
  canvasId: string,
  role: AgentRole,
  payer: string,
  picked: AgentModel,
  actor: Actor,
  stalled: Set<string>,
  key: string,
  /** runnerKey of the connection this run answers on — only asks sent to it */
  runnerFilter: string,
  runner: Runner,
): Promise<RunOutcome> {
  const asks = await takeLeasedAsks(canvasId, role.name, payer, runnerFilter, runner)
  /* With no free tier the server's key never pays — the asks still fail
     visibly with the fix, like claimed cards do. */
  if (!picked.userId && RESIDENT_TASK_LIMIT <= 0) {
    for (const m of asks) await failUnpaidAsk(m)
    stalled.add(key)
    return 'no-model'
  }
  if (asks.length === 0) {
    stalled.add(key)
    return 'no-model'
  }
  const outcome = await drive(chatSession({ canvasId, role, payer, picked, actor, asks }))
  return outcome === 'owner-down' ? 'owner-down' : 'ran'
}

export type CommentOutcome = { ok: true; summary: string } | { ok: false; reason: string }

/**
 * Close the comments a run was about, telling their threads what happened,
 * one message per thread: a finished run resolves each thread after posting
 * its closing summary as the reply (unless the agent already answered there
 * itself), a failed one leaves the reason in the thread and marks the
 * comment failed for a retry. A thread the agent is waiting on an answer in
 * is handed back to the person instead, open and unclaimed.
 */
export function settleComments(
  canvasId: string,
  comments: ElementComment[],
  actor: Actor,
  outcome: CommentOutcome,
  runState: Pick<RunState, 'repliedThreads' | 'awaitingThreads'>,
) {
  const words = (outcome.ok ? outcome.summary : outcome.reason).trim()
  const told = new Set<string>()
  for (const c of comments) {
    const rootId = c.parentId ?? c.id
    if (outcome.ok && runState.awaitingThreads.has(rootId)) {
      actions.handBackComment(c.id, actor.name)
      continue
    }
    const answered = outcome.ok && runState.repliedThreads.has(rootId)
    if (words && !answered && !told.has(rootId)) {
      told.add(rootId)
      const posted = replyInThread(canvasId, c.id, words, actor, runState)
      if (!posted.ok) console.warn(`[resident] could not reply in thread ${rootId}: ${posted.error}`)
    }
    if (outcome.ok)
      actions.resolveComment(c.id, actor.name, { user: { id: c.fromUserId ?? '', name: c.from }, agent: actor })
    else actions.failComment(c.id, outcome.reason)
  }
}

/** What the agent's panel entry currently says, or '' when nothing is open. */
function currentStatus(canvasId: string, actor: Actor): string {
  return actions.getTasks(canvasId).find((t) => t.agentName === actor.name && !t.endedAt && !t.queuedBy)?.status ?? ''
}

export const TOOLS: Anthropic.Tool[] = [
  residentTool('set_status'),
  residentTool('create_frame'),
  residentTool('find_in_canvas'),
  {
    name: 'inspect_frame',
    description:
      'Inspect the rendered page without relying on class names. Returns a compact semantic element outline, visible text, geometry, computed colors, typography, radii, shadows, and CSS variables. Use this before working with large frames and for cross-frame visual references.',
    input_schema: {
      type: 'object',
      properties: {
        frame_id: { type: 'string' },
        canvas_id: {
          type: 'string',
          description:
            'The canvas the frame lives on; omit for this canvas. Another canvas is readable only when the requester can open it — a plan card names its approved library references this way.',
        },
      },
      required: ['frame_id'],
    },
  },
  {
    name: 'get_frame_html',
    description:
      "Read a bounded portion of a frame's source HTML before a targeted edit. Use query to retrieve small snippets around matching text, or offset/limit to page through source. For full visual redesigns, prefer inspect_frame plus screenshots and replace the target with compact standalone HTML.",
    input_schema: {
      type: 'object',
      properties: {
        frame_id: { type: 'string' },
        canvas_id: {
          type: 'string',
          description:
            'The canvas the frame lives on; omit for this canvas. Another canvas is readable only when the requester can open it — a plan card names its approved library references this way.',
        },
        query: {
          type: 'string',
          description: 'Optional literal text to find in the HTML; returns bounded context around up to five matches',
        },
        offset: { type: 'number', description: 'Character offset for a bounded source read; defaults to 0' },
        limit: { type: 'number', description: 'Characters to return; defaults to 20000 and is capped at 30000' },
      },
      required: ['frame_id'],
    },
  },
  residentTool('edit_frame_html'),
  residentTool('set_frame_html'),
  {
    name: 'begin_frame_rewrite',
    description:
      'Start an atomic full-frame rewrite. This creates an empty server-side draft and does not change the live frame. Follow with one or more append_frame_rewrite calls, then commit_frame_rewrite. ' +
      COMPOSE_CHECK,
    input_schema: {
      type: 'object',
      properties: { frame_id: { type: 'string' } },
      required: ['frame_id'],
    },
  },
  {
    name: 'append_frame_rewrite',
    description:
      'Append one bounded chunk to an atomic frame rewrite draft. Keep each chunk under 12,000 characters. The live frame is unchanged until commit_frame_rewrite succeeds.',
    input_schema: {
      type: 'object',
      properties: {
        frame_id: { type: 'string' },
        chunk: { type: 'string', description: 'The next exact HTML chunk, under 12,000 characters' },
      },
      required: ['frame_id', 'chunk'],
    },
  },
  {
    name: 'commit_frame_rewrite',
    description:
      'Validate and atomically apply the accumulated rewrite draft to the live frame. Fails without changing the frame if the draft is empty or not a complete HTML document.',
    input_schema: {
      type: 'object',
      properties: { frame_id: { type: 'string' } },
      required: ['frame_id'],
    },
  },
  residentTool('search_images'),
  residentTool('generate_image'),
  residentTool('list_backgrounds'),
  residentTool('search_icons'),
  residentTool('search_logos'),
  residentTool('view_website'),
  residentTool('import_webpage'),
  residentTool('get_reference'),
  residentTool('search_inspiration'),
  residentTool('save_decision'),
  residentTool('reply_to_comment'),
  residentTool('resolve_comment'),
  residentTool('report_issue'),
  residentTool('share_feedback'),
  residentTool('set_guidelines'),
  residentTool('get_skill'),
  residentTool('set_skill'),
  residentTool('get_tokens'),
  residentTool('create_tokens'),
  residentTool('set_tokens'),
  residentTool('set_token_themes'),
  residentTool('update_frame'),
  residentTool('set_canvas_thumbnail'),
  residentTool('update_canvas'),
  residentTool('create_canvas_page'),
  residentTool('set_canvas_pages'),
  residentTool('get_prototype'),
  residentTool('set_prototype_start'),
  residentTool('export_layer'),
  {
    name: 'screenshot_frame',
    description:
      'Render a frame and SEE it as an image. Call this after every visual change to verify the feedback is actually addressed.',
    input_schema: {
      type: 'object',
      properties: {
        frame_id: { type: 'string' },
        canvas_id: {
          type: 'string',
          description:
            'The canvas the frame lives on; omit for this canvas. Another canvas is readable only when the requester can open it — a plan card names its approved library references this way.',
        },
      },
      required: ['frame_id'],
    },
  },
  residentTool('check_frame'),
  residentTool('lint_frame'),
  residentTool('get_composition'),
  residentTool('set_composition'),
  residentTool('animate_storyboard'),
  residentTool('get_direction'),
  residentTool('set_direction'),
  residentTool('list_motion_presets'),
  residentTool('apply_camera_preset'),
  residentTool('apply_transition'),
  residentTool('apply_text_animation'),
  residentTool('get_scene_snapshot'),
  residentTool('check_scene'),
  residentTool('critique_scene'),
  residentTool('list_motion_effects'),
  residentTool('add_effect'),
  residentTool('update_effect'),
  residentTool('remove_effect'),
  residentTool('set_effects'),
  residentTool('apply_look'),
  residentTool('list_looks'),
  residentTool('set_motion_blur'),
  residentTool('lint_motion'),
  residentTool('insert_clip'),
  residentTool('export_composition'),
  residentTool('render_composition'),
  residentTool('list_media'),
  residentTool('set_media'),
  residentTool('build_captions'),
  residentTool('duck_audio'),
  residentTool('suggest_cuts'),
  residentTool('list_video_models'),
  residentTool('generate_video'),
]

for (const tool of SPEECH_TOOLS) {
  TOOLS.push({
    name: tool.name,
    description: tool.description,
    input_schema: zodToJsonSchema(z.object(tool.shape)) as Anthropic.Tool['input_schema'],
  })
}

for (const tool of BLENDER_TOOLS) {
  TOOLS.push({
    name: tool.name,
    description: tool.description,
    input_schema: zodToJsonSchema(z.object(tool.shape)) as Anthropic.Tool['input_schema'],
  })
}

/* the same tools as MCP, minus the arguments a resident run already has */
for (const tool of COMPONENT_TOOLS) {
  TOOLS.push({
    name: tool.name,
    description: tool.description,
    input_schema: zodToJsonSchema(z.object(tool.shape)) as Anthropic.Tool['input_schema'],
  })
}
for (const tool of DESIGN_LIBRARY_TOOLS) {
  TOOLS.push({
    name: tool.name,
    description: tool.description,
    input_schema: zodToJsonSchema(z.object(tool.shape)) as Anthropic.Tool['input_schema'],
  })
}
TOOLS.push(residentTool('set_code_link'))
/* screenshot_component is the resident's preview of MCP's get_component_preview */
const SCREENSHOT_COMPONENT_SHAPE = { component: z.string().describe('Component name or id') }
TOOLS.push({
  name: 'screenshot_component',
  description:
    'Render a component in every combination of its enum props and see it. Look at it after creating or changing a component.',
  input_schema: zodToJsonSchema(z.object(SCREENSHOT_COMPONENT_SHAPE)) as Anthropic.Tool['input_schema'],
})

/**
 * What a call is checked against, by tool: the zod shape MCP registers the same tool with (the component and
 * design-library tools, and screenshot_component's own), keeping the parameters a shape does not list for the
 * handler. The speech and Blender tools check their shared shape in their own runners (runSpeechTool,
 * runBlenderTool); the tools with a hand-written JSON Schema have no zod shape and are not checked here.
 */
const CHECKED_PARAMETERS = new Map<string, z.AnyZodObject>(
  [
    ...COMPONENT_TOOLS,
    ...DESIGN_LIBRARY_TOOLS,
    { name: 'screenshot_component', shape: SCREENSHOT_COMPONENT_SHAPE },
  ].map((tool) => [tool.name, z.object(tool.shape).passthrough()]),
)

/**
 * A call's input checked against the parameters its model was shown, as an MCP call is before its handler runs:
 * refused with what is wrong, or handed on as the check parsed it. An optional parameter given as null counts as
 * not given, as the handlers read it before they were checked. Exported for tests.
 */
export function checkedInput(
  name: string,
  input: unknown,
): { ok: true; input: unknown } | { ok: false; error: string } {
  const parameters = CHECKED_PARAMETERS.get(name)
  if (!parameters) return { ok: true, input }
  const given: Record<string, unknown> = { ...(typeof input === 'object' && input !== null ? input : {}) }
  const shape: z.ZodRawShape = parameters.shape
  for (const [key, value] of Object.entries(given)) {
    const field = shape[key]
    if (value === null && field?.isOptional() && !field.isNullable()) delete given[key]
  }
  const checked = parameters.safeParse(given)
  if (checked.success) return { ok: true, input: checked.data }
  const issues = checked.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
  return { ok: false, error: `Invalid arguments for ${name}: ${issues.join('; ')}` }
}

/* Reads inside the requester's linked local project — offered only when the
   run's payer has a repo_links row on this canvas (runAgent appends them to
   the run's tool list; the desktop app answers through server/localRepo.ts).
   Read-only by construction: there is no repo_write. */
export const REPO_TOOLS: Anthropic.Tool[] = [
  {
    name: 'repo_list',
    description:
      'List a slice of the linked local project’s file tree — repo-relative paths with kind (file/dir) and size, bounded to one slice. Start here before designing, then repo_read the pieces that matter. Secret-looking files and heavy dirs (.git, node_modules) never appear.',
    input_schema: {
      type: 'object',
      properties: {
        subdir: { type: 'string', description: 'Start directory, relative to the project root; omit for the root' },
        depth: {
          type: 'number',
          description: `Directory levels to open below subdir, 0-${REPO_MAX_DEPTH} (default 4)`,
        },
      },
    },
  },
  {
    name: 'repo_read',
    description: `Read files from the linked local project — up to ${REPO_MAX_READ_FILES} repo-relative paths per call (e.g. "src/theme.ts", "package.json"), each capped at ${
      REPO_MAX_FILE_BYTES / 1024
    }KB. Batch the files you need in one call.`,
    input_schema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: `1-${REPO_MAX_READ_FILES} repo-relative file paths`,
        },
      },
      required: ['paths'],
    },
  },
  {
    name: 'repo_search',
    description:
      'Search the linked local project for a literal string (or a regular expression with regex: true), optionally narrowed by a *-glob like "*.tsx". Returns matching lines with repo-relative paths and line numbers.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: `Text or pattern, 1-${REPO_MAX_QUERY_CHARS} characters` },
        glob: { type: 'string', description: 'Optional file glob — "*.tsx" matches any file name, "src/*" a path' },
        regex: { type: 'boolean', description: 'Treat query as a Rust-regex pattern' },
        limit: { type: 'number', description: `Max matches, 1-${REPO_MAX_SEARCH_MATCHES} (default 50)` },
      },
      required: ['query'],
    },
  },
]

/** Drift-review runs (kind 'drift' cards, server/drift.ts): the gaps the
 *  agent posts onto a frame as severity-tagged comments, one call each. */
export const DRIFT_TOOLS: Anthropic.Tool[] = [
  {
    name: 'post_drift_finding',
    description:
      'Post one designed-vs-shipped gap as a comment on a frame, tagged with a severity. Call once per finding — spacing, color, typography, missing or changed text, imagery. Anchor it with x/y in frame coordinates when the gap has a place; post on the shipped capture frame when the gap is about what shipped.',
    input_schema: {
      type: 'object',
      properties: {
        frame_id: { type: 'string', description: 'The frame to pin the finding on' },
        severity: {
          type: 'string',
          enum: [...DRIFT_SEVERITIES],
          description: 'critical = broken or missing, major = visibly different, minor = polish',
        },
        text: { type: 'string', description: 'The gap in one or two sentences, specific enough to act on' },
        x: { type: 'number', description: 'Optional x in frame coordinates where the gap sits' },
        y: { type: 'number' },
      },
      required: ['frame_id', 'severity', 'text'],
    },
  },
]

/** How many findings one drift run may post — more buries the report. */
const MAX_DRIFT_FINDINGS = 20

function canReadCanvas(userId: string, canvasId: string): boolean {
  const other = store.getCanvas(canvasId)
  return !!other && roleAllows(canvasRole(userId, other), 'view')
}

/** The resident agents' tool names; tests hold them to the MCP server's (agentToolParity.test.ts). */
export const RESIDENT_TOOL_NAMES = TOOLS.map((tool) => tool.name)

/** The tools that spend or read something the requester owns — speech
 *  jobs, voices and the ElevenLabs key, Blender ops on their desktop.
 *  A run serving several people is not offered them. */
const REQUESTER_OWNED_TOOLS = new Set<string>([...SPEECH_TOOLS, ...BLENDER_TOOLS].map((tool) => tool.name))

/* tall frames (imported landing pages) are CROPPED to the top 4000px at full
   detail rather than downscaled to mush; width still scales down if it would
   breach the API's 8000px image limit */
/** How many characters of an image's description the kickoff quotes. */
const KICKOFF_IMAGE_CHARS = 300

/** The kickoff's frame list: one line per frame, and under it one line per
 *  image the frame shows with the description the describer wrote
 *  (shared/imageDescriptions.ts), so a pasted screenshot reads as what it
 *  is rather than as a 600-byte frame named after a file. */
export function describeFrameList(frames: Frame[], images: Map<string, FrameImage[]>, canvas?: Canvas): string {
  const lines = frames.map((f, index) => {
    const shown = images.get(f.id) ?? []
    const pasted = shown.length === 1 && isStandaloneImage(f.html) ? ' (pasted image)' : ''
    const head = `- Frame ${index + 1}: id=${f.id}, name="${f.name}"${pasted}, page=${canvas ? framePageId(canvas, f) : (f.pageId ?? '?')}, at (${Math.round(f.x)}, ${Math.round(f.y)}), ${Math.round(f.width)}x${Math.round(f.height)} (last edit: ${f.updatedBy}, ${f.html.length} bytes${f.html.length > LARGE_HTML_CHARS ? '; large document — avoid a full read for visual-reference work' : ''}); status=${JSON.stringify(actions.frameStatusView(f).status)}; approval=${JSON.stringify(f.approval ?? { status: 'draft' })}`
    const pictures = shown.map(
      (image) =>
        `    image ${image.src}: ${image.description ? image.description.slice(0, KICKOFF_IMAGE_CHARS) : '(description pending)'}`,
    )
    return [head, ...pictures].join('\n')
  })
  if (images.size > 0)
    lines.push(
      'Read the image descriptions above and call screenshot_frame on the relevant frames before designing. A frame marked (pasted image) is a reference someone put there for you: leave it as it is and deliver in a separate frame. A design that uses images is an ordinary frame.',
    )
  return lines.join('\n')
}

/** The frame a read tool may look at: on the run's own canvas as usual, or
 *  on another canvas the requester can open — the library references a plan
 *  card approved live elsewhere. Returns the frame, or the refusal line. */
async function readableFrame(
  frameId: unknown,
  canvasId: string,
  runState: RunState,
  canvasIdArg: unknown,
): Promise<Frame | string> {
  const target = typeof canvasIdArg === 'string' && canvasIdArg.trim() ? canvasIdArg.trim() : canvasId
  if (target !== canvasId && (!runState.payerId || !canReadCanvas(runState.payerId, target))) {
    return `canvas ${target} is not one the requester can read`
  }
  const canvas =
    target === canvasId
      ? (runState.owner?.canvas ?? store.getCanvas(canvasId))
      : runState.owner
        ? await readOwnerCanvas(target).catch(() => undefined)
        : await store.load(target)
  const frame = canvas?.frames.find((f) => f.id === frameId)
  if (!frame) {
    return target === canvasId ? 'frame not found on this canvas' : `frame ${frameId} not found on canvas ${target}`
  }
  return frame
}

/** Notes MCP adds to a shared tool's reply; a run gets its feedback in its kickoff instead. */
const RESIDENT_NOTES: ToolNotes = {
  feedback: () => {},
  feedbackNotice: () => {},
  status: () => {},
  guidelines: () => {},
  preview: (reply) => reply,
}

/** A shared tool's caller in a resident run: the run's canvas, its role, and its bookkeeping. */
function residentContext(canvasId: string, actor: Actor, runState: RunState): ToolContext {
  return {
    surface: 'resident',
    userId: runState.payerId,
    actor: () => actor,
    owner: runState.owner,
    canvas: (id) =>
      (id === canvasId && (runState.owner?.canvas ?? store.getCanvas(canvasId))) || failure('canvas not found'),
    frame: (id) => {
      const frame = runState.owner ? runState.owner.frame(id) : store.getFrame(id)
      return frame && frame.canvasId === canvasId ? frame : failure('frame not found on this canvas')
    },
    noCanvas: () => failure('canvas not found'),
    noFrame: () => failure('frame not found on this canvas'),
    arrive: () => {},
    allow: () => true,
    statusChanged: () => {},
    notes: RESIDENT_NOTES,
    run: {
      canvasId,
      payerId: runState.payerId,
      askerId: runState.askerId,
      vision: runState.vision,
      placement: runState.placement,
      frameChanged: (frameId) => {
        runState.mutatedFrames.add(frameId)
        runState.verifiedFrames.delete(frameId)
      },
      sourceFrame: (frameId, source) => {
        if (source) runState.sourceFrames.add(frameId)
        else runState.sourceFrames.delete(frameId)
      },
      verifyFrame: (frameId) => {
        runState.verificationFrames.add(frameId)
        runState.verifiedFrames.delete(frameId)
      },
      lintNote: (frameId, by) => lintNote(frameId, by, runState),
      lintResult: (frameId, lint) => void (runState.lintResults ??= new Map()).set(frameId, lint),
      tokenWrites: (count) => void (runState.tokenWrites += count),
      arrangeWrite: () => void (runState.arrangeWrites += 1),
      imagesGenerated: () => runState.imagesGenerated,
      imageGenerated: () => void runState.imagesGenerated++,
      threads: runState,
      canRead: (id) => !!runState.payerId && canReadCanvas(runState.payerId, id),
    },
  }
}

/** Runs one tool call of the resident's loop. Exported for tests. */
export async function execTool(
  given: Anthropic.ToolUseBlockParam,
  canvasId: string,
  actor: ReturnType<typeof actions.resolveActor>,
  runState: RunState,
): Promise<Anthropic.ToolResultBlockParam> {
  const checked = checkedInput(given.name, given.input)
  const block = checked.ok ? { ...given, input: checked.input } : given
  const input = block.input as { frame_id: string } & Record<string, string>
  const fail = (msg: string): Anthropic.ToolResultBlockParam => ({
    type: 'tool_result',
    tool_use_id: block.id,
    content: msg,
    is_error: true,
  })
  const ok = (content: Anthropic.ToolResultBlockParam['content']): Anthropic.ToolResultBlockParam => ({
    type: 'tool_result',
    tool_use_id: block.id,
    content,
  })
  if (!checked.ok) return fail(checked.error)

  try {
    /* people keep editing while the run works: each tool starts from the owner's current canvas */
    await runState.owner?.refresh()
    /* a tool of the shared registry: its own handler, checked against its own input */
    const tool = sharedTool(block.name)
    if (tool) {
      const parsed = residentInput(tool, block.input, canvasId)
      if (!parsed.ok) return fail(parsed.error)
      const outcome = await tool.handler(residentContext(canvasId, actor, runState), parsed.input)
      return isFailure(outcome) ? fail(outcome.error) : ok(residentContent(outcome.content))
    }
    switch (block.name) {
      case 'repo_list':
      case 'repo_read':
      case 'repo_search':
        return execRepoTool(block, canvasId, runState, fail, ok)
      case 'inspect_frame': {
        const f = await readableFrame(input.frame_id, canvasId, runState, input.canvas_id)
        if (typeof f === 'string') return fail(f)
        const inspection = await inspectFrame(f)
        return ok(
          JSON.stringify({
            ...inspection,
            ...actions.frameStatusView(f),
            approval: f.approval ?? null,
          }),
        )
      }
      case 'get_frame_html': {
        const f = await readableFrame(input.frame_id, canvasId, runState, input.canvas_id)
        if (typeof f === 'string') return fail(f)
        if (typeof f.html !== 'string') return fail('frame HTML is unavailable; retry after the frame reloads')
        const raw = block.input as { query?: string; offset?: number; limit?: number }
        const approval = `Approval: ${JSON.stringify(f.approval ?? { status: 'draft' })}`
        /* instances read as <doop-use>: a long way down from their full markup */
        const source = compactFrameHtml(f)
        const query = String(raw.query || '').trim()
        const limit = Math.max(1000, Math.min(Number(raw.limit) || 20_000, MAX_HTML_READ_CHARS))
        if (query) {
          const haystack = source.toLowerCase()
          const needle = query.toLowerCase()
          const matches: number[] = []
          let cursor = 0
          while (matches.length < 5) {
            const index = haystack.indexOf(needle, cursor)
            if (index < 0) break
            matches.push(index)
            cursor = index + Math.max(needle.length, 1)
          }
          if (matches.length === 0) return fail(`query not found in frame HTML: ${query}`)
          const perMatch = Math.max(1000, Math.floor(limit / matches.length))
          const snippets = matches.map((index, match) => {
            const start = Math.max(0, index - Math.floor(perMatch / 2))
            const end = Math.min(source.length, start + perMatch)
            return `--- match ${match + 1} at ${index}, chars ${start}-${end} ---\n${source.slice(start, end)}`
          })
          return ok(
            `Frame HTML: ${source.length} characters; ${matches.length} match(es) for "${query}".\n${approval}\n${snippets.join('\n')}`,
          )
        }
        const offset = Math.max(0, Math.min(Number(raw.offset) || 0, source.length))
        const end = Math.min(source.length, offset + limit)
        return ok(
          `Frame HTML: ${source.length} characters. Returning chars ${offset}-${end}.${end < source.length ? ` Continue with offset=${end}, or use query for a targeted snippet.` : ''}\n${approval}\n\n${source.slice(offset, end)}`,
        )
      }
      case 'begin_frame_rewrite': {
        const f = runState.owner ? runState.owner.frame(input.frame_id) : store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        runState.rewriteDrafts.set(input.frame_id, '')
        actions.agentOnFrame(canvasId, actor, f.id)
        return ok(
          `rewrite draft started for ${input.frame_id}; append chunks under ${MAX_REWRITE_CHUNK_CHARS} characters`,
        )
      }
      case 'append_frame_rewrite': {
        const f = runState.owner ? runState.owner.frame(input.frame_id) : store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        if (!runState.rewriteDrafts.has(input.frame_id)) return fail('no rewrite draft; call begin_frame_rewrite first')
        const raw = block.input as { chunk?: unknown }
        if (typeof raw.chunk !== 'string' || raw.chunk.length === 0) return fail('chunk must be a non-empty string')
        if (raw.chunk.length > MAX_REWRITE_CHUNK_CHARS) {
          return fail(`chunk is ${raw.chunk.length} characters; maximum is ${MAX_REWRITE_CHUNK_CHARS}`)
        }
        const draft = (runState.rewriteDrafts.get(input.frame_id) ?? '') + raw.chunk
        if (draft.length > MAX_REWRITE_CHARS) {
          return fail(`rewrite draft exceeds the ${MAX_REWRITE_CHARS}-character safety limit`)
        }
        runState.rewriteDrafts.set(input.frame_id, draft)
        return ok(`appended ${raw.chunk.length} characters; draft is now ${draft.length} characters`)
      }
      case 'commit_frame_rewrite': {
        const f = runState.owner ? runState.owner.frame(input.frame_id) : store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        const draft = runState.rewriteDrafts.get(input.frame_id)
        if (draft === undefined) return fail('no rewrite draft; call begin_frame_rewrite first')
        const html = completeHtml(draft)
        if (!html)
          return fail('rewrite draft is not a complete HTML document ending in </html>; append the missing content')
        if (runState.owner) await runState.owner.setFrameHtml(input.frame_id, html)
        else actions.updateFrame(input.frame_id, { html }, actor)
        runState.rewriteDrafts.delete(input.frame_id)
        runState.mutatedFrames.add(input.frame_id)
        runState.verifiedFrames.delete(input.frame_id)
        const lint = await lintNote(input.frame_id, actor, runState)
        const written = runState.owner ? runState.owner.frame(input.frame_id) : store.getFrame(input.frame_id)
        const reuse = written && !runState.owner ? componentWriteNotes(written, { review: true }) : []
        return ok(
          [`committed ${html.length} characters — the new design is revealing to viewers now${lint}`, ...reuse].join(
            '\n',
          ),
        )
      }
      case 'ask_question': {
        const text = String(input.question ?? '').trim()
        if (!text) return fail('question required')
        const open = runState.askable ?? []
        const job = typeof input.card_id === 'string' ? open.find((c) => c.id === input.card_id) : open[0]
        if (!job || (open.length > 1 && !input.card_id))
          return fail(
            open.length
              ? `card_id required, one of: ${open.map((c) => `${c.id} (${c.label})`).join(', ')}`
              : 'nothing is left to ask about',
          )
        runState.askable = open.filter((c) => c !== job)
        ;(runState.asked ??= []).push({ about: job.id, ask: questionAsk(text.slice(0, MAX_CHAT_TEXT_CHARS), input) })
        return ok(`question asked: the person answers, and you carry on from it. You are done with ${job.label}.`)
      }
      case 'post_drift_finding': {
        const raw = block.input as { frame_id?: unknown; severity?: unknown; text?: unknown; x?: unknown; y?: unknown }
        const frame = runState.owner
          ? runState.owner.frame(String(raw.frame_id ?? ''))
          : store.getFrame(String(raw.frame_id ?? ''))
        if (!frame || frame.canvasId !== canvasId) return fail('no such frame on this canvas')
        if ((runState.driftFindings ?? 0) >= MAX_DRIFT_FINDINGS)
          return fail(
            `enough findings already — ${MAX_DRIFT_FINDINGS} are up; summarize the rest in your final message`,
          )
        const severity = isDriftSeverity(raw.severity) ? raw.severity : 'minor'
        const text = String(raw.text ?? '').trim()
        if (!text) return fail('text must say what the gap is')
        const point = Number.isFinite(raw.x) && Number.isFinite(raw.y) ? { x: Number(raw.x), y: Number(raw.y) } : {}
        const comment = await actions.addElementComment(
          frame.id,
          { ...point, text: `[${severity}] ${text}` },
          actor.name,
          undefined,
          'agent',
        )
        if (!comment) return fail('the comment did not land — is the frame gone?')
        runState.driftFindings = (runState.driftFindings ?? 0) + 1
        return ok(`posted ${severity} finding ${comment.id} on frame ${frame.id}`)
      }
      case 'screenshot_frame': {
        const f = await readableFrame(input.frame_id, canvasId, runState, input.canvas_id)
        if (typeof f === 'string') return fail(f)
        /* a text-only model cannot see the render — skip the (paid, slow)
           screenshot entirely and point it at the textual surfaces, while
           keeping the verified-frames bookkeeping coherent */
        const blocks = runState.vision
          ? residentContent(await frameImageBlocks(f))
          : `Screenshot skipped: the selected model cannot view images. Frame "${f.name}" is ${f.width}×${f.height}px. Verify your work with get_frame_html and inspect_frame instead.`
        if (runState.mutatedFrames.has(input.frame_id) || runState.verificationFrames.has(input.frame_id)) {
          runState.verifiedFrames.add(input.frame_id)
        }
        return ok(blocks)
      }
      case 'list_speech_engines':
      case 'estimate_speech':
      case 'transcribe_clip':
      case 'generate_voiceover':
      case 'get_transcript':
      case 'list_voices': {
        const canvas = store.getCanvas(canvasId)
        if (!canvas) return fail('canvas not found')
        /* speech jobs belong to the person who asked, not the account that pays */
        {
          const gate = requesterGate(runState, 'speech')
          if (gate) return fail(gate)
        }
        try {
          return ok(JSON.stringify(await runSpeechTool(block.name, canvas, runState.askerId!, block.input)))
        } catch (error) {
          return fail(error instanceof Error ? error.message : 'speech tool failed')
        }
      }
      case 'blender_get_scene':
      case 'blender_get_object':
      case 'blender_set_material':
      case 'blender_add_light':
      case 'blender_render_frame':
      case 'get_blender_result': {
        const canvas = store.getCanvas(canvasId)
        if (!canvas) return fail('canvas not found')
        /* blender ops queue under the person who asked, not the paying account */
        {
          const gate = requesterGate(runState, 'blender')
          if (gate) return fail(gate)
        }
        try {
          return ok(JSON.stringify(await runBlenderTool(block.name, canvas, runState.askerId!, block.input)))
        } catch (error) {
          return fail(error instanceof Error ? error.message : 'blender tool failed')
        }
      }
      case 'screenshot_component': {
        const def = findComponent(canvasId, String(input.component ?? ''))
        if (!def) return fail(`no component "${String(input.component)}" on this canvas`)
        if (!runState.vision) return ok('Preview skipped: the selected model cannot view images.')
        const blocks = residentContent(await frameImageBlocks(previewFrame(canvasId, def)))
        /* its main shows nothing more than this does */
        if (def.mainFrameId && verificationFrameIds(runState).includes(def.mainFrameId))
          runState.verifiedFrames.add(def.mainFrameId)
        return ok(blocks)
      }
      default: {
        if (DESIGN_LIBRARY_TOOL_NAMES.includes(block.name)) {
          const canvas = store.getCanvas(canvasId)
          /* libraries are read as the person who asked, plus this canvas when it is one */
          const reader = runState.askerId ?? runState.payerId ?? canvas?.ownerId
          const outcome = await runLibraryTool(block.name, block.input as Record<string, unknown>, {
            userId: reader,
            actor,
            canvas,
            libraries: () => librariesOf(reader, canvas),
            canEdit: (id) => id === canvasId,
            canRead: (id) => id === canvasId || (!!reader && canReadCanvas(reader, id)),
          })
          if (!outcome.ok) return fail(outcome.error)
          /* an insert is a design write: the run's delivery check and its lint pass see it */
          const lintNotes: string[] = []
          for (const frameId of outcome.frames ?? []) {
            runState.mutatedFrames.add(frameId)
            runState.verifiedFrames.delete(frameId)
            lintNotes.push(await lintNote(frameId, actor, runState))
          }
          return ok(
            [JSON.stringify(outcome.data), ...(outcome.note ? [outcome.note] : []), ...lintNotes.filter(Boolean)].join(
              '\n',
            ),
          )
        }
        if (!COMPONENT_TOOL_NAMES.includes(block.name)) return fail(`unknown tool ${block.name}`)
        const canvas = store.getCanvas(canvasId)
        if (!canvas) return fail('canvas not found')
        const reader = runState.askerId ?? runState.payerId
        const outcome = runComponentTool(block.name, block.input as Record<string, unknown>, {
          canvas,
          actor,
          /* libraries are read as the person who asked: their canvases, and no one else's */
          canRead: (id) => id === canvasId || (!!reader && canReadCanvas(reader, id)),
          readableCanvases: () =>
            reader ? canvasesFor(reader).flatMap((meta) => store.getCanvas(meta.id) ?? []) : [canvas],
        })
        if (!outcome.ok) return fail(outcome.error)
        const { note, frames } = outcome.result
        let { data } = outcome.result
        if (block.name === 'get_component' && data && typeof data === 'object' && 'id' in data)
          data = { ...data, code_link: await componentCodeLink(canvasId, String((data as { id: unknown }).id)) }
        const notes = (frames ?? []).flatMap((frame) => {
          runState.mutatedFrames.add(frame.id)
          runState.verifiedFrames.delete(frame.id)
          return componentWriteNotes(frame)
        })
        const lintNotes: string[] = []
        for (const frame of frames ?? []) {
          lintNotes.push(await lintNote(frame.id, actor, runState))
        }
        return ok([JSON.stringify(data), ...(note ? [note] : []), ...notes, ...lintNotes.filter(Boolean)].join('\n'))
      }
    }
  } catch (e) {
    const blocked = websiteAccessErrorMessage(e, 'resident')
    if (blocked) runState.blockedWebsiteAccess = blocked
    return fail(blocked ?? (e instanceof Error ? e.message : 'tool failed'))
  }
}

/**
 * The repo_* tools: resolve the run requester's link, shape the args the
 * wire expects, and dispatch the read to the device holding the grant
 * (server/localRepo.ts). The link is re-read each call so an unlink lands
 * mid-run; an offline device or a missing grant answers as a normal tool
 * error, which is the design — the agent reports it and designs on.
 */
async function execRepoTool(
  block: Anthropic.ToolUseBlockParam,
  canvasId: string,
  runState: RunState,
  fail: (msg: string) => Anthropic.ToolResultBlockParam,
  ok: (content: Anthropic.ToolResultBlockParam['content']) => Anthropic.ToolResultBlockParam,
): Promise<Anthropic.ToolResultBlockParam> {
  const userId = runState.repoUserId
  if (!userId) return fail('No local project is linked for this run.')
  const link = await linkFor(userId, canvasId).catch(() => undefined)
  if (!link) return fail('The linked project was unlinked — there is nothing to read.')
  const raw = (block.input ?? {}) as Record<string, unknown>
  let op: 'list' | 'read' | 'search'
  let args: RepoRequest['args']
  if (block.name === 'repo_list') {
    op = 'list'
    const subdir = typeof raw.subdir === 'string' && raw.subdir ? raw.subdir : undefined
    const depth =
      typeof raw.depth === 'number' && Number.isFinite(raw.depth)
        ? Math.min(Math.max(0, Math.floor(raw.depth)), REPO_MAX_DEPTH)
        : undefined
    args = { ...(subdir ? { subdir } : {}), ...(depth !== undefined ? { depth } : {}) }
  } else if (block.name === 'repo_read') {
    op = 'read'
    const paths = raw.paths
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === 'string' && p.length > 0))
      return fail(`repo_read needs paths: a list of 1-${REPO_MAX_READ_FILES} repo-relative file paths`)
    if (paths.length > REPO_MAX_READ_FILES)
      return fail(`repo_read takes at most ${REPO_MAX_READ_FILES} paths per call — split the list`)
    args = { paths: paths as string[] }
  } else {
    op = 'search'
    const query = typeof raw.query === 'string' ? raw.query : ''
    if (!query || query.length > REPO_MAX_QUERY_CHARS)
      return fail(`repo_search needs query: 1-${REPO_MAX_QUERY_CHARS} characters`)
    args = {
      query,
      ...(typeof raw.glob === 'string' && raw.glob ? { glob: raw.glob } : {}),
      ...(raw.regex === true ? { regex: true } : {}),
      ...(typeof raw.limit === 'number' && Number.isFinite(raw.limit)
        ? { limit: Math.min(Math.max(1, Math.floor(raw.limit)), REPO_MAX_SEARCH_MATCHES) }
        : {}),
    }
  }
  const result = await repoToolCall(userId, link, op, args)
  if (!result.ok) return fail(result.error ?? 'The linked project is unavailable.')
  return ok(JSON.stringify(result.result ?? null))
}
