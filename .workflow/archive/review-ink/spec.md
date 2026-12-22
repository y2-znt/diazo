# Review Ink V1

## Intent

Bryan draws on a screen with a Mark tool; Claude Code (or any MCP agent) reads the review with `get_review` and knows which element each mark is about, what to do and in which order.

## Acceptance criteria

- AC-1: Mark tool: rail button and key `M`. Freehand pen (smoothed); Shift-drag draws a straight arrow with a head. Colours red / green / blue (keys 1/2/3) mean fix / keep / idea. Ink lives in world space above frames, follows pan and zoom, and never changes any frame HTML.
- AC-2: Grouping and numbering: strokes drawn close in time and space form one mark; finishing a mark opens a small popover to type its note. Each mark shows a number badge (1, 2, 3…) in its review.
- AC-3: Storage: each mark is a root comment with new columns `ink` (jsonb: simplified strokes, colour, bbox, world coords plus frame-local coords and the frame version when over a frame), `intent`, `targets` (jsonb), `refs` (jsonb), `review_id`. A `reviews` table (id, canvas, page, status draft|sent|done, created and sent timestamps, author). Migration included. Marks broadcast like comments.
- AC-4: Hit-test: over an HTML frame, `targets` are the elements the ink encloses, crosses or points at (data-doop-id, tag, text snippet, bbox in frame px). Over an image element, the target is that image frame plus the region bbox. A stroke that starts on one frame and ends on another records the second as a `ref` (frame id and the region near the end point).
- AC-5: Review panel: lists the draft marks in order (number, intent, target text or "image region", note) with edit note, change intent and delete. "Send review" sets the review to sent and the marks' root comments to `forAgent`. Drafts are excluded from MCP.
- AC-6: MCP `get_review(canvas_id, review_id?, include_images = true)`: defaults to the latest sent review with open marks. Returns a JSON brief (one entry per mark: n, intent, color, frame, frameVersion, targets, refs, note, status, commentId), per frame involved a PNG of the frame with the ink and numbered badges, and one 2× crop per mark. Numbers in images equal numbers in JSON. `get_comments` adds an `ink` summary and `review_id` on marks. `resolve_comment` and `reply_to_comment` work on marks unchanged.
- AC-7: Agent guide: a short "Reading review ink" section (colours, numbers, how to claim and resolve each mark, ask with `reply_to_comment` when the intent is idea or unclear).
- AC-8: `docs/FEATURES.md` gains a Review Ink entry.

## Out of scope

Gesture recognition, OCR, before/after verify slider, rules → decisions, reference crop facets, voice, desktop capture, Apple Pencil, agent-drawn annotations.

## Walking skeleton and slices

1. Schema, migration and `get_review` JSON on a seeded mark.
2. Mark tool drawing, persist, realtime.
3. Grouping and numbering.
4. Hit-test.
5. Review panel and send.
6. Images in `get_review`, `get_comments` summary, guide.
7. Docs.
