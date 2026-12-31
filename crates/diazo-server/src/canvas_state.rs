//! The state of one canvas, read from Postgres once and kept by its owner task
//! (DIA-60-1). The same assembler writes it for `CanvasLoad` and for the owner,
//! byte for byte as Node's `persist.hydrate` and `sendCanvas` do (DIA-59-2).

use std::{
    collections::{HashMap, HashSet},
    error::Error,
};

use tokio_postgres::Row;

use crate::{
    canvas_fonts::CustomFont,
    jsjson::{JsValue, JsonbError},
};

type Failure = Box<dyn Error + Send + Sync>;

pub(crate) const CANVAS: &str = include_str!("../queries/canvas_load_canvas.sql");
pub(crate) const FRAMES: &str = include_str!("../queries/canvas_load_frames.sql");
pub(crate) const FRAME_HTML: &str = include_str!("../queries/canvas_load_frame_html.sql");
pub(crate) const MEMBERS: &str = include_str!("../queries/canvas_load_members.sql");
pub(crate) const REFERENCES: &str = include_str!("../queries/canvas_load_references.sql");
pub(crate) const COMPONENTS: &str = include_str!("../queries/canvas_load_components.sql");
pub(crate) const GUIDELINES: &str = include_str!("../queries/canvas_load_guidelines.sql");
pub(crate) const SKILLS: &str = include_str!("../queries/canvas_load_skills.sql");
pub(crate) const COMPOSITIONS: &str = include_str!("../queries/canvas_load_compositions.sql");
pub(crate) const TOKENS: &str = include_str!("../queries/canvas_load_tokens.sql");
pub(crate) const REVIEWS: &str = include_str!("../queries/canvas_load_reviews.sql");
pub(crate) const COMMENTS: &str = include_str!("../queries/canvas_load_comments.sql");
pub(crate) const CHAT: &str = include_str!("../queries/canvas_load_chat.sql");
pub(crate) const TASKS: &str = include_str!("../queries/canvas_load_tasks.sql");
pub(crate) const FEEDBACK: &str = include_str!("../queries/canvas_load_feedback.sql");
pub(crate) const LIBRARY: &str = include_str!("../queries/canvas_load_library.sql");
pub(crate) const LIBRARY_COUNTS: &str = include_str!("../queries/canvas_load_library_counts.sql");
pub(crate) const FRAME_VERSIONS_LIST: &str = include_str!("../queries/frame_versions_list.sql");
pub(crate) const FONTS: &str = include_str!("../queries/canvas_load_fonts.sql");

pub(crate) const LOG_CAP: usize = 100;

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

#[derive(Default)]
pub(crate) struct Repairs {
    legacy: bool,
    interrupted: bool,
    orphan: bool,
    shape: bool,
    text: bool,
}

impl Repairs {
    pub(crate) fn any(&self) -> bool {
        self.legacy || self.interrupted || self.orphan || self.shape || self.text
    }

    /// A comment an agent is working on is not damage: the owner keeps it and
    /// lets the edit that resolves or fails it through. Node's boot marks claims
    /// left by a dead process as failed; under the owner, the agent lifecycle
    /// (60-9/61) closes a work that is truly interrupted.
    pub(crate) fn blocks_owner(&self) -> bool {
        self.legacy || self.orphan || self.shape || self.text
    }

