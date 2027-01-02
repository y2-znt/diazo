//! The worker's access to a run in Rust (DIA-212): `/agent-jobs/<id>/<verb>`.
//! Rust owns the access row and token check; Node's internal job host still
//! builds the job and runs its tools until DIA-213.

use std::{error::Error, sync::Arc};

use axum::{
    body::{Body, Bytes, to_bytes},
    http::{HeaderMap, Method, Request, StatusCode, header::AUTHORIZATION},
    response::{IntoResponse, Response},
};
use hyper::body::Incoming;
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};

use crate::{
    database::{Database, Param, reasons},
    json::Json,
    node::Node,
    preferences::{BODY_LIMIT, too_large},
    session::now_ms,
};

type Failure = Box<dyn Error + Send + Sync>;

const AUTH: &str = include_str!("../queries/agent_jobs_auth.sql");
const WRITE_STATE: &str = include_str!("../queries/agent_jobs_write_state.sql");
const WRITE_STATE_CALL: &str = include_str!("../queries/agent_jobs_write_state_call.sql");
const WRITE_CALL: &str = include_str!("../queries/agent_jobs_write_call.sql");
const WRITE_PROGRESS: &str = include_str!("../queries/agent_jobs_write_progress.sql");
const CLOSE: &str = include_str!("../queries/agent_jobs_close.sql");
const CLOSE_RUN: &str = include_str!("../queries/agent_jobs_close_run.sql");
const CLOSE_RUN_OTHER: &str = include_str!("../queries/agent_jobs_close_run_other.sql");
const CLOSE_ENDED: &str = include_str!("../queries/agent_jobs_close_ended_runs.sql");
const DELETE: &str = include_str!("../queries/agent_jobs_delete.sql");
const CLEAR: &str = include_str!("../queries/agent_jobs_clear.sql");
const PURGE: &str = include_str!("../queries/agent_jobs_purge.sql");
const NOTIFY: &str = include_str!("../queries/run_control_notify.sql");

/// The verbs a worker may send to `/agent-jobs/<id>/<verb>`.
fn known(verb: &str) -> bool {
    matches!(
        verb,
        "open" | "refresh-chatgpt" | "mcp" | "progress" | "next" | "settle"
    )
}

/// Whether a request carries the token of its access row, as `sameToken` in
/// `server/jobHost.ts` does.
fn same_token(token: &str, hash: &str) -> bool {
    let given = digest(&SHA256, token.as_bytes());
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    let stored: Vec<u8> = (0..32)
        .map(|at| u8::from_str_radix(&hash[at * 2..at * 2 + 2], 16).expect("checked hex digits"))
        .collect();
    if stored.len() != given.as_ref().len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in stored.iter().zip(given.as_ref()) {
        diff |= a ^ b;
    }
    diff == 0
}

fn hop_by_hop(name: &str) -> bool {
    name.eq_ignore_ascii_case("connection")
        || name.eq_ignore_ascii_case("keep-alive")
        || name.eq_ignore_ascii_case("proxy-authenticate")
        || name.eq_ignore_ascii_case("proxy-authorization")
        || name.eq_ignore_ascii_case("te")
        || name.eq_ignore_ascii_case("trailer")
        || name.eq_ignore_ascii_case("transfer-encoding")
        || name.eq_ignore_ascii_case("upgrade")
}

/// What a worker asks for, answered by this server while Node keeps the
/// session and its tools.
pub struct JobHost {
    database: Arc<Database>,
    node: Arc<Node>,
    separate: bool,
}

impl JobHost {
    pub fn new(database: Arc<Database>, node: Arc<Node>, separate: bool) -> Self {
        Self {
            database,
            node,
            separate,
        }
    }

    /// Whether `/agent-jobs` is a route here (separate mode with a database).
    pub(crate) fn serves_public(&self) -> bool {
        self.separate
    }

    pub(crate) fn permits(&self, headers: &HeaderMap) -> bool {
        self.node.permits(headers)
    }

