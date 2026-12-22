# Tasks

Status: current, updated 2026-12-20

- [x] Shared model in `shared/frameStatuses.ts`: categories, defaults, legacy mapping, records, lookup, validation (AC-1).
- [x] Storage: `workspaces.frame_statuses` (jsonb), migration `0084_workspace_frame_statuses`, hydration and the admin route (AC-1).
- [x] Server: `setFrameStatus`, reopen on design edits, send → Changes requested, last resolve → Ready for review (AC-2).
- [x] Editor: status badge, Layers dot, Inspector picker, live `frame-statuses` message, `en` and `pt-BR` strings (AC-3).
- [x] MCP: status in `get_canvas`, `get_frame`, `get_review`; `set_frame_approval`; instructions and guide loop (AC-3, AC-4).
- [x] Frame checks: layout pass at the frame's size, `FC-OFF-FRAME`, `FC-CLIP`, `FC-OVERLAP` (AC-5).
- [x] CLI `wait`: polling, `seenAt`, `--json`, `--timeout`, `--interval`, exit code 3 (AC-6).
- [x] Tests: `tests/frameStatuses.test.ts`, `tests/reviewLoop.test.ts`, `tests/frameLayoutChecks.test.ts`, `cli/test/wait.test.ts` (AC-7).
- [x] Docs: `docs/cli.md`, `docs/doop-reference.md`, `docs/FEATURES.md`, `docs/GLOSSARY.md`, `docs/TECHSTACK.md`, `CHANGELOG.md`.
- [x] Evidence run under `.cache/review-loop-evidence/` (AC-8).
- [x] Full `bun run test` (AC-7): the remaining failures also fail on `origin/dev` or pass alone; see evidence.md.
