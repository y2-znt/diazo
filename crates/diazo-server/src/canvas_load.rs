//! A canvas read straight from Postgres, byte for byte as Node's `persist.hydrate`
//! and `sendCanvas` write it (DIA-59-2). Read only, on one repeatable-read
//! snapshot, behind a local test setting.

use std::{
    collections::{HashMap, HashSet},
    error::Error,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use tokio::time::timeout;
use tokio_postgres::Row;

use crate::{
    access::{Access, On},
    canvas_route::{Asked, asked},
    database::Database,
    jsjson::{JsValue, JsonbError},
    json::Json,
    preferences::secret_matches,
};

type Failure = Box<dyn Error + Send + Sync>;

/// The whole load a request is answered by Rust for: session and role,
/// the read-only snapshot, assembly, encoding and the role re-check. Past it
/// Node answers (or the internal comments route says 503).
const TIMEOUT: Duration = Duration::from_secs(5);

const CANVAS: &str = include_str!("../queries/canvas_load_canvas.sql");
const FRAMES: &str = include_str!("../queries/canvas_load_frames.sql");
const FRAME_HTML: &str = include_str!("../queries/canvas_load_frame_html.sql");
const MEMBERS: &str = include_str!("../queries/canvas_load_members.sql");
const REFERENCES: &str = include_str!("../queries/canvas_load_references.sql");
const COMPONENTS: &str = include_str!("../queries/canvas_load_components.sql");
const GUIDELINES: &str = include_str!("../queries/canvas_load_guidelines.sql");
const SKILLS: &str = include_str!("../queries/canvas_load_skills.sql");
const COMPOSITIONS: &str = include_str!("../queries/canvas_load_compositions.sql");
const TOKENS: &str = include_str!("../queries/canvas_load_tokens.sql");
const REVIEWS: &str = include_str!("../queries/canvas_load_reviews.sql");
const COMMENTS: &str = include_str!("../queries/canvas_load_comments.sql");
const LIBRARY: &str = include_str!("../queries/canvas_load_library.sql");
const LIBRARY_COUNTS: &str = include_str!("../queries/canvas_load_library_counts.sql");
const FRAME_VERSIONS: &str = include_str!("../queries/frame_versions_list.sql");

const LOG_CAP: usize = 100;

const COMMUNITY_CATEGORIES: [&str; 6] = [
    "website",
    "app",
    "dashboard",
    "mobile",
    "marketing",
    "other",
];
const FRAME_STATUS_CATEGORIES: [&str; 4] = ["draft", "review", "approved", "done"];
const DEFAULT_FRAME_STATUSES: [(&str, &str, &str, &str); 5] = [
    ("draft", "Draft", "#9298a2", "draft"),
    ("changes", "Changes requested", "#e5322d", "draft"),
    ("review", "Ready for review", "#d97706", "review"),
    ("approved", "Approved", "#16a34a", "approved"),
    ("done", "Implemented", "#1f5fff", "done"),
];

pub struct CanvasLoad {
    database: Arc<Database>,
    access: Access,
    versions: PathBuf,
}

#[derive(Default)]
struct Repairs {
    legacy: bool,
    interrupted: bool,
    orphan: bool,
    shape: bool,
    text: bool,
}

impl Repairs {
    fn any(&self) -> bool {
        self.legacy || self.interrupted || self.orphan || self.shape || self.text
    }

    fn codes(&self) -> Vec<&'static str> {
        let mut codes = Vec::new();
        if self.legacy {
            codes.push("legacy-comment-anchors");
        }
        if self.interrupted {
            codes.push("interrupted-comment");
        }
        if self.orphan {
            codes.push("orphan-frame");
        }
        if self.shape {
            codes.push("unsupported-shape");
        }
        if self.text {
            codes.push("unsupported-text");
        }
        codes
    }
}

#[derive(Serialize)]
struct Said {
    error: &'static str,
}

enum ReadOutcome {
    Answer { json: Json, status: StatusCode },
    Refused(Repairs),
    NotOurs,
}

impl CanvasLoad {
    pub fn new(database: Arc<Database>, access: Access, versions: PathBuf) -> Self {
        Self {
            database,
            access,
            versions,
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
            Asked::Canvas { id, page } => self.answer_canvas(id, page, headers).await,
            Asked::FrameVersions { frame } => self.answer_versions(frame, headers).await,
            Asked::Guideline { .. } | Asked::FrameVersion { .. } => None,
        }
    }

