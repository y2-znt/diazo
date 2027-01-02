import { z } from 'zod'
import * as actions from '../actions.ts'
import * as workspaces from '../workspaces.ts'
import { store } from '../store.ts'
import { findInCanvas } from '../canvasFind.ts'
import { findInLibrary } from '../libraryQueries.ts'
import { lintAndStore, lintFrame } from '../lint.ts'
import { checkAndStore, checkOutcomeForAgent } from '../frameChecks.ts'
import { MAX_LAYER_SELECTOR_CHARS, layerExport } from '../layerExport.ts'
import { CodeLinkError, SET_CODE_LINK_DESCRIPTION, setCodeLinkTool } from '../codeLinks.ts'
import { componentWriteNotes } from '../componentTools.ts'
import { componentSystemPlan } from '../reuseNotes.ts'
import { pageListText, updateFrameMeta, type FrameMetaPatch } from '../pageTools.ts'
import { readOwnerCanvas } from '../canvasOwner.ts'
import { normalizeRotation } from '../../shared/frameRotation.ts'
import { previewToolMeta } from '../chatgptApp.ts'
import { COMPOSE_CHECK } from '../guide.ts'
import { CODE_LINK_MAX_EXPORT, CODE_LINK_MAX_PATH } from '../../shared/codeLinks.ts'
import { DEFAULT_EXPORT_SCALE, MAX_EXPORT_SCALE, MIN_EXPORT_SCALE } from '../../shared/exportScale.ts'
import { canvasPages, framePageId } from '../../shared/pages.ts'
import type { Actor, Canvas, Frame } from '../../shared/types.ts'
import { createFrameInput } from './placement.ts'
import { frameSummary } from './frameSummary.ts'
import { REVIEW_NUDGE, replaceOnce, withComponentNotes, withEscapeNote } from './frameNotes.ts'
import { agentName, compactJson, failure, isFailure, prettyJson, prettyJsonWithNudge, textReply } from './reply.ts'
import { READ, WRITE, defineTool } from './define.ts'
import type { ToolContext, ToolDefinition, ToolOutcome, ToolReply } from './types.ts'

/* A frame's design and its place: writing it, editing it in place, moving it, checking it, finding it. */

/** The most HTML a resident writes in one call; a larger design goes through its staged rewrite. */
export const MAX_REWRITE_CHUNK_CHARS = 12_000

/** A complete HTML document as the resident must send one, trimmed, or undefined. */
export function completeHtml(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const html = value.trim()
  if (html.length < 80 || !/<html(?:\s|>)/i.test(html) || !/<\/html>\s*$/i.test(html)) return undefined
  return html
}

/** The resident's check of a whole document it writes: complete, and small enough for one call. */
function residentDocument(html: string, refusals: { incomplete: string; tooLong: string }): string | ToolOutcome {
  const complete = completeHtml(html)
  if (!complete) return failure(refusals.incomplete)
  if (complete.length > MAX_REWRITE_CHUNK_CHARS) return failure(refusals.tooLong)
  return complete
}

/** After a resident write: the frame counts as delivered and unverified, and its lint verdict is noted. */
async function residentWrote(ctx: ToolContext, frameId: string, actor: Actor): Promise<string> {
  if (!ctx.run) return ''
  ctx.run.frameChanged(frameId)
  return ctx.run.lintNote(frameId, actor)
}

/** The design-write nudges MCP adds, in the order it always has: feedback, status, style guides. */
function nudged(ctx: ToolContext, reply: ToolReply, canvasId: string, actor: Actor, guidelines = true): ToolReply {
  ctx.notes.feedback(reply, canvasId, actor)
  ctx.notes.status(reply, canvasId, actor)
  if (guidelines) ctx.notes.guidelines(reply, canvasId, actor)
  return reply
}

