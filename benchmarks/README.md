# Backend benchmarks

Measures what an HTTP request costs on the backend today, so a later change (or
rewrite) can be compared with real numbers.

Needs `bun install`, Node 22.19 or later, `git`, and `ps` (macOS) or `getconf` and `/proc`
(Linux).

```sh
bun run bench:http            # full run: 10 s warmup, 5 runs of 30 s, about 35 minutes
bun run bench:http --quick    # smoke test, under two minutes
```

`--warmup`, `--duration` (seconds) and `--runs` override the defaults.

Each run starts its own server in production mode on an empty embedded PGlite in
a temporary directory, which is also its `HOME`, with a minimal environment:
your `.env`, `DATABASE_URL` and API keys do not reach it. It signs up a
throwaway account and creates two canvases (10 and 50 frames of 20 KB HTML).

`bun run bench:http --target http://localhost:4000` measures a server that
is already running. Local addresses only, and only `GET /healthz`: nothing is
written to it.

## Chromium render drivers

```sh
cargo build --release --manifest-path benchmarks/render/driver/Cargo.toml
bunx tsx benchmarks/render/run.ts --iterations 8 --rounds 2 --out /tmp/render.json
```

Compares driving Chromium from Rust over CDP with a small TypeScript worker called over loopback HTTP, for [ADR 0022](../docs/adr/0022-keep-a-small-typescript-render-worker.md). Protocol, fixtures, memory samples and the parity check are in [render/README.md](render/README.md).

## One route, Node and Rust

```sh
cargo build --release -p diazo-server
bunx tsx benchmarks/rustRoute.ts /healthz    # about a minute
```

Sends the same GET to the Node server and to the Rust one ([ADR 0017](../docs/adr/0017-try-rust-for-the-backend-one-route-at-a-time.md)), in turn.
`--files <folder>` copies a folder into the one both servers run in, for a route that reads files.
Compare the CPU per request: at full speed the load generator may be the bottleneck.

## Rust in front of Node

```sh
cargo build --release -p diazo-server
bunx tsx benchmarks/front.ts    # about a minute
```

Sends the same requests to the Node server directly, then through the Rust one, and reads the CPU of
each server. Median of 3 runs of 3 s on 2026-12-23, on an Apple laptop:

| Request                | Node CPU direct | Node CPU behind Rust | Rust CPU added | Median time       |
| ---------------------- | --------------- | -------------------- | -------------- | ----------------- |
| `/healthz`, 1 at once  | 50 µs           | 55 µs                | 27 µs          | 0.08 then 0.11 ms |
| `/healthz`, 50 at once | 42 µs           | 40 µs                | 27 µs          | 1.83 then 1.77 ms |
| large canvas, gzip     | 8.5 ms          | 8.3 ms               | 0.2 ms         | 13.5 then 13.8 ms |
| large canvas, plain    | 3.4 ms          | 3.4 ms               | 0.4 ms         | 13.2 then 13.1 ms |

## Sending a canvas, Node and Rust

```sh
bunx tsx benchmarks/canvas.ts    # about 80 seconds, needs the Rust toolchain
```

Two small servers send the same canvas from memory, with Express and with Rust: the whole request,
from the object to the last byte. It first checks that the JSON and the `ETag` are the same.
Neither checks a session or access rights, which the real route does. Read the runs with 4 requests at once too: with 50, Rust fills every
core, and each of its requests then costs more CPU.

## Opening a canvas over and over, Node and Rust

```sh
bunx tsx benchmarks/canvases.ts postgres://localhost:5432/empty    # about a minute, needs the Rust toolchain
```

It writes to that database: give it an empty one on this machine, and drop it afterwards.

The Node server as it is, a small Node that keeps its packed answer, and the Rust server in front,
which keeps it too, first with nobody editing, then with ten edits a second. The small Node checks
no session and no access right, the others do. The CPU of the Rust rows includes what Node spends
for them, and not what Postgres does.

Median of 3 runs of 2 s on 2026-12-23, 1 MB of JSON and 4 requests at once, on an Apple laptop:

| Server                   | Median time | CPU per request | With 10 edits a second |
| ------------------------ | ----------- | --------------- | ---------------------- |
| Node today, gzip         | 13.0 ms     | 8.8 ms          | 12.9 ms, 8.0 ms        |
| Node today, brotli       | 12.0 ms     | 5.2 ms          | 12.0 ms, 5.0 ms        |
| Node that keeps it, gzip | 0.17 ms     | 0.05 ms         | not measured           |
| Rust in front, gzip      | 0.22 ms     | 0.06 ms         | 0.22 ms, 0.07 ms       |

