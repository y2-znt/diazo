# 0019. Let Rust write to Postgres, with one owner per open canvas

One architecture decision for Diazo. Read by anyone, human or agent, about to change the database, the server split during the migration or the open canvases.

## Status

Accepted on 2026-12-25 by Yoni, on this fork, before the week of the real instance was over. Amends [0017](0017-try-rust-for-the-backend-one-route-at-a-time.md) on what Rust writes, who owns an open canvas, and what Node answers when Rust is down. The figures read so far, then the final numbers of the week (DIA-48, ending 2026-12-31), are under Results of the real instance. Amended on 2027-01-01 by Yoni after the week: no hard stop and no default switch; Rust stays in trial on the instance and a short re-measure on the current build decides, as below.

## Context

[ADR 0017](0017-try-rust-for-the-backend-one-route-at-a-time.md) had Rust read and Node write every row. Yoni decided on 2026-12-23 that the server ends in Rust only: Node stays during the migration, the web app stays in TypeScript, and the agent worker moves last (DIA-72). Two questions are left: how Rust writes, and who owns an open canvas.

Node is the source of truth of every canvas and frame metadata: `server/store.ts` keeps them all in memory, loaded at boot from Postgres, and mirrors each change without waiting for the database (`server/db/persist.ts`, `server/db/writeLog.ts`, one queue per canvas). Frame HTML is the exception: it loads per canvas and is evicted when idle. If Rust wrote the rows of a canvas Node keeps in memory, Node would not see the change and its next write would erase Rust's; the same holds the other way round. Only the server that holds a canvas may write it, and only one server at a time.

Node also mirrors workspaces and their members in memory (`server/workspaces.ts`), and canvas access reads them. It writes some tables outside its routes too: ChatGPT token refresh in `model_accounts`, `last_used_at` of agent keys, secret resealing (`server/secretBackfill.ts`), account deletion. A table whose rows Node still writes from anywhere has two writers as soon as Rust writes it.

Rust already reads Postgres (sessions, frame versions, design-doc history, canvas reads through Node) and holds the WebSocket connections of the rooms, while Node still decides everything about them. Since 2026-12-24 22:42, a real copy of Diazo runs with Rust in front of Node on port 4401 beside an identical Node-only twin, probed every 30 s for a week. On 2026-12-24, after the first trials and 15 measurements of the first probe but before the week's results with the twin, Yugi proposed these thresholds, still to be validated by Yoni: 0 lost edits; 0 unexpected stops of Rust (the SIGKILL of 2026-12-24 21:28 UTC was a planned test); 0 unexplained errors; p95 `edit` at most 5 ms above the Node-only twin. The week tests Rust in front for reads and rooms while Node writes everything; it does not test Rust writing nor a handover of ownership.

## Decision

**Rust writes to Postgres itself; one server owns each table and each open canvas at a time; a route Rust owns is answered only by Rust.**

