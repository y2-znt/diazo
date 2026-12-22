# Evidence

Status: current, updated 2026-12-20

Browser run: `.cache/review-ink-evidence/drive.ts` against `bun run dev` (PGlite), Chromium at
1440×900. It makes a canvas with an HTML frame "Quests" and a pasted image "XP bar reference", draws
three marks with the Mark tool (a red circle round the XP badge with a note, a red strike through a
line, a blue Shift-arrow from the level text to the image), sends the review in the panel, then
calls `get_review` and `get_comments` over MCP HTTP with an agent key.

## AC-1: Mark tool, passed

- Rail button and key M (`src/lib/tools.ts`, `src/components/Stage.tsx`); pen smoothed by
  `inkPathData`, Shift for an arrow with `arrowHead`, keys 1/2/3 (`src/components/CanvasInk.tsx`).
- Ink is drawn in the stage's world layer and stored as world and frame-local points; the frame
  is never written: `tests/reviewTools.test.ts` "keeps the ink in world and frame px, with the
  frame revision, and never touches the frame".
- Seen: `.cache/review-ink-evidence/canvas-sent.png` (ink over both frames at 53% zoom).

## AC-2: Grouping and numbering, passed

- `joinsMark` (same colour, 1.4 s, 90 screen px): `tests/reviewInk.test.ts` "grouping".
- The note popover opens on a finished mark; the driver types each note into it.
- Badges 1, 2, 3 on the canvas and in the panel: `canvas-draft.png`, `canvas-sent.png`;
  `markNumbers` test in `tests/reviewInk.test.ts`.

## AC-3: Storage, passed

- `server/db/migrations/0083_review_ink.sql`: `ink`, `intent`, `targets`, `refs`, `review_id`
  on `comments`; the `reviews` table. Schema in `server/db/schema.ts`, writes and hydration in
  `server/db/persist.ts`.
- Realtime: `comment`, `comment:deleted` and `review` messages (`server/actions.ts`,
  `src/lib/ws.ts`). The dev run persisted to PGlite and reloaded the review in the panel.

## AC-4: Hit-test, passed

- Unit: `tests/reviewInk.test.ts` loop encloses, strike crosses, X, arrow points, page-only,
  image region, cross-frame refs, `strokesOnFrame`.
- Browser (`get_review.json`): mark 1 encloses `span#xpbadge` "164"; mark 2 crosses `p` "+1,250 XP
  with your quests" (positional selector, no id); mark 3 points at `p#lvl` "6,521 / 16,400 XP"
  and refs the image frame with a 120×120 region, `image: true`.

## AC-5: Review panel, passed

- `src/components/ReviewPanel.tsx`: rows in order with number, target, intent switch, note and
  delete; Send review. `canvas-draft.png` shows the three rows.
- Send sets the review to sent and every mark to `forAgent` (`get_comments.json`). It never fails
  on the resident meter; the Diazo Agent is woken only when a resident task is available.
- Drafts stay out of MCP: `tests/reviewTools.test.ts` "keeps drafts away from agents" and
  "refuses a draft review by id".

## AC-6: get_review, passed

- `.cache/review-ink-evidence/get_review.json`: brief with n, intent, color, frame, frameVersion,
  targets, refs, note, status, commentId per mark, plus five captioned images:
  `get_review-1.png` (Quests with marks 1–3), `get_review-2..4.png` (2× close-ups of marks 1–3),
  `get_review-5.png` (XP bar reference with mark 3's ref box). Badge numbers equal `n`. Badge
  digits are stroked SVG paths (`server/reviewImages.ts`), so they read as plain bold digits on a
  server without fonts.
- `get_comments.json`: `ink` summary (n, colour, intent, frame, strokes, bbox, targets, refs) and
  `review_id` on each mark.
- `tests/reviewTools.test.ts`: brief and images, `get_comments`, `reply_to_comment` and
  `resolve_comment` on marks closing the review as done, `claim: true`.

## AC-7: Agent guide, passed

- `server/guide.ts`, section "Reading review ink": colours, numbers, `get_review` with
  `claim: true`, `resolve_comment` per mark, `reply_to_comment` for idea or unclear marks.

## AC-8: Docs, passed

- `docs/FEATURES.md` "Review Ink"; also `CHANGELOG.md` [Unreleased] and `docs/GLOSSARY.md` (Mark,
  Review). `bun run doc-lint`: passed, 0 warnings.

## Checks

- `bun run typecheck`: exit 0.
- `bun run lint`: exit 0 (oxlint and ESLint, zero warnings).
- `bun run format:check`: all files use Prettier code style.
- `bun run test` (full suite, with the dev server and Chromium running beside it):
  `Test Files  3 failed | 453 passed | 49 skipped (505)`,
  `Tests  3 failed | 4044 passed | 473 skipped (4520)`. The three were timing budgets and a boot
  timeout (`libraryExtract` 50 ms budget, `libraryScale` budget, `oidc` boot refusal at 15 s);
  rerun alone they pass: `Test Files  3 passed (3)`, `Tests  23 passed (23)`.
- Review Ink tests alone: `tests/reviewInk.test.ts` and `tests/reviewTools.test.ts`, 30 passed.
- Second full run, no dev server, load average 55 to 87: `Test Files  6 failed | 450 passed | 49
skipped (505)`. Failed: `imageDescriptionsMigration`, `rate-limit-wiring` (5 s timeouts), `oidc`
  (15 s timeout), `libraryScale`, `librarySearch` (45 ms budgets at 57 to 59 ms), `motionHttp`
  (reboot read before the fire-and-forget composition write landed). Each passes alone at the
  same load; `motionHttp` passes three runs out of three.

## Known limits

- Rotated frames: the hit-test ignores rotation.
- A frame shown as a preview image (no live iframe) gives no element targets, only the mark box.
- Draft ink of another person is visible live on the canvas, though their list is not.
- A mark opened from the Comments panel does not open the ink note popover.
