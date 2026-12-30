# Runbook: measure a 50-person room

How to compare the Rust canvas owner (`CANVAS_OWNER=rust`) with a Node-only twin on a synthetic 50-person room, without touching the live instance or real data. Read by anyone running the DIA-60-10 room measure.

Status: first written 2026-12-30 for DIA-60-10 (volet A). The real-data copy trial (volet B) is separate and needs Yoni's explicit consent; this runbook uses only the synthetic canvas it seeds.

## What the measure runs

- `benchmarks/room50.ts` seeds one canvas: 4 pages, 500 frames of 20 KB HTML (~10 MB), 40 tokens, 4 guidelines, 4 guides and 20 comments, with 50 accounts and one session per account.
- A pass warms up 10 s, then runs 90 s of recorded load with all 50 WebSocket clients in the room:
  - cursors, viewports, occasional `editing` and `frame:drag`;
  - concurrent PATCHes on 4 hot frames (seven workers, one field each), PATCHes on cold frames (four workers with disjoint frame sets), creates and deletes;
  - page add / background / remove, guide put / delete, token add / update / delete, guideline content / metadata, canvas comments and replies;
  - HTTP PATCH of frame HTML once a second as `agent-substitute`: a stand-in for the agent edit of DIA-60-9, clearly labelled **outside the agent**;
  - bursts of `frames:load` (eight clients at once, half by `pageId`, half by `frameIds`), about every 15 s;
  - two reconnect waves at the end: 25 clients, then all 50.
- Each pass checks the final state: API against expected values, PostgreSQL against API (`canvases.pages`, `canvases.guides`, every `frames` row including its full HTML, `design_tokens` and `guidelines`), every one of the 50 client shadows against API, and the latest comments through a fresh `init`. Comments and frame history are checked through the API and room `init`, not row by row in PostgreSQL. Every pass must be given `--pg-url`; the report refuses a pass without a PostgreSQL check.
- Metrics: HTTP edit latency (request to response), broadcast latency from the HTTP acknowledgement to the last of the 50 clients (negative means every client had it before the acknowledgement; the same file also reports request start to last client), presence fan-out from send to last peer, `join`/`init` latency, `frames:load` latency, Postgres connections and active queries sampled from `pg_stat_activity`, Rust owner queue depth and wait from `/internal/canvas-owner/health`, CPU and RSS of the Node and Rust processes via `ps`, and missing deliveries or errors.
- Thresholds fixed before the passes: zero confirmed edit lost or differing, zero unexplained error, HTTP edit p95 at most the Node-only twin + 5 ms, broadcast p95 at most the twin + 5 ms, zero 503 outside a drain, no unexplained Postgres pool timeout. The report compares medians over repeated passes and shows every pass value.
- Comparability rule for the shared Mac: a pass is kept only when the sampled 1-minute load average during it stays at or below 12 on the 12-core machine (`machine.loadDuringMax1`). A pass above that is set aside and replaced, not averaged with the others. In the DIA-60-10 report the retained passes peaked at 7.2–9.7 and one Rust pass at 17.56 was set aside.

## Isolation rules

- Never run this against the live instance, `~/diazo`'s live data, or DIA-48 on ports 4400/4401. Use a disposable worktree, a disposable Postgres container bound to `127.0.0.1:45432`, and separate data directories.
- Ports: `4532` seed, `4530` Rust owner, `4531` Node-only twin. Each instance has its own database, data directory and `versions` file.
- Start every copy with `env -i` so keys from your shell do not reach it; `SMTP_HOST` is empty and model endpoints point to a closed loopback port, so nothing goes out. `BETTER_AUTH_SECRET` is a fixed throwaway value for this disposable copy; the canvas versions secret is generated at random into a mode-600 file and never printed. The database listens only on loopback with trust authentication.
- Stop only by the copy's own PID file and child PID. Never use a global `pkill`.

## 1. Build

```sh
cd "$REPO"                       # the disposable worktree, not ~/diazo
bun install
cargo build --release -p diazo-server
```

`REPO` is the worktree; `ROOM50` is where the copy's state, dataset and results live (for example `$HOME/diazo-room50`). Both stay on disk until the trial is merged.

## 2. Start the disposable Postgres and helper functions

