//! What a frame or a design doc was before, read from the database: a version
//! of a frame, and all those of a doc. The answers of `getFrameVersion` and
//! `listGuidelineVersions` in `server/db/persist.ts`, key for key.
//!
//! The list of a frame's versions stays with Node, which alone knows of those it
//! has yet to write.

use std::{error::Error, sync::Arc};

use serde::Serialize;

use crate::{
    database::{Database, reasons},
    json::Json,
};

type Failure = Box<dyn Error + Send + Sync>;

const FRAME_VERSION: &str = include_str!("../queries/frame_version.sql");
const GUIDELINE_HISTORY: &str = include_str!("../queries/guideline_history.sql");

/// `FrameVersion` in `shared/types.ts`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameVersion<'a> {
    id: &'a str,
    frame_id: &'a str,
    canvas_id: &'a str,
    width: i64,
    height: i64,
    saved_at: i64,
    saved_by: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_by_kind: Option<&'a str>,
    html_bytes: usize,
    html: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_id: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GuidelineVersion<'a> {
    markdown: &'a str,
    saved_at: i64,
    saved_by: &'a str,
}

pub struct History(pub Arc<Database>);

impl History {
    /// `None` when Node has to answer: no such version of this frame, or one
    /// that Node has yet to write.
    pub async fn frame_version(&self, frame: &str, version: &str) -> Option<Json> {
        left_to_node(self.read_frame_version(frame, version).await)
    }

    /// Newest first.
    pub async fn of_guideline(&self, canvas: &str, name: &str) -> Option<Json> {
        // `toLowerCase` on Node, and the name is ASCII.
        let name = name.to_ascii_lowercase();
        left_to_node(self.read_guideline(canvas, &name).await.map(Some))
    }

    async fn read_frame_version(
        &self,
        frame: &str,
        version: &str,
    ) -> Result<Option<Json>, Failure> {
        let rows = self.0.rows(FRAME_VERSION, &[version, frame]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let size = (whole(row.try_get("width")?), whole(row.try_get("height")?));
        let (Some(width), Some(height)) = size else {
            return Ok(None);
        };
        let html: &str = row.try_get("html")?;
        let kind: Option<&str> = row.try_get("saved_by_kind")?;
        let run: Option<&str> = row.try_get("run_id")?;
        Json::of(&FrameVersion {
            id: version,
            frame_id: frame,
            canvas_id: row.try_get("canvas_id")?,
            width,
            height,
            saved_at: row.try_get("saved_at")?,
            saved_by: row.try_get("saved_by")?,
            saved_by_kind: kind.filter(|kind| matches!(*kind, "user" | "agent")),
            // The length of a string in JavaScript.
            html_bytes: html.encode_utf16().count(),
            html,
            run_id: run.filter(|run| !run.is_empty()),
        })
        .await
        .map(Some)
    }

    async fn read_guideline(&self, canvas: &str, name: &str) -> Result<Json, Failure> {
        let rows = self.0.rows(GUIDELINE_HISTORY, &[canvas, name]).await?;
        let versions = rows.iter().map(|row| {
            Ok(GuidelineVersion {
                markdown: row.try_get("markdown")?,
                saved_at: row.try_get("saved_at")?,
                saved_by: row.try_get("saved_by")?,
            })
        });
        Json::of(&versions.collect::<Result<Vec<_>, Failure>>()?).await
    }
}

fn left_to_node(read: Result<Option<Json>, Failure>) -> Option<Json> {
    read.inspect_err(|error| eprintln!("history left to node: {}", reasons(&**error)))
        .ok()?
}

/// JavaScript writes whole numbers and the others in its own way. Only the
/// whole ones are written alike here.
#[expect(clippy::cast_possible_truncation, reason = "whole, and small enough")]
fn whole(size: f64) -> Option<i64> {
    (size.fract() == 0.0 && size.abs() < 1e15).then_some(size as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_size_javascript_writes_otherwise_is_left_to_node() {
        assert_eq!(whole(1440.0), Some(1440));
        assert_eq!(whole(-0.0), Some(0));
        for size in [0.5, 1e21, f64::NAN, f64::INFINITY] {
            assert_eq!(whole(size), None, "{size}");
        }
    }
}
