//! Activity and design decisions read for a room's `init` (DIA-214, read
//! slice). Node still owns and writes both tables; Rust reads the same
//! newest-first, 100-row window the in-memory room log keeps.

use std::error::Error;

use serde::Deserialize;
use tokio_postgres::Row;

use crate::{
    canvas_edits::Step,
    canvas_state::{column, opt_column, opt_text, text},
    database::{Database, Param},
    jsjson::JsValue,
};

type Failure = Box<dyn Error + Send + Sync>;

const ACTIVITY_ROOM: &str = include_str!("../queries/activity_room.sql");
const DECISIONS_ROOM: &str = include_str!("../queries/decisions_room.sql");
const ACTIVITY_INSERT: &str = include_str!("../queries/activity_insert.sql");
const DECISION_UPSERT: &str = include_str!("../queries/decision_upsert.sql");

pub(crate) struct RoomMemory {
    pub(crate) activity: String,
    pub(crate) decisions: String,
}

impl RoomMemory {
    pub(crate) fn empty() -> Self {
        Self {
            activity: "[]".to_owned(),
            decisions: "[]".to_owned(),
        }
    }

    pub(crate) async fn load(database: &Database, canvas: &str) -> Result<Self, Failure> {
        let activity_rows = database.owned_rows(ACTIVITY_ROOM, &[canvas]).await?;
        let decision_rows = database.owned_rows(DECISIONS_ROOM, &[canvas]).await?;
        let activity = JsValue::Array(
            activity_rows
                .iter()
                .map(activity_json)
                .collect::<Result<Vec<_>, _>>()?,
        )
        .to_json();
        let decisions = JsValue::Array(
            decision_rows
                .iter()
                .map(decision_json)
                .collect::<Result<Vec<_>, _>>()?,
        )
        .to_json();
        Ok(Self {
            activity,
            decisions,
        })
    }
}

/// An activity line Node asks Rust to record while Rust owns the canvas.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityWrite {
    pub(crate) canvas_id: String,
    pub(crate) item: ActivityItemInput,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityItemInput {
    id: String,
    actor_name: String,
    actor_kind: String,
    actor_color: String,
    message: String,
    frame_id: Option<String>,
    at: i64,
    run_id: Option<String>,
}

impl ActivityWrite {
    pub(crate) fn step(&self) -> Step {
        let item = &self.item;
        (
            ACTIVITY_INSERT,
            vec![
                Param::Text(item.id.clone()),
                Param::Text(self.canvas_id.clone()),
                Param::Text(item.actor_name.clone()),
                Param::Text(item.actor_kind.clone()),
                Param::Text(item.actor_color.clone()),
                Param::Text(item.message.clone()),
                Param::NullableText(item.frame_id.clone()),
                Param::Bigint(item.at),
                Param::NullableText(item.run_id.clone()),
            ],
        )
    }

    pub(crate) fn message(&self) -> String {
        let item = &self.item;
        let mut fields: Vec<(&str, JsValue)> = vec![
            ("id", JsValue::from(item.id.clone())),
            ("actorName", JsValue::from(item.actor_name.clone())),
            ("actorKind", JsValue::from(item.actor_kind.clone())),
            ("actorColor", JsValue::from(item.actor_color.clone())),
            ("message", JsValue::from(item.message.clone())),
        ];
        if let Some(frame_id) = &item.frame_id {
            fields.push(("frameId", JsValue::from(frame_id.clone())));
        }
        fields.push(("at", JsValue::from(item.at)));
        if let Some(run_id) = &item.run_id {
            fields.push(("runId", JsValue::from(run_id.clone())));
        }
        JsValue::object(vec![
            ("type", JsValue::from("activity")),
            ("item", JsValue::object(fields)),
        ])
        .to_json()
    }
}

/// A design decision Node asks Rust to store while Rust owns the canvas.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DecisionWrite {
    pub(crate) canvas_id: String,
    pub(crate) decision: DecisionInput,
    #[serde(default)]
    pub(crate) broadcast: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DecisionInput {
    id: String,
    text: String,
    summary: Option<String>,
    source: String,
    frame_id: Option<String>,
    #[serde(rename = "from")]
    from_name: String,
    agent_name: Option<String>,
    at: i64,
    distilled_at: Option<i64>,
}

