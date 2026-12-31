import { z } from 'zod'
import * as actions from '../actions.ts'
import { MAX_LIBRARY_PAGES, maxPages } from '../store.ts'
import { addPage, pageList, pageListText, savePages } from '../pageTools.ts'
import { prototypeReport, prototypeUrl, setPrototypeStart } from '../prototypeTools.ts'
import { MAX_CANVAS_NAME, MAX_PAGE_NAME, framePageId, samePages } from '../../shared/pages.ts'
import type { Actor } from '../../shared/types.ts'
import { agentName, compactJson, failure, isFailure, prettyJson } from './reply.ts'
import { READ, WRITE, defineTool } from './define.ts'
import type { ToolContext, ToolDefinition, ToolReply } from './types.ts'

/* The canvas itself: its name, its cover, its pages and its prototype flow. */

/**
 * A change's answer in each caller's shape: MCP's indented `{ ok: true, … }`
 * with any feedback waiting, the resident's one line of what changed.
 */
function changed(ctx: ToolContext, canvasId: string, actor: Actor, mcp: unknown, resident: unknown): ToolReply {
  if (ctx.surface === 'resident') return compactJson(resident)
  const reply = prettyJson(mcp)
  ctx.notes.feedback(reply, canvasId, actor)
  return reply
}