    pub(crate) fn codes(&self) -> Vec<&'static str> {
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

pub(crate) enum LoadedCanvas {
    State(Box<CanvasState>),
    Refused(Repairs),
    Missing,
}

pub(crate) enum CanvasAnswer {
    Answer(String),
    PageNotFound,
}

pub(crate) enum CommentsRoute {
    Text(String),
    Refused(Repairs),
}

#[derive(Clone)]
pub(crate) struct Pages {
    pub value: JsValue,
    pub ids: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct CanvasFrame {
    pub id: String,
    pub canvas_id: String,
    pub page_id: Option<String>,
    pub name: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub html: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub updated_by: String,
    pub demo: Option<bool>,
    pub hidden: Option<bool>,
    pub locked: Option<bool>,
    pub z: Option<f64>,
    pub rotation: Option<f64>,
    pub approval: JsValue,
    pub lint: Option<JsValue>,
    pub checks: Option<JsValue>,
}

impl CanvasFrame {
    pub(crate) fn page(&self, first: &str) -> String {
        self.page_id.clone().unwrap_or_else(|| first.to_owned())
    }
}

#[derive(Clone)]
pub(crate) struct CanvasComponent {
    pub id: String,
    pub name: String,
    pub description: String,
    pub template: String,
    pub css: String,
    pub raw_css: String,
    pub head: JsValue,
    pub props: JsValue,
    pub slots: JsValue,
    pub rev: i32,
    pub main_frame_id: Option<String>,
    pub code: Option<JsValue>,
    pub source: Option<JsValue>,
    pub history: JsValue,
    pub created_at: i64,
    pub updated_at: i64,
    pub updated_by: String,
}

#[derive(Clone)]
pub(crate) struct CanvasToken {
    pub name: String,
    pub token_type: String,
    pub value: String,
    pub themes: Option<JsValue>,
    pub description: Option<String>,
    pub order: f64,
    pub updated_at: i64,
    pub updated_by: String,
}

#[derive(Clone)]
pub(crate) struct CanvasComment {
    pub id: String,
    pub canvas_id: String,
    pub frame_id: Option<String>,
    pub element_id: Option<String>,
    pub element_origin: Option<JsValue>,
    pub selector: Option<String>,
    pub snippet: String,
    pub page_id: Option<String>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub from_name: String,
    pub from_user_id: Option<String>,
    pub text: String,
    pub at: i64,
    pub for_agent: bool,
    pub target_agent: Option<String>,
    pub claimed_by: Option<String>,
    pub claimed_at: Option<i64>,
    pub failed_at: Option<i64>,
    pub failure_reason: Option<String>,
    pub resolved_by: Option<String>,
    pub resolved_at: Option<i64>,
    pub parent_id: Option<String>,
    pub time_start: Option<f64>,
    pub time_end: Option<f64>,
    pub ink: Option<JsValue>,
    pub intent: Option<String>,
    pub targets: Option<JsValue>,
    pub refs: Option<JsValue>,
    pub review_id: Option<String>,
}

#[derive(Clone)]
pub(crate) struct CanvasChat {
    pub id: String,
    pub canvas_id: String,
    pub thread_id: Option<String>,
    pub from_name: String,
    pub from_user_id: Option<String>,
    pub agent: bool,
    pub text: String,
    pub context: Option<JsValue>,
    pub design: Option<JsValue>,
    pub plan: Option<JsValue>,
    pub runner: Option<JsValue>,
    pub at: i64,
    pub for_agent: bool,
    pub target_agent: Option<String>,
    pub claimed_by: Option<String>,
    pub claimed_at: Option<i64>,
    pub answered_at: Option<i64>,
    pub failed_at: Option<i64>,
    pub failure_reason: Option<String>,
}

#[derive(Clone)]
pub(crate) struct CanvasReview {
    pub id: String,
    pub canvas_id: String,
    pub page_id: String,
    pub status: String,
    pub author_name: String,
    pub author_user_id: Option<String>,
    pub created_at: i64,
    pub sent_at: Option<i64>,
    pub done_at: Option<i64>,
}

pub(crate) fn review_json(review: &CanvasReview) -> JsValue {
    let mut fields = vec![
        ("id", JsValue::from(review.id.clone())),
        ("canvasId", JsValue::from(review.canvas_id.clone())),
        ("pageId", JsValue::from(review.page_id.clone())),
        ("status", JsValue::from(review.status.clone())),
        ("authorName", JsValue::from(review.author_name.clone())),
    ];
    if let Some(author_user_id) = &review.author_user_id {
        fields.push(("authorUserId", JsValue::from(author_user_id.clone())));
    }
    fields.push(("createdAt", JsValue::from(review.created_at)));
    if let Some(sent_at) = review.sent_at {
        fields.push(("sentAt", JsValue::from(sent_at)));
    }
    if let Some(done_at) = review.done_at {
        fields.push(("doneAt", JsValue::from(done_at)));
    }
    JsValue::object(fields)
}

pub(crate) fn is_mark(comment: &CanvasComment) -> bool {
    comment.parent_id.is_none()
        && comment.review_id.is_some()
        && comment
            .ink
            .as_ref()
            .is_some_and(|ink| *ink != JsValue::Null)
}

#[derive(Clone)]
pub(crate) struct VersionRow {
    pub id: String,
    pub frame_id: String,
    pub canvas_id: String,
    pub saved_at: i64,
    pub saved_by: String,
    pub saved_by_kind: Option<String>,
    pub run_id: Option<String>,
}

#[derive(Clone)]
pub(crate) struct LatestVersion {
    pub id: String,
    pub saved_at: i64,
    pub html: String,
    pub width: f64,
    pub height: f64,
    pub run_id: Option<String>,
}

#[derive(Clone)]
pub(crate) struct CanvasState {
    pub id: String,
    pub name: String,
    pub pages: Pages,
    pub guides: Option<JsValue>,
    pub guides_shown: bool,
    pub token_themes: Option<JsValue>,
    pub tokens_shown: bool,
    pub compositions_shown: bool,
    pub owner_id: Option<String>,
    pub link_access: Option<String>,
    pub published_at: Option<i64>,
    pub description: Option<String>,
    pub category: Option<String>,
    pub copy_count: i32,
    pub workspace_id: Option<String>,
    pub thumbnail_frame_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub frame_statuses: JsValue,
    pub frames: Vec<CanvasFrame>,
    pub members: Vec<String>,
    pub references: Vec<JsValue>,
    pub components: Vec<CanvasComponent>,
    pub guidelines: Vec<JsValue>,
    /// Node's memory keeps an empty guidelines array after deleting the last
    /// doc; answer with it like Node until a reload drops the flag.
    pub guidelines_shown: bool,
    pub skills: Vec<JsValue>,
    pub compositions: Vec<JsValue>,
    pub tokens: Vec<CanvasToken>,
    pub fonts: Vec<CustomFont>,
    pub comments: Vec<CanvasComment>,
    pub reviews: Vec<CanvasReview>,
    pub chat: Vec<CanvasChat>,
    pub tasks: Vec<crate::canvas_tasks::CanvasTask>,
    pub feedback: Vec<crate::canvas_feedback::CanvasFeedback>,
    pub library: Option<JsValue>,
    pub versions: Vec<VersionRow>,
    pub latest_versions: HashMap<String, LatestVersion>,
    pub pending_versions: HashMap<String, HashSet<String>>,
}

impl CanvasState {
    pub(crate) fn answer(&self, page: Option<&str>, role: &'static str) -> CanvasAnswer {
        if let Some(wanted) = page
            && !self.pages.ids.iter().any(|id| id == wanted)
        {
            return CanvasAnswer::PageNotFound;
        }
        let first_page = self.pages.ids.first().cloned().unwrap_or_default();
        let mut frames = Vec::with_capacity(self.frames.len());
        for frame in &self.frames {
            frames.push(frame_json(frame, page, &first_page));
        }
        let mut fields = vec![
            ("id", JsValue::from(self.id.clone())),
            ("name", JsValue::from(self.name.clone())),
            ("pages", self.pages.value.clone()),
        ];
        if self.guides_shown || self.guides.as_ref().is_some_and(JsValue::has_length) {
            fields.push((
                "guides",
                self.guides
                    .clone()
                    .unwrap_or_else(|| JsValue::Array(Vec::new())),
            ));
        }
        if let Some(token_themes) = self.token_themes.clone().filter(JsValue::has_length) {
            fields.push(("tokenThemes", token_themes));
        }
        if let Some(owner_id) = &self.owner_id {
            fields.push(("ownerId", JsValue::from(owner_id.clone())));
        }
        if let Some(link_access) = self
            .link_access
            .as_deref()
            .filter(|value| matches!(*value, "view" | "comment" | "edit"))
        {
            fields.push(("linkAccess", JsValue::from(link_access)));
        }
        if let Some(published_at) = self.published_at {
            fields.push(("publishedAt", JsValue::from(published_at)));
        }
        if let Some(description) = self
            .description
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            fields.push(("description", JsValue::from(description)));
        }
        if let Some(category) = self
            .category
            .as_deref()
            .filter(|value| COMMUNITY_CATEGORIES.contains(value))
        {
            fields.push(("category", JsValue::from(category)));
        }
        if self.copy_count != 0 {
            fields.push(("copyCount", JsValue::from(self.copy_count)));
        }
        if let Some(workspace_id) = self
            .workspace_id
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            fields.push(("workspaceId", JsValue::from(workspace_id)));
        }
        if let Some(thumbnail) = self
            .thumbnail_frame_id
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            fields.push(("thumbnailFrameId", JsValue::from(thumbnail)));
        }
        fields.push(("createdAt", JsValue::from(self.created_at)));
        fields.push(("updatedAt", JsValue::from(self.updated_at)));
        fields.push(("frames", JsValue::Array(frames)));
        if !self.members.is_empty() {
            fields.push((
                "memberIds",
                JsValue::Array(self.members.iter().cloned().map(JsValue::from).collect()),
            ));
        }
        if !self.references.is_empty() {
            fields.push(("references", JsValue::Array(self.references.clone())));
        }
        if !self.components.is_empty() {
            fields.push((
                "components",
                JsValue::Array(self.components.iter().map(component_json).collect()),
            ));
        }
        if !self.guidelines.is_empty() || self.guidelines_shown {
            fields.push(("guidelines", JsValue::Array(self.guidelines.clone())));
        }
        if !self.skills.is_empty() {
            fields.push(("skills", JsValue::Array(self.skills.clone())));
        }
        if !self.compositions.is_empty() || self.compositions_shown {
            fields.push(("compositions", JsValue::Array(self.compositions.clone())));
        }
        if !self.tokens.is_empty() || self.tokens_shown {
            fields.push((
                "tokens",
                JsValue::Array(self.tokens.iter().map(token_json).collect()),
            ));
        }
        if let Some(library) = &self.library {
            fields.push(("library", library.clone()));
        }
        fields.push(("role", JsValue::from(role)));
        fields.push(("frameStatuses", self.frame_statuses.clone()));
        CanvasAnswer::Answer(JsValue::object(fields).to_json())
    }

    /// The state keeps every comment so a deletion past the window matches a
    /// reload; the window is applied only here, as `parse_comments_window` does.
    pub(crate) fn comments_json(&self) -> String {
        let live = live_reviews(&self.reviews);
        let mut kept = Vec::new();
        for comment in &self.comments {
            if kept.len() >= LOG_CAP
                && !comment
                    .review_id
                    .as_ref()
                    .is_some_and(|id| live.contains(id))
            {
                continue;
            }
            kept.push(comment_json(comment));
        }
        JsValue::Array(kept).to_json()
    }

    pub(crate) fn sort_frames(&mut self) {
        self.frames
            .sort_by(|a, b| compare_stack(a, b).then_with(|| a.id.cmp(&b.id)));
    }

    pub(crate) fn sort_tokens(&mut self) {
        self.tokens.sort_by(|a, b| {
            a.order
                .total_cmp(&b.order)
                .then_with(|| crate::canvas_tokens::collate_names(&a.name, &b.name))
        });
    }

    pub(crate) fn remove_versions_for_frame(&mut self, frame_id: &str) {
        self.versions.retain(|version| version.frame_id != frame_id);
        self.latest_versions.remove(frame_id);
    }

    /// A close count of the bytes this state holds, for the owner's memory
    /// budget and its health route.
    pub(crate) fn bytes(&self) -> usize {
        let text = |value: &Option<String>| value.as_ref().map_or(0, String::len);
        let mut bytes = 256
            + self.id.len()
            + self.name.len()
            + self.pages.value.weight()
            + self.guides.as_ref().map_or(0, JsValue::weight)
            + self.token_themes.as_ref().map_or(0, JsValue::weight)
            + text(&self.owner_id)
            + text(&self.link_access)
            + text(&self.description)
            + text(&self.category)
            + text(&self.workspace_id)
            + text(&self.thumbnail_frame_id)
            + self.frame_statuses.weight();
        bytes += self
            .frames
            .iter()
            .map(|frame| {
                192 + frame.id.len()
                    + frame.canvas_id.len()
                    + text(&frame.page_id)
                    + frame.name.len()
                    + frame.html.len()
                    + frame.updated_by.len()
                    + frame.approval.weight()
                    + frame.lint.as_ref().map_or(0, JsValue::weight)
                    + frame.checks.as_ref().map_or(0, JsValue::weight)
            })
            .sum::<usize>();
        bytes += self
            .members
            .iter()
            .map(|member| 24 + member.len())
            .sum::<usize>();
        bytes += self
            .references
            .iter()
            .chain(&self.guidelines)
            .chain(&self.skills)
            .chain(&self.compositions)
            .map(|value| 24 + value.weight())
            .sum::<usize>();
        bytes += self
            .components
            .iter()
            .map(|component| {
                160 + component.id.len()
                    + component.name.len()
                    + component.description.len()
                    + component.template.len()
                    + component.css.len()
                    + component.raw_css.len()
                    + component.head.weight()
                    + component.props.weight()
                    + component.slots.weight()
                    + component.history.weight()
                    + text(&component.main_frame_id)
                    + component.code.as_ref().map_or(0, JsValue::weight)
                    + component.source.as_ref().map_or(0, JsValue::weight)
                    + component.updated_by.len()
            })
            .sum::<usize>();
        bytes += self
            .fonts
            .iter()
            .map(|font| {
                96 + font.family.len()
                    + font.weight.len()
                    + font.style.len()
                    + font.format.len()
                    + font.url.len()
            })
            .sum::<usize>();
        bytes += self
            .tokens
            .iter()
            .map(|token| {
                96 + token.name.len()
                    + token.token_type.len()
                    + token.value.len()
                    + token.themes.as_ref().map_or(0, JsValue::weight)
                    + text(&token.description)
                    + token.updated_by.len()
            })
            .sum::<usize>();
        bytes += self
            .comments
            .iter()
            .map(|comment| {
                let optional = |value: &Option<JsValue>| value.as_ref().map_or(0, JsValue::weight);
                224 + comment.id.len()
                    + comment.canvas_id.len()
                    + text(&comment.frame_id)
                    + text(&comment.element_id)
                    + optional(&comment.element_origin)
                    + text(&comment.selector)
                    + comment.snippet.len()
                    + text(&comment.page_id)
                    + comment.from_name.len()
                    + text(&comment.from_user_id)
                    + comment.text.len()
                    + text(&comment.target_agent)
                    + text(&comment.claimed_by)
                    + text(&comment.failure_reason)
                    + text(&comment.resolved_by)
                    + text(&comment.parent_id)
                    + optional(&comment.ink)
                    + text(&comment.intent)
                    + optional(&comment.targets)
                    + optional(&comment.refs)
                    + text(&comment.review_id)
            })
            .sum::<usize>();
        bytes += self
            .reviews
            .iter()
            .map(|review| {
                32 + review_json(review).to_json().len()
                    + review.id.len()
                    + review.canvas_id.len()
                    + review.page_id.len()
                    + review.status.len()
                    + review.author_name.len()
                    + text(&review.author_user_id)
            })
            .sum::<usize>();
        bytes += self.library.as_ref().map_or(0, JsValue::weight);
        bytes += self
            .versions
            .iter()
            .map(|version| {
                96 + version.id.len()
                    + version.frame_id.len()
                    + version.canvas_id.len()
                    + version.saved_by.len()
                    + text(&version.saved_by_kind)
                    + text(&version.run_id)
            })
            .sum::<usize>();
        bytes += self
            .latest_versions
            .iter()
            .map(|(frame, latest)| {
                48 + frame.len() + latest.id.len() + latest.html.len() + text(&latest.run_id)
            })
            .sum::<usize>();
        bytes += self
            .pending_versions
            .iter()
            .map(|(frame, ids)| {
                32 + frame.len() + ids.iter().map(|id| 24 + id.len()).sum::<usize>()
            })
            .sum::<usize>();
        bytes += self
            .tasks
            .iter()
            .map(crate::canvas_tasks::task_bytes)
            .sum::<usize>();
        bytes += self
            .feedback
            .iter()
            .map(crate::canvas_feedback::feedback_bytes)
            .sum::<usize>();
        bytes
    }
}

