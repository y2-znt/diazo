# 0017. Try Rust for the backend, one route at a time

One architecture decision for Diazo. Read by anyone, human or agent, about to change the backend or `crates/`.

## Status

Proposed, updated 2026-12-23.

## Context

The backend is TypeScript on Node. A move to Rust is being discussed and nothing is decided.

On 2026-12-22, `bun run bench:http` showed that gzip costs 2.5 to 3.3 times more server CPU per canvas read than no compression, for responses about 14 times smaller ([baseline](../performance/backend-baseline.md)). No measurement yet shows that Rust would do better.

## Decision

We try Rust in an experimental server, `crates/diazo-server`, built from a Cargo workspace at the repository root. The Node server stays the default and can serve every route.

A route moves only when the same requests give the same results on both servers and a measurement shows what it gains. `RUST_SERVER_URL` makes Node pass a route to Rust. It is unset by default, and Node answers when Rust cannot. Database, auth and realtime are out of scope here.

The desktop and iOS crates stay outside the workspace.

## Alternatives rejected

- Rewrite the whole backend at once. Rejected: nothing could be compared or reverted until the end.
- Only optimise the TypeScript server. Rejected for now: it stays possible, and the experiment does not prevent it.

## Consequences

- Good: work on TypeScript needs no Rust toolchain.
- Good: removing `crates/`, the root Cargo files and the `Rust` workflow ends the experiment.
- Bad: Node's relay costs more CPU than it saves. On `/bg/<file>` (2026-12-23, `benchmarks/rustRoute.ts`), under steady load Rust alone uses about as much CPU as Node, for 20 KB and 200 KB images; through the relay, the two servers together use 2.5 and 2.9 times Node's. The relay proves that a route is the same. A gain needs a route that costs less in Rust, and Rust to receive the request itself.
- Bad: a second toolchain and a second CI workflow to keep up to date.

## Confidence (optional — delete if unused)

Low. Revisit after the first route is measured.