- **Rust writes directly.** A route that moves to Rust checks the session and the rights, validates, and writes the same Postgres tables in one transaction, with the same response as Node. No shadow table, no change feed, no call to Node to write. The Node handler of the route stops being called in the same change.
- **One writer per table, from every entry point.** While both servers run, each table has exactly one server that writes it, and one list in the repository names that server. Routes, timers, jobs and background tasks all count: `model_accounts` has Node's token refresh and account deletion, `agent_keys` its `last_used_at` touch, every sealed column its reseal, `workspaces` and `workspace_members` Node's in-memory copy read for canvas rights. A table moves to Rust only in a change that also moves or stops every Node writer of it, or makes it ask Rust instead. So DIA-56 waits until Node no longer mirrors workspaces and members (or asks Rust), and DIA-55 moves, with the tables it starts with, the background writes those tables have on Node. Every ticket names the writers of the tables it moves.
- **A write never changes hands halfway, and a route belongs to Rust once Rust owns the data it reads or writes.** A write route Rust answers commits or rolls back before answering; it is never passed to Node once Rust has begun writing. For a route whose tables Rust owns, Node never answers it, reads included, from its own memory: if Rust is down or fails, Node answers 503. In particular, with `RUST_SERVER_BIN`, Node taking the public port back when Rust stops refuses every such route with 503 instead of serving it with stale memory. While Node still owns the data a read uses (the canvas route today), ADR 0017's fallback stays as it is: Rust serves what it can and leaves every refusal and every doubt to Node. This amends ADR 0017's "Node answers when Rust cannot" only for routes whose data Rust owns.
- **One owner per open canvas.** The owner is the one server process that holds the canvas in memory as the truth: it applies edits one at a time in a task per canvas, decides its room, broadcasts, and writes its rows to Postgres in order. No other process writes that canvas or decides its room. Rust confirms a modification only after its transaction is committed in Postgres: there is no acknowledged edit waiting in memory. A request that got no answer may or may not have been committed; one that got a success answer is in Postgres. In the end state Rust owns every open canvas: it loads one from Postgres on first request or connection, keeps it while it is used, and evicts it once it is not needed. Diazo stays a single server process, as Node is today.
- **From one owner to the other, and back.** During the migration all canvases have the same owner, and ownership moves only at a restart with a deployment setting, never per canvas nor while requests are in flight:
  1. Before the canvas tickets (DIA-59 to DIA-63), Node owns every canvas; the setting is off.
  2. Node drains, verified: it stops taking canvas writes and new work (agent runs, jobs), flushes debounced frame writes, version writes and run frames (`persist.flush`, `flushRuns`, `flushRunFrames`), then waits until every write is confirmed landed and none was refused. The existing shutdown path is not enough: `flush` ignores failed writes, `ordered()` lets a write go after 10 s and tracks nothing without `DATABASE_URL`, and shutdown force-exits after a delay. If any write stays unconfirmed or failed, the handover is cancelled and Node stays the owner.
  3. Flip: restart with the setting (`CANVAS_OWNER=rust`, off by default). Node serves no canvas route any more; rooms close and clients reconnect to Rust. Rust loads each canvas from Postgres on first use; its task is the only owner.
  4. A Node route, job or timer that still touches a canvas after the flip (those moved by DIA-60 to DIA-63) asks Rust, the owner, over an internal call; it never writes canvas state itself.
  5. Back, planned: while Node's code for the domain is still in the tree, turn the setting back; once it is removed (DIA-70), redeploy the last release that had it. Either way, restart with the same verified drain on Rust's side: finish open requests, confirm every write landed, and stay the owner if one did not. Node starts and loads every canvas from Postgres at boot. No data changes. Node can be the owner again as long as migrations are additive and keep what that release reads.
  6. Back after a crash or a hang of Rust: first make sure the Rust process is stopped or killed, so it cannot come back, then start Node as the owner with the setting. Every edit Rust confirmed is already in Postgres. A write that was in flight without an answer may have been committed or not; its client retries as after any cut connection. No confirmed edit is lost.

## Alternatives rejected

- Node keeps writing and Rust asks Node for every write (ADR 0017 as it stands). Rejected: the goal is a server without Node; each such route still depends on it.
- Both servers write the same tables directly. Rejected: Node's memory and Rust's would overwrite each other, and row locks or triggers cannot tell the other server's memory to reload.
- An outbox, a change feed or replication between the servers. Rejected: a second moving part and delay, for data that already shares one Postgres; it would also have to tell Node's memory to reload, and all of it would be removed at DIA-70.
- Moving one canvas at runtime between Node and Rust, with a lease. Rejected for now: coordination code and failure modes that exist only during the migration; a restart with the setting flipped does the same with a few seconds without canvas writes.
- Keeping Node as automatic fallback for routes whose data Rust owns. Rejected: a second owner with stale memory would answer them; 503 until Rust returns or the setting is turned back loses nothing that was confirmed.
- Several Rust replicas owning different canvases behind a load balancer. Rejected: Diazo runs as one server today; it would add a distributed failure mode before there is a reason for one.

## Consequences

- Good: one server writes each row, so the two memories cannot overwrite each other.
- Good: the data stays compatible in both directions; rolling back is redeploying or flipping the setting back.
- Good: a confirmed edit is in Postgres, so a crash of Rust loses no acknowledged edit.
- Good: simple writes leave Node entirely, with no hop through it, so DIA-55 and its successors make the Rust server useful every day.
- Good: removing Express at DIA-70 deletes Node routes and their calls to Rust, with no data move.
- Bad: until DIA-70, Node routes that still touch a Rust-owned canvas or table need an internal call to Rust, as `/internal/rooms` does in the other direction today.
- Bad: a table moves only with all its Node writers, so some tickets are larger or come later than their place in the list (DIA-56, parts of DIA-55).
- Bad: a route whose data Rust owns returns 503 while Rust is down, even though Node runs; before, Node answered it.
- Bad: every edit to a Rust-owned canvas waits for its commit in Postgres before the answer, one round trip more per edit; DIA-59 measures it.
- Bad: a handover cuts rooms and refuses canvas writes for a restart's length, as a restart does today.
- Bad: Rust must reproduce Node's validation, error messages and sealed-secret format (`server/secretBox.ts`) exactly while both exist; the comparison tests are the guard.
- Bad: the handover depends on a verified drain that Node does not have yet; it must exist before DIA-59 and the existing shutdown path cannot stand in for it.

