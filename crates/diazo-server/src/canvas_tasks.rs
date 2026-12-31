//! Board cards and agent status tasks in the canvas owner (DIA-209): the
//! rows of `tasks`, the cards queued from plans and the worker's internal
//! calls, with the same shapes and rules as `server/actions.ts`.

use serde_json::Value;
use tokio_postgres::Row;

use crate::{
    canvas_content_edits::{ContentApplied, ContentFailure, ContentKind, clean_plan_references},
    canvas_edits::{Step, color_for, js_string},
    canvas_state::{
        CanvasState, LOG_CAP, canonical_agent_name, column, js_trim, opt_column, opt_text, text,
    },
    database::Param,
    jsjson::JsValue,
    workspaces::random_id,
};

const TASK_UPSERT: &str = include_str!("../queries/canvas_task_upsert.sql");

const MAX_CARD_CHARS: usize = 4_000;
const MAX_SELECTOR_CHARS: usize = 1_000;
const MAX_ATTACHMENTS: usize = 4;
const MAX_AGENT_NAME: usize = 80;
const TASK_LOG_CAP: usize = 100;

const ROLE_IDS: [(&str, &str); 6] = [
    ("doop", "Diazo"),
    ("ux", "UX Lead"),
    ("copy", "Copywriter"),
    ("brand", "Brand Compliance"),
    ("a11y", "Accessibility"),
    ("polish", "Visual Polish"),
];

