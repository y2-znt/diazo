import { z } from 'zod'
import * as actions from '../actions.ts'
import { store } from '../store.ts'
import {
  MAX_TOKEN_DESCRIPTION,
  TOKEN_TYPES,
  describeTokens,
  tokensCss,
  tokensMarkdown,
  tokensTailwind,
  type TokenResult,
} from '../../shared/designTokens.ts'
import { agentName, compactJson, failure, isFailure, prettyJson, textReply } from './reply.ts'
import { READ, WRITE, defineTool } from './define.ts'
import type { Actor } from '../../shared/types.ts'
import type { ToolContext, ToolDefinition } from './types.ts'

/* A canvas's design tokens: the named values its frames use as var(--name). */

/** How many of a token call's results took. */
export function tokenWritesIn(results: readonly TokenResult[]): number {
  return results.filter((r) => r.result !== 'error').length
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A batch's per-entry results: the resident counts the writes that took toward its delivered work. */
function tokenResults(ctx: ToolContext, results: TokenResult[], canvasId: string, actor: Actor) {
  if (ctx.surface === 'resident') {
    ctx.run?.tokenWrites(tokenWritesIn(results))
    return compactJson({ results })
  }
  const reply = prettyJson({ results })
  ctx.notes.feedback(reply, canvasId, actor)
  return reply
}

export const TOKEN_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'get_tokens',
    title: 'List design tokens',
    description:
      "A canvas's design tokens: its named design values (colour, opacity, radius, spacing, container, breakpoint, font family/weight/size, line height, letter spacing), each a CSS custom property frames use as var(--name), with its value per theme (light, dark, …) where one differs. Filter by type or a name glob; export as JSON (default), a :root CSS block with one block per theme, a Tailwind v4 @theme block, or markdown tables for a styleguide.",
    access: 'view',
    annotations: READ,
    input: {
      canvas_id: z.string(),
      types: z.array(z.enum(TOKEN_TYPES)).optional().describe('Only these token types; omit for all'),
      name_pattern: z
        .string()
        .optional()
        .describe('Glob on the full name, case-insensitive, * wildcard: "--color-*", "*-500", "*brand*"'),
      format: z.enum(['json', 'css', 'tailwind', 'markdown']).optional(),
      agent_name: agentName.optional(),
    },
    handler(ctx, { canvas_id, types, name_pattern, format }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      let tokens = ctx.owner ? (canvas.tokens ?? []) : store.getTokens(canvas.id)
      const themes = ctx.owner ? (canvas.tokenThemes ?? []) : store.getTokenThemes(canvas.id)
      if (types?.length) tokens = tokens.filter((t) => types.includes(t.type))
      if (name_pattern) {
        const re = new RegExp(`^${name_pattern.split('*').map(escapeRegExp).join('.*')}$`, 'i')
        tokens = tokens.filter((t) => re.test(t.name))
      }
      const resident = ctx.surface === 'resident'
      if (!tokens.length)
        return resident
          ? textReply('no design tokens on this canvas yet — add some with create_tokens')
          : prettyJson({
              tokens: [],
              note: 'No design tokens match. Add some with create_tokens when a brief names a palette, spacing scale or type ramp, and use them as var(--name).',
            })
      switch (format) {
        case 'css':
          return textReply(tokensCss(tokens, themes))
        case 'tailwind':
          return textReply(tokensTailwind(tokens, themes))
        case 'markdown':
          return textReply(tokensMarkdown(tokens, themes))
        default: {
          const data = { tokens: describeTokens(tokens), ...(themes.length ? { themes } : {}) }
          return resident ? compactJson(data) : prettyJson(data)
        }
      }
    },
  }),
  defineTool({
    name: 'create_tokens',
    title: 'Create design tokens',
    description:
      'Add design tokens to a canvas: each needs a CSS custom property name (--color-primary), a type and a value (a CSS value — "#0177d3", "oklch(…)", "8px", 600 — or var(--other) to alias another token, which must exist already or come earlier in the batch). Order matters: semantic colours before palette colours, neutrals before primary, secondary and accent; other types smallest value first. Names follow Tailwind v4 namespaces (--color-*, --spacing-*, --radius-*, --font-*, --text-* for sizes, --leading-*, --tracking-*, --container-*, --breakpoint-*). Reuse existing tokens before creating new ones; a name already in use is an error. Returns one result per entry.',
    residentNote: 'Use them in frames as var(--name), never the literal.',
    access: 'edit',
    annotations: WRITE,
    input: {
      canvas_id: z.string(),
      tokens: z
        .array(
          z.object({
            name: z.string().describe('CSS custom property name, e.g. "--color-primary"'),
            type: z.enum(TOKEN_TYPES),
            value: z.union([z.string(), z.number()]),
            themes: z
              .record(z.string(), z.union([z.string(), z.number()]))
              .optional()
              .describe(
                'The value under a theme where it differs, e.g. { "dark": "#fff" }; a new theme name declares it',
              ),
            description: z.string().max(MAX_TOKEN_DESCRIPTION).optional().describe('What it is for and when to use it'),
          }),
        )
        .min(1)
        .max(200),
      agent_name: agentName,
    },
    async handler(ctx, { canvas_id, tokens, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      const actor = ctx.actor(agent_name)
      const results = ctx.owner ? await ctx.owner.createTokens(tokens) : actions.createTokens(canvas.id, tokens, actor)
      if (!results) return ctx.noCanvas(canvas.id)
      return tokenResults(ctx, results, canvas.id, actor)
    },
  }),
  defineTool({
    name: 'set_tokens',
    title: 'Change, rename or delete design tokens',
    description:
      'Update existing design tokens by name, applied in order: set `value` (or `type`, `description`, `themes`) to change one, `new_name` to rename it (every frame and alias follows), `delete: true` to remove it (refused while another token aliases it). Every frame that names a changed token is restyled at once. Returns one result per entry; errors are reported in-band.',
    access: 'edit',
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    input: {
      canvas_id: z.string(),
      tokens: z
        .array(
          z.object({
            name: z.string().describe('The token to change, by its full name'),
            new_name: z.string().optional(),
            type: z.enum(TOKEN_TYPES).optional(),
            value: z.union([z.string(), z.number()]).optional(),
            themes: z
              .record(z.string(), z.union([z.string(), z.number(), z.null()]))
              .optional()
              .describe("Theme values to set, merged in; null removes that theme's value"),
            description: z.string().max(MAX_TOKEN_DESCRIPTION).optional(),
            delete: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(200),
      agent_name: agentName,
    },
    async handler(ctx, { canvas_id, tokens, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      const actor = ctx.actor(agent_name)
      const edits = tokens.map(({ new_name, ...rest }) => ({
        ...rest,
        ...(new_name !== undefined ? { newName: new_name } : {}),
      }))
      const results = ctx.owner ? await ctx.owner.setTokens(edits as never) : actions.setTokens(canvas.id, edits, actor)
      if (!results) return ctx.noCanvas(canvas.id)
      return tokenResults(ctx, results, canvas.id, actor)
    },
  }),
  defineTool({
    name: 'set_token_themes',
    title: 'Set the design token themes',
    description:
      'Replace the canvas\'s token themes (light, dark, compact, …) and their order. A token carries a value per theme where it differs from its default (set them with create_tokens / set_tokens `themes`); a frame switches theme with data-doop-theme="<theme>" on its <html>, or on one subtree. A theme that leaves the list takes its values with it.',
    access: 'edit',
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    input: {
      canvas_id: z.string(),
      themes: z
        .array(z.string())
        .max(8)
        .describe('Theme names in display order, e.g. ["light", "dark"]; "default" is always there and never listed'),
      renames: z
        .array(z.object({ from: z.string(), to: z.string() }))
        .optional()
        .describe('Themes to rename first; their values follow. List the new name in `themes`.'),
      agent_name: agentName,
    },
    async handler(ctx, { canvas_id, themes, renames, agent_name }) {
      const canvas = ctx.canvas(canvas_id)
      if (isFailure(canvas)) return canvas
      const actor = ctx.actor(agent_name)
      try {
        const set = ctx.owner
          ? await ctx.owner.setTokenThemes(themes, renames ?? [])
          : actions.setTokenThemes(canvas.id, themes, actor, renames ?? [])
        if (!set) return ctx.noCanvas(canvas.id)
        if (ctx.surface === 'resident') {
          ctx.run?.tokenWrites(1)
          return textReply(`token themes are now ${set.length ? set.join(', ') : 'none'}`)
        }
        const reply = prettyJson({ ok: true, themes: set })
        ctx.notes.feedback(reply, canvas.id, actor)
        return reply
      } catch (e) {
        return failure(e instanceof Error ? e.message : 'invalid themes')
      }
    },
  }),
]