The gain comes from keeping the answer, not from the language.

## The history of a frame and of a design doc, Node and Rust

```sh
cargo build --release -p diazo-server
bunx tsx benchmarks/history.ts --database postgres://localhost:5432/empty --bin target/release/diazo-server    # about 80 seconds
```

It writes to that database: give it an empty one on this machine, and drop it afterwards. Without
`--bin`, Node alone.

Median of 5 runs of 2 s on 2026-12-24, 4 requests at once, on an Apple laptop that was also running
another test. CPU is per request, Node and Rust together, without Postgres:

| Read                           | Node: median, p99, CPU   | Rust in front: median, p99, CPU |
| ------------------------------ | ------------------------ | ------------------------------- |
| A version of 1 MB              | 20.3 ms, 33.9 ms, 7.5 ms | 5.3 ms, 8.4 ms, 2.3 ms          |
| 50 versions of a 20 KB doc     | 18.7 ms, 33.5 ms, 7.3 ms | 4.4 ms, 7.5 ms, 1.9 ms          |
| The list of a frame's versions | 5.3 ms, 12.0 ms, 0.66 ms | 5.4 ms, 10.5 ms, 0.77 ms        |

The list stays on Node, so its two rows are the same work: it is small, and Rust has little to gain
there. Packed, the version of 1 MB is 32 KB from Rust and 22 KB from Node, the doc 18 KB from both.

## A room, Node and Rust

```sh
cargo build --release -p diazo-server
bunx tsx benchmarks/rooms.ts --bin target/release/diazo-server    # about a minute
```

People on one canvas: one moves a cursor or edits a 20 KB frame, and the time is until the last one
hears it. Then somebody opens another canvas, of 1 MB, again and again: unchanged, then renamed just
before. Without `--bin`, Node alone.

Median of 3 runs of 1 s on 2026-12-23, on an Apple laptop. CPU is per message, for everyone
together. "Before" is the Node server when it still wrote a message once per person:

| Message            | Before           | Node alone       | Behind Rust: Node, then Rust |
| ------------------ | ---------------- | ---------------- | ---------------------------- |
| cursor, 2 people   | 0.03 ms, 17 µs   | 0.03 ms, 16 µs   | 0.07 ms, 16 + 25 µs          |
| cursor, 10 people  | 0.08 ms, 37 µs   | 0.08 ms, 33 µs   | 0.11 ms, 18 + 53 µs          |
| cursor, 50 people  | 0.30 ms, 133 µs  | 0.27 ms, 112 µs  | 0.33 ms, 25 + 187 µs         |
| edit, 2 people     | 1.70 ms, 1922 µs | 1.75 ms, 1792 µs | 1.60 ms, 1624 + 69 µs        |
| edit, 10 people    | 2.20 ms, 2391 µs | 1.74 ms, 1780 µs | 1.60 ms, 1535 + 111 µs       |
| edit, 50 people    | 5.29 ms, 6310 µs | 2.98 ms, 3735 µs | 2.45 ms, 1564 + 305 µs       |
| opening, unchanged | 7.59 ms, 6279 µs | 7.79 ms, 6532 µs | 2.03 ms, 966 + 202 µs        |

Behind Rust the work left to Node hardly grows with the room. A cursor costs more CPU in all, though:
it is too small for packing it once to make up for the second server.

Opening is fast behind Rust because it kept the canvas. Right after a change Node has to write it
again, and little is gained: renaming then opening takes 9.7 ms (8431 µs) on Node alone and 8.4 ms
(5378 + 1901 µs) behind Rust, in a later run.

## A 50-person room, Rust owner and Node-only twin

```sh
bunx tsx benchmarks/room50.ts seed --base http://127.0.0.1:4532 --out "$ROOM50/dataset.json"
bunx tsx benchmarks/room50.ts run --base http://127.0.0.1:4530 --mode rust \
  --dataset "$ROOM50/dataset.json" --out "$ROOM50/results/rust-1.json" \
  --node-pid "$(cat "$ROOM50/rust/node.pid")" --versions-file "$ROOM50/rust/versions" \
  --pg-url postgres://postgres@127.0.0.1:45432/diazo_room50_rust
bunx tsx benchmarks/room50.ts report --rust "$ROOM50/results/rust-1.json" --node "$ROOM50/results/node-1.json"
```