```sh
export ROOM50="$HOME/diazo-room50"
export REPO="$PWD"
export TSX=$(cd "$REPO" && node --input-type=module -e "console.log(import.meta.resolve('tsx'))")
export PG="postgres://postgres@127.0.0.1:45432/postgres"
export BETTER_AUTH_SECRET=room50-copy-only-secret-not-for-production
mkdir -p "$ROOM50/results"

docker rm -f diazo-room50-pg 2>/dev/null || true
docker run -d --name diazo-room50-pg -p 127.0.0.1:45432:5432 \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine
i=0
while ! docker exec diazo-room50-pg pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do
  i=$((i+1)); [ "$i" -le 120 ] || { echo "Postgres did not start" >&2; exit 1; }; sleep 0.5
done
for db in diazo_room50_seed diazo_room50_rust diazo_room50_node; do
  psql "$PG" -q -c "drop database if exists $db with (force);" -c "create database $db;"
done

start_copy() { # start_copy NAME PORT OWNER(node|rust)
  name=$1; port=$2; owner=$3; dir=$ROOM50/$name
  mkdir -p "$dir"
  if [ ! -f "$dir/versions" ]; then
    node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],Buffer.concat([Buffer.from("DIAZOCV1"),require("crypto").randomBytes(64),Buffer.alloc(8*65536)]),{mode:0o600})' "$dir/versions"
  fi
  rustbin=''; [ "$owner" = rust ] && rustbin="$REPO/target/release/diazo-server"
  (
    cd "$dir"
    exec env -i PATH="$PATH" HOME="$dir" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=development PORT="$port" \
      BETTER_AUTH_URL="http://127.0.0.1:$port" BETTER_AUTH_SECRET="$BETTER_AUTH_SECRET" \
      DATABASE_URL="postgres://postgres@127.0.0.1:45432/diazo_room50_$name" \
      REQUIRE_EMAIL_VERIFICATION=false DOOP_UPDATE_CHECK=false SMTP_HOST='' \
      POSTHOG_KEY='' VITE_POSTHOG_KEY='' STRIPE_SECRET_KEY='' BILLING_ENABLED='' EMBEDDED_POSTGRES_BIN='' \
      CANVAS_OWNER="$owner" RUST_SERVER_BIN="$rustbin" CANVAS_VERSIONS_FILE="$dir/versions" \
      ANTHROPIC_BASE_URL=http://127.0.0.1:9 OPENAI_MODELS_URL=http://127.0.0.1:9/models \
      GEMINI_MODELS_URL=http://127.0.0.1:9/models CHATGPT_MODELS_URL=http://127.0.0.1:9/models \
      nohup node --import "$TSX" "$REPO/server/index.ts" >>"$dir/server.log" 2>&1 &
    echo $! >"$dir/node.pid"
  )
  i=0
  while ! curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$port/healthz"; do
    i=$((i+1)); [ "$i" -le 120 ] || { echo "$name did not answer /healthz within 60 s" >&2; exit 1; }; sleep 0.5
  done
  echo "started $name ($owner) on $port, pid $(cat "$dir/node.pid")"
}

stop_copy() { # stop_copy NAME
  dir=$ROOM50/$1; [ -f "$dir/node.pid" ] || return 0
  pid=$(cat "$dir/node.pid"); child=$(pgrep -P "$pid" diazo-server 2>/dev/null || true)
  kill -TERM "$pid" 2>/dev/null || true
  [ -n "$child" ] && kill -TERM "$child" 2>/dev/null || true
  i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do i=$((i+1)); sleep 0.2; done
  kill -KILL "$pid" 2>/dev/null || true
  [ -n "$child" ] && kill -KILL "$child" 2>/dev/null || true
  rm -f "$dir/node.pid"
}

restore_room() { # restore_room NAME
  name=$1
  stop_copy "$name" 2>/dev/null || true
  rm -rf "$ROOM50/$name/data" "$ROOM50/$name/assets" "$ROOM50/$name/thumbnails"
  psql "$PG" -q -c "drop database if exists diazo_room50_$name with (force);" -c "create database diazo_room50_$name;"
  docker exec -i diazo-room50-pg pg_restore -U postgres --no-owner -d "diazo_room50_$name" < "$ROOM50/seed.dump"
}
```

## 3. Seed the canvas and snapshot it

The seed runs once against the Node-only copy on port 4532. Its database is then dumped and restored into both twins before every pass, so Rust and Node start from identical rows.

```sh
start_copy seed 4532 node
cd "$REPO"
npx tsx benchmarks/room50.ts seed --base http://127.0.0.1:4532 --out "$ROOM50/dataset.json"
stop_copy seed

docker exec diazo-room50-pg pg_dump -U postgres -Fc diazo_room50_seed > "$ROOM50/seed.dump"
```

The seed writes `dataset.json`: canvas and frame ids, pages, 50 accounts and the test password. It uses only the synthetic content generated by the script.

## 4. Run the passes

Restore and restart only the target of each pass from the dump; the other copy may stay up idle. Repeat at least three passes per side, interleaved (Rust, Node, Node, Rust, Rust, Node), so machine drift hits both sides. Each pass takes about two minutes (10 s warmup, 90 s load, reconnect and checks). Do not run another build or test on the Mac during passes; a pass above the load rule above is set aside and replaced.

```sh
cd "$REPO"
for name in rust node; do
  restore_room "$name"
  port=4531; set --
  if [ "$name" = rust ]; then
    port=4530
    set -- --versions-file "$ROOM50/rust/versions" --binary "$REPO/target/release/diazo-server"
  fi
  start_copy "$name" "$port" "$name"
  sleep 1
  # A failing criterion exits 1; keep going to collect every pass.
  npx tsx benchmarks/room50.ts run \
    --base "http://127.0.0.1:$port" --mode "$name" \
    --dataset "$ROOM50/dataset.json" --out "$ROOM50/results/$name-1.json" \
    --duration 90 --warmup 10 \
    --node-pid "$(cat "$ROOM50/$name/node.pid")" \
    --commit "$(git rev-parse HEAD)" \
    --pg-url "postgres://postgres@127.0.0.1:45432/diazo_room50_$name" "$@" || true
done
```

