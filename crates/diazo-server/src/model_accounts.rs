use std::{path::PathBuf, sync::Arc};

use axum::{
    Json,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    database::{Database, Value as Param},
    preferences::secret_matches,
    secret_box::SecretBox,
    session::now_ms,
};

const LOCK: &str = include_str!("../queries/model_accounts_lock.sql");
const SAVE: &str = include_str!("../queries/model_accounts_save.sql");
const PICK: &str = include_str!("../queries/model_accounts_pick.sql");
const CREATE_CUSTOM: &str = include_str!("../queries/model_accounts_create_custom.sql");
const EDIT_CUSTOM: &str = include_str!("../queries/model_accounts_edit_custom.sql");
const DISCONNECT: &str = include_str!("../queries/model_accounts_disconnect.sql");
const REFRESH: &str = include_str!("../queries/model_accounts_refresh.sql");
const RESEAL: &str = include_str!("../queries/model_accounts_reseal.sql");
const MAX_CUSTOM_PROVIDERS: i64 = 10;
const SECRET_FIELDS: [&str; 4] = ["accessToken", "refreshToken", "apiKey", "customHeaders"];
const SECRET_COLUMNS: [&str; 4] = ["access_token", "refresh_token", "api_key", "custom_headers"];

pub struct ModelAccounts {
    database: Arc<Database>,
    secrets: SecretBox,
    versions: PathBuf,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Mutation {
    Save { data: Value },
    Pick { data: Value },
    CreateCustom { data: Value },
    EditCustom { data: Value },
    Disconnect { kind: String },
    Refresh { data: Value, previous: String },
}

impl ModelAccounts {
    pub fn new(
        database: Arc<Database>,
        config: &str,
        versions: PathBuf,
    ) -> Result<Self, &'static str> {
        Ok(Self {
            database,
            secrets: SecretBox::new(config)?,
            versions,
        })
    }

    pub(crate) fn permits(&self, headers: &HeaderMap) -> bool {
        secret_matches(&self.versions, headers)
    }

    pub(crate) async fn change(&self, user: &str, body: &[u8]) -> Response {
        let Ok(mutation) = serde_json::from_slice(body) else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        match self.write(user, mutation).await {
            Ok(written) => Json(json!({ "written": written })).into_response(),
            Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        }
    }

    async fn write(
        &self,
        user: &str,
        mutation: Mutation,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let (query, mut data, limit) = match mutation {
            Mutation::Save { data } => (SAVE, data, None),
            Mutation::Pick { data } => (PICK, data, None),
            Mutation::CreateCustom { data } => (CREATE_CUSTOM, data, Some(MAX_CUSTOM_PROVIDERS)),
            Mutation::EditCustom { data } => (EDIT_CUSTOM, data, None),
            Mutation::Refresh { data, previous } => {
                return self.refresh(user, data, &previous).await;
            }
            Mutation::Disconnect { kind } => {
                self.database
                    .write_locked(
                        (LOCK, user),
                        DISCONNECT,
                        &[Param::Text(user), Param::Text(&kind)],
                    )
                    .await?;
                return Ok(true);
            }
        };
        self.seal_fields(&mut data)?;
        let payload = data.to_string();
        let mut params = vec![
            Param::Text(user),
            Param::Text(&payload),
            Param::Bigint(now_ms()),
        ];
        if let Some(limit) = limit {
            params.push(Param::Bigint(limit));
        }
        let rows = self
            .database
            .write_locked((LOCK, user), query, &params)
            .await?;
        Ok(!rows.is_empty())
    }

    fn seal_fields(&self, data: &mut Value) -> Result<(), &'static str> {
        let data = data.as_object_mut().ok_or("invalid account data")?;
        for key in SECRET_FIELDS {
            if let Some(value) = data.get_mut(key)
                && !value.is_null()
            {
                *value = self
                    .secrets
                    .seal(value.as_str().ok_or("invalid credential")?)?
                    .into();
            }
        }
        Ok(())
    }

    async fn refresh(
        &self,
        user: &str,
        mut data: Value,
        previous: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        self.seal_fields(&mut data)?;
        let payload = data.to_string();
        // Compare the credential being renewed, including rows first saved by Node.
        // Patching only the token fields preserves concurrent model picks.
        // A reseal may change the ciphertext between the read and comparison.
        for _ in 0..2 {
            let rows = self
                .database
                .owned_rows(
                    include_str!("../queries/model_accounts_refresh_token.sql"),
                    &[user],
                )
                .await?;
            let Some(row) = rows.first() else {
                return Ok(false);
            };
            let Some(stored): Option<String> = row.try_get("refresh_token")? else {
                return Ok(false);
            };
            if self.secrets.open(&stored)? != previous {
                return Ok(false);
            }
            let rows = self
                .database
                .write_locked(
                    (LOCK, user),
                    REFRESH,
                    &[
                        Param::Text(user),
                        Param::Text(&payload),
                        Param::Bigint(now_ms()),
                        Param::Text(&stored),
                    ],
                )
                .await?;
            if !rows.is_empty() {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub async fn reseal(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if !self.secrets.configured() {
            return Ok(());
        }
        let rows = self
            .database
            .owned_rows(
                include_str!("../queries/model_accounts_reseal_candidates.sql"),
                &[],
            )
            .await?;
        for row in rows {
            if self.reseal_row(&row).await.is_err() {
                eprintln!("a model account could not be resealed");
            }
        }
        Ok(())
    }

    async fn reseal_row(
        &self,
        row: &tokio_postgres::Row,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let user: &str = row.try_get("user_id")?;
        let kind: &str = row.try_get("kind")?;
        let mut saved = Vec::new();
        let mut next = serde_json::Map::new();
        let mut changed = false;
        for column in SECRET_COLUMNS {
            let stored: Option<&str> = row.try_get(column)?;
            saved.push(stored);
            let value = match stored {
                Some(value) if self.secrets.needs_reseal(value) => {
                    changed = true;
                    Value::String(self.secrets.seal(&self.secrets.open(value)?)?)
                }
                _ => json!(stored),
            };
            next.insert(column.to_owned(), value);
        }
        if changed {
            self.database
                .write_locked(
                    (LOCK, user),
                    RESEAL,
                    &[
                        Param::Text(user),
                        Param::Text(kind),
                        Param::Text(&Value::Object(next).to_string()),
                        Param::Text(&json!(saved).to_string()),
                    ],
                )
                .await?;
        }
        Ok(())
    }
}
