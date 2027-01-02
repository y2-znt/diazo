//! The Drizzle migrations in `server/db/migrations`, applied by Rust with the
//! same journal, hashes and times as Drizzle, and a Postgres advisory lock.

use std::{error::Error as StdError, fmt, time::Duration};

use tokio::time::timeout;
use tokio_postgres::Client;
use tokio_postgres_rustls::MakeRustlsConnect;

use crate::database::{connection, reasons};

/// Well under the 3 s Node gives this server to listen (server/rustFront.ts).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(1);

pub struct MigrationFile {
    pub tag: &'static str,
    pub when: i64,
    pub hash: &'static str,
    pub sql: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/migrations.rs"));

/// Shared with the Node server's migrator, so both take turns on one database.
const LOCK: &str = include_str!("../queries/migrations_lock.sql");

const SCHEMA: &str = r#"
create schema if not exists "drizzle";
create table if not exists "drizzle"."__drizzle_migrations" (
    id serial primary key,
    hash text not null,
    created_at bigint
)"#;

const LAST: &str = include_str!("../queries/migrations_last.sql");

const INSERT: &str = include_str!("../queries/migrations_insert.sql");

/// Drizzle splits each file on this marker before running its statements.
const BREAKPOINT: &str = "--> statement-breakpoint";

pub enum MigrateError {
    /// The database could not be reached: a Rust server in front of Node leaves
    /// the database to Node as it did before.
    Unavailable(Box<dyn StdError + Send + Sync>),
    /// One migration failed; the transaction was rolled back.
    Migration {
        tag: &'static str,
        source: Box<dyn StdError + Send + Sync>,
    },
    /// The journal or the transaction itself failed.
    Journal(String),
}

impl MigrateError {
    pub fn unavailable(&self) -> bool {
        matches!(self, Self::Unavailable(_))
    }
}

impl fmt::Debug for MigrateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

impl fmt::Display for MigrateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable(error) => write!(f, "{}", reasons(error.as_ref())),
            Self::Migration { tag, source } => {
                write!(f, "migration {tag} failed: {}", reasons(source.as_ref()))
            }
            Self::Journal(reason) => write!(f, "database migrations failed: {reason}"),
        }
    }
}

impl StdError for MigrateError {}

/// Applies the pending migrations in one transaction, after taking the lock
/// shared with Node. Returns how many were applied.
pub async fn apply(url: &str, ssl_mode: Option<&str>) -> Result<usize, MigrateError> {
    let config = connection(url, ssl_mode).map_err(MigrateError::Unavailable)?;
    let connecting = config.connect(MakeRustlsConnect::with_webpki_roots());
    let (client, running) = timeout(CONNECT_TIMEOUT, connecting)
        .await
        .map_err(|error| MigrateError::Unavailable(Box::new(error)))?
        .map_err(|error| MigrateError::Unavailable(Box::new(error)))?;
    tokio::spawn(async move {
        let _ = running.await;
    });
    apply_on(&client, MIGRATIONS).await
}

async fn apply_on(client: &Client, migrations: &[MigrationFile]) -> Result<usize, MigrateError> {
    client
        .batch_execute("begin")
        .await
        .map_err(|error| MigrateError::Journal(format!("begin failed: {error}")))?;
    match apply_locked(client, migrations).await {
        Ok(applied) => {
            client
                .batch_execute("commit")
                .await
                .map_err(|error| MigrateError::Journal(format!("commit failed: {error}")))?;
            Ok(applied)
        }
        Err(error) => {
            let _ = client.batch_execute("rollback").await;
            Err(error)
        }
    }
}

async fn apply_locked(
    client: &Client,
    migrations: &[MigrationFile],
) -> Result<usize, MigrateError> {
    client
        .batch_execute(LOCK)
        .await
        .map_err(|error| MigrateError::Journal(format!("advisory lock failed: {error}")))?;
    client
        .batch_execute(SCHEMA)
        .await
        .map_err(|error| MigrateError::Journal(format!("journal table failed: {error}")))?;

    let last = client
        .query_opt(LAST, &[])
        .await
        .map_err(|error| MigrateError::Journal(format!("reading the journal failed: {error}")))?
        .map(|row| row.get::<_, Option<i64>>(0).unwrap_or(0));

    let mut applied = 0;
    for migration in migrations {
        if last.is_some_and(|last| last >= migration.when) {
            continue;
        }
        for statement in migration.sql.split(BREAKPOINT) {
            if statement.trim().is_empty() {
                continue;
            }
            client
                .batch_execute(statement)
                .await
                .map_err(|error| MigrateError::Migration {
                    tag: migration.tag,
                    source: Box::new(error),
                })?;
        }
        client
            .execute(INSERT, &[&migration.hash, &migration.when])
            .await
            .map_err(|error| MigrateError::Migration {
                tag: migration.tag,
                source: Box::new(error),
            })?;
        applied += 1;
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};

    use super::*;

    #[test]
    fn embedded_files_match_their_drizzle_hash_and_are_unique() {
        assert!(!MIGRATIONS.is_empty());
        let mut tags = std::collections::HashSet::new();
        let mut last = i64::MIN;
        for migration in MIGRATIONS {
            assert!(tags.insert(migration.tag));
            assert!(migration.when > last, "{} is out of order", migration.tag);
            last = migration.when;
            let hash: String = Sha256::digest(migration.sql.as_bytes())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            assert_eq!(migration.hash, hash, "{}", migration.tag);
        }
    }
}
