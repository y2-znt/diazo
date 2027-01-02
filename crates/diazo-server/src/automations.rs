//! Scheduled workflows, owned by Rust (ADR 0017, 0019):
//! `GET`, `POST /api/automations`, `GET`, `PATCH`, `DELETE /api/automations/<id>`,
//! `GET /api/automations/<id>/runs` and the scheduled tick with its atomic
//! claim. Node keeps the durable run engine, approval ticks and the routes of
//! `/run`; Rust asks it over `/internal/automations/` for a claimed run and the
//! cleanup after a delete.

use std::{collections::HashSet, error::Error, sync::Arc, time::Duration};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::Value;
use tokio::{
    sync::{Mutex, Semaphore},
    time::sleep,
};
use tokio_postgres::Row;

use crate::{
    automation_rules::{
        CurrentInput, ParsedInput, Schedule, Trigger, check_trigger_steps, incomplete_reason,
        parse_head, parse_tail, schedule_next, steps_from_value, steps_values,
    },
    database::{Database, Param, reasons},
    express_route,
    json::Json,
    node::Node,
    preferences::{fail, parsed_body},
    session::{Sessions, now_ms},
};

type Failure = Box<dyn Error + Send + Sync>;

const LIST: &str = include_str!("../queries/automations_list.sql");
const GET: &str = include_str!("../queries/automation_get.sql");
const OWNED: &str = include_str!("../queries/automation_owned.sql");
const RUNS: &str = include_str!("../queries/automation_runs_list.sql");
const RUNS_BEFORE: &str = include_str!("../queries/automation_runs_before.sql");
const CURRENT: &str = include_str!("../queries/automation_current.sql");
const CREATE: &str = include_str!("../queries/automation_create.sql");
const UPDATE: &str = include_str!("../queries/automation_update.sql");
const CANVAS_ACCESS: &str = include_str!("../queries/automation_canvas_access.sql");
const DUE: &str = include_str!("../queries/automations_due.sql");
const CLAIM: &str = include_str!("../queries/automation_claim.sql");

const RELEASE: &str = include_str!("../queries/automation_release.sql");

const TICK: Duration = Duration::from_secs(60);

/// The letters of `nanoid`, as used for automation and run ids.
const LETTERS: &[u8; 64] = b"useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict";

#[derive(Clone)]
pub struct Automations {
    pub(crate) database: Arc<Database>,
    pub(crate) sessions: Sessions,
    pub(crate) node: Arc<Node>,
    pub(crate) base_url: String,
    pub(crate) jobs: Arc<Mutex<HashSet<String>>>,
    pub(crate) permits: Arc<Semaphore>,
}

#[derive(Debug, PartialEq)]
pub enum Asked {
    List,
    Get(String),
    Runs { id: String, before: Option<f64> },
    Create,
    Update(String),
    Delete(String),
    Run(String),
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
pub(crate) struct Run {
    pub(crate) id: String,
    pub(crate) automation_id: String,
    pub(crate) started_at: i64,
    pub(crate) ended_at: Option<i64>,
    pub(crate) status: String,
    pub(crate) summary: Option<String>,
    pub(crate) error: Option<String>,
    pub(crate) canvas_id: Option<String>,
    pub(crate) failure: Option<String>,
}

#[derive(Serialize)]
struct Done {
    ok: bool,
}

struct CurrentRow {
    input: CurrentInput,
    approval_since: i64,
    version: String,
}

impl Automations {
    pub fn new(
        database: Arc<Database>,
        sessions: Sessions,
        node: Arc<Node>,
        base_url: String,
    ) -> Self {
        Self {
            database,
            sessions,
            node,
            base_url,
            jobs: Arc::new(Mutex::new(HashSet::new())),
            permits: Arc::new(Semaphore::new(4)),
        }
    }

    /// The user of a request this server may answer, or `None` when the
    /// request goes back to Node.
    pub async fn writer(&self, headers: &HeaderMap) -> Option<String> {
        self.sessions.writer(headers).await
    }

