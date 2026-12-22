# Review Ink: draw on a screen, the agent understands

Approved by Bryan on 2026-12-20 (vault note `diazo-review-ink-proposal-2026-12-20.md`, sections 3, 4, 5, 8 V1 and 10).

A **Mark** tool turns red-pen ink into a compiled correction brief. Every circle, strike, cross and arrow is resolved to the element under it, bound to its note, numbered, and served to any agent over MCP as JSON plus images.

## Decisions (Bryan, not reopened)

1. A mark is a root comment thread with ink attached: threads, `forAgent`, claim and resolve, notifications and `get_comments` are reused. No separate annotations table.
2. V1 covers HTML frames (DOM hit-test) and pasted screenshots (image elements) read by vision with crops. No OCR in V1.
3. Marks are drafts until "Send review", after a minimal read-back list.

## Choices made while building

- A mark is anchored as a canvas comment (page and world point at its badge). The frame it is drawn over lives in `ink.frameId`, so the thread survives the frame and never pins inside it.
- Ink never writes frame HTML: a target keeps the element's `data-doop-id` when it has one, else its positional selector, tag, text and box. No id is stamped.
- `frameVersion` is the frame's `updatedAt` when the mark was drawn.
- Sending a review is an ask to agents: it needs edit access. MCP agents read a sent review whatever the resident meter says. The Diazo Agent is woken for it only when a resident task is available, and that send spends one, like an @mention. Sending never fails on the meter.
