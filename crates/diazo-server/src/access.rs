//! Who may open a canvas, decided as Node decides it (`server/access.ts` and
//! the session gate of `server/index.ts`), from the same Postgres.
//!
//! It only reads. Whatever Node would write on the way, or this module cannot
//! settle, is `AskNode`: never a refusal, and never a right.

mod cookies;

use std::{
    error::Error,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::http::{HeaderMap, Method, StatusCode, header::COOKIE};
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

/// What a person may do on a canvas (`shared/canvasRole.ts`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    View,
    Comment,
    Edit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    SignedOut,
    NoSuchCanvas,
    Private,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Allowed(Role),
    Refused(Refusal),
    AskNode,
}

impl Role {
    pub fn name(self) -> &'static str {
        match self {
            Role::View => "view",
            Role::Comment => "comment",
            Role::Edit => "edit",
        }
    }
}

impl Refusal {
    /// The status and the message Node sends.
    pub fn answer(self) -> (StatusCode, &'static str) {
        match self {
            Refusal::SignedOut => (StatusCode::UNAUTHORIZED, "unauthorized"),
            Refusal::NoSuchCanvas => (StatusCode::NOT_FOUND, "not found"),
            Refusal::Private => (
                StatusCode::FORBIDDEN,
                "this canvas is private — ask the owner for access",
            ),
        }
    }
}

pub struct Settings<'a> {
    /// `DATABASE_URL`
    pub database: &'a str,
    /// `BETTER_AUTH_SECRET`
    pub secret: &'a str,
    /// `BETTER_AUTH_URL`
    pub origin: &'a str,
}

pub struct Access {
    pool: Pool,
    secret: Secret,
    session_cookie: String,
    dont_remember_cookie: String,
}

/// The session a token names, its user, and what ties that user to the canvas.
struct Row {
    expires_at_ms: i64,
    canvas_exists: bool,
    owner_id: Option<String>,
    link_access: Option<String>,
    is_owner: bool,
    is_member: bool,
    is_workspace_member: bool,
}

/// A member row counts only as Node loads it: its workspace exists and its
/// role is a known one.
const QUERY: &str = r#"
select
  (extract(epoch from s.expires_at) * 1000)::bigint as expires_at_ms,
  c.id is not null as canvas_exists,
  c.owner_id,
  c.link_access,
  coalesce(c.owner_id = s.user_id, false) as is_owner,
  exists (
    select from canvas_members m where m.canvas_id = c.id and m.user_id = s.user_id
  ) as is_member,
  exists (
    select from workspace_members m join workspaces w on w.id = m.workspace_id
    where w.id = c.workspace_id and m.user_id = s.user_id and m.role in ('owner', 'admin', 'member')
  ) as is_workspace_member
from "session" s
join "user" u on u.id = s.user_id
left join canvases c on c.id = $2
where s.token = $1
"#;

impl Access {
    /// Opens no connection yet: a database that is down is `AskNode`, per request.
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

    /// May the sender of this request open the canvas?
    pub async fn open(&self, method: &Method, headers: &HeaderMap, canvas_id: &str) -> Decision {
        // Someone viewing as another user may only GET: Node refuses the rest.
        if method != Method::GET {
            return Decision::AskNode;
        }
        let Some(cookies) = Cookies::read(headers.get_all(COOKIE)) else {
            return Decision::AskNode;
        };
        // A server render's token lives in Node's memory (server/motionRender.ts).
        if cookies.names_render_token() {
            return Decision::AskNode;
        }
        let Some(token) = cookies.signed(&self.session_cookie, &self.secret) else {
            return Decision::Refused(Refusal::SignedOut);
        };
        let row = match self.look_up(&token, canvas_id).await {
            Ok(Some(row)) => row,
            Ok(None) => return Decision::Refused(Refusal::SignedOut),
            Err(error) => {
                eprintln!("access: Node decides, the database did not answer: {error:?}");
                return Decision::AskNode;
            }
        };
        let remembered = cookies
            .signed(&self.dont_remember_cookie, &self.secret)
            .is_none();
        if node_would_write(row.expires_at_ms, now_ms(), remembered) {
            return Decision::AskNode;
        }
        decide(&row)
    }

    async fn look_up(&self, token: &str, canvas_id: &str) -> Result<Option<Row>, Failure> {
        // Typed here, so one trip and no named statement: behind a shared
        // pooler, that name could be another client's.
        let parameters: [(&(dyn ToSql + Sync), Type); 2] =
            [(&token, Type::TEXT), (&canvas_id, Type::TEXT)];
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
        Ok(Some(Row {
            expires_at_ms: row.try_get("expires_at_ms")?,
            canvas_exists: row.try_get("canvas_exists")?,
            owner_id: row.try_get("owner_id")?,
            link_access: row.try_get("link_access")?,
            is_owner: row.try_get("is_owner")?,
            is_member: row.try_get("is_member")?,
            is_workspace_member: row.try_get("is_workspace_member")?,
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

/// `canvasRole` in `server/access.ts`.
fn decide(row: &Row) -> Decision {
    if !row.canvas_exists {
        return Decision::Refused(Refusal::NoSuchCanvas);
    }
    let ownerless = row.owner_id.as_deref().unwrap_or_default().is_empty();
    if ownerless || row.is_owner || row.is_member || row.is_workspace_member {
        return Decision::Allowed(Role::Edit);
    }
    match row.link_access.as_deref() {
        Some("view") => Decision::Allowed(Role::View),
        Some("comment") => Decision::Allowed(Role::Comment),
        Some("edit") => Decision::Allowed(Role::Edit),
        _ => Decision::Refused(Refusal::Private),
    }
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
