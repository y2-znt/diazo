//! Reading runs, their events, frames, replay, usage and room lists
//! (DIA-210). Rust owns no run writes here: Node keeps writing `runs`,
//! `run_events`, `run_frames` and `agent_runs` until the lifecycle sub-issue;
//! these reads mirror `server/runs.ts`, `server/runList.ts`,
//! `server/runReplay.ts`, `server/runReview.ts` and `server/agentRuns.ts`.

use std::error::Error;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::Value as JsonValue;
use tokio_postgres::Row;

use crate::{
    canvas_state::{column, opt_column, opt_text, text},
    database::Database,
    jsjson::JsValue,
};

type Failure = Box<dyn Error + Send + Sync>;

const RUNS_CANVAS: &str = include_str!("../queries/runs_canvas.sql");
const RUN_BY_ID: &str = include_str!("../queries/run_by_id.sql");
const RUN_LIST_PAGE: &str = include_str!("../queries/run_list_page.sql");
const RUN_LIST_TALLIES: &str = include_str!("../queries/run_list_tallies.sql");
const RUNS_QUEUED: &str = include_str!("../queries/runs_queued.sql");
const RUN_EVENTS_PAGE: &str = include_str!("../queries/run_events_page.sql");
const RUNS_ROOM_ACTIVE: &str = include_str!("../queries/runs_room_active.sql");
const RUNS_ROOM_REVIEWS: &str = include_str!("../queries/runs_room_reviews.sql");
const RUNS_ROOM_SETTLED: &str = include_str!("../queries/runs_room_settled.sql");
const PENDING_FRAMES: &str = include_str!("../queries/pending_frames.sql");
const RUN_FRAMES: &str = include_str!("../queries/run_frames.sql");
const FRAME_LIVE: &str = include_str!("../queries/frame_live.sql");
const FRAME_VERSIONS_LIST: &str = include_str!("../queries/frame_versions_list.sql");
const RUN_VERSIONED_FRAMES: &str = include_str!("../queries/run_versioned_frames.sql");
const RUN_ACTIVITY: &str = include_str!("../queries/run_activity.sql");
const AGENT_RUN_BY_ID: &str = include_str!("../queries/agent_run_by_id.sql");
const AGENT_RUNS_CANVAS: &str = include_str!("../queries/agent_runs_canvas.sql");

const RUN_KINDS: [&str; 6] = ["chat", "task", "review", "duel", "automation", "external"];
const RUN_STATES: [&str; 7] = [
    "queued",
    "running",
    "needs_input",
    "needs_review",
    "done",
    "failed",
    "stopped",
];
const RUN_OUTCOMES: [&str; 3] = ["kept", "reverted", "mixed"];
const RUN_EVENT_TYPES: [&str; 12] = [
    "state",
    "text",
    "step_start",
    "step_end",
    "frame_touched",
    "steps",
    "plan",
    "question",
    "answer",
    "review_decision",
    "usage",
    "error",
];
const FRAME_REVIEWS: [&str; 3] = ["pending", "kept", "reverted"];

#[derive(Clone, Debug)]
pub(crate) struct RunRow {
    pub id: String,
    pub canvas_id: String,
    page_id: Option<String>,
    kind: String,
    agent: String,
    owner_id: Option<String>,
    owner_name: String,
    state: String,
    title: String,
    frame_ids: Vec<String>,
    model: Option<String>,
    effort: Option<String>,
    provider: Option<String>,
    attempt: i32,
    tokens_in: i32,
    tokens_out: i32,
    cost_usd: Option<f64>,
    error: Option<String>,
    pub created_at: i64,
    started_at: Option<i64>,
    ended_at: Option<i64>,
    task_id: Option<String>,
    chat_message_id: Option<String>,
    thread_id: Option<String>,
    progress: Option<JsValue>,
    agent_run_id: Option<String>,
    route: Option<String>,
    route_agent: Option<String>,
    outcome: Option<String>,
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.is_empty())
}

fn valid_run_kind(text: &str) -> bool {
    RUN_KINDS.contains(&text)
}

fn valid_run_state(text: &str) -> bool {
    RUN_STATES.contains(&text)
}

fn valid_run_outcome(text: &str) -> bool {
    RUN_OUTCOMES.contains(&text)
}

fn valid_event_type(text: &str) -> bool {
    RUN_EVENT_TYPES.contains(&text)
}

fn valid_frame_review(text: &str) -> bool {
    FRAME_REVIEWS.contains(&text)
}

