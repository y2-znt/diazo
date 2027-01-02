# 0017. Try Rust for the backend, one route at a time

One architecture decision for Diazo. Read by anyone, human or agent, about to change the backend or `crates/`.

## Status

Proposed, updated 2026-12-24. Amended by [0019](0019-let-rust-write-with-one-owner-per-open-canvas.md) on what Rust writes, who owns an open canvas, and what Node answers when Rust is down.

## Context

The backend is TypeScript on Node. A move to Rust is being discussed and nothing is decided.

On 2026-12-22, `bun run bench:http` showed that gzip costs 2.5 to 3.3 times more server CPU per canvas read than no compression, for responses about 14 times smaller ([baseline](../performance/backend-baseline.md)). No measurement yet shows that Rust would do better.

## Decision

We try Rust in an experimental server, `crates/diazo-server`, built from a Cargo workspace at the repository root. The Node server stays the default and can serve every route.

A route moves only when the same requests give the same results on both servers and a measurement shows what it gains. The two can be put together in two ways, both off by default:

- `RUST_SERVER_URL` makes Node pass a route to Rust. Node answers when Rust cannot.
- `NODE_SERVER_URL` puts Rust in front: it takes the public port and passes every request to Node, WebSocket included. A route passed by Node costs it more than answering, so a route gains only this way. `RUST_SERVER_BIN` sets this up from one setting: Node starts the Rust server and keeps the public port served when Rust does not start or stops. The Docker image contains the Rust server and does not start it.

The first route is `GET /api/canvases/<id>`, opening a canvas, with Rust in front. Rust reads the session in Postgres, asks Node for the rights and the canvas, and keeps both until Node notes a change in `CANVAS_VERSIONS_FILE`. It only ever answers with a canvas the person may open: every refusal, and every doubt, is passed to Node.

A version of a frame (`GET /api/frames/<id>/versions/<version>`) and the past of a design doc (`GET /api/canvases/<id>/guidelines/<name>/history`) follow, with the same check. Rust reads them in Postgres itself. The other histories stay on Node: a frame's list of versions waits for what Node has yet to write, those of a composition need what Node keeps in memory, and both are small.

With Rust in front and `CANVAS_VERSIONS_FILE` set, Rust also holds the WebSocket connections of the rooms. Node still decides everything: who enters, what a message changes, who hears it. The two speak over one connection, `GET /internal/rooms`, that Rust opens with the secret of the file. A message for a whole room crosses it once, with the list of who hears it, and Rust packs it once for all of them. While that connection is down, Node serves the rooms itself.

Rust may read the database, and check a session and the rights on a canvas. Node writes everything, sessions included: saving a frame costs little more than the database and the session check, so moving it would gain almost nothing.

The desktop and iOS crates stay outside the workspace.

## Alternatives rejected

- Rewrite the whole backend at once. Rejected: nothing could be compared or reverted until the end.
- Only optimise the TypeScript server. Rejected for now: it stays possible, and the experiment does not prevent it.

## Consequences

- Good: work on TypeScript needs no Rust toolchain.
- Good: removing `crates/`, the root Cargo files and the `Rust` workflow ends the experiment.
- Good: in a room of 50 people, an edit takes Node about half as long, so it has more time for the rest ([measurements](../../benchmarks/README.md#a-room-node-and-rust)).
- Bad: small messages, such as cursors, cost more CPU in total with Rust.
- Bad: a Rust server that hangs without stopping is not replaced by Node. The health check of the Docker image fails, and nothing restarts by itself. One that hangs while it starts leaves the public port closed for 3 s at each try.
- Bad: outside a container, a Node killed with SIGKILL leaves the Rust server on the public port. It answers 502, and Node cannot start again until it is stopped by hand.
- Bad: when Rust stops, everyone in a room is cut and comes back through a new connection.
- Bad: with Rust in front, an address with a raw `<` or `>`, and a few others, gets a 400. Node takes it. Browsers encode these, so only a request written by hand is refused.
- Bad: a second toolchain and a second CI workflow to keep up to date.

## Confidence (optional — delete if unused)

Low. Revisit after the first route is measured.