pub(crate) fn frame_json(frame: &CanvasFrame, page: Option<&str>, first_page: &str) -> JsValue {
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
    fields.push(("approval", frame.approval.clone()));
    if let Some(lint) = &frame.lint {
        fields.push(("lint", lint.clone()));
    }
    if let Some(checks) = &frame.checks {
        fields.push(("checks", checks.clone()));
    }
    if page.is_some_and(|wanted| frame.page(first_page) == wanted) {
        fields.push(("html", JsValue::from(frame.html.clone())));
    } else if page.is_some() {
        fields.push(("html", JsValue::from("")));
        fields.push(("htmlDeferred", JsValue::Bool(true)));
    } else {
        fields.push(("html", JsValue::from(frame.html.clone())));
    }
    JsValue::object(fields)
}

fn component_json(component: &CanvasComponent) -> JsValue {
    let mut fields = vec![
        ("id", JsValue::from(component.id.clone())),
        ("name", JsValue::from(component.name.clone())),
        ("description", JsValue::from(component.description.clone())),
        ("template", JsValue::from(component.template.clone())),
        ("css", JsValue::from(component.css.clone())),
        ("rawCss", JsValue::from(component.raw_css.clone())),
        ("head", component.head.clone()),
        ("props", component.props.clone()),
        ("slots", component.slots.clone()),
        ("rev", JsValue::from(component.rev)),
        (
            "mainFrameId",
            component
                .main_frame_id
                .clone()
                .map(JsValue::from)
                .unwrap_or(JsValue::Null),
        ),
        ("history", component.history.clone()),
        ("createdAt", JsValue::from(component.created_at)),
        ("updatedAt", JsValue::from(component.updated_at)),
        ("updatedBy", JsValue::from(component.updated_by.clone())),
    ];
    if let Some(code) = component.code.clone().filter(JsValue::truthy) {
        fields.push(("code", code));
    }
    if let Some(source) = component.source.clone().filter(JsValue::truthy) {
        fields.push(("source", source));
    }
    JsValue::object(fields)
}

