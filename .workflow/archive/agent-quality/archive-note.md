# Manual archive: agent-quality

Archived on 2026-12-22. The change was built and merged, but never closed: its `state.json` still says `applied`.

- Spec: [spec.md](spec.md). Plan: [tasks.md](tasks.md). The one empty box, making the migration again after the rebase, was done before the merge: `0085_agent_quality` follows `0084_workspace_frame_statuses`.
- Built on `feat/agent-quality`, merged into `dev` on 2026-12-20 by #52 (`9e122846`).
- Evidence at the time: [evidence.md](evidence.md), nine criteria passed out of nine. AC-9 lists the tests that already failed before the change. They were not re-run for this archive.
- Still in the code: `server/existingStyle.ts`, `server/reuseNotes.ts`, `tests/layerExport.test.ts` and `tests/mcpWebhooks.test.ts`.