const RUNNER_PROVIDERS: [&str; 11] = [
    "claude-local",
    "devin-local",
    "grok-local",
    "chatgpt",
    "openai-key",
    "anthropic-key",
    "openrouter-key",
    "gemini-key",
    "deepseek-key",
    "kimi-key",
    "kimi-code",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CardRoute {
    pub to: &'static str,
    pub agent: Option<String>,
}

impl CardRoute {
    fn outside(agent: Option<String>) -> Self {
        Self {
            to: "outside",
            agent: agent.filter(|name| !name.is_empty()),
        }
    }

    pub(crate) fn json(&self) -> JsValue {
        let mut fields = vec![("to", JsValue::from(self.to))];
        if let Some(agent) = &self.agent {
            fields.push(("agent", JsValue::from(agent.clone())));
        }
        JsValue::object(fields)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RouteChoice {
    Any,
    Outside { agent: Option<String> },
}

impl RouteChoice {
    pub(crate) fn route(&self) -> Option<CardRoute> {
        match self {
            Self::Any => None,
            Self::Outside { agent } => Some(CardRoute::outside(agent.clone())),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RunnerPick {
    pub provider: String,
    pub model: Option<String>,
    pub effort: Option<String>,
}

impl RunnerPick {
    pub(crate) fn json(&self) -> JsValue {
        let mut fields = vec![("provider", JsValue::from(self.provider.clone()))];
        if let Some(model) = &self.model {
            fields.push(("model", JsValue::from(model.clone())));
        }
        if let Some(effort) = &self.effort {
            fields.push(("effort", JsValue::from(effort.clone())));
        }
        JsValue::object(fields)
    }

    pub(crate) fn key(&self) -> String {
        format!(
            "{}|{}|{}",
            self.provider,
            self.model.as_deref().unwrap_or(""),
            self.effort.as_deref().unwrap_or("")
        )
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct ActorFields {
    pub name: String,
    pub kind: String,
    pub color: String,
    pub client_id: Option<String>,
    pub owner: Option<String>,
    pub run_id: Option<String>,
}

impl ActorFields {
    pub(crate) fn from_value(value: Option<&Value>) -> Self {
        let raw = value.and_then(Value::as_object);
        let kind = match raw.and_then(|raw| raw.get("kind")).and_then(Value::as_str) {
            Some("user") => "user",
            _ => "agent",
        };
        let raw_name = raw
            .and_then(|raw| raw.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty());
        let name = raw_name
            .unwrap_or(if kind == "user" {
                "Anonymous"
            } else {
                "AI Agent"
            })
            .to_owned();
        let color = raw
            .and_then(|raw| raw.get("color"))
            .and_then(Value::as_str)
            .filter(|color| !color.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| color_for(&name));
        let string = |key: &str| {
            raw.and_then(|raw| raw.get(key))
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        Self {
            name,
            kind: kind.to_owned(),
            color,
            client_id: string("clientId"),
            owner: string("owner"),
            run_id: string("runId"),
        }
    }

    pub(crate) fn json(&self) -> JsValue {
        let mut fields = vec![
            ("name", JsValue::from(self.name.clone())),
            ("kind", JsValue::from(self.kind.clone())),
            ("color", JsValue::from(self.color.clone())),
        ];
        if let Some(client_id) = &self.client_id {
            fields.push(("clientId", JsValue::from(client_id.clone())));
        }
        if let Some(owner) = &self.owner {
            fields.push(("owner", JsValue::from(owner.clone())));
        }
        if let Some(run_id) = &self.run_id {
            fields.push(("runId", JsValue::from(run_id.clone())));
        }
        JsValue::object(fields)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct CanvasTask {
    pub id: String,
    pub agent_name: String,
    pub owner: Option<String>,
    pub color: String,
    pub status: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub auto: bool,
    pub queued_by: Option<String>,
    pub queued_by_user_id: Option<String>,
    pub claimed_at: Option<i64>,
    pub failed_at: Option<i64>,
    pub failure_reason: Option<String>,
    pub pipeline: Option<Vec<String>>,
    pub stage: Option<i32>,
    pub attachments: Option<Vec<String>>,
    pub kind: Option<String>,
    pub payload: Option<JsValue>,
    pub scope: Option<JsValue>,
    pub references: Option<Vec<JsValue>>,
    pub frame_ids: Option<Vec<String>>,
    pub runner: Option<RunnerPick>,
    pub route: Option<CardRoute>,
    pub held_task: Option<String>,
    pub run_started_at: Option<i64>,
}

pub(crate) struct ReconcileTask {
    pub id: String,
    pub ended_at: Option<i64>,
    pub failed_at: Option<i64>,
    pub failure_reason: Option<String>,
}

pub(crate) struct AddCardAction {
    pub title: String,
    pub from: String,
    pub agents: Option<Value>,
    pub attachments: Option<Value>,
    pub from_user_id: Option<String>,
    pub scope: Option<Value>,
    pub runner: Option<Value>,
    pub references: Option<Value>,
    pub route: Option<Value>,
    pub held_task: Option<String>,
    pub thread_id: Option<String>,
}

pub(crate) enum TaskAction {
    Waiting {
        agent_name: String,
        payer: Option<String>,
        runner: Option<String>,
    },
    Take {
        agent_name: String,
        payer: Option<String>,
        runner: Option<String>,
        only: Option<Vec<String>>,
    },
    Board {
        id: String,
    },
    AddCard(Box<AddCardAction>),
    SetRoute {
        id: String,
        choice: RouteChoice,
        by: String,
        held_task: Option<String>,
    },
    Complete {
        id: String,
    },
    Retry {
        id: String,
        by: String,
        held_task: Option<String>,
    },
    Stop {
        id: String,
        by: String,
    },
    Fail {
        id: String,
        reason: String,
    },
    Advance {
        id: String,
        actor: ActorFields,
    },
    AwaitAnswer {
        id: String,
        agent_name: String,
    },
    SetStatus {
        actor: ActorFields,
        status: String,
    },
    Reconcile {
        tasks: Vec<ReconcileTask>,
    },
}

pub(crate) struct AddCardInput {
    pub title: String,
    pub from: String,
    pub agents: Option<Value>,
    pub attachments: Option<Value>,
    pub from_user_id: Option<String>,
    pub scope: Option<Value>,
    pub runner: Option<Value>,
    pub references: Option<Value>,
    pub route: Option<Value>,
    pub held_task: Option<String>,
}

pub(crate) struct AddedCard {
    pub task: CanvasTask,
    pub fresh: bool,
}

fn nullable_text(value: Option<String>) -> Param {
    Param::NullableText(value)
}

fn text_param(value: &str) -> Param {
    Param::Text(value.to_owned())
}

fn join_list(list: Option<&Vec<String>>) -> Option<String> {
    list.filter(|items| !items.is_empty())
        .map(|items| items.join(","))
}

fn split_list(raw: Option<String>) -> Option<Vec<String>> {
    raw.filter(|text| !text.is_empty()).map(|text| {
        text.split(',')
            .filter(|item| !item.is_empty())
            .map(str::to_owned)
            .collect()
    })
}

fn json_text(value: Option<&JsValue>) -> Option<String> {
    value
        .filter(|value| **value != JsValue::Null)
        .map(JsValue::to_json)
}

pub(crate) fn task_upsert_step(canvas: &str, task: &CanvasTask) -> Step {
    let references = task
        .references
        .as_ref()
        .filter(|refs| !refs.is_empty())
        .map(|refs| JsValue::Array(refs.clone()).to_json());
    let payload = json_text(task.payload.as_ref());
    let scope = json_text(task.scope.as_ref());
    let runner = task.runner.as_ref().map(|pick| pick.json().to_json());
    (
        TASK_UPSERT,
        vec![
            text_param(&task.id),
            text_param(canvas),
            text_param(&task.agent_name),
            nullable_text(task.owner.clone()),
            text_param(&task.color),
            text_param(&task.status),
            Param::Bigint(task.started_at),
            Param::NullableBigint(task.ended_at),
            Param::Bool(task.auto),
            nullable_text(task.queued_by.clone()),
            Param::NullableBigint(task.claimed_at),
            Param::NullableBigint(task.failed_at),
            nullable_text(task.failure_reason.clone()),
            nullable_text(join_list(task.pipeline.as_ref())),
            Param::NullableInteger(task.stage),
            nullable_text(join_list(task.attachments.as_ref())),
            nullable_text(task.queued_by_user_id.clone()),
            nullable_text(task.kind.clone()),
            nullable_text(payload),
            nullable_text(scope),
            nullable_text(references),
            nullable_text(join_list(task.frame_ids.as_ref())),
            nullable_text(runner),
            nullable_text(task.route.as_ref().map(|route| route.to.to_owned())),
            nullable_text(task.route.as_ref().and_then(|route| route.agent.clone())),
            nullable_text(task.held_task.clone()),
        ],
    )
}

pub(crate) fn task_message(task: &CanvasTask) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("task")),
        ("task", task_json(task)),
    ])
    .to_json()
}

pub(crate) fn task_bytes(task: &CanvasTask) -> usize {
    160 + task_json(task).to_json().len()
}

pub(crate) fn task_json(task: &CanvasTask) -> JsValue {
    let mut fields: Vec<(&str, JsValue)> = Vec::new();
    fields.push(("id", JsValue::from(task.id.clone())));
    fields.push(("agentName", JsValue::from(task.agent_name.clone())));
    if let Some(owner) = &task.owner {
        fields.push(("owner", JsValue::from(owner.clone())));
    }
    fields.push(("color", JsValue::from(task.color.clone())));
    fields.push(("status", JsValue::from(task.status.clone())));
    fields.push(("startedAt", JsValue::from(task.started_at)));
    if let Some(run_started_at) = task.run_started_at {
        fields.push(("runStartedAt", JsValue::from(run_started_at)));
    }
    if let Some(ended_at) = task.ended_at {
        fields.push(("endedAt", JsValue::from(ended_at)));
    }
    if task.auto {
        fields.push(("auto", JsValue::Bool(true)));
    }
    if let Some(queued_by) = &task.queued_by {
        fields.push(("queuedBy", JsValue::from(queued_by.clone())));
    }
    if let Some(queued_by_user_id) = &task.queued_by_user_id {
        fields.push(("queuedByUserId", JsValue::from(queued_by_user_id.clone())));
    }
    if let Some(claimed_at) = task.claimed_at {
        fields.push(("claimedAt", JsValue::from(claimed_at)));
    }
    if let Some(failed_at) = task.failed_at {
        fields.push(("failedAt", JsValue::from(failed_at)));
    }
    if let Some(failure_reason) = &task.failure_reason {
        fields.push(("failureReason", JsValue::from(failure_reason.clone())));
    }
    if let Some(pipeline) = &task.pipeline {
        fields.push((
            "pipeline",
            JsValue::Array(pipeline.iter().cloned().map(JsValue::from).collect()),
        ));
    }
    if let Some(stage) = task.stage {
        fields.push(("stage", JsValue::from(stage)));
    }
    if let Some(attachments) = &task.attachments {
        fields.push((
            "attachments",
            JsValue::Array(attachments.iter().cloned().map(JsValue::from).collect()),
        ));
    }
    if let Some(kind) = &task.kind
        && let Some(payload) = &task.payload
    {
        fields.push(("kind", JsValue::from(kind.clone())));
        fields.push(("payload", payload.clone()));
    }
    if let Some(scope) = &task.scope {
        fields.push(("scope", scope.clone()));
    }
    if let Some(references) = &task.references
        && !references.is_empty()
    {
        fields.push(("references", JsValue::Array(references.clone())));
    }
    if let Some(frame_ids) = &task.frame_ids {
        fields.push((
            "frameIds",
            JsValue::Array(frame_ids.iter().cloned().map(JsValue::from).collect()),
        ));
    }
    if let Some(runner) = &task.runner {
        fields.push(("runner", runner.json()));
    }
    if let Some(route) = &task.route {
        fields.push(("route", route.json()));
    }
    if let Some(held_task) = &task.held_task {
        fields.push(("heldTask", JsValue::from(held_task.clone())));
    }
    JsValue::object(fields)
}

pub(crate) fn tasks_json(tasks: &[CanvasTask]) -> String {
    JsValue::Array(tasks.iter().map(task_json).collect()).to_json()
}

fn parse_task(row: &Row) -> Result<CanvasTask, Box<dyn std::error::Error + Send + Sync>> {
    let kind = opt_text(row, "kind")?;
    let payload = match (kind.as_deref(), opt_text(row, "payload")?) {
        (Some(kind), Some(payload)) if !kind.is_empty() && !payload.is_empty() => {
            JsValue::from_jsonb(&payload).ok()
        }
        _ => None,
    };
    let (kind, payload) = if let Some(parsed) = payload {
        (kind, Some(parsed))
    } else {
        (None, None)
    };
    let scope = opt_text(row, "scope")?.and_then(|raw| {
        if raw.is_empty() {
            return None;
        }
        let value = JsValue::from_jsonb(&raw).ok()?;
        value.get("frameId").and_then(JsValue::as_str)?;
        Some(value)
    });
    let references = opt_text(row, "references")?.and_then(|raw| {
        if raw.is_empty() {
            return None;
        }
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        let refs = clean_plan_references(Some(&parsed));
        (!refs.is_empty()).then_some(refs)
    });
    let runner = opt_text(row, "runner")?.and_then(|raw| {
        if raw.is_empty() {
            return None;
        }
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        parse_runner_pick(Some(&parsed))
    });
    let route = read_card_route(
        opt_text(row, "route")?.as_deref(),
        opt_text(row, "route_agent")?.as_deref(),
    );
    let owner = opt_text(row, "owner")?;
    let held_task = opt_text(row, "held_task")?;
    let failure_reason = opt_text(row, "failure_reason")?;
    Ok(CanvasTask {
        id: text(row, "id")?,
        agent_name: canonical_agent_name(&text(row, "agent_name")?),
        owner,
        color: text(row, "color")?,
        status: text(row, "status")?,
        started_at: column::<i64>(row, "started_at")?,
        ended_at: opt_column::<i64>(row, "ended_at")?,
        auto: column::<bool>(row, "auto")?,
        queued_by: opt_text(row, "queued_by")?,
        queued_by_user_id: opt_text(row, "queued_by_user_id")?,
        claimed_at: opt_column::<i64>(row, "claimed_at")?,
        failed_at: opt_column::<i64>(row, "failed_at")?,
        failure_reason,
        pipeline: split_list(opt_text(row, "pipeline")?),
        stage: opt_column::<i32>(row, "stage")?,
        attachments: split_list(opt_text(row, "attachments")?),
        kind,
        payload,
        scope,
        references,
        frame_ids: split_list(opt_text(row, "frame_ids")?),
        runner,
        route,
        held_task,
        run_started_at: None,
    })
}

pub(crate) fn parse_tasks(
    rows: &[Row],
) -> Result<Vec<CanvasTask>, Box<dyn std::error::Error + Send + Sync>> {
    let mut tasks: Vec<CanvasTask> = Vec::new();
    for row in rows {
        let queued_by = opt_text(row, "queued_by")?;
        let ended_at = opt_column::<i64>(row, "ended_at")?;
        let is_open_card = queued_by.is_some() && ended_at.is_none();
        if tasks.len() >= LOG_CAP && !is_open_card {
            continue;
        }
        tasks.push(parse_task(row)?);
    }
    Ok(tasks)
}

pub(crate) fn attach_tasks(
    state: &mut CanvasState,
    rows: &[Row],
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    state.tasks = parse_tasks(rows)?;
    Ok(())
}

fn read_card_route(to: Option<&str>, agent: Option<&str>) -> Option<CardRoute> {
    (to == Some("outside")).then(|| CardRoute::outside(agent.map(str::to_owned)))
}

fn is_runner_provider(value: Option<&Value>) -> bool {
    let Some(provider) = value.and_then(Value::as_str) else {
        return false;
    };
    if RUNNER_PROVIDERS.contains(&provider) {
        return true;
    }
    let Some(id) = provider.strip_prefix("custom:") else {
        return false;
    };
    (8..=32).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
}

fn runner_text(value: Option<&Value>, max: usize) -> Option<String> {
    let raw = value.and_then(Value::as_str)?;
    if raw.encode_utf16().count() > max {
        return None;
    }
    let clean = js_trim(raw);
    (!clean.is_empty()).then(|| clean.to_owned())
}

pub(crate) fn parse_runner_pick(value: Option<&Value>) -> Option<RunnerPick> {
    let raw = value?.as_object()?;
    if !is_runner_provider(raw.get("provider")) {
        return None;
    }
    Some(RunnerPick {
        provider: raw.get("provider")?.as_str()?.to_owned(),
        model: runner_text(raw.get("model"), 120),
        effort: runner_text(raw.get("effort"), 20),
    })
}

fn normalize_pipeline(agents: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(Value::Array(items)) = agents {
        for item in items {
            let id = js_string(item);
            if ROLE_IDS.iter().any(|(role, _)| *role == id) && !out.contains(&id) {
                out.push(id);
            }
        }
    }
    if out.is_empty() {
        out.push("doop".to_owned());
    } else {
        out.truncate(ROLE_IDS.len());
    }
    out
}

fn role_name_of(id: &str) -> &'static str {
    ROLE_IDS
        .iter()
        .find(|(role, _)| *role == id)
        .map(|(_, name)| *name)
        .unwrap_or("Diazo")
}

fn role_by_agent_name(name: &str) -> Option<&'static str> {
    let lower = name.to_lowercase();
    match lower.as_str() {
        "diazo" | "doop" => Some("doop"),
        "ux lead" => Some("ux"),
        "copywriter" => Some("copy"),
        "brand compliance" => Some("brand"),
        "accessibility" => Some("a11y"),
        "visual polish" => Some("polish"),
        _ => None,
    }
}

pub(crate) fn agent_role_name(name: &str) -> Option<&'static str> {
    role_by_agent_name(name).map(role_name_of)
}

pub(crate) fn parse_card_route(value: Option<&Value>) -> Option<RouteChoice> {
    let raw = value?.as_object()?;
    let agent = match raw.get("agent") {
        None | Some(Value::Null) => "",
        Some(Value::String(name)) => name.as_str(),
        Some(_) => return None,
    };
    let name = js_trim(agent);
    let to = raw.get("to").and_then(Value::as_str);
    if to == Some("any") {
        return if name.is_empty() {
            Some(RouteChoice::Any)
        } else {
            None
        };
    }
    if to != Some("outside") || name.encode_utf16().count() > MAX_AGENT_NAME {
        return None;
    }
    if !name.is_empty() && role_by_agent_name(name).is_some() {
        return None;
    }
    Some(RouteChoice::Outside {
        agent: (!name.is_empty()).then(|| name.to_owned()),
    })
}

pub(crate) fn same_route(left: Option<&CardRoute>, right: Option<&CardRoute>) -> bool {
    left.map(|route| (route.to, route.agent.as_deref()))
        == right.map(|route| (route.to, route.agent.as_deref()))
}

fn pipeline_of(task: &CanvasTask) -> Vec<String> {
    task.pipeline
        .as_ref()
        .filter(|pipeline| !pipeline.is_empty())
        .cloned()
        .unwrap_or_else(|| vec!["doop".to_owned()])
}

pub(crate) fn stage_agent(task: &CanvasTask) -> String {
    let pipeline = pipeline_of(task);
    let stage = i64::from(task.stage.unwrap_or(0));
    let last = i64::try_from(pipeline.len().saturating_sub(1)).unwrap_or(0);
    let index = stage.min(last);
    if index < 0 {
        return "Diazo".to_owned();
    }
    role_name_of(&pipeline[usize::try_from(index).unwrap_or(0)]).to_owned()
}

fn waits_for_resident(task: &CanvasTask) -> bool {
    task.queued_by
        .as_deref()
        .is_some_and(|queued| !queued.is_empty())
        && task.agent_name.is_empty()
        && task.failed_at.is_none()
        && task.ended_at.is_none()
        && task.route.is_none()
}

fn task_is_open(task: &CanvasTask) -> bool {
    task.ended_at.is_none()
}

fn trim_task_log(list: &mut Vec<CanvasTask>) {
    if list.len() <= TASK_LOG_CAP {
        return;
    }
    let open = list.iter().filter(|task| task_is_open(task)).count();
    let mut room = TASK_LOG_CAP.saturating_sub(open);
    let mut kept: Vec<CanvasTask> = Vec::with_capacity(TASK_LOG_CAP.max(open));
    for task in list.drain(..) {
        if task_is_open(&task) {
            kept.push(task);
        } else if room > 0 {
            kept.push(task);
            room -= 1;
        }
    }
    *list = kept;
}

fn scope_of(canvas: &CanvasState, value: Option<&Value>) -> Option<JsValue> {
    let raw = value?.as_object()?;
    let frame_id = raw.get("frameId").and_then(Value::as_str)?;
    if !canvas.frames.iter().any(|frame| frame.id == frame_id) {
        return None;
    }
    let selector = match raw.get("selector").and_then(Value::as_str) {
        Some(selector) => slice_utf16(js_trim(selector), MAX_SELECTOR_CHARS).to_owned(),
        None => String::new(),
    };
    let mut fields = vec![("frameId", JsValue::from(frame_id))];
    if !selector.is_empty() {
        fields.push(("selector", JsValue::from(selector)));
    }
    Some(JsValue::object(fields))
}

fn slice_utf16(value: &str, max_units: usize) -> &str {
    let mut units = 0;
    let mut end = 0;
    for (index, letter) in value.char_indices() {
        let width = letter.len_utf16();
        if units + width > max_units {
            break;
        }
        units += width;
        end = index + letter.len_utf8();
    }
    &value[..end]
}

fn attachments_of(canvas: &CanvasState, value: Option<&Value>) -> Vec<String> {
    let mut refs: Vec<String> = Vec::new();
    if let Some(Value::Array(items)) = value {
        for item in items {
            let Some(id) = item.as_str() else {
                continue;
            };
            if refs.iter().any(|seen| seen == id) {
                continue;
            }
            if !canvas.frames.iter().any(|frame| frame.id == id) {
                continue;
            }
            refs.push(id.to_owned());
            if refs.len() >= MAX_ATTACHMENTS {
                break;
            }
        }
    }
    refs
}

fn references_of(value: Option<&Value>) -> Vec<JsValue> {
    clean_plan_references(value)
}

fn value_json(value: Option<&JsValue>) -> String {
    match value {
        None | Some(JsValue::Null) => "null".to_owned(),
        Some(value) => value.to_json(),
    }
}

fn references_json(value: Option<&Vec<JsValue>>) -> String {
    match value.filter(|list| !list.is_empty()) {
        None => "null".to_owned(),
        Some(list) => JsValue::Array(list.clone()).to_json(),
    }
}

fn scope_json(value: Option<&JsValue>) -> String {
    value_json(value)
}

pub(crate) fn add_queued_card(
    canvas: &mut CanvasState,
    input: AddCardInput,
    now: i64,
) -> Result<AddedCard, ContentFailure> {
    let clean = slice_utf16(js_trim(&input.title), MAX_CARD_CHARS).to_owned();
    if clean.is_empty() {
        return Err(ContentFailure::NotFound(
            "canvas not found or empty title".to_owned(),
        ));
    }
    let pipeline = normalize_pipeline(input.agents.as_ref());
    let target = scope_of(canvas, input.scope.as_ref());
    let pick = parse_runner_pick(input.runner.as_ref());
    let lib_refs = references_of(input.references.as_ref());
    let attachments = attachments_of(canvas, input.attachments.as_ref());
    let route = input
        .route
        .as_ref()
        .and_then(|value| parse_card_route(Some(value)))
        .and_then(|choice| choice.route());
    let held_task = input.held_task.filter(|task| !task.is_empty());
    let duplicate = canvas.tasks.iter().find(|task| {
        task.queued_by.as_deref() == Some(input.from.as_str())
            && task.ended_at.is_none()
            && task.status == clean
            && pipeline_of(task).join(",") == pipeline.join(",")
            && task
                .attachments
                .as_ref()
                .map(|list| list.join(","))
                .unwrap_or_default()
                == attachments.join(",")
            && scope_json(task.scope.as_ref()) == value_json(target.as_ref())
            && references_json(task.references.as_ref())
                == if lib_refs.is_empty() {
                    "null".to_owned()
                } else {
                    JsValue::Array(lib_refs.clone()).to_json()
                }
            && task
                .runner
                .as_ref()
                .map(RunnerPick::key)
                .unwrap_or_default()
                == pick.as_ref().map(RunnerPick::key).unwrap_or_default()
            && same_route(task.route.as_ref(), route.as_ref())
    });
    if let Some(existing) = duplicate {
        return Ok(AddedCard {
            task: existing.clone(),
            fresh: false,
        });
    }
    let id = random_id::<8>().map_err(|_| ContentFailure::Random)?;
    let task = CanvasTask {
        id,
        agent_name: String::new(),
        owner: None,
        color: color_for(&input.from),
        status: clean,
        started_at: now,
        ended_at: None,
        auto: false,
        queued_by: Some(input.from.clone()),
        queued_by_user_id: input.from_user_id.filter(|id| !id.is_empty()),
        claimed_at: None,
        failed_at: None,
        failure_reason: None,
        pipeline: Some(pipeline),
        stage: Some(0),
        attachments: (!attachments.is_empty()).then_some(attachments),
        kind: None,
        payload: None,
        scope: target,
        references: (!lib_refs.is_empty()).then_some(lib_refs),
        frame_ids: None,
        runner: pick,
        route,
        held_task,
        run_started_at: None,
    };
    canvas.tasks.insert(0, task.clone());
    trim_task_log(&mut canvas.tasks);
    Ok(AddedCard { task, fresh: true })
}

fn card_page(canvas: &CanvasState, task: &CanvasTask) -> Option<String> {
    let frame_id = task.scope.as_ref()?.get("frameId")?.as_str()?;
    let frame = canvas.frames.iter().find(|frame| frame.id == frame_id)?;
    frame
        .page_id
        .clone()
        .or_else(|| canvas.pages.ids.first().cloned())
}

fn context_json(thread_id: Option<&str>, page_id: Option<&str>, kind: Option<&str>) -> JsValue {
    let mut fields = Vec::new();
    if let Some(thread_id) = thread_id {
        fields.push(("threadId", JsValue::from(thread_id)));
    }
    if let Some(page_id) = page_id {
        fields.push(("pageId", JsValue::from(page_id)));
    }
    if let Some(kind) = kind {
        fields.push(("kind", JsValue::from(kind)));
    }
    JsValue::object(fields)
}

fn sync_event(
    canvas: &str,
    action: &str,
    tasks: Vec<JsValue>,
    extra: Vec<(&str, JsValue)>,
) -> String {
    let mut fields = vec![
        ("kind", JsValue::from("task-action")),
        ("canvasId", JsValue::from(canvas)),
        ("action", JsValue::from(action)),
        ("tasks", JsValue::Array(tasks)),
    ];
    fields.extend(extra);
    JsValue::object(fields).to_json()
}

pub(crate) fn queued_sync(
    canvas: &CanvasState,
    tasks: &[CanvasTask],
    thread_id: Option<&str>,
) -> String {
    let page_id = tasks.first().and_then(|task| card_page(canvas, task));
    let mut extra = Vec::new();
    if thread_id.is_some() || page_id.is_some() {
        extra.push(("context", context_json(thread_id, page_id.as_deref(), None)));
    }
    sync_event(
        &canvas.id,
        "queued",
        tasks.iter().map(task_json).collect(),
        extra,
    )
}

fn route_refusal(task: &CanvasTask) -> Option<String> {
    if task.kind.is_some() {
        return Some(format!(
            "This is a {} card that only Diazo works.",
            task.kind.as_deref().unwrap_or("")
        ));
    }
    if !task.agent_name.is_empty() && task.ended_at.is_none() && task.failed_at.is_none() {
        return Some(format!("{} already took this card.", task.agent_name));
    }
    if task.ended_at.is_some() || task.failed_at.is_some() {
        return Some("This card is not waiting for an agent.".to_owned());
    }
    None
}

pub(crate) fn route_refusal_for(task: &CanvasTask, duel: bool) -> Option<String> {
    if duel {
        return Some(
            "A duel card runs on the model it compares: it cannot be left for another agent."
                .to_owned(),
        );
    }
    route_refusal(task)
}

fn find_task_index(tasks: &[CanvasTask], id: &str) -> Option<usize> {
    tasks
        .iter()
        .position(|task| task.id == id && task.queued_by.is_some())
}

pub(crate) fn apply_task_action(
    mut next: CanvasState,
    action: &TaskAction,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    match action {
        TaskAction::Waiting {
            agent_name,
            payer,
            runner,
        } => {
            let list: Vec<JsValue> = next
                .tasks
                .iter()
                .filter(|task| {
                    waits_for_resident(task)
                        && stage_agent(task) == *agent_name
                        && payer.as_deref().is_none_or(|payer| {
                            task.queued_by_user_id.as_deref().unwrap_or("") == payer
                        })
                        && runner.as_deref().is_none_or(|runner| {
                            task.runner
                                .as_ref()
                                .map(RunnerPick::key)
                                .unwrap_or_default()
                                == runner
                        })
                })
                .map(task_json)
                .collect();
            Ok(ContentApplied {
                state: None,
                steps: Vec::new(),
                body: JsValue::Array(list).to_json(),
                kind: ContentKind::Json { read: true },
                messages: Vec::new(),
                sync: Vec::new(),
            })
        }
        TaskAction::Take {
            agent_name,
            payer,
            runner,
            only,
        } => {
            let pending: Vec<usize> = next
                .tasks
                .iter()
                .enumerate()
                .filter(|(_, task)| {
                    waits_for_resident(task)
                        && stage_agent(task) == *agent_name
                        && payer.as_deref().is_none_or(|payer| {
                            task.queued_by_user_id.as_deref().unwrap_or("") == payer
                        })
                        && runner.as_deref().is_none_or(|runner| {
                            task.runner
                                .as_ref()
                                .map(RunnerPick::key)
                                .unwrap_or_default()
                                == runner
                        })
                        && only.as_ref().is_none_or(|only| only.contains(&task.id))
                })
                .map(|(index, _)| index)
                .collect();
            if pending.is_empty() {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "[]".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            let mut steps = Vec::new();
            let mut messages = Vec::new();
            let mut taken = Vec::new();
            for index in pending {
                let task = &mut next.tasks[index];
                task.agent_name = agent_name.clone();
                task.color = color_for(agent_name);
                task.claimed_at = Some(now);
                task.held_task = None;
                steps.push(task_upsert_step(&next.id, task));
                messages.push(task_message(task));
                taken.push(task.clone());
            }
            let sync = sync_event(
                &next.id,
                "claimed",
                taken.iter().map(task_json).collect(),
                Vec::new(),
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps,
                body: JsValue::Array(taken.iter().map(task_json).collect()).to_json(),
                kind: ContentKind::Json { read: false },
                messages,
                sync: vec![sync],
            })
        }
        TaskAction::Board { id } => {
            let body = next
                .tasks
                .iter()
                .find(|task| task.id == *id && task.queued_by.is_some())
                .map(|task| task_json(task).to_json())
                .unwrap_or_else(|| "null".to_owned());
            Ok(ContentApplied {
                state: None,
                steps: Vec::new(),
                body,
                kind: ContentKind::Json { read: true },
                messages: Vec::new(),
                sync: Vec::new(),
            })
        }
        TaskAction::AddCard(action) => {
            let input = AddCardInput {
                title: action.title.clone(),
                from: action.from.clone(),
                agents: action.agents.clone(),
                attachments: action.attachments.clone(),
                from_user_id: action.from_user_id.clone(),
                scope: action.scope.clone(),
                runner: action.runner.clone(),
                references: action.references.clone(),
                route: action.route.clone(),
                held_task: action.held_task.clone(),
            };
            let added = add_queued_card(&mut next, input, now)?;
            let body = task_json(&added.task).to_json();
            if !added.fresh {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body,
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            let step = task_upsert_step(&next.id, &added.task);
            let message = task_message(&added.task);
            let sync = queued_sync(
                &next,
                std::slice::from_ref(&added.task),
                action.thread_id.as_deref(),
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body,
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        TaskAction::SetRoute {
            id,
            choice,
            by,
            held_task,
        } => {
            let Some(index) = find_task_index(&next.tasks, id) else {
                return Err(ContentFailure::NotFound("card not found".to_owned()));
            };
            let card = next.tasks[index].clone();
            if let Some(refusal) = route_refusal(&card) {
                return Err(ContentFailure::Conflict(refusal));
            }
            let route = choice.route();
            if same_route(card.route.as_ref(), route.as_ref()) {
                let body = JsValue::object(vec![
                    ("card", task_json(&card)),
                    ("changed", JsValue::Bool(false)),
                ])
                .to_json();
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body,
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            let released = if route.is_some() {
                card.held_task.clone().filter(|task| !task.is_empty())
            } else {
                None
            };
            let mut next_card = card.clone();
            next_card.route = route;
            next_card.held_task = if next_card.route.is_some() {
                None
            } else {
                held_task.clone().filter(|task| !task.is_empty())
            };
            next.tasks[index] = next_card.clone();
            let step = task_upsert_step(&next.id, &next_card);
            let message = task_message(&next_card);
            let sync = sync_event(
                &next.id,
                "route-changed",
                vec![task_json(&next_card)],
                vec![
                    ("task", task_json(&next_card)),
                    ("by", JsValue::from(by.clone())),
                ],
            );
            let mut fields = vec![
                ("card", task_json(&next_card)),
                ("changed", JsValue::Bool(true)),
            ];
            if let Some(released) = &released {
                fields.push(("released", JsValue::from(released.clone())));
            }
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: JsValue::object(fields).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        TaskAction::Complete { id } => {
            let Some(index) = find_task_index(&next.tasks, id) else {
                return Err(ContentFailure::NotFound("card not found".to_owned()));
            };
            let mut card = next.tasks[index].clone();
            if card.ended_at.is_some() {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: task_json(&card).to_json(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            card.ended_at = Some(now);
            next.tasks[index] = card.clone();
            let step = task_upsert_step(&next.id, &card);
            let message = task_message(&card);
            let sync = sync_event(
                &next.id,
                "done",
                vec![task_json(&card)],
                vec![("task", task_json(&card))],
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: task_json(&card).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        TaskAction::Retry { id, by, held_task } => {
            let Some(index) = find_task_index(&next.tasks, id) else {
                return Err(ContentFailure::NotFound("card not found".to_owned()));
            };
            let mut card = next.tasks[index].clone();
            if card.ended_at.is_some() || card.failed_at.is_none() {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: task_json(&card).to_json(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            card.agent_name = String::new();
            card.claimed_at = None;
            card.failed_at = None;
            card.failure_reason = None;
            card.held_task = held_task.clone().filter(|task| !task.is_empty());
            next.tasks[index] = card.clone();
            let step = task_upsert_step(&next.id, &card);
            let message = task_message(&card);
            let sync = sync_event(
                &next.id,
                "retried",
                vec![task_json(&card)],
                vec![
                    ("task", task_json(&card)),
                    ("by", JsValue::from(by.clone())),
                ],
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: task_json(&card).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        TaskAction::Stop { id, by } => {
            let Some(index) = find_task_index(&next.tasks, id) else {
                return Err(ContentFailure::NotFound("card not found".to_owned()));
            };
            let mut card = next.tasks[index].clone();
            if card.ended_at.is_some() || card.failed_at.is_some() {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: task_json(&card).to_json(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            card.failed_at = Some(now);
            card.failure_reason = Some(format!("Stopped by {by}."));
            next.tasks[index] = card.clone();
            let step = task_upsert_step(&next.id, &card);
            let message = task_message(&card);
            let sync = sync_event(
                &next.id,
                "stopped",
                vec![task_json(&card)],
                vec![
                    ("task", task_json(&card)),
                    ("by", JsValue::from(by.clone())),
                    ("reason", JsValue::from(format!("Stopped by {by}."))),
                ],
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: task_json(&card).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        TaskAction::Fail { id, reason } => {
            let Some(index) = find_task_index(&next.tasks, id) else {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            };
            let mut card = next.tasks[index].clone();
            if card.ended_at.is_some() || card.failed_at.is_some() {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: task_json(&card).to_json(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            card.failed_at = Some(now);
            card.failure_reason = Some(reason.clone());
            next.tasks[index] = card.clone();
            let step = task_upsert_step(&next.id, &card);
            let message = task_message(&card);
            let sync = sync_event(
                &next.id,
                "failed",
                vec![task_json(&card)],
                vec![
                    ("task", task_json(&card)),
                    ("reason", JsValue::from(reason.clone())),
                ],
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: task_json(&card).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        TaskAction::Advance { id, actor } => {
            let Some(index) = find_task_index(&next.tasks, id) else {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            };
            let mut card = next.tasks[index].clone();
            if card.ended_at.is_some() || card.failed_at.is_some() {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: task_json(&card).to_json(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            let pipeline = pipeline_of(&card);
            let next_stage = card.stage.unwrap_or(0) + 1;
            if next_stage >= i32::try_from(pipeline.len()).unwrap_or(i32::MAX) {
                card.ended_at = Some(now);
                next.tasks[index] = card.clone();
                let step = task_upsert_step(&next.id, &card);
                let message = task_message(&card);
                let sync = sync_event(
                    &next.id,
                    "done",
                    vec![task_json(&card)],
                    vec![("task", task_json(&card))],
                );
                return Ok(ContentApplied {
                    state: Some(next.clone()),
                    steps: vec![step],
                    body: task_json(&card).to_json(),
                    kind: ContentKind::Json { read: false },
                    messages: vec![message],
                    sync: vec![sync],
                });
            }
            card.stage = Some(next_stage);
            card.agent_name = String::new();
            card.claimed_at = None;
            card.failed_at = None;
            card.failure_reason = None;
            next.tasks[index] = card.clone();
            let step = task_upsert_step(&next.id, &card);
            let message = task_message(&card);
            let sync = sync_event(
                &next.id,
                "handed-off",
                vec![task_json(&card)],
                vec![("task", task_json(&card)), ("actor", actor.json())],
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: task_json(&card).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        TaskAction::AwaitAnswer { id, agent_name } => {
            let Some(index) = find_task_index(&next.tasks, id) else {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            };
            let card = next.tasks[index].clone();
            if card.ended_at.is_some() || card.failed_at.is_some() {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: task_json(&card).to_json(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            let sync = sync_event(
                &next.id,
                "waits",
                vec![task_json(&card)],
                vec![
                    ("task", task_json(&card)),
                    ("by", JsValue::from(agent_name.clone())),
                ],
            );
            Ok(ContentApplied {
                state: None,
                steps: Vec::new(),
                body: task_json(&card).to_json(),
                kind: ContentKind::Json { read: false },
                messages: Vec::new(),
                sync: vec![sync],
            })
        }
        TaskAction::SetStatus { actor, status } => apply_set_status(next, actor, status, now),
        TaskAction::Reconcile { tasks } => {
            let mut steps = Vec::new();
            for entry in tasks {
                let Some(index) = next.tasks.iter().position(|task| task.id == entry.id) else {
                    continue;
                };
                let mut task = next.tasks[index].clone();
                let mut dirty = false;
                if let Some(ended_at) = entry.ended_at
                    && task.ended_at != Some(ended_at)
                {
                    task.ended_at = Some(ended_at);
                    dirty = true;
                }
                if let Some(failed_at) = entry.failed_at
                    && task.failed_at != Some(failed_at)
                {
                    task.failed_at = Some(failed_at);
                    dirty = true;
                }
                if let Some(reason) = &entry.failure_reason
                    && task.failure_reason.as_deref() != Some(reason.as_str())
                {
                    task.failure_reason = Some(reason.clone());
                    dirty = true;
                }
                if dirty {
                    next.tasks[index] = task.clone();
                    steps.push(task_upsert_step(&next.id, &task));
                }
            }
            if steps.is_empty() {
                Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                })
            } else {
                Ok(ContentApplied {
                    state: Some(next.clone()),
                    steps,
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                })
            }
        }
    }
}

fn apply_set_status(
    mut next: CanvasState,
    actor: &ActorFields,
    status: &str,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let clean = js_trim(status).to_owned();
    let open_index = next.tasks.iter().position(|task| {
        task.agent_name == actor.name
            && task.ended_at.is_none()
            && task
                .queued_by
                .as_deref()
                .is_none_or(|queued| queued.is_empty())
    });
    if let Some(index) = open_index
        && next.tasks[index].status == clean
    {
        let sync = sync_event(
            &next.id,
            "status",
            Vec::new(),
            vec![
                ("actor", actor.json()),
                ("status", JsValue::from(clean)),
                ("created", JsValue::Bool(false)),
            ],
        );
        return Ok(ContentApplied {
            state: None,
            steps: Vec::new(),
            body: "null".to_owned(),
            kind: ContentKind::Json { read: false },
            messages: Vec::new(),
            sync: vec![sync],
        });
    }
    let run_started_at = open_index.map(|index| {
        next.tasks[index]
            .run_started_at
            .unwrap_or(next.tasks[index].started_at)
    });
    let mut steps = Vec::new();
    let mut messages = Vec::new();
    let mut changed: Vec<CanvasTask> = Vec::new();
    if let Some(index) = open_index {
        let open = &mut next.tasks[index];
        open.ended_at = Some(now);
        let task = open.clone();
        steps.push(task_upsert_step(&next.id, &task));
        messages.push(task_message(&task));
        changed.push(task);
    }
    let mut created = false;
    if !clean.is_empty() {
        created = true;
        let id = random_id::<8>().map_err(|_| ContentFailure::Random)?;
        let task = CanvasTask {
            id,
            agent_name: actor.name.clone(),
            owner: actor.owner.clone(),
            color: actor.color.clone(),
            status: clean.clone(),
            started_at: now,
            ended_at: None,
            auto: false,
            queued_by: None,
            queued_by_user_id: None,
            claimed_at: None,
            failed_at: None,
            failure_reason: None,
            pipeline: None,
            stage: None,
            attachments: None,
            kind: None,
            payload: None,
            scope: None,
            references: None,
            frame_ids: None,
            runner: None,
            route: None,
            held_task: None,
            run_started_at,
        };
        next.tasks.insert(0, task.clone());
        trim_task_log(&mut next.tasks);
        steps.push(task_upsert_step(&next.id, &task));
        messages.push(task_message(&task));
        changed.insert(0, task);
    }
    if steps.is_empty() {
        return Ok(ContentApplied {
            state: None,
            steps: Vec::new(),
            body: "null".to_owned(),
            kind: ContentKind::Json { read: false },
            messages: Vec::new(),
            sync: vec![sync_event(
                &next.id,
                "status",
                Vec::new(),
                vec![
                    ("actor", actor.json()),
                    ("status", JsValue::from(clean)),
                    ("created", JsValue::Bool(false)),
                ],
            )],
        });
    }
    let sync = sync_event(
        &next.id,
        "status",
        changed.iter().map(task_json).collect(),
        vec![
            ("actor", actor.json()),
            ("status", JsValue::from(clean)),
            ("created", JsValue::Bool(created)),
        ],
    );
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps,
        body: "null".to_owned(),
        kind: ContentKind::Json { read: false },
        messages,
        sync: vec![sync],
    })
}

pub(crate) fn chat_plan_card_title(plan: &Value, screen: &Value) -> String {
    let summary = plan.get("summary").and_then(Value::as_str).unwrap_or("");
    let name = screen.get("name").and_then(Value::as_str).unwrap_or("");
    let outline = screen.get("outline").and_then(Value::as_str).unwrap_or("");
    let reuse_list: Vec<String> = screen
        .get("reuse")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let reuse = if reuse_list.is_empty() {
        String::new()
    } else {
        format!("\n\nReuse from the project: {}.", reuse_list.join(", "))
    };
    let refs: Vec<String> = screen
        .get("references")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|reference| {
                    let label = reference.get("label").and_then(Value::as_str).unwrap_or("");
                    let canvas_id = reference
                        .get("canvasId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let frame_id = reference
                        .get("frameId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let why = reference.get("why").and_then(Value::as_str).unwrap_or("");
                    format!(
                        "- \"{label}\" — canvas_id={canvas_id}, frame_id={frame_id}. Why: {why}"
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let ref_block = if refs.is_empty() {
        String::new()
    } else {
        format!(
            "\n\nApproved library references — they are this screen's design base, not loose inspiration. Open each one (get_frame_html or screenshot_frame with its canvas_id) and build from what is actually there:\n{}",
            refs.join("\n")
        )
    };
    format!("{name} — {outline}{reuse}{ref_block}\n\nFrom the design plan: {summary}")
}

pub(crate) fn plan_screen_names(plan: &Value) -> Vec<String> {
    plan.get("screens")
        .and_then(Value::as_array)
        .map(|screens| {
            screens
                .iter()
                .map(|screen| {
                    screen
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned()
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn plan_screens(plan: &Value) -> Vec<Value> {
    plan.get("screens")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

pub(crate) fn js_to_value(value: &JsValue) -> Value {
    serde_json::from_str(&value.to_json()).unwrap_or(Value::Null)
}