The loop works in both zsh and bash. Change the result suffix (`$name-2.json`, `$name-3.json`) for each pass, or run the Rust and Node blocks in the interleaved order you chose. Each result records `build.commit` and, for the Rust pass, `build.binary` with its SHA-256. The Node-only twin is started with `CANVAS_OWNER=node` and no `RUST_SERVER_BIN`; the Rust owner is started with `CANVAS_OWNER=rust` and the release binary.

## 5. Compute the comparison

```sh
npx tsx benchmarks/room50.ts report \
  --rust "$ROOM50/results/rust-1.json,$ROOM50/results/rust-2.json,$ROOM50/results/rust-3.json" \
  --node "$ROOM50/results/node-1.json,$ROOM50/results/node-2.json,$ROOM50/results/node-3.json" \
  --out "$ROOM50/report.md"
```

The report gives, per metric, the median and every pass value for Rust and Node, the delta and the threshold result; then each criterion with its detail. It exits 1 when a criterion fails, which is a result of the measure, not an execution error. Raw files stay in `results/` for audit.

## 5b. With real agent edits (volet B)

`--agent-runs N` replaces the `agent-substitute` worker with N real agent runs through DIA-60-9 (a queued card, the runner's canvas tools, the same owner queue as the other edits). No external model call is made: `benchmarks/room50AgentStub.ts` is a local test model.

1. Add the test model and runner settings to the instance environment (`start_copy`): `DOOP_AGENT_PROVIDER=anthropic ANTHROPIC_API_KEY=stub ANTHROPIC_BASE_URL=http://127.0.0.1:4569 RESIDENT_TASK_LIMIT=1 DOOP_RUNNER_LEASE_MS=1200`.
2. After restoring the pass's database and before starting the instance, queue the runs (one card per payer from `dataset.users`, oldest first; two hot frames): `npx tsx benchmarks/room50.ts queue-agent --pg-url "$PG_BASE/diazo_room50_rust" --dataset "$ROOM50/dataset.json" --count 2`. The boot sweep picks them up and waits at the stub.
3. Start the stub before the instance, with the same gate folder the bench will write to: `npx tsx benchmarks/room50AgentStub.ts --port 4569 --gate-dir "$ROOM50/gates" &`.
4. Run the pass with `--agent-runs 2 --agent-gate-dir "$ROOM50/gates"` (plus the usual arguments). During recording the bench opens each run's gate at 20 % and 60 % of the duration; each reply is `edit_frame_html` on a hot frame. The result gains `agentRuns`: release → DB commit, release → last of the 50 clients, run state, delivered clients, and the report adds the two agent latency rows and a criterion that every run finished with its edit at 50/50 clients.
5. Stop the stub with its own PID with the instance.

Timing differs by owner: Node broadcasts `frame:updated` and then writes the frame to Postgres in its debounced write log, while Rust commits first and broadcasts after. The two `Agent edit released → …` rows therefore measure different instants in each mode; compare each side with its own row, not one across modes.

The warmup covers the queued run reaching the stub; runs are released only while recording, so a slow boot does not shift the schedule. Under `CANVAS_OWNER=rust` the public run routes stay off, so queuing in Postgres before the start is the harness path.

## 6. Clean up

```sh
stop_copy rust; stop_copy node
docker rm -f diazo-room50-pg
```

Keep `dataset.json`, `results/`, `report.md` and the copy path until the work is merged, then delete `$ROOM50`. Nothing here touches the live instance, its database or its storage.

## Limits to state with the numbers

- Without `--agent-runs`, `agent-substitute` is an HTTP PATCH of frame HTML sent by a regular session, not the agent. With `--agent-runs`, the real DIA-60-9 path runs on the local test model (not a live model provider). The real-data copy trial is volet B's other half.
- The canvas is synthetic: no uploaded assets, storage or external integrations; delivery to 50 in-process sessions on loopback is not a browser on 50 machines.
- Rust owner memory bytes come from `/internal/canvas-owner/health`; Node exposes no equivalent per-canvas byte counter, only its process RSS.
- `pg_stat_activity` totals include idle Node auth connections beside the Rust pool of five; read the active maximum and the owner queue counters together.
- Broadcast latency is measured from the HTTP acknowledgement, which the server sends after the commit and the enqueue of the broadcast; a negative value means the last client received it before the caller got its acknowledgement. The request-start-to-last-client p95 is in the same file for comparison.
- The shared Mac is not a quiet machine. Check each JSON's `machine.loadBefore`, `loadAfter` and `loadDuringMax1` against the comparability rule (peak 1-minute load at most 12 here); a pass set aside for that reason stays in `results/` and is not averaged.
- The empty-component repair (DIA-75, PR #91) is not active under `CANVAS_OWNER=rust`; it is listed in the DIA-60-10 report as a known limit.
