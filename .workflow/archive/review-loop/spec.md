# Review loop

## Intent

A person sends a review; the agent waiting on the canvas wakes, reads it, fixes, checks the frame and resolves each mark. Each frame's status follows along, and only a person approves.

## Acceptance criteria

- AC-1: Workspace frame statuses with fixed categories (draft, review, approved, done). Defaults: Draft (draft), Changes requested (draft), Ready for review (review), Approved (approved), Implemented (done). Old data maps `needs_review` → Ready for review and `ready_for_dev` → Approved with no manual step.
- AC-2: Sending a review moves each frame with a fix (red) mark to Changes requested. Resolving the last open mark on a frame moves it to Ready for review. Nothing moves a frame to Approved automatically.
- AC-3: The status is visible in the editor (frame badge, Layers, the Inspector's status picker), in `get_review`, and in `get_canvas` / `get_frame`.
- AC-4: An MCP tool sets a frame's status; its description says to use it only when a person asks. The guide section "Reading review ink" describes the loop: `doop wait` → `get_review` → fix → `check_frame` → resolve marks.
- AC-5: `check_frame` reports off-frame, clipped and overlap problems, each with the element and a short message. Tests cover each problem and a clean frame.
- AC-6: `doop wait` on the linked canvas blocks until a new review is sent or a comment for an agent arrives, prints the review id and a one-line summary (`--json` prints the payload) and exits 0. `--timeout <s>` exits non-zero with a clear message. Documented in `docs/cli.md`.
- AC-7: `bun run typecheck && bun run lint` pass. New tests for AC-1, AC-2, AC-5 and AC-6. Touched tests, then the full `bun run test`.
- AC-8: A transcript of `doop wait` waking on a sent review, and two screenshots (after send, after resolving) under `.cache/review-loop-evidence/`, not committed.

## Out of scope

A workspace settings UI to rename or reorder statuses, folders and groups, `doop call`.
