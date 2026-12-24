# 0018. Ship Postgres with Diazo when no database is configured

One architecture decision for Diazo. Read by anyone, human or agent, about to change data storage or the local install.

## Status

Proposed, updated 2026-12-24. A recommendation, not yet chosen. If accepted, it supersedes [ADR 0005](0005-use-pglite-when-no-database-is-configured.md).

## Context

Without `DATABASE_URL`, Diazo uses PGlite: Postgres compiled to WebAssembly, run inside Node ([ADR 0005](0005-use-pglite-when-no-database-is-configured.md)). `bun run dev`, the local install and most tests rely on it. A server written entirely in Rust ([ADR 0017](0017-try-rust-for-the-backend-one-route-at-a-time.md)) has no Node to run it.

A normal Postgres cannot open a PGlite folder. Both are version 18, but PGlite's is built for 32 bits and Postgres 18.7 refuses it ("initialized without USE_FLOAT8_BYVAL"). So every option but the third must move the data, and Node is the only way we have tried to run the PGlite that wrote it.

|                                       | Ship Postgres      | Require Postgres | PGlite from Rust | SQLite        |
| ------------------------------------- | ------------------ | ---------------- | ---------------- | ------------- |
| Local install stays one container     | ✓                  | —                | ✓                | ✓             |
| `bun run dev` with nothing to install | ✓, downloaded once | —                | ✓                | ✓             |
| Same SQL and migrations               | ✓                  | ✓                | ✓                | —             |
| Several connections at once           | ✓                  | ✓                | —                | ✓, one writes |
| Folder kept as it is                  | —                  | —                | not tried        | —             |

## Decision

When `DATABASE_URL` is not set, the Rust server starts a Postgres 18 that comes with Diazo. It listens on a local socket only and keeps its files in `data/`, beside the old folder. With `DATABASE_URL`, nothing changes.

At the first start on an old install, Diazo copies the data to the new Postgres, compares every table, and only then uses it. The old folder is never changed or removed. A copy that fails leaves the install on the old database.

This copy ships while Node is still in the image, before the last stage of the move to Rust.

## Alternatives rejected

- Require Postgres. Rejected: the local install needs a second container, `bun run dev` needs a setup, and the data must be moved all the same.
- PGlite from Rust (`oliphaunt-wasix`, formerly `pglite-oxide`). Rejected for now: first published under this name in July 2026, version 0.3, one connection for the whole server.
- SQLite. Rejected: a second SQL dialect, 91 migrations and 75 JSON columns to redo, as in ADR 0005.
- Keep Node beside Rust only for the database. Rejected: the server would never be entirely Rust.

## Consequences

- Good: one kind of database everywhere, and the Rust server reads it the same way in every install.
- Good: less memory at rest, about 30 MB instead of 300 MB, and faster reads and saves of frames.
- Bad: about 40 MB more to download and 120 MB more on disk in the Docker image.
- Bad: small writes are slower (0.29 ms against 0.10 ms).
- Bad: Diazo has one more process to start, watch and stop cleanly.
- Bad: a new major version of Postgres needs the data moved again. Version 18 is supported until November 2030.
- Bad: an install that jumps from an old version to one without Node cannot move its data. That version must refuse to start and name the version to go through.
- Bad: the binaries come from a third party (`theseus-rs/postgresql-binaries`), or from our own build.
- To do: the tests copy a PGlite folder to start fast, and need another way.

## Confirmation

Tried on 2026-12-24 on a made-up install (`scripts/seed-demo.ts`), then on the same with rows added to every table: accents, emoji, texts of 1 MB, very large numbers, `NaN`, `infinity`. The way: `pg_dump` from `@electric-sql/pglite-tools`, then `psql`.

| Tried                                                                       | Result                                                           |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Rows of the 88 tables, 914 columns, 162 indexes, 96 constraints, 1 sequence | the same after the move                                          |
| A row changed and an index removed on purpose                               | both found by the comparison                                     |
| Diazo on the old data, then on the moved data                               | sign-in and 54 reads give the same answers, a new frame is saved |
| Dump of 405 MB                                                              | 3 s to write, 9 s to read back                                   |
| Postgres 18.7 on the base of our image, as its ordinary user                | first start 1 s, next ones 0.1 s                                 |
| Reading, then saving a frame of 436 KB, 4 at once                           | 0.19 and 1.54 ms, against 0.52 and 6.54 ms on PGlite             |

The dump also loads in Postgres 16, but for one setting it does not know (`transaction_timeout`).

Still to measure before accepting: a real install, on a copy; a dump over 500 MB, too long for one JavaScript string; a stop in the middle of the move; a power cut; Docker on Intel and Apple `container`; the size of the final image.

## Confidence

Medium. Revisit if a real install does not move cleanly, or if a WebAssembly Postgres for Rust opens the old folder and proves stable.
