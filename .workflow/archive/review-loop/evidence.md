# Evidence

Status: current, updated 2026-12-20

## Browser and CLI run (AC-2, AC-3, AC-6, AC-8)

`.cache/review-loop-evidence/loop.ts` against the dev server (PGlite, API on 4471, Vite on 4371). It
signs up a user, makes a canvas with the frames "Home" and "Pricing" and mints an agent key. A temp
project is linked with `diazo link`, then `diazo wait --timeout 120` runs in the background. Next the
script draws a red mark on Home's title and a green mark on Pricing, and sends the review.

`wait-transcript.txt`:

```text
$ diazo wait --timeout 120   # started 13:42:04
review hirrssVDWw from Bryan: 2 marks (1 fix, 1 keep) on “Home”, “Pricing”
[exit 0]  # 13:42:14
```

- After the send, `GET /api/canvases/:id` shows Home's approval as
  `{ status: 'draft', statusId: 'changes', category: 'draft' }`. Pricing had only a keep mark and has
  no approval record. `1-after-send.png` shows "Changes requested" on Home's badge, its Layers dot and
  the Inspector's status picker.
- Next, `loop.ts resolve` calls `get_review` (`claim: true`) and `resolve_comment` on each mark over
  MCP with the agent key. `resolve-transcript.txt` shows `frames` going from Changes requested and
  Draft (1 open mark each) to Ready for review for both (0 open marks). `2-after-resolve.png` shows
  "Ready for review" on both badges, in Layers and in the picker.

## Tests (AC-1, AC-2, AC-4, AC-5, AC-6, AC-7)

- `tests/frameStatuses.test.ts` (AC-1, 8 tests): the defaults, legacy reads, records, lookup,
  validation and fallbacks, a workspace's own list, and an edit reopening Approved.
- `tests/reviewLoop.test.ts` (AC-2, AC-3, AC-4, 7 tests):
  - a send moves fix frames, an Approved one included;
  - a draft review moves nothing;
  - the last resolve gives Ready for review;
  - signed-off frames stay;
  - MCP status fields and the filter;
  - the `set_frame_approval` description and errors.
- `tests/frameLayoutChecks.test.ts` (AC-5): 3 pure tests, and 4 in Chromium covering off-frame (right
  and below), clipped (ellipsis and fixed height), overlap, and a clean frame.
- `cli/test/wait.test.ts` (AC-6, 8 tests):
  - wakes on a review, then `--json`;
  - no wake on a review already seen;
  - wakes on a comment for an agent;
  - a timeout exits 3 with the message;
  - waits out a restart;
  - a 401 exits 1, and a bad `--timeout` exits 2.
- Updated for the contract: `tests/frameApproval.test.ts` (record fields, activity wording, the
  reopened record), `tests/reviewTools.test.ts` (fixtures take status writes) and
  `tests/agentToolParity.test.ts` (`set_frame_approval` is MCP only).
- Touched files with `CHROME_PATH` set: 9 root files, 77 tests passed. `bunx vitest run cli/test`
  from the root: 8 files, 77 tests passed.

## Checks (AC-7)

- `bun run typecheck`: exit 0.
- `bun run lint` (oxlint, then ESLint): exit 0.
- `bun run format:check`: all files clean.
- `bun run doc-lint`: passed, 0 warnings.
- Full `bun run test` with `CHROME_PATH` set (`.cache/review-loop-evidence/full-test.log`):
  509 files, 4524 tests passed, 8 failed in 6 files, 19 skipped.
  - `tests/mcp-comments-write.test.ts` (1): it expected the old `resolveComment(id, by)` call. It
    now checks the third argument, which credits the status move. Passes, 14/14.
  - `tests/imageDescriptionsMigration.test.ts` (1) and `tests/oidc.test.ts` (1): 5 s and 15 s
    timeouts under full-suite load. Both pass when run alone (`rerun-worktree.log`).
  - `tests/drawingShapesBrowser.test.ts` (3, pen path snapping), `tests/elementPanelBrowser.test.ts`
    (1, plus 1 more when run alone) and `tests/frameResizeBrowser.test.ts` (1). They fail the same
    way on `origin/dev` alone (`be8fc5f7`, exported with `git archive`, `rerun-origin-dev.log`: the
    same 6 failures). They predate this change.