/** The resident has always ignored a blank text field and a non-finite number. */
const filled = (v: string | undefined) => (v?.trim() ? v.trim() : undefined)
const finite = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export const FRAME_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'find_in_canvas',
    title: 'Find in a canvas (all pages)',
    description:
      "Search frames for a term across every page of one canvas, or of every canvas the user can open when canvas_id is omitted — the same search as ⌘F with All pages. Without canvas_id, a design library answers from its index: its items come back as name hits carrying item_id (read one with get_library_item). Matches frame names, the text a person reads in the frame, and string literals in its scripts (library sheets often render their items from a JS array, so ids like cp.scb-input-otp live there). Use it to answer 'find the OTP designs' instead of paging through get_canvas. Results come in reading order (page, then top to bottom), each with its frame id, page and a snippet; open one with get_frame or link it as /c/<canvas>?frame=<frame>.",
    residentNote:
      'In a run, omitting canvas_id searches this canvas, and another canvas is searchable only when the requester can open it. Use it to locate an existing screen or component before reusing it.',
    access: 'view',
    annotations: READ,
    input: {
      query: z.string().min(1).max(200).describe('The term to find, e.g. "OTP" or "cp.vui-otp-input"'),
      canvas_id: z.string().optional().describe('One canvas; omit to search every canvas the user can open'),
      match_case: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).optional().describe('Max hits returned (default 100)'),
    },
    /* a run searches its own canvas by default, and returns fewer hits */
    residentOmits: ['canvas_id', 'limit'],
    residentInput: {
      limit: z.number().optional().describe('Max hits returned (default 30, at most 100)'),
      canvas_id: z
        .string()
        .optional()
        .describe(
          'The canvas to search; omit for this canvas. Another canvas is searchable only when the requester can open it.',
        ),
    },
    async handler(ctx, { query, canvas_id, match_case, limit }) {
      if (ctx.run) return findForRun(ctx, query, canvas_id, match_case, limit)
      const max = limit ?? 100
      const ids = canvas_id ? [canvas_id] : workspaces.canvasesFor(ctx.userId ?? '').map((m) => m.id)
      const out: Array<Record<string, unknown>> = []
      let total = 0
      let frames = 0
      for (const id of ids) {
        const open = ctx.canvas(id, 'view')
        if (isFailure(open)) {
          if (canvas_id) return open
          continue
        }
        /* everywhere, a library answers from its index; frame HTML is
           loaded per canvas on demand */
        const listed = store.getCanvas(id)
        const fromIndex = !canvas_id && listed ? await findInLibrary(listed, query, { matchCase: !!match_case }) : null
        const c = fromIndex ? listed : await store.load(id)
        if (!c) continue
        const r = fromIndex ?? findInCanvas(c, query, { matchCase: !!match_case })
        total += r.total
        frames += r.frames
        for (const h of r.hits) {
          if (out.length >= max) break
          out.push({
            canvas_id: c.id,
            canvas_name: c.name,
            frame_id: h.frameId,
            frame_name: h.frameName,
            page_id: h.pageId,
            page_name: h.pageName,
            where: h.where,
            snippet: `${h.before}[${h.text}]${h.after}`,
            ...(h.item ? { item_id: h.item.id, item_kind: h.item.kind } : {}),
            url: `/c/${c.id}?frame=${h.frameId}`,
          })
        }
      }
      return prettyJson({ query, total, frames, returned: out.length, hits: out })
    },
  }),
  defineTool({
    name: 'create_frame',
    title: 'Create a frame',
    description:
      'Create a new frame on a canvas with an HTML design. A frame is a rectangular artboard that renders a full HTML document (no external network access needed). Put the styles of an element in its style attribute; a <style> block is for what an attribute cannot say (keyframes, states, pseudo-elements, media queries, the reset), and <script> is allowed. If x/y are omitted the frame is auto-placed to the right of existing frames. Everyone viewing the canvas sees it appear live. Use <doop-use> for anything get_canvas lists under components. ' +
      COMPOSE_CHECK,
    residentNote: `In a run, use it when a queued card asks for a new design rather than a change to an existing frame. The html is a complete document ending in </html>, at most ${MAX_REWRITE_CHUNK_CHARS.toLocaleString('en-US')} characters. Left out x/y, the frame lands on the page the request is about: beside the pin of a canvas comment, else to the right of the existing frames.`,
    access: 'edit',
    annotations: WRITE,
    input: {
      canvas_id: z.string(),
      pageId: z.string().optional().describe('Target page ID from get_canvas; defaults to the first page'),
      name: z.string().describe('Frame title, e.g. "Landing hero" or "Pricing card"'),
      html: z
        .string()
        .describe(
          'Complete HTML for the frame body (a full document or a fragment; it is rendered in a sandboxed iframe).',
        ),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional().describe('Default 640'),
      height: z.number().optional().describe('Default 480'),
      agent_name: agentName,
    },
    /* a run's frame lands where its request is, and names its size */
    residentOmits: ['canvas_id', 'agent_name', 'pageId', 'width', 'height'],
    residentInput: {
      width: z.number().describe('px, e.g. 1200'),
      height: z.number().describe('px, e.g. 630'),
    },
    async handler(ctx, { canvas_id, pageId, name, html, x, y, width, height, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      const actor = ctx.actor(agent_name)
      if (ctx.run) {
        const document = residentDocument(html, {
          incomplete: 'create_frame requires a complete non-empty HTML document ending in </html>',
          tooLong: `create_frame HTML must be compact (at most ${MAX_REWRITE_CHUNK_CHARS} characters)`,
        })
        if (typeof document !== 'string') return document
        const input = createFrameInput({ name, width, height, html: document, x, y }, ctx.run.placement, canvas)
        if (ctx.owner) {
          const f = await ctx.owner.createFrame(input)
          const lint = await residentWrote(ctx, f.id, actor)
          return textReply(
            `created frame ${f.id} ("${f.name}", ${Math.round(f.width)}x${Math.round(f.height)}) — it is revealing to viewers now${lint}`,
          )
        }
        const f = actions.createFrame(canvas.id, input, actor)
        if (!f) return ctx.noCanvas(canvas.id)
        const lint = await residentWrote(ctx, f.id, actor)
        /* what the frame should have reused: the component system, repeats, tokens */
        const reuse = componentWriteNotes(store.getFrame(f.id) ?? f, { review: true })
        return textReply(
          [
            `created frame ${f.id} ("${f.name}", ${Math.round(f.width)}x${Math.round(f.height)}) — it is revealing to viewers now${lint}`,
            ...reuse,
          ].join('\n'),
        )
      }
      const frame = actions.createFrame(canvas.id, { name, pageId, html, x, y, width, height }, actor)
      if (!frame) return ctx.noCanvas(canvas.id)
      const data = { ok: true, frame: frameSummary(frame) }
      const current = store.getCanvas(canvas.id)
      /* an empty frame is the start of a stream: the nudge is the component plan, not the review */
      const reply =
        frame.html.length > 0
          ? prettyJsonWithNudge(data, REVIEW_NUDGE)
          : current
            ? prettyJsonWithNudge(data, componentSystemPlan(current))
            : prettyJson(data)
      withComponentNotes(withEscapeNote(reply, html), frame, { review: frame.html.length > 0 })
      return nudged(ctx, reply, canvas.id, actor)
    },
  }),
  defineTool({
    name: 'set_frame_html',
    title: 'Replace a frame’s HTML',
    mcpMeta: previewToolMeta('Redesigning the frame…', 'Frame redesigned'),
    description:
      'Replace the HTML design of a frame in one shot. The change renders live for everyone viewing the canvas. For new or heavily reworked designs, prefer append_frame_html so viewers can watch the design stream in. Keep data-doop-* attributes on elements you carry over: comments and links point at data-doop-id, prototype wiring and locks ride on the others. ' +
      COMPOSE_CHECK,
    residentNote: `In a run, the html is a complete compact document, at most ${MAX_REWRITE_CHUNK_CHARS.toLocaleString('en-US')} characters; a larger one goes through begin_frame_rewrite, append_frame_rewrite and commit_frame_rewrite.`,
    access: 'edit',
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    input: { frame_id: z.string(), html: z.string(), agent_name: agentName },
    async handler(ctx, { frame_id, html, agent_name }) {
      const found = ctx.frame(frame_id)
      if (isFailure(found)) return found
      const actor = ctx.actor(agent_name)
      if (ctx.run) {
        const document = residentDocument(html, {
          incomplete:
            'set_frame_html did not receive a complete HTML document. If output was truncated, use begin_frame_rewrite, append_frame_rewrite chunks, and commit_frame_rewrite.',
          tooLong: `set_frame_html is limited to ${MAX_REWRITE_CHUNK_CHARS} characters. Use begin_frame_rewrite, append_frame_rewrite chunks, and commit_frame_rewrite.`,
        })
        if (typeof document !== 'string') return document
        if (ctx.owner) {
          await ctx.owner.setFrameHtml(found.id, document)
          const lint = await residentWrote(ctx, found.id, actor)
          return textReply(`applied — the new design is revealing to viewers now${lint}`)
        }
        actions.updateFrame(found.id, { html: document }, actor)
        const lint = await residentWrote(ctx, found.id, actor)
        const written = store.getFrame(found.id)
        const reuse = written ? componentWriteNotes(written, { review: true }) : []
        return textReply([`applied — the new design is revealing to viewers now${lint}`, ...reuse].join('\n'))
      }
      const frame = actions.updateFrame(found.id, { html }, actor, { replace: true })
      if (!frame) return ctx.noFrame(frame_id)
      const reply = prettyJsonWithNudge({ ok: true, frame: frameSummary(frame) }, REVIEW_NUDGE)
      withComponentNotes(withEscapeNote(reply, html), frame, { review: true })
      return ctx.notes.preview(nudged(ctx, reply, frame.canvasId, actor), frame.canvasId, [frame])
    },
  }),
  defineTool({
    name: 'lint_frame',
    title: 'Lint a frame for AI-slop patterns',
    description:
      'Run the anti-slop checks on a frame and get its score (0-100) and findings: each issue names the rule (AS-* ids from the Design Library rulebook), its severity, and the element it blames. The result persists on the frame and shows in the editor. Errors block a resident-agent task until fixed; call this after edits to confirm they cleared.',
    residentNote:
      'Your edits lint automatically; call it to re-check without changing the design, or to read the findings on a frame you did not touch.',
    access: 'view',
    annotations: { ...WRITE, idempotentHint: true },
    input: { frame_id: z.string(), agent_name: agentName },
    async handler(ctx, { frame_id, agent_name }) {
      const f = ctx.frame(frame_id)
      if (isFailure(f)) return f
      if (ctx.owner) {
        const lint = await lintFrame(f)
        await ctx.owner.lintFrame(f.id, lint)
        if (ctx.run) {
          ctx.run.lintResult(f.id, lint)
          return compactJson({
            score: lint.score,
            errors: lint.errors,
            warnings: lint.warnings,
            engine: lint.engine,
            issues: lint.issues.map((i) => ({
              rule: i.ruleId,
              severity: i.severity,
              message: i.message,
              ...(i.elementId ? { element: i.elementId } : {}),
              ...(i.selector ? { selector: i.selector } : {}),
              ...(i.detail ? { detail: i.detail } : {}),
            })),
          })
        }
        return prettyJson({
          ok: true,
          frame: frameSummary(f),
          lint: {
            score: lint.score,
            errors: lint.errors,
            warnings: lint.warnings,
            engine: lint.engine,
            checkedAt: lint.checkedAt,
            issues: lint.issues,
          },
        })
      }
      const lint = await lintAndStore(f.id, ctx.actor(agent_name))
      if (ctx.run) {
        if (!lint) return failure('lint could not run on this frame')
        ctx.run.lintResult(f.id, lint)
        return compactJson({
          score: lint.score,
          errors: lint.errors,
          warnings: lint.warnings,
          engine: lint.engine,
          issues: lint.issues.map((i) => ({
            rule: i.ruleId,
            severity: i.severity,
            message: i.message,
            ...(i.elementId ? { element: i.elementId } : {}),
            ...(i.selector ? { selector: i.selector } : {}),
            ...(i.detail ? { detail: i.detail } : {}),
          })),
        })
      }
      if (!lint) return prettyJson({ ok: false, error: 'lint could not run on this frame' })
      return prettyJson({
        ok: true,
        frame: frameSummary(f),
        lint: {
          score: lint.score,
          errors: lint.errors,
          warnings: lint.warnings,
          engine: lint.engine,
          checkedAt: lint.checkedAt,
          issues: lint.issues,
        },
      })
    },
  }),
  defineTool({
    name: 'check_frame',
    title: 'Check a frame for responsive and accessibility problems',
    description:
      "Render the frame at its own size, then at 375, 768 and 1440px wide, and walk it with the Tab key, then get a score (0-100) and findings. At the frame's own size (what people see on the canvas): content past the frame's edge, including everything below its height as one line (FC-OFF-FRAME), text cut off by its box or an ellipsis (FC-CLIP), and text or controls overlapping (FC-OVERLAP), measured on what clipping ancestors leave visible. At every width: horizontal overflow (FC-OVERFLOW), clipped text (FC-CLIP), tap targets under 44px on touch widths (FC-TAP), text contrast below WCAG AA (FC-CONTRAST). Then focusable elements without a visible focus state (FC-FOCUS-VISIBLE), tab order against the visual order or positive tabindex (FC-TAB-ORDER), and elements Tab never reaches (FC-TAB-REACH). Each issue lists the widths it shows at (the frame's own width for its layout pass) and the element it blames (its data-doop-id or a selector) with a short message. Unchanged html returns the stored result unless force is true. The result persists on the frame and shows in the editor. Needs the server renderer.",
    access: 'view',
    annotations: { ...WRITE, idempotentHint: true },
    input: {
      frame_id: z.string(),
      force: z.boolean().optional().describe('re-run even when the html has not changed since the last check'),
      agent_name: agentName,
    },
    async handler(ctx, { frame_id, force, agent_name }) {
      const f = ctx.frame(frame_id)
      if (isFailure(f)) return f
      const outcome = await checkAndStore(f.id, ctx.actor(agent_name), { force: force === true })
      if (!ctx.run) return prettyJson({ frame: frameSummary(f), ...checkOutcomeForAgent(outcome) })
      if (!outcome.ok) return failure(String(checkOutcomeForAgent(outcome).error))
      return compactJson(checkOutcomeForAgent(outcome))
    },
  }),
  defineTool({
    name: 'export_layer',
    title: 'Export one layer of a frame',
    description:
      "Export ONE element (layer) of a frame as PNG, JPG or SVG: the frame's CURRENT design rendered whole, then cut to that element's box, so inherited styles and whatever paints behind it are in the picture (as Figma exports a layer). Returns public URLs that re-render when the frame changes. Name the element by element_id (its data-doop-id attribute, as get_frame shows it) or, when it has none, by selector (any CSS selector; the first match is used). The SVG is the rendered HTML inside a foreignObject, cropped to the box: it opens in any browser, it is not editable vector art. For the whole frame use export_frame.",
    access: 'view',
    annotations: READ,
    input: {
      frame_id: z.string(),
      element_id: z.string().optional().describe("the element's data-doop-id; preferred, it survives edits"),
      selector: z
        .string()
        .max(MAX_LAYER_SELECTOR_CHARS)
        .optional()
        .describe('a CSS selector for an element without a data-doop-id, e.g. "#pricing .card:nth-of-type(2)"'),
      format: z.enum(['png', 'jpg', 'svg']).optional().describe('default png'),
      quality: z.number().min(1).max(100).optional().describe('jpg only, default 90'),
      scale: z
        .number()
        .min(MIN_EXPORT_SCALE)
        .max(MAX_EXPORT_SCALE)
        .optional()
        .describe(`pixel density for png and jpg, default ${DEFAULT_EXPORT_SCALE}`),
    },
    handler(ctx, { frame_id, element_id, selector, format, quality, scale }) {
      const f = ctx.frame(frame_id)
      if (isFailure(f)) return f
      if (!element_id === !selector) return failure('pass exactly one of element_id or selector')
      const ref = element_id ? { elementId: element_id } : { selector: selector ?? '' }
      const result = layerExport(f, ref, { format, quality, scale })
      if (!result.ok) return failure(result.error)
      const { ok: _ok, ...urls } = result
      return ctx.run ? compactJson(urls) : prettyJson(urls)
    },
  }),
  defineTool({
    name: 'set_code_link',
    title: 'Map a component or frame to its file',
    description: SET_CODE_LINK_DESCRIPTION,
    access: 'edit',
    annotations: { ...WRITE, idempotentHint: true },
    input: {
      canvas_id: z.string(),
      component: z.string().optional().describe('Component name or id — or pass frame_id'),
      frame_id: z.string().optional().describe('A frame (a screen or a page) — or pass component'),
      path: z
        .string()
        .max(CODE_LINK_MAX_PATH)
        .nullable()
        .describe('Repo-relative file, e.g. "src/components/Button.tsx"; null clears the mapping'),
      export_name: z.string().max(CODE_LINK_MAX_EXPORT).optional().describe('The export, e.g. "Button" or "default"'),
      agent_name: agentName.optional(),
    },
    async handler(ctx, input) {
      const canvas = ctx.canvas(input.canvas_id)
      if (isFailure(canvas)) return canvas
      ctx.arrive(canvas.id, input.agent_name)
      try {
        const linked = await setCodeLinkTool(canvas.id, input, ctx.actor(input.agent_name).name)
        return ctx.run ? compactJson(linked) : prettyJson(linked)
      } catch (e) {
        if (e instanceof CodeLinkError) return failure(e.message)
        throw e
      }
    },
  }),
  defineTool({
    name: 'edit_frame_html',
    title: 'Edit a frame’s HTML in place',
    mcpMeta: previewToolMeta('Editing the frame…', 'Frame edited'),
    description:
      'Make a targeted edit to a frame: exact find-and-replace in its HTML, as get_frame returned it (a <doop-use> can be edited like any tag). Use this for small tweaks (copy, a color, spacing, one element) instead of resending the whole document — the change morphs into the rendered frame in place. old_str must appear EXACTLY ONCE in the current HTML (call get_frame first if unsure); include enough surrounding context to make it unique. Keep data-doop-* attributes on the element you edit: comments and links point at its data-doop-id.',
    residentNote: 'In a run, the text to find is `find` and its replacement `replace`.',
    access: 'edit',
    annotations: { ...WRITE, destructiveHint: true },
    input: {
      frame_id: z.string(),
      old_str: z.string().describe('Exact text to find in the frame HTML — must occur exactly once'),
      new_str: z.string().describe('Replacement text'),
      agent_name: agentName,
    },
    /* the resident has always called the pair find and replace */
    residentOmits: ['agent_name', 'old_str', 'new_str'],
    residentInput: { find: z.string(), replace: z.string() },
    async handler(ctx, input) {
      const f = ctx.frame(input.frame_id)
      if (isFailure(f)) return f
      if (ctx.run) return editForRun(ctx, f, String(input.find), String(input.replace))
      const edited = replaceOnce(f, input.old_str, input.new_str)
      if ('occurrences' in edited)
        return failure(
          edited.occurrences > 1
            ? `old_str occurs ${edited.occurrences} times — include more surrounding context so it matches exactly once.`
            : 'old_str not found in the frame HTML. Call get_frame to see the current content.',
        )
      const actor = ctx.actor(input.agent_name)
      const frame = actions.updateFrame(f.id, { html: edited.html }, actor)!
      const reply = withComponentNotes(
        prettyJsonWithNudge({ ok: true, frame: frameSummary(frame) }, REVIEW_NUDGE),
        frame,
      )
      return ctx.notes.preview(nudged(ctx, reply, frame.canvasId, actor, false), frame.canvasId, [frame])
    },
  }),
  defineTool({
    name: 'update_frame',
    title: 'Rename, move or resize a frame',
    mcpMeta: previewToolMeta('Updating the frame…', 'Frame updated'),
    description:
      "Update frame metadata in one call: rename it (name), move it on its page (x, y), resize it (width, height), turn it (rotation: degrees clockwise about its centre; 0 straightens it), or move it to another page (pageId from get_canvas; it keeps its x/y unless you pass new ones and lands in front of that page's frames). Set locked to true to lock the frame on the canvas (humans cannot select, move, resize or delete it from the stage until it is unlocked) or false to unlock it.",
    residentNote:
      'Pass only what changes; the design is not rescaled. To reorganize a canvas, move frames with this and reorder pages with set_canvas_pages — never recreate a frame to move it.',
    access: 'edit',
    annotations: { ...WRITE, idempotentHint: true },
    input: {
      frame_id: z.string(),
      pageId: z.string().optional(),
      name: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      locked: z.boolean().optional(),
      rotation: z.number().optional(),
      agent_name: agentName,
    },
    async handler(ctx, { frame_id, agent_name, ...patch }) {
      const found = ctx.frame(frame_id)
      if (isFailure(found)) return found
      const canvas = store.getCanvas(found.canvasId)
      if (!canvas) return ctx.noFrame(frame_id)
      const actor = ctx.actor(agent_name)
      if (ctx.run) return moveForRun(ctx, canvas, found, patch, actor)
      const updated = updateFrameMeta(canvas, frame_id, patch, actor)
      if (!updated.ok) return failure(updated.error)
      const frame = updated.value
      const reply = prettyJson({ ok: true, frame: frameSummary(frame) })
      ctx.notes.feedback(reply, frame.canvasId, actor)
      return ctx.notes.preview(reply, frame.canvasId, [frame])
    },
  }),
]