fn frame_ids_of(raw: Option<String>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<JsonValue>(&raw) else {
        return Vec::new();
    };
    let JsonValue::Array(items) = parsed else {
        return Vec::new();
    };
    items
        .into_iter()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

fn progress_of(raw: Option<String>) -> Option<JsValue> {
    let raw = raw?;
    let value = JsValue::from_jsonb(&raw).ok()?;
    value.truthy().then_some(value)
}

fn parse_run(row: &Row) -> Result<RunRow, Failure> {
    let raw_kind = text(row, "kind")?;
    let raw_state = text(row, "state")?;
    let route = opt_text(row, "route")?;
    let route_agent = opt_text(row, "route_agent")?;
    Ok(RunRow {
        id: text(row, "id")?,
        canvas_id: text(row, "canvas_id")?,
        page_id: nonempty(opt_text(row, "page_id")?),
        kind: if valid_run_kind(&raw_kind) {
            raw_kind
        } else {
            "task".to_owned()
        },
        agent: text(row, "agent")?,
        owner_id: nonempty(opt_text(row, "owner_id")?),
        owner_name: text(row, "owner_name")?,
        state: if valid_run_state(&raw_state) {
            raw_state
        } else {
            "failed".to_owned()
        },
        title: text(row, "title")?,
        frame_ids: frame_ids_of(opt_text(row, "frame_ids")?),
        model: nonempty(opt_text(row, "model")?),
        effort: nonempty(opt_text(row, "effort")?),
        provider: nonempty(opt_text(row, "provider")?),
        attempt: column::<i32>(row, "attempt")?,
        tokens_in: column::<i32>(row, "tokens_in")?,
        tokens_out: column::<i32>(row, "tokens_out")?,
        cost_usd: opt_column::<f64>(row, "cost_usd")?,
        error: nonempty(opt_text(row, "error")?),
        created_at: column::<i64>(row, "created_at")?,
        started_at: opt_column::<i64>(row, "started_at")?,
        ended_at: opt_column::<i64>(row, "ended_at")?,
        task_id: nonempty(opt_text(row, "task_id")?),
        chat_message_id: nonempty(opt_text(row, "chat_message_id")?),
        thread_id: nonempty(opt_text(row, "thread_id")?),
        progress: progress_of(opt_text(row, "progress")?),
        agent_run_id: nonempty(opt_text(row, "agent_run_id")?),
        route,
        route_agent,
        outcome: opt_text(row, "outcome")?.filter(|outcome| valid_run_outcome(outcome)),
    })
}

pub(crate) fn run_json(run: &RunRow, with_cost: bool) -> JsValue {
    let mut fields: Vec<(&str, JsValue)> = Vec::new();
    fields.push(("id", JsValue::from(run.id.clone())));
    fields.push(("canvasId", JsValue::from(run.canvas_id.clone())));
    if let Some(page_id) = &run.page_id {
        fields.push(("pageId", JsValue::from(page_id.clone())));
    }
    fields.push(("kind", JsValue::from(run.kind.clone())));
    fields.push(("agent", JsValue::from(run.agent.clone())));
    let mut owner: Vec<(&str, JsValue)> = Vec::new();
    if let Some(owner_id) = &run.owner_id {
        owner.push(("userId", JsValue::from(owner_id.clone())));
    }
    owner.push(("name", JsValue::from(run.owner_name.clone())));
    fields.push(("owner", JsValue::object(owner)));
    fields.push(("state", JsValue::from(run.state.clone())));
    fields.push(("title", JsValue::from(run.title.clone())));
    fields.push((
        "frameIds",
        JsValue::Array(run.frame_ids.iter().cloned().map(JsValue::from).collect()),
    ));
    if let Some(model) = &run.model {
        fields.push(("model", JsValue::from(model.clone())));
    }
    if let Some(effort) = &run.effort {
        fields.push(("effort", JsValue::from(effort.clone())));
    }
    if let Some(provider) = &run.provider {
        fields.push(("provider", JsValue::from(provider.clone())));
    }
    fields.push(("attempt", JsValue::from(run.attempt)));
    fields.push(("tokensIn", JsValue::from(run.tokens_in)));
    fields.push(("tokensOut", JsValue::from(run.tokens_out)));
    if with_cost && let Some(cost) = run.cost_usd {
        fields.push(("costUsd", JsValue::from(cost)));
    }
    if let Some(error) = &run.error {
        fields.push(("error", JsValue::from(error.clone())));
    }
    fields.push(("createdAt", JsValue::from(run.created_at)));
    if let Some(started_at) = run.started_at {
        fields.push(("startedAt", JsValue::from(started_at)));
    }
    if let Some(ended_at) = run.ended_at {
        fields.push(("endedAt", JsValue::from(ended_at)));
    }
    if let Some(task_id) = &run.task_id {
        fields.push(("taskId", JsValue::from(task_id.clone())));
    }
    if let Some(chat_message_id) = &run.chat_message_id {
        fields.push(("chatMessageId", JsValue::from(chat_message_id.clone())));
    }
    if let Some(thread_id) = &run.thread_id {
        fields.push(("threadId", JsValue::from(thread_id.clone())));
    }
    if let Some(progress) = &run.progress {
        fields.push(("progress", progress.clone()));
    }
    if let Some(agent_run_id) = &run.agent_run_id {
        fields.push(("agentRunId", JsValue::from(agent_run_id.clone())));
    }
    if run.route.as_deref() == Some("outside") {
        let mut route: Vec<(&str, JsValue)> = vec![("to", JsValue::from("outside"))];
        if let Some(agent) = run.route_agent.as_deref().filter(|name| !name.is_empty()) {
            route.push(("agent", JsValue::from(agent)));
        }
        fields.push(("route", JsValue::object(route)));
    }
    if let Some(outcome) = &run.outcome {
        fields.push(("outcome", JsValue::from(outcome.clone())));
    }
    JsValue::object(fields)
}

pub(crate) async fn find_run(db: &Database, id: &str) -> Result<Option<RunRow>, Failure> {
    let rows = db.owned_rows(RUN_BY_ID, &[id]).await?;
    rows.first().map(parse_run).transpose()
}

pub(crate) async fn list_runs(
    db: &Database,
    canvas: &str,
    limit: i64,
    with_cost: bool,
) -> Result<JsValue, Failure> {
    let limit_text = limit.max(1).to_string();
    let rows = db.owned_rows(RUNS_CANVAS, &[canvas, &limit_text]).await?;
    let runs = rows.iter().map(parse_run).collect::<Result<Vec<_>, _>>()?;
    Ok(JsValue::Array(
        runs.iter().map(|run| run_json(run, with_cost)).collect(),
    ))
}

pub(crate) struct RunListQuery {
    pub filter: Option<String>,
    pub agent: Option<String>,
    pub kind: Option<String>,
    pub thread: Option<String>,
    pub cursor: Option<String>,
    pub since: Option<i64>,
    pub limit: i64,
}

pub(crate) enum RunListError {
    BadRequest(&'static str),
    Failure(Failure),
}

impl From<Failure> for RunListError {
    fn from(error: Failure) -> Self {
        Self::Failure(error)
    }
}

fn decode_cursor(cursor: &str) -> Option<(i64, String)> {
    let bytes = URL_SAFE_NO_PAD.decode(cursor.trim_end_matches('=')).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let (at, id) = text.split_once('.')?;
    if at.is_empty() || at.len() > 15 || !at.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if id.is_empty()
        || id
            .chars()
            .any(|letter| matches!(letter, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
    {
        return None;
    }
    Some((at.parse::<i64>().ok()?, id.to_owned()))
}

fn encode_cursor(created_at: i64, id: &str) -> String {
    URL_SAFE_NO_PAD.encode(format!("{created_at}.{id}"))
}

struct RunTally {
    state: String,
    listed: i32,
    recent: i32,
    cost: Option<f64>,
}

fn parse_tally(row: &Row) -> Result<RunTally, Failure> {
    Ok(RunTally {
        state: text(row, "state")?,
        listed: column::<i32>(row, "listed")?,
        recent: column::<i32>(row, "recent")?,
        cost: opt_column::<f64>(row, "cost")?,
    })
}

fn filter_of(state: &str) -> &'static str {
    match state {
        "needs_input" | "needs_review" => "needs_me",
        "queued" | "running" => "working",
        _ => "settled",
    }
}

struct QueuedRun {
    id: String,
    canvas_id: String,
    routed: bool,
    created_at: i64,
}

async fn queue_places(db: &Database, canvas: &str) -> Result<Vec<(String, usize)>, Failure> {
    let rows = db.owned_rows(RUNS_QUEUED, &[]).await?;
    let mut queued = Vec::with_capacity(rows.len());
    for row in &rows {
        let route = opt_text(row, "route")?;
        queued.push(QueuedRun {
            id: text(row, "id")?,
            canvas_id: text(row, "canvas_id")?,
            routed: route.as_deref() == Some("outside"),
            created_at: column::<i64>(row, "created_at")?,
        });
    }
    queued.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut places = Vec::new();
    let mut plain = 0usize;
    let mut routed = 0usize;
    for run in queued {
        if run.routed {
            if run.canvas_id == canvas {
                routed += 1;
                places.push((run.id, routed));
            }
        } else {
            plain += 1;
            places.push((run.id, plain));
        }
    }
    Ok(places)
}

pub(crate) async fn run_list(
    db: &Database,
    canvas: &str,
    query: &RunListQuery,
    with_cost: bool,
) -> Result<JsValue, RunListError> {
    let after = match query.cursor.as_deref() {
        Some(cursor) => Some(decode_cursor(cursor).ok_or(RunListError::BadRequest(
            "cursor is not one this list answered",
        ))?),
        None => None,
    };
    let filter = query.filter.clone().unwrap_or_default();
    let agent = query.agent.clone().unwrap_or_default();
    let kind = query.kind.clone().unwrap_or_default();
    let thread = query.thread.clone().unwrap_or_default();
    let since = query
        .since
        .map(|value| value.to_string())
        .unwrap_or_default();
    let (after_at, after_id) = match &after {
        Some((at, id)) => (at.to_string(), id.clone()),
        None => (String::new(), String::new()),
    };
    let page_limit = query.limit.max(1) + 1;
    let page_limit_text = page_limit.to_string();

    let page_rows = db
        .owned_rows(
            RUN_LIST_PAGE,
            &[
                canvas,
                &filter,
                &agent,
                &kind,
                &thread,
                &after_at,
                &after_id,
                &page_limit_text,
            ],
        )
        .await?;
    let tally_rows = db
        .owned_rows(RUN_LIST_TALLIES, &[canvas, &agent, &kind, &thread, &since])
        .await?;

    let stored = page_rows
        .iter()
        .map(parse_run)
        .collect::<Result<Vec<_>, _>>()?;
    let mut counts = [0i64; 3];
    let mut tallies = Vec::with_capacity(tally_rows.len());
    for row in &tally_rows {
        let tally = parse_tally(row)?;
        match filter_of(&tally.state) {
            "needs_me" => counts[0] += i64::from(tally.listed),
            "working" => counts[1] += i64::from(tally.listed),
            _ => counts[2] += i64::from(tally.listed),
        }
        tallies.push(tally);
    }
    let limit = usize::try_from(query.limit.max(1)).unwrap_or(usize::MAX);
    let has_more = stored.len() > limit;
    let page = &stored[..stored.len().min(limit)];

    let places: Vec<(String, usize)> = if page.iter().any(|run| run.state == "queued") {
        queue_places(db, canvas).await?
    } else {
        Vec::new()
    };
    let mut runs = Vec::with_capacity(page.len());
    for run in page {
        let mut value = run_json(run, with_cost);
        if run.state == "queued"
            && let Some(position) = places
                .iter()
                .find(|(id, _)| id == &run.id)
                .map(|(_, place)| *place)
            && let JsValue::Object(ref mut fields) = value
        {
            fields.push(("queuePosition".to_owned(), JsValue::from(position)));
        }
        runs.push(value);
    }

    let mut page_fields: Vec<(&str, JsValue)> = vec![("runs", JsValue::Array(runs))];
    if has_more && let Some(last) = page.last() {
        page_fields.push((
            "nextCursor",
            JsValue::from(encode_cursor(last.created_at, &last.id)),
        ));
    }
    page_fields.push((
        "counts",
        JsValue::object(vec![
            ("needs_me", JsValue::from(counts[0])),
            ("working", JsValue::from(counts[1])),
            ("settled", JsValue::from(counts[2])),
        ]),
    ));
    if query.since.is_some() {
        let recent: i64 = tallies.iter().map(|tally| i64::from(tally.recent)).sum();
        let mut totals: Vec<(&str, JsValue)> = vec![("runs", JsValue::from(recent))];
        if with_cost {
            let costs: Vec<f64> = tallies.iter().filter_map(|tally| tally.cost).collect();
            if !costs.is_empty() {
                totals.push(("costUsd", JsValue::from(costs.into_iter().sum::<f64>())));
            }
        }
        page_fields.push(("totals", JsValue::object(totals)));
    }
    Ok(JsValue::object(page_fields))
}

fn parse_event(row: &Row) -> Result<Option<(i64, JsValue)>, Failure> {
    let raw_type = text(row, "type")?;
    if !valid_event_type(&raw_type) {
        return Ok(None);
    }
    let payload_text = opt_text(row, "payload")?.unwrap_or_else(|| "null".to_owned());
    let payload = JsValue::from_jsonb(&payload_text).unwrap_or(JsValue::Null);
    let event = JsValue::object(vec![
        ("runId", JsValue::from(text(row, "run_id")?)),
        ("seq", JsValue::from(column::<i32>(row, "seq")?)),
        ("at", JsValue::from(column::<i64>(row, "at")?)),
        ("type", JsValue::from(raw_type)),
        ("payload", payload),
    ]);
    Ok(Some((column::<i32>(row, "seq")? as i64, event)))
}

fn event_without_cost(event: JsValue) -> JsValue {
    let JsValue::Object(fields) = event else {
        return event;
    };
    let is_usage = fields
        .iter()
        .find(|(key, _)| key == "type")
        .and_then(|(_, value)| value.as_str())
        == Some("usage");
    if !is_usage {
        return JsValue::Object(fields);
    }
    let mut out = Vec::with_capacity(fields.len());
    for (key, value) in fields {
        if key == "payload"
            && let JsValue::Object(payload) = value
        {
            out.push((
                key,
                JsValue::Object(
                    payload
                        .into_iter()
                        .filter(|(name, _)| name != "costUsd")
                        .collect(),
                ),
            ));
        } else {
            out.push((key, value));
        }
    }
    JsValue::Object(out)
}

pub(crate) async fn read_run_page(
    db: &Database,
    run: &RunRow,
    after: i64,
    limit: i64,
    with_cost: bool,
) -> Result<JsValue, Failure> {
    let size = limit.clamp(1, 500);
    let after_text = after.max(0).to_string();
    let fetch_text = (size + 1).to_string();
    let rows = db
        .owned_rows(RUN_EVENTS_PAGE, &[&run.id, &after_text, &fetch_text])
        .await?;
    let mut events = Vec::with_capacity(rows.len());
    for row in &rows {
        if let Some((_, event)) = parse_event(row)? {
            events.push(event);
        }
    }
    let has_more = events.len() > usize::try_from(size).unwrap_or(usize::MAX);
    let mut page: Vec<JsValue> = events
        .into_iter()
        .take(usize::try_from(size).unwrap_or(usize::MAX))
        .collect();
    if !with_cost {
        page = page.into_iter().map(event_without_cost).collect();
    }
    let next_after = if has_more {
        page.last()
            .and_then(|event| event.get("seq"))
            .and_then(|seq| match seq {
                JsValue::Number(number) => Some(*number as i64),
                _ => None,
            })
    } else {
        None
    };
    let mut fields: Vec<(&str, JsValue)> = vec![
        ("run", run_json(run, with_cost)),
        ("events", JsValue::Array(page)),
    ];
    if let Some(next_after) = next_after {
        fields.push(("nextAfter", JsValue::from(next_after)));
    }
    Ok(JsValue::object(fields))
}

/* ---- frames and review ---- */

#[derive(Clone, Debug)]
struct FrameVersionInfo {
    id: String,
    saved_at: i64,
    run_id: Option<String>,
}

fn parse_version(row: &Row) -> Result<FrameVersionInfo, Failure> {
    Ok(FrameVersionInfo {
        id: text(row, "id")?,
        saved_at: column::<i64>(row, "saved_at")?,
        run_id: nonempty(opt_text(row, "run_id")?),
    })
}

async fn frame_versions(db: &Database, frame_id: &str) -> Result<Vec<FrameVersionInfo>, Failure> {
    let rows = db.owned_rows(FRAME_VERSIONS_LIST, &[frame_id]).await?;
    let mut versions = rows
        .iter()
        .map(parse_version)
        .collect::<Result<Vec<_>, _>>()?;
    // Node listFrameVersions returns saved_at desc, id asc; frameChange
    // stably sorts a copy by savedAt ascending, so ties keep id ascending.
    versions.sort_by_key(|version| version.saved_at);
    Ok(versions)
}

struct LiveFrame {
    canvas_id: String,
    name: String,
}

async fn live_frame(db: &Database, frame_id: &str) -> Result<Option<LiveFrame>, Failure> {
    let rows = db.owned_rows(FRAME_LIVE, &[frame_id]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(LiveFrame {
        canvas_id: text(row, "canvas_id")?,
        name: text(row, "name")?,
    }))
}

struct FrameChange {
    frame_id: String,
    name: String,
    exists: bool,
    created: bool,
    before_version_id: Option<String>,
    after_version_id: Option<String>,
    edited_since: bool,
}

struct FrameRef<'a> {
    id: &'a str,
    name: &'a str,
    exists: bool,
}

fn versions_own(version: &FrameVersionInfo, ids: &[String]) -> bool {
    version
        .run_id
        .as_deref()
        .is_some_and(|run_id| ids.iter().any(|own| own == run_id))
}

#[allow(clippy::too_many_arguments)]
fn frame_change(
    ids: &[String],
    noted: Option<(&str, bool, Option<&str>, Option<&str>)>,
    frame: FrameRef<'_>,
    versions: &[FrameVersionInfo],
    run_started_at: Option<i64>,
) -> FrameChange {
    let own: Vec<&FrameVersionInfo> = versions
        .iter()
        .filter(|version| versions_own(version, ids))
        .collect();
    let before: Option<&FrameVersionInfo> = match noted {
        Some((_, _, before_version_id, _)) => before_version_id
            .and_then(|wanted| versions.iter().find(|version| version.id == wanted)),
        None => own.first().copied(),
    };
    let others: Vec<&FrameVersionInfo> = versions
        .iter()
        .filter(|version| {
            !versions_own(version, ids)
                && before.is_none_or(|found| version.saved_at > found.saved_at)
        })
        .collect();
    let after = run_started_at
        .unwrap_or(0)
        .max(own.last().map_or(0, |version| version.saved_at));
    let later = others
        .iter()
        .find(|version| version.saved_at >= after)
        .copied();
    let after_version_id = match noted {
        Some((_, _, _, after_version_id)) => after_version_id
            .map(str::to_owned)
            .or_else(|| later.map(|version| version.id.clone())),
        None => later.map(|version| version.id.clone()),
    };
    FrameChange {
        frame_id: frame.id.to_owned(),
        name: frame.name.to_owned(),
        exists: frame.exists,
        created: noted.map_or(before.is_none(), |(_, created, _, _)| created),
        before_version_id: before.map(|version| version.id.clone()),
        after_version_id,
        edited_since: noted.map_or(later.is_some(), |_| !others.is_empty()),
    }
}

fn frame_change_json(change: &FrameChange) -> JsValue {
    let mut fields: Vec<(&str, JsValue)> = vec![
        ("frameId", JsValue::from(change.frame_id.clone())),
        ("name", JsValue::from(change.name.clone())),
        ("exists", JsValue::Bool(change.exists)),
        ("created", JsValue::Bool(change.created)),
    ];
    if let Some(before) = &change.before_version_id {
        fields.push(("beforeVersionId", JsValue::from(before.clone())));
    }
    if let Some(after) = &change.after_version_id {
        fields.push(("afterVersionId", JsValue::from(after.clone())));
    }
    fields.push(("editedSince", JsValue::Bool(change.edited_since)));
    JsValue::object(fields)
}

fn frame_name_in(message: &str) -> Option<String> {
    let mut rest = message;
    while let Some(start) = rest.find('“') {
        let after = &rest[start + '“'.len_utf8()..];
        if let Some(end) = after.find('”') {
            if end > 0 {
                return Some(after[..end].to_owned());
            }
            rest = &after[end + '”'.len_utf8()..];
            if let Some(again) = rest.find('“') {
                rest = &rest[again..];
            } else {
                return None;
            }
        } else {
            return None;
        }
    }
    None
}

struct ActivityRow {
    canvas_id: String,
    json: JsValue,
}

fn parse_activity(row: &Row, run_id: &str) -> Result<ActivityRow, Failure> {
    let canvas_id = text(row, "canvas_id")?;
    let mut fields: Vec<(&str, JsValue)> = vec![
        ("id", JsValue::from(text(row, "id")?)),
        ("actorName", JsValue::from(text(row, "actor_name")?)),
        ("actorKind", JsValue::from(text(row, "actor_kind")?)),
        ("actorColor", JsValue::from(text(row, "actor_color")?)),
        ("message", JsValue::from(text(row, "message")?)),
    ];
    if let Some(frame_id) = nonempty(opt_text(row, "frame_id")?) {
        fields.push(("frameId", JsValue::from(frame_id)));
    }
    fields.push(("at", JsValue::from(column::<i64>(row, "at")?)));
    fields.push(("runId", JsValue::from(run_id)));
    Ok(ActivityRow {
        canvas_id,
        json: JsValue::object(fields),
    })
}

pub(crate) async fn run_timeline(
    db: &Database,
    canvas: &str,
    run_id: &str,
) -> Result<Option<JsValue>, Failure> {
    let ledger_rows = db.owned_rows(AGENT_RUN_BY_ID, &[run_id]).await?;
    let ledger = match ledger_rows.first() {
        Some(row) => Some(parse_agent_run(row)?),
        None => None,
    };
    if ledger
        .as_ref()
        .is_some_and(|record| record.canvas_id != canvas)
    {
        return Ok(None);
    }
    let activity_rows = db.owned_rows(RUN_ACTIVITY, &[run_id]).await?;
    let mut events = Vec::new();
    let mut event_frame_ids = Vec::new();
    let mut names: Vec<(String, Option<String>)> = Vec::new();
    for row in &activity_rows {
        let activity = parse_activity(row, run_id)?;
        if activity.canvas_id != canvas {
            continue;
        }
        if let Some(frame_id) = activity
            .json
            .get("frameId")
            .and_then(JsValue::as_str)
            .map(str::to_owned)
        {
            let name = activity
                .json
                .get("message")
                .and_then(JsValue::as_str)
                .and_then(frame_name_in);
            if let Some(found) = names.iter_mut().find(|(id, _)| *id == frame_id) {
                found.1 = name;
            } else {
                names.push((frame_id.clone(), name));
            }
            event_frame_ids.push(frame_id);
        }
        events.push(activity.json);
    }
    let versioned_rows = db.owned_rows(RUN_VERSIONED_FRAMES, &[run_id]).await?;
    let mut versioned: Vec<(String, String)> = Vec::new();
    for row in &versioned_rows {
        versioned.push((text(row, "frame_id")?, text(row, "canvas_id")?));
    }
    let mut frame_ids: Vec<String> = Vec::new();
    for (frame_id, _) in &versioned {
        if !frame_ids.contains(frame_id) {
            frame_ids.push(frame_id.clone());
        }
    }
    for frame_id in &event_frame_ids {
        if !frame_ids.contains(frame_id) {
            frame_ids.push(frame_id.clone());
        }
    }
    let mut frames = Vec::new();
    for frame_id in &frame_ids {
        let live = live_frame(db, frame_id).await?;
        let version_row = versioned.iter().find(|(id, _)| id == frame_id);
        if let Some(live) = &live {
            if live.canvas_id != canvas {
                continue;
            }
        } else if let Some((_, version_canvas)) = version_row
            && version_canvas != canvas
        {
            continue;
        }
        let name = live
            .as_ref()
            .map(|frame| frame.name.clone())
            .or_else(|| {
                names
                    .iter()
                    .find(|(id, _)| id == frame_id)
                    .and_then(|(_, name)| name.clone())
            })
            .unwrap_or_else(|| frame_id.clone());
        let versions = frame_versions(db, frame_id).await?;
        let change = frame_change(
            std::slice::from_ref(&run_id.to_owned()),
            None,
            FrameRef {
                id: frame_id,
                name: &name,
                exists: live.is_some(),
            },
            &versions,
            ledger.as_ref().map(|record| record.started_at),
        );
        frames.push(frame_change_json(&change));
    }
    if ledger.is_none() && events.is_empty() && frames.is_empty() {
        return Ok(None);
    }
    let mut fields: Vec<(&str, JsValue)> = vec![("runId", JsValue::from(run_id))];
    if let Some(record) = &ledger {
        fields.push(("run", agent_run_json(record)));
    }
    fields.push(("events", JsValue::Array(events)));
    fields.push(("frames", JsValue::Array(frames)));
    Ok(Some(JsValue::object(fields)))
}

struct RunFrameRow {
    run_id: String,
    frame_id: String,
    name: String,
    created: bool,
    before_version_id: Option<String>,
    after_version_id: Option<String>,
    executions: Vec<String>,
    decision: String,
    decided_by_name: Option<String>,
    decided_at: Option<i64>,
    touched_at: i64,
}

fn parse_run_frame(row: &Row) -> Result<RunFrameRow, Failure> {
    let raw_decision = text(row, "decision")?;
    let raw_executions = opt_text(row, "executions")?.unwrap_or_else(|| "[]".to_owned());
    let executions = match serde_json::from_str::<JsonValue>(&raw_executions) {
        Ok(JsonValue::Array(items)) => items
            .into_iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect(),
        _ => Vec::new(),
    };
    Ok(RunFrameRow {
        run_id: text(row, "run_id")?,
        frame_id: text(row, "frame_id")?,
        name: text(row, "name")?,
        created: column::<bool>(row, "created")?,
        before_version_id: nonempty(opt_text(row, "before_version_id")?),
        after_version_id: nonempty(opt_text(row, "after_version_id")?),
        executions,
        decision: if valid_frame_review(&raw_decision) {
            raw_decision
        } else {
            "pending".to_owned()
        },
        decided_by_name: opt_text(row, "decided_by_name")?,
        decided_at: opt_column::<i64>(row, "decided_at")?,
        touched_at: column::<i64>(row, "touched_at")?,
    })
}

pub(crate) async fn run_frames_response(
    db: &Database,
    run: &RunRow,
    with_cost: bool,
) -> Result<JsValue, Failure> {
    let rows = db.owned_rows(RUN_FRAMES, &[&run.id]).await?;
    let mut records = rows
        .iter()
        .map(parse_run_frame)
        .collect::<Result<Vec<_>, _>>()?;
    records.sort_by_key(|record| record.touched_at);
    let mut frames = Vec::with_capacity(records.len());
    for record in &records {
        let live = live_frame(db, &record.frame_id).await?;
        let name = live
            .as_ref()
            .map(|frame| frame.name.as_str())
            .unwrap_or(record.name.as_str());
        let versions = frame_versions(db, &record.frame_id).await?;
        let mut ids = Vec::with_capacity(1 + record.executions.len());
        ids.push(record.run_id.clone());
        ids.extend(record.executions.iter().cloned());
        let change = frame_change(
            &ids,
            Some((
                &record.run_id,
                record.created,
                record.before_version_id.as_deref(),
                record.after_version_id.as_deref(),
            )),
            FrameRef {
                id: &record.frame_id,
                name,
                exists: live.is_some(),
            },
            &versions,
            None,
        );
        let mut fields: Vec<(&str, JsValue)> = vec![
            ("frameId", JsValue::from(change.frame_id.clone())),
            ("name", JsValue::from(change.name.clone())),
            ("exists", JsValue::Bool(change.exists)),
            (
                "change",
                JsValue::from(if record.created { "created" } else { "changed" }),
            ),
            ("decision", JsValue::from(record.decision.clone())),
        ];
        if let Some(before) = &change.before_version_id {
            fields.push(("beforeVersionId", JsValue::from(before.clone())));
        }
        if let Some(after) = &change.after_version_id {
            fields.push(("afterVersionId", JsValue::from(after.clone())));
        }
        fields.push(("editedSince", JsValue::Bool(change.edited_since)));
        if let Some(decided_by) = &record.decided_by_name {
            fields.push(("decidedBy", JsValue::from(decided_by.clone())));
        }
        if let Some(decided_at) = record.decided_at {
            fields.push(("decidedAt", JsValue::from(decided_at)));
        }
        frames.push(JsValue::object(fields));
    }
    Ok(JsValue::object(vec![
        ("run", run_json(run, with_cost)),
        ("frames", JsValue::Array(frames)),
    ]))
}

/* ---- agent runs and usage ---- */

#[derive(Clone, Debug)]
struct TokenUsage {
    model: String,
    input_tokens: f64,
    output_tokens: f64,
    cache_read_tokens: f64,
    cache_write_tokens: f64,
    cost_usd: Option<f64>,
}

fn valid_count(value: &JsonValue) -> Option<f64> {
    let number = value.as_f64()?;
    (number.is_finite() && number.fract() == 0.0 && (0.0..=1e12).contains(&number))
        .then_some(number)
}

fn token_usage_list(raw: &str) -> Vec<TokenUsage> {
    let Ok(JsonValue::Array(items)) = serde_json::from_str::<JsonValue>(raw) else {
        return Vec::new();
    };
    if items.len() > 50 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(object) = item.as_object() else {
            return Vec::new();
        };
        let Some(model) = object.get("model").and_then(JsonValue::as_str) else {
            return Vec::new();
        };
        let length = model.encode_utf16().count();
        if length == 0 || length > 200 {
            return Vec::new();
        }
        let field = |name: &str| -> Option<f64> { object.get(name).and_then(valid_count) };
        let (
            Some(input_tokens),
            Some(output_tokens),
            Some(cache_read_tokens),
            Some(cache_write_tokens),
        ) = (
            field("inputTokens"),
            field("outputTokens"),
            field("cacheReadTokens"),
            field("cacheWriteTokens"),
        )
        else {
            return Vec::new();
        };
        let cost_usd = match object.get("costUsd") {
            None => None,
            Some(value) => match value.as_f64() {
                Some(number) if number.is_finite() && (0.0..=1e6).contains(&number) => Some(number),
                _ => return Vec::new(),
            },
        };
        out.push(TokenUsage {
            model: model.to_owned(),
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            cost_usd,
        });
    }
    out
}

fn token_usage_json(usage: &TokenUsage) -> JsValue {
    let mut fields: Vec<(&str, JsValue)> = vec![
        ("model", JsValue::from(usage.model.clone())),
        ("inputTokens", JsValue::from(usage.input_tokens)),
        ("outputTokens", JsValue::from(usage.output_tokens)),
        ("cacheReadTokens", JsValue::from(usage.cache_read_tokens)),
        ("cacheWriteTokens", JsValue::from(usage.cache_write_tokens)),
    ];
    if let Some(cost) = usage.cost_usd {
        fields.push(("costUsd", JsValue::from(cost)));
    }
    JsValue::object(fields)
}

#[derive(Clone, Debug)]
struct AgentRunRow {
    id: String,
    canvas_id: String,
    kind: String,
    agent: String,
    label: String,
    provider: String,
    models: Vec<TokenUsage>,
    input_tokens: i32,
    output_tokens: i32,
    cache_read_tokens: i32,
    cache_write_tokens: i32,
    cost_usd: Option<f64>,
    cost_estimated: bool,
    outcome: String,
    started_at: i64,
    ended_at: i64,
}

fn parse_agent_run(row: &Row) -> Result<AgentRunRow, Failure> {
    let raw_kind = text(row, "kind")?;
    let raw_models = opt_text(row, "models")?.unwrap_or_else(|| "[]".to_owned());
    let raw_outcome = text(row, "outcome")?;
    Ok(AgentRunRow {
        id: text(row, "id")?,
        canvas_id: text(row, "canvas_id")?,
        kind: if raw_kind == "chat" {
            "chat".to_owned()
        } else {
            "design".to_owned()
        },
        agent: text(row, "agent")?,
        label: text(row, "label")?,
        provider: text(row, "provider")?,
        models: token_usage_list(&raw_models),
        input_tokens: column::<i32>(row, "input_tokens")?,
        output_tokens: column::<i32>(row, "output_tokens")?,
        cache_read_tokens: column::<i32>(row, "cache_read_tokens")?,
        cache_write_tokens: column::<i32>(row, "cache_write_tokens")?,
        cost_usd: opt_column::<f64>(row, "cost_usd")?,
        cost_estimated: column::<bool>(row, "cost_estimated")?,
        outcome: if raw_outcome == "done" || raw_outcome == "stopped" {
            raw_outcome
        } else {
            "failed".to_owned()
        },
        started_at: column::<i64>(row, "started_at")?,
        ended_at: column::<i64>(row, "ended_at")?,
    })
}

fn agent_run_json(run: &AgentRunRow) -> JsValue {
    let mut fields: Vec<(&str, JsValue)> = vec![
        ("id", JsValue::from(run.id.clone())),
        ("canvasId", JsValue::from(run.canvas_id.clone())),
        ("kind", JsValue::from(run.kind.clone())),
        ("agent", JsValue::from(run.agent.clone())),
        ("label", JsValue::from(run.label.clone())),
        ("provider", JsValue::from(run.provider.clone())),
        (
            "models",
            JsValue::Array(run.models.iter().map(token_usage_json).collect()),
        ),
        ("inputTokens", JsValue::from(run.input_tokens)),
        ("outputTokens", JsValue::from(run.output_tokens)),
        ("cacheReadTokens", JsValue::from(run.cache_read_tokens)),
        ("cacheWriteTokens", JsValue::from(run.cache_write_tokens)),
    ];
    if let Some(cost) = run.cost_usd {
        fields.push(("costUsd", JsValue::from(cost)));
    }
    fields.push(("costEstimated", JsValue::Bool(run.cost_estimated)));
    fields.push(("outcome", JsValue::from(run.outcome.clone())));
    fields.push(("startedAt", JsValue::from(run.started_at)));
    fields.push(("endedAt", JsValue::from(run.ended_at)));
    JsValue::object(fields)
}

struct ModelPrice {
    key: &'static str,
    input: f64,
    output: f64,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
}

const fn price(
    key: &'static str,
    input: f64,
    output: f64,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
) -> ModelPrice {
    ModelPrice {
        key,
        input,
        output,
        cache_read,
        cache_write,
    }
}

const MODEL_PRICES: [ModelPrice; 19] = [
    price("claude-fable-5-2", 8.0, 40.0, Some(0.2), None),
    price("claude-fable-5-1", 10.0, 50.0, None, None),
    price("claude-fable-5", 10.0, 50.0, None, None),
    price("claude-opus-5-5", 4.0, 20.0, Some(0.2), None),
    price("claude-opus-5", 5.0, 25.0, None, None),
    price("claude-opus-4-8", 5.0, 25.0, None, None),
    price("claude-opus-4-7", 5.0, 25.0, None, None),
    price("claude-opus-4-6", 5.0, 25.0, None, None),
    price("claude-sonnet-5-5", 2.0, 10.0, Some(0.1), None),
    price("claude-sonnet-5", 2.0, 10.0, None, None),
    price("claude-sonnet-4-6", 3.0, 15.0, None, None),
    price("claude-sonnet-4-5", 3.0, 15.0, None, None),
    price("claude-haiku-5-5", 0.1, 0.5, None, None),
    price("claude-haiku-4-5", 1.0, 5.0, None, None),
    price("gpt-5-mini", 0.25, 2.0, Some(0.025), Some(0.0)),
    price("gpt-5-nano", 0.05, 0.4, Some(0.005), Some(0.0)),
    price("gpt-5", 1.25, 10.0, Some(0.125), Some(0.0)),
    price("gemini-2.5-pro", 1.25, 10.0, Some(0.31), Some(0.0)),
    price("gemini-2.5-flash", 0.3, 2.5, Some(0.075), Some(0.0)),
];

fn price_for(model: &str) -> Option<&'static ModelPrice> {
    let lowered = model.to_lowercase();
    let mut id = lowered.as_str();
    if let Some((prefix, rest)) = id.split_once('/')
        && !prefix.is_empty()
        && prefix
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        id = rest;
    }
    let mut keys: Vec<&'static ModelPrice> = MODEL_PRICES.iter().collect();
    keys.sort_by_key(|price| std::cmp::Reverse(price.key.len()));
    keys.into_iter().find(|price| {
        id == price.key
            || id.starts_with(&format!("{}-", price.key))
            || id.starts_with(&format!("{}.", price.key))
    })
}