    pub fn permits(&self, headers: &HeaderMap) -> bool {
        self.node.permits(headers)
    }

    pub fn start(&self) {
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                sleep(TICK).await;
                if let Err(error) = this.tick(now_ms()).await {
                    eprintln!("[automations] tick failed: {}", reasons(&*error));
                }
            }
        });
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(error) = this.tick_workflows().await {
                eprintln!("[automations] workflow tick failed: {}", reasons(&*error));
            }
            loop {
                sleep(Duration::from_secs(5)).await;
                if let Err(error) = this.tick_workflows().await {
                    eprintln!("[automations] workflow tick failed: {}", reasons(&*error));
                }
            }
        });
    }

    /// Fire every scheduled workflow whose time has come. The conditional
    /// update moves `next_run_at` only if it still holds the value read, so
    /// several replicas on one database let exactly one of them run each
    /// occurrence.
    pub async fn tick(&self, now: i64) -> Result<usize, Failure> {
        let now_text = now.to_string();
        let due = self.database.owned_rows(DUE, &[&now_text]).await?;
        let mut fired = 0;
        for row in &due {
            let id: String = row.try_get("id")?;
            let Some(old) = row.try_get::<_, Option<i64>>("next_run_at")? else {
                continue;
            };
            let schedule: Schedule =
                match serde_json::from_str(&row.try_get::<_, String>("schedule")?) {
                    Ok(schedule) => schedule,
                    Err(_) => continue,
                };
            let steps_text: String = row.try_get("steps")?;
            let steps = serde_json::from_str::<Value>(&steps_text)
                .map(|value| steps_from_value(&value))
                .unwrap_or_default();
            let trigger_text: String = row.try_get("trigger")?;
            let trigger = serde_json::from_str::<Value>(&trigger_text)
                .ok()
                .and_then(|value| Trigger::from_value(&value));
            let Some(trigger) = trigger else {
                continue;
            };
            let next = schedule_next(true, &trigger, &schedule, &steps, now);
            let claimed = self
                .database
                .write_owned_steps(&[(
                    CLAIM,
                    vec![
                        Param::Text(id.clone()),
                        Param::Bigint(old),
                        Param::NullableBigint(next),
                    ],
                )])
                .await?;
            if let Some(claim) = claimed.first().and_then(|rows| rows.first()) {
                let version: String = claim.try_get("version")?;
                fired += 1;
                let this = self.clone();
                let database = Arc::clone(&self.database);
                let id = id.clone();
                tokio::spawn(async move {
                    if let Err(error) = this.run_automation(&id, true, false).await {
                        eprintln!("[automations] run failed for {id}: {}", reasons(&*error));
                        if let Err(error) = database
                            .write_owned_steps(&[(
                                RELEASE,
                                vec![
                                    Param::Text(id.clone()),
                                    Param::Bigint(old),
                                    Param::Text(version),
                                ],
                            )])
                            .await
                        {
                            eprintln!(
                                "[automations] release failed for {id}: {}",
                                reasons(&*error)
                            );
                        }
                    }
                });
            }
        }
        Ok(fired)
    }

    /// Answers a request this server owns. A refused or broken request writes
    /// nothing.
    pub async fn answer(
        &self,
        asked: Asked,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        match asked {
            Asked::List => self.list(user, headers).await,
            Asked::Get(id) => match self.get(user, &id).await {
                Ok(Some(automation)) => said(&automation, headers, false).await,
                Ok(None) => not_found(headers).await,
                Err(error) => unavailable(headers, &*error).await,
            },
            Asked::Runs { id, before } => match self.runs(user, &id, before).await {
                Ok(Some(runs)) => said(&runs, headers, false).await,
                Ok(None) => not_found(headers).await,
                Err(error) => unavailable(headers, &*error).await,
            },
            Asked::Create => self.create(user, headers, body).await,
            Asked::Update(id) => self.update(user, &id, headers, body).await,
            Asked::Delete(id) => self.delete(user, &id, headers).await,
            Asked::Run(id) => self.run_now(user, &id, headers).await,
        }
    }

    async fn list(&self, user: &str, headers: &HeaderMap) -> Response {
        match self.database.owned_rows(LIST, &[user]).await {
            Ok(rows) => match rows_of(&rows) {
                Ok(items) => said(&items, headers, false).await,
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

    async fn create(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let parsed = match self.parse(&value, None, user).await {
            Ok(parsed) => parsed,
            Err(ParseError::Refused(message)) => {
                return fail(headers, StatusCode::BAD_REQUEST, &message).await;
            }
            Err(ParseError::Failed(error)) => return unavailable(headers, &*error).await,
        };
        let now = now_ms();
        let id = match random_id() {
            Ok(id) => id,
            Err(error) => return unavailable(headers, &*error).await,
        };
        let next = schedule_next(
            parsed.enabled,
            &parsed.trigger,
            &parsed.schedule,
            &parsed.steps,
            now,
        );
        let (schedule, steps, trigger) = match encoded_parts(&parsed) {
            Ok(parts) => parts,
            Err(error) => return unavailable(headers, &*error).await,
        };
        let statements = vec![(
            CREATE,
            vec![
                Param::Text(id.clone()),
                Param::Text(user.to_owned()),
                Param::Text(parsed.name.clone()),
                Param::Bool(parsed.enabled),
                Param::Text(schedule.clone()),
                Param::Text(steps.clone()),
                Param::Text(trigger.clone()),
                Param::Bigint(now),
                Param::NullableBigint(next),
                Param::Bigint(now),
                Param::Bigint(now),
            ],
        )];
        if let Err(error) = self.database.write_owned_steps(&statements).await {
            return unavailable(headers, &*error).await;
        }
        let automation = Automation {
            id,
            name: parsed.name,
            enabled: parsed.enabled,
            trigger: parsed.trigger.to_value(),
            schedule: match serde_json::to_value(&parsed.schedule) {
                Ok(value) => value,
                Err(error) => return unavailable(headers, &error).await,
            },
            steps: steps_values(&parsed.steps),
            next_run_at: next,
            last_run: None,
            created_at: now,
            updated_at: now,
        };
        said(&automation, headers, true).await
    }

    async fn update(&self, user: &str, id: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        /* A save computes from the row it read; the update succeeds only while
        that row still has the same xid. A concurrent save makes it retry on
        the new row, as a row lock would serialize the two on Node. */
        for _ in 0..32 {
            let rows = match self.database.owned_rows(CURRENT, &[id, user]).await {
                Ok(rows) => rows,
                Err(error) => return unavailable(headers, &*error).await,
            };
            let Some(row) = rows.first() else {
                return not_found(headers).await;
            };
            let current = match current_of(row) {
                Ok(current) => current,
                Err(error) => return unavailable(headers, &*error).await,
            };
            let parsed = match self.parse(&value, Some(&current.input), user).await {
                Ok(parsed) => parsed,
                Err(ParseError::Refused(message)) => {
                    return fail(headers, StatusCode::BAD_REQUEST, &message).await;
                }
                Err(ParseError::Failed(error)) => return unavailable(headers, &*error).await,
            };
            let now = now_ms();
            let next = schedule_next(
                parsed.enabled,
                &parsed.trigger,
                &parsed.schedule,
                &parsed.steps,
                now,
            );
            let incomplete_before =
                incomplete_reason(&current.input.steps, Some(&current.input.trigger)).is_some();
            let incomplete_after =
                incomplete_reason(&parsed.steps, Some(&parsed.trigger)).is_some();
            let approval_since = if current.input.trigger != parsed.trigger
                || (!current.input.enabled && parsed.enabled)
                || (incomplete_before && !incomplete_after)
            {
                now
            } else {
                current.approval_since
            };
            let (schedule, steps, trigger) = match encoded_parts(&parsed) {
                Ok(parts) => parts,
                Err(error) => return unavailable(headers, &*error).await,
            };
            let statements = vec![(
                UPDATE,
                vec![
                    Param::Text(id.to_owned()),
                    Param::Text(user.to_owned()),
                    Param::Text(parsed.name),
                    Param::Bool(parsed.enabled),
                    Param::Text(schedule),
                    Param::Text(steps),
                    Param::Text(trigger),
                    Param::Bigint(approval_since),
                    Param::NullableBigint(next),
                    Param::Bigint(now),
                    Param::Text(current.version),
                ],
            )];
            let updated = match self.database.write_owned_steps(&statements).await {
                Ok(rows) => rows,
                Err(error) => return unavailable(headers, &*error).await,
            };
            if updated.first().is_some_and(|rows| !rows.is_empty()) {
                return match self.get(user, id).await {
                    Ok(Some(automation)) => said(&automation, headers, true).await,
                    Ok(None) => not_found(headers).await,
                    Err(error) => unavailable(headers, &*error).await,
                };
            }
        }
        fail(
            headers,
            StatusCode::SERVICE_UNAVAILABLE,
            "the automation changed while saving, try again",
        )
        .await
    }

    async fn delete(&self, user: &str, id: &str, headers: &HeaderMap) -> Response {
        match self.delete_automation(user, id).await {
            Ok(true) => said(&Done { ok: true }, headers, true).await,
            Ok(false) => not_found(headers).await,
            Err(error) => unavailable(headers, &*error).await,
        }
    }

    async fn run_now(&self, user: &str, id: &str, headers: &HeaderMap) -> Response {
        let rows = match self.database.owned_rows(CURRENT, &[id, user]).await {
            Ok(rows) => rows,
            Err(error) => return unavailable(headers, &*error).await,
        };
        let Some(row) = rows.first() else {
            return not_found(headers).await;
        };
        let enabled: bool = match row.try_get("enabled") {
            Ok(enabled) => enabled,
            Err(error) => return unavailable(headers, &error).await,
        };
        if !enabled {
            return fail(
                headers,
                StatusCode::BAD_REQUEST,
                "Turn the automation on before running it",
            )
            .await;
        }
        match self.run_automation(id, false, false).await {
            Ok(Some(run)) => said(&run, headers, true).await,
            Ok(None) => {
                fail(
                    headers,
                    StatusCode::CONFLICT,
                    "Already running, or no unprocessed approved designs. New approvals run automatically.",
                )
                .await
            }
            Err(error) => unavailable(headers, &*error).await,
        }
    }

    async fn parse(
        &self,
        body: &Value,
        current: Option<&CurrentInput>,
        owner: &str,
    ) -> Result<ParsedInput, ParseError> {
        let (name, enabled, trigger) = parse_head(body, current).map_err(ParseError::Refused)?;
        if let Trigger::Approval { canvas_id } = &trigger
            && !canvas_id.is_empty()
            && !self
                .canvas_allowed(owner, canvas_id)
                .await
                .map_err(ParseError::Failed)?
        {
            return Err(ParseError::Refused(
                "the approval canvas is not yours".to_owned(),
            ));
        }
        let (schedule, steps) = parse_tail(body, current).map_err(ParseError::Refused)?;
        for step in &steps {
            let canvas_id = step.canvas_id();
            if canvas_id.is_empty() {
                continue;
            }
            if !self
                .canvas_allowed(owner, canvas_id)
                .await
                .map_err(ParseError::Failed)?
            {
                return Err(ParseError::Refused(
                    "one of the canvases is not yours".to_owned(),
                ));
            }
        }
        let parsed = ParsedInput {
            name,
            enabled,
            trigger,
            schedule,
            steps,
        };
        check_trigger_steps(&parsed).map_err(ParseError::Refused)?;
        Ok(parsed)
    }

    pub(crate) async fn canvas_allowed(&self, owner: &str, canvas: &str) -> Result<bool, Failure> {
        let rows = self
            .database
            .owned_rows(CANVAS_ACCESS, &[owner, canvas])
            .await?;
        Ok(rows
            .first()
            .map(|row| row.try_get("allowed"))
            .transpose()?
            .unwrap_or(false))
    }
}

enum ParseError {
    Refused(String),
    Failed(Failure),
}

fn encoded_parts(parsed: &ParsedInput) -> Result<(String, String, String), Failure> {
    let schedule = serde_json::to_string(&parsed.schedule)?;
    let steps = serde_json::to_string(&steps_values(&parsed.steps))?;
    let trigger = serde_json::to_string(&parsed.trigger.to_value())?;
    Ok((schedule, steps, trigger))
}

fn random_id() -> Result<String, Failure> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes)?;
    Ok(bytes
        .iter()
        .map(|byte| char::from(LETTERS[usize::from(byte % 64)]))
        .collect())
}