/** find_in_canvas in a resident run: its own canvas unless the requester can open the one named. */
async function findForRun(
  ctx: ToolContext,
  given: string,
  canvasId: string | undefined,
  matchCase: boolean | undefined,
  limit: number | undefined,
): Promise<ToolOutcome> {
  const own = ctx.run?.canvasId ?? ''
  const target = canvasId?.trim() || own
  if (target !== own && !ctx.run?.canRead(target)) return failure(`canvas ${target} is not one the requester can read`)
  const canvas =
    target === own && ctx.owner
      ? ctx.owner.canvas
      : ctx.owner
        ? await readOwnerCanvas(target).catch(() => undefined)
        : target === own
          ? store.getCanvas(own)
          : await store.load(target)
  if (!canvas) return failure('canvas not found')
  const query = given.trim()
  if (!query) return failure('query required')
  const max = Math.max(1, Math.min(Number(limit) || 30, 100))
  const result = findInCanvas(canvas, query, { matchCase: matchCase === true })
  return compactJson({
    query,
    total: result.total,
    frames: result.frames,
    returned: Math.min(max, result.hits.length),
    hits: result.hits.slice(0, max).map((h) => ({
      frame_id: h.frameId,
      frame_name: h.frameName,
      page_name: h.pageName,
      where: h.where,
      snippet: `${h.before}[${h.text}]${h.after}`,
    })),
  })
}

