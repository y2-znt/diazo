//! A canvas read straight from Postgres, byte for byte as Node's `persist.hydrate`
//! and `sendCanvas` write it (DIA-59-2). Read only, on one repeatable-read
//! snapshot, behind a local test setting. When the canvas owner runs, reads go
//! through its task instead of the database.

use std::{error::Error, path::PathBuf, sync::Arc, time::Duration};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use tokio::time::timeout;

use crate::{
    access::{Access, On},
    canvas_owner::{CanvasOwner, OwnerCanvasRead, OwnerCommentsRead},
    canvas_route::{Asked, asked},
    canvas_state::{
        self, CANVAS, COMMENTS, COMPONENTS, COMPOSITIONS, FRAME_HTML, FRAME_VERSIONS_LIST, FRAMES,
        GUIDELINES, LIBRARY, LIBRARY_COUNTS, LoadedCanvas, MEMBERS, REFERENCES, REVIEWS, Repairs,
        SKILLS, TOKENS, column, comments_route, opt_text, parse_base, refusal_json_text, text,
    },
    database::Database,
    jsjson::JsValue,
    json::Json,
    preferences::secret_matches,
};

type Failure = Box<dyn Error + Send + Sync>;

/// The whole load a request is answered by Rust for: session and role,
/// the read-only snapshot, assembly, encoding and the role re-check. Past it
/// Node answers (or the internal comments route says 503).
const TIMEOUT: Duration = Duration::from_secs(5);

pub struct CanvasLoad {
    database: Arc<Database>,
    access: Access,
    versions: PathBuf,
    owner: Option<Arc<CanvasOwner>>,
    strict: bool,
}

#[derive(Serialize)]
struct Said {
    error: &'static str,
}

enum ReadOutcome {
    Answer { json: Json, status: StatusCode },
    Refused(Repairs),
    NotOurs,
    Unavailable,
}

impl CanvasLoad {
    pub fn new(
        database: Arc<Database>,
        access: Access,
        versions: PathBuf,
        owner: Option<Arc<CanvasOwner>>,
        strict: bool,
    ) -> Self {
        Self {
            database,
            access,
            versions,
            owner,
            strict,
        }
    }

    pub fn permits(&self, headers: &HeaderMap) -> bool {
        secret_matches(&self.versions, headers)
    }

