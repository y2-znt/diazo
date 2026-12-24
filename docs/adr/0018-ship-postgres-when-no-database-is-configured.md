# 0018. Ship Postgres with Diazo when no database is configured

One architecture decision for Diazo. Read by anyone, human or agent, about to change data storage or the local install.

## Status

Proposed, updated 2026-12-24. A recommendation, not yet chosen. It only makes sense if Diazo is to run without Node, which is the first thing to decide. If accepted, it supersedes [ADR 0005](0005-use-pglite-when-no-database-is-configured.md).

## Context

Without `DATABASE_URL`, Diazo uses PGlite: Postgres compiled to WebAssembly, run inside Node ([ADR 0005](0005-use-pglite-when-no-database-is-configured.md)). `bun run dev`, the local install and the integration tests rely on it.

The PGlite we use needs Node. Today that is no problem: in [ADR 0017](0017-try-rust-for-the-backend-one-route-at-a-time.md) Rust is a trial, Node stays the default server and writes everything. A server without Node goes further than that ADR and needs a decision of its own. If Node stays, PGlite can stay too, and this ADR has no purpose.

A normal Postgres cannot open a PGlite folder. Both are version 18, but PGlite's is built for 32 bits and Postgres 18.7 refuses it ("initialized without USE_FLOAT8_BYVAL"). So shipping Postgres, requiring it, or SQLite must move the data. PGlite from Rust might not. To read the old folder, we have only tried PGlite in Node.

The column "PGlite from Rust" is what its documentation says. We have not tried it.

|                                       | Ship Postgres      | Require Postgres | PGlite from Rust | SQLite        |
| ------------------------------------- | ------------------ | ---------------- | ---------------- | ------------- |
| Local install stays one container     | ✓                  | —                | ✓                | ✓             |
| `bun run dev` with nothing to install | ✓, downloaded once | —                | ✓                | ✓             |
| Same SQL and migrations               | ✓                  | ✓                | ✓                | —             |
| Several connections at once           | ✓                  | ✓                | —                | ✓, one writes |
| Folder kept as it is                  | —                  | —                | not tried        | —             |

## Decision

When `DATABASE_URL` is not set, the Diazo server starts a Postgres 18 that comes with Diazo. It listens on a local socket only and keeps its files in `data/`, beside the old folder. With `DATABASE_URL`, nothing changes: Diazo uses that database, Postgres 16.

The server that opens PGlite today does this work: it starts Postgres, starts it again if it stops, and stops it last.

- While Node is in the image, that is Node, whether Rust runs or not. `bun run dev` downloads Postgres once and needs no Rust tools.
- Once Node is gone, it is the Rust server, on the same files. `bun run dev` then needs the Rust server, built or downloaded.

At the first start on an old install, Node copies the data to the new Postgres, compares every table, and only then uses it. A copy that fails leaves the install on the old database. So this ships before Node leaves the image.

Diazo never changes or removes the old folder. It says in its log where the folder is, and that the person may delete it.

## Alternatives rejected

- Require Postgres. Rejected: the local install needs a second container, `bun run dev` needs a setup, and the data must be moved all the same.
- PGlite from Rust (`oliphaunt-wasix`). Rejected for now: first published in July 2026, version 0.3, one connection for the whole server.
- SQLite. Rejected: a second SQL dialect, 91 migrations and 75 JSON columns to redo, as in ADR 0005.
- Keep Node beside Rust only for the database. Rejected if Node is to go. It is the simplest choice if Node stays: nothing to move.

## Consequences

- Good: a real Postgres everywhere, which the Rust server reads the same way in every install.
- Same as today: the shipped database is version 18 and the hosted one version 16 (`docker-compose.yml`). The SQL must work on both.
- Good: less memory at rest, and faster reads and saves of frames.
- Bad: small writes are slower.
- Bad: a larger Docker image, by an estimate 40 MB more to download and 130 MB more on disk.
- Bad: on Linux with Docker, the local install runs as the person's own user, which the image does not know (`--user` in `scripts/install-local.sh`). `initdb` then refuses to create the database. A user file mounted by the installer solves it. An install that updates its image without the new installer still has the problem.
- Bad: `initdb` also refuses to run as root.
- Bad: the data takes twice the space until the person deletes the old folder.
- Bad: an install that goes back to an older Diazo opens the old folder, as it was on the day of the copy. The work done since seems lost. It is still in the new Postgres, and nothing brings it back to the old one.
- Bad: Diazo has one more process to start, watch and stop cleanly.
- Bad: a new major version of Postgres needs the data moved again. Version 18 is supported until November 2030.
- Bad: an install that jumps from an old version to one without Node cannot move its data. That version must refuse to start and name the version to go through.
- Bad: the binaries come from a third party (`theseus-rs/postgresql-binaries`), or from our own build.
- To do: the tests copy a PGlite folder to start fast, and need another way.

## Confirmation

Tried on 2026-12-24 on a made-up install (`scripts/seed-demo.ts`), then on the same with rows added to every table: accents, emoji, texts of 1 MB, very large numbers, `NaN`, `infinity`. The way: `pg_dump` from `@electric-sql/pglite-tools`, then `psql`.

| Tried                                                                       | Result                                                                                           |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Rows of the 88 tables, 914 columns, 162 indexes, 96 constraints, 1 sequence | the same after the move                                                                          |
| A row changed and an index removed on purpose                               | both found by the comparison                                                                     |
| Diazo on the old data, then on the moved data                               | sign-in and 54 reads give the same answers, a new frame is saved                                 |
| Dump of 405 MB                                                              | 3 s to write, 9 s to read back                                                                   |
| Postgres 18.7 on the base of our image, as its ordinary user                | first start 1 s, next ones 0.1 s                                                                 |
| `initdb` as a user the image does not know                                  | refused; it works with a user file mounted on `/etc/passwd`                                      |
| Reading a frame of 436 KB, 4 at once                                        | 0.19 ms, against 0.52 ms on PGlite                                                               |
| Saving it                                                                   | 1.54 ms, against 6.54 ms                                                                         |
| A small write                                                               | 0.29 ms, against 0.10 ms                                                                         |
| Memory at rest                                                              | 30 MB for all the processes of Postgres; PGlite adds 281, 285 and 333 MB to Node in three starts |

Speed and memory were measured in one `node:22-slim` container on an Apple M4 Pro that was also running another test. Times are the median of 5 runs. The size of the image is an estimate, from the Postgres archive (39 MB) and its content (129 MB).

The dump also loads in Postgres 16, but for one setting it does not know (`transaction_timeout`).

Still to measure before accepting: a real install, on a copy; the whole local install on Linux, with Docker and with Podman; a dump over 500 MB, too long for one JavaScript string; a stop in the middle of the move; a power cut; Docker on Intel and Apple `container`; the size of the final image.

## Confidence

Medium. Revisit if a real install does not move cleanly, or if a WebAssembly Postgres for Rust opens the old folder and proves stable.
