# Port upstream doop agent-quality features

Status: active, updated 2026-12-20

## Why

Agents on a Diazo canvas redraw what the canvas already has: colours, fonts and blocks that
belong in tokens and components. Upstream doop fixed this, and added the small canvas tools
agents asked for, in eight commits. This change re-implements them on Diazo's code, through
Diazo's own systems, rather than copying upstream files.

## What

- `existingStyle` on `get_canvas` and the resident kickoff (upstream #515).
- Reuse notes on whole-frame writes (#501).
- Guide order tokens → components (design libraries first) → screens, and `create_components` (#573).
- Canvas-scoped webhooks over MCP (#716), with `frame.updated` and `review.sent` events.
- `export_layer` over MCP, in the resident and in the Design panel (#509).
- `set_canvas_thumbnail` and "Set as thumbnail" (upstream f8d19ae6).
- Follow an agent to its frame through idle spells (#658).
- `update_canvas` (#547) and `duplicate_canvas` over MCP.

## Reused rather than added

- Webhooks: the existing registry, HMAC signing, address screening at registration and at every
  delivery, no redirects, retries and pause; the agent tools only add a canvas scope.
- Thumbnail: the existing `previewFrameId` in the canvas summary; only the picked frame is stored.
- Layer export: the existing `clip`/render pipeline and `/i/` route; the Design panel reuses the
  editor's element export (`downloadElementExport`, `copyElementPng`, `ExportOptions`).
- Guide: Diazo's design libraries (`search_library`, `insert_library_item`, `list_components`
  with `libraries=true`, `import_component`) come before `create_components`.
- Duplicate: the REST route's copy (`store.duplicateCanvas`, workspace rule in `copyWorkspaceFor`).

## Out of scope (follow-ups)

- Upstream's mid-stream notes (`streamChunkNotes`): reuse notes land when a stream is done.
- Upstream's stored `preview_frame_id` and first-frame preview rule: Diazo keeps the most
  recently touched frame as the default.
- Upstream's `upload_asset` rate-limit wording.
