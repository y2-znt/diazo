# Manual archive: review-loop

Archived on 2026-12-22. The change was built and merged, but never closed: its `state.json` still says `apply`.

- Spec: [spec.md](spec.md). Plan: [tasks.md](tasks.md), all done.
- Built on `feat/review-loop`, merged into `dev` on 2026-12-20 by #50 (`12c616c6`).
- Evidence at the time: [evidence.md](evidence.md), with a run of `diazo wait` waking on a sent review. It was not re-run for this archive.
- Still in the code: `shared/frameStatuses.ts`, `server/frameStatusLists.ts`, `tests/reviewLoop.test.ts` and `cli/test/wait.test.ts`.
