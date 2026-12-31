use std::sync::Arc;

use axum::{
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header::CACHE_CONTROL},
    response::Response,
};
use serde::Serialize;
use serde_json::json;

use crate::{
    database::Database,
    json::Json,
    session::{Sessions, now_ms},
};

const PENDING: &str = include_str!("../queries/mcp_pending_consent.sql");
const LIST: &str = include_str!("../queries/mcp_connections_list.sql");

pub struct McpConnections {
    database: Arc<Database>,
    sessions: Sessions,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    client_id: String,
    name: String,
    connected_at: i64,
    last_used_at: i64,
}

impl McpConnections {
    pub fn new(database: Arc<Database>, sessions: Sessions) -> Self {
        Self { database, sessions }
    }

    pub(crate) async fn answer(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Option<Response> {
        if *method != Method::GET {
            return None;
        }
        let path = uri.path_and_query()?.as_str();
        if path == "/api/mcp-connections" {
            let user = self.sessions.user(headers).await?;
            return self.list(&user, headers).await;
        }
        let code = path.strip_prefix("/api/mcp-consent/")?;
        if code.len() != 32 || !code.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
            return None;
        }
        let user = self.sessions.user(headers).await?;
        self.consent(code, &user, headers).await
    }

    async fn consent(&self, code: &str, user: &str, headers: &HeaderMap) -> Option<Response> {
        let now = now_ms().to_string();
        let rows = self
            .database
            .rows(PENDING, &[code, user, &now])
            .await
            .ok()?;
        let name = match rows.as_slice() {
            [] => None,
            [row] => row.try_get::<_, Option<String>>("name").ok()?,
            _ => return None,
        };
        let mut response = if let Some(name) = name {
            Json::of(&json!({ "name": name }))
                .await
                .ok()?
                .answer(headers)
                .await
        } else {
            Json::of(&json!({ "error": "This connection request has expired. Start again from your agent." }))
                .await.ok()?.changed_status(headers, StatusCode::NOT_FOUND).await
        };
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        Some(response)
    }

    async fn list(&self, user: &str, headers: &HeaderMap) -> Option<Response> {
        let now = now_ms().to_string();
        let rows = self.database.rows(LIST, &[user, &now]).await.ok()?;
        let connections = rows
            .iter()
            .map(|row| {
                Ok(Connection {
                    client_id: row.try_get("client_id")?,
                    name: row.try_get("name")?,
                    connected_at: row.try_get("connected_at")?,
                    last_used_at: row.try_get("last_used_at")?,
                })
            })
            .collect::<Result<Vec<_>, tokio_postgres::Error>>()
            .ok()?;
        // Node preserves its database row order when times are tied.
        if connections
            .windows(2)
            .any(|pair| pair[0].last_used_at == pair[1].last_used_at)
        {
            return None;
        }
        Some(Json::of(&connections).await.ok()?.answer(headers).await)
    }
}
