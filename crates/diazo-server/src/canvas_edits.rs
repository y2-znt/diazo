//! Canvas writes moved to Rust under a local trial (DIA-59-3): frames, pages,
//! design tokens and frame versions, each edit in one transaction, with the
//! asset references of a frame rewritten in the same transaction. Called by
//! Node's internal route while Node still owns the canvas memory.

use std::{
    collections::{HashMap, HashSet},
    error::Error,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Map, Value};
use tokio::sync::Mutex as Turn;
use tokio_postgres::Row;

use crate::{
    canvas_state::{
        self, CanvasComment, CanvasComponent, CanvasFrame, CanvasState, CanvasToken, LatestVersion,
        Pages, Status, VersionRow, clears_status, frame_json, is_approved_approval, js_len,
        status_record_json,
    },
    database::{Database, Param, reasons},
    jsjson::JsValue,
    json::Json,
    preferences::secret_matches,
    workspaces::random_id,
};

type Failure = Box<dyn Error + Send + Sync>;

const FRAME_INSERT: &str = include_str!("../queries/canvas_edit_frame_insert.sql");
const FRAME_UPSERT: &str = include_str!("../queries/canvas_edit_frame_upsert.sql");
const FRAME_DELETE: &str = include_str!("../queries/canvas_edit_frame_delete.sql");
const ASSET_CLEAR: &str = include_str!("../queries/canvas_edit_asset_refs_clear.sql");
const ASSET_INSERT: &str = include_str!("../queries/canvas_edit_asset_ref_insert.sql");
const CANVAS_TOUCH: &str = include_str!("../queries/canvas_edit_canvas_touch.sql");
const CANVAS_PAGES: &str = include_str!("../queries/canvas_edit_canvas_pages.sql");
const CANVAS_THEMES: &str = include_str!("../queries/canvas_edit_canvas_token_themes.sql");
const TOKEN_UPSERT: &str = include_str!("../queries/canvas_edit_token_upsert.sql");
const TOKEN_DELETE: &str = include_str!("../queries/canvas_edit_token_delete.sql");
const VERSION_INSERT: &str = include_str!("../queries/canvas_edit_version_insert.sql");
const VERSION_DELETE: &str = include_str!("../queries/canvas_edit_version_delete.sql");
const VERSIONS_FRAME_DELETE: &str =
    include_str!("../queries/canvas_edit_versions_frame_delete.sql");
