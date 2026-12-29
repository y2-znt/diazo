//! Which connection work without a pick runs on, written by Rust (ADR 0019):
//! `PUT /api/agent-runners/default`. Same hand-back as `preferences.rs`.
//!
//! The answer is the Settings view of every account, and the accounts are
//! still Node's: Rust asks for that view first, so that a Node away means
//! nothing is written.

use std::{sync::Arc, time::Duration};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::Response,
};
use tokio::time::timeout;

use crate::{
    database::{Database, Value as Param, reasons},
    express_route,
    fresh::express_etag,
    json::Json,
    node::{AWAY, Node},
    preferences::{fail, parsed_body, runner_provider},
    session::{Sessions, now_ms},
};

const SAVE: &str = include_str!("../queries/agent_default_save.sql");

/// Node reads a few rows for the view, and calls no provider.
const VIEW_TIMEOUT: Duration = Duration::from_secs(5);

const NOT_CHANGED: &str = "could not change the default";

pub struct AgentDefault {
    database: Arc<Database>,
    sessions: Sessions,
    node: Arc<Node>,
}

/// Whether this is the request answered here, written as the app writes it.
pub fn asked(method: &Method, uri: &Uri) -> bool {
    if *method != Method::PUT {
        return false;
    }
    let Some(parts) = express_route::segments(uri) else {
        return false;
    };
    matches!(parts.as_slice(), [api, runners, default]
        if express_route::literal(api, "api")
            && express_route::literal(runners, "agent-runners")
            && express_route::literal(default, "default"))
}

impl AgentDefault {
    pub fn new(database: Arc<Database>, sessions: Sessions, node: Arc<Node>) -> Self {
        Self {
            database,
            sessions,
            node,
        }
    }

    /// The user of a request this server may answer, or `None` when the
    /// request goes back to Node.
    pub async fn writer(&self, headers: &HeaderMap) -> Option<String> {
        self.sessions.writer(headers).await
    }

    /// Never handed to Node once called: a refused or broken request writes
    /// nothing.
    pub async fn save(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let Some(provider) = value.get("provider").and_then(runner_provider) else {
            return fail(headers, StatusCode::BAD_REQUEST, "unknown connection").await;
        };
        let asked = timeout(VIEW_TIMEOUT, self.node.view_with_default(user, provider)).await;
        let view = match asked.unwrap_or_else(|late| Err(late.into())) {
            Ok(Some(view)) => view,
            Ok(None) => {
                let message = "connect and switch that on first";
                return fail(headers, StatusCode::BAD_REQUEST, message).await;
            }
            Err(error) => {
                eprintln!("default connection not changed, node did not answer: {error}");
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let Ok(etag) = express_etag(&view).try_into() else {
            return fail(headers, StatusCode::INTERNAL_SERVER_ERROR, NOT_CHANGED).await;
        };
        if !self.write(user, provider).await {
            return fail(headers, StatusCode::INTERNAL_SERVER_ERROR, NOT_CHANGED).await;
        }
        Json::new(view, etag)
            .changed_status(headers, StatusCode::OK)
            .await
    }

    /// On its own: a browser that leaves must not stop it between the row and
    /// the work it can make runnable.
    async fn write(&self, user: &str, provider: &str) -> bool {
        let (database, node) = (Arc::clone(&self.database), Arc::clone(&self.node));
        let (user, provider) = (user.to_owned(), provider.to_owned());
        let written = tokio::spawn(async move {
            let values = [
                Param::Text(&user),
                Param::Text(&provider),
                Param::Bigint(now_ms()),
            ];
            if let Err(error) = database.write(SAVE, &values).await {
                eprintln!("default connection not saved: {}", reasons(&*error));
                return false;
            }
            node.wake(&user);
            true
        });
        written.await.unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_address_is_ours() {
        let asked = |method: Method, uri: &'static str| asked(&method, &Uri::from_static(uri));
        for uri in [
            "/api/agent-runners/default",
            "/api/agent-runners/default/",
            "/api/agent-runners/default?x=1",
            "/API/Agent-Runners/Default/",
        ] {
            assert!(asked(Method::PUT, uri), "{uri}");
            assert!(!asked(Method::GET, uri), "{uri}");
        }
        for uri in [
            "/api/agent-runners",
            "/api/agent-runners/default//",
            "/api/agent-runners/default/x",
            "/api/agent-runners/default//",
            "/api/%61gent-runners/default",
        ] {
            assert!(!asked(Method::PUT, uri), "{uri}");
        }
    }
}