    /// `None` when Node has to answer.
    pub async fn answer(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Option<Response> {
        match asked(method, uri)? {
            Asked::Canvas { id, page } => self.answer_canvas(&id, page.as_deref(), headers).await,
            Asked::FrameVersions { frame } => self.answer_versions(&frame, headers).await,
            Asked::Guideline { .. } | Asked::FrameVersion { .. } => None,
        }
    }

    async fn answer_canvas(
        &self,
        id: &str,
        page: Option<&str>,
        headers: &HeaderMap,
    ) -> Option<Response> {
        let timed = timeout(TIMEOUT, async {
            let role = self.access.role(headers, On::Canvas(id)).await?;
            let (json, status) = match self.read_canvas(id, page, role).await {
                ReadOutcome::NotOurs if self.strict => {
                    (not_found_json().await.ok()?, StatusCode::NOT_FOUND)
                }
                ReadOutcome::NotOurs => return None,
                ReadOutcome::Refused(repairs) => {
                    (refusal_json(&repairs).ok()?, StatusCode::CONFLICT)
                }
                ReadOutcome::Unavailable => return Some(unavailable(headers).await),
                ReadOutcome::Answer { json, status } => (json, status),
            };
            let response = json.answer_status(headers, status).await;
            let now = self.access.role(headers, On::Canvas(id)).await?;
            (now == role).then_some(response)
        })
        .await;
        match timed {
            Ok(answer) => answer,
            Err(_) => {
                if self.owner.is_some() || self.strict {
                    eprintln!("the canvas owner took more than 5 s to load");
                    Some(unavailable(headers).await)
                } else {
                    eprintln!("left to node: canvas load took more than 5 s");
                    None
                }
            }
        }
    }

    async fn answer_versions(&self, frame: &str, headers: &HeaderMap) -> Option<Response> {
        in_time(async {
            let role = self.access.role(headers, On::Frame(frame)).await?;
            let json = match self.read_versions(frame).await {
                Ok(Some(json)) => json,
                Ok(None) => return None,
                Err(error) => {
                    eprintln!("canvas versions left to node: {error}");
                    if self.strict {
                        return Some(unavailable(headers).await);
                    }
                    return None;
                }
            };
            let response = json.answer(headers).await;
            let now = self.access.role(headers, On::Frame(frame)).await?;
            (now == role).then_some(response)
        })
        .await
    }

    /// The comments of a member opening the room, for the internal test route.
    pub async fn comments(&self, canvas: &str, headers: &HeaderMap) -> Response {
        match timeout(TIMEOUT, self.comments_in_time(canvas, headers)).await {
            Ok(response) => response,
            Err(_) => {
                eprintln!("canvas comments took more than 5 s");
                unavailable(headers).await
            }
        }
    }

    async fn comments_in_time(&self, canvas: &str, headers: &HeaderMap) -> Response {
        if let Some(owner) = &self.owner {
            return match owner.comments(canvas).await {
                OwnerCommentsRead::Answer(text) => match Json::from_text(text) {
                    Ok(json) => json.answer(headers).await,
                    Err(_) => unavailable(headers).await,
                },
                OwnerCommentsRead::Refused(repairs) => match refusal_json(&repairs) {
                    Ok(json) => json.answer_status(headers, StatusCode::CONFLICT).await,
                    Err(_) => unavailable(headers).await,
                },
                OwnerCommentsRead::Missing => match Json::from_text("[]".to_owned()) {
                    Ok(json) => json.answer(headers).await,
                    Err(_) => unavailable(headers).await,
                },
                OwnerCommentsRead::Unavailable => unavailable(headers).await,
            };
        }
        let statements: [(&str, &[&str]); 2] = [(REVIEWS, &[canvas]), (COMMENTS, &[canvas])];
        let rows = match self.database.owned_snapshot(&statements).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("canvas comments failed: {error}");
                return unavailable(headers).await;
            }
        };
        match comments_route(&rows[0], &rows[1]) {
            Ok(canvas_state::CommentsRoute::Text(text)) => match Json::from_text(text) {
                Ok(json) => json.answer(headers).await,
                Err(_) => unavailable(headers).await,
            },
            Ok(canvas_state::CommentsRoute::Refused(repairs)) => match refusal_json(&repairs) {
                Ok(json) => json.answer_status(headers, StatusCode::CONFLICT).await,
                Err(_) => unavailable(headers).await,
            },
            Err(error) => {
                eprintln!("canvas comments failed: {error}");
                unavailable(headers).await
            }
        }
    }

    async fn read_canvas(&self, id: &str, page: Option<&str>, role: &'static str) -> ReadOutcome {
        if let Some(owner) = &self.owner {
            return match owner.read_canvas(id, page, role).await {
                OwnerCanvasRead::Answer(text) => match Json::from_text(text) {
                    Ok(json) => ReadOutcome::Answer {
                        json,
                        status: StatusCode::OK,
                    },
                    Err(_) => ReadOutcome::Unavailable,
                },
                OwnerCanvasRead::PageNotFound => match page_not_found_json().await {
                    Ok(json) => ReadOutcome::Answer {
                        json,
                        status: StatusCode::BAD_REQUEST,
                    },
                    Err(_) => ReadOutcome::Unavailable,
                },
                OwnerCanvasRead::Refused(repairs) => ReadOutcome::Refused(repairs),
                OwnerCanvasRead::Missing => ReadOutcome::NotOurs,
                OwnerCanvasRead::Unavailable => ReadOutcome::Unavailable,
            };
        }
        let statements: [(&str, &[&str]); 14] = [
            (CANVAS, &[id]),
            (FRAMES, &[id]),
            (FRAME_HTML, &[id]),
            (MEMBERS, &[id]),
            (REFERENCES, &[id]),
            (COMPONENTS, &[id]),
            (GUIDELINES, &[id]),
            (SKILLS, &[id]),
            (COMPOSITIONS, &[id]),
            (TOKENS, &[id]),
            (REVIEWS, &[id]),
            (COMMENTS, &[id]),
            (LIBRARY, &[id]),
            (LIBRARY_COUNTS, &[id]),
        ];
        let rows = match self.database.owned_snapshot(&statements).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("canvas load left to node: {error}");
                return ReadOutcome::NotOurs;
            }
        };
        match parse_base(&rows, false) {
            Ok(LoadedCanvas::Missing) => ReadOutcome::NotOurs,
            Ok(LoadedCanvas::Refused(repairs)) => ReadOutcome::Refused(repairs),
            Ok(LoadedCanvas::State(state)) => match state.answer(page, role) {
                canvas_state::CanvasAnswer::Answer(text) => match Json::from_text(text) {
                    Ok(json) => ReadOutcome::Answer {
                        json,
                        status: StatusCode::OK,
                    },
                    Err(error) => {
                        eprintln!("canvas load left to node: {error}");
                        ReadOutcome::NotOurs
                    }
                },
                canvas_state::CanvasAnswer::PageNotFound => match page_not_found_json().await {
                    Ok(json) => ReadOutcome::Answer {
                        json,
                        status: StatusCode::BAD_REQUEST,
                    },
                    Err(error) => {
                        eprintln!("canvas load left to node: {error}");
                        ReadOutcome::NotOurs
                    }
                },
            },
            Err(error) => {
                eprintln!("canvas load left to node: {error}");
                ReadOutcome::NotOurs
            }
        }
    }

    async fn read_versions(&self, frame: &str) -> Result<Option<Json>, Failure> {
        let rows = self
            .database
            .owned_snapshot(&[(FRAME_VERSIONS_LIST, &[frame])])
            .await?;
        let versions = &rows[0];
        let mut items = Vec::with_capacity(versions.len());
        for row in versions {
            let kind = opt_text(row, "saved_by_kind")?;
            let run = opt_text(row, "run_id")?;
            let width = column::<f64>(row, "width")?;
            let height = column::<f64>(row, "height")?;
            let saved_at = column::<i64>(row, "saved_at")?;
            let html_bytes = column::<i64>(row, "html_bytes")?;
            let mut fields = vec![
                ("id", JsValue::from(text(row, "id")?)),
                ("frameId", JsValue::from(text(row, "frame_id")?)),
                ("canvasId", JsValue::from(text(row, "canvas_id")?)),
                ("width", JsValue::from(width)),
                ("height", JsValue::from(height)),
                ("savedAt", JsValue::from(saved_at)),
                ("savedBy", JsValue::from(text(row, "saved_by")?)),
            ];
            if let Some(kind) = kind.filter(|kind| matches!(kind.as_str(), "user" | "agent")) {
                fields.push(("savedByKind", JsValue::from(kind)));
            }
            fields.push(("htmlBytes", JsValue::from(html_bytes)));
            if let Some(run) = run.filter(|run| !run.is_empty()) {
                fields.push(("runId", JsValue::from(run)));
            }
            items.push(JsValue::object(fields));
        }
        Ok(Some(Json::from_text(JsValue::Array(items).to_json())?))
    }
}

async fn in_time<T>(work: impl Future<Output = Option<T>>) -> Option<T> {
    timeout(TIMEOUT, work)
        .await
        .inspect_err(|_| eprintln!("left to node: canvas load took more than 5 s"))
        .ok()?
}

async fn unavailable(headers: &HeaderMap) -> Response {
    match Json::of(&Said {
        error: "the canvas load is not available, try again",
    })
    .await
    {
        Ok(json) => {
            json.answer_status(headers, StatusCode::SERVICE_UNAVAILABLE)
                .await
        }
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

async fn not_found_json() -> Result<Json, Failure> {
    Json::of(&Said { error: "not found" }).await
}

async fn page_not_found_json() -> Result<Json, Failure> {
    Json::of(&Said {
        error: "page not found",
    })
    .await
}

fn refusal_json(repairs: &Repairs) -> Result<Json, Failure> {
    Json::from_text(refusal_json_text(repairs))
}