/** edit_frame_html in a resident run: its own words, the run's bookkeeping, a prose answer. */
async function editForRun(ctx: ToolContext, f: Frame, find: string, replace: string): Promise<ToolOutcome> {
  if (!find) return failure('find must be a non-empty exact HTML string')
  const actor = ctx.actor()
  if (ctx.owner) {
    await ctx.owner.editFrameHtml(f.id, find, replace)
    ctx.run?.frameChanged(f.id)
    const lint = ctx.run ? await ctx.run.lintNote(f.id, actor) : ''
    return textReply(`applied${lint}`)
  }
  if (typeof f.html !== 'string') return failure('frame HTML is unavailable; retry after the frame reloads')
  /* in the form get_frame_html showed, or the expanded one if that is what was copied */
  const edited = replaceOnce(f, find, replace)
  if ('occurrences' in edited)
    return failure(
      edited.occurrences > 1
        ? `"find" text occurs ${edited.occurrences} times — include more surrounding context to make it unique`
        : '"find" text not found — call get_frame_html and copy the exact text',
    )
  actions.updateFrame(f.id, { html: edited.html }, actor)
  ctx.run?.frameChanged(f.id)
  const written = store.getFrame(f.id)
  const notes = written ? componentWriteNotes(written) : []
  const lint = ctx.run ? await ctx.run.lintNote(f.id, actor) : ''
  return textReply(notes.length ? `applied\n${notes.join('\n')}${lint}` : `applied${lint}`)
}

