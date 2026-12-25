# 0018. Ship Postgres with Diazo when no database is configured

One architecture decision for Diazo. Read by anyone, human or agent, about to change data storage or the local install.

## Status

Accepted, 2026-12-24. Built, and off unless `EMBEDDED_POSTGRES_BIN` is set. Until it is on by default, [ADR 0005](0005-use-pglite-when-no-database-is-configured.md) describes what an install does.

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

`EMBEDDED_POSTGRES_BIN` turns it on: the folder of the Postgres programs. The Docker image has them, `scripts/fetch-postgres.mjs` downloads them elsewhere, with a pinned version and checksum. On Windows, or as root, PGlite stays.

At the first start on an old install, Node copies the data to the new Postgres, compares every table, and only then uses it. A copy that fails leaves the install on the old database. So this ships before Node leaves the image.

Diazo never changes or removes the old folder. It says in its log where the folder is.

One Diazo at a time may use a folder. It holds a lock on `data/diazo.lock`, which the system lets go when the process ends. A Diazo on PGlite takes it too, in a form that refuses only a Diazo with the setting: PGlite alone behaves as before.

Node uses one connection to this Postgres, as it has with PGlite. It does not wait for most of its writes, so on several connections two saves of the same canvas could land in the wrong order.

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
- Bad: with one connection, a slow query of Node makes the others wait, as today. An install with `DATABASE_URL` has several: there, Node sends the writes of a canvas one at a time (`inOrder` in `server/db/writeLog.ts`). The same could be used here later.
- Bad: the lock is not seen by a Diazo older than this one, nor between a Mac and the containers that run on it.
- Bad: a larger Docker image, 29 MB more to download and 85 MB more on disk (arm64).
- Bad: on Linux with Docker, the local install runs as the person's own user, which the image does not know (`--user` in `scripts/install-local.sh`). `initdb` then refuses to create the database. The image has `libnss_wrapper`, which lends that user a name, as the official Postgres image does. The installer does not change.
- Bad: `initdb` also refuses to run as root.
- Bad: the data takes twice the space until the person deletes the old folder, and up to four times during the copy.
- Bad: Diazo answers only once the copy is done. The installer waits for a limited time, so a very large install can be reported as failed while it is still copying.
- Bad: once the data has moved, Diazo refuses to start with the setting unset. It would show the older data.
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

Speed and memory were measured in one `node:22-slim` container on an Apple M4 Pro that was also running another test. Times are the median of 5 runs.

The dump also loads in Postgres 16, but for one setting it does not know (`transaction_timeout`).

### What was built

Tried on 2026-12-24 with the code of this repository. The copy no longer uses `pg_dump`: `@electric-sql/pglite-tools` puts the whole dump in one JavaScript string and stops at 512 MB. Instead the migrations create the tables, `COPY` moves the rows a few pages at a time, and every table is compared by its number of rows and a sum of their hashes.

| Tried                                                                                | Result                                                                 |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| 700 texts of 1 MB                                                                    | copied and compared in 24 s                                            |
| A copy of a real development install, 971 rows                                       | moved in 1 s                                                           |
| Node killed at four moments of the move                                              | the next start does it again, nothing is missing                       |
| Node killed while it serves                                                          | the next start stops the Postgres left behind, then starts             |
| The container killed 3 times during writes                                           | the 1565 canvases Diazo had confirmed are all there                    |
| Postgres killed, also as a transaction begins or during one                          | started again, the canvases come back                                  |
| A stop while Postgres repairs itself and no longer answers it                        | ended after 5 s with SIGQUIT, the next start repairs                   |
| A second Diazo on the same folder, during the move or after, or in another container | refused                                                                |
| A Diazo with the setting, while one without it still runs on the folder              | refused                                                                |
| Postgres fails right after the move                                                  | Diazo stops, and does not go back to the older data                    |
| A database that differs from the migrations, or programs that are missing            | PGlite goes on, the log says why                                       |
| 5 saves at once of each of 100 canvases                                              | the last one stays; on several connections, an older one stayed for 51 |
| A stop while writes are still on their way                                           | they are finished first                                                |
| The image with `--user 501:20`, unknown to it, and the Rust server in front          | moves, starts, stops with code 0                                       |

Eleven test files open or copy the PGlite folder themselves and fail with the setting: `agentJobs`, `agentJobWrites`, `reviewQueue`, `librariesHttp`, `libraryIndexHttp`, `longConversationHttp`, `runListHttp`, `mcpConnections`, `worker`, `workerRefused`, `workerRestarts`. The other integration tests pass with it.

Not tried: a power cut of the machine (killing a container leaves what the system has not yet written to disk), Podman, Apple `container`, the installer with the setting on, and Diazo on an Intel machine (only `initdb`, emulated). These are to do before it is on by default.

## Confidence

Medium. Revisit if a real install does not move cleanly, or if a WebAssembly Postgres for Rust opens the old folder and proves stable.
