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