pub(crate) fn token_json(token: &CanvasToken) -> JsValue {
    let mut fields = vec![
        ("name", JsValue::from(token.name.clone())),
        ("type", JsValue::from(token.token_type.clone())),
        ("value", JsValue::from(token.value.clone())),
    ];
    if let Some(themes) = token.themes.clone().filter(JsValue::has_keys) {
        fields.push(("themes", themes));
    }
    if let Some(description) = &token.description {
        fields.push(("description", JsValue::from(description.clone())));
    }
    fields.push(("order", JsValue::from(token.order)));
    fields.push(("updatedAt", JsValue::from(token.updated_at)));
    fields.push(("updatedBy", JsValue::from(token.updated_by.clone())));
    JsValue::object(fields)
}

pub(crate) fn comment_json(comment: &CanvasComment) -> JsValue {
    let mut fields: Vec<(&str, JsValue)> = Vec::new();
    fields.push(("id", JsValue::from(comment.id.clone())));
    fields.push(("canvasId", JsValue::from(comment.canvas_id.clone())));
    if let Some(frame_id) = &comment.frame_id {
        fields.push(("frameId", JsValue::from(frame_id.clone())));
    }
    if let Some(element_id) = &comment.element_id {
        fields.push(("elementId", JsValue::from(element_id.clone())));
    }
    if let Some(element_origin) = &comment.element_origin {
        fields.push(("elementOrigin", element_origin.clone()));
    }
    fields.push(("snippet", JsValue::from(comment.snippet.clone())));
    if let Some(page_id) = &comment.page_id {
        fields.push(("pageId", JsValue::from(page_id.clone())));
    }
    if let Some(x) = comment.x {
        fields.push(("x", JsValue::from(x)));
    }
    if let Some(y) = comment.y {
        fields.push(("y", JsValue::from(y)));
    }
    fields.push(("from", JsValue::from(comment.from_name.clone())));
    if let Some(from_user_id) = &comment.from_user_id {
        fields.push(("fromUserId", JsValue::from(from_user_id.clone())));
    }
    fields.push(("text", JsValue::from(comment.text.clone())));
    fields.push(("at", JsValue::from(comment.at)));
    if comment.for_agent {
        fields.push(("forAgent", JsValue::Bool(true)));
    }
    if let Some(target_agent) = &comment.target_agent {
        fields.push((
            "targetAgent",
            JsValue::from(canonical_agent_name(target_agent)),
        ));
    }
    if let Some(claimed_by) = &comment.claimed_by {
        fields.push(("claimedBy", JsValue::from(canonical_agent_name(claimed_by))));
    }
    if let Some(claimed_at) = comment.claimed_at {
        fields.push(("claimedAt", JsValue::from(claimed_at)));
    }
    if let Some(failed_at) = comment.failed_at {
        fields.push(("failedAt", JsValue::from(failed_at)));
    }
    if let Some(failure_reason) = &comment.failure_reason {
        fields.push(("failureReason", JsValue::from(failure_reason.clone())));
    }
    if let Some(resolved_by) = &comment.resolved_by {
        fields.push(("resolvedBy", JsValue::from(resolved_by.clone())));
    }
    if let Some(resolved_at) = comment.resolved_at {
        fields.push(("resolvedAt", JsValue::from(resolved_at)));
    }
    if let Some(parent_id) = &comment.parent_id {
        fields.push(("parentId", JsValue::from(parent_id.clone())));
    }
    if let Some(time_start) = comment.time_start {
        fields.push(("timeStart", JsValue::from(time_start)));
    }
    if let Some(time_end) = comment.time_end {
        fields.push(("timeEnd", JsValue::from(time_end)));
    }
    if let Some(ink) = &comment.ink {
        fields.push(("ink", ink.clone()));
    }
    if let Some(intent) = comment
        .intent
        .as_deref()
        .filter(|value| matches!(*value, "fix" | "keep" | "idea"))
    {
        fields.push(("intent", JsValue::from(intent)));
    }
    if let Some(targets) = &comment.targets {
        fields.push(("targets", targets.clone()));
    }
    if let Some(refs) = &comment.refs {
        fields.push(("refs", refs.clone()));
    }
    if let Some(review_id) = &comment.review_id {
        fields.push(("reviewId", JsValue::from(review_id.clone())));
    }
    JsValue::object(fields)
}

