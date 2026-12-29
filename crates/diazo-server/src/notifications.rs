//! A person's notification switches, written by Rust (ADR 0019):
//! `GET /api/notifications` and `PUT /api/notifications`. Same hand-back as
//! `preferences.rs`: only a fresh session that is not a view as someone else
//! is answered here; every other request goes back to Node.

use std::{error::Error, sync::Arc};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::Value;

use crate::{
    database::{Database, Value as Param},
    express_route,
    json::Json,
    preferences::{fail, parsed_body},
    session::{Sessions, now_ms},
};

type Failure = Box<dyn Error + Send + Sync>;

const READ: &str = include_str!("../queries/notifications_read.sql");
const SAVE: &str = include_str!("../queries/notifications_save.sql");

pub struct Notifications {
    database: Arc<Database>,
    sessions: Sessions,
    /// `mailerConfigured` on Node: whether `SMTP_HOST` is set.
    email_configured: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Asked {
    Read,
    Write,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct Settings {
    #[serde(rename = "commentEmails")]
    comment_emails: bool,
    #[serde(rename = "emailConfigured")]
    email_configured: bool,
}

/// What is asked for, when it is written as the app writes it.
pub fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    let parts = express_route::segments(uri)?;
    if !matches!(parts.as_slice(), [api, notifications]
        if express_route::literal(api, "api") && express_route::literal(notifications, "notifications"))
    {
        return None;
    }
    match *method {
        Method::GET => Some(Asked::Read),
        Method::PUT => Some(Asked::Write),
        _ => None,
    }
}

impl Notifications {
    pub fn new(database: Arc<Database>, sessions: Sessions, email_configured: bool) -> Self {
        Self {
            database,
            sessions,
            email_configured,
        }
    }

    /// The user of a request this server may answer, or `None` when the
    /// request goes back to Node.
    pub async fn writer(&self, headers: &HeaderMap) -> Option<String> {
        self.sessions.writer(headers).await
    }

    /// Answers a request this server owns. It is never handed to Node once
    /// called: a refused or broken request writes nothing.
    pub async fn answer(
        &self,
        asked: Asked,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        match asked {
            Asked::Read => match self.read(user).await {
                Ok(comment_emails) => self.said(comment_emails, headers, true).await,
                Err(_) => {
                    fail(
                        headers,
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "notifications unavailable",
                    )
                    .await
                }
            },
            Asked::Write => self.save(user, headers, body).await,
        }
    }

    async fn read(&self, user: &str) -> Result<bool, Failure> {
        let rows = self.database.owned_rows(READ, &[user]).await?;
        match rows.first() {
            None => Ok(true),
            Some(row) => Ok(row.try_get("comment_emails")?),
        }
    }

    async fn save(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let Some(comment_emails) = comment_emails_of(&value) else {
            return fail(
                headers,
                StatusCode::BAD_REQUEST,
                "Invalid notification preference",
            )
            .await;
        };
        let done = self
            .database
            .write(
                SAVE,
                &[
                    Param::Text(user),
                    Param::Bool(comment_emails),
                    Param::Bigint(now_ms()),
                ],
            )
            .await;
        if done.is_err() {
            return fail(
                headers,
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not save the notification preference",
            )
            .await;
        }
        self.said(comment_emails, headers, false).await
    }

    async fn said(&self, comment_emails: bool, headers: &HeaderMap, read: bool) -> Response {
        let settings = Settings {
            comment_emails,
            email_configured: self.email_configured,
        };
        match Json::of(&settings).await {
            Ok(json) if read => json.answer_status(headers, StatusCode::OK).await,
            Ok(json) => json.changed_status(headers, StatusCode::OK).await,
            Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    }
}

/// `z.object({ commentEmails: z.boolean() })`: an object whose switch is a
/// boolean; other keys are dropped, anything else is refused.
fn comment_emails_of(value: &Value) -> Option<bool> {
    match value.as_object()?.get("commentEmails")? {
        Value::Bool(on) => Some(*on),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_plain_address_is_ours() {
        let asked = |method: Method, uri: &'static str| asked(&method, &Uri::from_static(uri));
        assert_eq!(asked(Method::GET, "/api/notifications"), Some(Asked::Read));
        assert_eq!(asked(Method::GET, "/api/notifications/"), Some(Asked::Read));
        assert_eq!(
            asked(Method::GET, "/api/notifications?x=1"),
            Some(Asked::Read)
        );
        assert_eq!(asked(Method::PUT, "/api/notifications"), Some(Asked::Write));
        assert_eq!(
            asked(Method::PUT, "/API/Notifications/"),
            Some(Asked::Write)
        );
        for (method, uri) in [
            (Method::POST, "/api/notifications"),
            (Method::DELETE, "/api/notifications"),
            (Method::GET, "/api/notifications/1"),
            (Method::PUT, "/api/notifications//"),
            (Method::GET, "/api/notification"),
            (Method::PUT, "/api/notifications//"),
            (Method::PUT, "/api/%6eotifications"),
        ] {
            assert_eq!(asked(method.clone(), uri), None, "{method} {uri}");
        }
    }

    #[test]
    fn the_switch_is_checked_like_zod() {
        assert_eq!(
            comment_emails_of(&json!({ "commentEmails": true })),
            Some(true)
        );
        assert_eq!(
            comment_emails_of(&json!({ "commentEmails": false })),
            Some(false)
        );
        assert_eq!(
            comment_emails_of(&json!({ "commentEmails": true, "other": 1 })),
            Some(true)
        );
        assert_eq!(comment_emails_of(&json!({ "commentEmails": "true" })), None);
        assert_eq!(comment_emails_of(&json!({ "commentEmails": 1 })), None);
        assert_eq!(comment_emails_of(&json!({})), None);
        assert_eq!(comment_emails_of(&json!([])), None);
        assert_eq!(comment_emails_of(&json!(null)), None);
        assert_eq!(comment_emails_of(&Value::Null), None);
    }
}