struct PricedUsage {
    cost_usd: Option<f64>,
    estimated: bool,
}

fn price_usage(usage: &TokenUsage) -> PricedUsage {
    if let Some(cost) = usage.cost_usd {
        return PricedUsage {
            cost_usd: Some(cost),
            estimated: false,
        };
    }
    let Some(price) = price_for(&usage.model) else {
        return PricedUsage {
            cost_usd: None,
            estimated: false,
        };
    };
    let per_token = |rate: f64, tokens: f64| (rate * tokens) / 1_000_000.0;
    let cache_read = price.cache_read.unwrap_or(price.input * 0.1);
    let cache_write = price.cache_write.unwrap_or(price.input * 1.25);
    let cost_usd = per_token(price.input, usage.input_tokens)
        + per_token(price.output, usage.output_tokens)
        + per_token(cache_read, usage.cache_read_tokens)
        + per_token(cache_write, usage.cache_write_tokens);
    PricedUsage {
        cost_usd: Some(cost_usd),
        estimated: true,
    }
}

struct ModelTotal {
    model: String,
    runs: f64,
    input_tokens: f64,
    output_tokens: f64,
    cache_read_tokens: f64,
    cache_write_tokens: f64,
    cost_usd: f64,
    unpriced: bool,
    cost_estimated: bool,
}

