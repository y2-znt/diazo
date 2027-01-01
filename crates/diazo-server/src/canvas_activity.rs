//! Activity and design decisions read for a room's `init` (DIA-214, read
//! slice). Node still owns and writes both tables; Rust reads the same
//! newest-first, 100-row window the in-memory room log keeps.

use std::error::Error;

use tokio_postgres::Row;

use crate::{
    canvas_state::{column, opt_column, opt_text, text},
    database::Database,
    jsjson::JsValue,
};

type Failure = Box<dyn Error + Send + Sync>;

const ACTIVITY_ROOM: &str = include_str!("../queries/activity_room.sql");
const DECISIONS_ROOM: &str = include_str!("../queries/decisions_room.sql");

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
