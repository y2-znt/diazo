//! Who sends a request, read as Node reads it (the session gate of
//! `server/index.ts`), from the same Postgres.
//!
//! It only reads. Whatever Node would refuse, write on the way or answer
//! otherwise is `None`, and Node is asked.

mod cookies;
mod preview;

use std::{
    error::Error,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::http::{HeaderMap, header::COOKIE};
use tokio_postgres::Row;

use crate::database::{Database, reasons};
use cookies::{Cookies, Secret};

type Failure = Box<dyn Error + Send + Sync>;

/// better-auth's defaults, which `server/auth.ts` keeps.
const SESSION_LIFE_MS: i64 = 7 * DAY_MS;
const REFRESH_AFTER_MS: i64 = DAY_MS;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

pub struct Settings<'a> {
    /// `BETTER_AUTH_SECRET`
    pub secret: &'a str,
    /// `BETTER_AUTH_URL`
    pub origin: &'a str,
}

#[derive(Clone)]
pub struct Sessions {
    database: Arc<Database>,
    secret: Secret,
    session_cookie: String,
    dont_remember_cookie: String,
    session_data_cookie: String,
}

struct Session {
    image: Option<String>,
    user_id: String,
    name: String,
    expires_at_ms: i64,
    /// An admin viewing as this person: only reads are theirs.
    impersonated: bool,
}

/// Who a valid session belongs to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Viewer {
    pub image: Option<String>,
    pub user_id: String,
    pub name: String,
    /// An admin viewing as this person: reads are theirs, changes are not.
    pub impersonated: bool,
}

const QUERY: &str = include_str!("../queries/session.sql");

impl Sessions {
    pub fn new(database: Arc<Database>, settings: &Settings<'_>) -> Self {
        // Browsers only take the prefix over https, so better-auth follows the origin.
        let prefix = if settings.origin.starts_with("https://") {
            "__Secure-"
        } else {
            ""
        };
        Self {
            database,
            secret: Secret::new(settings.secret),
            session_cookie: format!("{prefix}better-auth.session_token"),
            dont_remember_cookie: format!("{prefix}better-auth.dont_remember"),
            session_data_cookie: format!("{prefix}better-auth.session_data"),
        }
    }

    /// Who a request comes from, when it carries a valid session.
    pub async fn viewer(&self, headers: &HeaderMap) -> Option<Viewer> {
        let (session, _) = self.checked(headers).await?;
        Some(Viewer {
            user_id: session.user_id,
            name: session.name,
            image: session.image,
            impersonated: session.impersonated,
        })
    }

    /// The signed session token a request carries, before it is looked up.
    pub(crate) fn token(&self, headers: &HeaderMap) -> Option<String> {
        Cookies::read(headers.get_all(COOKIE))
            .and_then(|cookies| cookies.signed(&self.session_cookie, &self.secret))
    }

    /// Who a request comes from now, for a decision Rust makes alone. A session
    /// Node would only extend still holds, and no answer from the database is an
    /// error, not a signed-out visitor. Extending such a session is left to the
    /// native room and session work in 60-6.
    pub(crate) async fn current(&self, headers: &HeaderMap) -> Result<Option<Viewer>, Failure> {
        let Some(token) = Cookies::read(headers.get_all(COOKIE))
            .and_then(|cookies| cookies.signed(&self.session_cookie, &self.secret))
        else {
            return Ok(None);
        };
        let rows = self.database.owned_rows(QUERY, &[&token]).await?;
        let session = rows.first().map(session_of).transpose()?;
        Ok(session
            .filter(|session| session.expires_at_ms >= now_ms())
            .map(|session| Viewer {
                user_id: session.user_id,
                name: session.name,
                image: session.image,
                impersonated: session.impersonated,
            }))
    }

    /// The id of the user a GET request comes from.
    pub async fn user(&self, headers: &HeaderMap) -> Option<String> {
        self.viewer(headers).await.map(|viewer| viewer.user_id)
    }

    /// The id of the user a request that changes their own rows comes from,
    /// when this server can answer it without a write Node would make. `None`
    /// leaves the request to Node: no session, one past its end or about to
    /// be extended, a view as someone else, or no answer from the database.
    pub async fn writer(&self, headers: &HeaderMap) -> Option<String> {
        let (session, _) = self.checked(headers).await?;
        (!session.impersonated).then_some(session.user_id)
    }

    async fn checked(&self, headers: &HeaderMap) -> Option<(Session, bool)> {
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
        (!node_would_write(session.expires_at_ms, now_ms(), remembered))
            .then_some((session, remembered))
    }

    async fn look_up(&self, token: &str) -> Result<Option<Session>, Failure> {
        let rows = self.database.rows(QUERY, &[token]).await?;
        rows.first().map(session_of).transpose()
    }
}

fn session_of(row: &Row) -> Result<Session, Failure> {
    Ok(Session {
        user_id: row.try_get("user_id")?,
        name: row.try_get("user_name")?,
        image: row.try_get("user_image")?,
        expires_at_ms: row.try_get("expires_at_ms")?,
        impersonated: row.try_get("impersonated")?,
    })
}

pub(crate) fn now_ms() -> i64 {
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

    #[tokio::test]
    async fn a_session_the_database_cannot_read_is_not_a_signed_out_visitor() -> Result<(), Failure>
    {
        let settings = Settings {
            secret: "secret",
            origin: "http://127.0.0.1",
        };
        let database = Arc::new(Database::new("postgres://127.0.0.1:9/none", None)?);
        let sessions = Sessions::new(database, &settings);
        let mut headers = HeaderMap::new();
        assert!(sessions.current(&headers).await?.is_none(), "no cookie");
        // Signed by better-call 1's `signCookieValue('token', 'secret')`.
        headers.insert(
            COOKIE,
            "better-auth.session_token=token.6UERDj0r%2FoJiHw4%2BFDRzDXMF0QbF9oyHFl0LJ6RhGko%3D"
                .parse()?,
        );
        assert!(sessions.current(&headers).await.is_err());
        Ok(())
    }
}
