//! Scheduled workflows, read by Rust (ADR 0017):
//! `GET /api/automations`, `GET /api/automations/<id>` and
//! `GET /api/automations/<id>/runs`. Writes, the scheduler and the runs stay on
//! Node until the next slices; same hand-back as `preferences.rs`.

use std::{error::Error, sync::Arc};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::Value;
use tokio_postgres::Row;

use crate::{
    database::{Database, reasons},
    express_route,
    json::Json,
    preferences::fail,
    session::Sessions,
};

type Failure = Box<dyn Error + Send + Sync>;

const LIST: &str = include_str!("../queries/automations_list.sql");
const GET: &str = include_str!("../queries/automation_get.sql");
const OWNED: &str = include_str!("../queries/automation_owned.sql");
const RUNS: &str = include_str!("../queries/automation_runs_list.sql");
const RUNS_BEFORE: &str = include_str!("../queries/automation_runs_before.sql");

pub struct Automations {
    database: Arc<Database>,
    sessions: Sessions,
}

#[derive(Debug, PartialEq)]
pub enum Asked {
    List,
    Get(String),
    Runs { id: String, before: Option<f64> },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LastRun {
    id: String,
    started_at: i64,
    status: String,
    summary: Option<String>,
    failure: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Automation {
    id: String,
    name: String,
    enabled: bool,
    trigger: Value,
    schedule: Value,
    steps: Value,
    next_run_at: Option<i64>,
    last_run: Option<LastRun>,
    created_at: i64,
    updated_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    id: String,
    automation_id: String,
    started_at: i64,
    ended_at: Option<i64>,
    status: String,
    summary: Option<String>,
    error: Option<String>,
    canvas_id: Option<String>,
    failure: Option<String>,
}

impl Automations {
    pub fn new(database: Arc<Database>, sessions: Sessions) -> Self {
        Self { database, sessions }
    }

    /// The user of a request this server may answer, or `None` when the
    /// request goes back to Node.
    pub async fn writer(&self, headers: &HeaderMap) -> Option<String> {
        self.sessions.writer(headers).await
    }

    /// Answers a request this server owns. It never writes.
    pub async fn answer(
        &self,
        asked: Asked,
        user: &str,
        headers: &HeaderMap,
        _body: &[u8],
    ) -> Response {
        match asked {
            Asked::List => self.list(user, headers).await,
            Asked::Get(id) => match self.get(user, &id).await {
                Ok(Some(automation)) => match Json::of(&automation).await {
                    Ok(json) => json.answer(headers).await,
                    Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                },
                Ok(None) => not_found(headers).await,
                Err(error) => unavailable(headers, &*error).await,
            },
            Asked::Runs { id, before } => match self.runs(user, &id, before).await {
                Ok(Some(runs)) => match Json::of(&runs).await {
                    Ok(json) => json.answer(headers).await,
                    Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                },
                Ok(None) => not_found(headers).await,
                Err(error) => unavailable(headers, &*error).await,
            },
        }
    }

    async fn list(&self, user: &str, headers: &HeaderMap) -> Response {
        match self.database.owned_rows(LIST, &[user]).await {
            Ok(rows) => match rows_of(&rows) {
                Ok(items) => match Json::of(&items).await {
                    Ok(json) => json.answer(headers).await,
                    Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                },
                Err(error) => unavailable(headers, &*error).await,
            },
            Err(error) => unavailable(headers, &*error).await,
        }
    }

    async fn get(&self, user: &str, id: &str) -> Result<Option<Automation>, Failure> {
        let rows = self.database.owned_rows(GET, &[id, user]).await?;
        rows.first().map(automation_of).transpose()
    }

    async fn runs(
        &self,
        user: &str,
        id: &str,
        before: Option<f64>,
    ) -> Result<Option<Vec<Run>>, Failure> {
        if self
            .database
            .owned_rows(OWNED, &[id, user])
            .await?
            .is_empty()
        {
            return Ok(None);
        }
        let rows = match before {
            Some(before) => {
                let text = js_number_text(before);
                self.database.owned_rows(RUNS_BEFORE, &[id, &text]).await?
            }
            None => self.database.owned_rows(RUNS, &[id]).await?,
        };
        let runs = rows.iter().map(run_of).collect::<Result<Vec<_>, _>>()?;
        Ok(Some(runs))
    }
}

async fn not_found(headers: &HeaderMap) -> Response {
    fail(headers, StatusCode::NOT_FOUND, "not found").await
}

async fn unavailable(headers: &HeaderMap, error: &(dyn Error + Send + Sync + 'static)) -> Response {
    eprintln!("automations not read: {}", reasons(error));
    fail(
        headers,
        StatusCode::INTERNAL_SERVER_ERROR,
        "automations unavailable",
    )
    .await
}

fn value_of(text: Option<String>) -> Result<Option<Value>, Failure> {
    text.map(|text| serde_json::from_str(&text).map_err(Into::into))
        .transpose()
}

fn rows_of(rows: &[Row]) -> Result<Vec<Automation>, Failure> {
    rows.iter().map(automation_of).collect()
}

fn automation_of(row: &Row) -> Result<Automation, Failure> {
    let last_id: Option<String> = row.try_get("last_id")?;
    let last_run = match last_id {
        None => None,
        Some(id) => Some(LastRun {
            id,
            started_at: row.try_get("last_started_at")?,
            status: row.try_get("last_status")?,
            summary: row.try_get("last_summary")?,
            failure: reconnect(row.try_get("last_failure")?),
        }),
    };
    Ok(Automation {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        enabled: row.try_get("enabled")?,
        trigger: value_of(row.try_get("trigger")?)?.unwrap_or(Value::Null),
        schedule: value_of(row.try_get("schedule")?)?.unwrap_or(Value::Null),
        steps: value_of(row.try_get("steps")?)?.unwrap_or(Value::Null),
        next_run_at: row.try_get("next_run_at")?,
        last_run,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn run_of(row: &Row) -> Result<Run, Failure> {
    Ok(Run {
        id: row.try_get("id")?,
        automation_id: row.try_get("automation_id")?,
        started_at: row.try_get("started_at")?,
        ended_at: row.try_get("ended_at")?,
        status: row.try_get("status")?,
        summary: row.try_get("summary")?,
        error: row.try_get("error")?,
        canvas_id: row.try_get("canvas_id")?,
        failure: reconnect(row.try_get("failure")?),
    })
}

fn reconnect(value: Option<String>) -> Option<String> {
    value.filter(|failure| failure == "reconnect")
}

/// What is asked for, when it is written as the app writes it.
pub fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    if *method != Method::GET {
        return None;
    }
    let parts = express_route::segments(uri)?;
    let [api, base, rest @ ..] = parts.as_slice() else {
        return None;
    };
    if !express_route::literal(api, "api") || !express_route::literal(base, "automations") {
        return None;
    }
    match rest {
        [] => Some(Asked::List),
        [id] => Some(Asked::Get(express_route::param(id)?)),
        [id, runs] if express_route::literal(runs, "runs") => Some(Asked::Runs {
            id: express_route::param(id)?,
            before: before_of(uri.query())?,
        }),
        _ => None,
    }
}

/// `Number(req.query.before) || undefined`, or `None` to leave the request to
/// Node when the query is not a plain single value.
fn before_of(query: Option<&str>) -> Option<Option<f64>> {
    let Some(query) = query else {
        return Some(None);
    };
    let mut seen = false;
    let mut raw = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = decode_query(key)?;
        if key == "before" {
            if seen {
                return None;
            }
            seen = true;
            raw = Some(decode_query(value)?);
        } else if key.starts_with("before[") {
            return None;
        }
    }
    let Some(raw) = raw else {
        return Some(None);
    };
    let number = js_number(&raw)?;
    match number {
        None => Some(None),
        Some(0.0) => Some(None),
        Some(number) => Some(Some(number)),
    }
}

fn decode_query(raw: &str) -> Option<String> {
    let spaced = raw.replace('+', " ");
    percent_encoding::percent_decode_str(&spaced)
        .decode_utf8()
        .ok()
        .map(|text| text.into_owned())
}

/// `Number(text)` where the inner `None` is NaN. The outer `None` is a value
/// left to Node (infinities that Node would refuse to bind).
fn js_number(text: &str) -> Option<Option<f64>> {
    let text = text.trim();
    if text.is_empty() {
        return Some(Some(0.0));
    }
    if text == "Infinity" || text == "+Infinity" {
        return None;
    }
    if text == "-Infinity" {
        return None;
    }
    if let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        return Some(u64::from_str_radix(hex, 16).ok().map(|value| value as f64));
    }
    if let Some(bin) = text.strip_prefix("0b").or_else(|| text.strip_prefix("0B")) {
        return Some(u64::from_str_radix(bin, 2).ok().map(|value| value as f64));
    }
    if let Some(oct) = text.strip_prefix("0o").or_else(|| text.strip_prefix("0O")) {
        return Some(u64::from_str_radix(oct, 8).ok().map(|value| value as f64));
    }
    if text == "NaN" || text == "+NaN" || text == "-NaN" {
        return Some(None);
    }
    // Rust reads `inf`, JavaScript does not.
    if text.eq_ignore_ascii_case("inf")
        || text.eq_ignore_ascii_case("+inf")
        || text.eq_ignore_ascii_case("-inf")
        || text.eq_ignore_ascii_case("infinity")
        || text.eq_ignore_ascii_case("+infinity")
        || text.eq_ignore_ascii_case("-infinity")
    {
        return Some(None);
    }
    Some(text.parse::<f64>().ok())
}

/// The number as Postgres reads it from a JavaScript number.
fn js_number_text(number: f64) -> String {
    let text = format!("{number}");
    if text == "-0" { "0".to_owned() } else { text }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_address_is_ours() {
        let asked =
            |method: Method, uri: &'static str| super::asked(&method, &Uri::from_static(uri));
        assert_eq!(asked(Method::GET, "/api/automations"), Some(Asked::List));
        assert_eq!(asked(Method::GET, "/api/automations/"), Some(Asked::List));
        assert_eq!(
            asked(Method::GET, "/API/Automations?x=1"),
            Some(Asked::List)
        );
        assert_eq!(
            asked(Method::GET, "/api/automations/a1"),
            Some(Asked::Get("a1".to_owned()))
        );
        assert_eq!(
            asked(Method::GET, "/api/automations/a1/runs"),
            Some(Asked::Runs {
                id: "a1".to_owned(),
                before: None
            })
        );
        assert_eq!(
            asked(Method::GET, "/api/automations/a1/runs?before=1234"),
            Some(Asked::Runs {
                id: "a1".to_owned(),
                before: Some(1234.0)
            })
        );
        assert_eq!(
            asked(Method::GET, "/api/automations/a1/runs?before=abc"),
            Some(Asked::Runs {
                id: "a1".to_owned(),
                before: None
            })
        );
        for (method, uri) in [
            (Method::POST, "/api/automations"),
            (Method::PATCH, "/api/automations/a1"),
            (Method::DELETE, "/api/automations/a1"),
            (Method::POST, "/api/automations/a1/run"),
            (Method::GET, "/api/automations/a1/unknown"),
            (Method::GET, "/api/automations/a1/runs/more"),
            (Method::GET, "/api/automation"),
            (Method::GET, "/api/%61utomations"),
        ] {
            assert_eq!(
                super::asked(&method, &Uri::from_static(uri)),
                None,
                "{method} {uri}"
            );
        }
    }

    #[test]
    fn before_is_read_like_number_of_a_query_value() {
        assert_eq!(before_of(Some("before=")), Some(None));
        assert_eq!(before_of(Some("before=0")), Some(None));
        assert_eq!(before_of(Some("before=abc")), Some(None));
        assert_eq!(before_of(Some("before=-5")), Some(Some(-5.0)));
        assert_eq!(before_of(Some("before=1.5")), Some(Some(1.5)));
        assert_eq!(before_of(Some("before=0x10")), Some(Some(16.0)));
        assert_eq!(before_of(Some("before=1&before=2")), None);
        assert_eq!(before_of(Some("before[]=1")), None);
        assert_eq!(before_of(Some("before=Infinity")), None);
        assert_eq!(before_of(Some("other=1")), Some(None));
        assert_eq!(before_of(Some("before=%31%32")), Some(Some(12.0)));
    }

    #[test]
    fn values_are_checked() {
        assert!(reconnect(Some("reconnect".to_owned())).is_some());
        assert!(reconnect(Some("other".to_owned())).is_none());
        assert!(reconnect(None).is_none());
    }
}
