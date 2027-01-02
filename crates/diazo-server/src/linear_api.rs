//! Outbound Linear GraphQL calls (DIA-65): the POST to `LINEAR_API_URL`,
//! called by Node through `/internal/linear/query` while Rust stands in
//! front. Node keeps the token, the GraphQL envelopes and the error mapping.

use std::{error::Error, path::PathBuf, time::Duration};

use axum::{
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::Value;

use crate::{
    json::Json,
    outbound::Outbound,
    preferences::{fail, parsed_body, secret_matches},
};

type Failure = Box<dyn Error + Send + Sync>;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const CONTENT_TYPE: &str = "application/json";

pub struct Config {
    pub api_url: String,
}

pub struct LinearApi {
    versions: PathBuf,
    api_url: String,
    client: Outbound,
}

#[derive(Serialize)]
struct Said {
    status: u16,
    body: String,
}

impl LinearApi {
    pub fn new(versions: PathBuf, config: Config) -> Result<Self, Failure> {
        Ok(Self {
            versions,
            api_url: config.api_url,
            client: Outbound::new()?,
        })
    }

    pub async fn query(&self, headers: &HeaderMap, body: &[u8]) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let Ok(Value::Object(root)) = parsed_body(headers, body) else {
            return fail(headers, StatusCode::BAD_REQUEST, "invalid Linear request").await;
        };
        let (Some(token), Some(payload)) = (
            root.get("token").and_then(Value::as_str),
            root.get("body").and_then(Value::as_str),
        ) else {
            return fail(headers, StatusCode::BAD_REQUEST, "invalid Linear request").await;
        };
        let answer = match self
            .client
            .send(
                Method::POST,
                &self.api_url,
                &[("authorization", token), ("content-type", CONTENT_TYPE)],
                Some(payload.as_bytes()),
                REQUEST_TIMEOUT,
            )
            .await
        {
            Ok(answer) => answer,
            Err(_) => {
                return fail(headers, StatusCode::BAD_GATEWAY, "Linear did not answer").await;
            }
        };
        let said = Said {
            status: answer.status.as_u16(),
            body: String::from_utf8_lossy(&answer.body).into_owned(),
        };
        match Json::of(&said).await {
            Ok(json) => json.changed_status(headers, StatusCode::OK).await,
            Err(_) => {
                fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not answer",
                )
                .await
            }
        }
    }
}