pub(crate) async fn usage_report(db: &Database, canvas: &str) -> Result<JsValue, Failure> {
    let rows = db.owned_rows(AGENT_RUNS_CANVAS, &[canvas]).await?;
    let runs = rows
        .iter()
        .map(parse_agent_run)
        .collect::<Result<Vec<_>, _>>()?;
    let mut by_model: Vec<ModelTotal> = Vec::new();
    for run in &runs {
        for usage in &run.models {
            let priced = price_usage(usage);
            if let Some(at) = by_model.iter().position(|entry| entry.model == usage.model) {
                let entry = &mut by_model[at];
                entry.runs += 1.0;
                entry.input_tokens += usage.input_tokens;
                entry.output_tokens += usage.output_tokens;
                entry.cache_read_tokens += usage.cache_read_tokens;
                entry.cache_write_tokens += usage.cache_write_tokens;
                entry.cost_usd += priced.cost_usd.unwrap_or(0.0);
                entry.unpriced |= priced.cost_usd.is_none();
                entry.cost_estimated |= priced.estimated;
            } else {
                by_model.push(ModelTotal {
                    model: usage.model.clone(),
                    runs: 1.0,
                    input_tokens: usage.input_tokens,
                    output_tokens: usage.output_tokens,
                    cache_read_tokens: usage.cache_read_tokens,
                    cache_write_tokens: usage.cache_write_tokens,
                    cost_usd: priced.cost_usd.unwrap_or(0.0),
                    unpriced: priced.cost_usd.is_none(),
                    cost_estimated: priced.estimated,
                });
            }
        }
    }
    by_model.sort_by(|a, b| {
        let cost = b.cost_usd - a.cost_usd;
        if cost != 0.0 {
            cost.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
        } else {
            let output = b.output_tokens - a.output_tokens;
            output
                .partial_cmp(&0.0)
                .unwrap_or(std::cmp::Ordering::Equal)
        }
    });
    let mut total_input = 0.0;
    let mut total_output = 0.0;
    let mut total_duration = 0.0;
    let mut total_cost = 0.0;
    let mut unpriced_runs = 0.0;
    let mut cost_estimated = false;
    for run in &runs {
        total_input += f64::from(run.input_tokens);
        total_input += f64::from(run.cache_read_tokens);
        total_input += f64::from(run.cache_write_tokens);
        total_output += f64::from(run.output_tokens);
        total_duration += (run.ended_at - run.started_at).max(0) as f64;
        total_cost += run.cost_usd.unwrap_or(0.0);
        if run.cost_usd.is_none() {
            unpriced_runs += 1.0;
        }
        cost_estimated |= run.cost_estimated;
    }
    let by_model_json = JsValue::Array(
        by_model
            .iter()
            .map(|entry| {
                JsValue::object(vec![
                    ("model", JsValue::from(entry.model.clone())),
                    ("runs", JsValue::from(entry.runs)),
                    ("inputTokens", JsValue::from(entry.input_tokens)),
                    ("outputTokens", JsValue::from(entry.output_tokens)),
                    ("cacheReadTokens", JsValue::from(entry.cache_read_tokens)),
                    ("cacheWriteTokens", JsValue::from(entry.cache_write_tokens)),
                    ("costUsd", JsValue::from(entry.cost_usd)),
                    ("unpriced", JsValue::Bool(entry.unpriced)),
                    ("costEstimated", JsValue::Bool(entry.cost_estimated)),
                ])
            })
            .collect(),
    );
    Ok(JsValue::object(vec![
        (
            "runs",
            JsValue::Array(runs.iter().map(agent_run_json).collect()),
        ),
        ("byModel", by_model_json),
        (
            "total",
            JsValue::object(vec![
                ("runs", JsValue::from(runs.len())),
                ("inputTokens", JsValue::from(total_input)),
                ("outputTokens", JsValue::from(total_output)),
                ("durationMs", JsValue::from(total_duration)),
                ("costUsd", JsValue::from(total_cost)),
                ("unpricedRuns", JsValue::from(unpriced_runs)),
                ("costEstimated", JsValue::Bool(cost_estimated)),
            ]),
        ),
    ]))
}