pub(crate) fn comments_json(comments: &[CanvasComment]) -> String {
    JsValue::Array(comments.iter().map(comment_json).collect()).to_json()
}

fn json_field(raw: Option<String>) -> Option<JsValue> {
    raw.and_then(|text| JsValue::from_jsonb(&text).ok())
}

pub(crate) fn chat_json(chat: &CanvasChat) -> JsValue {
    let mut fields: Vec<(&str, JsValue)> = Vec::new();
    fields.push(("id", JsValue::from(chat.id.clone())));
    fields.push(("canvasId", JsValue::from(chat.canvas_id.clone())));
    if let Some(thread_id) = &chat.thread_id {
        fields.push(("threadId", JsValue::from(thread_id.clone())));
    }
    fields.push(("from", JsValue::from(chat.from_name.clone())));
    if let Some(from_user_id) = &chat.from_user_id {
        fields.push(("fromUserId", JsValue::from(from_user_id.clone())));
    }
    if chat.agent {
        fields.push(("agent", JsValue::Bool(true)));
    }
    fields.push(("text", JsValue::from(chat.text.clone())));
    if let Some(context) = &chat.context {
        fields.push(("context", context.clone()));
    }
    if let Some(design) = &chat.design {
        fields.push(("design", design.clone()));
    }
    if let Some(plan) = &chat.plan {
        fields.push(("plan", plan.clone()));
    }
    if let Some(runner) = &chat.runner {
        fields.push(("runner", runner.clone()));
    }
    fields.push(("at", JsValue::from(chat.at)));
    if chat.for_agent {
        fields.push(("forAgent", JsValue::Bool(true)));
    }
    if let Some(target_agent) = &chat.target_agent {
        fields.push((
            "targetAgent",
            JsValue::from(canonical_agent_name(target_agent)),
        ));
    }
    if let Some(claimed_by) = &chat.claimed_by {
        fields.push(("claimedBy", JsValue::from(canonical_agent_name(claimed_by))));
    }
    if let Some(claimed_at) = chat.claimed_at {
        fields.push(("claimedAt", JsValue::from(claimed_at)));
    }
    if let Some(answered_at) = chat.answered_at {
        fields.push(("answeredAt", JsValue::from(answered_at)));
    }
    if let Some(failed_at) = chat.failed_at {
        fields.push(("failedAt", JsValue::from(failed_at)));
    }
    if let Some(failure_reason) = &chat.failure_reason {
        fields.push(("failureReason", JsValue::from(failure_reason.clone())));
    }
    JsValue::object(fields)
}

pub(crate) fn chats_json(chat: &[CanvasChat]) -> String {
    JsValue::Array(chat.iter().map(chat_json).collect()).to_json()
}

fn parse_chats(rows: &[Row]) -> Result<Vec<CanvasChat>, Failure> {
    let mut chat = Vec::with_capacity(rows.len());
    for row in rows {
        chat.push(CanvasChat {
            id: text(row, "id")?,
            canvas_id: text(row, "canvas_id")?,
            thread_id: opt_text(row, "thread_id")?,
            from_name: text(row, "from_name")?,
            from_user_id: opt_text(row, "from_user_id")?,
            agent: column::<bool>(row, "agent")?,
            text: text(row, "text")?,
            context: json_field(opt_text(row, "context")?),
            design: json_field(opt_text(row, "design")?),
            plan: json_field(opt_text(row, "plan")?),
            runner: json_field(opt_text(row, "runner")?),
            at: column::<i64>(row, "at")?,
            for_agent: column::<bool>(row, "for_agent")?,
            target_agent: opt_text(row, "target_agent")?,
            claimed_by: opt_text(row, "claimed_by")?,
            claimed_at: opt_column::<i64>(row, "claimed_at")?,
            answered_at: opt_column::<i64>(row, "answered_at")?,
            failed_at: opt_column::<i64>(row, "failed_at")?,
            failure_reason: opt_text(row, "failure_reason")?,
        });
    }
    Ok(chat)
}

pub(crate) fn attach_chat(state: &mut CanvasState, rows: &[Row]) -> Result<(), Failure> {
    state.chat = parse_chats(rows)?;
    Ok(())
}

pub(crate) fn refusal_json_text(repairs: &Repairs) -> String {
    let codes = repairs.codes().into_iter().map(JsValue::from).collect();
    let value = JsValue::object(vec![
        (
            "error",
            JsValue::from("canvas needs repair before Rust can load it"),
        ),
        ("repairs", JsValue::Array(codes)),
    ]);
    value.to_json()
}