/**
 * update_frame in a resident run: blank fields are ignored, a new size is a
 * design change to verify, and only a save that changed something counts as
 * delivered work.
 */
async function moveForRun(
  ctx: ToolContext,
  canvas: Canvas,
  f: Frame,
  patch: FrameMetaPatch,
  actor: Actor,
): Promise<ToolOutcome> {
  if (ctx.owner) {
    const arrangementOf = (frame: Frame) =>
      [
        frame.name,
        framePageId(canvas, frame),
        frame.x,
        frame.y,
        frame.width,
        frame.height,
        !!frame.locked,
        frame.rotation ?? 0,
      ].join('\u0000')
    const before = { width: f.width, height: f.height, arrangement: arrangementOf(f) }
    const clean: FrameMetaPatch = {
      name: filled(patch.name),
      pageId: filled(patch.pageId),
      x: finite(patch.x),
      y: finite(patch.y),
      width: finite(patch.width),
      height: finite(patch.height),
      locked: patch.locked,
      rotation: finite(patch.rotation),
    }
    for (const key of Object.keys(clean) as (keyof FrameMetaPatch)[]) if (clean[key] === undefined) delete clean[key]
    if (!Object.keys(clean).length) return failure('nothing to update')
    if (clean.pageId !== undefined && !canvasPages(canvas).some((page) => page.id === clean.pageId))
      return failure(`no page ${clean.pageId} on this canvas — the pages are: ${pageListText(canvas)}`)
    if (clean.rotation !== undefined) {
      if (!Number.isFinite(clean.rotation)) return failure('rotation must be a finite number of degrees')
      clean.rotation = normalizeRotation(clean.rotation)
    }
    const frame = await ctx.owner.updateFrameMeta(f.id, clean)
    let lint = ''
    if (frame.width !== before.width || frame.height !== before.height) lint = await residentWrote(ctx, frame.id, actor)
    if (arrangementOf(frame) !== before.arrangement) ctx.run?.arrangeWrite()
    return textReply(
      `frame ${frame.id} is now "${frame.name}" on page ${framePageId(canvas, frame)} at (${Math.round(frame.x)}, ${Math.round(frame.y)}), ${Math.round(frame.width)}x${Math.round(frame.height)}${frame.locked ? ', locked' : ''}${lint}`,
    )
  }
  /* the store updates the frame object in place, so what it was is read first */
  const arrangement = (frame: Frame) =>
    [
      frame.name,
      framePageId(canvas, frame),
      frame.x,
      frame.y,
      frame.width,
      frame.height,
      !!frame.locked,
      frame.rotation ?? 0,
    ].join('\u0000')
  const before = { width: f.width, height: f.height, arrangement: arrangement(f) }
  const updated = updateFrameMeta(
    canvas,
    f.id,
    {
      name: filled(patch.name),
      pageId: filled(patch.pageId),
      x: finite(patch.x),
      y: finite(patch.y),
      width: finite(patch.width),
      height: finite(patch.height),
      locked: patch.locked,
      rotation: finite(patch.rotation),
    },
    actor,
  )
  if (!updated.ok) return failure(updated.error)
  const frame = updated.value
  /* a new size changes what renders, so it is a design change to verify */
  let lint = ''
  if (frame.width !== before.width || frame.height !== before.height) lint = await residentWrote(ctx, frame.id, actor)
  /* a save that changed nothing has not delivered anything */
  if (arrangement(frame) !== before.arrangement) ctx.run?.arrangeWrite()
  return textReply(
    `frame ${frame.id} is now "${frame.name}" on page ${framePageId(canvas, frame)} at (${Math.round(frame.x)}, ${Math.round(frame.y)}), ${Math.round(frame.width)}x${Math.round(frame.height)}${frame.locked ? ', locked' : ''}${lint}`,
  )
}
