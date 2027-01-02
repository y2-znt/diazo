# Runbook: give all canvases to Rust or back to Node

How to preflight, drain, flip `CANVAS_OWNER`, return to Node and recover after a Rust crash. Read by anyone operating a Diazo copy during the migration.
Status: first written 2026-12-30 for DIA-60-8. **Never run this on the live instance from DIA-60-8**; the real flip waits for the copy trial and go/no-go of DIA-60-10.

## Purpose

- Open this when a copy is ready for the round trip Node to Rust and back, or when a copy running with `CANVAS_OWNER=rust` must return to Node.
- `CANVAS_OWNER` has two values, `node` (default) and `rust`, read at startup only. It applies to every canvas at once: no per-canvas choice, no mixed ownership and no rolling update.
- With `CANVAS_OWNER=rust`, Node must also have `RUST_SERVER_BIN` and `DATABASE_URL` (or it refuses to start). Rust owns the canvas tables and routes, the native room and verified drain. Node hydrates no canvas, writes no canvas table, starts no canvas repair or canvas tick, and answers 503 on every route Rust owns, even when it takes the public port after Rust dies.
- With `CANVAS_OWNER=node` (or unset), behaviour is unchanged from before this setting.

## Before the flip

1. Stop anything that is not part of Diazo or is still writing canvas rows outside the process: workers, speech and render recoveries, webhooks, automations, thumbnails, library jobs. The Node drain refuses active runs (`queued`, `running`, `needs_input`).
2. Keep one owner process per side. There is no rolling update, no second replica, no automatic restart of Rust in owner mode.
3. Set the variables for the copy (example values; use the copy's own database, never the live one):

```sh
export BASE_URL=http://127.0.0.1:4400
export CANVAS_VERSIONS_FILE=/run/diazo-copy/canvas-versions
export DATABASE_URL=postgres://postgres@127.0.0.1:5433/diazo_copy
export BETTER_AUTH_URL=http://127.0.0.1:4400
export DIAZO_SERVER_BIN=target/release/diazo-server
```

### Preflight

Rust reads every canvas exactly as the owner would load it.

```sh
scripts/canvas-owner.sh preflight
# Expect: {"ok":true,"canvases":N,"refused":[]} and exit code 0
```

- Any refused canvas (`legacy-comment-anchors`, `interrupted-comment`, `orphan-frame`, `unsupported-shape`, `unsupported-text`) stops the flip: fix it with Node owning the copy first (normal Node boot repairs frames and legacy anchors), then run preflight again.
- A read error or a refused list makes the command exit non-zero; do not continue.

## Flip to Rust

1. Run the copy with `CANVAS_OWNER=node` (or unset) and let it become healthy. No canvas write may be in flight.
2. Set the stop and start commands for the copy. They must stop **both** Node and Rust of this copy only, then start the new pair. Never use a broad `pkill -f` on `server/index.ts` or `diazo-server`: it can kill the live instance on the same machine. Stop by the copy's own PID file, or by its own service, and let the script wait until the public port is closed:

```sh
# Start the copy once with its own PID file:
#   (cd /path/to/diazo-copy && exec nohup node --import tsx server/index.ts >>/tmp/diazo-copy.log 2>&1 & echo $! >/tmp/diazo-copy-node.pid)
export STOP_CMD='kill -TERM "$(cat /tmp/diazo-copy-node.pid)"; while kill -0 "$(cat /tmp/diazo-copy-node.pid)" 2>/dev/null; do sleep 0.2; done'
export START_CMD='(cd /path/to/diazo-copy && exec nohup node --import tsx server/index.ts >>/tmp/diazo-copy.log 2>&1 & echo $! >/tmp/diazo-copy-node.pid)'
```

`exec nohup node ... &` makes `$!` the Node PID itself, not the subshell PID. Node started with `RUST_SERVER_BIN` stops its Rust child on `SIGTERM`. With a service manager, use that copy's unit instead, for example `STOP_CMD='systemctl stop diazo-copy'` and `START_CMD='systemctl start diazo-copy'`; `CANVAS_OWNER` is passed to `START_CMD` by the script.

The script waits until the public port no longer answers; it cannot inspect process state. A closed port is not proof that every process is dead: `STOP_CMD` must really stop both Node and Rust of this copy (PID or service), and no other process may take the port. If the old server still answers after `CANVAS_OWNER_STOP_SECONDS`, the script refuses to start another owner.

3. Export `CANVAS_OWNER=rust`, `RUST_SERVER_BIN` and `DATABASE_URL`, then run:

```sh
scripts/canvas-owner.sh flip-to-rust
# Expect: {"ok":true} from the Node drain, then "Rust owns every canvas at http://127.0.0.1:4400"
```

What the command does, in order:

- preflight (above);
- `POST /internal/canvas-drain` on Node with the secret from `CANVAS_VERSIONS_FILE`. On `200 {"ok":true}` Node stops taking non-read requests (503), flushes debounced frame writes and version writes, waits for every write, runs and job, and stays closed until restart;
- on `503 {"ok":false,"failed":[...]}` Node stays the owner and replays blocked writes: fix the listed tables and start over, or restart with `CANVAS_OWNER=node`;
- `STOP_CMD`, then wait until the public port no longer answers, then `START_CMD` with `CANVAS_OWNER=rust`;
- the script checks that the old owner's port is closed (not the process table; `STOP_CMD` must stop both processes) before starting; if it still answers after 30 s the script refuses to start another owner;
- the new owner is checked after the start: `/healthz` answers 200, Rust's `/internal/canvas-owner/health` answers 200 and `/api/canvases` does not answer 503.

A flip is all or nothing: never start the new Node while the old Node or Rust from the node side is still running.

## Return to Node

With Rust owning the canvases, the Rust owner keeps every confirmed edit in Postgres before answering. It has no pending journal to flush, only queues that must be empty and no uncertain canvas.

```sh
export CANVAS_OWNER=node
scripts/canvas-owner.sh return-to-node
# Expect: {"ok":true} from the Rust drain, then "Node owns every canvas at http://127.0.0.1:4400"
```

What the command does:

- `POST /internal/canvas-drain` on Rust (loopback, shared secret). Rust stops admitting canvas mutations (503), waits up to 15 s for every canvas queue and room queue to empty, and refuses if any canvas is uncertain;
- on `503 {"ok":false,"failed":[{"table":"canvas","error":"..."}]}` Rust stays the owner and accepts writes again: find the cause, let the next request reload the canvas, and run the drain again;
- on `200 {"ok":true}` Rust stays closed to canvas mutations until it is restarted;
- `STOP_CMD`, wait for the public port to close, then `START_CMD` with `CANVAS_OWNER=node`;
- Node hydrates every canvas from Postgres and resumes normal ownership, including its start-up repairs. The script checks that `/healthz` answers, that Rust's owner health endpoint is gone (404) and that `/api/canvases` does not answer 503.

There is no `/resume` on Rust: after a successful Rust drain the only next step is the restart with `CANVAS_OWNER=node`.

## Rust died or hangs while owning

1. Make sure the Rust process is stopped or killed so it cannot come back. In owner mode Node never restarts Rust automatically: it keeps the public port and answers 503 on every owned canvas route, without serving anything from memory and without writing canvas tables.
2. Check the public port:

```sh
curl -s -o /dev/null -w '%{http_code}\n' "$BASE_URL/api/canvases"
# Expect: 503 while Node holds the port for dead Rust
```

3. Every edit Rust confirmed is already in Postgres. An in-flight write with no answer may or may not have landed; its client retries.
4. Stop the remaining Node process and start both again with `CANVAS_OWNER=node` (no drain is possible from the dead Rust). Node hydrates every canvas from Postgres.

Never start Node with `CANVAS_OWNER=node` while the old Rust owner may still be alive: two owners would write the same canvas rows.

## What is off while Rust owns the canvases

- Owned by Rust: canvas read and history, frames and versions, pages, guides, tokens, guidelines, page media, comment rows with resolve and anchor moves, Review Ink marks and reviews (draft marks, sending, mark settlement and frame status moves), chat rows and chat asks (messages, threads and worker claims), chat plan launch, board card routes, `tasks` rows and task feedback (`feedback`), canvas list and lifecycle, members, native WebSocket room, asset upload role check.
- Node answers 503 explicitly on owned routes and on non-moved features that cannot work without a canvas: runs, components and propagation, skills, references, decisions, compositions and motion, libraries and search (`/api/library`, `/api/libraries`, `/api/library-curations`), the community gallery (`/api/community`), the whole `/mcp` endpoint, home activity (`/api/home`), image descriptions (`/api/image-descriptions`), captures, exports, renders, speech (`/api/speech`), Blender (`/api/blender`), webhooks (`/api/webhooks`, `/webhooks/*`), integrations (`/api/integrations`, Linear/Slack), automations, GitHub/sync/drift/code links/dev tasks and duels, plus the design sync ingest (`/ingest`) and the local-agent and Gemini cloud MCP endpoints (`/local-agent/mcp`, `/gemini-cloud/mcp`), which write canvas frames through Node.
- Activity and decisions (DIA-214): the native room's `activity` and `decisions` init arrays are read from Postgres with Node's newest-first 100-row window, and Rust writes both tables, broadcasting `activity` and `decision` messages to the native room (never to guests). Node's `logActivity`, `captureDecision`, decision summaries and distilled markers still feed its in-memory logs for the distiller, but under `CANVAS_OWNER=rust` they are relayed to Rust's internal activity and decision endpoints, which make the writes. Canvas delete and account purge remove both tables in Rust. If either init read fails, the join is refused (close 1011) and the error is logged; if the run lists cannot be read, the join succeeds with empty `runs` and `pendingFrames`.
- Live run updates under Rust (DIA-210 follow-up): the run read routes and the room's `runs` and `pendingFrames` on join come from Postgres, but Node's live `run`, `run:event` and `run:frame` broadcasts are still sent to Node's own sockets, which are empty while Rust owns the room. A person already in the room can therefore see a run's previous state until they reconnect or reread the run; the follow-up relays those messages to the native room, removing costs for non-editors before they are sent.
- Narrow exception (DIA-60-9, DIA-210): the run execution path still runs in Node to work runs already queued (`runs`, `run_events`, `run_frames` and `agent_runs` stay written by Node; `tasks` and `feedback` moved to Rust with DIA-209), and its canvas tools read the owner's snapshot and write through the owner's queue. Workers in separate mode (`DOOP_AGENT_RUNNER=separate`) are not supported under `CANVAS_OWNER=rust` yet: keep `DOOP_AGENT_RUNNER=inline`; both Node and the worker refuse to start with that combination. With Rust in front and Node still owning the canvases, Rust answers `/agent-jobs` and owns the `agent_jobs` writes, while Node's internal job host still builds the job, runs its tools and writes run state, events and outcomes until DIA-213. Node starts the runner only once Rust answers on the public port; if Rust never starts, queued work stays queued. Rust serves the run read routes from Postgres — the canvas run list and list page, a run and its events, the replay timeline, reviewed frames, the usage report, and the room's `runs` and `pendingFrames` arrays — with the same view access, non-editor cost removal, paging, filters, counts and totals as Node. Public run write routes (`POST /api/runs/:runId/stop`, `/answer`, the review decisions and rollback) stay off until run lifecycle moves to Rust; Rust serves chat messages and threads, plan edits, reference removal, cancel, launch, board card routes, task feedback routes and ask/card retry/stop, and the worker reaches `tasks` and `feedback` through the internal task and feedback APIs. The tools for frames, pages, tokens and comment replies are bridged; component tools, agent comment resolve, decision capture and comment.resolved events on resolve, guidelines/skills writes, review person mentions and waking a resident agent on review send remain follow-ups, and the empty-component repair (DIA-75) does not run under `CANVAS_OWNER=rust`. If Rust disappears in the middle of work, the current run fails and the queue is suspended: queued runs stay queued until the server starts again with Rust back. If Rust freezes without exiting, a run in flight fails only if it needs the owner during the freeze (one that finishes its model turn meanwhile still completes). The sweep reads the owner's health before taking work and retries every 5 s: queued runs stay queued through the freeze and finish on their own once Rust resumes.
- Deleting a workspace under Rust detaches its canvases in the same Postgres transaction (`canvases.workspace_id` becomes null) and drops them from the owner's cache; the canvases return to their owners' personal spaces. After a successful Rust drain, deleting a workspace answers 503 and changes nothing until restart.
- Account deletion is refused with 503 while Rust owns the canvases (Rust can purge its tables through `POST /internal/canvas-owner/purge-user/:user`; wiring Node deletion to it is left for a later ticket).
- Signup does not create a first canvas while Rust owns the canvases.
- Node's `/internal/canvases/:id` and `/internal/canvases/:id/role` are not mounted.

## Diagnostics

```sh
scripts/canvas-owner.sh health
# Expect: JSON with budgetBytes, bytes, canvases, loads, evictions, reloadsAfterDoubt, uncertain, queues
```

- `uncertain` above 0 blocks a Rust drain until the next request to that canvas reloads it, or the process restarts.
- `queues.depth` stays above 0 when a canvas task is stuck; check Postgres latency and the drain timeout.
- A Node log line `[canvas-owner]` or a 503 on a canvas route while Rust is alive points at the drain state, the Node 503 gate or the write audit; the tests `tests/rustParityCanvasOwnerMode.test.ts` and `tests/canvasOwnerMode.test.ts` cover the contracts.