fn current_of(row: &Row) -> Result<CurrentRow, Failure> {
    let schedule_text: String = row.try_get("schedule")?;
    let steps_text: String = row.try_get("steps")?;
    let trigger_text: String = row.try_get("trigger")?;
    let schedule: Schedule = serde_json::from_str(&schedule_text)?;
    let steps = steps_from_value(&serde_json::from_str::<Value>(&steps_text)?);
    let trigger: Value = serde_json::from_str(&trigger_text)?;
    let trigger = Trigger::from_value(&trigger).ok_or("unknown automation trigger")?;
    Ok(CurrentRow {
        input: CurrentInput {
            name: row.try_get("name")?,
            enabled: row.try_get("enabled")?,
            trigger,
            schedule,
            steps,
        },
        approval_since: row.try_get("approval_since")?,
        version: row.try_get("version")?,
    })
}

async fn said<T: Serialize>(value: &T, headers: &HeaderMap, changed: bool) -> Response {
    match Json::of(value).await {
        Ok(json) if changed => json.changed_status(headers, StatusCode::OK).await,
        Ok(json) => json.answer_status(headers, StatusCode::OK).await,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn not_found(headers: &HeaderMap) -> Response {
    fail(headers, StatusCode::NOT_FOUND, "not found").await
}

async fn unavailable(headers: &HeaderMap, error: &(dyn Error + Send + Sync + 'static)) -> Response {
    eprintln!("automations failed: {}", reasons(error));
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

pub(crate) fn run_of(row: &Row) -> Result<Run, Failure> {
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
    let parts = express_route::segments(uri)?;
    let [api, base, rest @ ..] = parts.as_slice() else {
        return None;
    };
    if !express_route::literal(api, "api") || !express_route::literal(base, "automations") {
        return None;
    }
    match (method, rest) {
        (&Method::GET, []) => Some(Asked::List),
        (&Method::POST, []) => Some(Asked::Create),
        (&Method::GET, [id]) => Some(Asked::Get(express_route::param(id)?)),
        (&Method::PATCH, [id]) => Some(Asked::Update(express_route::param(id)?)),
        (&Method::DELETE, [id]) => Some(Asked::Delete(express_route::param(id)?)),
        (&Method::POST, [id, run]) if express_route::literal(run, "run") => {
            Some(Asked::Run(express_route::param(id)?))
        }
        (&Method::GET, [id, runs]) if express_route::literal(runs, "runs") => Some(Asked::Runs {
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
        assert_eq!(asked(Method::POST, "/api/automations"), Some(Asked::Create));
        assert_eq!(
            asked(Method::PATCH, "/api/automations/a1"),
            Some(Asked::Update("a1".to_owned()))
        );
        assert_eq!(
            asked(Method::DELETE, "/api/automations/a1"),
            Some(Asked::Delete("a1".to_owned()))
        );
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
        assert_eq!(
            asked(Method::POST, "/api/automations/a1/run"),
            Some(Asked::Run("a1".to_owned()))
        );
        for (method, uri) in [
            (Method::PUT, "/api/automations/a1"),
            (Method::GET, "/api/automations/a1/unknown"),
            (Method::GET, "/api/automations/a1/runs/more"),
            (Method::GET, "/api/automation"),
            (Method::GET, "/api/%61utomations"),
            (Method::POST, "/api/automations/a1"),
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