    async fn answer_canvas(
        &self,
        id: &str,
        page: Option<&str>,
        headers: &HeaderMap,
    ) -> Option<Response> {
        in_time(async {
            let role = self.access.role(headers, On::Canvas(id)).await?;
            let (json, status) = match self.read_canvas(id, page, role).await {
                ReadOutcome::NotOurs => return None,
                ReadOutcome::Refused(repairs) => {
                    (refusal_json(&repairs).ok()?, StatusCode::CONFLICT)
                }
                ReadOutcome::Answer { json, status } => (json, status),
            };
            let response = json.answer_status(headers, status).await;
            let now = self.access.role(headers, On::Canvas(id)).await?;
            (now == role).then_some(response)
        })
        .await
    }

    async fn answer_versions(&self, frame: &str, headers: &HeaderMap) -> Option<Response> {
        in_time(async {
            let role = self.access.role(headers, On::Frame(frame)).await?;
            let json = match self.read_versions(frame).await {
                Ok(Some(json)) => json,
                Ok(None) => return None,
                Err(error) => {
                    eprintln!("canvas versions left to node: {error}");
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
        let statements: [(&str, &[&str]); 2] = [(REVIEWS, &[canvas]), (COMMENTS, &[canvas])];
        let rows = match self.database.owned_snapshot(&statements).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("canvas comments failed: {error}");
                return unavailable(headers).await;
            }
        };
        let mut repairs = Repairs::default();
        let comments = match comments_of(&rows[0], &rows[1], &mut repairs) {
            Ok(comments) => comments,
            Err(error) => {
                eprintln!("canvas comments failed: {error}");
                return unavailable(headers).await;
            }
        };
        if repairs.any() {
            return match refusal_json(&repairs) {
                Ok(json) => json.answer_status(headers, StatusCode::CONFLICT).await,
                Err(_) => unavailable(headers).await,
            };
        }
        let text = JsValue::Array(comments).to_json();
        match Json::from_text(text) {
            Ok(json) => json.answer(headers).await,
            Err(_) => unavailable(headers).await,
        }
    }

    async fn read_canvas(&self, id: &str, page: Option<&str>, role: &'static str) -> ReadOutcome {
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
        match build_canvas(&rows, page, role).await {
            Ok(outcome) => outcome,
            Err(error) => {
                eprintln!("canvas load left to node: {error}");
                ReadOutcome::NotOurs
            }
        }
    }

    async fn read_versions(&self, frame: &str) -> Result<Option<Json>, Failure> {
        let rows = self
            .database
            .owned_snapshot(&[(FRAME_VERSIONS, &[frame])])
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

fn refusal_json(repairs: &Repairs) -> Result<Json, Failure> {
    let codes = repairs.codes().into_iter().map(JsValue::from).collect();
    let value = JsValue::object(vec![
        (
            "error",
            JsValue::from("canvas needs repair before Rust can load it"),
        ),
        ("repairs", JsValue::Array(codes)),
    ]);
    Json::from_text(value.to_json())
}

async fn build_canvas(
    rows: &[Vec<Row>],
    page: Option<&str>,
    role: &'static str,
) -> Result<ReadOutcome, Failure> {
    let Some(canvas) = rows[0].first() else {
        return Ok(ReadOutcome::NotOurs);
    };
    let mut repairs = Repairs::default();

    let id = text(canvas, "id")?;
    let name = text(canvas, "name")?;
    let raw_pages = opt_text(canvas, "pages")?;
    let pages = pages_of(&id, raw_pages, &mut repairs);
    let guides = optional_jsonb(canvas, "guides", &mut repairs)?;
    let token_themes = optional_jsonb(canvas, "token_themes", &mut repairs)?;
    let owner_id = opt_text(canvas, "owner_id")?;
    let link_access = opt_text(canvas, "link_access")?;
    let published_at = opt_column::<i64>(canvas, "published_at")?;
    let description = opt_text(canvas, "description")?;
    let category = opt_text(canvas, "category")?;
    let copy_count = column::<i32>(canvas, "copy_count")?;
    let workspace_id = opt_text(canvas, "workspace_id")?;
    let thumbnail_frame_id = opt_text(canvas, "thumbnail_frame_id")?;
    let created_at = column::<i64>(canvas, "created_at")?;
    let updated_at = column::<i64>(canvas, "updated_at")?;
    let raw_statuses = opt_text(canvas, "workspace_frame_statuses")?;
    let frame_statuses = statuses_of(raw_statuses, &mut repairs);

    let mut frames = Vec::with_capacity(rows[1].len());
    for row in &rows[1] {
        frames.push(FrameRow {
            id: text(row, "id")?,
            canvas_id: text(row, "canvas_id")?,
            page_id: opt_text(row, "page_id")?,
            name: text(row, "name")?,
            x: column::<f64>(row, "x")?,
            y: column::<f64>(row, "y")?,
            width: column::<f64>(row, "width")?,
            height: column::<f64>(row, "height")?,
            created_at: column::<i64>(row, "created_at")?,
            updated_at: column::<i64>(row, "updated_at")?,
            updated_by: text(row, "updated_by")?,
            demo: opt_column::<bool>(row, "demo")?,
            hidden: opt_column::<bool>(row, "hidden")?,
            locked: opt_column::<bool>(row, "locked")?,
            z: opt_column::<f64>(row, "z")?,
            rotation: opt_column::<f64>(row, "rotation")?,
            approval: opt_text(row, "approval")?,
            lint: opt_text(row, "lint")?,
            checks: opt_text(row, "checks")?,
        });
    }
    for frame in &frames {
        if frame
            .page_id
            .as_deref()
            .is_none_or(|page| !pages.ids.iter().any(|id| id == page))
        {
            repairs.orphan = true;
        }
    }
    if frames
        .iter()
        .any(|frame| frame.z.is_some_and(|z| !z.is_finite()))
    {
        repairs.shape = true;
    } else {
        frames.sort_by(compare_stack);
    }

    let mut html = HashMap::with_capacity(rows[2].len());
    for row in &rows[2] {
        html.insert(text(row, "id")?, text(row, "html")?);
    }

    let members: Vec<String> = rows[3]
        .iter()
        .map(|row| text(row, "user_id"))
        .collect::<Result<_, _>>()?;

    let mut references = Vec::with_capacity(rows[4].len());
    for row in &rows[4] {
        references.push(JsValue::object(vec![
            ("id", JsValue::from(text(row, "id")?)),
            ("frameId", JsValue::from(text(row, "frame_id")?)),
            ("title", JsValue::from(text(row, "title")?)),
            ("html", JsValue::from(text(row, "html")?)),
            ("width", JsValue::from(column::<f64>(row, "width")?)),
            ("height", JsValue::from(column::<f64>(row, "height")?)),
            ("pinnedBy", JsValue::from(text(row, "pinned_by")?)),
            ("pinnedAt", JsValue::from(column::<i64>(row, "pinned_at")?)),
        ]));
    }

    let mut components = Vec::with_capacity(rows[5].len());
    for row in &rows[5] {
        let head = parse_jsonb(Some(&text(row, "head")?), &mut repairs);
        let props = parse_jsonb(Some(&text(row, "props")?), &mut repairs);
        let slots = parse_jsonb(Some(&text(row, "slots")?), &mut repairs);
        let history = parse_jsonb(Some(&text(row, "history")?), &mut repairs);
        let main_frame = opt_text(row, "main_frame_id")?;
        let code = optional_jsonb(row, "code", &mut repairs)?;
        let source = optional_jsonb(row, "source", &mut repairs)?;
        let mut fields = vec![
            ("id", JsValue::from(text(row, "id")?)),
            ("name", JsValue::from(text(row, "name")?)),
            ("description", JsValue::from(text(row, "description")?)),
            ("template", JsValue::from(text(row, "template")?)),
            ("css", JsValue::from(text(row, "css")?)),
            ("rawCss", JsValue::from(text(row, "raw_css")?)),
            ("head", head),
            ("props", props),
            ("slots", slots),
            ("rev", JsValue::from(column::<i32>(row, "rev")?)),
            (
                "mainFrameId",
                main_frame.map(JsValue::from).unwrap_or(JsValue::Null),
            ),
            ("history", history),
            (
                "createdAt",
                JsValue::from(column::<i64>(row, "created_at")?),
            ),
            (
                "updatedAt",
                JsValue::from(column::<i64>(row, "updated_at")?),
            ),
            ("updatedBy", JsValue::from(text(row, "updated_by")?)),
        ];
        if let Some(code) = code.filter(JsValue::truthy) {
            fields.push(("code", code));
        }
        if let Some(source) = source.filter(JsValue::truthy) {
            fields.push(("source", source));
        }
        components.push(JsValue::object(fields));
    }

    let mut guidelines = Vec::with_capacity(rows[6].len());
    for row in &rows[6] {
        let title = opt_text(row, "title")?;
        let x = opt_column::<f64>(row, "x")?;
        let y = opt_column::<f64>(row, "y")?;
        let mut fields = vec![
            ("name", JsValue::from(text(row, "name")?)),
            ("markdown", JsValue::from(text(row, "markdown")?)),
        ];
        if let Some(title) = title {
            fields.push(("title", JsValue::from(title)));
        }
        fields.push((
            "updatedAt",
            JsValue::from(column::<i64>(row, "updated_at")?),
        ));
        fields.push(("updatedBy", JsValue::from(text(row, "updated_by")?)));
        if let Some(x) = x {
            fields.push(("x", JsValue::from(x)));
        }
        if let Some(y) = y {
            fields.push(("y", JsValue::from(y)));
        }
        guidelines.push(JsValue::object(fields));
    }

    let mut skills = Vec::with_capacity(rows[7].len());
    for row in &rows[7] {
        skills.push(JsValue::object(vec![
            ("name", JsValue::from(text(row, "name")?)),
            ("description", JsValue::from(text(row, "description")?)),
            ("markdown", JsValue::from(text(row, "markdown")?)),
            (
                "updatedAt",
                JsValue::from(column::<i64>(row, "updated_at")?),
            ),
            ("updatedBy", JsValue::from(text(row, "updated_by")?)),
        ]));
    }

    let mut compositions = Vec::with_capacity(rows[8].len());
    for row in &rows[8] {
        let poster_time = opt_column::<f64>(row, "poster_time")?;
        let tracks = parse_jsonb(Some(&text(row, "tracks")?), &mut repairs);
        let direction = optional_jsonb(row, "direction", &mut repairs)?;
        let motion_blur = optional_jsonb(row, "motion_blur", &mut repairs)?;
        let mut fields = vec![
            ("id", JsValue::from(text(row, "id")?)),
            ("canvasId", JsValue::from(text(row, "canvas_id")?)),
            ("pageId", JsValue::from(text(row, "page_id")?)),
            ("duration", JsValue::from(column::<f64>(row, "duration")?)),
            ("fps", JsValue::from(column::<i32>(row, "fps")?)),
            ("width", JsValue::from(column::<i32>(row, "width")?)),
            ("height", JsValue::from(column::<i32>(row, "height")?)),
        ];
        if let Some(poster_time) = poster_time {
            fields.push(("posterTime", JsValue::from(poster_time)));
        }
        fields.push(("tracks", tracks));
        if let Some(direction) = direction {
            fields.push(("direction", direction));
        }
        if let Some(motion_blur) = motion_blur {
            fields.push(("motionBlur", motion_blur));
        }
        fields.push(("revision", JsValue::from(column::<i32>(row, "revision")?)));
        fields.push((
            "createdAt",
            JsValue::from(column::<i64>(row, "created_at")?),
        ));
        fields.push((
            "updatedAt",
            JsValue::from(column::<i64>(row, "updated_at")?),
        ));
        fields.push(("updatedBy", JsValue::from(text(row, "updated_by")?)));
        compositions.push(JsValue::object(fields));
    }

    let mut tokens = Vec::with_capacity(rows[9].len());
    for row in &rows[9] {
        let themes = optional_jsonb(row, "themes", &mut repairs)?;
        let description = opt_text(row, "description")?;
        let mut fields = vec![
            ("name", JsValue::from(text(row, "name")?)),
            ("type", JsValue::from(text(row, "type")?)),
            ("value", JsValue::from(text(row, "value")?)),
        ];
        if let Some(themes) = themes.filter(JsValue::has_keys) {
            fields.push(("themes", themes));
        }
        if let Some(description) = description {
            fields.push(("description", JsValue::from(description)));
        }
        fields.push(("order", JsValue::from(column::<f64>(row, "order")?)));
        fields.push((
            "updatedAt",
            JsValue::from(column::<i64>(row, "updated_at")?),
        ));
        fields.push(("updatedBy", JsValue::from(text(row, "updated_by")?)));
        tokens.push(JsValue::object(fields));
    }

    let _comments = comments_of(&rows[10], &rows[11], &mut repairs)?;

    let library = library_of(&rows[12], &rows[13], &mut repairs)?;

    let first_page = pages.ids.first().cloned().unwrap_or_default();
    let mut frame_values = Vec::with_capacity(frames.len());
    for frame in &frames {
        let body = html.get(&frame.id).map(String::as_str).unwrap_or("");
        let approval = parse_jsonb(frame.approval.as_deref(), &mut repairs);
        let lint = optional_text_jsonb(frame.lint.as_deref(), &mut repairs);
        let checks = optional_text_jsonb(frame.checks.as_deref(), &mut repairs);
        let mut fields = vec![
            ("id", JsValue::from(frame.id.clone())),
            ("canvasId", JsValue::from(frame.canvas_id.clone())),
        ];
        if let Some(page_id) = &frame.page_id {
            fields.push(("pageId", JsValue::from(page_id.clone())));
        }
        fields.push(("name", JsValue::from(frame.name.clone())));
        fields.push(("x", JsValue::from(frame.x)));
        fields.push(("y", JsValue::from(frame.y)));
        fields.push(("width", JsValue::from(frame.width)));
        fields.push(("height", JsValue::from(frame.height)));
        fields.push(("createdAt", JsValue::from(frame.created_at)));
        fields.push(("updatedAt", JsValue::from(frame.updated_at)));
        fields.push(("updatedBy", JsValue::from(frame.updated_by.clone())));
        if let Some(demo) = frame.demo {
            fields.push(("demo", JsValue::Bool(demo)));
        }
        if let Some(hidden) = frame.hidden {
            fields.push(("hidden", JsValue::Bool(hidden)));
        }
        if let Some(locked) = frame.locked {
            fields.push(("locked", JsValue::Bool(locked)));
        }
        if let Some(z) = frame.z {
            fields.push(("z", JsValue::from(z)));
        }
        if let Some(rotation) = frame.rotation {
            fields.push(("rotation", JsValue::from(rotation)));
        }
        fields.push(("approval", approval));
        if let Some(lint) = lint {
            fields.push(("lint", lint));
        }
        if let Some(checks) = checks {
            fields.push(("checks", checks));
        }
        let mut frame_value = JsValue::object(fields);
        if page.is_some_and(|wanted| requested_page(frame, wanted, &first_page)) {
            set_html(&mut frame_value, body);
        } else if page.is_some() {
            set_html(&mut frame_value, "");
            if let JsValue::Object(fields) = &mut frame_value {
                fields.push(("htmlDeferred".to_owned(), JsValue::Bool(true)));
            }
        } else {
            set_html(&mut frame_value, body);
        }
        frame_values.push(frame_value);
    }

    if repairs.any() {
        return Ok(ReadOutcome::Refused(repairs));
    }
    if let Some(wanted) = page
        && !pages.ids.iter().any(|id| id == wanted)
    {
        let json = Json::of(&Said {
            error: "page not found",
        })
        .await?;
        return Ok(ReadOutcome::Answer {
            json,
            status: StatusCode::BAD_REQUEST,
        });
    }

    let mut fields = vec![
        ("id", JsValue::from(id)),
        ("name", JsValue::from(name)),
        ("pages", pages.value),
    ];
    if let Some(guides) = guides.filter(JsValue::has_length) {
        fields.push(("guides", guides));
    }
    if let Some(token_themes) = token_themes.filter(JsValue::has_length) {
        fields.push(("tokenThemes", token_themes));
    }
    if let Some(owner_id) = owner_id {
        fields.push(("ownerId", JsValue::from(owner_id)));
    }
    if let Some(link_access) =
        link_access.filter(|value| matches!(value.as_str(), "view" | "comment" | "edit"))
    {
        fields.push(("linkAccess", JsValue::from(link_access)));
    }
    if let Some(published_at) = published_at {
        fields.push(("publishedAt", JsValue::from(published_at)));
    }
    if let Some(description) = description.filter(|value| !value.is_empty()) {
        fields.push(("description", JsValue::from(description)));
    }
    if let Some(category) = category.filter(|value| COMMUNITY_CATEGORIES.contains(&value.as_str()))
    {
        fields.push(("category", JsValue::from(category)));
    }
    if copy_count != 0 {
        fields.push(("copyCount", JsValue::from(copy_count)));
    }
    if let Some(workspace_id) = workspace_id.filter(|value| !value.is_empty()) {
        fields.push(("workspaceId", JsValue::from(workspace_id)));
    }
    if let Some(thumbnail) = thumbnail_frame_id.filter(|value| !value.is_empty()) {
        fields.push(("thumbnailFrameId", JsValue::from(thumbnail)));
    }
    fields.push(("createdAt", JsValue::from(created_at)));
    fields.push(("updatedAt", JsValue::from(updated_at)));
    fields.push(("frames", JsValue::Array(frame_values)));
    if !members.is_empty() {
        fields.push((
            "memberIds",
            JsValue::Array(members.into_iter().map(JsValue::from).collect()),
        ));
    }
    if !references.is_empty() {
        fields.push(("references", JsValue::Array(references)));
    }
    if !components.is_empty() {
        fields.push(("components", JsValue::Array(components)));
    }
    if !guidelines.is_empty() {
        fields.push(("guidelines", JsValue::Array(guidelines)));
    }
    if !skills.is_empty() {
        fields.push(("skills", JsValue::Array(skills)));
    }
    if !compositions.is_empty() {
        fields.push(("compositions", JsValue::Array(compositions)));
    }
    if !tokens.is_empty() {
        fields.push(("tokens", JsValue::Array(tokens)));
    }
    if let Some(library) = library {
        fields.push(("library", library));
    }
    fields.push(("role", JsValue::from(role)));
    fields.push(("frameStatuses", statuses_json(&frame_statuses)));

    let canvas_value = JsValue::object(fields);
    Ok(ReadOutcome::Answer {
        json: Json::from_text(canvas_value.to_json())?,
        status: StatusCode::OK,
    })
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

fn compare_stack(a: &FrameRow, b: &FrameRow) -> std::cmp::Ordering {
    let left = a.z.unwrap_or(a.created_at as f64);
    let right = b.z.unwrap_or(b.created_at as f64);
    let delta = left - right;
    if delta.is_nan() || delta == 0.0 {
        a.created_at.cmp(&b.created_at)
    } else if delta < 0.0 {
        std::cmp::Ordering::Less
    } else {
        std::cmp::Ordering::Greater
    }
}

struct Pages {
    value: JsValue,
    ids: Vec<String>,
}

fn pages_of(canvas: &str, raw: Option<String>, repairs: &mut Repairs) -> Pages {
    let fallback_id = format!("{canvas}:page1");
    let fallback = || Pages {
        value: JsValue::Array(vec![JsValue::object(vec![
            ("id", JsValue::from(fallback_id.clone())),
            ("name", JsValue::from("Page 1")),
        ])]),
        ids: vec![fallback_id.clone()],
    };
    let Some(raw) = raw else {
        return fallback();
    };
    let value = parse_jsonb(Some(&raw), repairs);
    let JsValue::Array(items) = &value else {
        if value != JsValue::Null {
            repairs.shape = true;
        }
        return fallback();
    };
    if items.is_empty() {
        return fallback();
    }
    let mut ids = Vec::with_capacity(items.len());
    for item in items {
        let Some(_) = item.as_object() else {
            repairs.shape = true;
            continue;
        };
        let Some(page_id) = item.get("id").and_then(JsValue::as_str) else {
            repairs.shape = true;
            continue;
        };
        ids.push(page_id.to_owned());
    }
    Pages { value, ids }
}

type Status = (String, String, String, &'static str);

fn default_statuses() -> Vec<Status> {
    DEFAULT_FRAME_STATUSES
        .iter()
        .map(|(id, name, color, category)| {
            (
                (*id).to_owned(),
                (*name).to_owned(),
                (*color).to_owned(),
                *category,
            )
        })
        .collect()
}

fn statuses_of(raw: Option<String>, repairs: &mut Repairs) -> Vec<Status> {
    let Some(raw) = raw else {
        return default_statuses();
    };
    let value = match JsValue::from_jsonb(&raw) {
        Ok(value) => value,
        Err(JsonbError::Text) => {
            repairs.text = true;
            return default_statuses();
        }
        Err(JsonbError::Shape) => return default_statuses(),
    };
    parse_frame_statuses(&value).unwrap_or_else(default_statuses)
}

fn parse_frame_statuses(value: &JsValue) -> Option<Vec<Status>> {
    let items = value.as_array()?;
    if items.len() > 20 {
        return None;
    }
    let mut out: Vec<Status> = Vec::new();
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    for item in items {
        let id = match item.get("id") {
            Some(JsValue::String(id)) => js_trim(id).to_owned(),
            _ => String::new(),
        };
        let name_raw = match item.get("name") {
            Some(JsValue::String(name)) => js_trim(name).to_owned(),
            _ => String::new(),
        };
        let name = collapse_spaces(&name_raw);
        let color_raw = match item.get("color") {
            Some(JsValue::String(color)) => js_trim(color).to_owned(),
            _ => String::new(),
        };
        let color = color_raw.to_lowercase();
        let category = match item.get("category") {
            Some(JsValue::String(category))
                if FRAME_STATUS_CATEGORIES.contains(&category.as_str()) =>
            {
                FRAME_STATUS_CATEGORIES
                    .into_iter()
                    .find(|known| *known == category.as_str())?
            }
            _ => return None,
        };
        if !valid_status_id(&id)
            || name.is_empty()
            || js_len(&name) > 40
            || !valid_hex_color(&color)
        {
            return None;
        }
        if !ids.insert(id.clone()) || !names.insert(name.to_lowercase()) {
            return None;
        }
        out.push((id, name, color, category));
    }
    let mut ordered = Vec::with_capacity(out.len());
    for category in FRAME_STATUS_CATEGORIES {
        if !out.iter().any(|(_, _, _, own)| *own == category) {
            return None;
        }
        for item in &out {
            if item.3 == category {
                ordered.push(item.clone());
            }
        }
    }
    Some(ordered)
}

fn statuses_json(statuses: &[Status]) -> JsValue {
    JsValue::Array(
        statuses
            .iter()
            .map(|(id, name, color, category)| {
                JsValue::object(vec![
                    ("id", JsValue::from(id.clone())),
                    ("name", JsValue::from(name.clone())),
                    ("color", JsValue::from(color.clone())),
                    ("category", JsValue::from(*category)),
                ])
            })
            .collect(),
    )
}

fn valid_status_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn valid_hex_color(color: &str) -> bool {
    color.len() == 7
        && color.starts_with('#')
        && color[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn js_space(letter: char) -> bool {
    letter == '\u{feff}' || (letter.is_whitespace() && letter != '\u{85}')
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(js_space)
}

fn collapse_spaces(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for letter in text.chars() {
        if js_space(letter) {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            in_space = false;
            out.push(letter);
        }
    }
    out
}

fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn canonical_agent_name(name: &str) -> String {
    match name.to_lowercase().as_str() {
        "diazo" | "doop" => "Diazo".to_owned(),
        "ux lead" => "UX Lead".to_owned(),
        "copywriter" => "Copywriter".to_owned(),
        "brand compliance" => "Brand Compliance".to_owned(),
        "accessibility" => "Accessibility".to_owned(),
        "visual polish" => "Visual Polish".to_owned(),
        _ => name.to_owned(),
    }
}

fn comments_of(
    reviews: &[Row],
    comment_rows: &[Row],
    repairs: &mut Repairs,
) -> Result<Vec<JsValue>, Failure> {
    let mut live: HashSet<String> = HashSet::new();
    for row in reviews {
        let status = opt_text(row, "status")?.unwrap_or_default();
        let normalized = if matches!(status.as_str(), "draft" | "sent" | "done") {
            status
        } else {
            "draft".to_owned()
        };
        if normalized != "done" {
            live.insert(text(row, "id")?);
        }
    }
    let mut out = Vec::new();
    for row in comment_rows {
        let review_id = opt_text(row, "review_id")?;
        if out.len() >= LOG_CAP && !review_id.as_ref().is_some_and(|id| live.contains(id)) {
            continue;
        }
        let frame_id = opt_text(row, "frame_id")?;
        let element_id = opt_text(row, "element_id")?;
        let selector = opt_text(row, "selector")?;
        if element_id.is_none()
            && frame_id.is_some()
            && selector
                .as_deref()
                .is_some_and(|value| !value.is_empty() && value != "body")
        {
            repairs.legacy = true;
        }
        let claimed_by = opt_text(row, "claimed_by")?;
        let resolved_at = opt_column::<i64>(row, "resolved_at")?;
        let failed_at = opt_column::<i64>(row, "failed_at")?;
        if claimed_by.is_some() && resolved_at.is_none() && failed_at.is_none() {
            repairs.interrupted = true;
        }
        let element_origin = optional_jsonb(row, "element_origin", repairs)?;
        let x = opt_column::<f64>(row, "x")?;
        let y = opt_column::<f64>(row, "y")?;
        let page_id = opt_text(row, "page_id")?;
        let from_user_id = opt_text(row, "from_user_id")?;
        let for_agent = opt_column::<bool>(row, "for_agent")?.unwrap_or(false);
        let target_agent = opt_text(row, "target_agent")?;
        let claimed_at = opt_column::<i64>(row, "claimed_at")?;
        let failure_reason = opt_text(row, "failure_reason")?;
        let resolved_by = opt_text(row, "resolved_by")?;
        let parent_id = opt_text(row, "parent_id")?;
        let time_start = opt_column::<f64>(row, "time_start")?;
        let time_end = opt_column::<f64>(row, "time_end")?;
        let ink = optional_jsonb(row, "ink", repairs)?;
        let intent = opt_text(row, "intent")?;
        let targets = optional_jsonb(row, "targets", repairs)?;
        let refs = optional_jsonb(row, "refs", repairs)?;

        let mut fields: Vec<(&str, JsValue)> = Vec::new();
        fields.push(("id", JsValue::from(text(row, "id")?)));
        fields.push(("canvasId", JsValue::from(text(row, "canvas_id")?)));
        if let Some(frame_id) = frame_id {
            fields.push(("frameId", JsValue::from(frame_id)));
        }
        if let Some(element_id) = element_id {
            fields.push(("elementId", JsValue::from(element_id)));
        }
        if let Some(element_origin) = element_origin {
            fields.push(("elementOrigin", element_origin));
        }
        fields.push(("snippet", JsValue::from(text(row, "snippet")?)));
        if let Some(page_id) = page_id {
            fields.push(("pageId", JsValue::from(page_id)));
        }
        if let Some(x) = x {
            fields.push(("x", JsValue::from(x)));
        }
        if let Some(y) = y {
            fields.push(("y", JsValue::from(y)));
        }
        fields.push(("from", JsValue::from(text(row, "from_name")?)));
        if let Some(from_user_id) = from_user_id {
            fields.push(("fromUserId", JsValue::from(from_user_id)));
        }
        fields.push(("text", JsValue::from(text(row, "text")?)));
        fields.push(("at", JsValue::from(column::<i64>(row, "at")?)));
        if for_agent {
            fields.push(("forAgent", JsValue::Bool(true)));
        }
        if let Some(target_agent) = target_agent {
            fields.push((
                "targetAgent",
                JsValue::from(canonical_agent_name(&target_agent)),
            ));
        }
        if let Some(claimed_by) = claimed_by {
            fields.push((
                "claimedBy",
                JsValue::from(canonical_agent_name(&claimed_by)),
            ));
        }
        if let Some(claimed_at) = claimed_at {
            fields.push(("claimedAt", JsValue::from(claimed_at)));
        }
        if let Some(failed_at) = failed_at {
            fields.push(("failedAt", JsValue::from(failed_at)));
        }
        if let Some(failure_reason) = failure_reason {
            fields.push(("failureReason", JsValue::from(failure_reason)));
        }
        if let Some(resolved_by) = resolved_by {
            fields.push(("resolvedBy", JsValue::from(resolved_by)));
        }
        if let Some(resolved_at) = resolved_at {
            fields.push(("resolvedAt", JsValue::from(resolved_at)));
        }
        if let Some(parent_id) = parent_id {
            fields.push(("parentId", JsValue::from(parent_id)));
        }
        if let Some(time_start) = time_start {
            fields.push(("timeStart", JsValue::from(time_start)));
        }
        if let Some(time_end) = time_end {
            fields.push(("timeEnd", JsValue::from(time_end)));
        }
        if let Some(ink) = ink {
            fields.push(("ink", ink));
        }
        if let Some(intent) =
            intent.filter(|value| matches!(value.as_str(), "fix" | "keep" | "idea"))
        {
            fields.push(("intent", JsValue::from(intent)));
        }
        if let Some(targets) = targets {
            fields.push(("targets", targets));
        }
        if let Some(refs) = refs {
            fields.push(("refs", refs));
        }
        if let Some(review_id) = review_id {
            fields.push(("reviewId", JsValue::from(review_id)));
        }
        out.push(JsValue::object(fields));
    }
    Ok(out)
}

fn library_of(
    library_rows: &[Row],
    count_rows: &[Row],
    repairs: &mut Repairs,
) -> Result<Option<JsValue>, Failure> {
    let Some(row) = library_rows.first() else {
        return Ok(None);
    };
    if opt_column::<i64>(row, "disabled_at")?.is_some() {
        return Ok(None);
    }
    let index = optional_jsonb(row, "index_state", repairs)?;
    let items = count_rows
        .first()
        .map(|row| column::<i64>(row, "items"))
        .transpose()?
        .unwrap_or(0);
    let variants = count_rows
        .first()
        .map(|row| column::<i64>(row, "variants"))
        .transpose()?
        .unwrap_or(0);
    Ok(Some(JsValue::object(vec![
        ("description", JsValue::from(text(row, "description")?)),
        ("visibility", JsValue::from(text(row, "visibility")?)),
        ("items", JsValue::from(items)),
        ("variants", JsValue::from(variants)),
        ("index", index.unwrap_or(JsValue::Null)),
        (
            "rulesVersion",
            JsValue::from(column::<i32>(row, "rules_version")?),
        ),
        (
            "describeItems",
            JsValue::Bool(column::<bool>(row, "describe_items")?),
        ),
    ])))
}

fn requested_page(frame: &FrameRow, wanted: &str, first: &str) -> bool {
    frame.page_id.as_deref().unwrap_or(first) == wanted
}

fn set_html(frame: &mut JsValue, html: &str) {
    if let JsValue::Object(fields) = frame {
        fields.push(("html".to_owned(), JsValue::from(html)));
    }
}

fn parse_jsonb(raw: Option<&str>, repairs: &mut Repairs) -> JsValue {
    let Some(raw) = raw else {
        return JsValue::Null;
    };
    match JsValue::from_jsonb(raw) {
        Ok(value) => value,
        Err(JsonbError::Shape) => {
            repairs.shape = true;
            JsValue::Null
        }
        Err(JsonbError::Text) => {
            repairs.text = true;
            JsValue::Null
        }
    }
}

fn optional_text_jsonb(raw: Option<&str>, repairs: &mut Repairs) -> Option<JsValue> {
    let value = parse_jsonb(raw, repairs);
    (value != JsValue::Null).then_some(value)
}

fn optional_jsonb(
    row: &Row,
    column_name: &str,
    repairs: &mut Repairs,
) -> Result<Option<JsValue>, Failure> {
    let raw = opt_text(row, column_name)?;
    Ok(optional_text_jsonb(raw.as_deref(), repairs))
}

fn column<T>(row: &Row, name: &str) -> Result<T, Failure>
where
    T: for<'a> tokio_postgres::types::FromSql<'a>,
{
    Ok(row.try_get(name)?)
}

fn opt_column<T>(row: &Row, name: &str) -> Result<Option<T>, Failure>
where
    T: for<'a> tokio_postgres::types::FromSql<'a>,
{
    Ok(row.try_get(name)?)
}

fn text(row: &Row, name: &str) -> Result<String, Failure> {
    column(row, name)
}

fn opt_text(row: &Row, name: &str) -> Result<Option<String>, Failure> {
    opt_column(row, name)
}