pub(crate) fn parse_base(rows: &[Vec<Row>], owner: bool) -> Result<LoadedCanvas, Failure> {
    if rows.len() < 14 {
        return Err("canvas load rows missing".into());
    }
    let Some(canvas) = rows[0].first() else {
        return Ok(LoadedCanvas::Missing);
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
    let frame_statuses = statuses_json(&statuses_of(raw_statuses, &mut repairs));

    let mut frames = Vec::with_capacity(rows[1].len());
    for row in &rows[1] {
        let approval = parse_jsonb(opt_text(row, "approval")?.as_deref(), &mut repairs);
        let lint = optional_text_jsonb(opt_text(row, "lint")?.as_deref(), &mut repairs);
        let checks = optional_text_jsonb(opt_text(row, "checks")?.as_deref(), &mut repairs);
        frames.push(CanvasFrame {
            id: text(row, "id")?,
            canvas_id: text(row, "canvas_id")?,
            page_id: opt_text(row, "page_id")?,
            name: text(row, "name")?,
            x: column::<f64>(row, "x")?,
            y: column::<f64>(row, "y")?,
            width: column::<f64>(row, "width")?,
            height: column::<f64>(row, "height")?,
            html: String::new(),
            created_at: column::<i64>(row, "created_at")?,
            updated_at: column::<i64>(row, "updated_at")?,
            updated_by: text(row, "updated_by")?,
            demo: opt_column::<bool>(row, "demo")?,
            hidden: opt_column::<bool>(row, "hidden")?,
            locked: opt_column::<bool>(row, "locked")?,
            z: opt_column::<f64>(row, "z")?,
            rotation: opt_column::<f64>(row, "rotation")?,
            approval,
            lint,
            checks,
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
    for frame in &mut frames {
        if let Some(body) = html.get(&frame.id) {
            frame.html = body.clone();
        }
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
        let code = optional_jsonb(row, "code", &mut repairs)?;
        let source = optional_jsonb(row, "source", &mut repairs)?;
        components.push(CanvasComponent {
            id: text(row, "id")?,
            name: text(row, "name")?,
            description: text(row, "description")?,
            template: text(row, "template")?,
            css: text(row, "css")?,
            raw_css: text(row, "raw_css")?,
            head,
            props,
            slots,
            rev: column::<i32>(row, "rev")?,
            main_frame_id: opt_text(row, "main_frame_id")?,
            code,
            source,
            history,
            created_at: column::<i64>(row, "created_at")?,
            updated_at: column::<i64>(row, "updated_at")?,
            updated_by: text(row, "updated_by")?,
        });
    }

    let guidelines = guidelines_of(&rows[6])?;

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
        tokens.push(CanvasToken {
            name: text(row, "name")?,
            token_type: text(row, "type")?,
            value: text(row, "value")?,
            themes,
            description: opt_text(row, "description")?,
            order: column::<f64>(row, "order")?,
            updated_at: column::<i64>(row, "updated_at")?,
            updated_by: text(row, "updated_by")?,
        });
    }

    let reviews = parse_reviews(&rows[10])?;
    let comments = parse_comments_window(&reviews, &rows[11], &mut repairs, owner)?;
    let library = library_of(&rows[12], &rows[13], &mut repairs)?;

    if (owner && repairs.blocks_owner()) || (!owner && repairs.any()) {
        return Ok(LoadedCanvas::Refused(repairs));
    }
    Ok(LoadedCanvas::State(Box::new(CanvasState {
        id,
        name,
        pages,
        guides_shown: guides.as_ref().is_some_and(JsValue::has_length),
        guides,
        tokens_shown: !tokens.is_empty(),
        compositions_shown: !compositions.is_empty(),
        token_themes,
        owner_id,
        link_access,
        published_at,
        description,
        category,
        copy_count,
        workspace_id,
        thumbnail_frame_id,
        created_at,
        updated_at,
        frame_statuses,
        frames,
        members,
        references,
        components,
        guidelines_shown: !guidelines.is_empty(),
        guidelines,
        skills,
        compositions,
        tokens,
        fonts: Vec::new(),
        comments,
        reviews,
        chat: Vec::new(),
        tasks: Vec::new(),
        feedback: Vec::new(),
        library,
        versions: Vec::new(),
        latest_versions: HashMap::new(),
        pending_versions: HashMap::new(),
    })))
}

fn guidelines_of(rows: &[Row]) -> Result<Vec<JsValue>, Failure> {
    let mut guidelines = Vec::with_capacity(rows.len());
    for row in rows {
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
    Ok(guidelines)
}

/// Whether guidelines, reviews or comments changed in Postgres since the
/// owner loaded its state: Node still writes those tables in the trial.
pub(crate) fn content_stale(
    state: &CanvasState,
    guideline_rows: &[Row],
    review_rows: &[Row],
    comment_rows: &[Row],
    task_rows: &[Row],
    feedback_rows: &[Row],
) -> Result<bool, Failure> {
    if guidelines_of(guideline_rows)? != state.guidelines {
        return Ok(true);
    }
    let reviews = parse_reviews(review_rows)?;
    if reviews.len() != state.reviews.len()
        || reviews
            .iter()
            .zip(&state.reviews)
            .any(|(fresh, kept)| fresh.id != kept.id || fresh.status != kept.status)
    {
        return Ok(true);
    }
    let mut repairs = Repairs::default();
    let comments = parse_comments_window(&reviews, comment_rows, &mut repairs, true)?;
    if comments_json(&comments) != comments_json(&state.comments) {
        return Ok(true);
    }
    let tasks = crate::canvas_tasks::parse_tasks(task_rows)?;
    if crate::canvas_tasks::tasks_json(&tasks) != crate::canvas_tasks::tasks_json(&state.tasks) {
        return Ok(true);
    }
    let feedback = crate::canvas_feedback::parse_feedbacks(feedback_rows)?;
    Ok(crate::canvas_feedback::feedbacks_json(&feedback)
        != crate::canvas_feedback::feedbacks_json(&state.feedback))
}

pub(crate) fn attach_history(
    state: &mut CanvasState,
    version_rows: &[Row],
    latest_rows: &[Row],
    pending_rows: &[Row],
) -> Result<(), Failure> {
    let mut versions = Vec::with_capacity(version_rows.len());
    for row in version_rows {
        versions.push(VersionRow {
            id: text(row, "id")?,
            frame_id: text(row, "frame_id")?,
            canvas_id: text(row, "canvas_id")?,
            saved_at: column::<i64>(row, "saved_at")?,
            saved_by: text(row, "saved_by")?,
            saved_by_kind: opt_text(row, "saved_by_kind")?,
            run_id: opt_text(row, "run_id")?,
        });
    }
    state.versions = versions;

    let mut latest = HashMap::with_capacity(latest_rows.len());
    for row in latest_rows {
        latest.insert(
            text(row, "frame_id")?,
            LatestVersion {
                id: text(row, "id")?,
                saved_at: column::<i64>(row, "saved_at")?,
                html: text(row, "html")?,
                width: column::<f64>(row, "width")?,
                height: column::<f64>(row, "height")?,
                run_id: opt_text(row, "run_id")?,
            },
        );
    }
    state.latest_versions = latest;

    let mut pending: HashMap<String, HashSet<String>> = HashMap::new();
    for row in pending_rows {
        let Some(before) = opt_text(row, "before_version_id")? else {
            continue;
        };
        pending
            .entry(text(row, "frame_id")?)
            .or_default()
            .insert(before);
    }
    state.pending_versions = pending;
    Ok(())
}

/// The font library a canvas designs with (`fontsForCanvas`): its
/// workspace's fonts, or its owner's personal ones.
pub(crate) fn attach_fonts(
    state: &mut CanvasState,
    rows: &[Row],
    base_url: &str,
) -> Result<(), Failure> {
    let mut fonts = Vec::new();
    let workspace = state.workspace_id.as_deref().filter(|id| !id.is_empty());
    let owner = state.owner_id.as_deref().filter(|id| !id.is_empty());
    if workspace.is_none() && owner.is_none() {
        return Ok(());
    }
    for row in rows {
        let row_workspace: Option<String> = opt_text(row, "workspace_id")?;
        let row_owner: Option<String> = opt_text(row, "owner_id")?;
        let in_scope = match workspace {
            Some(workspace) => row_workspace.as_deref() == Some(workspace),
            None => row_workspace.is_none() && row_owner.as_deref() == owner,
        };
        if !in_scope {
            continue;
        }
        fonts.push(CustomFont {
            family: text(row, "family")?,
            weight: text(row, "weight")?,
            style: text(row, "style")?,
            format: text(row, "format")?,
            url: format!(
                "{}/a/{}.{}",
                base_url,
                text(row, "asset_id")?,
                text(row, "ext")?
            ),
            created_at: column::<i64>(row, "created_at")?,
        });
    }
    fonts.sort_by(|left, right| {
        collate_text(&left.family, &right.family)
            .then_with(|| collate_text(&left.weight, &right.weight))
            .then_with(|| left.created_at.cmp(&right.created_at))
    });
    state.fonts = fonts;
    Ok(())
}

fn collate_text(left: &str, right: &str) -> std::cmp::Ordering {
    crate::canvas_tokens::collate_names(&left.to_ascii_lowercase(), &right.to_ascii_lowercase())
        .then_with(|| left.cmp(right))
}

pub(crate) fn comments_route(
    review_rows: &[Row],
    comment_rows: &[Row],
) -> Result<CommentsRoute, Failure> {
    let mut repairs = Repairs::default();
    let reviews = parse_reviews(review_rows)?;
    let comments = parse_comments_window(&reviews, comment_rows, &mut repairs, false)?;
    if repairs.any() {
        return Ok(CommentsRoute::Refused(repairs));
    }
    Ok(CommentsRoute::Text(comments_json(&comments)))
}

fn parse_reviews(rows: &[Row]) -> Result<Vec<CanvasReview>, Failure> {
    rows.iter()
        .map(|row| {
            let status = opt_text(row, "status")?.unwrap_or_default();
            let status = if matches!(status.as_str(), "draft" | "sent" | "done") {
                status
            } else {
                "draft".to_owned()
            };
            let raw: serde_json::Value = serde_json::from_str(&text(row, "room_review")?)?;
            let raw_text = |key: &str| {
                raw.get(key)
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
            };
            let raw_int = |key: &str| raw.get(key).and_then(serde_json::Value::as_i64);
            Ok(CanvasReview {
                id: text(row, "id")?,
                canvas_id: raw_text("canvasId").unwrap_or_default(),
                page_id: raw_text("pageId").unwrap_or_default(),
                status,
                author_name: raw_text("authorName").unwrap_or_default(),
                author_user_id: raw_text("authorUserId"),
                created_at: raw_int("createdAt").unwrap_or(0),
                sent_at: raw_int("sentAt"),
                done_at: raw_int("doneAt"),
            })
        })
        .collect()
}

pub(crate) fn live_reviews(reviews: &[CanvasReview]) -> HashSet<String> {
    reviews
        .iter()
        .filter(|review| review.status != "done")
        .map(|review| review.id.clone())
        .collect()
}

fn parse_comments_window(
    reviews: &[CanvasReview],
    comment_rows: &[Row],
    repairs: &mut Repairs,
    all: bool,
) -> Result<Vec<CanvasComment>, Failure> {
    let live = live_reviews(reviews);
    let mut out: Vec<CanvasComment> = Vec::new();
    for row in comment_rows {
        let review_id = opt_text(row, "review_id")?;
        let outside =
            out.len() >= LOG_CAP && !review_id.as_ref().is_some_and(|id| live.contains(id));
        if outside && !all {
            continue;
        }
        // Node never reads nor repairs a comment past the window, so its damage
        // must not refuse the canvas.
        let mut ignored = Repairs::default();
        let repairs = if outside { &mut ignored } else { &mut *repairs };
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
        out.push(CanvasComment {
            id: text(row, "id")?,
            canvas_id: text(row, "canvas_id")?,
            frame_id,
            element_id,
            element_origin: optional_jsonb(row, "element_origin", repairs)?,
            selector,
            snippet: text(row, "snippet")?,
            page_id: opt_text(row, "page_id")?,
            x: opt_column::<f64>(row, "x")?,
            y: opt_column::<f64>(row, "y")?,
            from_name: text(row, "from_name")?,
            from_user_id: opt_text(row, "from_user_id")?,
            text: text(row, "text")?,
            at: column::<i64>(row, "at")?,
            for_agent: opt_column::<bool>(row, "for_agent")?.unwrap_or(false),
            target_agent: opt_text(row, "target_agent")?,
            claimed_by,
            claimed_at: opt_column::<i64>(row, "claimed_at")?,
            failed_at,
            failure_reason: opt_text(row, "failure_reason")?,
            resolved_by: opt_text(row, "resolved_by")?,
            resolved_at,
            parent_id: opt_text(row, "parent_id")?,
            time_start: opt_column::<f64>(row, "time_start")?,
            time_end: opt_column::<f64>(row, "time_end")?,
            ink: optional_jsonb(row, "ink", repairs)?,
            intent: opt_text(row, "intent")?,
            targets: optional_jsonb(row, "targets", repairs)?,
            refs: optional_jsonb(row, "refs", repairs)?,
            review_id,
        });
    }
    Ok(out)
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

pub(crate) type Status = (String, String, String, &'static str);

pub(crate) fn statuses_from_db(raw: Option<String>) -> Vec<Status> {
    let mut repairs = Repairs::default();
    statuses_of(raw, &mut repairs)
}

fn default_status(item: (&'static str, &'static str, &'static str, &'static str)) -> Status {
    (
        item.0.to_owned(),
        item.1.to_owned(),
        item.2.to_owned(),
        item.3,
    )
}

pub(crate) fn first_of_category(statuses: &[Status], category: &str) -> Status {
    if let Some(found) = statuses.iter().find(|status| status.3 == category) {
        return found.clone();
    }
    if let Some(found) = DEFAULT_FRAME_STATUSES
        .iter()
        .find(|status| status.3 == category)
    {
        return default_status(*found);
    }
    default_status(DEFAULT_FRAME_STATUSES[0])
}

pub(crate) fn approval_category(approval: &JsValue) -> String {
    if let Some(category) = approval.get("category")
        && category.truthy()
    {
        return category
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| "\0".to_owned());
    }
    match approval.get("status").and_then(JsValue::as_str) {
        Some("ready_for_dev") => "approved".to_owned(),
        Some("needs_review") => "review".to_owned(),
        _ => "draft".to_owned(),
    }
}

pub(crate) fn is_sign_off(category: &str) -> bool {
    matches!(category, "approved" | "done")
}

pub(crate) fn is_approved_approval(approval: &JsValue) -> bool {
    is_sign_off(&approval_category(approval))
}

pub(crate) fn is_reopened_approval(approval: &JsValue) -> bool {
    if !approval.truthy() {
        return false;
    }
    if matches!(approval.get("reopened"), Some(JsValue::Bool(true))) {
        return true;
    }
    let no_category = approval
        .get("category")
        .is_none_or(|category| !category.truthy());
    no_category && approval.get("status").and_then(JsValue::as_str) == Some("needs_review")
}

pub(crate) fn frame_status_of(approval: &JsValue, statuses: &[Status]) -> Status {
    let category = approval_category(approval);
    let own = approval
        .get("statusId")
        .and_then(JsValue::as_str)
        .and_then(|id| statuses.iter().find(|status| status.0 == id));
    if let Some(own) = own
        && own.3 == category
    {
        return own.clone();
    }
    first_of_category(statuses, &category)
}

pub(crate) fn find_frame_status(statuses: &[Status], query: &str) -> Option<Status> {
    let query = js_trim(query);
    if query.is_empty() {
        return None;
    }
    if let Some(found) = statuses.iter().find(|status| status.0 == query) {
        return Some(found.clone());
    }
    let lower = query.to_lowercase();
    if let Some(found) = statuses
        .iter()
        .find(|status| status.1.to_lowercase() == lower)
    {
        return Some(found.clone());
    }
    let category = match lower.as_str() {
        "ready_for_dev" => "approved",
        "needs_review" => "review",
        "draft" => "draft",
        "review" => "review",
        "approved" => "approved",
        "done" => "done",
        _ => return None,
    };
    Some(first_of_category(statuses, category))
}

pub(crate) fn requested_status(
    statuses: &[Status],
    status_id: Option<&str>,
    legacy_status: Option<&str>,
) -> Option<Status> {
    if let Some(id) = status_id {
        return statuses.iter().find(|status| status.0 == id).cloned();
    }
    match legacy_status {
        Some(status @ ("ready_for_dev" | "draft")) => find_frame_status(statuses, status),
        _ => None,
    }
}

pub(crate) fn clears_status(target: &Status, statuses: &[Status]) -> bool {
    target.0 == first_of_category(statuses, "draft").0
}

pub(crate) fn status_record_json(
    target: &Status,
    user_name: &str,
    user_id: &str,
    at: i64,
    frame_updated_at: i64,
) -> JsValue {
    let legacy = if is_sign_off(target.3) {
        "ready_for_dev"
    } else if target.3 == "review" {
        "needs_review"
    } else {
        "draft"
    };
    JsValue::object(vec![
        ("status", JsValue::from(legacy)),
        ("statusId", JsValue::from(target.0.clone())),
        ("category", JsValue::from(target.3)),
        ("approvedBy", JsValue::from(user_name)),
        ("approvedByUserId", JsValue::from(user_id)),
        ("approvedAt", JsValue::from(at)),
        ("approvedFrameUpdatedAt", JsValue::from(frame_updated_at)),
    ])
}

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

pub(crate) fn js_space(letter: char) -> bool {
    letter == '\u{feff}' || (letter.is_whitespace() && letter != '\u{85}')
}

pub(crate) fn js_trim(text: &str) -> &str {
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

pub(crate) fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(crate) fn canonical_agent_name(name: &str) -> String {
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

pub(crate) fn compare_stack(a: &CanvasFrame, b: &CanvasFrame) -> std::cmp::Ordering {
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

pub(crate) fn column<T>(row: &Row, name: &str) -> Result<T, Failure>
where
    T: for<'a> tokio_postgres::types::FromSql<'a>,
{
    Ok(row.try_get(name)?)
}

pub(crate) fn opt_column<T>(row: &Row, name: &str) -> Result<Option<T>, Failure>
where
    T: for<'a> tokio_postgres::types::FromSql<'a>,
{
    Ok(row.try_get(name)?)
}

pub(crate) fn text(row: &Row, name: &str) -> Result<String, Failure> {
    column(row, name)
}

pub(crate) fn opt_text(row: &Row, name: &str) -> Result<Option<String>, Failure> {
    opt_column(row, name)
}
