# Agent quality port

Status: active, updated 2026-12-20

## Intent

Agents adding to a canvas reuse its system, and get the canvas tools upstream doop gave them,
built on Diazo's existing systems.

## Acceptance criteria

- AC-1: `existingStyle(canvas)` lists shared colours, fonts and repeated blocks for two or more
  user frames, and is null for an empty canvas or a single frame; `get_canvas` carries it.
- AC-2: Whole-frame and component writes answer with reuse notes (repeats, token colours,
  palettes on `:root`, the component system).
- AC-3: The guide orders tokens, then components (design libraries first), then screens; there is
  one batch tool, `create_components`, and no second name for an existing tool.
- AC-4: Agents create, list, test and delete canvas-scoped webhooks; events fire on frame changes
  and on a sent review; deliveries are signed; private-address rules are enforced and reported.
- AC-5: `export_layer` returns PNG, JPG and SVG layer URLs over MCP and the resident; the Design
  panel exports a layer.
- AC-6: `set_canvas_thumbnail` and "Set as thumbnail" pick the frame Home previews a canvas by.
- AC-7: Following an agent tracks the frame it works on and survives its idle spells.
- AC-8: `update_canvas` renames a canvas; `duplicate_canvas` copies one; the tool parity test
  records every new tool.
- AC-9: Typecheck and lint pass; touched tests and the full suite run, failures reported.

## Boundaries

- One migration, `0085_agent_quality`, adding nullable columns only.
- Internal identifiers unchanged (`doop` tables, `data-doop-*`, `DOOP_*`, MCP tool names).
- User-visible text in `en` and `pt-BR`, saying Diazo.