    /// Answer a worker's request on `/agent-jobs/<id>/<verb>`: check its
    /// access, then let Node's internal job host do the work.
    pub(crate) async fn answer(
        &self,
        id: String,
        verb: String,
        request: Request<Body>,
    ) -> Response {
        let (parts, body) = request.into_parts();
        let headers = parts.headers;
        let method = parts.method.clone();
        if !known(&verb) || (verb != "mcp" && method != Method::POST) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let bytes = match to_bytes(body, BODY_LIMIT).await {
            Ok(bytes) => bytes,
            Err(_) => return too_large(&headers).await,
        };
        let raw = headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        let token = raw.strip_prefix("Bearer ").unwrap_or(raw);
        let rows = match self.database.owned_rows(AUTH, &[id.as_str()]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("[jobs] could not read access: {}", reasons(&*error));
                return error_json(&headers, StatusCode::SERVICE_UNAVAILABLE, "try again").await;
            }
        };
        let Some(row) = rows.first() else {
            return error_json(&headers, StatusCode::UNAUTHORIZED, "unknown job").await;
        };
        let (owner, hash): (String, String) =
            match (row.try_get("owner"), row.try_get("token_hash")) {
                (Ok(owner), Ok(hash)) => (owner, hash),
                _ => {
                    return error_json(&headers, StatusCode::SERVICE_UNAVAILABLE, "try again")
                        .await;
                }
            };
        if !same_token(token, &hash) {
            return error_json(&headers, StatusCode::UNAUTHORIZED, "unknown job").await;
        }
        let ended: Option<i64> = row.try_get("ended_at").unwrap_or(None);
        let lease_owner: Option<String> = row.try_get("lease_owner").unwrap_or(None);
        let lease_until: i64 = row.try_get("lease_until").unwrap_or(0);
        if ended.is_some()
            || lease_owner.as_deref() != Some(owner.as_str())
            || lease_until <= now_ms()
        {
            return error_json(&headers, StatusCode::GONE, "the run is over").await;
        }
        let suffix = parts.uri.path().strip_prefix("/agent-jobs").unwrap_or("/");
        let mut path = format!("internal/agent-jobs{suffix}");
        if let Some(query) = parts.uri.query() {
            path.push('?');
            path.push_str(query);
        }
        let response = match self
            .node
            .forward_internal(&method, &path, &headers, bytes)
            .await
        {
            Ok(response) => response,
            Err(error) => {
                eprintln!("[jobs] node did not answer: {error}");
                return error_json(
                    &headers,
                    StatusCode::BAD_GATEWAY,
                    "the server is not available, try again",
                )
                .await;
            }
        };
        proxy_response(response)
    }

    /// Apply the access-row changes of one Node job host call.
    pub(crate) async fn write(&self, id: &str, fields: &Value) -> Result<(), Failure> {
        let mut steps: Vec<(&str, Vec<Param>)> = Vec::new();
        if let Some(object) = fields.as_object() {
            let state = object.get("state");
            let last = object.get("lastCall");
            match (state, last) {
                (Some(state), Some(last)) => steps.push((
                    WRITE_STATE_CALL,
                    vec![
                        Param::Text(id.to_owned()),
                        Param::Text(state.to_string()),
                        Param::Text(last.to_string()),
                    ],
                )),
                (Some(state), None) => steps.push((
                    WRITE_STATE,
                    vec![Param::Text(id.to_owned()), Param::Text(state.to_string())],
                )),
                (None, Some(last)) => steps.push((
                    WRITE_CALL,
                    vec![Param::Text(id.to_owned()), Param::Text(last.to_string())],
                )),
                (None, None) => {}
            }
            if let Some(progress) = object.get("progress") {
                let progress = progress
                    .as_i64()
                    .filter(|value| (0..=i64::from(i32::MAX)).contains(value))
                    .ok_or("progress is not a number")?;
                steps.push((
                    WRITE_PROGRESS,
                    vec![Param::Text(id.to_owned()), Param::Integer(progress as i32)],
                ));
            }
        } else {
            return Err("not an object".into());
        }
        if !steps.is_empty() {
            self.database.write_owned_steps(&steps).await?;
        }
        Ok(())
    }

    pub(crate) async fn close(&self, id: &str, now: i64) -> Result<(), Failure> {
        self.database
            .write_owned_steps(&[(CLOSE, vec![Param::Text(id.to_owned()), Param::Bigint(now)])])
            .await?;
        Ok(())
    }

    pub(crate) async fn close_run(
        &self,
        run: &str,
        except: Option<&str>,
        now: i64,
    ) -> Result<(), Failure> {
        match except {
            Some(id) => {
                self.database
                    .write_owned_steps(&[(
                        CLOSE_RUN_OTHER,
                        vec![
                            Param::Text(run.to_owned()),
                            Param::Text(id.to_owned()),
                            Param::Bigint(now),
                        ],
                    )])
                    .await?;
            }
            None => {
                self.database
                    .write_owned_steps(&[(
                        CLOSE_RUN,
                        vec![Param::Text(run.to_owned()), Param::Bigint(now)],
                    )])
                    .await?;
            }
        }
        Ok(())
    }

    pub(crate) async fn close_ended(&self, now: i64) -> Result<(), Failure> {
        self.database
            .write_owned_steps(&[(CLOSE_ENDED, vec![Param::Bigint(now)])])
            .await?;
        Ok(())
    }

    pub(crate) async fn delete(&self, id: &str) -> Result<(), Failure> {
        self.database
            .write_owned_steps(&[(DELETE, vec![Param::Text(id.to_owned())])])
            .await?;
        Ok(())
    }

    pub(crate) async fn clear(&self) -> Result<(), Failure> {
        self.database.write_owned_steps(&[(CLEAR, vec![])]).await?;
        Ok(())
    }

    pub(crate) async fn purge(&self, before: i64, created_before: i64) -> Result<(), Failure> {
        self.database
            .write_owned_steps(&[(
                PURGE,
                vec![Param::Bigint(before), Param::Bigint(created_before)],
            )])
            .await?;
        Ok(())
    }

    /// Tell workers work is waiting or a run is over, over Postgres.
    pub(crate) async fn control(&self, body: &Value) -> Result<(), Failure> {
        let payload = match body.get("type").and_then(Value::as_str) {
            Some("wake") => json!({ "type": "wake" }).to_string(),
            Some("stop") => {
                let run_id = body
                    .get("runId")
                    .and_then(Value::as_str)
                    .ok_or("stop needs runId")?;
                let by = body.get("by").and_then(Value::as_str).unwrap_or("");
                json!({ "type": "stop", "runId": run_id, "by": by }).to_string()
            }
            _ => return Err("not a control message".into()),
        };
        self.database
            .write_owned_steps(&[(NOTIFY, vec![Param::Text(payload)])])
            .await?;
        Ok(())
    }
}

