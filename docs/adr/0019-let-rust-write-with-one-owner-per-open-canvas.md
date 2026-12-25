# 0019. Let Rust write to Postgres, with one owner per open canvas

One architecture decision for Diazo. Read by anyone, human or agent, about to change the database, the server split during the migration or the open canvases.

## Status

Proposed, updated 2026-12-25. Amends [0017](0017-try-rust-for-the-backend-one-route-at-a-time.md) on what Rust writes and who owns an open canvas. It stays Proposed until the results of the real instance (DIA-48, week ending 2026-12-31) are added below.

## Context

[ADR 0017](0017-try-rust-for-the-backend-one-route-at-a-time.md) had Rust read and Node write every row. Yoni decided on 2026-12-23 that the server ends in Rust only: Node stays during the migration, the web app stays in TypeScript, and the agent worker moves last (DIA-72). Two questions are left: how Rust writes, and who owns an open canvas.

Node is the source of truth of every canvas and frame: `server/store.ts` keeps them all in memory, loaded at boot from Postgres, and mirrors each change without waiting for the database (`server/db/persist.ts`, `server/db/writeLog.ts`, one queue per canvas). If Rust wrote the rows of a canvas Node keeps in memory, Node would not see the change and its next write would erase Rust's; the same holds the other way round. Only the server that holds a canvas may write it, and only one server at a time.

Rust already reads Postgres (sessions, frame versions, design-doc history, canvas reads through Node) and holds the WebSocket connections of the rooms, while Node still decides everything about them. Since 2026-12-24 22:42, a real copy of Diazo runs with Rust in front of Node on port 4401 beside an identical Node-only twin, probed every 30 s for a week. Its thresholds were fixed before the results (`SEUILS.md`).

## Decision

**Rust writes to Postgres itself, and one server owns each open canvas at a time.**

- **Rust writes directly.** A route that moves to Rust checks the session and the rights, validates, and writes the same Postgres tables in one transaction, with the same response as Node. No shadow table, no change feed, no call to Node to write. The Node handler of the route stops being called in the same change.
- **One writer per table.** While both servers run, each table is written by one server only. Rust starts with the tables Node reads from Postgres on demand and does not keep in memory: personal settings and keys (DIA-55), workspaces and members (DIA-56), sessions and agent access (DIA-57, DIA-58). Node keeps writing the tables behind its in-memory store (canvases, frames, frame HTML, pages, guidelines, comments, chat, compositions and the rest of the canvas state) until the canvas step. Rust writes none of them before.
- **A write never changes hands halfway.** A write route Rust answers commits or rolls back before answering; it is never passed to Node once Rust has begun writing. A request Rust cannot handle before writing anything may still go to Node untouched, as reads do today.
- **One owner per open canvas.** The owner is the one server process that holds the canvas in memory as the truth: it applies edits one at a time in a task per canvas, decides its room, broadcasts, and writes its rows to Postgres in order. No other process writes that canvas or decides its room. In the end state Rust owns every open canvas: it loads one from Postgres on first request or connection, keeps it while it is used, and evicts it once all its writes are in Postgres. Diazo stays a single server process, as Node is today.
- **From one owner to the other, and back.** During the migration all canvases have the same owner, and ownership moves only at a restart with a deployment setting, never while requests are in flight:
  1. Before the canvas step, Node owns every canvas. The first canvas release (DIA-59) makes Rust the owner with a setting, off by default.
  2. Node first stops taking canvas writes and waits until its pending writes have landed (`ordered()` in `server/db/writeLog.ts`), then the front stops giving it canvas routes. Rooms close and clients reconnect to Rust, as when Rust restarts today.
  3. Rust loads each canvas from Postgres on first use; its task is now the only owner.
  4. A Node route that still touches a canvas after the flip (those moved by DIA-60 to DIA-63) asks Rust, the owner, over an internal call; it never writes canvas state itself.
  5. To go back, the same steps in reverse: Rust drains its requests and writes, and the previous release starts Node as the owner, which loads every canvas from Postgres at boot. No data changes in either direction.

## Alternatives rejected

- Node keeps writing and Rust asks Node for every write (ADR 0017 as it stands). Rejected: the goal is a server without Node; each such route still depends on it.
- Both servers write the same tables directly. Rejected: Node's memory and Rust's would overwrite each other, and row locks or triggers cannot tell the other server's memory to reload.
- An outbox, a change feed or replication between the servers. Rejected: a second moving part and delay, for data that already shares one Postgres, and all of it would be removed at step 8.
- Moving one canvas at runtime between Node and Rust, with a lease. Rejected for now: coordination code and failure modes that exist only during the migration; a restart with the setting flipped does the same with a few seconds without canvas writes.
- Several Rust replicas owning different canvases behind a load balancer. Rejected: Diazo runs as one server today; it would add a distributed failure mode before there is a reason for one.

## Consequences

- Good: one server writes each row, so the two memories cannot overwrite each other.
- Good: the data stays compatible in both directions; rolling back is redeploying the previous release.
- Good: simple writes leave Node entirely, with no hop through it, so steps 4 and 5 make the Rust server useful every day.
- Good: removing Express at step 8 deletes Node routes and their calls to Rust, with no data move.
- Bad: until step 8, Node routes that still touch a Rust-owned canvas need an internal call to Rust, as `/internal/rooms` does in the other direction today.
- Bad: a table family moves in one release; its setting is turned on only once the comparison tests for that family pass.
- Bad: a handover cuts rooms and refuses canvas writes for a few seconds, as a restart does today.
- Bad: Rust must reproduce Node's validation, error messages and sealed-secret format (`server/secretBox.ts`) exactly while both exist; the comparison tests are the guard.
- Bad: Node's write-through queue must be drained before a handover; skipping it would lose the last edits still in Node's memory.

## Confirmation

- Each moved write route has a comparison test that sends the same request to both servers on the same Postgres: equal status, headers and body, and equal rows in every table it writes. A refused or broken request writes no row.
- Rust write SQL may only target tables on the Rust-owned list; the list grows with each ticket, and canvas tables are absent until DIA-59. A CI check fails on an unknown table.
- `server/store.ts` is the only writer of canvas tables until the canvas setting flips; after it, the Rust canvas store is.

## Results of the real instance

Not in yet: the week runs until 2026-12-31. The numbers are added here before acceptance, read against the thresholds fixed before the results:

- lost edits: to add;
- unexpected stops of Rust: to add;
- unexplained errors: to add;
- p95 `edit` of Rust against the Node-only twin: to add.

## What would make us change our mind

Any one of these results of the real instance, or the same seen on a real user before step 6, stops the migration there: Node stays the server, the Rust routes are turned off, and steps 4 to 8 do not start.

- any lost edit;
- any unexpected stop of Rust;
- any unexplained error;
- a p95 `edit` more than 5 ms above the Node-only twin over the same period.

The periods of announced test load and the Mac crash of the week are named with the results and excluded from the latency comparison, as the thresholds decided before the week.

## Confidence

Medium. Revisit if the real instance misses a threshold, or if the canvas flip at DIA-59 needs a handover without a restart.

## Links

- [ADR 0017](0017-try-rust-for-the-backend-one-route-at-a-time.md), amended on writes and canvas ownership by this one
- [ADR 0018](0018-ship-postgres-when-no-database-is-configured.md), Postgres shipped with Diazo
- [Backend baseline](../performance/backend-baseline.md) and [benchmarks](../../benchmarks/README.md)