const FRAME_ROW: &str = include_str!("../queries/canvas_edit_frame_row.sql");
const FRAME_META: &str = include_str!("../queries/canvas_edit_frame_meta.sql");
const FRAME_CANVAS: &str = include_str!("../queries/canvas_edit_frame_canvas.sql");
const CANVAS_ROW: &str = include_str!("../queries/canvas_edit_canvas_row.sql");
const FRAMES_STACK: &str = include_str!("../queries/canvas_edit_frames_stack.sql");
const TOKEN_ROW: &str = include_str!("../queries/canvas_edit_token_row.sql");
const TOKENS_LIST: &str = include_str!("../queries/canvas_edit_tokens_list.sql");
const VERSION_LATEST: &str = include_str!("../queries/canvas_edit_version_latest.sql");
const VERSION_EXCESS: &str = include_str!("../queries/canvas_edit_version_excess.sql");
const PENDING_VERSIONS: &str = include_str!("../queries/canvas_edit_pending_versions.sql");
const FRAMES_FIRST_PAGE: &str = include_str!("../queries/canvas_edit_frames_first_page.sql");
const COMPONENT_UPSERT: &str = include_str!("../queries/canvas_edit_component_upsert.sql");
const COMPONENT_DELETE: &str = include_str!("../queries/canvas_edit_component_delete.sql");
const COMMENT_UPSERT: &str = include_str!("../queries/canvas_edit_comment_upsert.sql");
const COMMENT_DELETE: &str = include_str!("../queries/canvas_edit_comment_delete.sql");
const COMMENT_CANVAS: &str = include_str!("../queries/canvas_edit_comment_canvas.sql");

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Edit {
    CreateFrame(CreateFrame),
    UpdateFrame(UpdateFrame),
    DeleteFrame(DeleteFrame),
    SetPages(SetPages),
    SetTokens(SetTokens),
    RenameToken(RenameToken),
    DeleteToken(DeleteToken),
    SetTokenThemes(SetTokenThemes),
    RenameTokenTheme(RenameTokenTheme),
    SaveFrameVersion(SaveFrameVersion),
    SaveComponent(SaveComponent),
    DeleteComponent(DeleteComponent),
    SaveComment(SaveComment),
    DeleteComment(DeleteComment),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateFrame {
    id: String,
    canvas_id: String,
    input: FrameInput,
    by: String,
    now: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FrameInput {
    name: String,
    page_id: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    html: Option<String>,
    demo: Option<bool>,
    hidden: Option<bool>,
    locked: Option<bool>,
    z: Option<f64>,
    rotation: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateFrame {
    frame_id: String,
    patch: FramePatch,
    by: String,
    now: i64,
    #[serde(default)]
    annotation: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FramePatch {
    name: Option<String>,
    page_id: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    html: Option<String>,
    hidden: Option<bool>,
    locked: Option<bool>,
    z: Option<f64>,
    rotation: Option<f64>,
    /// Absent leaves the record alone, `null` clears it.
    #[serde(default, deserialize_with = "present")]
    approval: Option<Value>,
}

fn present<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(value).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteFrame {
    frame_id: String,
    #[serde(default)]
    keep_history: bool,
    now: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetPages {
    canvas_id: String,
    pages: Vec<Value>,
    now: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetTokens {
    canvas_id: String,
    inputs: Vec<TokenInput>,
    by: String,
    now: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TokenInput {
    name: String,
    #[serde(rename = "type")]
    token_type: String,
    value: String,
    themes: Option<Value>,
    description: Option<String>,
    order: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameToken {
    canvas_id: String,
    name: String,
    new_name: String,
    by: String,
    now: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteToken {
    canvas_id: String,
    name: String,
    now: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetTokenThemes {
    canvas_id: String,
    themes: Vec<String>,
    by: String,
    now: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameTokenTheme {
    canvas_id: String,
    from: String,
    to: String,
    by: String,
    now: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveComponent {
    canvas_id: String,
    component: ComponentInput,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ComponentInput {
    id: String,
    name: String,
    description: String,
    template: String,
    css: String,
    raw_css: String,
    head: Value,
    props: Value,
    slots: Value,
    rev: i32,
    main_frame_id: Option<String>,
    code: Option<Value>,
    source: Option<Value>,
    history: Value,
    created_at: i64,
    updated_at: i64,
    updated_by: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteComponent {
    canvas_id: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveComment {
    comment: CommentInput,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommentInput {
    id: String,
    canvas_id: String,
    frame_id: Option<String>,
    element_id: Option<String>,
    element_origin: Option<Value>,
    snippet: String,
    page_id: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    from: String,
    from_user_id: Option<String>,
    text: String,
    at: i64,
    for_agent: Option<bool>,
    target_agent: Option<String>,
    claimed_by: Option<String>,
    claimed_at: Option<i64>,
    failed_at: Option<i64>,
    failure_reason: Option<String>,
    resolved_by: Option<String>,
    resolved_at: Option<i64>,
    parent_id: Option<String>,
    time_start: Option<f64>,
    time_end: Option<f64>,
    ink: Option<Value>,
    intent: Option<String>,
    targets: Option<Value>,
    refs: Option<Value>,
    review_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteComment {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveFrameVersion {
    version: VersionInput,
    #[serde(default)]
    always: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionInput {
    id: String,
    frame_id: String,
    canvas_id: String,
    html: String,
    width: f64,
    height: f64,
    saved_at: i64,
    saved_by: String,
    saved_by_kind: Option<String>,
    run_id: Option<String>,
}

#[derive(Clone)]
pub(crate) struct RouteActor {
    pub name: String,
    pub kind: &'static str,
    pub run_id: Option<String>,
    pub client_id: Option<String>,
}

impl RouteActor {
    pub(crate) fn message_json(&self) -> JsValue {
        let mut fields = vec![
            ("name", JsValue::from(self.name.clone())),
            ("kind", JsValue::from(self.kind)),
            ("color", JsValue::from(color_for(&self.name))),
        ];
        if let Some(client_id) = &self.client_id {
            fields.push(("clientId", JsValue::from(client_id.clone())));
        }
        JsValue::object(fields)
    }
}

/// `colorFor` of `shared/types.ts`, over UTF-16 code units as JavaScript reads it.
pub(crate) fn color_for(key: &str) -> String {
    const PALETTE: [&str; 8] = [
        "#2743EE", "#0E9F6E", "#8B5CF6", "#D0341F", "#C77800", "#D62A7E", "#6B7A0C", "#8E2E5C",
    ];
    let mut hash = 0_u32;
    for unit in key.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(u32::from(unit));
    }
    PALETTE[usize::try_from(hash % PALETTE.len() as u32).unwrap_or(0)].to_owned()
}

#[derive(Clone)]
pub(crate) struct Burst {
    pub actor_name: String,
    pub actor_kind: &'static str,
    pub actor_run_id: Option<String>,
    pub last_at: i64,
}

#[derive(Clone)]
pub(crate) struct FrameVersionData {
    pub html: String,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone)]
pub(crate) enum FrameRouteOp {
    Create {
        body: Value,
        actor: RouteActor,
    },
    UpdateFrame {
        frame_id: String,
        expected: Option<i64>,
        body: Value,
        actor: RouteActor,
    },
    Delete {
        frame_id: String,
        expected: Option<i64>,
        actor: RouteActor,
    },
    Stack {
        writes: Vec<(String, f64)>,
        actor: RouteActor,
    },
    Lint {
        frame_id: String,
        lint: JsValue,
        actor: RouteActor,
    },
    RestoreRequest {
        frame_id: String,
        version_id: String,
        actor: RouteActor,
    },
    Restore {
        frame_id: String,
        version: FrameVersionData,
        actor: RouteActor,
    },
    ApprovalRequest {
        frame_id: String,
        expected: i64,
        status_id: Option<String>,
        legacy_status: Option<String>,
        user_id: String,
        user_name: String,
        actor: RouteActor,
    },
    Approval {
        frame_id: String,
        statuses: Vec<Status>,
        target: Status,
        user_id: String,
        user_name: String,
        actor: RouteActor,
    },
}

impl FrameRouteOp {
    pub(crate) fn missing_canvas_error(&self) -> &'static str {
        match self {
            Self::Create { .. } | Self::Stack { .. } => "not found",
            _ => "frame not found",
        }
    }

    pub(crate) fn pending_frame(&self) -> Option<&str> {
        match self {
            Self::UpdateFrame { frame_id, .. }
            | Self::RestoreRequest { frame_id, .. }
            | Self::Restore { frame_id, .. } => Some(frame_id),
            _ => None,
        }
    }
}

pub(crate) enum RouteFailure {
    Invalid(&'static str),
    Conflict(&'static str),
    FrameNotFound,
    Random,
}

pub(crate) struct RouteApplied {
    pub state: CanvasState,
    pub bursts: HashMap<String, Burst>,
    pub steps: Vec<Step>,
    pub body: String,
    pub messages: Vec<String>,
    /// The version filed for the state an edit replaced, when it filed one.
    pub filed_version: Option<String>,
}

struct RoutePrior {
    id: String,
    canvas_id: String,
    html: String,
    width: f64,
    height: f64,
    updated_at: i64,
    updated_by: String,
}

impl RoutePrior {
    fn of(frame: &CanvasFrame) -> Self {
        Self {
            id: frame.id.clone(),
            canvas_id: frame.canvas_id.clone(),
            html: frame.html.clone(),
            width: frame.width,
            height: frame.height,
            updated_at: frame.updated_at,
            updated_by: frame.updated_by.clone(),
        }
    }
}

struct RoutePatch {
    name: Option<String>,
    page_id: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    html: Option<String>,
    hidden: Option<bool>,
    locked: Option<bool>,
    z: Option<f64>,
    rotation: Option<Option<f64>>,
}

pub struct CanvasEdits {
    database: Arc<Database>,
    versions: PathBuf,
    /// One turn per canvas: edits of one canvas run one at a time.
    turns: Mutex<HashMap<String, Arc<Turn<()>>>>,
}

/// A place in a canvas's queue. Left on drop, also when the caller hangs up.
struct Place<'a> {
    edits: &'a CanvasEdits,
    canvas: &'a str,
    turn: Arc<Turn<()>>,
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        self.edits.release(self.canvas, &self.turn);
    }
}

enum EditError {
    Invalid(&'static str),
    NotFound,
    Conflict(&'static str),
    Database(Failure),
}

impl From<Failure> for EditError {
    fn from(error: Failure) -> Self {
        Self::Database(error)
    }
}

#[derive(Deserialize, serde::Serialize)]
struct Said {
    error: &'static str,
}

#[derive(serde::Serialize)]
struct Done {
    ok: bool,
}

impl CanvasEdits {
    pub fn new(database: Arc<Database>, versions: PathBuf) -> Self {
        Self {
            database,
            versions,
            turns: Mutex::default(),
        }
    }

    pub(crate) fn permits(&self, headers: &HeaderMap) -> bool {
        secret_matches(&self.versions, headers)
    }

    /// Applies one edit, all in one transaction. Success is said only once
    /// the transaction is committed.
    pub async fn edit(&self, body: &[u8]) -> Response {
        let edit: Edit = match serde_json::from_slice(body) {
            Ok(edit) => edit,
            Err(_) => return said(StatusCode::BAD_REQUEST, "invalid canvas edit").await,
        };
        let key = match self.canvas_key(&edit).await {
            Ok(key) => key,
            Err(error) => return self.failed(error).await,
        };
        let result = match key {
            Some(canvas) => {
                let place = Place {
                    edits: self,
                    canvas: &canvas,
                    turn: self.turn(&canvas),
                };
                let _held = place.turn.lock().await;
                self.apply(edit).await
            }
            None => self.apply(edit).await,
        };
        match result {
            Ok(()) => match Json::of(&Done { ok: true }).await {
                Ok(json) => json.answer_status(&HeaderMap::new(), StatusCode::OK).await,
                Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
            },
            Err(error) => self.failed(error).await,
        }
    }

    async fn failed(&self, error: EditError) -> Response {
        match error {
            EditError::Invalid(message) => said(StatusCode::BAD_REQUEST, message).await,
            EditError::NotFound => said(StatusCode::NOT_FOUND, "not found").await,
            EditError::Conflict(message) => said(StatusCode::CONFLICT, message).await,
            EditError::Database(error) => {
                eprintln!("canvas edit failed: {}", reasons(&*error));
                said(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "the edit was not saved, try again",
                )
                .await
            }
        }
    }

    fn turn(&self, canvas: &str) -> Arc<Turn<()>> {
        let mut turns = self
            .turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Arc::clone(
            turns
                .entry(canvas.to_owned())
                .or_insert_with(|| Arc::new(Turn::new(()))),
        )
    }

    fn release(&self, canvas: &str, turn: &Arc<Turn<()>>) {
        let mut turns = self
            .turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if turns
            .get(canvas)
            .is_some_and(|kept| Arc::ptr_eq(kept, turn) && Arc::strong_count(kept) == 2)
        {
            turns.remove(canvas);
        }
    }

    async fn canvas_key(&self, edit: &Edit) -> Result<Option<String>, EditError> {
        Ok(match edit {
            Edit::CreateFrame(edit) => Some(edit.canvas_id.clone()),
            Edit::UpdateFrame(edit) => self.frame_canvas(&edit.frame_id).await?,
            Edit::DeleteFrame(edit) => self.frame_canvas(&edit.frame_id).await?,
            Edit::SetPages(edit) => Some(edit.canvas_id.clone()),
            Edit::SetTokens(edit) => Some(edit.canvas_id.clone()),
            Edit::RenameToken(edit) => Some(edit.canvas_id.clone()),
            Edit::DeleteToken(edit) => Some(edit.canvas_id.clone()),
            Edit::SetTokenThemes(edit) => Some(edit.canvas_id.clone()),
            Edit::RenameTokenTheme(edit) => Some(edit.canvas_id.clone()),
            Edit::SaveFrameVersion(edit) => Some(edit.version.canvas_id.clone()),
            Edit::SaveComponent(edit) => Some(edit.canvas_id.clone()),
            Edit::DeleteComponent(edit) => Some(edit.canvas_id.clone()),
            Edit::SaveComment(edit) => Some(edit.comment.canvas_id.clone()),
            Edit::DeleteComment(edit) => {
                let rows = self.rows(COMMENT_CANVAS, &[&edit.id]).await?;
                rows.first()
                    .map(|row| column(row, "canvas_id"))
                    .transpose()?
            }
        })
    }

    async fn apply(&self, edit: Edit) -> Result<(), EditError> {
        match edit {
            Edit::CreateFrame(edit) => self.create_frame(edit).await,
            Edit::UpdateFrame(edit) => self.update_frame(edit).await,
            Edit::DeleteFrame(edit) => self.delete_frame(edit).await,
            Edit::SetPages(edit) => self.set_pages(edit).await,
            Edit::SetTokens(edit) => self.set_tokens(edit).await,
            Edit::RenameToken(edit) => self.rename_token(edit).await,
            Edit::DeleteToken(edit) => self.delete_token(edit).await,
            Edit::SetTokenThemes(edit) => self.set_token_themes(edit).await,
            Edit::RenameTokenTheme(edit) => self.rename_token_theme(edit).await,
            Edit::SaveFrameVersion(edit) => self.save_frame_version(edit).await,
            Edit::SaveComponent(edit) => self.save_component(edit).await,
            Edit::DeleteComponent(edit) => self.delete_component(edit).await,
            Edit::SaveComment(edit) => self.save_comment(edit).await,
            Edit::DeleteComment(edit) => self.delete_comment(edit).await,
        }
    }

    async fn rows(&self, query: &str, parameters: &[&str]) -> Result<Vec<Row>, EditError> {
        Ok(self.database.owned_rows(query, parameters).await?)
    }

    async fn write(&self, steps: Vec<(&str, Vec<Param>)>) -> Result<(), EditError> {
        self.database.write_owned_steps(&steps).await?;
        Ok(())
    }

    async fn create_frame(&self, edit: CreateFrame) -> Result<(), EditError> {
        if self.frame(&edit.id).await?.is_some() {
            return Err(EditError::Invalid("frame already exists"));
        }
        let canvas = self
            .canvas(&edit.canvas_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let pages = pages_of(&edit.canvas_id, canvas.pages.as_deref());
        let first = pages
            .first()
            .cloned()
            .ok_or(EditError::Invalid("canvas has no page"))?;
        let page_id = edit.input.page_id.clone().unwrap_or_else(|| first.clone());
        if !pages.contains(&page_id) {
            return Err(EditError::Invalid("page not found"));
        }
        let frames = self.frames(&edit.canvas_id).await?;
        let on_page: Vec<&StackFrame> = frames
            .iter()
            .filter(|frame| frame.page(&first) == page_id)
            .collect();
        let (mut x, mut y) = (edit.input.x, edit.input.y);
        if x.is_none() || y.is_none() {
            let rightmost = on_page
                .iter()
                .fold(0.0_f64, |most, frame| most.max(frame.x + frame.width));
            x = Some(x.unwrap_or(if on_page.is_empty() {
                120.0
            } else {
                rightmost + 80.0
            }));
            y = Some(y.unwrap_or(120.0));
        }
        let front = on_page
            .iter()
            .map(|frame| frame.z.unwrap_or(frame.created_at as f64))
            .fold(None, |most: Option<f64>, value| {
                Some(most.map_or(value, |old| old.max(value)))
            })
            .map(|most| most + 1.0);
        let frame = FrameRow {
            id: edit.id.clone(),
            canvas_id: edit.canvas_id.clone(),
            page_id: Some(page_id),
            name: edit.input.name,
            x: x.unwrap_or(120.0),
            y: y.unwrap_or(120.0),
            width: edit.input.width.unwrap_or(640.0),
            height: edit.input.height.unwrap_or(480.0),
            html: edit.input.html.unwrap_or_default(),
            created_at: edit.now,
            updated_at: edit.now,
            updated_by: edit.by,
            demo: edit.input.demo.filter(|value| *value),
            hidden: edit.input.hidden.filter(|value| *value),
            locked: edit.input.locked.filter(|value| *value),
            z: edit.input.z.or(front).or(Some(edit.now as f64)),
            rotation: edit
                .input
                .rotation
                .filter(|value| *value != 0.0 && !value.is_nan()),
            approval: None,
            lint: None,
            checks: None,
        };
        let mut steps = frame_steps(&frame, FRAME_INSERT)?;
        steps.push((CANVAS_TOUCH, vec![text(&edit.canvas_id), bigint(edit.now)]));
        match self.write(steps).await {
            Err(EditError::Database(error)) if frame_id_taken(&error) => {
                Err(EditError::Invalid("frame already exists"))
            }
            result => result,
        }
    }

    async fn update_frame(&self, edit: UpdateFrame) -> Result<(), EditError> {
        let mut frame = self
            .frame(&edit.frame_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let canvas = self
            .canvas(&frame.canvas_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let pages = pages_of(&frame.canvas_id, canvas.pages.as_deref());
        let first = pages
            .first()
            .cloned()
            .ok_or(EditError::Invalid("canvas has no page"))?;
        let patch = edit.patch;
        let design_changed = !edit.annotation
            && ((patch
                .html
                .as_ref()
                .is_some_and(|value| *value != frame.html))
                || patch.width.is_some_and(|value| value != frame.width)
                || patch.height.is_some_and(|value| value != frame.height));
        let previous_approval = frame
            .approval
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
        if let Some(page_id) = &patch.page_id {
            if !pages.iter().any(|page| page == page_id) {
                return Err(EditError::Invalid("page not found"));
            }
            if frame.page_id.as_deref() != Some(page_id) && patch.z.is_none() {
                let frames = self.frames(&frame.canvas_id).await?;
                let front = frames
                    .iter()
                    .filter(|other| other.id != frame.id && other.page(&first) == *page_id)
                    .map(|other| other.z.unwrap_or(other.created_at as f64))
                    .fold(None, |most: Option<f64>, value| {
                        Some(most.map_or(value, |old| old.max(value)))
                    })
                    .map(|most| most + 1.0);
                if let Some(front) = front {
                    frame.z = Some(front);
                }
            }
            frame.page_id = Some(page_id.clone());
        }
        if let Some(name) = patch.name {
            frame.name = name;
        }
        if let Some(x) = patch.x {
            frame.x = x;
        }
        if let Some(y) = patch.y {
            frame.y = y;
        }
        if let Some(width) = patch.width {
            frame.width = width;
        }
        if let Some(height) = patch.height {
            frame.height = height;
        }
        if let Some(html) = patch.html {
            frame.html = html;
        }
        if let Some(hidden) = patch.hidden {
            frame.hidden = Some(hidden);
        }
        if let Some(locked) = patch.locked {
            frame.locked = Some(locked);
        }
        if let Some(z) = patch.z {
            frame.z = Some(z);
        }
        if let Some(rotation) = patch.rotation {
            frame.rotation = Some(rotation);
        }
        if let Some(approval) = patch.approval {
            frame.approval = match approval {
                Value::Null => None,
                value => Some(value.to_string()),
            };
        }
        if design_changed
            && let Some(approval) = previous_approval
            && is_approved(&approval)
        {
            let mut reopened = match approval {
                Value::Object(map) => {
                    let mut map = map;
                    map.remove("statusId");
                    map
                }
                _ => Map::new(),
            };
            reopened.insert("status".into(), Value::String("needs_review".into()));
            reopened.insert("category".into(), Value::String("review".into()));
            reopened.insert("reopened".into(), Value::Bool(true));
            frame.approval = Some(Value::Object(reopened).to_string());
        }
        frame.updated_at = edit.now.max(frame.updated_at + 1);
        frame.updated_by = edit.by;
        let mut steps = frame_steps(&frame, FRAME_UPSERT)?;
        steps.push((
            CANVAS_TOUCH,
            vec![text(&frame.canvas_id), bigint(frame.updated_at)],
        ));
        self.write(steps).await
    }

    async fn delete_frame(&self, edit: DeleteFrame) -> Result<(), EditError> {
        let frame = self
            .frame(&edit.frame_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let mut steps = vec![
            (ASSET_CLEAR, vec![text(&edit.frame_id)]),
            (FRAME_DELETE, vec![text(&edit.frame_id)]),
        ];
        if !edit.keep_history {
            steps.push((VERSIONS_FRAME_DELETE, vec![text(&edit.frame_id)]));
        }
        steps.push((CANVAS_TOUCH, vec![text(&frame.canvas_id), bigint(edit.now)]));
        self.write(steps).await
    }

    async fn set_pages(&self, edit: SetPages) -> Result<(), EditError> {
        let canvas = self
            .canvas(&edit.canvas_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let current = page_values(&edit.canvas_id, canvas.pages.as_deref());
        let first = current
            .first()
            .and_then(|page| page.get("id"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let mut merged = Vec::with_capacity(edit.pages.len());
        for page in &edit.pages {
            let Value::Object(source) = page else {
                return Err(EditError::Invalid("pages must be objects"));
            };
            let mut next = source.clone();
            next.remove("startFrameId");
            next.remove("background");
            let id = next
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            if let Some(kept) = current
                .iter()
                .find(|old| old.get("id").and_then(Value::as_str) == Some(id.as_str()))
            {
                if let Some(value) = kept.get("startFrameId").filter(|value| truthy(value)) {
                    next.insert("startFrameId".into(), value.clone());
                }
                if let Some(value) = kept.get("background").filter(|value| truthy(value)) {
                    next.insert("background".into(), value.clone());
                }
            }
            merged.push(Value::Object(next));
        }
        let ids: HashSet<&str> = merged
            .iter()
            .filter_map(|page| page.get("id").and_then(Value::as_str))
            .collect();
        let guides = guides_kept(canvas.guides.as_deref(), &ids);
        let mut steps = Vec::new();
        if !first.is_empty() {
            steps.push((FRAMES_FIRST_PAGE, vec![text(&edit.canvas_id), text(&first)]));
        }
        steps.push((
            CANVAS_PAGES,
            vec![
                text(&edit.canvas_id),
                jsonb(Some(&Value::Array(merged))),
                jsonb(guides.as_ref()),
                bigint(edit.now),
            ],
        ));
        self.write(steps).await
    }

    async fn set_tokens(&self, edit: SetTokens) -> Result<(), EditError> {
        let canvas = self
            .canvas(&edit.canvas_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let _ = canvas;
        let mut rows: Vec<TokenRow> = self.tokens(&edit.canvas_id).await?;
        let mut steps = Vec::new();
        for input in edit.inputs {
            let themes = input.themes.filter(json_truthy_keys);
            if let Some(token) = rows.iter_mut().find(|token| token.name == input.name) {
                token.token_type = input.token_type;
                token.value = input.value;
                token.themes = themes;
                token.description = input.description.filter(|text| !text.is_empty());
                if let Some(order) = input.order {
                    token.order = order;
                }
                token.updated_at = edit.now;
                token.updated_by = edit.by.clone();
                steps.push(token_upsert(token));
            } else {
                let last = rows.iter().map(|token| token.order).fold(0.0_f64, f64::max);
                let token = TokenRow {
                    canvas_id: edit.canvas_id.clone(),
                    name: input.name,
                    token_type: input.token_type,
                    value: input.value,
                    themes,
                    description: input.description.filter(|text| !text.is_empty()),
                    order: input.order.unwrap_or(last + 1.0),
                    updated_at: edit.now,
                    updated_by: edit.by.clone(),
                };
                steps.push(token_upsert(&token));
                rows.push(token);
            }
        }
        steps.push((CANVAS_TOUCH, vec![text(&edit.canvas_id), bigint(edit.now)]));
        self.write(steps).await
    }

    async fn rename_token(&self, edit: RenameToken) -> Result<(), EditError> {
        let _canvas = self
            .canvas(&edit.canvas_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let token = self
            .token(&edit.canvas_id, &edit.name)
            .await?
            .ok_or(EditError::NotFound)?;
        let renamed = TokenRow {
            canvas_id: token.canvas_id.clone(),
            name: edit.new_name,
            token_type: token.token_type,
            value: token.value,
            themes: token.themes,
            description: token.description,
            order: token.order,
            updated_at: edit.now,
            updated_by: edit.by,
        };
        self.write(vec![
            (TOKEN_DELETE, vec![text(&edit.canvas_id), text(&edit.name)]),
            token_upsert(&renamed),
            (CANVAS_TOUCH, vec![text(&edit.canvas_id), bigint(edit.now)]),
        ])
        .await
    }

    async fn delete_token(&self, edit: DeleteToken) -> Result<(), EditError> {
        let _canvas = self
            .canvas(&edit.canvas_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let _token = self
            .token(&edit.canvas_id, &edit.name)
            .await?
            .ok_or(EditError::NotFound)?;
        self.write(vec![
            (TOKEN_DELETE, vec![text(&edit.canvas_id), text(&edit.name)]),
            (CANVAS_TOUCH, vec![text(&edit.canvas_id), bigint(edit.now)]),
        ])
        .await
    }

    async fn set_token_themes(&self, edit: SetTokenThemes) -> Result<(), EditError> {
        let _canvas = self
            .canvas(&edit.canvas_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let tokens = self.tokens(&edit.canvas_id).await?;
        let mut steps = Vec::new();
        for token in tokens {
            let Some(Value::Object(themes)) = token.themes.clone() else {
                continue;
            };
            let kept: Map<String, Value> = themes
                .into_iter()
                .filter(|(key, _)| edit.themes.contains(key))
                .collect();
            if kept.len()
                == token
                    .themes
                    .as_ref()
                    .and_then(Value::as_object)
                    .map_or(0, Map::len)
            {
                continue;
            }
            let updated = TokenRow {
                themes: (!kept.is_empty()).then_some(Value::Object(kept)),
                updated_at: edit.now,
                updated_by: edit.by.clone(),
                ..token
            };
            steps.push(token_upsert(&updated));
        }
        let themes = (!edit.themes.is_empty())
            .then(|| Value::Array(edit.themes.into_iter().map(Value::String).collect()));
        steps.push((
            CANVAS_THEMES,
            vec![
                text(&edit.canvas_id),
                jsonb(themes.as_ref()),
                bigint(edit.now),
            ],
        ));
        self.write(steps).await
    }

    async fn rename_token_theme(&self, edit: RenameTokenTheme) -> Result<(), EditError> {
        let canvas = self
            .canvas(&edit.canvas_id)
            .await?
            .ok_or(EditError::NotFound)?;
        let current: Vec<String> = canvas
            .token_themes
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
            .unwrap_or_default();
        if !current.contains(&edit.from) {
            return Ok(());
        }
        let next: Vec<Value> = current
            .iter()
            .map(|theme| {
                Value::String(if *theme == edit.from {
                    edit.to.clone()
                } else {
                    theme.clone()
                })
            })
            .collect();
        let tokens = self.tokens(&edit.canvas_id).await?;
        let mut steps = Vec::new();
        for token in tokens {
            let Some(Value::Object(themes)) = token.themes.clone() else {
                continue;
            };
            if !themes.contains_key(&edit.from) {
                continue;
            }
            let mut next_themes = themes;
            let moved = next_themes.remove(&edit.from);
            if let Some(moved) = moved {
                next_themes.insert(edit.to.clone(), moved);
            }
            let updated = TokenRow {
                themes: Some(Value::Object(next_themes)),
                updated_at: edit.now,
                updated_by: edit.by.clone(),
                ..token
            };
            steps.push(token_upsert(&updated));
        }
        steps.push((
            CANVAS_THEMES,
            vec![
                text(&edit.canvas_id),
                jsonb(Some(&Value::Array(next))),
                bigint(edit.now),
            ],
        ));
        self.write(steps).await
    }

    async fn save_component(&self, edit: SaveComponent) -> Result<(), EditError> {
        if self.canvas(&edit.canvas_id).await?.is_none() {
            return Err(EditError::NotFound);
        }
        let component = edit.component;
        self.write(vec![(
            COMPONENT_UPSERT,
            vec![
                text(&edit.canvas_id),
                text(&component.id),
                text(&component.name),
                text(&component.description),
                text(&component.template),
                text(&component.css),
                text(&component.raw_css),
                jsonb(Some(&component.head)),
                jsonb(Some(&component.props)),
                jsonb(Some(&component.slots)),
                Param::Integer(component.rev),
                nullable_text(component.main_frame_id),
                jsonb(component.code.as_ref()),
                jsonb(component.source.as_ref()),
                jsonb(Some(&component.history)),
                bigint(component.created_at),
                bigint(component.updated_at),
                text(&component.updated_by),
            ],
        )])
        .await
    }

    async fn delete_component(&self, edit: DeleteComponent) -> Result<(), EditError> {
        self.write(vec![(
            COMPONENT_DELETE,
            vec![text(&edit.canvas_id), text(&edit.id)],
        )])
        .await
    }

    async fn save_comment(&self, edit: SaveComment) -> Result<(), EditError> {
        let comment = edit.comment;
        let steps = vec![(
            COMMENT_UPSERT,
            vec![
                text(&comment.id),
                text(&comment.canvas_id),
                nullable_text(comment.frame_id),
                nullable_text(comment.element_id),
                jsonb(comment.element_origin.as_ref()),
                nullable_text(None),
                text(&comment.snippet),
                nullable_text(comment.page_id),
                nullable_double(comment.x),
                nullable_double(comment.y),
                text(&comment.from),
                nullable_text(comment.from_user_id),
                text(&comment.text),
                bigint(comment.at),
                Param::Bool(comment.for_agent.unwrap_or(false)),
                nullable_text(comment.target_agent),
                nullable_text(comment.claimed_by),
                nullable_bigint(comment.claimed_at),
                nullable_bigint(comment.failed_at),
                nullable_text(comment.failure_reason),
                nullable_text(comment.resolved_by),
                nullable_bigint(comment.resolved_at),
                nullable_text(comment.parent_id),
                nullable_double(comment.time_start),
                nullable_double(comment.time_end),
                jsonb(comment.ink.as_ref()),
                nullable_text(comment.intent),
                jsonb(comment.targets.as_ref()),
                jsonb(comment.refs.as_ref()),
                nullable_text(comment.review_id),
            ],
        )];
        let rows = self
            .database
            .write_owned_steps(&steps)
            .await
            .map_err(EditError::Database)?;
        if rows.first().is_none_or(Vec::is_empty) {
            return Err(EditError::Conflict("comment belongs to another canvas"));
        }
        Ok(())
    }

    async fn delete_comment(&self, edit: DeleteComment) -> Result<(), EditError> {
        self.write(vec![(COMMENT_DELETE, vec![text(&edit.id)])])
            .await
    }

    async fn save_frame_version(&self, edit: SaveFrameVersion) -> Result<(), EditError> {
        let version = edit.version;
        let latest = self
            .rows(VERSION_LATEST, &[&version.frame_id])
            .await?
            .into_iter()
            .next();
        if let Some(latest) = latest
            && !edit.always
        {
            let latest_html: String = latest
                .try_get("html")
                .map_err(|e| EditError::Database(e.into()))?;
            let latest_width: f64 = latest
                .try_get("width")
                .map_err(|e| EditError::Database(e.into()))?;
            let latest_height: f64 = latest
                .try_get("height")
                .map_err(|e| EditError::Database(e.into()))?;
            let latest_run: Option<String> = latest
                .try_get("run_id")
                .map_err(|e| EditError::Database(e.into()))?;
            if latest_html == version.html
                && latest_width == version.width
                && latest_height == version.height
                && latest_run == version.run_id
            {
                return Ok(());
            }
        }
        let mut steps = vec![(
            VERSION_INSERT,
            vec![
                text(&version.id),
                text(&version.frame_id),
                text(&version.canvas_id),
                text(&version.html),
                double(version.width),
                double(version.height),
                bigint(version.saved_at),
                text(&version.saved_by),
                nullable_text(version.saved_by_kind),
                nullable_text(version.run_id),
            ],
        )];
        let mut histories = self
            .rows(VERSION_EXCESS, &[&version.frame_id])
            .await?
            .iter()
            .map(|row| {
                Ok((
                    column::<String>(row, "id")?,
                    column::<i64>(row, "saved_at")?,
                ))
            })
            .collect::<Result<Vec<_>, EditError>>()?;
        if !histories.iter().any(|(id, _)| *id == version.id) {
            histories.push((version.id.clone(), version.saved_at));
        }
        histories.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let excess: Vec<String> = histories.into_iter().skip(50).map(|(id, _)| id).collect();
        if !excess.is_empty() {
            let pending = self.rows(PENDING_VERSIONS, &[&version.frame_id]).await?;
            let kept: HashSet<String> = pending
                .iter()
                .filter_map(|row| {
                    row.try_get::<_, Option<String>>("before_version_id")
                        .ok()
                        .flatten()
                })
                .collect();
            for id in excess {
                if !kept.contains(&id) {
                    steps.push((VERSION_DELETE, vec![text(&id)]));
                }
            }
        }
        self.write(steps).await
    }

    async fn canvas(&self, id: &str) -> Result<Option<CanvasRow>, EditError> {
        let rows = self.rows(CANVAS_ROW, &[id]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(CanvasRow {
            pages: opt_column(row, "pages")?,
            guides: opt_column(row, "guides")?,
            token_themes: opt_column(row, "token_themes")?,
        }))
    }

    async fn frame(&self, id: &str) -> Result<Option<FrameRow>, EditError> {
        let rows = self.rows(FRAME_ROW, &[id]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(FrameRow::from_row(row)?))
    }

    async fn frame_canvas(&self, id: &str) -> Result<Option<String>, EditError> {
        let rows = self.rows(FRAME_CANVAS, &[id]).await?;
        rows.first().map(|row| column(row, "canvas_id")).transpose()
    }

    async fn frames(&self, canvas_id: &str) -> Result<Vec<StackFrame>, EditError> {
        let rows = self.rows(FRAMES_STACK, &[canvas_id]).await?;
        rows.iter()
            .map(|row| {
                Ok(StackFrame {
                    id: column(row, "id")?,
                    page_id: opt_column(row, "page_id")?,
                    z: opt_column(row, "z")?,
                    created_at: column(row, "created_at")?,
                    x: column(row, "x")?,
                    width: column(row, "width")?,
                })
            })
            .collect::<Result<Vec<_>, EditError>>()
    }

    async fn tokens(&self, canvas_id: &str) -> Result<Vec<TokenRow>, EditError> {
        let rows = self.rows(TOKENS_LIST, &[canvas_id]).await?;
        rows.iter().map(TokenRow::from_row).collect()
    }

    async fn token(&self, canvas_id: &str, name: &str) -> Result<Option<TokenRow>, EditError> {
        let rows = self.rows(TOKEN_ROW, &[canvas_id, name]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(TokenRow::from_row(row)?))
    }
}

struct CanvasRow {
    pages: Option<String>,
    guides: Option<String>,
    token_themes: Option<String>,
}

struct StackFrame {
    id: String,
    page_id: Option<String>,
    z: Option<f64>,
    created_at: i64,
    x: f64,
    width: f64,
}

impl StackFrame {
    fn page(&self, first: &str) -> String {
        self.page_id.clone().unwrap_or_else(|| first.to_owned())
    }
}

struct FrameRow {
    id: String,
    canvas_id: String,
    page_id: Option<String>,
    name: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    html: String,
    created_at: i64,
    updated_at: i64,
    updated_by: String,
    demo: Option<bool>,
    hidden: Option<bool>,
    locked: Option<bool>,
    z: Option<f64>,
    rotation: Option<f64>,
    approval: Option<String>,
    lint: Option<String>,
    checks: Option<String>,
}

impl FrameRow {
    fn from_row(row: &Row) -> Result<Self, EditError> {
        Ok(Self {
            id: column(row, "id")?,
            canvas_id: column(row, "canvas_id")?,
            page_id: opt_column(row, "page_id")?,
            name: column(row, "name")?,
            x: column(row, "x")?,
            y: column(row, "y")?,
            width: column(row, "width")?,
            height: column(row, "height")?,
            html: column(row, "html")?,
            created_at: column(row, "created_at")?,
            updated_at: column(row, "updated_at")?,
            updated_by: column(row, "updated_by")?,
            demo: opt_column(row, "demo")?,
            hidden: opt_column(row, "hidden")?,
            locked: opt_column(row, "locked")?,
            z: opt_column(row, "z")?,
            rotation: opt_column(row, "rotation")?,
            approval: opt_column(row, "approval")?,
            lint: opt_column(row, "lint")?,
            checks: opt_column(row, "checks")?,
        })
    }
}

struct TokenRow {
    canvas_id: String,
    name: String,
    token_type: String,
    value: String,
    themes: Option<Value>,
    description: Option<String>,
    order: f64,
    updated_at: i64,
    updated_by: String,
}

impl TokenRow {
    fn from_row(row: &Row) -> Result<Self, EditError> {
        let themes = opt_column::<String>(row, "themes")?
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
        Ok(Self {
            canvas_id: column(row, "canvas_id")?,
            name: column(row, "name")?,
            token_type: column(row, "type")?,
            value: column(row, "value")?,
            themes,
            description: opt_column(row, "description")?,
            order: column(row, "order")?,
            updated_at: column(row, "updated_at")?,
            updated_by: column(row, "updated_by")?,
        })
    }
}

pub(crate) fn frame_id_taken(error: &Failure) -> bool {
    error
        .downcast_ref::<tokio_postgres::Error>()
        .and_then(tokio_postgres::Error::as_db_error)
        .is_some_and(|error| {
            error.code() == &tokio_postgres::error::SqlState::UNIQUE_VIOLATION
                && error.constraint() == Some("frames_pkey")
        })
}

fn frame_steps(
    frame: &FrameRow,
    write_frame: &'static str,
) -> Result<Vec<(&'static str, Vec<Param>)>, EditError> {
    let mut steps = vec![(
        write_frame,
        vec![
            text(&frame.id),
            text(&frame.canvas_id),
            nullable_text(frame.page_id.clone()),
            text(&frame.name),
            double(frame.x),
            double(frame.y),
            double(frame.width),
            double(frame.height),
            text(&frame.html),
            bigint(frame.created_at),
            bigint(frame.updated_at),
            text(&frame.updated_by),
            nullable_bool(frame.demo),
            nullable_bool(frame.hidden),
            nullable_bool(frame.locked),
            nullable_double(frame.z),
            nullable_double(frame.rotation),
            raw_jsonb(frame.approval.as_deref()),
            raw_jsonb(frame.lint.as_deref()),
            raw_jsonb(frame.checks.as_deref()),
        ],
    )];
    steps.push((ASSET_CLEAR, vec![text(&frame.id)]));
    for asset in asset_ids(&frame.html) {
        steps.push((ASSET_INSERT, vec![text(&asset), text(&frame.id)]));
    }
    Ok(steps)
}

fn token_upsert(token: &TokenRow) -> (&'static str, Vec<Param>) {
    (
        TOKEN_UPSERT,
        vec![
            text(&token.canvas_id),
            text(&token.name),
            text(&token.token_type),
            text(&token.value),
            jsonb(token.themes.as_ref()),
            nullable_text(token.description.clone()),
            double(token.order),
            bigint(token.updated_at),
            text(&token.updated_by),
        ],
    )
}

pub(crate) fn asset_ids(html: &str) -> Vec<String> {
    let bytes = html.as_bytes();
    let mut ids = Vec::new();
    let mut at = 0;
    while at + 3 <= bytes.len() {
        if &bytes[at..at + 3] == b"/a/" {
            let start = at + 3;
            let mut end = start;
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
            {
                end += 1;
            }
            if end > start && end < bytes.len() && bytes[end] == b'.' {
                let mut ext = end + 1;
                while ext < bytes.len()
                    && (bytes[ext].is_ascii_lowercase() || bytes[ext].is_ascii_digit())
                {
                    ext += 1;
                }
                if ext > end + 1 {
                    let id = &html[start..end];
                    if !ids.iter().any(|existing| existing == id) {
                        ids.push(id.to_owned());
                    }
                    at = ext;
                    continue;
                }
            }
        }
        at += 1;
    }
    ids
}

fn pages_of(canvas: &str, raw: Option<&str>) -> Vec<String> {
    let fallback = format!("{canvas}:page1");
    let Some(raw) = raw else {
        return vec![fallback];
    };
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return vec![fallback];
    };
    let Some(items) = value.as_array() else {
        return vec![fallback];
    };
    if items.is_empty() {
        return vec![fallback];
    }
    items
        .iter()
        .filter_map(|page| page.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect()
}

fn page_values(canvas: &str, raw: Option<&str>) -> Vec<Value> {
    if let Some(raw) = raw
        && let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw)
        && !items.is_empty()
    {
        return items;
    }
    vec![serde_json::json!({
        "id": format!("{canvas}:page1"),
        "name": "Page 1"
    })]
}

fn guides_kept(raw: Option<&str>, pages: &HashSet<&str>) -> Option<Value> {
    let value: Value = serde_json::from_str(raw?).ok()?;
    let Value::Array(items) = value else {
        return None;
    };
    let kept: Vec<Value> = items
        .into_iter()
        .filter(|guide| {
            guide
                .get("pageId")
                .and_then(Value::as_str)
                .is_some_and(|page| pages.contains(page))
        })
        .collect();
    (!kept.is_empty()).then_some(Value::Array(kept))
}

fn json_truthy_keys(value: &Value) -> bool {
    match value {
        Value::Object(map) => !map.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::String(text) => !text.is_empty(),
        _ => false,
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn is_approved(approval: &Value) -> bool {
    let Some(object) = approval.as_object() else {
        return false;
    };
    let category = match object.get("category").and_then(Value::as_str) {
        Some(category) => category,
        None => match object.get("status").and_then(Value::as_str) {
            Some("ready_for_dev") => "approved",
            Some("needs_review") => "review",
            _ => "draft",
        },
    };
    matches!(category, "approved" | "done")
}

fn text(value: &str) -> Param {
    Param::Text(value.to_owned())
}

fn bigint(value: i64) -> Param {
    Param::Bigint(value)
}

fn double(value: f64) -> Param {
    Param::Double(value)
}

fn nullable_text(value: Option<String>) -> Param {
    Param::NullableText(value)
}

fn nullable_bool(value: Option<bool>) -> Param {
    Param::NullableBool(value)
}

fn nullable_double(value: Option<f64>) -> Param {
    Param::NullableDouble(value)
}

fn nullable_bigint(value: Option<i64>) -> Param {
    Param::NullableBigint(value)
}

fn jsonb(value: Option<&Value>) -> Param {
    nullable_text(value.filter(|value| !value.is_null()).map(Value::to_string))
}

fn raw_jsonb(raw: Option<&str>) -> Param {
    nullable_text(raw.filter(|raw| *raw != "null").map(str::to_owned))
}

fn column<T>(row: &Row, name: &str) -> Result<T, EditError>
where
    T: for<'a> tokio_postgres::types::FromSql<'a>,
{
    row.try_get(name)
        .map_err(|error| EditError::Database(error.into()))
}

fn opt_column<T>(row: &Row, name: &str) -> Result<Option<T>, EditError>
where
    T: for<'a> tokio_postgres::types::FromSql<'a>,
{
    row.try_get(name)
        .map_err(|error| EditError::Database(error.into()))
}

pub(crate) struct ParsedEdit(Edit);

pub(crate) enum EditTarget {
    Canvas(String),
    Frame(String),
    Comment(String),
}

pub(crate) enum ApplyError {
    Invalid(&'static str),
    NotFound,
}

pub(crate) type Step = (&'static str, Vec<Param>);

pub(crate) fn parse_edit(body: &[u8]) -> Result<ParsedEdit, ()> {
    serde_json::from_slice(body).map(ParsedEdit).map_err(|_| ())
}

pub(crate) fn edit_creates_frame(edit: &ParsedEdit) -> bool {
    matches!(edit.0, Edit::CreateFrame(_))
}

impl ParsedEdit {
    pub(crate) fn version_frame(&self) -> Option<&str> {
        match &self.0 {
            Edit::SaveFrameVersion(edit) => Some(&edit.version.frame_id),
            _ => None,
        }
    }

    pub(crate) fn saves_comment(&self) -> bool {
        matches!(self.0, Edit::SaveComment(_))
    }
}

pub(crate) fn edit_target(edit: &ParsedEdit) -> EditTarget {
    match &edit.0 {
        Edit::CreateFrame(edit) => EditTarget::Canvas(edit.canvas_id.clone()),
        Edit::UpdateFrame(edit) => EditTarget::Frame(edit.frame_id.clone()),
        Edit::DeleteFrame(edit) => EditTarget::Frame(edit.frame_id.clone()),
        Edit::SetPages(edit) => EditTarget::Canvas(edit.canvas_id.clone()),
        Edit::SetTokens(edit) => EditTarget::Canvas(edit.canvas_id.clone()),
        Edit::RenameToken(edit) => EditTarget::Canvas(edit.canvas_id.clone()),
        Edit::DeleteToken(edit) => EditTarget::Canvas(edit.canvas_id.clone()),
        Edit::SetTokenThemes(edit) => EditTarget::Canvas(edit.canvas_id.clone()),
        Edit::RenameTokenTheme(edit) => EditTarget::Canvas(edit.canvas_id.clone()),
        Edit::SaveFrameVersion(edit) => EditTarget::Canvas(edit.version.canvas_id.clone()),
        Edit::SaveComponent(edit) => EditTarget::Canvas(edit.canvas_id.clone()),
        Edit::DeleteComponent(edit) => EditTarget::Canvas(edit.canvas_id.clone()),
        Edit::SaveComment(edit) => EditTarget::Canvas(edit.comment.canvas_id.clone()),
        Edit::DeleteComment(edit) => EditTarget::Comment(edit.id.clone()),
    }
}

/// Applies one edit to a copy of the canvas state and returns the SQL steps
/// that commit it. Memory takes the copy only after those steps commit.
pub(crate) fn apply_on_state(
    state: &CanvasState,
    edit: &ParsedEdit,
) -> Result<(CanvasState, Vec<Step>), ApplyError> {
    let mut next = state.clone();
    let steps = match &edit.0 {
        Edit::CreateFrame(edit) => owner_create_frame(&mut next, edit)?,
        Edit::UpdateFrame(edit) => owner_update_frame(&mut next, edit)?,
        Edit::DeleteFrame(edit) => owner_delete_frame(&mut next, edit)?,
        Edit::SetPages(edit) => owner_set_pages(&mut next, edit)?,
        Edit::SetTokens(edit) => owner_set_tokens(&mut next, edit)?,
        Edit::RenameToken(edit) => owner_rename_token(&mut next, edit)?,
        Edit::DeleteToken(edit) => owner_delete_token(&mut next, edit)?,
        Edit::SetTokenThemes(edit) => owner_set_token_themes(&mut next, edit)?,
        Edit::RenameTokenTheme(edit) => owner_rename_token_theme(&mut next, edit)?,
        Edit::SaveFrameVersion(edit) => owner_save_frame_version(&mut next, edit)?,
        Edit::SaveComponent(edit) => owner_save_component(&mut next, edit)?,
        Edit::DeleteComponent(edit) => owner_delete_component(&mut next, edit)?,
        Edit::SaveComment(edit) => owner_save_comment(&mut next, edit)?,
        Edit::DeleteComment(edit) => owner_delete_comment(&mut next, edit)?,
    };
    Ok((next, steps))
}

fn owner_create_frame(next: &mut CanvasState, edit: &CreateFrame) -> Result<Vec<Step>, ApplyError> {
    if next.frames.iter().any(|frame| frame.id == edit.id) {
        return Err(ApplyError::Invalid("frame already exists"));
    }
    let first = next
        .pages
        .ids
        .first()
        .cloned()
        .ok_or(ApplyError::Invalid("canvas has no page"))?;
    let page_id = edit.input.page_id.clone().unwrap_or_else(|| first.clone());
    if !next.pages.ids.contains(&page_id) {
        return Err(ApplyError::Invalid("page not found"));
    }
    let on_page: Vec<&CanvasFrame> = next
        .frames
        .iter()
        .filter(|frame| frame.page(&first) == page_id)
        .collect();
    let (mut x, mut y) = (edit.input.x, edit.input.y);
    if x.is_none() || y.is_none() {
        let rightmost = on_page
            .iter()
            .fold(0.0_f64, |most, frame| most.max(frame.x + frame.width));
        x = Some(x.unwrap_or(if on_page.is_empty() {
            120.0
        } else {
            rightmost + 80.0
        }));
        y = Some(y.unwrap_or(120.0));
    }
    let front = on_page
        .iter()
        .map(|frame| frame.z.unwrap_or(frame.created_at as f64))
        .fold(None, |most: Option<f64>, value| {
            Some(most.map_or(value, |old| old.max(value)))
        })
        .map(|most| most + 1.0);
    let frame = CanvasFrame {
        id: edit.id.clone(),
        canvas_id: edit.canvas_id.clone(),
        page_id: Some(page_id),
        name: edit.input.name.clone(),
        x: x.unwrap_or(120.0),
        y: y.unwrap_or(120.0),
        width: edit.input.width.unwrap_or(640.0),
        height: edit.input.height.unwrap_or(480.0),
        html: edit.input.html.clone().unwrap_or_default(),
        created_at: edit.now,
        updated_at: edit.now,
        updated_by: edit.by.clone(),
        demo: edit.input.demo.filter(|value| *value),
        hidden: edit.input.hidden.filter(|value| *value),
        locked: edit.input.locked.filter(|value| *value),
        z: edit.input.z.or(front).or(Some(edit.now as f64)),
        rotation: edit
            .input
            .rotation
            .filter(|value| *value != 0.0 && !value.is_nan()),
        approval: JsValue::Null,
        lint: None,
        checks: None,
    };
    let mut steps = owner_frame_steps(&frame, FRAME_INSERT);
    steps.push((CANVAS_TOUCH, vec![text(&edit.canvas_id), bigint(edit.now)]));
    next.frames.push(frame);
    next.sort_frames();
    next.updated_at = edit.now;
    Ok(steps)
}

fn owner_update_frame(next: &mut CanvasState, edit: &UpdateFrame) -> Result<Vec<Step>, ApplyError> {
    let index = next
        .frames
        .iter()
        .position(|frame| frame.id == edit.frame_id)
        .ok_or(ApplyError::NotFound)?;
    let first = next
        .pages
        .ids
        .first()
        .cloned()
        .ok_or(ApplyError::Invalid("canvas has no page"))?;
    let mut frame = next.frames[index].clone();
    let patch = &edit.patch;
    let design_changed = !edit.annotation
        && ((patch
            .html
            .as_ref()
            .is_some_and(|value| *value != frame.html))
            || patch.width.is_some_and(|value| value != frame.width)
            || patch.height.is_some_and(|value| value != frame.height));
    let previous_approval = (frame.approval != JsValue::Null).then(|| frame.approval.clone());
    if let Some(page_id) = &patch.page_id {
        if !next.pages.ids.iter().any(|page| page == page_id) {
            return Err(ApplyError::Invalid("page not found"));
        }
        if frame.page_id.as_deref() != Some(page_id.as_str()) && patch.z.is_none() {
            let front = next
                .frames
                .iter()
                .filter(|other| other.id != frame.id && other.page(&first) == *page_id)
                .map(|other| other.z.unwrap_or(other.created_at as f64))
                .fold(None, |most: Option<f64>, value| {
                    Some(most.map_or(value, |old| old.max(value)))
                })
                .map(|most| most + 1.0);
            if let Some(front) = front {
                frame.z = Some(front);
            }
        }
        frame.page_id = Some(page_id.clone());
    }
    if let Some(name) = &patch.name {
        frame.name = name.clone();
    }
    if let Some(x) = patch.x {
        frame.x = x;
    }
    if let Some(y) = patch.y {
        frame.y = y;
    }
    if let Some(width) = patch.width {
        frame.width = width;
    }
    if let Some(height) = patch.height {
        frame.height = height;
    }
    if let Some(html) = &patch.html {
        frame.html = html.clone();
    }
    if let Some(hidden) = patch.hidden {
        frame.hidden = Some(hidden);
    }
    if let Some(locked) = patch.locked {
        frame.locked = Some(locked);
    }
    if let Some(z) = patch.z {
        frame.z = Some(z);
    }
    if let Some(rotation) = patch.rotation {
        frame.rotation = Some(rotation);
    }
    if let Some(approval) = &patch.approval {
        frame.approval = if approval.is_null() {
            JsValue::Null
        } else {
            JsValue::from_serde(approval).canonical()
        };
    }
    if design_changed
        && let Some(approval) = &previous_approval
        && is_approved_js(approval)
    {
        let mut fields: Vec<(String, JsValue)> = match approval {
            JsValue::Object(fields) => fields
                .iter()
                .filter(|(key, _)| key != "statusId")
                .cloned()
                .collect(),
            _ => Vec::new(),
        };
        upsert_field(&mut fields, "status", JsValue::from("needs_review"));
        upsert_field(&mut fields, "category", JsValue::from("review"));
        upsert_field(&mut fields, "reopened", JsValue::Bool(true));
        frame.approval = JsValue::Object(fields).canonical();
    }
    frame.updated_at = edit.now.max(frame.updated_at + 1);
    frame.updated_by = edit.by.clone();
    let mut steps = owner_frame_steps(&frame, FRAME_UPSERT);
    steps.push((
        CANVAS_TOUCH,
        vec![text(&frame.canvas_id), bigint(frame.updated_at)],
    ));
    next.updated_at = frame.updated_at;
    next.frames[index] = frame;
    next.sort_frames();
    Ok(steps)
}

fn owner_delete_frame(next: &mut CanvasState, edit: &DeleteFrame) -> Result<Vec<Step>, ApplyError> {
    let index = next
        .frames
        .iter()
        .position(|frame| frame.id == edit.frame_id)
        .ok_or(ApplyError::NotFound)?;
    let frame = next.frames.remove(index);
    let mut steps = vec![
        (ASSET_CLEAR, vec![text(&frame.id)]),
        (FRAME_DELETE, vec![text(&frame.id)]),
    ];
    if !edit.keep_history {
        steps.push((VERSIONS_FRAME_DELETE, vec![text(&frame.id)]));
        next.remove_versions_for_frame(&frame.id);
    }
    steps.push((CANVAS_TOUCH, vec![text(&frame.canvas_id), bigint(edit.now)]));
    next.updated_at = edit.now;
    Ok(steps)
}

fn owner_set_pages(next: &mut CanvasState, edit: &SetPages) -> Result<Vec<Step>, ApplyError> {
    if edit.pages.is_empty() {
        return Err(ApplyError::Invalid("pages must not be empty"));
    }
    let max_pages = if next.library.is_some() { 1000 } else { 100 };
    if edit.pages.len() > max_pages {
        return Err(ApplyError::Invalid("too many pages"));
    }
    let current = next
        .pages
        .value
        .as_array()
        .map(<[JsValue]>::to_vec)
        .unwrap_or_default();
    let first = current
        .first()
        .and_then(|page| page.get("id"))
        .and_then(JsValue::as_str)
        .unwrap_or_default()
        .to_owned();
    let mut seen: HashSet<&str> = HashSet::with_capacity(edit.pages.len());
    let mut merged = Vec::with_capacity(edit.pages.len());
    for page in &edit.pages {
        let Value::Object(source) = page else {
            return Err(ApplyError::Invalid("pages must be objects"));
        };
        let page_id = source
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty() && id.encode_utf16().count() <= 100)
            .ok_or(ApplyError::Invalid("invalid page id"))?;
        let name_ok = source
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|name| !name.trim().is_empty() && name.encode_utf16().count() <= 100);
        if !name_ok {
            return Err(ApplyError::Invalid("invalid page name"));
        }
        if !seen.insert(page_id) {
            return Err(ApplyError::Invalid("duplicate page id"));
        }
        let mut next_page = JsValue::from_serde(&Value::Object(source.clone())).canonical();
        if let JsValue::Object(fields) = &mut next_page {
            fields.retain(|(key, _)| key != "startFrameId" && key != "background");
        }
        let id = next_page
            .get("id")
            .and_then(JsValue::as_str)
            .unwrap_or_default()
            .to_owned();
        if let Some(kept) = current
            .iter()
            .find(|old| old.get("id").and_then(JsValue::as_str) == Some(id.as_str()))
        {
            let mut fields = match next_page {
                JsValue::Object(fields) => fields,
                _ => Vec::new(),
            };
            if let Some(value) = kept.get("startFrameId").filter(|value| value.truthy()) {
                upsert_field(&mut fields, "startFrameId", value.clone());
            }
            if let Some(value) = kept.get("background").filter(|value| value.truthy()) {
                upsert_field(&mut fields, "background", value.clone());
            }
            next_page = JsValue::Object(fields);
        }
        merged.push(next_page.canonical());
    }
    if next
        .frames
        .iter()
        .any(|frame| !seen.contains(frame.page(&first).as_str()))
    {
        return Err(ApplyError::Invalid(
            "move frames before deleting their page",
        ));
    }
    let ids: Vec<String> = merged
        .iter()
        .filter_map(|page| page.get("id").and_then(JsValue::as_str).map(str::to_owned))
        .collect();
    let guides = {
        let present: HashSet<&str> = ids.iter().map(String::as_str).collect();
        guides_kept_js(next.guides.as_ref(), &present)
    };
    let merged_value = JsValue::Array(merged);
    let mut steps = Vec::new();
    if !first.is_empty() {
        steps.push((FRAMES_FIRST_PAGE, vec![text(&edit.canvas_id), text(&first)]));
    }
    steps.push((
        CANVAS_PAGES,
        vec![
            text(&edit.canvas_id),
            jsonb_js(Some(&merged_value)),
            jsonb_js(guides.as_ref()),
            bigint(edit.now),
        ],
    ));
    if !first.is_empty() {
        for frame in &mut next.frames {
            if frame.page_id.is_none() {
                frame.page_id = Some(first.clone());
            }
        }
    }
    next.pages = Pages {
        value: merged_value,
        ids,
    };
    next.guides = guides;
    next.updated_at = edit.now;
    Ok(steps)
}

fn owner_set_tokens(next: &mut CanvasState, edit: &SetTokens) -> Result<Vec<Step>, ApplyError> {
    let mut rows = next.tokens.clone();
    let mut steps = Vec::new();
    for input in &edit.inputs {
        let themes = input
            .themes
            .as_ref()
            .map(js_canonical)
            .filter(JsValue::has_keys);
        if let Some(token) = rows.iter_mut().find(|token| token.name == input.name) {
            token.token_type = input.token_type.clone();
            token.value = input.value.clone();
            token.themes = themes;
            token.description = input.description.clone().filter(|text| !text.is_empty());
            if let Some(order) = input.order {
                token.order = order;
            }
            token.updated_at = edit.now;
            token.updated_by = edit.by.clone();
            steps.push(owner_token_upsert(&edit.canvas_id, token));
        } else {
            let last = rows.iter().map(|token| token.order).fold(0.0_f64, f64::max);
            let token = CanvasToken {
                name: input.name.clone(),
                token_type: input.token_type.clone(),
                value: input.value.clone(),
                themes,
                description: input.description.clone().filter(|text| !text.is_empty()),
                order: input.order.unwrap_or(last + 1.0),
                updated_at: edit.now,
                updated_by: edit.by.clone(),
            };
            steps.push(owner_token_upsert(&edit.canvas_id, &token));
            rows.push(token);
        }
    }
    steps.push((CANVAS_TOUCH, vec![text(&edit.canvas_id), bigint(edit.now)]));
    next.tokens = rows;
    next.sort_tokens();
    next.updated_at = edit.now;
    Ok(steps)
}

fn owner_rename_token(next: &mut CanvasState, edit: &RenameToken) -> Result<Vec<Step>, ApplyError> {
    let token = next
        .tokens
        .iter()
        .find(|token| token.name == edit.name)
        .cloned()
        .ok_or(ApplyError::NotFound)?;
    let renamed = CanvasToken {
        name: edit.new_name.clone(),
        updated_at: edit.now,
        updated_by: edit.by.clone(),
        ..token
    };
    let steps = vec![
        (TOKEN_DELETE, vec![text(&edit.canvas_id), text(&edit.name)]),
        owner_token_upsert(&edit.canvas_id, &renamed),
        (CANVAS_TOUCH, vec![text(&edit.canvas_id), bigint(edit.now)]),
    ];
    next.tokens
        .retain(|token| token.name != edit.name && token.name != edit.new_name);
    next.tokens.push(renamed);
    next.sort_tokens();
    next.updated_at = edit.now;
    Ok(steps)
}

fn owner_delete_token(next: &mut CanvasState, edit: &DeleteToken) -> Result<Vec<Step>, ApplyError> {
    if !next.tokens.iter().any(|token| token.name == edit.name) {
        return Err(ApplyError::NotFound);
    }
    let steps = vec![
        (TOKEN_DELETE, vec![text(&edit.canvas_id), text(&edit.name)]),
        (CANVAS_TOUCH, vec![text(&edit.canvas_id), bigint(edit.now)]),
    ];
    next.tokens.retain(|token| token.name != edit.name);
    next.updated_at = edit.now;
    Ok(steps)
}

fn owner_set_token_themes(
    next: &mut CanvasState,
    edit: &SetTokenThemes,
) -> Result<Vec<Step>, ApplyError> {
    let mut steps = Vec::new();
    for token in &mut next.tokens {
        let Some(JsValue::Object(fields)) = &token.themes else {
            continue;
        };
        let kept: Vec<(String, JsValue)> = fields
            .iter()
            .filter(|(key, _)| edit.themes.contains(key))
            .cloned()
            .collect();
        if kept.len() == fields.len() {
            continue;
        }
        token.themes = (!kept.is_empty()).then_some(JsValue::Object(kept));
        token.updated_at = edit.now;
        token.updated_by = edit.by.clone();
        steps.push(owner_token_upsert(&edit.canvas_id, token));
    }
    let themes = (!edit.themes.is_empty())
        .then(|| JsValue::Array(edit.themes.iter().cloned().map(JsValue::from).collect()));
    steps.push((
        CANVAS_THEMES,
        vec![
            text(&edit.canvas_id),
            jsonb_js(themes.as_ref()),
            bigint(edit.now),
        ],
    ));
    next.token_themes = themes;
    next.updated_at = edit.now;
    Ok(steps)
}

fn owner_rename_token_theme(
    next: &mut CanvasState,
    edit: &RenameTokenTheme,
) -> Result<Vec<Step>, ApplyError> {
    let current = theme_list(next.token_themes.as_ref());
    if !current.contains(&edit.from) {
        return Ok(Vec::new());
    }
    let renamed: Vec<String> = current
        .iter()
        .map(|theme| {
            if *theme == edit.from {
                edit.to.clone()
            } else {
                theme.clone()
            }
        })
        .collect();
    let mut steps = Vec::new();
    for token in &mut next.tokens {
        let Some(JsValue::Object(fields)) = &token.themes else {
            continue;
        };
        let moved = fields
            .iter()
            .find(|(key, _)| key == &edit.from)
            .map(|(_, value)| value.clone());
        let Some(moved) = moved else {
            continue;
        };
        let mut next_fields: Vec<(String, JsValue)> = fields
            .iter()
            .filter(|(key, _)| key != &edit.from)
            .cloned()
            .collect();
        upsert_field(&mut next_fields, &edit.to, moved);
        token.themes = Some(JsValue::Object(next_fields).canonical());
        token.updated_at = edit.now;
        token.updated_by = edit.by.clone();
        steps.push(owner_token_upsert(&edit.canvas_id, token));
    }
    let themes = JsValue::Array(renamed.into_iter().map(JsValue::from).collect());
    steps.push((
        CANVAS_THEMES,
        vec![
            text(&edit.canvas_id),
            jsonb_js(Some(&themes)),
            bigint(edit.now),
        ],
    ));
    next.token_themes = Some(themes);
    next.updated_at = edit.now;
    Ok(steps)
}

fn owner_save_frame_version(
    next: &mut CanvasState,
    edit: &SaveFrameVersion,
) -> Result<Vec<Step>, ApplyError> {
    let version = &edit.version;
    if let Some(latest) = next.latest_versions.get(&version.frame_id)
        && !edit.always
        && latest.html == version.html
        && latest.width == version.width
        && latest.height == version.height
        && latest.run_id == version.run_id
    {
        return Ok(Vec::new());
    }
    let mut steps = vec![(
        VERSION_INSERT,
        vec![
            text(&version.id),
            text(&version.frame_id),
            text(&version.canvas_id),
            text(&version.html),
            double(version.width),
            double(version.height),
            bigint(version.saved_at),
            text(&version.saved_by),
            nullable_text(version.saved_by_kind.clone()),
            nullable_text(version.run_id.clone()),
        ],
    )];
    let mut histories: Vec<(String, i64)> = next
        .versions
        .iter()
        .filter(|row| row.frame_id == version.frame_id)
        .map(|row| (row.id.clone(), row.saved_at))
        .collect();
    if !histories.iter().any(|(id, _)| *id == version.id) {
        histories.push((version.id.clone(), version.saved_at));
    }
    histories.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let excess: Vec<String> = histories.into_iter().skip(50).map(|(id, _)| id).collect();
    let pending = next.pending_versions.get(&version.frame_id);
    let mut deleted = Vec::new();
    for id in excess {
        if pending.is_some_and(|kept| kept.contains(&id)) {
            continue;
        }
        steps.push((VERSION_DELETE, vec![text(&id)]));
        deleted.push(id);
    }
    let inserted = !next.versions.iter().any(|row| row.id == version.id);
    if inserted {
        next.versions.push(VersionRow {
            id: version.id.clone(),
            frame_id: version.frame_id.clone(),
            canvas_id: version.canvas_id.clone(),
            saved_at: version.saved_at,
            saved_by: version.saved_by.clone(),
            saved_by_kind: version.saved_by_kind.clone(),
            run_id: version.run_id.clone(),
        });
        let replace_latest = match next.latest_versions.get(&version.frame_id) {
            None => true,
            Some(latest) => {
                version.saved_at > latest.saved_at
                    || (version.saved_at == latest.saved_at && version.id < latest.id)
            }
        };
        if replace_latest {
            next.latest_versions.insert(
                version.frame_id.clone(),
                LatestVersion {
                    id: version.id.clone(),
                    saved_at: version.saved_at,
                    html: version.html.clone(),
                    width: version.width,
                    height: version.height,
                    run_id: version.run_id.clone(),
                },
            );
        }
    }
    for id in &deleted {
        next.versions.retain(|row| &row.id != id);
        next.latest_versions.retain(|_, latest| &latest.id != id);
    }
    next.versions.sort_by(|a, b| {
        a.frame_id
            .cmp(&b.frame_id)
            .then_with(|| b.saved_at.cmp(&a.saved_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(steps)
}

fn owner_save_component(
    next: &mut CanvasState,
    edit: &SaveComponent,
) -> Result<Vec<Step>, ApplyError> {
    let component = &edit.component;
    let existing_created = next
        .components
        .iter()
        .find(|stored| stored.id == component.id)
        .map(|stored| stored.created_at);
    let stored = CanvasComponent {
        id: component.id.clone(),
        name: component.name.clone(),
        description: component.description.clone(),
        template: component.template.clone(),
        css: component.css.clone(),
        raw_css: component.raw_css.clone(),
        head: js_canonical(&component.head),
        props: js_canonical(&component.props),
        slots: js_canonical(&component.slots),
        rev: component.rev,
        main_frame_id: component.main_frame_id.clone(),
        code: component
            .code
            .as_ref()
            .filter(|value| !value.is_null())
            .map(js_canonical),
        source: component
            .source
            .as_ref()
            .filter(|value| !value.is_null())
            .map(js_canonical),
        history: js_canonical(&component.history),
        created_at: existing_created.unwrap_or(component.created_at),
        updated_at: component.updated_at,
        updated_by: component.updated_by.clone(),
    };
    let steps = vec![(
        COMPONENT_UPSERT,
        vec![
            text(&edit.canvas_id),
            text(&component.id),
            text(&component.name),
            text(&component.description),
            text(&component.template),
            text(&component.css),
            text(&component.raw_css),
            jsonb(Some(&component.head)),
            jsonb(Some(&component.props)),
            jsonb(Some(&component.slots)),
            Param::Integer(component.rev),
            nullable_text(component.main_frame_id.clone()),
            jsonb(component.code.as_ref()),
            jsonb(component.source.as_ref()),
            jsonb(Some(&component.history)),
            bigint(component.created_at),
            bigint(component.updated_at),
            text(&component.updated_by),
        ],
    )];
    next.components.retain(|stored| stored.id != component.id);
    next.components.push(stored);
    next.components
        .sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    Ok(steps)
}

fn owner_delete_component(
    next: &mut CanvasState,
    edit: &DeleteComponent,
) -> Result<Vec<Step>, ApplyError> {
    let steps = vec![(
        COMPONENT_DELETE,
        vec![text(&edit.canvas_id), text(&edit.id)],
    )];
    next.components.retain(|component| component.id != edit.id);
    Ok(steps)
}

fn owner_save_comment(next: &mut CanvasState, edit: &SaveComment) -> Result<Vec<Step>, ApplyError> {
    let input = &edit.comment;
    let element_origin = input
        .element_origin
        .as_ref()
        .filter(|value| !value.is_null())
        .map(js_canonical);
    let ink = input
        .ink
        .as_ref()
        .filter(|value| !value.is_null())
        .map(js_canonical);
    let targets = input
        .targets
        .as_ref()
        .filter(|value| !value.is_null())
        .map(js_canonical);
    let refs = input
        .refs
        .as_ref()
        .filter(|value| !value.is_null())
        .map(js_canonical);
    let steps = vec![(
        COMMENT_UPSERT,
        vec![
            text(&input.id),
            text(&input.canvas_id),
            nullable_text(input.frame_id.clone()),
            nullable_text(input.element_id.clone()),
            jsonb(input.element_origin.as_ref()),
            nullable_text(None),
            text(&input.snippet),
            nullable_text(input.page_id.clone()),
            nullable_double(input.x),
            nullable_double(input.y),
            text(&input.from),
            nullable_text(input.from_user_id.clone()),
            text(&input.text),
            bigint(input.at),
            Param::Bool(input.for_agent.unwrap_or(false)),
            nullable_text(input.target_agent.clone()),
            nullable_text(input.claimed_by.clone()),
            nullable_bigint(input.claimed_at),
            nullable_bigint(input.failed_at),
            nullable_text(input.failure_reason.clone()),
            nullable_text(input.resolved_by.clone()),
            nullable_bigint(input.resolved_at),
            nullable_text(input.parent_id.clone()),
            nullable_double(input.time_start),
            nullable_double(input.time_end),
            jsonb(input.ink.as_ref()),
            nullable_text(input.intent.clone()),
            jsonb(input.targets.as_ref()),
            jsonb(input.refs.as_ref()),
            nullable_text(input.review_id.clone()),
        ],
    )];
    if let Some(existing) = next.comments.iter_mut().find(|row| row.id == input.id) {
        existing.frame_id = input.frame_id.clone();
        existing.element_id = input.element_id.clone();
        existing.element_origin = element_origin;
        existing.selector = None;
        existing.snippet = input.snippet.clone();
        existing.page_id = input.page_id.clone();
        existing.x = input.x;
        existing.y = input.y;
        existing.for_agent = input.for_agent.unwrap_or(false);
        existing.claimed_by = input.claimed_by.clone();
        existing.claimed_at = input.claimed_at;
        existing.failed_at = input.failed_at;
        existing.failure_reason = input.failure_reason.clone();
        existing.resolved_by = input.resolved_by.clone();
        existing.resolved_at = input.resolved_at;
        existing.time_start = input.time_start;
        existing.time_end = input.time_end;
        existing.text = input.text.clone();
        existing.ink = ink;
        existing.intent = input.intent.clone();
        existing.targets = targets;
        existing.refs = refs;
        existing.review_id = input.review_id.clone();
    } else {
        next.comments.push(CanvasComment {
            id: input.id.clone(),
            canvas_id: input.canvas_id.clone(),
            frame_id: input.frame_id.clone(),
            element_id: input.element_id.clone(),
            element_origin,
            selector: None,
            snippet: input.snippet.clone(),
            page_id: input.page_id.clone(),
            x: input.x,
            y: input.y,
            from_name: input.from.clone(),
            from_user_id: input.from_user_id.clone(),
            text: input.text.clone(),
            at: input.at,
            for_agent: input.for_agent.unwrap_or(false),
            target_agent: input.target_agent.clone(),
            claimed_by: input.claimed_by.clone(),
            claimed_at: input.claimed_at,
            failed_at: input.failed_at,
            failure_reason: input.failure_reason.clone(),
            resolved_by: input.resolved_by.clone(),
            resolved_at: input.resolved_at,
            parent_id: input.parent_id.clone(),
            time_start: input.time_start,
            time_end: input.time_end,
            ink,
            intent: input.intent.clone(),
            targets,
            refs,
            review_id: input.review_id.clone(),
        });
        next.comments
            .sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.id.cmp(&b.id)));
    }
    Ok(steps)
}

fn owner_delete_comment(
    next: &mut CanvasState,
    edit: &DeleteComment,
) -> Result<Vec<Step>, ApplyError> {
    let steps = vec![(COMMENT_DELETE, vec![text(&edit.id)])];
    next.comments.retain(|comment| comment.id != edit.id);
    Ok(steps)
}

/// Applies one frame update to the canvas state in place. The owner drops the
/// state if the write from the returned steps fails, so a failed commit is
/// never kept; the steps include the canvas stamp, so they are never empty.
pub(crate) fn apply_frame_update(
    state: &mut CanvasState,
    bursts: &mut HashMap<String, Burst>,
    frame_id: &str,
    body: &Value,
    actor: &RouteActor,
    now: i64,
    burst_idle_ms: i64,
) -> Result<UpdatedRoute, RouteFailure> {
    apply_route_update(state, bursts, frame_id, body, actor, now, burst_idle_ms)
}

/// Applies one public frame route request to a copy of the canvas state. The
/// steps commit it; moving the copy into memory and telling the room happen
/// only after the commit.
pub(crate) fn apply_frame_route(
    state: &CanvasState,
    bursts: &HashMap<String, Burst>,
    op: &FrameRouteOp,
    now: i64,
    burst_idle_ms: i64,
) -> Result<RouteApplied, RouteFailure> {
    let mut next = state.clone();
    let mut next_bursts = bursts.clone();
    let (steps, body, messages, filed_version) = match op {
        FrameRouteOp::Create { body, actor } => {
            let (steps, body, messages) =
                apply_route_create(&mut next, &mut next_bursts, body, actor, now)?;
            (steps, body, messages, None)
        }
        FrameRouteOp::UpdateFrame {
            frame_id,
            body,
            actor,
            ..
        } => apply_route_update(
            &mut next,
            &mut next_bursts,
            frame_id,
            body,
            actor,
            now,
            burst_idle_ms,
        )?,
        FrameRouteOp::Delete {
            frame_id, actor, ..
        } => {
            let (steps, body, messages) =
                apply_route_delete(&mut next, &mut next_bursts, frame_id, actor, now)?;
            (steps, body, messages, None)
        }
        FrameRouteOp::Stack { writes, actor } => {
            let (steps, body, messages) = apply_route_stack(&mut next, writes, actor, now)?;
            (steps, body, messages, None)
        }
        FrameRouteOp::Lint {
            frame_id,
            lint,
            actor,
        } => {
            let (steps, body, messages) = apply_route_lint(&mut next, frame_id, lint, actor, now)?;
            (steps, body, messages, None)
        }
        FrameRouteOp::Restore {
            frame_id,
            version,
            actor,
        } => {
            let (steps, body, messages) = apply_route_restore(
                &mut next,
                &mut next_bursts,
                frame_id,
                version,
                actor,
                now,
                burst_idle_ms,
            )?;
            (steps, body, messages, None)
        }
        FrameRouteOp::Approval {
            frame_id,
            statuses,
            target,
            user_id,
            user_name,
            actor,
        } => {
            let (steps, body, messages) = apply_route_approval(
                &mut next, frame_id, statuses, target, user_id, user_name, actor, now,
            )?;
            (steps, body, messages, None)
        }
        FrameRouteOp::ApprovalRequest { .. } | FrameRouteOp::RestoreRequest { .. } => {
            return Err(RouteFailure::Random);
        }
    };
    Ok(RouteApplied {
        state: next,
        bursts: next_bursts,
        steps,
        body,
        messages,
        filed_version,
    })
}

fn frame_index(state: &CanvasState, frame_id: &str) -> Result<usize, RouteFailure> {
    state
        .frames
        .iter()
        .position(|frame| frame.id == frame_id)
        .ok_or(RouteFailure::FrameNotFound)
}

pub(crate) fn body_map(body: &Value) -> serde_json::Map<String, Value> {
    body.as_object().cloned().unwrap_or_default()
}

pub(crate) fn finite_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64().filter(|value| value.is_finite()),
        _ => None,
    }
}

fn js_number(value: f64) -> String {
    JsValue::Number(value).to_json()
}

pub(crate) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub(crate) fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(value) => value.to_string(),
        Value::Number(number) => number.as_f64().map_or_else(|| "NaN".to_owned(), js_number),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

fn route_name(value: Option<&Value>) -> String {
    match value {
        Some(value) if js_truthy(value) => js_string(value),
        _ => "Frame".to_owned(),
    }
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn normalize_rotation(deg: f64) -> Option<f64> {
    if !deg.is_finite() {
        return None;
    }
    let wrapped = (((deg % 360.0) + 540.0) % 360.0) - 180.0;
    let mut rounded = js_round(wrapped * 100.0) / 100.0;
    if rounded == -180.0 {
        rounded = 180.0;
    }
    (rounded != 0.0).then_some(rounded)
}

fn shared_span(left: &str, right: &str) -> usize {
    let a: Vec<u16> = left.encode_utf16().collect();
    let b: Vec<u16> = right.encode_utf16().collect();
    let mut prefix = 0;
    let limit = a.len().min(b.len());
    while prefix < limit && a[prefix] == b[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    let room = limit - prefix;
    while suffix < room && a[a.len() - 1 - suffix] == b[b.len() - 1 - suffix] {
        suffix += 1;
    }
    prefix + suffix
}

fn base36(mut value: u32) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return "0".to_owned();
    }
    let mut out = Vec::new();
    while value > 0 {
        out.push(DIGITS[(value % 36) as usize]);
        value /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

fn lint_doc_key(frame: &CanvasFrame) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for unit in frame.html.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!(
        "{}.{}@{}x{}",
        base36(hash),
        js_len(&frame.html),
        js_number(js_round(frame.width)),
        js_number(js_round(frame.height))
    )
}

fn created_frame_json(frame: &CanvasFrame) -> JsValue {
    let mut fields = vec![
        ("id", JsValue::from(frame.id.clone())),
        ("canvasId", JsValue::from(frame.canvas_id.clone())),
        ("name", JsValue::from(frame.name.clone())),
        ("x", JsValue::from(frame.x)),
        ("y", JsValue::from(frame.y)),
        ("width", JsValue::from(frame.width)),
        ("height", JsValue::from(frame.height)),
        ("html", JsValue::from(frame.html.clone())),
        ("createdAt", JsValue::from(frame.created_at)),
        ("updatedAt", JsValue::from(frame.updated_at)),
        ("updatedBy", JsValue::from(frame.updated_by.clone())),
    ];
    // `pageId` sits before `name` in the object `store.createFrame` builds.
    fields.insert(
        2,
        (
            "pageId",
            JsValue::from(frame.page_id.clone().unwrap_or_default()),
        ),
    );
    if let Some(z) = frame.z {
        fields.push(("z", JsValue::from(z)));
    }
    if let Some(demo) = frame.demo {
        fields.push(("demo", JsValue::Bool(demo)));
    }
    if let Some(hidden) = frame.hidden {
        fields.push(("hidden", JsValue::Bool(hidden)));
    }
    if let Some(locked) = frame.locked {
        fields.push(("locked", JsValue::Bool(locked)));
    }
    if let Some(rotation) = frame.rotation {
        fields.push(("rotation", JsValue::from(rotation)));
    }
    JsValue::object(fields)
}

pub(crate) fn message_frame(kind: &str, frame: JsValue, actor: &RouteActor) -> String {
    JsValue::object(vec![
        ("type", JsValue::from(kind)),
        ("frame", frame),
        ("actor", actor.message_json()),
    ])
    .to_json()
}

fn reopen_approval(approval: &JsValue) -> JsValue {
    let mut fields: Vec<(String, JsValue)> = match approval {
        JsValue::Object(fields) => fields
            .iter()
            .filter(|(key, _)| key != "statusId")
            .cloned()
            .collect(),
        _ => Vec::new(),
    };
    upsert_field(&mut fields, "status", JsValue::from("needs_review"));
    upsert_field(&mut fields, "category", JsValue::from("review"));
    upsert_field(&mut fields, "reopened", JsValue::Bool(true));
    JsValue::Object(fields).canonical()
}

fn apply_route_create(
    next: &mut CanvasState,
    bursts: &mut HashMap<String, Burst>,
    body: &Value,
    actor: &RouteActor,
    now: i64,
) -> Result<(Vec<Step>, String, Vec<String>), RouteFailure> {
    let map = body_map(body);
    let first = next
        .pages
        .ids
        .first()
        .cloned()
        .ok_or(RouteFailure::Invalid("canvas has no page"))?;
    let page_id = if let Some(value) = map.get("pageId") {
        match value {
            Value::String(id) if next.pages.ids.iter().any(|page| page == id) => id.clone(),
            _ => return Err(RouteFailure::Invalid("page not found")),
        }
    } else {
        first.clone()
    };
    let on_page: Vec<&CanvasFrame> = next
        .frames
        .iter()
        .filter(|frame| frame.page(&first) == page_id)
        .collect();
    let mut x = map.get("x").and_then(finite_number);
    let mut y = map.get("y").and_then(finite_number);
    if x.is_none() || y.is_none() {
        let rightmost = on_page
            .iter()
            .fold(0.0_f64, |most, frame| most.max(frame.x + frame.width));
        x = Some(x.unwrap_or(if on_page.is_empty() {
            120.0
        } else {
            rightmost + 80.0
        }));
        y = Some(y.unwrap_or(120.0));
    }
    let front = on_page
        .iter()
        .map(|frame| frame.z.unwrap_or(frame.created_at as f64))
        .fold(None, |most: Option<f64>, value| {
            Some(most.map_or(value, |old| old.max(value)))
        })
        .map(|most| most + 1.0);
    let z = map
        .get("z")
        .and_then(finite_number)
        .or(front)
        .unwrap_or(now as f64);
    let rotation = map
        .get("rotation")
        .and_then(finite_number)
        .and_then(normalize_rotation);
    let id = loop {
        let id = random_id::<10>().map_err(|_| RouteFailure::Random)?;
        if !next.frames.iter().any(|frame| frame.id == id) {
            break id;
        }
    };
    let frame = CanvasFrame {
        id: id.clone(),
        canvas_id: next.id.clone(),
        page_id: Some(page_id),
        name: route_name(map.get("name")),
        x: x.unwrap_or(120.0),
        y: y.unwrap_or(120.0),
        width: map.get("width").and_then(finite_number).unwrap_or(640.0),
        height: map.get("height").and_then(finite_number).unwrap_or(480.0),
        html: match map.get("html") {
            Some(Value::String(html)) => html.clone(),
            _ => String::new(),
        },
        created_at: now,
        updated_at: now,
        updated_by: actor.name.clone(),
        demo: None,
        hidden: (map.get("hidden") == Some(&Value::Bool(true))).then_some(true),
        locked: (map.get("locked") == Some(&Value::Bool(true))).then_some(true),
        z: Some(z),
        rotation,
        approval: JsValue::Null,
        lint: None,
        checks: None,
    };
    let mut steps = owner_frame_steps(&frame, FRAME_INSERT);
    steps.push((CANVAS_TOUCH, vec![text(&next.id), bigint(now)]));
    next.frames.push(frame.clone());
    next.sort_frames();
    next.updated_at = now;
    bursts.insert(
        id,
        Burst {
            actor_name: actor.name.clone(),
            actor_kind: actor.kind,
            actor_run_id: actor.run_id.clone(),
            last_at: now,
        },
    );
    let body = created_frame_json(&frame);
    let message = message_frame("frame:created", created_frame_json(&frame), actor);
    Ok((steps, body.to_json(), vec![message]))
}

fn route_patch(body: &Value, pages: &[String]) -> Result<RoutePatch, RouteFailure> {
    let map = body_map(body);
    let page_id = if let Some(value) = map.get("pageId") {
        match value {
            Value::String(id) if pages.iter().any(|page| page == id) => Some(id.clone()),
            _ => return Err(RouteFailure::Invalid("page not found")),
        }
    } else {
        None
    };
    let z = if let Some(value) = map.get("z") {
        Some(finite_number(value).ok_or(RouteFailure::Invalid("z must be a finite number"))?)
    } else {
        None
    };
    let rotation = if let Some(value) = map.get("rotation") {
        match value {
            Value::Null => Some(None),
            Value::Number(number) => {
                let deg = number.as_f64().filter(|value| value.is_finite()).ok_or(
                    RouteFailure::Invalid("rotation must be a finite number of degrees"),
                )?;
                Some(normalize_rotation(deg))
            }
            _ => {
                return Err(RouteFailure::Invalid(
                    "rotation must be a finite number of degrees",
                ));
            }
        }
    } else {
        None
    };
    Ok(RoutePatch {
        name: map.get("name").and_then(Value::as_str).map(str::to_owned),
        page_id,
        x: map.get("x").and_then(finite_number),
        y: map.get("y").and_then(finite_number),
        width: map.get("width").and_then(finite_number),
        height: map.get("height").and_then(finite_number),
        html: map.get("html").and_then(Value::as_str).map(str::to_owned),
        hidden: map.get("hidden").map(|value| value == &Value::Bool(true)),
        locked: map.get("locked").map(js_truthy),
        z,
        rotation,
    })
}

fn burst_joins(
    tweak: bool,
    open: Option<&Burst>,
    actor: &RouteActor,
    now: i64,
    burst_idle_ms: i64,
) -> bool {
    tweak
        && open.is_some_and(|burst| {
            burst.actor_name == actor.name
                && burst.actor_kind == actor.kind
                && burst.actor_run_id == actor.run_id
                && now - burst.last_at < burst_idle_ms
        })
}

#[allow(
    clippy::too_many_arguments,
    reason = "one route's edit and its burst rule"
)]
fn note_html_change(
    next: &mut CanvasState,
    bursts: &mut HashMap<String, Burst>,
    prior: &RoutePrior,
    actor: &RouteActor,
    tweak: bool,
    written_updated_at: i64,
    now: i64,
    burst_idle_ms: i64,
    steps: &mut Vec<Step>,
) -> Result<Option<String>, RouteFailure> {
    let open = bursts.get(&prior.id).cloned();
    let now = now.max(written_updated_at);
    let joins = burst_joins(tweak, open.as_ref(), actor, now, burst_idle_ms);
    // A run's first write files even a blank frame: its review puts that version back.
    let run_begins = actor.run_id.is_some()
        && open
            .as_ref()
            .is_none_or(|burst| burst.actor_run_id != actor.run_id);
    let filed = if joins || (prior.html.is_empty() && !run_begins) {
        None
    } else {
        let id = random_id::<10>().map_err(|_| RouteFailure::Random)?;
        let saved_at = open
            .as_ref()
            .map_or(prior.updated_at, |burst| burst.last_at);
        let saved_by = open.as_ref().map_or_else(
            || prior.updated_by.clone(),
            |burst| burst.actor_name.clone(),
        );
        let saved_by_kind = open.as_ref().map(|burst| burst.actor_kind.to_owned());
        let version = SaveFrameVersion {
            version: VersionInput {
                id: id.clone(),
                frame_id: prior.id.clone(),
                canvas_id: prior.canvas_id.clone(),
                html: prior.html.clone(),
                width: prior.width,
                height: prior.height,
                saved_at,
                saved_by,
                saved_by_kind,
                run_id: actor.run_id.clone(),
            },
            always: false,
        };
        let more = owner_save_frame_version(next, &version).map_err(|_| RouteFailure::Random)?;
        steps.extend(more);
        Some(id)
    };
    bursts.insert(
        prior.id.clone(),
        Burst {
            actor_name: actor.name.clone(),
            actor_kind: actor.kind,
            actor_run_id: actor.run_id.clone(),
            last_at: now,
        },
    );
    Ok(filed)
}

fn resize_takes_over(burst: Option<&Burst>, actor: &RouteActor) -> bool {
    burst.is_some_and(|burst| burst.actor_run_id != actor.run_id)
}

type UpdatedRoute = (Vec<Step>, String, Vec<String>, Option<String>);

#[allow(
    clippy::too_many_arguments,
    reason = "one route's edit and its burst rule"
)]
fn apply_route_update(
    next: &mut CanvasState,
    bursts: &mut HashMap<String, Burst>,
    frame_id: &str,
    body: &Value,
    actor: &RouteActor,
    now: i64,
    burst_idle_ms: i64,
) -> Result<UpdatedRoute, RouteFailure> {
    let index = frame_index(next, frame_id)?;
    let patch = route_patch(body, &next.pages.ids)?;
    let before = next.frames[index].clone();
    let first = next.pages.ids.first().cloned().unwrap_or_default();
    let prior = RoutePrior::of(&before);
    let mut frame = before.clone();
    if let Some(page_id) = &patch.page_id {
        if frame.page_id.as_deref() != Some(page_id.as_str()) && patch.z.is_none() {
            let front = next
                .frames
                .iter()
                .filter(|other| other.id != frame.id && other.page(&first) == *page_id)
                .map(|other| other.z.unwrap_or(other.created_at as f64))
                .fold(None, |most: Option<f64>, value| {
                    Some(most.map_or(value, |old| old.max(value)))
                })
                .map(|most| most + 1.0);
            if let Some(front) = front {
                frame.z = Some(front);
            }
        }
        frame.page_id = Some(page_id.clone());
    }
    if let Some(name) = &patch.name {
        frame.name = name.clone();
    }
    if let Some(x) = patch.x {
        frame.x = x;
    }
    if let Some(y) = patch.y {
        frame.y = y;
    }
    if let Some(width) = patch.width {
        frame.width = width;
    }
    if let Some(height) = patch.height {
        frame.height = height;
    }
    if let Some(html) = &patch.html {
        frame.html = html.clone();
    }
    if let Some(hidden) = patch.hidden {
        frame.hidden = Some(hidden);
    }
    if let Some(locked) = patch.locked {
        frame.locked = Some(locked);
    }
    if let Some(z) = patch.z {
        frame.z = Some(z);
    }
    if let Some(rotation) = patch.rotation {
        frame.rotation = rotation;
    }
    let design_changed = patch
        .html
        .as_ref()
        .is_some_and(|value| *value != before.html)
        || patch.width.is_some_and(|value| value != before.width)
        || patch.height.is_some_and(|value| value != before.height);
    if design_changed && is_approved_approval(&before.approval) {
        frame.approval = reopen_approval(&before.approval);
    }
    let updated_at = now.max(before.updated_at + 1);
    frame.updated_at = updated_at;
    frame.updated_by = actor.name.clone();
    let html_changed = patch
        .html
        .as_ref()
        .is_some_and(|value| *value != before.html);
    let resized = before.width != frame.width || before.height != frame.height;
    let mut steps = if html_changed {
        owner_frame_steps(&frame, FRAME_UPSERT)
    } else {
        vec![owner_frame_meta(&frame)]
    };
    steps.push((
        CANVAS_TOUCH,
        vec![text(&frame.canvas_id), bigint(updated_at)],
    ));
    next.frames[index] = frame.clone();
    next.sort_frames();
    next.updated_at = updated_at;
    let mut filed = None;
    if html_changed {
        let next_html = patch.html.as_deref().unwrap_or("");
        let shared = shared_span(&before.html, next_html) as f64;
        let small =
            shared >= js_len(next_html) as f64 * 0.5 && shared >= js_len(&before.html) as f64 * 0.5;
        filed = note_html_change(
            next,
            bursts,
            &prior,
            actor,
            small,
            updated_at,
            now,
            burst_idle_ms,
            &mut steps,
        )?;
    } else if resized && resize_takes_over(bursts.get(frame_id), actor) {
        filed = note_html_change(
            next,
            bursts,
            &prior,
            actor,
            false,
            updated_at,
            now,
            burst_idle_ms,
            &mut steps,
        )?;
    }
    let body = frame_json(&frame, None, "").to_json();
    let message = message_frame("frame:updated", frame_json(&frame, None, ""), actor);
    Ok((steps, body, vec![message], filed))
}

fn apply_route_delete(
    next: &mut CanvasState,
    bursts: &mut HashMap<String, Burst>,
    frame_id: &str,
    actor: &RouteActor,
    now: i64,
) -> Result<(Vec<Step>, String, Vec<String>), RouteFailure> {
    let index = frame_index(next, frame_id)?;
    let frame = next.frames.remove(index);
    let steps = vec![
        (ASSET_CLEAR, vec![text(&frame.id)]),
        (FRAME_DELETE, vec![text(&frame.id)]),
        (VERSIONS_FRAME_DELETE, vec![text(&frame.id)]),
        (CANVAS_TOUCH, vec![text(&frame.canvas_id), bigint(now)]),
    ];
    next.remove_versions_for_frame(&frame.id);
    next.updated_at = now;
    bursts.remove(frame_id);
    let body = JsValue::object(vec![("ok", JsValue::Bool(true))]).to_json();
    let message = JsValue::object(vec![
        ("type", JsValue::from("frame:deleted")),
        ("frameId", JsValue::from(frame.id)),
        ("actor", actor.message_json()),
    ])
    .to_json();
    Ok((steps, body, vec![message]))
}

fn apply_route_stack(
    next: &mut CanvasState,
    writes: &[(String, f64)],
    actor: &RouteActor,
    now: i64,
) -> Result<(Vec<Step>, String, Vec<String>), RouteFailure> {
    if writes
        .iter()
        .any(|(id, _)| !next.frames.iter().any(|frame| &frame.id == id))
    {
        return Err(RouteFailure::FrameNotFound);
    }
    let mut last_updated = next.updated_at;
    for (id, z) in writes {
        let index = frame_index(next, id)?;
        let frame = &mut next.frames[index];
        frame.z = Some(*z);
        frame.updated_at = now.max(frame.updated_at + 1);
        frame.updated_by = actor.name.clone();
        last_updated = frame.updated_at;
    }
    next.sort_frames();
    next.updated_at = last_updated;
    let mut steps = Vec::new();
    let mut seen = HashSet::new();
    for (id, _) in writes {
        if !seen.insert(id.clone()) {
            continue;
        }
        let frame = next
            .frames
            .iter()
            .find(|frame| &frame.id == id)
            .ok_or(RouteFailure::FrameNotFound)?;
        steps.extend(owner_frame_steps(frame, FRAME_UPSERT));
    }
    steps.push((CANVAS_TOUCH, vec![text(&next.id), bigint(last_updated)]));
    let mut frames_json = Vec::with_capacity(writes.len());
    let mut messages = Vec::with_capacity(writes.len());
    for (id, _) in writes {
        let frame = next
            .frames
            .iter()
            .find(|frame| &frame.id == id)
            .ok_or(RouteFailure::FrameNotFound)?;
        let json = frame_json(frame, None, "");
        messages.push(message_frame("frame:updated", json.clone(), actor));
        frames_json.push(json);
    }
    Ok((steps, JsValue::Array(frames_json).to_json(), messages))
}

fn apply_route_lint(
    next: &mut CanvasState,
    frame_id: &str,
    lint: &JsValue,
    actor: &RouteActor,
    now: i64,
) -> Result<(Vec<Step>, String, Vec<String>), RouteFailure> {
    let index = frame_index(next, frame_id)?;
    let frame = &next.frames[index];
    if let Some(doc) = lint.get("doc").and_then(JsValue::as_str)
        && doc != lint_doc_key(frame)
    {
        return Err(RouteFailure::Conflict(
            "the frame changed since this verdict was scored",
        ));
    }
    let mut fields = match lint {
        JsValue::Object(fields) => fields.clone(),
        _ => Vec::new(),
    };
    let now_f = now as f64;
    if let Some((_, value)) = fields.iter_mut().find(|(key, _)| key == "checkedAt") {
        let raw = match value {
            JsValue::Number(number) => *number,
            _ => now_f,
        };
        *value = JsValue::Number(raw.min(now_f));
    } else {
        fields.push(("checkedAt".to_owned(), JsValue::Number(now_f)));
    }
    let lint_message = JsValue::Object(fields);
    let mut frame = next.frames[index].clone();
    frame.lint = Some(lint_message.canonical());
    next.frames[index] = frame.clone();
    let steps = owner_frame_steps(&frame, FRAME_UPSERT);
    let body = JsValue::object(vec![("ok", JsValue::Bool(true))]).to_json();
    let message = JsValue::object(vec![
        ("type", JsValue::from("frame:lint")),
        ("frameId", JsValue::from(frame.id)),
        ("lint", lint_message),
        ("actor", actor.message_json()),
    ])
    .to_json();
    Ok((steps, body, vec![message]))
}

fn apply_route_restore(
    next: &mut CanvasState,
    bursts: &mut HashMap<String, Burst>,
    frame_id: &str,
    version: &FrameVersionData,
    actor: &RouteActor,
    now: i64,
    burst_idle_ms: i64,
) -> Result<(Vec<Step>, String, Vec<String>), RouteFailure> {
    let index = frame_index(next, frame_id)?;
    let before = next.frames[index].clone();
    let replaced = JsValue::object(vec![
        ("html", JsValue::from(before.html.clone())),
        ("width", JsValue::from(before.width)),
        ("height", JsValue::from(before.height)),
    ]);
    if before.html == version.html
        && before.width == version.width
        && before.height == version.height
    {
        let body = JsValue::object(vec![
            ("frame", frame_json(&before, None, "")),
            ("replaced", replaced),
        ])
        .to_json();
        return Ok((Vec::new(), body, Vec::new()));
    }
    let prior = RoutePrior::of(&before);
    let mut frame = before.clone();
    frame.html = version.html.clone();
    frame.width = version.width;
    frame.height = version.height;
    if is_approved_approval(&before.approval) {
        frame.approval = reopen_approval(&before.approval);
    }
    let updated_at = now.max(before.updated_at + 1);
    frame.updated_at = updated_at;
    frame.updated_by = actor.name.clone();
    let mut steps = owner_frame_steps(&frame, FRAME_UPSERT);
    steps.push((
        CANVAS_TOUCH,
        vec![text(&frame.canvas_id), bigint(updated_at)],
    ));
    next.frames[index] = frame.clone();
    next.updated_at = updated_at;
    let replaced_version = note_html_change(
        next,
        bursts,
        &prior,
        actor,
        false,
        updated_at,
        now,
        burst_idle_ms,
        &mut steps,
    )?;
    let mut fields = vec![
        ("frame", frame_json(&frame, None, "")),
        ("replaced", replaced),
    ];
    if let Some(id) = replaced_version {
        fields.push(("replacedVersionId", JsValue::from(id)));
    }
    let body = JsValue::object(fields).to_json();
    let message = message_frame("frame:updated", frame_json(&frame, None, ""), actor);
    Ok((steps, body, vec![message]))
}

#[allow(
    clippy::too_many_arguments,
    reason = "one route's edit and its status rule"
)]
fn apply_route_approval(
    next: &mut CanvasState,
    frame_id: &str,
    statuses: &[Status],
    target: &Status,
    user_id: &str,
    user_name: &str,
    actor: &RouteActor,
    now: i64,
) -> Result<(Vec<Step>, String, Vec<String>), RouteFailure> {
    let index = frame_index(next, frame_id)?;
    let before = next.frames[index].clone();
    let before_status = canvas_state::frame_status_of(&before.approval, statuses);
    if before_status.0 == target.0 && !canvas_state::is_reopened_approval(&before.approval) {
        let body = frame_json(&before, None, "").to_json();
        return Ok((Vec::new(), body, Vec::new()));
    }
    let mut frame = before.clone();
    let at = now.max(before.updated_at + 1);
    frame.approval = if clears_status(target, statuses) {
        JsValue::Null
    } else {
        status_record_json(target, user_name, user_id, at, before.updated_at).canonical()
    };
    frame.updated_at = at;
    frame.updated_by = actor.name.clone();
    let mut steps = owner_frame_steps(&frame, FRAME_UPSERT);
    steps.push((CANVAS_TOUCH, vec![text(&frame.canvas_id), bigint(at)]));
    next.frames[index] = frame.clone();
    next.updated_at = at;
    let body = frame_json(&frame, None, "").to_json();
    let message = message_frame("frame:updated", frame_json(&frame, None, ""), actor);
    Ok((steps, body, vec![message]))
}

/// The frame upsert (with its asset references) an owner route writes after
/// changing a frame's HTML in place, as a stamp of `data-doop-id` does.
pub(crate) fn frame_updated_steps(frame: &CanvasFrame) -> Vec<Step> {
    owner_frame_steps(frame, FRAME_UPSERT)
}

pub(crate) fn canvas_touch(canvas: &str, at: i64) -> Step {
    (CANVAS_TOUCH, vec![text(canvas), bigint(at)])
}

/// A frame update whose HTML did not change keeps its asset references.
fn owner_frame_meta(frame: &CanvasFrame) -> Step {
    (
        FRAME_META,
        vec![
            text(&frame.id),
            text(&frame.canvas_id),
            nullable_text(frame.page_id.clone()),
            text(&frame.name),
            double(frame.x),
            double(frame.y),
            double(frame.width),
            double(frame.height),
            bigint(frame.updated_at),
            text(&frame.updated_by),
            nullable_bool(frame.demo),
            nullable_bool(frame.hidden),
            nullable_bool(frame.locked),
            nullable_double(frame.z),
            nullable_double(frame.rotation),
            jsonb_js(Some(&frame.approval)),
            jsonb_js(frame.lint.as_ref()),
            jsonb_js(frame.checks.as_ref()),
        ],
    )
}

pub(crate) fn owner_frame_steps(frame: &CanvasFrame, write_frame: &'static str) -> Vec<Step> {
    let mut steps = vec![(
        write_frame,
        vec![
            text(&frame.id),
            text(&frame.canvas_id),
            nullable_text(frame.page_id.clone()),
            text(&frame.name),
            double(frame.x),
            double(frame.y),
            double(frame.width),
            double(frame.height),
            text(&frame.html),
            bigint(frame.created_at),
            bigint(frame.updated_at),
            text(&frame.updated_by),
            nullable_bool(frame.demo),
            nullable_bool(frame.hidden),
            nullable_bool(frame.locked),
            nullable_double(frame.z),
            nullable_double(frame.rotation),
            jsonb_js(Some(&frame.approval)),
            jsonb_js(frame.lint.as_ref()),
            jsonb_js(frame.checks.as_ref()),
        ],
    )];
    steps.push((ASSET_CLEAR, vec![text(&frame.id)]));
    for asset in asset_ids(&frame.html) {
        steps.push((ASSET_INSERT, vec![text(&asset), text(&frame.id)]));
    }
    steps
}

pub(crate) fn owner_token_upsert(canvas_id: &str, token: &CanvasToken) -> Step {
    (
        TOKEN_UPSERT,
        vec![
            text(canvas_id),
            text(&token.name),
            text(&token.token_type),
            text(&token.value),
            jsonb_js(token.themes.as_ref()),
            nullable_text(token.description.clone()),
            double(token.order),
            bigint(token.updated_at),
            text(&token.updated_by),
        ],
    )
}

pub(crate) fn js_canonical(value: &Value) -> JsValue {
    JsValue::from_serde(value).canonical()
}

pub(crate) fn jsonb_js(value: Option<&JsValue>) -> Param {
    nullable_text(
        value
            .filter(|value| **value != JsValue::Null)
            .map(JsValue::to_json),
    )
}

pub(crate) fn upsert_field(fields: &mut Vec<(String, JsValue)>, key: &str, value: JsValue) {
    if let Some((_, existing)) = fields.iter_mut().find(|(name, _)| name == key) {
        *existing = value;
    } else {
        fields.push((key.to_owned(), value));
    }
}

fn guides_kept_js(raw: Option<&JsValue>, pages: &HashSet<&str>) -> Option<JsValue> {
    let JsValue::Array(items) = raw? else {
        return None;
    };
    let kept: Vec<JsValue> = items
        .iter()
        .filter(|guide| {
            guide
                .get("pageId")
                .and_then(JsValue::as_str)
                .is_some_and(|page| pages.contains(page))
        })
        .cloned()
        .collect();
    (!kept.is_empty()).then_some(JsValue::Array(kept))
}

pub(crate) fn theme_list(value: Option<&JsValue>) -> Vec<String> {
    let Some(JsValue::Array(items)) = value else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let JsValue::String(theme) = item else {
            return Vec::new();
        };
        out.push(theme.clone());
    }
    out
}

pub(crate) fn is_approved_js(approval: &JsValue) -> bool {
    if approval.as_object().is_none() {
        return false;
    }
    let category = match approval.get("category").and_then(JsValue::as_str) {
        Some(category) => category,
        None => match approval.get("status").and_then(JsValue::as_str) {
            Some("ready_for_dev") => "approved",
            Some("needs_review") => "review",
            _ => "draft",
        },
    };
    matches!(category, "approved" | "done")
}

async fn said(status: StatusCode, message: &'static str) -> Response {
    match Json::of(&Said { error: message }).await {
        Ok(json) => json.answer_status(&HeaderMap::new(), status).await,
        Err(_) => status.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_burst_lasts_two_minutes_for_the_same_actor() {
        let actor = RouteActor {
            name: "Vera".to_owned(),
            kind: "user",
            run_id: None,
            client_id: None,
        };
        let other = RouteActor {
            name: "Ann".to_owned(),
            ..actor.clone()
        };
        let idle = 2 * 60_000;
        let open = Burst {
            actor_name: "Vera".to_owned(),
            actor_kind: "user",
            actor_run_id: None,
            last_at: 1_000_000,
        };
        assert!(burst_joins(true, Some(&open), &actor, 1_119_999, idle));
        assert!(!burst_joins(true, Some(&open), &actor, 1_120_000, idle));
        assert!(!burst_joins(true, Some(&open), &other, 1_000_001, idle));
        assert!(!burst_joins(false, Some(&open), &actor, 1_000_001, idle));
        assert!(!burst_joins(true, None, &actor, 1_000_001, idle));
        assert_eq!(crate::canvas_owner::BURST_IDLE_MS, idle);
    }

    fn edits() -> CanvasEdits {
        let database = Database::new("postgres://u@127.0.0.1:1/db", None)
            .map(Arc::new)
            .expect("database");
        CanvasEdits::new(database, PathBuf::from("versions"))
    }

    fn kept(edits: &CanvasEdits) -> usize {
        edits
            .turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len()
    }

    #[test]
    fn idle_canvas_turns_are_released() {
        let edits = edits();
        for n in 0..1000usize {
            let canvas = format!("canvas-{n}");
            let turn = edits.turn(&canvas);
            assert_eq!(kept(&edits), 1);
            edits.release(&canvas, &turn);
            assert_eq!(kept(&edits), 0);
        }
    }

    #[test]
    fn a_canvas_turn_stays_while_another_edit_holds_it() {
        let edits = edits();
        let first = edits.turn("canvas");
        let second = edits.turn("canvas");
        assert!(Arc::ptr_eq(&first, &second));
        edits.release("canvas", &first);
        assert_eq!(kept(&edits), 1);
        drop(first);
        edits.release("canvas", &second);
        assert_eq!(kept(&edits), 0);
    }

    #[tokio::test]
    async fn a_dropped_request_leaves_its_turn() {
        // A database that accepts and never answers; the caller then hangs up.
        let deaf = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = deaf.local_addr().expect("address").port();
        let database = Database::new(&format!("postgres://u@127.0.0.1:{port}/db"), None)
            .map(Arc::new)
            .expect("database");
        let edits = CanvasEdits::new(database, PathBuf::from("versions"));
        for n in 0..5 {
            let body = format!(r#"{{"op":"delete_component","canvasId":"c{n}","id":"x"}}"#);
            let wait = std::time::Duration::from_millis(50);
            let gave_up = tokio::time::timeout(wait, edits.edit(body.as_bytes())).await;
            assert!(gave_up.is_err());
        }
        assert_eq!(kept(&edits), 0);
    }
}
