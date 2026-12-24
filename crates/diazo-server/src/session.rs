//! Who sends a request, read as Node reads it (the session gate of
//! `server/index.ts`), from the same Postgres.
//!
//! It only reads. Whatever Node would refuse, write on the way or answer
//! otherwise is `None`, and Node is asked.

mod cookies;

use std::{
    error::Error,
    iter::successors,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::http::{HeaderMap, header::COOKIE};
use deadpool_postgres::{Manager, ManagerConfig, Object, Pool, RecyclingMethod};
use tokio::time::{Instant, timeout_at};
use tokio_postgres::{
    Config,
    config::{SslMode, SslNegotiation},
    types::{ToSql, Type},
};
use tokio_postgres_rustls::MakeRustlsConnect;

use cookies::{Cookies, Secret};

type Failure = Box<dyn Error + Send + Sync>;

/// better-auth's defaults, which `server/auth.ts` keeps.
const SESSION_LIFE_MS: i64 = 7 * DAY_MS;
const REFRESH_AFTER_MS: i64 = DAY_MS;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// Past this Node answers, sooner than a person would notice.
const DATABASE_TIMEOUT: Duration = Duration::from_millis(500);

const CONNECTIONS: usize = 5;

pub struct Settings<'a> {
    /// `DATABASE_URL`
    pub database: &'a str,
    /// `BETTER_AUTH_SECRET`
    pub secret: &'a str,
    /// `BETTER_AUTH_URL`
    pub origin: &'a str,
}

pub struct Sessions {
    pool: Pool,
    secret: Secret,
    session_cookie: String,
    dont_remember_cookie: String,
}

struct Session {
    user_id: String,
    expires_at_ms: i64,
}

const QUERY: &str = include_str!("../queries/session.sql");

impl Sessions {
    /// Opens no connection yet: a database that is down leaves each request to Node.
    pub fn new(settings: &Settings<'_>) -> Result<Self, Failure> {
        let manager = Manager::from_config(
            connection(settings.database)?,
            MakeRustlsConnect::with_webpki_roots(),
            ManagerConfig {
                // The others ask the database first, which doubles the trips.
                recycling_method: RecyclingMethod::Fast,
            },
        );
        let pool = Pool::builder(manager).max_size(CONNECTIONS).build()?;
        // Browsers only take the prefix over https, so better-auth follows the origin.
        let prefix = if settings.origin.starts_with("https://") {
            "__Secure-"
        } else {
            ""
        };
        Ok(Self {
            pool,
            secret: Secret::new(settings.secret),
            session_cookie: format!("{prefix}better-auth.session_token"),
            dont_remember_cookie: format!("{prefix}better-auth.dont_remember"),
        })
    }

    /// The id of the user a GET request comes from.
    pub async fn user(&self, headers: &HeaderMap) -> Option<String> {
        let cookies = Cookies::read(headers.get_all(COOKIE))?;
        // A server render's token lives in Node's memory (server/motionRender.ts).
        if cookies.names_render_token() {
            return None;
        }
        let token = cookies.signed(&self.session_cookie, &self.secret)?;
        let session = match self.look_up(&token).await {
            Ok(session) => session?,
            Err(error) => {
                eprintln!(
                    "session left to node, the database did not answer: {}",
                    reasons(&*error)
                );
                return None;
            }
        };
        let remembered = cookies
            .signed(&self.dont_remember_cookie, &self.secret)
            .is_none();
        (!node_would_write(session.expires_at_ms, now_ms(), remembered)).then_some(session.user_id)
    }

    async fn look_up(&self, token: &str) -> Result<Option<Session>, Failure> {
        // Typed here, so one trip and no named statement: behind a shared
        // pooler, that name could be another client's.
        let parameters: [(&(dyn ToSql + Sync), Type); 1] = [(&token, Type::TEXT)];
        let deadline = Instant::now() + DATABASE_TIMEOUT;
        let client = timeout_at(deadline, self.pool.get()).await??;
        let found = timeout_at(deadline, client.query_typed_opt(QUERY, &parameters)).await;
        let Ok(found) = found else {
            // Its other end may be gone without a word: back in the pool, it
            // would make the next requests wait too.
            drop(Object::take(client));
            return Err("no answer in time".into());
        };
        let Some(row) = found? else {
            return Ok(None);
        };
        Ok(Some(Session {
            user_id: row.try_get("user_id")?,
            expires_at_ms: row.try_get("expires_at_ms")?,
        }))
    }
}

/// node-postgres verifies the certificate under every `sslmode` that asks for
/// TLS, and uses none without one. rustls always verifies, but tokio-postgres
/// does not know the `verify-` names, and tries TLS unasked.
fn connection(url: &str) -> Result<Config, tokio_postgres::Error> {
    let known = url
        .replace("sslmode=verify-ca", "sslmode=require")
        .replace("sslmode=verify-full", "sslmode=require");
    let mut config: Config = known.parse()?;
    let asked =
        known.contains("sslmode=") || config.get_ssl_negotiation() == SslNegotiation::Direct;
    if !asked {
        config.ssl_mode(SslMode::Disable);
    } else if config.get_ssl_mode() == SslMode::Prefer {
        config.ssl_mode(SslMode::Require);
    }
    Ok(config)
}

/// The error and its causes. Not as `{:?}` writes them: Postgres may add what it
/// was asked for, and that is someone's session.
fn reasons(error: &(dyn Error + 'static)) -> String {
    let causes = successors(Some(error), |&error| error.source());
    let causes: Vec<_> = causes.map(ToString::to_string).collect();
    causes.join(": ")
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
        })
}

/// Node deletes a session past its end, and moves the end of one older than a day.
fn node_would_write(expires_at: i64, now: i64, remembered: bool) -> bool {
    expires_at < now || (remembered && expires_at - SESSION_LIFE_MS + REFRESH_AFTER_MS <= now)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_is_left_to_node_once_it_would_be_written() {
        let now = 1_000 * DAY_MS;
        let fresh = now + 6 * DAY_MS + 1;
        assert!(!node_would_write(fresh, now, true));
        assert!(node_would_write(fresh - 1, now, true));
        assert!(!node_would_write(fresh - 1, now, false), "not remembered");
        assert!(!node_would_write(now, now, false), "its last millisecond");
        assert!(node_would_write(now - 1, now, false), "expired");
    }

    #[test]
    fn tls_is_required_when_asked_for_and_not_tried_otherwise() -> Result<(), Failure> {
        let mode = |query: &str| {
            connection(&format!("postgres://u:p@host/db{query}"))
                .map(|config| config.get_ssl_mode())
        };
        assert_eq!(mode("")?, SslMode::Disable);
        assert_eq!(mode("?sslmode=disable")?, SslMode::Disable);
        for asked in ["prefer", "require", "verify-ca", "verify-full"] {
            let query = format!("?sslmode={asked}");
            assert_eq!(mode(&query)?, SslMode::Require, "{asked}");
        }
        assert!(mode("?sslmode=no-verify").is_err());
        Ok(())
    }
}
