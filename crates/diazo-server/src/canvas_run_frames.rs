//! Writes of `run_frames` from Node's run registry while Rust owns the table
//! under CANVAS_OWNER=rust (DIA-211). The records stay in Node's memory; these
//! helpers mirror each save or removal into Postgres.

use serde::Deserialize;
use serde_json::Value;

use crate::{canvas_edits::Step, database::Param};

type Failure = Box<dyn std::error::Error + Send + Sync>;

const RUN_FRAMES_UPSERT: &str = include_str!("../queries/run_frames_upsert.sql");
const RUN_FRAMES_DELETE: &str = include_str!("../queries/run_frames_delete.sql");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecidedBy {
    user_id: Option<String>,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunFrameWrite {
    run_id: String,
    frame_id: String,
    canvas_id: String,
    name: String,
    created: bool,
    before_version_id: Option<String>,
    after_version_id: Option<String>,
    #[serde(default)]
    executions: Vec<String>,
    decision: String,
    decided_by: Option<DecidedBy>,
    decided_at: Option<i64>,
    removed: Option<Value>,
    touched_at: i64,
}

impl RunFrameWrite {
    pub(crate) fn step(&self) -> Result<Step, Failure> {
        let (decided_by, decided_by_name) = match &self.decided_by {
            Some(by) => (
                by.user_id.clone().filter(|id| !id.is_empty()),
                Some(by.name.clone()),
            ),
            None => (None, None),
        };
        Ok((
            RUN_FRAMES_UPSERT,
            vec![
                Param::Text(self.run_id.clone()),
                Param::Text(self.frame_id.clone()),
                Param::Text(self.canvas_id.clone()),
                Param::Text(self.name.clone()),
                Param::Bool(self.created),
                Param::NullableText(self.before_version_id.clone()),
                Param::NullableText(self.after_version_id.clone()),
                Param::Text(serde_json::to_string(&self.executions)?),
                Param::Text(self.decision.clone()),
                Param::NullableText(decided_by),
                Param::NullableText(decided_by_name),
                Param::NullableBigint(self.decided_at),
                Param::NullableText(self.removed.as_ref().map(Value::to_string)),
                Param::Bigint(self.touched_at),
            ],
        ))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunFramesRemove {
    run_id: String,
    frame_ids: Vec<String>,
}

impl RunFramesRemove {
    pub(crate) fn step(&self) -> Option<Step> {
        (!self.frame_ids.is_empty()).then(|| {
            (
                RUN_FRAMES_DELETE,
                vec![
                    Param::Text(self.run_id.clone()),
                    Param::TextArray(self.frame_ids.clone()),
                ],
            )
        })
    }
}