/* ---- room init arrays ---- */

#[derive(Clone, Debug)]
struct PendingFrame {
    run_id: String,
    frame_id: String,
    created: bool,
}

#[derive(Default, Clone)]
pub(crate) struct RoomData {
    runs: Vec<RunRow>,
    pending: Vec<PendingFrame>,
}

impl RoomData {
    pub(crate) fn runs_json(&self, with_cost: bool) -> String {
        JsValue::Array(
            self.runs
                .iter()
                .map(|run| run_json(run, with_cost))
                .collect(),
        )
        .to_json()
    }

    pub(crate) fn pending_json(&self) -> String {
        let mut groups: Vec<(String, Vec<(&str, JsValue)>)> = Vec::new();
        for record in &self.pending {
            let change = if record.created { "created" } else { "changed" };
            if let Some((_, frames)) = groups
                .iter_mut()
                .find(|(run_id, _)| *run_id == record.run_id)
            {
                frames.push((&record.frame_id, JsValue::from(change)));
            } else {
                groups.push((
                    record.run_id.clone(),
                    vec![(&record.frame_id, JsValue::from(change))],
                ));
            }
        }
        JsValue::Object(crate::jsjson::js_key_order(
            groups
                .into_iter()
                .map(|(run_id, frames)| {
                    (
                        run_id,
                        JsValue::Object(crate::jsjson::js_key_order(
                            frames
                                .into_iter()
                                .map(|(frame_id, value)| (frame_id.to_owned(), value))
                                .collect(),
                        )),
                    )
                })
                .collect(),
        ))
        .to_json()
    }
}

