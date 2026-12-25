//! Reading the Postgres of the Node server, which owns the schema. Each query is
//! a file of `queries/`, tested on it by `tests/rustParityQueries.test.ts`.

use std::{error::Error, iter::successors, time::Duration};

use deadpool_postgres::{Manager, ManagerConfig, Object, Pool, RecyclingMethod};
use tokio::time::{Instant, timeout_at};
use tokio_postgres::{
    Config, Row,
    config::{SslMode, SslNegotiation},
    types::{ToSql, Type},
};
use tokio_postgres_rustls::MakeRustlsConnect;

type Failure = Box<dyn Error + Send + Sync>;

/// Past this Node answers, sooner than a person would notice.
const TIMEOUT: Duration = Duration::from_millis(500);

const CONNECTIONS: usize = 5;

pub struct Database(Pool);

impl Database {
    /// Opens no connection yet: a database that is down leaves each request to Node.
    /// `ssl_mode` is `PGSSLMODE`.
    pub fn new(url: &str, ssl_mode: Option<&str>) -> Result<Self, Failure> {
        let manager = Manager::from_config(
            connection(url, ssl_mode)?,
            MakeRustlsConnect::with_webpki_roots(),
            ManagerConfig {
                // The others ask the database first, which doubles the trips.
                recycling_method: RecyclingMethod::Fast,
            },
        );
        Ok(Self(Pool::builder(manager).max_size(CONNECTIONS).build()?))
    }

    pub(crate) async fn rows(&self, query: &str, parameters: &[&str]) -> Result<Vec<Row>, Failure> {
        // Typed here, so one trip and no named statement: behind a shared
        // pooler, that name could be another client's.
        let typed: Vec<(&(dyn ToSql + Sync), Type)> = parameters
            .iter()
            .map(|parameter| (parameter as _, Type::TEXT))
            .collect();
        let deadline = Instant::now() + TIMEOUT;
        let client = timeout_at(deadline, self.0.get()).await??;
        let Ok(rows) = timeout_at(deadline, client.query_typed(query, &typed)).await else {
            // Its other end may be gone without a word: back in the pool, it
            // would make the next requests wait too.
            drop(Object::take(client));
            return Err("no answer in time".into());
        };
        Ok(rows?)
    }
}

/// node-postgres verifies the certificate under every `sslmode` that asks for
/// TLS, reads `PGSSLMODE` when the address has none, and uses no TLS without
/// either. rustls always verifies, but tokio-postgres does not know the
/// `verify-` names, and tries TLS unasked.
fn connection(url: &str, ssl_mode: Option<&str>) -> Result<Config, Failure> {
    let known = url
        .replace("sslmode=verify-ca", "sslmode=require")
        .replace("sslmode=verify-full", "sslmode=require");
    let mut config: Config = known.parse()?;
    let asked =
        known.contains("sslmode=") || config.get_ssl_negotiation() == SslNegotiation::Direct;
    if !asked {
        config.ssl_mode(match ssl_mode {
            None | Some("disable") => SslMode::Disable,
            Some("prefer" | "require" | "verify-ca" | "verify-full") => SslMode::Require,
            Some(other) => return Err(format!("PGSSLMODE={other} is not supported").into()),
        });
    } else if config.get_ssl_mode() == SslMode::Prefer {
        config.ssl_mode(SslMode::Require);
    }
    Ok(config)
}

/// The error and its causes. Not as `{:?}` writes them: Postgres may add what it
/// was asked for, and that is someone's session.
pub(crate) fn reasons(error: &(dyn Error + 'static)) -> String {
    let causes = successors(Some(error), |&error| error.source());
    let causes: Vec<_> = causes.map(ToString::to_string).collect();
    causes.join(": ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tls_is_required_when_asked_for_and_not_tried_otherwise() -> Result<(), Failure> {
        let mode_with = |query: &str, variable: Option<&str>| {
            connection(&format!("postgres://u:p@host/db{query}"), variable)
                .map(|config| config.get_ssl_mode())
        };
        let mode = |query: &str| mode_with(query, None);
        assert_eq!(mode("")?, SslMode::Disable);
        assert_eq!(mode("?sslmode=disable")?, SslMode::Disable);
        for asked in ["prefer", "require", "verify-ca", "verify-full"] {
            let query = format!("?sslmode={asked}");
            assert_eq!(mode(&query)?, SslMode::Require, "{asked}");
            assert_eq!(mode_with("", Some(asked))?, SslMode::Require, "{asked}");
        }
        assert!(mode("?sslmode=no-verify").is_err());

        assert_eq!(mode_with("", Some("disable"))?, SslMode::Disable);
        assert!(mode_with("", Some("no-verify")).is_err());
        assert_eq!(
            mode_with("?sslmode=disable", Some("require"))?,
            SslMode::Disable
        );
        assert_eq!(
            mode_with("?sslmode=require", Some("disable"))?,
            SslMode::Require
        );
        Ok(())
    }
}
