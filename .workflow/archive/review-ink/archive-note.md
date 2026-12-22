# Manual archive: review-ink

Archived on 2026-12-22. The change was built and merged, but never closed: its `state.json` still says `apply`.

- Spec: [spec.md](spec.md). Plan: [tasks.md](tasks.md), all done.
- Built on `feat/review-ink`, merged into `dev` on 2026-12-20 by #45 (`a09fc828`), with CI green.
- Evidence at the time: [evidence.md](evidence.md), eight criteria passed out of eight, with a run in a browser. They were not re-run for this archive.
- Changed since: #62 (`ae078171`) removed the Review panel of AC-5. The counts of marks and Send review are now in the bar (`src/components/editor/ReviewBar.tsx`), and each note opens beside its mark.
