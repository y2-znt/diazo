# 0021. Delete the account's settings in the account deletion transaction

One architecture decision for Diazo. Read by anyone, human or agent, about to change account deletion or the tables Rust owns.

## Status

Accepted, 2026-12-28. Amends [0019](0019-let-rust-write-with-one-owner-per-open-canvas.md) on who writes the six settings tables during an account deletion, and [0020](0020-commit-a-rust-write-only-once-it-has-answered.md) on the order of an account deletion.

## Context

ADR 0019 gives Rust the six settings tables: `agent_preferences`, `notification_prefs`, `local_agent_preferences`, `acp_agent_preferences`, `agent_defaults` and `agent_keys`. ADR 0020 made the deletion ask Rust to empty them last, through `DELETE /internal/users/<id>/settings`.

An account deletion also removes the account's other rows: secrets, canvases, memberships, workspaces and better-auth's user, session and account rows. If one of those steps fails, the account must stay with everything it had. With the settings emptied through a separate HTTP call, a later refusal could leave the account alive without its settings and keys, and a refusal after the call left them gone.

## Decision

- **The six settings tables are deleted by Node inside the account deletion's single Postgres transaction**, like the account's other rows, whether Rust is in front or not. Rust keeps no in-memory copy of these tables and reads them from Postgres on each request, so no cached value goes stale. Other writes to these tables stay with Rust; Node's deletion is a pure delete on the purge path only.
- **Workspace cleanup joins that same transaction.** Node takes the workspace locks Rust uses, transfers a workspace to an eligible member when there is one, and deletes the workspace otherwise. Only account deletion can write the Rust-owned workspace tables through this exception. A refused Stripe cancellation rolls back the database changes. Stripe remains external to Postgres, so a cancellation it already accepted cannot be rolled back.
- **The availability check stays**: with Rust holding the settings and away, the deletion is refused before touching anything.
- **The owner list records the account-deletion exception** for the settings and workspace tables.

## Alternatives rejected

- Ask Rust over HTTP. Rejected: not atomic with the other rows; a later refusal leaves the account without its settings.
- A queue of pending deletions. Rejected: already rejected by ADR 0020, and a second memory of what is pending.
- Foreign keys `user_id → user.id ON DELETE CASCADE` on the six tables. Rejected for now: orphaned rows must be cleaned first; a later change can still bring them.

## Consequences

- Good: a failed deletion keeps the account, its settings and its keys exactly as they were; the account deletion is one transaction.
- Bad: Node writes the settings and workspace tables that the ownership list gives to Rust. The exception is recorded in `server/db/tableOwners.ts`.