export const CANVAS_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'update_canvas',
    title: 'Rename a canvas',
    description:
      'Rename a canvas: the name on its tab, on Home and in get_canvas. Everyone viewing it sees the new name at once. Pages are renamed with set_canvas_pages, frames with update_frame.',
    access: 'edit',
    annotations: { ...WRITE, idempotentHint: true },
    input: {
      canvas_id: z.string(),
      name: z.string().trim().min(1).max(MAX_CANVAS_NAME).describe('The new canvas name'),
      agent_name: agentName,
    },
    handler(ctx, { canvas_id, name, agent_name }) {
      const found = ctx.canvas(canvas_id)
      if (isFailure(found)) return found
      const before = found.name
      const actor = ctx.actor(agent_name)
      const canvas = actions.renameCanvas(found.id, name, actor)
      if (!canvas) return ctx.noCanvas(found.id)
      /* a name it already had is not delivered work */
      if (canvas.name !== before) ctx.run?.arrangeWrite()
      return changed(ctx, canvas.id, actor, { ok: true, id: canvas.id, name: canvas.name }, { name: canvas.name })
    },
  }),
  defineTool({
    name: 'set_canvas_thumbnail',
    title: 'Set the canvas thumbnail',
    description:
      'Pick the frame people see for this canvas on Home and in search, as Figma\'s "Set as thumbnail" does: your strongest direction, the finished cover. Pass frame_id null to go back to the default, the most recently edited frame. get_canvas reports it as `thumbnailFrameId`.',
    residentNote: 'An empty frame_id goes back to the default too.',
    access: 'edit',
    annotations: { ...WRITE, idempotentHint: true },
    input: {
      canvas_id: z.string(),
      frame_id: z.string().nullable().describe('The frame to show, or null for the default'),
      agent_name: agentName,
    },
    handler(ctx, { canvas_id, frame_id, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      const actor = ctx.actor(agent_name)
      const frameId = frame_id?.trim() || null
      const before = canvas.thumbnailFrameId ?? null
      const saved = actions.setCanvasThumbnail(canvas.id, frameId, actor)
      if (!saved)
        return failure(
          ctx.surface === 'resident'
            ? `no frame ${frameId} on this canvas`
            : `no frame ${frame_id} on canvas ${canvas_id}`,
        )
      const thumbnailFrameId = saved.thumbnailFrameId ?? null
      if (thumbnailFrameId !== before) ctx.run?.arrangeWrite()
      return changed(ctx, canvas.id, actor, { ok: true, thumbnailFrameId }, { thumbnailFrameId })
    },
  }),
  defineTool({
    name: 'set_canvas_pages',
    title: 'Set canvas pages',
    description:
      'Rename, reorder or delete canvas pages by sending the complete ordered page list back (read get_canvas first; keep the ids it returned). To add a page, call create_canvas_page instead. A page containing frames cannot be deleted: move its frames with update_frame first.',
    residentNote:
      'In a run, expectedPages is the list as you last saw it (your request, or the last page tool result); if a collaborator changed it since, the call is refused with the current list.',
    access: 'edit',
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    input: {
      canvas_id: z.string(),
      expectedPages: z
        .array(z.object({ id: z.string(), name: z.string() }))
        .describe('Exact ordered pages returned by get_canvas; protects collaborators from overwritten changes'),
      pages: z
        .array(z.object({ id: z.string().trim().min(1).max(100), name: z.string().trim().min(1).max(100) }))
        .min(1)
        .max(MAX_LIBRARY_PAGES)
        .describe('At most 100 pages, 1,000 on a design library'),
      agent_name: agentName,
    },
    async handler(ctx, { canvas_id, pages, expectedPages, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      const actor = ctx.actor(agent_name)
      const previous = pageList(canvas)
      let saved: { ok: true; value: typeof pages } | { ok: false; error: string }
      if (ctx.owner) {
        if (!samePages(expectedPages, previous)) {
          saved = {
            ok: false,
            error: `Pages changed. The pages are now: ${pageListText(canvas)}. Retry with that list.`,
          }
        } else if (new Set(pages.map((page) => page.id)).size !== pages.length) {
          saved = { ok: false, error: 'Page IDs must be unique' }
        } else if (pages.length > maxPages(canvas)) {
          saved = {
            ok: false,
            error: `A canvas holds at most ${maxPages(canvas).toLocaleString('en-US')} pages.`,
          }
        } else {
          const stranded = canvas.frames.find((frame) => !pages.some((page) => page.id === framePageId(canvas, frame)))
          if (stranded) {
            saved = {
              ok: false,
              error: `Move frames before deleting their page: "${stranded.name}" (${stranded.id}) is still on it — move it with update_frame's pageId`,
            }
          } else {
            try {
              saved = { ok: true, value: await ctx.owner.setPages(expectedPages, pages) }
            } catch (error) {
              saved = { ok: false, error: error instanceof Error ? error.message : 'pages not saved' }
            }
          }
        }
      } else {
        saved = savePages(canvas, expectedPages, pages, actor)
      }
      if (!saved.ok) return failure(saved.error)
      if (!samePages(previous, saved.value)) ctx.run?.arrangeWrite()
      return changed(
        ctx,
        canvas.id,
        actor,
        { ok: true, pages: saved.value },
        { pages: saved.value.map(({ id, name }) => ({ id, name })) },
      )
    },
  }),
  defineTool({
    name: 'create_canvas_page',
    title: 'Create a canvas page',
    description:
      'Add a new, empty page at the end of a canvas and get its id back. Use a page when a body of work deserves its own board — a second product surface, a platform (web vs. mobile), a round of explorations — and a frame when it is one screen. Then pass the returned page id as pageId to create_frame; get_canvas with page_id shows what is on it.',
    access: 'edit',
    annotations: WRITE,
    input: {
      canvas_id: z.string(),
      name: z.string().trim().min(1).max(MAX_PAGE_NAME).describe('The page name shown in the Pages panel'),
      agent_name: agentName,
    },
    async handler(ctx, { canvas_id, name, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      const actor = ctx.actor(agent_name)
      const created = ctx.owner
        ? await ctx.owner.createPage(name).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({
              ok: false as const,
              error: error instanceof Error ? error.message : 'page not created',
            }),
          )
        : addPage(canvas.id, name, actor)
      if (!created.ok) return failure(created.error)
      ctx.run?.arrangeWrite()
      const { page, pages } = created.value
      return changed(
        ctx,
        canvas.id,
        actor,
        { ok: true, page, pages },
        { page, pages: pages.map(({ id, name }) => ({ id, name })) },
      )
    },
  }),
  defineTool({
    name: 'get_prototype',
    title: 'Read a canvas prototype',
    description:
      'List the clickable-prototype wiring of a canvas: each page with its flow start frame, and every interaction with its trigger, action and target. Interactions are attributes on the triggering element in frame HTML, written with edit_frame_html: data-doop-on (click | hover | press | delay:<ms> | key:<Key>) and data-doop-action (navigate:<frameId> | back | overlay:<frameId> | close-overlay | scroll-to:<selector> | url:<https url>), optionally data-doop-transition and data-doop-duration; the guide\'s "Prototypes" section has the full syntax. Interactions whose target frame does not exist are flagged with a problem; fix them with edit_frame_html.',
    residentNote: 'Call it after wiring a flow.',
    access: 'view',
    annotations: READ,
    input: { canvas_id: z.string(), agent_name: agentName },
    handler(ctx, { canvas_id, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      ctx.arrive(canvas.id, agent_name)
      const report = prototypeReport(canvas)
      return ctx.surface === 'resident' ? compactJson(report) : prettyJson(report)
    },
  }),
  defineTool({
    name: 'set_prototype_start',
    title: 'Set a prototype flow start',
    description:
      "Choose the frame a page's clickable prototype starts on (the player at /c/<canvas_id>/proto opens there). Pass frame_id null to clear it — the flow then starts on the page's top-left frame.",
    residentNote: 'An empty frame_id clears it too.',
    access: 'edit',
    annotations: { ...WRITE, idempotentHint: true },
    input: {
      canvas_id: z.string(),
      pageId: z.string().optional().describe("Page ID from get_canvas; defaults to the start frame's page"),
      frame_id: z.string().nullable().describe("The start frame, or null to clear the page's start"),
      agent_name: agentName,
    },
    /* the resident has always named the page page_id; both callers keep their name */
    residentOmits: ['canvas_id', 'agent_name', 'pageId'],
    residentInput: {
      page_id: z
        .string()
        .optional()
        .describe("The page; defaults to the start frame's page (the first page when clearing)"),
    },
    handler(ctx, { canvas_id, pageId, page_id, frame_id, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      const actor = ctx.actor(agent_name)
      const page = ctx.surface === 'resident' ? (typeof page_id === 'string' && page_id) || undefined : pageId
      const result = setPrototypeStart(canvas, page, frame_id?.trim() || null, actor)
      if (!result.ok) return failure(result.error)
      return changed(
        ctx,
        canvas.id,
        actor,
        { ok: true, pages: result.pages, prototype_url: prototypeUrl(canvas.id) },
        { pages: result.pages },
      )
    },
  }),
]
