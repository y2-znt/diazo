# Tasks

Status: current, updated 2026-12-20

- [x] Shared model and pure logic in `shared/reviewInk.ts`: colours and intents, smoothing, grouping, numbering, hit-test, refs, brief (AC-1, AC-2, AC-4, AC-6).
- [x] Storage: mark columns on `comments`, the `reviews` table, migration `0083_review_ink`, persistence and hydration (AC-3).
- [x] Server actions and routes: add, edit, delete a draft mark; send a review; realtime `comment`, `comment:deleted` and `review` messages (AC-3, AC-5).
- [x] Mark tool on the canvas: rail button, key M, pen and Shift arrow, keys 1/2/3, ink layer in world space, grouping timer, note popover, badges (AC-1, AC-2).
- [x] Hit-test in the frame runtime (`doop:ink-elements`) and image regions for pasted screenshots (AC-4).
- [x] Review panel: ordered draft list, note, intent, delete, Send review (AC-5).
- [x] MCP `get_review` (JSON brief, frame pictures, 2× close-ups, optional `claim`), `get_comments` ink summary, resident description of a mark (AC-6).
- [x] Sending never fails on the resident meter; the Diazo Agent is woken only when a task is available (AC-5).
- [x] Agent guide section "Reading review ink" (AC-7).
- [x] `docs/FEATURES.md`, `CHANGELOG.md` and `docs/GLOSSARY.md` entries (AC-8).
- [x] Unit tests (`tests/reviewInk.test.ts`, `tests/reviewTools.test.ts`) and the browser run under `.cache/review-ink-evidence/`.
- [x] Checks: typecheck, lint, format, doc-lint, full test suite.