impl DecisionWrite {
    pub(crate) fn step(&self) -> Step {
        let decision = &self.decision;
        (
            DECISION_UPSERT,
            vec![
                Param::Text(decision.id.clone()),
                Param::Text(self.canvas_id.clone()),
                Param::Text(decision.text.clone()),
                Param::NullableText(decision.summary.clone()),
                Param::Text(decision.source.clone()),
                Param::NullableText(decision.frame_id.clone()),
                Param::Text(decision.from_name.clone()),
                Param::NullableText(decision.agent_name.clone()),
                Param::Bigint(decision.at),
                Param::NullableBigint(decision.distilled_at),
            ],
        )
    }

    pub(crate) fn message(&self) -> String {
        let decision = &self.decision;
        let mut fields: Vec<(&str, JsValue)> = vec![
            ("id", JsValue::from(decision.id.clone())),
            ("text", JsValue::from(decision.text.clone())),
        ];
        if let Some(summary) = &decision.summary {
            fields.push(("summary", JsValue::from(summary.clone())));
        }
        fields.push(("source", JsValue::from(decision.source.clone())));
        if let Some(frame_id) = &decision.frame_id {
            fields.push(("frameId", JsValue::from(frame_id.clone())));
        }
        fields.push(("from", JsValue::from(decision.from_name.clone())));
        if let Some(agent_name) = &decision.agent_name {
            fields.push(("agentName", JsValue::from(agent_name.clone())));
        }
        fields.push(("at", JsValue::from(decision.at)));
        if let Some(distilled_at) = decision.distilled_at {
            fields.push(("distilledAt", JsValue::from(distilled_at)));
        }
        JsValue::object(vec![
            ("type", JsValue::from("decision")),
            ("decision", JsValue::object(fields)),
        ])
        .to_json()
    }
}

fn activity_json(row: &Row) -> Result<JsValue, Failure> {
    let mut fields: Vec<(&str, JsValue)> = vec![
        ("id", JsValue::from(text(row, "id")?)),
        ("actorName", JsValue::from(text(row, "actor_name")?)),
        ("actorKind", JsValue::from(text(row, "actor_kind")?)),
        ("actorColor", JsValue::from(text(row, "actor_color")?)),
        ("message", JsValue::from(text(row, "message")?)),
    ];
    if let Some(frame_id) = opt_text(row, "frame_id")? {
        fields.push(("frameId", JsValue::from(frame_id)));
    }
    fields.push(("at", JsValue::from(column::<i64>(row, "at")?)));
    if let Some(run_id) = opt_text(row, "run_id")? {
        fields.push(("runId", JsValue::from(run_id)));
    }
    Ok(JsValue::object(fields))
}

fn decision_json(row: &Row) -> Result<JsValue, Failure> {
    let mut fields: Vec<(&str, JsValue)> = vec![
        ("id", JsValue::from(text(row, "id")?)),
        ("text", JsValue::from(text(row, "text")?)),
    ];
    if let Some(summary) = opt_text(row, "summary")? {
        fields.push(("summary", JsValue::from(summary)));
    }
    fields.push(("source", JsValue::from(text(row, "source")?)));
    if let Some(frame_id) = opt_text(row, "frame_id")? {
        fields.push(("frameId", JsValue::from(frame_id)));
    }
    fields.push(("from", JsValue::from(text(row, "from_name")?)));
    if let Some(agent_name) = opt_text(row, "agent_name")? {
        fields.push(("agentName", JsValue::from(agent_name)));
    }
    fields.push(("at", JsValue::from(column::<i64>(row, "at")?)));
    if let Some(distilled_at) = opt_column::<i64>(row, "distilled_at")? {
        fields.push(("distilledAt", JsValue::from(distilled_at)));
    }
    Ok(JsValue::object(fields))
}
