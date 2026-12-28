use std::{path::PathBuf, sync::Arc};

use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;

use crate::{
    database::{Database, Value},
    preferences::secret_matches,
};

/// Every write of `session` that Better Auth asks for, in a local trial only.
const CREATE: &str = include_str!("../queries/session_create.sql");
const RENEW: &str = include_str!("../queries/session_renew.sql");
const DELETE_TOKENS: &str = include_str!("../queries/session_delete_tokens.sql");
const DELETE_USER: &str = include_str!("../queries/session_delete_user.sql");

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Write {
    Create {
        session: NewSession,
    },
    Renew {
        token: String,
        expires_at: Option<String>,
        updated_at: String,
    },
    DeleteTokens {
        tokens: Vec<String>,
    },
    DeleteUser {
        user_id: String,
    },
    Probe,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct NewSession {
    id: String,
    token: String,
    user_id: String,
    expires_at: String,
    created_at: String,
    updated_at: String,
    ip_address: Option<String>,
    user_agent: Option<String>,
    impersonated_by: Option<String>,
}

#[derive(Clone)]
pub struct SessionWrites {
    database: Arc<Database>,
    versions: PathBuf,
}

impl SessionWrites {
    pub fn new(database: Arc<Database>, versions: PathBuf) -> Self {
        Self { database, versions }
    }

    pub(crate) fn permits(&self, headers: &HeaderMap) -> bool {
        secret_matches(&self.versions, headers)
    }

    pub(crate) async fn write(&self, body: &[u8]) -> Response {
        let Ok(write) = serde_json::from_slice::<Write>(body) else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        let rows = match write {
            Write::Create { session } => {
                let Ok(data) = serde_json::to_string(&session) else {
                    return StatusCode::BAD_REQUEST.into_response();
                };
                self.database.write(CREATE, &[Value::Text(&data)]).await
            }
            Write::Renew {
                token,
                expires_at,
                updated_at,
            } => {
                self.database
                    .write(
                        RENEW,
                        &[
                            Value::Text(&token),
                            Value::Nullable(expires_at.as_deref()),
                            Value::Text(&updated_at),
                        ],
                    )
                    .await
            }
            Write::DeleteTokens { tokens } => {
                let Ok(tokens) = serde_json::to_string(&tokens) else {
                    return StatusCode::BAD_REQUEST.into_response();
                };
                self.database
                    .write(DELETE_TOKENS, &[Value::Text(&tokens)])
                    .await
            }
            Write::DeleteUser { user_id } => {
                self.database
                    .write(DELETE_USER, &[Value::Text(&user_id)])
                    .await
            }
            Write::Probe => {
                self.database
                    .owned_rows("select 1::text as body", &[])
                    .await
            }
        };
        match rows {
            Ok(rows) => {
                let data = rows
                    .first()
                    .and_then(|row| row.try_get::<_, String>("body").ok());
                (
                    [
                        (axum::http::header::CONTENT_TYPE, "application/json"),
                        (axum::http::header::CACHE_CONTROL, "no-store"),
                    ],
                    data.unwrap_or_else(|| "null".into()),
                )
                    .into_response()
            }
            Err(_) => {
                eprintln!("session write failed");
                StatusCode::SERVICE_UNAVAILABLE.into_response()
            }
        }
    }
}