## Confirmation

- Each moved write route has a comparison test that sends the same request to both servers on the same Postgres: equal status, headers and body, and equal rows in every table it writes. A refused or broken request writes no row. Node reads rows Rust wrote, and the other way round.
- One ownership list in the repository (`server/db/tableOwners.ts`) names, for each table, the server that writes it. A CI check (`tests/tableOwners.test.ts`) derives the tables each server writes from its code (Rust's SQL, Node's insert, update and delete calls) and fails on a table not listed for that server. Canvas tables stay with Node until DIA-59.
- Before the canvas flip (DIA-59), on a copy of real data: Node owns the copy, the setting flips to Rust, several people edit, save and comment, then it flips back to Node and they edit again. Every row and every API answer is compared with the expected state; one differing or lost row stops the flip. The trial also kills Rust with SIGKILL in the middle of a burst of edits and starts Node as the owner: every edit that received a success answer is in Postgres and served by Node.
- The real-instance week and the short re-measure on the current build are read against the same thresholds: 0 lost edits, 0 unexpected Rust stops, 0 unexplained errors, p95 `edit` at most 5 ms above the Node-only twin. The figures of the week are below.

## Results of the real instance

The week runs until 2026-12-31. It covers Rust in front for reads and rooms, Node writing everything; its limits are that it does not test Rust writes nor a handover.

Read so far, on 2026-12-25 evening (20 h since the start, 13.8 h measured; measures in the DIA-48 folder, `week-diazo.jsonl` and `week-twin.jsonl`):

- lost edits: 0, on both instances;
- unexpected stops of Rust: 0; Rust was absent from no measure;
- unexplained errors: pending. No timeout and no failed probe start during the heavy test load of DIA-54 (24/12 22 h 50 to 25/12 1 h) nor around the Mac crash of 25/12 at 0 h 25, which cut measures for 5 min and failed 6 probe starts at 0 h 27. Both instances timed out on 25/12: one request on Rust at 3 h 31, two on Node at 3 h 43 and 4 h 02, then both sides from 10 h 22 to 10 h 26, on waking from the night (no measure from 4 h 02 to 10 h 22), requests hung for minutes and one name lookup failed on Node; 6 probe starts failed at 10 h 30. Rust's log also counts 9 sessions left to Node because the database did not answer in time (3 h 26 to 3 h 31, 10 h 18 to 10 h 25). None lost an edit. Their cause is sorted on the final read;
- p95 `edit` of Rust against the Node-only twin: +68.4 ms over the whole period so far, and +73.9 ms on the comparable periods so far (outside the heavy test load and the Mac crash). The threshold of +5 ms is missed on both readings today; the final figures are added on 2026-12-31, and Yoni accepted the decision while the week continues;
- periods of heavy test load and the Mac crash of the week: to detail on 2026-12-31, with the numbers with and without them. They were not fixed as exclusions before the week.

### Final read, 2026-12-31

From 2026-12-24 21:41 to 2026-12-31 21:35 UTC (168 h; measures in the DIA-48 folder, `week-diazo.jsonl` and `week-twin.jsonl`, thresholds in `SEUILS.md`):

- coverage: 17,244 readings recorded, including 9 failed probe starts, so 17,235 measurements for 20,148 expected (85.5 %, about 144 h); 19 wake-ups from sleep (18 on the twin);
- 0 lost edits: held, on both sides; 0 dropped connections and 0 edits not received live;
- 0 unexpected stops of Rust: held; Rust was absent from no measure. Three Mac restarts stopped both instances with their databases and are set aside, as their cause is outside Diazo: the panic of 2026-12-25 around 00:25, a restart on 2026-12-25 at 10:27 and an abrupt one on 2026-12-30 at 17:59, not explained further (Paris time). They account for the 9 failed probe starts (5, 1 and 3). The planned SIGKILL of 2026-12-24 21:28 UTC came before the week;
- 0 unexplained errors: held, on this reading: timeouts and connection errors hit both sides on the morning of 2026-12-25 (Paris time), in two groups. From 03:26 to 03:43 the Mac was awake, but its disk was very slow: both separate Postgres servers took about 33 s to sync a checkpoint around 03:28. What slowed the disk is not known. From 04:02 to 10:26 the errors surround the Mac's sleep and wake-up (one socket error on Rust, one name lookup failure on Node). Rust's log counts 9 sessions left to Node because the database did not answer; none lost an edit;
- p95 `edit` at most 5 ms above the Node-only twin: missed. 18.8 ms against 9.6 ms over the whole week (+9.2 ms), and 18.4 ms against 9.4 ms on the comparable periods (+9.0 ms, outside the heavy test load of DIA-54 and the Mac panic). The threshold is missed with and without those periods.