fn proxy_response(response: axum::http::Response<Incoming>) -> Response {
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.into_body();
    let mut out = Response::builder().status(status);
    for (name, value) in headers.iter() {
        let lower = name.as_str();
        if hop_by_hop(lower)
            || lower.eq_ignore_ascii_case("x-powered-by")
            || lower.eq_ignore_ascii_case("date")
        {
            continue;
        }
        out = out.header(name, value);
    }
    out.body(Body::new(body))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

/// Read a callback's JSON body, or answer 400.
pub(crate) fn callback_body(body: &Bytes) -> Result<Value, Response> {
    serde_json::from_slice(body).map_err(|_| StatusCode::BAD_REQUEST.into_response())
}

/// The answer of a callback: nothing on success, 503 when Postgres refused.
pub(crate) fn callback_result(result: Result<(), Failure>) -> Response {
    match result {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => {
            eprintln!("[jobs] could not write access: {}", reasons(&*error));
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    }
}

/// `res.status(status).json({error})` with Express's headers.
pub(crate) async fn error_json(headers: &HeaderMap, status: StatusCode, message: &str) -> Response {
    let text = serde_json::json!({ "error": message }).to_string();
    match Json::from_text(text) {
        Ok(json) => json.changed_status(headers, status).await,
        Err(_) => status.into_response(),
    }
}