50 sessions in one room on 4 pages, 500 frames of 20 KB HTML, tokens, guides, guidelines and comments: cursors,
viewports, hot and cold edits, creates, deletes, page/token/guideline changes, comments, `frames:load` bursts and
reconnect waves, compared with a Node-only twin on the same restored database and separate ports. The HTML edit is an
`agent-substitute` until DIA-60-9 is in the pass. Isolation, exact commands, metrics, thresholds and limits are in
[docs/runbooks/room-50.md](../docs/runbooks/room-50.md).

## On Linux, in the Docker image

```sh
scripts/bench-linux.sh benchmarks/run.ts --quick                                      # Node alone
scripts/bench-linux.sh benchmarks/run.ts --quick --bin /usr/local/bin/diazo-server    # Rust in front
scripts/bench-linux.sh benchmarks/rooms.ts --bin /usr/local/bin/diazo-server
```

Builds the image, and runs the benchmark in it next to a Postgres that is removed afterwards. The
server and the load share 4 CPUs (`CPUS` changes it), Postgres has its own. With `--bin`, Node starts
Rust in front of itself, as `RUST_SERVER_BIN` does, and CPU and memory are those of both servers.

Median of 3 runs of 8 s on 2026-12-24. This is Linux on arm64, in a virtual machine on an Apple
laptop: compare the columns, a real server will have other numbers.

| Request, 10 at once      | Node: median, p99 | Rust in front: median, p99 | CPU per request     |
| ------------------------ | ----------------- | -------------------------- | ------------------- |
| `/healthz`               | 0.6, 2.4 ms       | 0.6, 1.9 ms                | 50 µs, then 58 µs   |
| canvas of 200 KB, gzip   | 10.8, 19.1 ms     | 0.4, 1.5 ms                | 2.0 ms, then 20 µs  |
| canvas of 1 MB, gzip     | 35.4, 53.2 ms     | 0.5, 2.5 ms                | 8.4 ms, then 24 µs  |
| canvas of 1 MB, plain    | 34.9, 53.0 ms     | 3.2, 6.7 ms                | 3.3 ms, then 99 µs  |
| writing a frame of 20 KB | 14.7, 34.5 ms     | 13.6, 49.9 ms              | 1.4 ms, then 1.6 ms |

A canvas nobody changes is what Rust keeps, so it gains the most. What Rust only passes on costs more
in all: about 15% more CPU for `/healthz` and for a write. The slowest writes were slower too, but those
runs were 19% apart.

| Message            | Node alone       | Behind Rust: Node, then Rust |
| ------------------ | ---------------- | ---------------------------- |
| cursor, 2 people   | 0.01 ms, 7 µs    | 0.07 ms, 17 + 19 µs          |
| cursor, 10 people  | 0.04 ms, 18 µs   | 0.08 ms, 15 + 25 µs          |
| cursor, 50 people  | 0.17 ms, 77 µs   | 0.17 ms, 16 + 64 µs          |
| edit, 2 people     | 1.58 ms, 1418 µs | 1.68 ms, 1393 + 57 µs        |
| edit, 10 people    | 1.70 ms, 1473 µs | 1.60 ms, 1137 + 72 µs        |
| edit, 50 people    | 3.04 ms, 3094 µs | 2.47 ms, 1279 + 163 µs       |
| opening, unchanged | 9.33 ms, 6729 µs | 3.00 ms, 660 + 157 µs        |
| opening, renamed   | 11.2 ms, 8642 µs | 9.00 ms, 4386 + 1579 µs      |

For edits, Rust helps from ten people on. For cursors it never does: even at fifty people, and in a
room of two a cursor costs five times the CPU of Node alone, 36 µs instead of 7.

## For hours

```sh
scripts/bench-linux.sh benchmarks/hours.ts --bin /usr/local/bin/diazo-server    # 8 h 20
scripts/bench-linux.sh benchmarks/hours.ts --minutes 500                        # Node alone
```

Five canvases with 20 people on each. In each room somebody edits a frame every two seconds and
moves a cursor five times a second. Every ten seconds one person leaves one of the five canvases and
another comes. Memory, CPU and open files are read once a minute. After 8 hours the Rust server is stopped twice while people
edit, first at once (`SIGKILL`), then properly (`SIGTERM`). The canvas is read again after each edit. At the end, what each person has and what
the server sends are compared with the accepted edits, and so is the database. It exits with 1 when an
edit is lost or more than 2 s late, or when anything fails that a stop does not explain.

