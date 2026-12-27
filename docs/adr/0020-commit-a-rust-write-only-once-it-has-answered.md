# 0020. Commit a Rust write only once it has answered

One architecture decision for Diazo. Read by anyone, human or agent, about to change how Rust writes to Postgres or how an account is deleted.

## Status

Accepted on 2026-12-26. Amends [0019](0019-let-rust-write-with-one-owner-per-open-canvas.md) on when a Rust write is committed, who keeps the tables when Rust opens no database, and the order of an account deletion.

## Context

ADR 0019 says a write Rust answers commits or rolls back before answering. A lone statement does not do that: Postgres finishes and commits it even when its client is gone, so a write answered with an error, or cut by the death of Rust, was still saved. Rust can also start in front without a database of its own, for instance on an `sslmode` it does not know, while Node still counted it as the owner of the settings. And an account deletion that failed could leave the account with its settings and agent keys emptied.

## Decision

- **Rust sends `COMMIT` only once the statement has answered.** A write it gives up on, or that its death cuts, is rolled back.
- **Postgres gives a statement up after 4 s, sooner than Rust (5 s)**, so none waits for a lock more than 4 s, even for nobody. Rust then waits up to 10 s more for the answer to `COMMIT`, because nothing takes it back.
- **When Rust says it opens no database, Node keeps the tables** Rust would own.
- **An account deletion is refused while Rust is away, and empties the settings and the agent keys last.**

## Alternatives rejected

- A lone statement with a `statement_timeout`. Rejected: it does not cover the death of Rust, whose statement still commits.
- Emptying the settings first. Rejected: any later failure keeps the account without them.

## Consequences

- Good: a failed deletion keeps the settings and the agent keys.
- Bad: a write of one statement costs two more round trips.
- Bad: a connection lost during `COMMIT`, or a `COMMIT` that takes more than 10 s, leaves the outcome unknown: the person gets an error although the write may have been made.
- Bad: the settings are emptied after the canvases. If that last step fails (a locked row, a Rust that is frozen or dies), the answer is an error, the canvases are gone, and the account, its settings and its keys remain. The deletion can be run again.