Other readings: p95 `open` 8.9 ms Rust against 15.3 ms Node (Rust faster), `openAfterEdit` 8.3 against 8.6, `live` 16.4 against 10.1, `home` 7.4 against 5.2; medians `open` 4.2 against 8.6, `edit` 10.3 against 5.0, `live` 8.8 against 5.3, `home` 3.6 against 2.1. Rust adds a median 10 MB (p95 11) to Node's 180 MB (p95 182); the Node-only twin uses 177 MB. Memory is not one of the thresholds.

Limits: the probe was the only load, once every 30 s; the application logs are almost empty, so the week shows no real use outside the probe. The week before was not measured: the Node-only twin is the reference. The heavy test load of DIA-54 (2026-12-24 22:50 to 2026-12-25 01:00, Paris time) and the Mac panic (2026-12-25 around 00:25) were not fixed as exclusions before the week; both readings are above. Coverage depends on the time the Mac was awake. The week only tests Rust in front for reads and rooms while Node writes everything: it does not test Rust writing nor a handover of ownership. The measured image is `b2b75c62` from 2026-12-24, which predates the `CANVAS_OWNER` setting. PR #105 (merged 2026-12-31) speeds up edits only when Rust owns the canvas, so it does not explain this miss. With Rust as owner, under the room-50 load, DIA-200 gives p95 `edit` 5.08 ms for Rust against 6.43 ms for Node on host Postgres 18, but about 6 to 10 ms above Node on Docker Postgres on macOS. Neither figure compares with this week. The figures above stay what the old build measured.

Read against the thresholds, three hold and the p95 `edit` threshold is missed on the comparable periods too. On 2027-01-01 Yoni decided not to apply a hard stop there and not to switch Rust on by default: see What would make us change our mind.

## What would make us change our mind

Yoni decided on 2027-01-01, after the DIA-48 week: no hard stop, and no switch to Rust by default.

- Rust stays in trial in front of Node on the DIA-48 instance, the Rust code stays in place, and `CANVAS_OWNER` stays `node` by default.
- The re-measure starts on 2027-01-02, for 3 to 4 days, on the current build: `chore/rust-backend` at `365350d4` (2026-12-31), which already includes PR #105 (`51ff4f86`). It runs on the DIA-48 instance and its Node-only twin, with some real use if possible.
- The montage is the DIA-48 one: Node writes and owns every canvas; Rust sits in front for reads and rooms. PR #105 speeds up edits only when Rust owns the canvas, so it does not change this montage; the re-measure tests the current build of Rust in front of Node.
- The thresholds stay the same: 0 lost edits, 0 unexpected Rust stops, 0 unexplained errors, and p95 `edit` at most 5 ms above the Node-only twin. The p95 is read on the comparable periods (both instances measured, outside heavy test load and Mac restarts); the other three count over the whole period, and a failure whose cause is established outside Diazo is set aside with its reason. The same failures seen on a real user before DIA-59 also stop the migration.
- The tickets keep going during the re-measure. If it misses a threshold again, the migration stops there: Node stays the server, the Rust routes are turned off, and no further ticket starts.

A failed round-trip trial on a copy (Confirmation, DIA-59), a write that cannot be confirmed landed, or a handover that does not complete, stops the flip and leaves the canvas owner as it was.

## Confidence

Medium. The DIA-48 week missed the p95 `edit` threshold on the old build; the short re-measure on the current build decides whether the migration continues. Revisit if the canvas flip at DIA-59 needs a handover without a restart.

## Links

- [ADR 0017](0017-try-rust-for-the-backend-one-route-at-a-time.md), amended on writes, canvas ownership and the fallback by this one
- [ADR 0018](0018-ship-postgres-when-no-database-is-configured.md), Postgres shipped with Diazo
- [Backend baseline](../performance/backend-baseline.md) and [benchmarks](../../benchmarks/README.md)