One run of each on 2026-12-24, both at the same time, on the same virtual machine as above (Linux on
arm64, on an Apple laptop). Edits are the median and p99 of that minute:

| After      | Memory: Node alone | Behind Rust: Node, then Rust | Open files: alone, then behind | Edit: Node alone | Edit: behind Rust |
| ---------- | ------------------ | ---------------------------- | ------------------------------ | ---------------- | ----------------- |
| 10 minutes | 247 MB             | 224 + 15 MB                  | 131, then 36 + 119             | 15.9, 29.7 ms    | 18.0, 33.1 ms     |
| 1 hour     | 252 MB             | 232 + 30 MB                  | 135, then 40 + 127             | 9.7, 27.9 ms     | 9.1, 28.7 ms      |
| 4 hours    | 258 MB             | 235 + 33 MB                  | 139, then 48 + 135             | 29.7, 42.2 ms    | 34.4, 44.0 ms     |
| 8 hours    | 256 MB             | 238 + 34 MB                  | 140, then 49 + 135             | 27.8, 38.9 ms    | 33.0, 44.0 ms     |

Rust doubles its memory in the first three hours, then stays between 32 and 36 MB from the fourth to
the eighth. Its open files stop growing after 90 minutes.

| Rust stopped with | Everyone is back after | Connections dropped | Edits sent again |
| ----------------- | ---------------------- | ------------------- | ---------------- |
| `SIGKILL`         | 1.5 s                  | 100                 | 4                |
| `SIGTERM`         | 1.4 s                  | 100                 | 0                |

The browser waits 1.2 s of that before it comes back. Nobody was dropped at any other time. Over 80,803
edits behind Rust and 73,356 on Node alone, no loss was seen: nobody connected missed one or got it more
than 2 s late, and the comparison at the end found no difference.

Those 8 hours could not see everything. Around a stop the canvas was not read after each edit, so an edit
accepted while nobody was connected was only checked through the last value of its frame. A canvas that
did not open, or a visitor who never got in, was not counted. The script now checks all three. A short run
of it on the same day, on macOS (`--minutes 1 --after 0`), found nothing lost over 5,941 edits and both
stops, and no such failure outside them.

What is less good:

- Rust in front takes about 12 MB more in all from 90 minutes to 8 hours: Node gets about 22 MB smaller,
  and Rust takes 34 MB.
- From 90 minutes to 8 hours, an edit takes 35 ms behind Rust and 29 ms on Node alone. The CPU goes the
  other way: 186 s an hour for both servers, 210 s for Node alone.
- Edits took about 20 ms in the first ten minutes, 9 ms for the next hour, then about 30 ms from 90 minutes
  on, in both runs at the same time.
  That points to the laptop and not to a server, but the cause was not looked for.
- Node behind Rust went from 238 to 260 MB in the 20 minutes after the first stop. The run ends there, so
  it does not show where that stops.

## Reading the results

The table shows the median of the runs; the JSON file in `benchmarks/results/`
(ignored by git) holds every run.

- `Errors` is the worst run. Any failure, warmup included, makes the command
  exit with an error.
- `Spread` is how far apart the runs are. Above 10%, close other applications and
  run again.
- `Load CPU %` near 100 means the load generator is the bottleneck, so `req/s` is
  a floor, not the server's limit.
- `CPU %` and memory are those of the server process (100% is one core). `Max
RSS` is the highest of one sample per second, not a true peak.

## Gzip, Node and Rust

```sh
bunx tsx benchmarks/gzip.ts    # under a minute, needs the Rust toolchain
```

Compresses the same canvases with Node's zlib and with `zlib-rs`, one thread each and no HTTP.
Compare the sizes too: a level does not mean the same effort in both.

## HTML parsing, Node and Rust

```sh
bunx tsx benchmarks/html.ts    # about a minute, needs the Rust toolchain
```

Parses the same pages with parse5 and with `html5ever`, one thread each and no HTTP, and names any
page the two write back differently. The Rust tree is the simple one `html5ever` uses in its own
tests: a tree of our own could be faster.

## Limits

- Load is closed-loop: a slow server is sent fewer requests, which flatters its
  high percentiles.
- PGlite runs inside the Node process. A non-Node server cannot share it, so
  comparing database routes needs a disposable Postgres.
- One machine runs both the load and the server: compare results, do not read
  them as capacity.