pub(crate) async fn room_data(db: &Database, canvas: &str) -> Result<RoomData, Failure> {
    // Node hydrates only the runs a person may still act on: active runs,
    // and settled or reviewed ones from the last 14 days. `done` is never
    // hydrated, so a fresh room carries the same set as Node's.
    const HYDRATE_WINDOW_MS: i64 = 14 * 24 * 60 * 60_000;
    let since = (crate::session::now_ms() - HYDRATE_WINDOW_MS).to_string();
    let rows = db
        .owned_snapshot(&[
            (RUNS_ROOM_ACTIVE, &[canvas]),
            (RUNS_ROOM_REVIEWS, &[canvas, &since]),
            (RUNS_ROOM_SETTLED, &[canvas, &since]),
        ])
        .await?;
    let mut runs = Vec::new();
    for group in rows {
        for row in &group {
            runs.push(parse_run(row)?);
        }
    }
    runs.truncate(50);
    runs.sort_by(|a, b| b.created_at.cmp(&a.created_at));

    let pending_rows = db.owned_rows(PENDING_FRAMES, &[canvas, &since]).await?;
    let mut pending = Vec::with_capacity(pending_rows.len());
    for row in &pending_rows {
        pending.push(PendingFrame {
            run_id: text(row, "run_id")?,
            frame_id: text(row, "frame_id")?,
            created: column::<bool>(row, "created")?,
        });
    }
    Ok(RoomData { runs, pending })
}
