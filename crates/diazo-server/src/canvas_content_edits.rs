//! Guidelines, page media and comment rows applied to a copy of the owner's
//! canvas state (DIA-60-5): the rules of `server/actions.ts`, `server/store.ts`,
//! `server/elementIds.ts` and `shared/motionMedia.ts`, with the SQL steps that
//! commit them and the room messages and Node memory events sent once the
//! commit lands.

use std::collections::HashSet;

use serde_json::Value;
use tokio_postgres::Row;

use crate::{
    canvas_edits::{
        RouteActor, Step, canvas_touch, frame_updated_steps, js_string, jsonb_js, message_frame,
    },
    canvas_review_edits::ReviewAction,
    canvas_state::{
        CanvasChat, CanvasComment, CanvasFrame, CanvasState, canonical_agent_name, chat_json,
        chats_json, comment_json, frame_json, is_mark, js_len, js_space, js_trim,
    },
    canvas_tokens::{collate_names, tokens_css, tokens_markdown},
    database::Param,
    element_ids::{has_element_id, is_element_id, stamp_element_id},
    jsjson::JsValue,
    workspaces::random_id,
};

const GUIDELINE_UPSERT: &str = include_str!("../queries/canvas_content_guideline_upsert.sql");
const GUIDELINE_DELETE: &str = include_str!("../queries/canvas_content_guideline_delete.sql");
const GUIDELINE_VERSION_INSERT: &str =
    include_str!("../queries/canvas_content_guideline_version_insert.sql");
const GUIDELINE_VERSION_PRUNE: &str =
    include_str!("../queries/canvas_content_guideline_version_prune.sql");
const MEDIA_LIST: &str = include_str!("../queries/canvas_content_media_list.sql");
const MEDIA_UPSERT: &str = include_str!("../queries/canvas_content_scene_media_upsert.sql");
const MEDIA_DELETE: &str = include_str!("../queries/canvas_content_scene_media_delete.sql");
const COMMENT_UPSERT: &str = include_str!("../queries/canvas_edit_comment_upsert.sql");
const CHAT_UPSERT: &str = include_str!("../queries/canvas_edit_chat_upsert.sql");

pub(crate) const MAX_GUIDELINE_CHARS: usize = 24_000;
pub(crate) const MAX_GUIDELINE_DOCS: usize = 20;
pub(crate) const MAX_GUIDELINE_TITLE_CHARS: usize = 80;
pub(crate) const MAX_ELEMENT_SELECTOR_CHARS: usize = 1_000;
const COMMENT_WINDOW: usize = 100;
const MAX_MEDIA_DURATION_S: f64 = 600.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const FRAME_COMMENT_SELECTOR: &str = "body";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ContentKind {
    Json { read: bool },
    Markdown,
}

pub(crate) enum ContentOp {
    SetGuideline {
        name: String,
        body: Value,
        actor: RouteActor,
    },
    Styleguide,
    ListMedia {
        page_id: String,
    },
    SaveMedia {
        page_id: String,
        asset_id: String,
        body: Value,
    },
    DeleteMedia {
        page_id: String,
        media_id: String,
    },
    CreateFrameComment {
        frame_id: String,
        body: Value,
        actor: RouteActor,
        user_id: String,
        streaming: bool,
        mentioned: Option<String>,
        mentions: Vec<String>,
    },
    CreateCanvasComment {
        body: Value,
        user_name: String,
        user_id: String,
        actor_kind: &'static str,
        mentioned: Option<String>,
        mentions: Vec<String>,
    },
    Reply {
        comment_id: String,
        body: Value,
        user_name: String,
        user_id: String,
        actor_kind: &'static str,
        mentioned: Option<String>,
        mentions: Vec<String>,
    },
    ResolveComment {
        comment_id: String,
        by: String,
        user_id: String,
    },
    RetryComment {
        comment_id: String,
    },
    CommentPrecheck {
        check: CommentCheck,
    },
    MoveComment {
        comment_id: String,
        by: String,
        body: Value,
        streaming: bool,
    },
    ElementId {
        frame_id: String,
        body: Value,
        actor: RouteActor,
        streaming: bool,
    },
    Chat(ChatAction),
    Review(ReviewAction),
    Task(Box<crate::canvas_tasks::TaskAction>),
    Feedback(Box<crate::canvas_feedback::FeedbackAction>),
}

pub(crate) enum CommentCheck {
    Frame { frame_id: String },
    Canvas { body: Value },
    Reply { comment_id: String, body: Value },
    Retry { comment_id: String },
}

pub(crate) enum ChatAction {
    List,
    Waiting {
        agent_name: String,
        payer: Option<String>,
        runner: Option<String>,
        only: Option<Vec<String>>,
    },
    Take {
        agent_name: String,
        payer: Option<String>,
        runner: Option<String>,
        only: Option<Vec<String>>,
    },
    PostHuman {
        message: Box<CanvasChat>,
        reopen: Vec<String>,
    },
    AgentPost {
        from: String,
        text: String,
        thread_id: Option<String>,
        plan: Option<JsValue>,
        runner: Option<JsValue>,
    },
    DesignWaiting {
        id: String,
    },
    DesignTake {
        id: String,
        agent_name: String,
    },
    PlanDesign {
        id: String,
        design: JsValue,
    },
    HandDesign {
        id: String,
    },
    Answer {
        id: String,
    },
    Await {
        id: String,
    },
    Fail {
        id: String,
        reason: String,
    },
    RevisePlans {
        root_id: String,
        except_id: String,
    },
    Message {
        id: String,
    },
    Thread {
        root_id: String,
    },
    EditPlan {
        id: String,
        body: Value,
    },
    RemovePlanReference {
        id: String,
        screen: f64,
        library_id: String,
    },
    CancelPlan {
        id: String,
        by: String,
    },
    RetryAsk {
        id: String,
    },
    StopAsk {
        id: String,
        by: String,
        waiting: bool,
        plan_id: Option<String>,
    },
    LaunchPlan {
        id: String,
        launcher_name: String,
        launcher_user_id: String,
    },
}

impl ContentOp {
    pub(crate) fn is_read(&self) -> bool {
        match self {
            Self::Styleguide
            | Self::ListMedia { .. }
            | Self::CommentPrecheck { .. }
            | Self::Chat(
                ChatAction::List
                | ChatAction::Waiting { .. }
                | ChatAction::DesignWaiting { .. }
                | ChatAction::Message { .. }
                | ChatAction::Thread { .. },
            ) => true,
            Self::Task(task) => matches!(
                task.as_ref(),
                crate::canvas_tasks::TaskAction::Waiting { .. }
                    | crate::canvas_tasks::TaskAction::Board { .. }
            ),
            _ => false,
        }
    }

    pub(crate) fn needs_state(&self) -> bool {
        !matches!(
            self,
            Self::ListMedia { .. } | Self::SaveMedia { .. } | Self::DeleteMedia { .. }
        )
    }
}

pub(crate) enum ContentFailure {
    Invalid(String),
    NotFound(String),
    Forbidden(String),
    Conflict(String),
    Unavailable(String),
    Random,
}

pub(crate) struct ContentApplied {
    pub state: Option<CanvasState>,
    pub steps: Vec<Step>,
    pub body: String,
    pub kind: ContentKind,
    pub messages: Vec<String>,
    pub sync: Vec<String>,
}

/* ------------------------------------------------------------------ */
/* Small JavaScript-compatible helpers                                */
/* ------------------------------------------------------------------ */

fn text_param(value: &str) -> Param {
    Param::Text(value.to_owned())
}

fn bigint_param(value: i64) -> Param {
    Param::Bigint(value)
}

fn double_param(value: f64) -> Param {
    Param::Double(value)
}

fn nullable_text(value: Option<String>) -> Param {
    Param::NullableText(value)
}

fn nullable_double(value: Option<f64>) -> Param {
    Param::NullableDouble(value)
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

/// `String(value ?? '')`: missing and null become empty, everything else
/// follows JavaScript's string conversion.
fn js_string_or_empty(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js_string(value),
    }
}

fn field<'a>(body: &'a Value, key: &str) -> Option<&'a Value> {
    body.as_object()?.get(key)
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(number)) => number.as_f64().filter(|number| number.is_finite()),
        _ => None,
    }
}

/// `Number(value)` for guideline coordinates, plan sizes and screen indices.
pub(crate) fn js_to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(value)) => {
            if *value {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => parse_js_number(text),
        Some(array @ Value::Array(_)) => parse_js_number(&js_string(array)),
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn parse_js_number(raw: &str) -> f64 {
    let trimmed = js_trim(raw);
    if trimmed.is_empty() {
        return 0.0;
    }
    if trimmed == "Infinity" || trimmed == "+Infinity" {
        return f64::INFINITY;
    }
    if trimmed == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            if rest.is_empty() {
                return f64::NAN;
            }
            let mut value = 0.0;
            for digit in rest.chars() {
                let Some(n) = digit.to_digit(radix) else {
                    return f64::NAN;
                };
                value = value * f64::from(radix) + f64::from(n);
            }
            return value;
        }
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn collapse_space(text: &str) -> String {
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

fn clean_title(title: &str) -> String {
    slice_utf16(js_trim(&collapse_space(title)), MAX_GUIDELINE_TITLE_CHARS).to_owned()
}

fn valid_guideline_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    let first = bytes[0];
    (first.is_ascii_lowercase() || first.is_ascii_digit())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/* ------------------------------------------------------------------ */
/* Guidelines                                                         */
/* ------------------------------------------------------------------ */

fn guideline_doc_json(
    name: &str,
    markdown: &str,
    title: Option<&str>,
    updated_at: i64,
    updated_by: &str,
    x: Option<f64>,
    y: Option<f64>,
) -> JsValue {
    let mut fields = vec![
        ("name", JsValue::from(name)),
        ("markdown", JsValue::from(markdown)),
    ];
    if let Some(title) = title {
        fields.push(("title", JsValue::from(title)));
    }
    fields.push(("updatedAt", JsValue::from(updated_at)));
    fields.push(("updatedBy", JsValue::from(updated_by)));
    if let Some(x) = x {
        fields.push(("x", JsValue::from(x)));
    }
    if let Some(y) = y {
        fields.push(("y", JsValue::from(y)));
    }
    JsValue::object(fields)
}

fn doc_name(doc: &JsValue) -> String {
    doc.get("name")
        .and_then(JsValue::as_str)
        .unwrap_or("")
        .to_owned()
}

fn doc_markdown(doc: &JsValue) -> String {
    doc.get("markdown")
        .and_then(JsValue::as_str)
        .unwrap_or("")
        .to_owned()
}

fn doc_param_number(doc: &JsValue, key: &str) -> Option<f64> {
    match doc.get(key) {
        Some(JsValue::Number(number)) => Some(*number),
        _ => None,
    }
}

fn doc_param_text(doc: &JsValue, key: &str) -> Option<String> {
    doc.get(key).and_then(JsValue::as_str).map(str::to_owned)
}

fn guideline_upsert_step(canvas: &str, doc: &JsValue) -> Step {
    let updated_at = doc_param_number(doc, "updatedAt").unwrap_or(0.0) as i64;
    (
        GUIDELINE_UPSERT,
        vec![
            text_param(canvas),
            text_param(&doc_name(doc)),
            text_param(&doc_markdown(doc)),
            nullable_text(doc_param_text(doc, "title")),
            bigint_param(updated_at),
            text_param(&doc_param_text(doc, "updatedBy").unwrap_or_default()),
            nullable_double(doc_param_number(doc, "x")),
            nullable_double(doc_param_number(doc, "y")),
        ],
    )
}

fn guideline_version_steps(
    canvas: &str,
    name: &str,
    markdown: &str,
    by: &str,
    at: i64,
) -> Result<Vec<Step>, ContentFailure> {
    let id = random_id::<10>().map_err(|_| ContentFailure::Random)?;
    Ok(vec![
        (
            GUIDELINE_VERSION_INSERT,
            vec![
                text_param(&id),
                text_param(canvas),
                text_param(name),
                text_param(markdown),
                bigint_param(at),
                text_param(by),
            ],
        ),
        (
            GUIDELINE_VERSION_PRUNE,
            vec![text_param(canvas), text_param(name)],
        ),
    ])
}

fn guideline_message(name: &str, doc: Option<JsValue>, actor: &RouteActor) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("guidelines")),
        ("name", JsValue::from(name)),
        ("doc", doc.unwrap_or(JsValue::Null)),
        ("actor", actor.message_json()),
    ])
    .to_json()
}

fn guideline_sync(
    canvas: &str,
    name: &str,
    doc: Option<JsValue>,
    updated_at: Option<i64>,
) -> String {
    let mut fields = vec![
        ("kind", JsValue::from("guideline")),
        ("canvasId", JsValue::from(canvas)),
        ("name", JsValue::from(name)),
        ("doc", doc.unwrap_or(JsValue::Null)),
    ];
    if let Some(updated_at) = updated_at {
        fields.push(("updatedAt", JsValue::from(updated_at)));
    }
    JsValue::object(fields).to_json()
}

fn find_guideline(state: &CanvasState, name: &str) -> Option<usize> {
    state
        .guidelines
        .iter()
        .position(|doc| doc.get("name").and_then(JsValue::as_str) == Some(name))
}

fn place_guideline(state: &CanvasState, index: usize) -> (f64, f64) {
    if state.frames.is_empty() {
        return (120.0, 120.0 + (index as f64) * 380.0);
    }
    let min_x = state
        .frames
        .iter()
        .map(|frame| frame.x)
        .fold(f64::INFINITY, f64::min);
    let min_y = state
        .frames
        .iter()
        .map(|frame| frame.y)
        .fold(f64::INFINITY, f64::min);
    (min_x - 360.0 - 100.0, min_y + (index as f64) * 380.0)
}

fn ok_json() -> String {
    JsValue::object(vec![("ok", JsValue::Bool(true))]).to_json()
}

fn apply_set_guideline(
    next: &mut CanvasState,
    name: &str,
    body: &Value,
    actor: &RouteActor,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let has_markdown = body
        .as_object()
        .is_some_and(|map| map.contains_key("markdown"));
    if !has_markdown {
        let slug = js_trim(name).to_lowercase();
        let has_x = field(body, "x").is_some();
        let has_y = field(body, "y").is_some();
        let mut x = None;
        let mut y = None;
        if has_x || has_y {
            let px = js_to_number(field(body, "x"));
            let py = js_to_number(field(body, "y"));
            if !px.is_finite() || !py.is_finite() {
                return Err(ContentFailure::NotFound("not found".to_owned()));
            }
            x = Some(px);
            y = Some(py);
        }
        let title = match field(body, "title") {
            Some(Value::String(title)) => Some(clean_title(title)),
            _ => None,
        };
        if x.is_none() && title.is_none() {
            return Err(ContentFailure::NotFound("not found".to_owned()));
        }
        let Some(index) = find_guideline(next, &slug) else {
            return Err(ContentFailure::NotFound("not found".to_owned()));
        };
        let existing = &next.guidelines[index];
        let doc = guideline_doc_json(
            &doc_name(existing),
            &doc_markdown(existing),
            match title.as_deref() {
                Some("") => None,
                Some(value) => Some(value),
                None => existing.get("title").and_then(JsValue::as_str),
            },
            doc_param_number(existing, "updatedAt").unwrap_or(0.0) as i64,
            &doc_param_text(existing, "updatedBy").unwrap_or_default(),
            x.or_else(|| doc_param_number(existing, "x")),
            y.or_else(|| doc_param_number(existing, "y")),
        );
        let step = guideline_upsert_step(&next.id, &doc);
        next.guidelines[index] = doc.clone();
        let canvas = next.id.clone();
        return Ok(ContentApplied {
            state: Some(next.clone()),
            steps: vec![step],
            body: ok_json(),
            kind: ContentKind::Json { read: false },
            messages: vec![guideline_message(&slug, Some(doc.clone()), actor)],
            sync: vec![guideline_sync(&canvas, &slug, Some(doc), None)],
        });
    }
    let raw_markdown = js_string_or_empty(field(body, "markdown"));
    let markdown = js_trim(&raw_markdown.replace("\r\n", "\n")).to_owned();
    let slug = js_trim(name).to_lowercase();
    if !valid_guideline_slug(&slug) {
        return Err(ContentFailure::Invalid(format!(
            "invalid doc name “{name}” — use a lowercase slug like \"feature-image\" (a-z, 0-9, hyphens)"
        )));
    }
    if js_len(&markdown) > MAX_GUIDELINE_CHARS {
        return Err(ContentFailure::Invalid(format!(
            "doc is {} chars — the limit is {MAX_GUIDELINE_CHARS}",
            js_len(&markdown)
        )));
    }
    let title = match field(body, "title") {
        Some(Value::String(title)) => Some(clean_title(title)),
        _ => None,
    };
    let pos = match (field(body, "x"), field(body, "y")) {
        (Some(Value::Number(x)), Some(Value::Number(y))) => {
            match (
                x.as_f64().filter(|v| v.is_finite()),
                y.as_f64().filter(|v| v.is_finite()),
            ) {
                (Some(x), Some(y)) => Some((x, y)),
                _ => None,
            }
        }
        _ => None,
    };
    let canvas = next.id.clone();
    if markdown.is_empty() {
        let Some(index) = find_guideline(next, &slug) else {
            return Ok(ContentApplied {
                state: Some(next.clone()),
                steps: Vec::new(),
                body: JsValue::object(vec![
                    ("ok", JsValue::Bool(true)),
                    ("deleted", JsValue::Bool(true)),
                ])
                .to_json(),
                kind: ContentKind::Json { read: false },
                messages: Vec::new(),
                sync: Vec::new(),
            });
        };
        next.guidelines.remove(index);
        next.guidelines_shown = true;
        next.updated_at = now;
        let mut steps = vec![
            (
                GUIDELINE_DELETE,
                vec![text_param(&canvas), text_param(&slug)],
            ),
            canvas_touch(&canvas, now),
        ];
        steps.extend(guideline_version_steps(
            &canvas,
            &slug,
            "",
            &actor.name,
            now,
        )?);
        return Ok(ContentApplied {
            state: Some(next.clone()),
            steps,
            body: JsValue::object(vec![
                ("ok", JsValue::Bool(true)),
                ("deleted", JsValue::Bool(true)),
            ])
            .to_json(),
            kind: ContentKind::Json { read: false },
            messages: vec![guideline_message(&slug, None, actor)],
            sync: vec![guideline_sync(&canvas, &slug, None, Some(now))],
        });
    }
    let existing = find_guideline(next, &slug);
    if existing.is_none() && next.guidelines.len() >= MAX_GUIDELINE_DOCS {
        return Err(ContentFailure::Invalid(format!(
            "this canvas already has {MAX_GUIDELINE_DOCS} design guides — delete one first"
        )));
    }
    let doc = match existing {
        Some(index) => {
            let old = &next.guidelines[index];
            let doc = guideline_doc_json(
                &doc_name(old),
                &markdown,
                match title.as_deref() {
                    Some("") => None,
                    Some(value) => Some(value),
                    None => old.get("title").and_then(JsValue::as_str),
                },
                now,
                &actor.name,
                pos.map(|(x, _)| x).or_else(|| doc_param_number(old, "x")),
                pos.map(|(_, y)| y).or_else(|| doc_param_number(old, "y")),
            );
            next.guidelines[index] = doc.clone();
            doc
        }
        None => {
            let (x, y) = pos.unwrap_or_else(|| place_guideline(next, next.guidelines.len()));
            let doc = guideline_doc_json(
                &slug,
                &markdown,
                title.as_deref().filter(|value| !value.is_empty()),
                now,
                &actor.name,
                Some(x),
                Some(y),
            );
            next.guidelines.push(doc.clone());
            next.guidelines.sort_by(|left, right| {
                collate_names(
                    &doc_name(left).to_lowercase(),
                    &doc_name(right).to_lowercase(),
                )
            });
            doc
        }
    };
    next.guidelines_shown = true;
    next.updated_at = now;
    let mut steps = vec![
        guideline_upsert_step(&canvas, &doc),
        canvas_touch(&canvas, now),
    ];
    steps.extend(guideline_version_steps(
        &canvas,
        &slug,
        &markdown,
        &actor.name,
        now,
    )?);
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps,
        body: JsValue::object(vec![("ok", JsValue::Bool(true)), ("doc", doc.clone())]).to_json(),
        kind: ContentKind::Json { read: false },
        messages: vec![guideline_message(&slug, Some(doc.clone()), actor)],
        sync: vec![guideline_sync(&canvas, &slug, Some(doc), Some(now))],
    })
}

fn guideline_title(doc: &JsValue) -> String {
    if let Some(title) = doc.get("title").and_then(JsValue::as_str) {
        return title.to_owned();
    }
    let slug = doc.get("name").and_then(JsValue::as_str).unwrap_or("");
    let mut out = String::with_capacity(slug.len());
    let mut in_word = false;
    for letter in slug.chars() {
        if letter == '-' {
            out.push(' ');
            in_word = false;
        } else if letter.is_ascii_alphanumeric() || letter == '_' {
            if in_word {
                out.push(letter);
            } else {
                out.push(letter.to_ascii_uppercase());
                in_word = true;
            }
        } else {
            out.push(letter);
            in_word = false;
        }
    }
    out
}

fn styleguide_body(state: &CanvasState) -> String {
    let mut parts = vec![format!("# {} — styleguide", state.name)];
    if !state.tokens.is_empty() {
        let themes = crate::canvas_edits::theme_list(state.token_themes.as_ref());
        parts.push(format!(
            "## Design tokens\n\nUse these as CSS custom properties (`var(--name)`); the Tailwind v4 `@theme` block and plain CSS are at `/api/canvases/{}/tokens?format=tailwind|css`.",
            state.id
        ));
        parts.push(tokens_markdown(&state.tokens, &themes));
        parts.push(format!(
            "```css\n{}\n```",
            tokens_css(&state.tokens, &themes)
        ));
    }
    for doc in &state.guidelines {
        parts.push(format!(
            "## {}\n\n{}",
            guideline_title(doc),
            doc_markdown(doc)
        ));
    }
    let mut body = parts.join("\n\n");
    body.push('\n');
    body
}

/* ------------------------------------------------------------------ */
/* Page media (`shared/motionMedia.ts`)                               */
/* ------------------------------------------------------------------ */

pub(crate) struct ParsedMedia {
    pub kind: &'static str,
    pub trim_in: f64,
    pub trim_out: Option<f64>,
    pub cuts: JsValue,
    pub beats: Option<JsValue>,
    pub transcript: Option<JsValue>,
    pub generation: Option<JsValue>,
}

fn js_num(value: Option<&Value>, min: f64, max: f64) -> Option<f64> {
    match value {
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite() && *value >= min && *value <= max),
        _ => None,
    }
}

fn parse_word(value: &Value) -> Option<JsValue> {
    let object = value.as_object()?;
    let text_value = match object.get("text")? {
        Value::String(text) if (1..=200).contains(&js_len(text)) => text.clone(),
        _ => return None,
    };
    let start = js_num(object.get("start"), 0.0, MAX_MEDIA_DURATION_S)?;
    let end = js_num(object.get("end"), 0.0, MAX_MEDIA_DURATION_S)?;
    if end <= start {
        return None;
    }
    let mut fields = vec![
        ("text", JsValue::from(text_value)),
        ("start", JsValue::from(start)),
        ("end", JsValue::from(end)),
    ];
    if let Some(confidence) = js_num(object.get("confidence"), 0.0, 1.0) {
        fields.push(("confidence", JsValue::from(confidence)));
    }
    if let Some(Value::String(speaker)) = object.get("speaker")
        && js_len(speaker) <= 40
    {
        fields.push(("speaker", JsValue::from(speaker.clone())));
    }
    Some(JsValue::object(fields))
}

fn parse_transcript(input: &Value) -> Option<JsValue> {
    let object = input.as_object()?;
    let language = match object.get("language")? {
        Value::String(language) if (2..=16).contains(&js_len(language)) => language.clone(),
        _ => return None,
    };
    let words = object.get("words")?.as_array()?;
    if words.len() > 50_000 {
        return None;
    }
    let mut parsed_words = Vec::with_capacity(words.len());
    for word in words {
        parsed_words.push(parse_word(word)?);
    }
    let mut out = vec![
        ("language", JsValue::from(language)),
        ("words", JsValue::Array(parsed_words)),
    ];
    if let Some(speakers) = object.get("speakers") {
        let map = speakers.as_object()?;
        if map.len() > 32 {
            return None;
        }
        let mut fields = Vec::with_capacity(map.len());
        for (key, value) in map {
            let Value::String(name) = value else {
                return None;
            };
            if !(1..=80).contains(&js_len(name)) || js_len(key) > 40 {
                return None;
            }
            fields.push((key.clone(), JsValue::from(name.clone())));
        }
        out.push(("speakers", JsValue::Object(fields)));
    }
    for key in ["engine", "model", "target", "provider", "jobId"] {
        if let Some(value) = object.get(key) {
            let Value::String(text) = value else {
                return None;
            };
            if js_len(text) > 80 {
                return None;
            }
            out.push((key, JsValue::from(text.clone())));
        }
    }
    Some(JsValue::object(out))
}

pub(crate) fn parse_media_body(body: &Value) -> Option<ParsedMedia> {
    let input = body.as_object()?;
    let kind = match input.get("kind")? {
        Value::String(kind) if kind == "video" => "video",
        Value::String(kind) if kind == "audio" => "audio",
        _ => return None,
    };
    let trim_in = js_num(input.get("trimIn"), 0.0, MAX_MEDIA_DURATION_S).unwrap_or(0.0);
    let trim_out = match input.get("trimOut") {
        None | Some(Value::Null) => None,
        other => js_num(other, 0.0, MAX_MEDIA_DURATION_S),
    };
    if trim_out.is_some_and(|trim_out| trim_out <= trim_in) {
        return None;
    }
    let mut cuts = Vec::new();
    if let Some(value) = input.get("cuts") {
        let items = value.as_array()?;
        if items.len() > 2000 {
            return None;
        }
        for item in items {
            let cut = item.as_object()?;
            let start = js_num(cut.get("start"), 0.0, MAX_MEDIA_DURATION_S)?;
            let end = js_num(cut.get("end"), 0.0, MAX_MEDIA_DURATION_S)?;
            if end <= start {
                return None;
            }
            cuts.push(JsValue::object(vec![
                ("start", JsValue::from(start)),
                ("end", JsValue::from(end)),
            ]));
        }
    }
    let beats = if let Some(value) = input.get("beats") {
        let beats = value.as_object()?;
        let markers = beats.get("markers")?.as_array()?;
        if markers.len() > 20_000 {
            return None;
        }
        let mut parsed = Vec::with_capacity(markers.len());
        for marker in markers {
            let at = js_num(Some(marker), 0.0, MAX_MEDIA_DURATION_S)?;
            parsed.push(JsValue::from(at));
        }
        let mut fields = vec![("markers", JsValue::Array(parsed))];
        if let Some(bpm) = js_num(beats.get("bpm"), 20.0, 400.0) {
            fields.push(("bpm", JsValue::from(bpm)));
        }
        Some(JsValue::object(fields))
    } else {
        None
    };
    let transcript = if let Some(value) = input.get("transcript") {
        Some(parse_transcript(value)?)
    } else {
        None
    };
    let generation = if let Some(value) = input.get("generation") {
        let generation = value.as_object()?;
        let provider = match generation.get("provider")? {
            Value::String(value) if js_len(value) <= 40 => value.clone(),
            _ => return None,
        };
        let model = match generation.get("model")? {
            Value::String(value) if js_len(value) <= 80 => value.clone(),
            _ => return None,
        };
        let mut fields = vec![
            ("provider", JsValue::from(provider)),
            ("model", JsValue::from(model)),
        ];
        if let Some(Value::String(prompt)) = generation.get("prompt")
            && js_len(prompt) <= 4000
        {
            fields.push(("prompt", JsValue::from(prompt.clone())));
        }
        if let Some(seed) = js_num(generation.get("seed"), 0.0, MAX_SAFE_INTEGER) {
            fields.push(("seed", JsValue::from(seed)));
        }
        if let Some(Value::Array(refs)) = generation.get("refs") {
            let valid = refs
                .iter()
                .all(|item| matches!(item, Value::String(text) if js_len(text) <= 200));
            if valid {
                fields.push((
                    "refs",
                    JsValue::Array(
                        refs.iter()
                            .map(|item| JsValue::from(item.as_str().unwrap_or("")))
                            .collect(),
                    ),
                ));
            }
        }
        for key in ["camera", "voice", "text", "style", "language"] {
            if let Some(Value::String(text)) = generation.get(key)
                && js_len(text) <= 4000
            {
                fields.push((key, JsValue::from(text.clone())));
            }
        }
        if let Some(cost) = js_num(generation.get("cost"), 0.0, 10_000.0) {
            fields.push(("cost", JsValue::from(cost)));
        }
        Some(JsValue::object(fields))
    } else {
        None
    };
    Some(ParsedMedia {
        kind,
        trim_in,
        trim_out,
        cuts: JsValue::Array(cuts),
        beats,
        transcript,
        generation,
    })
}

impl ParsedMedia {
    fn json_field(&self, value: Option<&JsValue>) -> Param {
        jsonb_js(value)
    }

    pub(crate) fn response_json(
        &self,
        id: &str,
        canvas: &str,
        page: &str,
        asset: &str,
        created_at: i64,
        updated_at: i64,
    ) -> JsValue {
        let mut fields = vec![
            ("id", JsValue::from(id)),
            ("canvasId", JsValue::from(canvas)),
            ("pageId", JsValue::from(page)),
            ("assetId", JsValue::from(asset)),
            ("kind", JsValue::from(self.kind)),
            ("trimIn", JsValue::from(self.trim_in)),
            (
                "trimOut",
                self.trim_out.map(JsValue::from).unwrap_or(JsValue::Null),
            ),
            ("cuts", self.cuts.clone()),
        ];
        if let Some(beats) = &self.beats {
            fields.push(("beats", beats.clone()));
        }
        if let Some(transcript) = &self.transcript {
            fields.push(("transcript", transcript.clone()));
        }
        if let Some(generation) = &self.generation {
            fields.push(("generation", generation.clone()));
        }
        fields.push(("createdAt", JsValue::from(created_at)));
        fields.push(("updatedAt", JsValue::from(updated_at)));
        JsValue::object(fields)
    }
}

pub(crate) fn media_row_json(row: &Row) -> Option<JsValue> {
    let mut fields = vec![
        ("id", JsValue::from(row.try_get::<_, String>("id").ok()?)),
        (
            "canvasId",
            JsValue::from(row.try_get::<_, String>("canvas_id").ok()?),
        ),
        (
            "pageId",
            JsValue::from(row.try_get::<_, String>("page_id").ok()?),
        ),
        (
            "assetId",
            JsValue::from(row.try_get::<_, String>("asset_id").ok()?),
        ),
        (
            "kind",
            JsValue::from(row.try_get::<_, String>("kind").ok()?),
        ),
        (
            "trimIn",
            JsValue::from(row.try_get::<_, f64>("trim_in").ok()?),
        ),
        (
            "trimOut",
            row.try_get::<_, Option<f64>>("trim_out")
                .ok()?
                .map(JsValue::from)
                .unwrap_or(JsValue::Null),
        ),
    ];
    let parse = |column: &str| -> Option<Option<JsValue>> {
        let raw: Option<String> = row.try_get(column).ok()?;
        match raw {
            None => Some(None),
            Some(text) => match JsValue::from_jsonb(&text).ok()? {
                JsValue::Null => Some(None),
                value => Some(Some(value)),
            },
        }
    };
    fields.push(("cuts", parse("cuts")?.unwrap_or(JsValue::Array(Vec::new()))));
    if let Some(beats) = parse("beats")? {
        fields.push(("beats", beats));
    }
    if let Some(transcript) = parse("transcript")? {
        fields.push(("transcript", transcript));
    }
    if let Some(generation) = parse("generation")? {
        fields.push(("generation", generation));
    }
    fields.push((
        "createdAt",
        JsValue::from(row.try_get::<_, i64>("created_at").ok()?),
    ));
    fields.push((
        "updatedAt",
        JsValue::from(row.try_get::<_, i64>("updated_at").ok()?),
    ));
    Some(JsValue::object(fields))
}

pub(crate) fn media_list_sql() -> &'static str {
    MEDIA_LIST
}

pub(crate) fn media_save_step(
    id: &str,
    canvas: &str,
    page: &str,
    asset: &str,
    body: &ParsedMedia,
    now: i64,
) -> Step {
    (
        MEDIA_UPSERT,
        vec![
            text_param(id),
            text_param(canvas),
            text_param(page),
            text_param(asset),
            text_param(body.kind),
            double_param(body.trim_in),
            nullable_double(body.trim_out),
            jsonb_js(Some(&body.cuts)),
            body.json_field(body.beats.as_ref()),
            body.json_field(body.transcript.as_ref()),
            body.json_field(body.generation.as_ref()),
            bigint_param(now),
            bigint_param(now),
        ],
    )
}

pub(crate) fn media_delete_step(canvas: &str, media_id: &str, page: &str) -> Step {
    (
        MEDIA_DELETE,
        vec![text_param(canvas), text_param(media_id), text_param(page)],
    )
}

/* ------------------------------------------------------------------ */
/* Comments                                                           */
/* ------------------------------------------------------------------ */

pub(crate) fn comment_message(comment: &JsValue) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("comment")),
        ("comment", comment.clone()),
    ])
    .to_json()
}

pub(crate) fn comments_sync(canvas: &str, comments: &[JsValue]) -> String {
    JsValue::object(vec![
        ("kind", JsValue::from("comments-updated")),
        ("canvasId", JsValue::from(canvas)),
        ("comments", JsValue::Array(comments.to_vec())),
    ])
    .to_json()
}

pub(crate) fn annotation_sync(
    canvas: &str,
    comment: Option<&JsValue>,
    frame: Option<&str>,
) -> String {
    let mut fields = vec![
        ("kind", JsValue::from("annotation")),
        ("canvasId", JsValue::from(canvas)),
    ];
    if let Some(comment) = comment {
        fields.push(("comment", comment.clone()));
    }
    if let Some(frame) = frame {
        fields.push(("frameId", JsValue::from(frame)));
    }
    JsValue::object(fields).to_json()
}

fn frame_notice_json(frame: &CanvasFrame) -> JsValue {
    JsValue::object(vec![
        ("id", JsValue::from(frame.id.clone())),
        ("canvasId", JsValue::from(frame.canvas_id.clone())),
        ("name", JsValue::from(frame.name.clone())),
        ("x", JsValue::from(frame.x)),
        ("y", JsValue::from(frame.y)),
        ("width", JsValue::from(frame.width)),
        ("height", JsValue::from(frame.height)),
        ("createdAt", JsValue::from(frame.created_at)),
        ("updatedAt", JsValue::from(frame.updated_at)),
        ("updatedBy", JsValue::from(frame.updated_by.clone())),
    ])
}

fn mentions_json(mentions: &[String]) -> JsValue {
    JsValue::Array(
        mentions
            .iter()
            .map(|id| JsValue::from(id.as_str()))
            .collect(),
    )
}

#[allow(clippy::too_many_arguments)]
fn comment_action_sync(
    canvas: &str,
    action: &str,
    comment: &JsValue,
    thread: &[JsValue],
    frame: Option<&CanvasFrame>,
    mentions: &[String],
    actor_kind: Option<&str>,
    by: Option<&str>,
    wake: bool,
) -> String {
    let mut fields = vec![
        ("kind", JsValue::from("comment-action")),
        ("canvasId", JsValue::from(canvas)),
        ("action", JsValue::from(action)),
        ("comment", comment.clone()),
        ("thread", JsValue::Array(thread.to_vec())),
    ];
    if let Some(actor_kind) = actor_kind {
        fields.push(("actorKind", JsValue::from(actor_kind)));
    }
    if let Some(frame) = frame {
        fields.push(("frame", frame_notice_json(frame)));
    }
    if !mentions.is_empty() {
        fields.push(("mentions", mentions_json(mentions)));
    }
    if let Some(by) = by {
        fields.push(("by", JsValue::from(by)));
    }
    if wake {
        fields.push(("wake", JsValue::Bool(true)));
    }
    JsValue::object(fields).to_json()
}

fn comment_thread_json(state: &CanvasState, root_id: &str) -> Vec<JsValue> {
    let mut thread: Vec<&CanvasComment> = state
        .comments
        .iter()
        .filter(|comment| comment.id == root_id || comment.parent_id.as_deref() == Some(root_id))
        .collect();
    thread.sort_by_key(|comment| comment.at);
    thread.iter().map(|comment| comment_json(comment)).collect()
}

fn canvas_facts_json(state: &CanvasState) -> JsValue {
    let mut fields = vec![
        ("id", JsValue::from(state.id.clone())),
        (
            "memberIds",
            JsValue::Array(
                state
                    .members
                    .iter()
                    .map(|id| JsValue::from(id.as_str()))
                    .collect(),
            ),
        ),
    ];
    if let Some(owner_id) = &state.owner_id {
        fields.push(("ownerId", JsValue::from(owner_id.as_str())));
    }
    if let Some(workspace_id) = &state.workspace_id {
        fields.push(("workspaceId", JsValue::from(workspace_id.as_str())));
    }
    JsValue::object(fields)
}

struct CanvasCommentInput {
    page_id: String,
    x: f64,
    y: f64,
    time: Option<(f64, f64)>,
    text: String,
}

fn parse_canvas_comment(
    state: &CanvasState,
    body: &Value,
    missing_page_is_conflict: bool,
) -> Result<CanvasCommentInput, ContentFailure> {
    let page_id = match field(body, "pageId") {
        Some(Value::String(page_id)) if state.pages.ids.iter().any(|id| id == page_id) => {
            page_id.clone()
        }
        _ if missing_page_is_conflict => {
            return Err(ContentFailure::Conflict(
                "page removed meanwhile".to_owned(),
            ));
        }
        _ => return Err(ContentFailure::Invalid("page not found".to_owned())),
    };
    let (Some(x), Some(y)) = (
        finite_number(field(body, "x")),
        finite_number(field(body, "y")),
    ) else {
        return Err(ContentFailure::Invalid(
            "x and y must be numbers".to_owned(),
        ));
    };
    let has_time = field(body, "timeStart").is_some() || field(body, "timeEnd").is_some();
    let time = if has_time {
        let start = finite_number(field(body, "timeStart"));
        let end = finite_number(field(body, "timeEnd"));
        match (start, end) {
            (Some(start), Some(end)) => Some((start, end)),
            _ => {
                return Err(ContentFailure::Invalid(
                    "timeStart/timeEnd must both be seconds on the page composition".to_owned(),
                ));
            }
        }
    } else {
        None
    };
    let text = js_trim(&js_string_or_empty(field(body, "text"))).to_owned();
    if text.is_empty() {
        return Err(ContentFailure::Invalid("empty text".to_owned()));
    }
    Ok(CanvasCommentInput {
        page_id,
        x,
        y,
        time,
        text,
    })
}

pub(crate) fn comment_upsert_step(comment: &CanvasComment) -> Step {
    let origin = comment
        .element_origin
        .as_ref()
        .filter(|value| **value != JsValue::Null)
        .map(JsValue::canonical);
    let ink = comment
        .ink
        .as_ref()
        .filter(|value| **value != JsValue::Null)
        .map(JsValue::canonical);
    let targets = comment
        .targets
        .as_ref()
        .filter(|value| **value != JsValue::Null)
        .map(JsValue::canonical);
    let refs = comment
        .refs
        .as_ref()
        .filter(|value| **value != JsValue::Null)
        .map(JsValue::canonical);
    (
        COMMENT_UPSERT,
        vec![
            text_param(&comment.id),
            text_param(&comment.canvas_id),
            nullable_text(comment.frame_id.clone()),
            nullable_text(comment.element_id.clone()),
            jsonb_js(origin.as_ref()),
            nullable_text(None),
            text_param(&comment.snippet),
            nullable_text(comment.page_id.clone()),
            nullable_double(comment.x),
            nullable_double(comment.y),
            text_param(&comment.from_name),
            nullable_text(comment.from_user_id.clone()),
            text_param(&comment.text),
            bigint_param(comment.at),
            Param::Bool(comment.for_agent),
            nullable_text(comment.target_agent.clone()),
            nullable_text(comment.claimed_by.clone()),
            Param::NullableBigint(comment.claimed_at),
            Param::NullableBigint(comment.failed_at),
            nullable_text(comment.failure_reason.clone()),
            nullable_text(comment.resolved_by.clone()),
            Param::NullableBigint(comment.resolved_at),
            nullable_text(comment.parent_id.clone()),
            nullable_double(comment.time_start),
            nullable_double(comment.time_end),
            jsonb_js(ink.as_ref()),
            nullable_text(comment.intent.clone()),
            jsonb_js(targets.as_ref()),
            jsonb_js(refs.as_ref()),
            nullable_text(comment.review_id.clone()),
        ],
    )
}

pub(crate) fn next_comment_at(state: &CanvasState, now: i64) -> i64 {
    let head = state.comments.first().map_or(0, |comment| comment.at);
    now.max(head.saturating_add(1))
}

pub(crate) fn insert_comment(state: &mut CanvasState, comment: CanvasComment) {
    state.comments.push(comment);
    state
        .comments
        .sort_by(|left, right| right.at.cmp(&left.at).then_with(|| left.id.cmp(&right.id)));
}

/// Whether a comment sits in Node's memory window: the newest 100, plus every
/// comment of a review not yet done.
pub(crate) fn window_comment_index(state: &CanvasState, id: &str) -> Option<usize> {
    let live: HashSet<&str> = state
        .reviews
        .iter()
        .filter(|review| review.status != "done")
        .map(|review| review.id.as_str())
        .collect();
    state
        .comments
        .iter()
        .enumerate()
        .find(|(index, comment)| {
            comment.id == id
                && (*index < COMMENT_WINDOW
                    || comment
                        .review_id
                        .as_deref()
                        .is_some_and(|review| live.contains(review)))
        })
        .map(|(index, _)| index)
}

pub(crate) fn window_comment<'a>(state: &'a CanvasState, id: &str) -> Option<&'a CanvasComment> {
    window_comment_index(state, id).map(|index| &state.comments[index])
}

fn is_canvas_comment(comment: &CanvasComment) -> bool {
    comment.frame_id.is_none()
        && comment.page_id.is_some()
        && comment.x.is_some()
        && comment.y.is_some()
}

pub(crate) fn empty_comment(
    id: String,
    canvas_id: &str,
    from: &str,
    from_user_id: &str,
    text: &str,
    at: i64,
) -> CanvasComment {
    CanvasComment {
        id,
        canvas_id: canvas_id.to_owned(),
        frame_id: None,
        element_id: None,
        element_origin: None,
        selector: None,
        snippet: String::new(),
        page_id: None,
        x: None,
        y: None,
        from_name: from.to_owned(),
        from_user_id: (!from_user_id.is_empty()).then(|| from_user_id.to_owned()),
        text: text.to_owned(),
        at,
        for_agent: false,
        target_agent: None,
        claimed_by: None,
        claimed_at: None,
        failed_at: None,
        failure_reason: None,
        resolved_by: None,
        resolved_at: None,
        parent_id: None,
        time_start: None,
        time_end: None,
        ink: None,
        intent: None,
        targets: None,
        refs: None,
        review_id: None,
    }
}

struct ElementAnchor {
    element_id: String,
    snippet: String,
    point: Option<(f64, f64)>,
    element_origin: Option<(f64, f64)>,
    /// Frame upsert, asset-ref rewrite, canvas stamp and room message when the
    /// element needed a fresh `data-doop-id`.
    steps: Vec<Step>,
    messages: Vec<String>,
}

struct EnsuredElement {
    id: String,
    steps: Vec<Step>,
    messages: Vec<String>,
}

fn element_origin_of(body: &Value, point: Option<(f64, f64)>) -> Option<(f64, f64)> {
    point?;
    let origin = field(body, "elementOrigin")?.as_object()?;
    let x = finite_number(origin.get("x"))?;
    let y = finite_number(origin.get("y"))?;
    Some((x, y))
}

fn frame_comment_point(body: &Value) -> Option<(f64, f64)> {
    let x = finite_number(field(body, "x"))?;
    let y = finite_number(field(body, "y"))?;
    Some((x, y))
}

fn ensure_element_id(
    next: &mut CanvasState,
    frame_index: usize,
    selector: &str,
    like: Option<&str>,
    actor: &RouteActor,
    now: i64,
    streaming: bool,
) -> Option<EnsuredElement> {
    if streaming {
        return None;
    }
    let frame = next.frames[frame_index].clone();
    let selector = slice_utf16(selector, MAX_ELEMENT_SELECTOR_CHARS);
    let (stamped_html, id) = stamp_element_id(&frame.html, selector, like)?;
    if stamped_html == frame.html {
        return Some(EnsuredElement {
            id,
            steps: Vec::new(),
            messages: Vec::new(),
        });
    }
    let mut updated = frame;
    updated.html = stamped_html;
    updated.updated_at = now.max(updated.updated_at.saturating_add(1));
    updated.updated_by = actor.name.clone();
    let mut steps = frame_updated_steps(&updated);
    steps.push(canvas_touch(&next.id, updated.updated_at));
    let message = message_frame("frame:updated", frame_json(&updated, None, ""), actor);
    next.updated_at = updated.updated_at;
    next.frames[frame_index] = updated;
    Some(EnsuredElement {
        id,
        steps,
        messages: vec![message],
    })
}

fn anchor_from_body(
    next: &mut CanvasState,
    frame_index: usize,
    body: &Value,
    actor: &RouteActor,
    now: i64,
    streaming: bool,
    anchor: &mut ElementAnchor,
) {
    let point = frame_comment_point(body);
    let origin = element_origin_of(body, point);
    let snippet = slice_utf16(&js_string_or_empty(field(body, "snippet")), 400).to_owned();
    let selector = js_trim(&js_string_or_empty(field(body, "selector"))).to_owned();
    let frame = next.frames[frame_index].clone();
    let element_id_input = match field(body, "elementId") {
        Some(Value::String(id)) if is_element_id(id) => Some(id.clone()),
        _ => None,
    };
    if let Some(id) = element_id_input
        && has_element_id(&frame.html, &id)
    {
        anchor.element_id = id;
        anchor.snippet = snippet;
        anchor.point = point;
        anchor.element_origin = origin;
        return;
    }
    let on_element = !selector.is_empty() && selector != FRAME_COMMENT_SELECTOR;
    if on_element {
        let like = (!snippet.is_empty()).then_some(snippet.as_str());
        if let Some(ensured) =
            ensure_element_id(next, frame_index, &selector, like, actor, now, streaming)
        {
            anchor.steps = ensured.steps;
            anchor.messages = ensured.messages;
            anchor.element_id = ensured.id;
            anchor.snippet = snippet;
            anchor.point = point;
            anchor.element_origin = origin;
            return;
        }
    }
    anchor.snippet = String::new();
    anchor.point = point;
}

#[allow(clippy::too_many_arguments)]
fn apply_frame_comment(
    next: &mut CanvasState,
    frame_id: &str,
    body: &Value,
    actor: &RouteActor,
    user_id: &str,
    streaming: bool,
    mentioned: Option<&str>,
    mentions: &[String],
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let text = js_trim(&js_string_or_empty(field(body, "text"))).to_owned();
    let Some(frame_index) = next.frames.iter().position(|frame| frame.id == frame_id) else {
        return Err(ContentFailure::NotFound(
            "frame not found or empty text".to_owned(),
        ));
    };
    if text.is_empty() {
        return Err(ContentFailure::NotFound(
            "frame not found or empty text".to_owned(),
        ));
    }
    let mut anchor = ElementAnchor {
        element_id: String::new(),
        snippet: String::new(),
        point: None,
        element_origin: None,
        steps: Vec::new(),
        messages: Vec::new(),
    };
    anchor_from_body(next, frame_index, body, actor, now, streaming, &mut anchor);
    let id = random_id::<8>().map_err(|_| ContentFailure::Random)?;
    let at = next_comment_at(next, now);
    let mut comment = empty_comment(id, &next.id, &actor.name, user_id, &text, at);
    comment.frame_id = Some(frame_id.to_owned());
    if !anchor.element_id.is_empty() {
        comment.element_id = Some(anchor.element_id);
    }
    comment.snippet = anchor.snippet;
    if let Some((x, y)) = anchor.point {
        comment.x = Some(x);
        comment.y = Some(y);
    }
    if let Some((x, y)) = anchor.element_origin {
        comment.element_origin = Some(JsValue::object(vec![
            ("x", JsValue::from(x)),
            ("y", JsValue::from(y)),
        ]));
    }
    if let Some(name) = mentioned {
        comment.for_agent = true;
        comment.target_agent = Some(name.to_owned());
    }
    let comment_json = comment_json(&comment);
    let root_id = comment.id.clone();
    let stamped = !anchor.steps.is_empty();
    let mut steps = anchor.steps;
    steps.push(comment_upsert_step(&comment));
    let mut messages = anchor.messages;
    messages.push(comment_message(&comment_json));
    insert_comment(next, comment);
    let canvas = next.id.clone();
    let thread = comment_thread_json(next, &root_id);
    let frame_notice = next
        .frames
        .iter()
        .find(|frame| frame.id == frame_id)
        .cloned();
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps,
        body: comment_json.to_json(),
        kind: ContentKind::Json { read: false },
        messages,
        sync: vec![
            annotation_sync(&canvas, Some(&comment_json), stamped.then_some(frame_id)),
            comment_action_sync(
                &canvas,
                "created",
                &comment_json,
                &thread,
                frame_notice.as_ref(),
                mentions,
                Some(actor.kind),
                None,
                false,
            ),
        ],
    })
}

#[allow(clippy::too_many_arguments)]
fn apply_canvas_comment(
    next: &mut CanvasState,
    body: &Value,
    user_name: &str,
    user_id: &str,
    actor_kind: &str,
    mentioned: Option<&str>,
    mentions: &[String],
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let input = parse_canvas_comment(next, body, true)?;
    if let Some((start, end)) = input.time {
        let duration = next
            .compositions
            .iter()
            .find(|composition| {
                composition.get("pageId").and_then(JsValue::as_str) == Some(input.page_id.as_str())
            })
            .and_then(|composition| match composition.get("duration") {
                Some(JsValue::Number(duration)) => Some(*duration),
                _ => None,
            });
        let sane = start >= 0.0 && end > start && duration.is_some_and(|duration| end <= duration);
        if !sane {
            return Err(ContentFailure::Conflict(
                "page removed meanwhile".to_owned(),
            ));
        }
    }
    let id = random_id::<8>().map_err(|_| ContentFailure::Random)?;
    let at = next_comment_at(next, now);
    let mut comment = empty_comment(id, &next.id, user_name, user_id, &input.text, at);
    comment.page_id = Some(input.page_id);
    comment.x = Some(input.x);
    comment.y = Some(input.y);
    if let Some((start, end)) = input.time {
        comment.time_start = Some(start);
        comment.time_end = Some(end);
    }
    if let Some(name) = mentioned {
        comment.for_agent = true;
        comment.target_agent = Some(name.to_owned());
    }
    let comment_json = comment_json(&comment);
    let root_id = comment.id.clone();
    let step = comment_upsert_step(&comment);
    insert_comment(next, comment);
    let canvas = next.id.clone();
    let thread = comment_thread_json(next, &root_id);
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps: vec![step],
        body: comment_json.to_json(),
        kind: ContentKind::Json { read: false },
        messages: vec![comment_message(&comment_json)],
        sync: vec![
            annotation_sync(&canvas, Some(&comment_json), None),
            comment_action_sync(
                &canvas,
                "created",
                &comment_json,
                &thread,
                None,
                mentions,
                Some(actor_kind),
                None,
                false,
            ),
        ],
    })
}

#[allow(clippy::too_many_arguments)]
fn apply_reply(
    next: &mut CanvasState,
    comment_id: &str,
    body: &Value,
    user_name: &str,
    user_id: &str,
    actor_kind: &str,
    mentioned: Option<&str>,
    mentions: &[String],
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let text = js_trim(&js_string_or_empty(field(body, "text"))).to_owned();
    let Some(found) = window_comment(next, comment_id).cloned() else {
        return Err(ContentFailure::NotFound("comment not found".to_owned()));
    };
    if text.is_empty() {
        return Err(ContentFailure::NotFound(
            "thread resolved or empty text".to_owned(),
        ));
    }
    let root = match &found.parent_id {
        Some(parent) => window_comment(next, parent).cloned(),
        None => Some(found.clone()),
    };
    let Some(root) = root else {
        return Err(ContentFailure::Conflict(
            "thread resolved meanwhile".to_owned(),
        ));
    };
    if root.resolved_at.is_some() {
        return Err(ContentFailure::Conflict(
            "thread resolved meanwhile".to_owned(),
        ));
    }
    let frame = if is_canvas_comment(&root) {
        None
    } else {
        let Some(frame_id) = root.frame_id.as_deref() else {
            return Err(ContentFailure::Conflict(
                "thread resolved meanwhile".to_owned(),
            ));
        };
        let Some(frame) = next.frames.iter().find(|frame| frame.id == frame_id) else {
            return Err(ContentFailure::Conflict(
                "thread resolved meanwhile".to_owned(),
            ));
        };
        Some(frame.clone())
    };
    let id = random_id::<8>().map_err(|_| ContentFailure::Random)?;
    let at = next_comment_at(next, now);
    let mut reply = empty_comment(id, &next.id, user_name, user_id, &text, at);
    reply.parent_id = Some(root.id.clone());
    reply.review_id = root.review_id.clone();
    if let Some(frame) = frame {
        reply.frame_id = Some(frame.id.clone());
        reply.element_id = root.element_id.clone();
        reply.snippet = root.snippet.clone();
        if let (Some(x), Some(y)) = (root.x, root.y) {
            reply.x = Some(x);
            reply.y = Some(y);
        }
        reply.element_origin = root.element_origin.clone();
    } else {
        // isCanvasComment already guarantees these.
        reply.page_id = root.page_id.clone();
        reply.x = root.x;
        reply.y = root.y;
    }
    if let Some(name) = mentioned {
        reply.for_agent = true;
        reply.target_agent = Some(name.to_owned());
    }
    let comment_json = comment_json(&reply);
    let step = comment_upsert_step(&reply);
    let root_id = root.id.clone();
    let frame_id = reply.frame_id.clone();
    insert_comment(next, reply);
    let canvas = next.id.clone();
    let thread = comment_thread_json(next, &root_id);
    let frame_notice = frame_id
        .as_deref()
        .and_then(|id| next.frames.iter().find(|frame| frame.id == id))
        .cloned();
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps: vec![step],
        body: comment_json.to_json(),
        kind: ContentKind::Json { read: false },
        messages: vec![comment_message(&comment_json)],
        sync: vec![
            annotation_sync(&canvas, Some(&comment_json), None),
            comment_action_sync(
                &canvas,
                "replied",
                &comment_json,
                &thread,
                frame_notice.as_ref(),
                mentions,
                Some(actor_kind),
                None,
                false,
            ),
        ],
    })
}

fn apply_resolve_comment(
    next: &mut CanvasState,
    comment_id: &str,
    by: &str,
    user_id: &str,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let Some(found) = window_comment_index(next, comment_id) else {
        return Err(ContentFailure::NotFound("comment not found".to_owned()));
    };
    if next.comments[found].resolved_at.is_some() {
        return Ok(ContentApplied {
            state: None,
            steps: Vec::new(),
            body: comment_json(&next.comments[found]).to_json(),
            kind: ContentKind::Json { read: false },
            messages: Vec::new(),
            sync: Vec::new(),
        });
    }
    let root_id = next.comments[found].id.clone();
    let root = next.comments[found].parent_id.is_none();
    let closing: Vec<usize> = if root {
        next.comments
            .iter()
            .enumerate()
            .filter(|(_, comment)| {
                comment.resolved_at.is_none()
                    && (comment.id == root_id
                        || comment.parent_id.as_deref() == Some(root_id.as_str()))
            })
            .map(|(index, _)| index)
            .collect()
    } else {
        vec![found]
    };
    if closing
        .iter()
        .any(|index| next.comments[*index].for_agent && !is_mark(&next.comments[*index]))
    {
        return Err(ContentFailure::Unavailable(
            "resolving an agent comment is not available yet".to_owned(),
        ));
    }
    let mut steps = Vec::new();
    let mut messages = Vec::new();
    let mut updated = Vec::new();
    for index in closing {
        let comment = &mut next.comments[index];
        comment.resolved_by = Some(by.to_owned());
        comment.resolved_at = Some(now);
        steps.push(comment_upsert_step(comment));
        let json = comment_json(comment);
        messages.push(comment_message(&json));
        updated.push(json);
    }
    let mut sync = vec![comments_sync(&next.id, &updated)];
    let mark = next.comments[found].clone();
    if is_mark(&mark) {
        crate::canvas_review_edits::settle_mark(
            next,
            &mark,
            by,
            user_id,
            now,
            &mut steps,
            &mut messages,
            &mut sync,
        );
    }
    let event_comment = comment_json(&next.comments[found]);
    let root_id = next.comments[found]
        .parent_id
        .clone()
        .unwrap_or_else(|| comment_id.to_owned());
    let thread = comment_thread_json(next, &root_id);
    let frame_notice = next.comments[found]
        .frame_id
        .as_deref()
        .and_then(|id| next.frames.iter().find(|frame| frame.id == id))
        .cloned();
    sync.push(comment_action_sync(
        &next.id,
        "resolved",
        &event_comment,
        &thread,
        frame_notice.as_ref(),
        &[],
        None,
        Some(by),
        false,
    ));
    let body = event_comment.to_json();
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps,
        body,
        kind: ContentKind::Json { read: false },
        messages,
        sync,
    })
}

fn apply_retry_comment(
    next: &mut CanvasState,
    comment_id: &str,
    _now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let Some(index) = window_comment_index(next, comment_id) else {
        return Err(ContentFailure::NotFound("comment not found".to_owned()));
    };
    if next.comments[index].resolved_at.is_some() {
        return Ok(ContentApplied {
            state: None,
            steps: Vec::new(),
            body: String::new(),
            kind: ContentKind::Json { read: false },
            messages: Vec::new(),
            sync: Vec::new(),
        });
    }
    if next.comments[index].failed_at.is_none() {
        let body = comment_json(&next.comments[index]).to_json();
        return Ok(ContentApplied {
            state: None,
            steps: Vec::new(),
            body,
            kind: ContentKind::Json { read: false },
            messages: Vec::new(),
            sync: Vec::new(),
        });
    }
    let root_id = {
        let comment = &mut next.comments[index];
        comment.claimed_by = None;
        comment.claimed_at = None;
        comment.failed_at = None;
        comment.failure_reason = None;
        comment
            .parent_id
            .clone()
            .unwrap_or_else(|| comment.id.clone())
    };
    let comment = &next.comments[index];
    let json = comment_json(comment);
    let step = comment_upsert_step(comment);
    let thread = comment_thread_json(next, &root_id);
    let canvas = next.id.clone();
    let mut sync = vec![annotation_sync(&canvas, Some(&json), None)];
    sync.push(comment_action_sync(
        &canvas,
        "retried",
        &json,
        &thread,
        None,
        &[],
        None,
        None,
        true,
    ));
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps: vec![step],
        body: json.to_json(),
        kind: ContentKind::Json { read: false },
        messages: vec![comment_message(&json)],
        sync,
    })
}

fn apply_comment_precheck(
    next: &CanvasState,
    check: &CommentCheck,
) -> Result<ContentApplied, ContentFailure> {
    let canvas = canvas_facts_json(next);
    let answer = match check {
        CommentCheck::Frame { frame_id } => {
            if !next.frames.iter().any(|frame| frame.id == *frame_id) {
                return Err(ContentFailure::NotFound(
                    "frame not found or empty text".to_owned(),
                ));
            }
            JsValue::object(vec![("canvas", canvas)])
        }
        CommentCheck::Canvas { body } => {
            parse_canvas_comment(next, body, false)?;
            JsValue::object(vec![("canvas", canvas)])
        }
        CommentCheck::Reply { comment_id, body } => {
            let text = js_trim(&js_string_or_empty(field(body, "text"))).to_owned();
            let found = window_comment(next, comment_id);
            let mut author_ids: Vec<String> = Vec::new();
            let mut open = false;
            if let Some(found) = found {
                let root = match &found.parent_id {
                    Some(parent) => window_comment(next, parent),
                    None => Some(found),
                };
                open = !text.is_empty()
                    && root.is_some_and(|root| {
                        root.resolved_at.is_none()
                            && (is_canvas_comment(root)
                                || root.frame_id.as_deref().is_some_and(|frame_id| {
                                    next.frames.iter().any(|frame| frame.id == frame_id)
                                }))
                    });
                let root_id = found.parent_id.clone().unwrap_or_else(|| found.id.clone());
                let mut thread: Vec<&CanvasComment> = next
                    .comments
                    .iter()
                    .filter(|comment| {
                        comment.id == root_id
                            || comment.parent_id.as_deref() == Some(root_id.as_str())
                    })
                    .collect();
                thread.sort_by_key(|comment| comment.at);
                for comment in thread {
                    if let Some(user_id) = &comment.from_user_id
                        && !user_id.is_empty()
                        && !author_ids.iter().any(|seen| seen == user_id)
                    {
                        author_ids.push(user_id.clone());
                    }
                }
            }
            JsValue::object(vec![
                ("canvas", canvas),
                ("exists", JsValue::Bool(found.is_some())),
                ("open", JsValue::Bool(open)),
                (
                    "authorIds",
                    JsValue::Array(
                        author_ids
                            .iter()
                            .map(|id| JsValue::from(id.as_str()))
                            .collect(),
                    ),
                ),
            ])
        }
        CommentCheck::Retry { comment_id } => {
            let comment = window_comment(next, comment_id);
            JsValue::object(vec![
                ("canvas", canvas),
                ("exists", JsValue::Bool(comment.is_some())),
                (
                    "failed",
                    JsValue::Bool(comment.is_some_and(|comment| {
                        comment.resolved_at.is_none() && comment.failed_at.is_some()
                    })),
                ),
            ])
        }
    };
    Ok(ContentApplied {
        state: None,
        steps: Vec::new(),
        body: answer.to_json(),
        kind: ContentKind::Json { read: true },
        messages: Vec::new(),
        sync: Vec::new(),
    })
}

fn apply_move_comment(
    next: &mut CanvasState,
    comment_id: &str,
    by: &str,
    body: &Value,
    streaming: bool,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    enum MoveTarget {
        Frame { frame: String, point: (f64, f64) },
        Page { page: String, point: (f64, f64) },
    }
    let Some(found) = window_comment_index(next, comment_id) else {
        return Err(ContentFailure::NotFound("comment not found".to_owned()));
    };
    if next.comments[found]
        .ink
        .as_ref()
        .is_some_and(JsValue::truthy)
    {
        return Err(ContentFailure::Invalid(
            "a mark stays where it was drawn".to_owned(),
        ));
    }
    let target = if let Some(Value::String(frame)) = field(body, "frameId") {
        let (Some(x), Some(y)) = (
            finite_number(field(body, "x")),
            finite_number(field(body, "y")),
        ) else {
            return Err(ContentFailure::Invalid(
                "x and y must be numbers".to_owned(),
            ));
        };
        MoveTarget::Frame {
            frame: frame.clone(),
            point: (x, y),
        }
    } else if let Some(Value::String(page)) = field(body, "pageId") {
        let (Some(x), Some(y)) = (
            finite_number(field(body, "x")),
            finite_number(field(body, "y")),
        ) else {
            return Err(ContentFailure::Invalid(
                "x and y must be numbers".to_owned(),
            ));
        };
        MoveTarget::Page {
            page: page.clone(),
            point: (x, y),
        }
    } else {
        return Err(ContentFailure::Invalid(
            "frameId or pageId required".to_owned(),
        ));
    };
    let root = match &next.comments[found].parent_id {
        Some(parent) => match window_comment_index(next, parent) {
            Some(index) => index,
            None => {
                return Err(ContentFailure::NotFound(
                    "frame or page not found".to_owned(),
                ));
            }
        },
        None => found,
    };
    let (
        frame_id,
        element_id,
        page_id,
        snippet,
        point,
        element_origin,
        anchor_steps,
        anchor_messages,
    ) = match target {
        MoveTarget::Frame { frame, point } => {
            let Some(frame_index) = next.frames.iter().position(|f| f.id == frame) else {
                return Err(ContentFailure::NotFound(
                    "frame or page not found".to_owned(),
                ));
            };
            let mut element_origin = element_origin_of(body, Some(point));
            let mut snippet =
                slice_utf16(&js_string_or_empty(field(body, "snippet")), 400).to_owned();
            let selector = match field(body, "selector") {
                Some(Value::String(selector)) => js_trim(selector).to_owned(),
                _ => String::new(),
            };
            let element_input = match field(body, "elementId") {
                Some(Value::String(id)) if is_element_id(id) => Some(id.clone()),
                _ => None,
            };
            let mut element_id =
                element_input.filter(|id| has_element_id(&next.frames[frame_index].html, id));
            let mut anchor_steps = Vec::new();
            let mut anchor_messages = Vec::new();
            if element_id.is_none() {
                let on_element = !selector.is_empty() && selector != FRAME_COMMENT_SELECTOR;
                let ensured = on_element.then(|| {
                    let actor = RouteActor {
                        name: by.to_owned(),
                        kind: "user",
                        run_id: None,
                        client_id: None,
                    };
                    let like = (!snippet.is_empty()).then_some(snippet.as_str());
                    ensure_element_id(next, frame_index, &selector, like, &actor, now, streaming)
                });
                match ensured.flatten() {
                    Some(ensured) => {
                        anchor_steps = ensured.steps;
                        anchor_messages = ensured.messages;
                        element_id = Some(ensured.id);
                    }
                    None => {
                        snippet.clear();
                        element_origin = None;
                    }
                }
            }
            (
                Some(frame),
                element_id,
                None,
                snippet,
                point,
                element_origin,
                anchor_steps,
                anchor_messages,
            )
        }
        MoveTarget::Page { page, point } => {
            if !next.pages.ids.contains(&page) {
                return Err(ContentFailure::NotFound(
                    "frame or page not found".to_owned(),
                ));
            }
            (
                None,
                None,
                Some(page),
                String::new(),
                point,
                None,
                Vec::new(),
                Vec::new(),
            )
        }
    };
    let root_id = next.comments[root].id.clone();
    let origin = element_origin
        .map(|(x, y)| JsValue::object(vec![("x", JsValue::from(x)), ("y", JsValue::from(y))]));
    let targets: Vec<usize> = next
        .comments
        .iter()
        .enumerate()
        .filter(|(_, comment)| {
            comment.id == root_id || comment.parent_id.as_deref() == Some(root_id.as_str())
        })
        .map(|(index, _)| index)
        .collect();
    let stamped = !anchor_steps.is_empty();
    let mut steps = anchor_steps;
    let mut messages = anchor_messages;
    let mut updated = Vec::new();
    let mut moved = String::new();
    for index in targets {
        let comment = &mut next.comments[index];
        comment.frame_id = frame_id.clone();
        comment.element_id = element_id.clone();
        comment.element_origin = origin.clone();
        comment.page_id = page_id.clone();
        comment.snippet = snippet.clone();
        comment.x = Some(point.0);
        comment.y = Some(point.1);
        steps.push(comment_upsert_step(comment));
        let json = comment_json(comment);
        messages.push(comment_message(&json));
        if index == root {
            moved = json.to_json();
        }
        updated.push(json);
    }
    let mut sync = Vec::new();
    if stamped {
        sync.push(annotation_sync(&next.id, None, frame_id.as_deref()));
    }
    sync.push(comments_sync(&next.id, &updated));
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps,
        body: moved,
        kind: ContentKind::Json { read: false },
        messages,
        sync,
    })
}

fn apply_element_id(
    next: &mut CanvasState,
    frame_id: &str,
    body: &Value,
    actor: &RouteActor,
    streaming: bool,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let selector = match field(body, "selector") {
        Some(Value::String(selector)) => js_trim(selector).to_owned(),
        _ => String::new(),
    };
    if selector.is_empty() || js_len(&selector) > MAX_ELEMENT_SELECTOR_CHARS {
        return Err(ContentFailure::Invalid("selector required".to_owned()));
    }
    let Some(frame_index) = next.frames.iter().position(|frame| frame.id == frame_id) else {
        return Err(ContentFailure::Conflict(
            "the element could not be found in the frame right now".to_owned(),
        ));
    };
    let snippet = match field(body, "snippet") {
        Some(Value::String(snippet)) => slice_utf16(snippet, 400),
        _ => "",
    };
    let like = (!snippet.is_empty()).then_some(snippet);
    let Some(ensured) =
        ensure_element_id(next, frame_index, &selector, like, actor, now, streaming)
    else {
        return Err(ContentFailure::Conflict(
            "the element could not be found in the frame right now".to_owned(),
        ));
    };
    let updated_at = next.frames[frame_index].updated_at;
    let body = JsValue::object(vec![
        ("elementId", JsValue::from(ensured.id)),
        ("frameUpdatedAt", JsValue::from(updated_at)),
    ])
    .to_json();
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps: ensured.steps,
        body,
        kind: ContentKind::Json { read: false },
        messages: ensured.messages,
        sync: vec![annotation_sync(&next.id, None, Some(frame_id))],
    })
}

/* ------------------------------------------------------------------ */
/* Chat                                                               */
/* ------------------------------------------------------------------ */

fn chat_message(chat: &CanvasChat) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("chat")),
        ("message", chat_json(chat)),
    ])
    .to_json()
}

fn chat_thread_id(chat: &CanvasChat) -> &str {
    chat.thread_id.as_deref().unwrap_or(&chat.id)
}

fn chat_json_text(chat: &CanvasChat) -> JsValue {
    chat_json(chat)
}

fn jsonb_canon(value: &Option<JsValue>) -> Option<JsValue> {
    value
        .as_ref()
        .filter(|value| **value != JsValue::Null)
        .map(JsValue::canonical)
}

fn chat_upsert_step(chat: &CanvasChat) -> Step {
    let context = jsonb_canon(&chat.context);
    let design = jsonb_canon(&chat.design);
    let plan = jsonb_canon(&chat.plan);
    let runner = chat
        .runner
        .as_ref()
        .filter(|value| **value != JsValue::Null)
        .map(JsValue::to_json);
    (
        CHAT_UPSERT,
        vec![
            text_param(&chat.id),
            text_param(&chat.canvas_id),
            nullable_text(chat.thread_id.clone()),
            text_param(&chat.from_name),
            nullable_text(chat.from_user_id.clone()),
            Param::Bool(chat.agent),
            text_param(&chat.text),
            jsonb_js(context.as_ref()),
            jsonb_js(design.as_ref()),
            jsonb_js(plan.as_ref()),
            nullable_text(runner),
            bigint_param(chat.at),
            Param::Bool(chat.for_agent),
            nullable_text(chat.target_agent.clone()),
            nullable_text(chat.claimed_by.clone()),
            Param::NullableBigint(chat.claimed_at),
            Param::NullableBigint(chat.answered_at),
            Param::NullableBigint(chat.failed_at),
            nullable_text(chat.failure_reason.clone()),
        ],
    )
}

fn next_chat_at(state: &CanvasState, now: i64) -> i64 {
    let head = state.chat.iter().map(|chat| chat.at).max().unwrap_or(0);
    now.max(head.saturating_add(1))
}

fn chat_index(state: &CanvasState, id: &str) -> Option<usize> {
    state.chat.iter().position(|chat| chat.id == id)
}

fn push_chat(state: &mut CanvasState, chat: CanvasChat) {
    state.chat.push(chat);
    state.chat.sort_by_key(|left| std::cmp::Reverse(left.at));
}

fn chat_runner_key(chat: &CanvasChat) -> String {
    let Some(JsValue::Object(fields)) = &chat.runner else {
        return String::new();
    };
    let field = |name: &str| {
        fields
            .iter()
            .find(|(key, _)| key == name)
            .and_then(|(_, value)| value.as_str())
            .unwrap_or("")
    };
    format!(
        "{}|{}|{}",
        field("provider"),
        field("model"),
        field("effort")
    )
}

fn waiting_chat_indices(
    state: &CanvasState,
    agent_name: &str,
    payer: Option<&str>,
    runner: Option<&str>,
    only: Option<&[String]>,
) -> Vec<usize> {
    state
        .chat
        .iter()
        .enumerate()
        .filter(|(_, chat)| {
            chat.for_agent
                && chat.design.is_none()
                && runner.is_none_or(|runner| chat_runner_key(chat) == runner)
                && chat.claimed_by.is_none()
                && chat.failed_at.is_none()
                && chat.answered_at.is_none()
                && canonical_agent_name(chat.target_agent.as_deref().unwrap_or("Diazo"))
                    == agent_name
                && payer.is_none_or(|payer| chat.from_user_id.as_deref().unwrap_or("") == payer)
                && only.is_none_or(|only| only.contains(&chat.id))
        })
        .map(|(index, _)| index)
        .collect()
}

fn design_waiting(chat: &CanvasChat) -> bool {
    chat.for_agent
        && chat.design.is_some()
        && chat.claimed_by.is_none()
        && chat.failed_at.is_none()
        && chat.answered_at.is_none()
}

fn set_plan_status(plan: &JsValue, status: &str) -> JsValue {
    let JsValue::Object(fields) = plan else {
        return plan.clone();
    };
    let mut next = fields.clone();
    if let Some((_, value)) = next.iter_mut().find(|(key, _)| key == "status") {
        *value = JsValue::from(status);
    } else {
        next.push(("status".to_owned(), JsValue::from(status)));
    }
    JsValue::Object(next)
}

fn open_plan(plan: &JsValue) -> bool {
    matches!(
        plan.get("status").and_then(JsValue::as_str),
        Some("proposed" | "approved")
    )
}

fn plan_status(plan: &JsValue) -> &str {
    plan.get("status")
        .and_then(JsValue::as_str)
        .unwrap_or("undefined")
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn clean_plan_text(value: Option<&Value>, max: usize) -> Option<String> {
    match value {
        Some(Value::String(text)) => {
            let clean = js_trim(text);
            if clean.is_empty() {
                None
            } else {
                Some(slice_utf16(clean, max).to_owned())
            }
        }
        _ => None,
    }
}

fn nullish<'a>(
    map: &'a serde_json::Map<String, Value>,
    first: &str,
    second: &str,
) -> Option<&'a Value> {
    match map.get(first) {
        None | Some(Value::Null) => map.get(second),
        Some(value) => Some(value),
    }
}

fn clean_plan_reference(value: &Value) -> Option<JsValue> {
    let raw = value.as_object()?;
    let canvas_id = clean_plan_text(nullish(raw, "canvas_id", "canvasId"), 60)?;
    let frame_id = clean_plan_text(nullish(raw, "frame_id", "frameId"), 60)?;
    let label = clean_plan_text(raw.get("label"), 120)?;
    let why = clean_plan_text(raw.get("why"), 300)?;
    let library_id = clean_plan_text(nullish(raw, "library_id", "libraryId"), 60)
        .unwrap_or_else(|| format!("{canvas_id}:{frame_id}"));
    let mut fields = vec![
        ("libraryId", JsValue::from(library_id)),
        ("canvasId", JsValue::from(canvas_id)),
        ("frameId", JsValue::from(frame_id)),
        ("label", JsValue::from(label)),
        ("why", JsValue::from(why)),
    ];
    if let Some(item_id) = clean_plan_text(nullish(raw, "item_id", "itemId"), 60) {
        fields.push(("itemId", JsValue::from(item_id)));
    }
    Some(JsValue::object(fields))
}

pub(crate) fn clean_plan_references(value: Option<&Value>) -> Vec<JsValue> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(clean_plan_reference)
                .take(8)
                .collect()
        })
        .unwrap_or_default()
}

fn clean_plan_screen(value: &Value) -> Option<JsValue> {
    let raw = value.as_object()?;
    let name = clean_plan_text(raw.get("name"), 120)?;
    let outline = clean_plan_text(raw.get("outline"), 2000)?;
    let width = js_to_number(raw.get("width"));
    let height = js_to_number(raw.get("height"));
    if !width.is_finite() || !height.is_finite() {
        return None;
    }
    let width = js_round(width).clamp(64.0, 8192.0);
    let height = js_round(height).clamp(64.0, 8192.0);
    let reuse: Vec<JsValue> = raw
        .get("reuse")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| clean_plan_text(Some(item), 300))
                .take(12)
                .map(JsValue::from)
                .collect()
        })
        .unwrap_or_default();
    let references = clean_plan_references(raw.get("references"));
    let mut fields = vec![
        ("name", JsValue::from(name)),
        ("outline", JsValue::from(outline)),
        ("width", JsValue::from(width)),
        ("height", JsValue::from(height)),
    ];
    if !reuse.is_empty() {
        fields.push(("reuse", JsValue::Array(reuse)));
    }
    if !references.is_empty() {
        fields.push(("references", JsValue::Array(references)));
    }
    Some(JsValue::object(fields))
}

fn clean_chat_plan(value: Option<&Value>) -> Option<JsValue> {
    let raw = value?.as_object()?;
    let summary = clean_plan_text(raw.get("summary"), 2000)?;
    let screens: Vec<JsValue> = raw
        .get("screens")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(clean_plan_screen)
                .take(12)
                .collect()
        })
        .unwrap_or_default();
    if screens.is_empty() {
        return None;
    }
    let questions: Vec<JsValue> = nullish(raw, "open_questions", "openQuestions")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| clean_plan_text(Some(item), 500))
                .take(8)
                .map(JsValue::from)
                .collect()
        })
        .unwrap_or_default();
    let mut fields = vec![
        ("summary", JsValue::from(summary)),
        ("screens", JsValue::Array(screens)),
    ];
    if !questions.is_empty() {
        fields.push(("openQuestions", JsValue::Array(questions)));
    }
    Some(JsValue::object(fields))
}

fn remove_plan_reference(plan: &JsValue, screen_index: usize, library_id: &str) -> Option<JsValue> {
    let JsValue::Object(fields) = plan else {
        return None;
    };
    let screens = fields
        .iter()
        .find(|(key, _)| key == "screens")
        .and_then(|(_, value)| value.as_array())?;
    let screen = screens.get(screen_index)?;
    let references = screen.get("references").and_then(JsValue::as_array)?;
    if !references
        .iter()
        .any(|reference| reference.get("libraryId").and_then(JsValue::as_str) == Some(library_id))
    {
        return None;
    }
    let remaining: Vec<JsValue> = references
        .iter()
        .filter(|reference| {
            reference.get("libraryId").and_then(JsValue::as_str) != Some(library_id)
        })
        .cloned()
        .collect();
    let next_screens: Vec<JsValue> = screens
        .iter()
        .enumerate()
        .map(|(index, screen)| {
            if index != screen_index {
                return screen.clone();
            }
            let JsValue::Object(mut fields) = screen.clone() else {
                return screen.clone();
            };
            if remaining.is_empty() {
                fields.retain(|(key, _)| key != "references");
            } else if let Some((_, value)) = fields.iter_mut().find(|(key, _)| key == "references")
            {
                *value = JsValue::Array(remaining.clone());
            } else {
                fields.push(("references".to_owned(), JsValue::Array(remaining.clone())));
            }
            JsValue::Object(fields)
        })
        .collect();
    let mut next_fields = fields.clone();
    for (key, value) in &mut next_fields {
        if key == "status" {
            *value = JsValue::from("approved");
        } else if key == "screens" {
            *value = JsValue::Array(next_screens.clone());
        }
    }
    Some(JsValue::Object(next_fields))
}

fn chat_thread_json(state: &CanvasState, root_id: &str) -> Vec<JsValue> {
    let mut thread: Vec<&CanvasChat> = state
        .chat
        .iter()
        .filter(|chat| chat_thread_id(chat) == root_id)
        .collect();
    thread.sort_by_key(|chat| chat.at);
    thread.iter().map(|chat| chat_json(chat)).collect()
}

fn chat_action_sync(
    canvas: &str,
    action: &str,
    message: &JsValue,
    thread: Option<&[JsValue]>,
    plan_message: Option<&JsValue>,
    plan_thread: Option<&[JsValue]>,
    by: Option<&str>,
) -> String {
    let mut fields = vec![
        ("kind", JsValue::from("chat-action")),
        ("canvasId", JsValue::from(canvas)),
        ("action", JsValue::from(action)),
        ("chatMessage", message.clone()),
    ];
    if let Some(thread) = thread {
        fields.push(("chatThread", JsValue::Array(thread.to_vec())));
    }
    if let Some(plan_message) = plan_message {
        fields.push(("planMessage", plan_message.clone()));
    }
    if let Some(plan_thread) = plan_thread {
        fields.push(("planThread", JsValue::Array(plan_thread.to_vec())));
    }
    if let Some(by) = by {
        fields.push(("by", JsValue::from(by)));
    }
    JsValue::object(fields).to_json()
}

fn launch_plan_value(
    plan: &JsValue,
    cards: &[crate::canvas_tasks::CanvasTask],
    launcher_name: &str,
    launcher_user_id: &str,
    now: i64,
) -> JsValue {
    let mut next = set_plan_status(plan, "launched");
    let set_or_push = |fields: &mut Vec<(String, JsValue)>, key: &str, value: JsValue| {
        if let Some((_, existing)) = fields.iter_mut().find(|(name, _)| name == key) {
            *existing = value;
        } else {
            fields.push((key.to_owned(), value));
        }
    };
    if let JsValue::Object(fields) = &mut next {
        let ids = JsValue::Array(
            cards
                .iter()
                .map(|card| JsValue::from(card.id.clone()))
                .collect(),
        );
        set_or_push(fields, "taskIds", ids);
        set_or_push(fields, "launchedBy", JsValue::from(launcher_name));
        set_or_push(fields, "launchedByUserId", JsValue::from(launcher_user_id));
        set_or_push(fields, "launchedAt", JsValue::from(now));
    }
    next
}

fn apply_chat_action(
    next: &mut CanvasState,
    action: &ChatAction,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    match action {
        ChatAction::List => Ok(ContentApplied {
            state: None,
            steps: Vec::new(),
            body: chats_json(&next.chat),
            kind: ContentKind::Json { read: true },
            messages: Vec::new(),
            sync: Vec::new(),
        }),
        ChatAction::Waiting {
            agent_name,
            payer,
            runner,
            only,
        } => {
            let waiting: Vec<JsValue> = waiting_chat_indices(
                next,
                agent_name,
                payer.as_deref(),
                runner.as_deref(),
                only.as_deref(),
            )
            .into_iter()
            .map(|index| chat_json_text(&next.chat[index]))
            .collect();
            Ok(ContentApplied {
                state: None,
                steps: Vec::new(),
                body: JsValue::Array(waiting).to_json(),
                kind: ContentKind::Json { read: true },
                messages: Vec::new(),
                sync: Vec::new(),
            })
        }
        ChatAction::Take {
            agent_name,
            payer,
            runner,
            only,
        } => {
            let pending = waiting_chat_indices(
                next,
                agent_name,
                payer.as_deref(),
                runner.as_deref(),
                only.as_deref(),
            );
            let mut steps = Vec::new();
            let mut messages = Vec::new();
            let mut taken = Vec::new();
            for index in pending {
                let chat = &mut next.chat[index];
                chat.claimed_by = Some(agent_name.clone());
                chat.claimed_at = Some(now);
                steps.push(chat_upsert_step(chat));
                let json = chat_json(chat);
                messages.push(chat_message(chat));
                taken.push(json);
            }
            taken.reverse();
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps,
                body: JsValue::Array(taken).to_json(),
                kind: ContentKind::Json { read: false },
                messages,
                sync: Vec::new(),
            })
        }
        ChatAction::PostHuman { message, reopen } => {
            let head = next.chat.iter().map(|chat| chat.at).max().unwrap_or(0);
            let mut message = message.as_ref().clone();
            message.at = message.at.max(head.saturating_add(1));
            let message = &message;
            let new_json = chat_json(message);
            let mut steps = vec![chat_upsert_step(message)];
            let mut messages = vec![chat_message(message)];
            push_chat(next, message.clone());
            for id in reopen {
                let Some(index) = chat_index(next, id) else {
                    continue;
                };
                let chat = &mut next.chat[index];
                chat.answered_at = None;
                chat.claimed_by = None;
                chat.claimed_at = None;
                steps.push(chat_upsert_step(chat));
                messages.push(chat_message(chat));
            }
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps,
                body: new_json.to_json(),
                kind: ContentKind::Json { read: false },
                messages,
                sync: Vec::new(),
            })
        }
        ChatAction::AgentPost {
            from,
            text,
            thread_id,
            plan,
            runner,
        } => {
            let clean = slice_utf16(js_trim(text), 4000).to_owned();
            if clean.is_empty() {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            let root = match thread_id {
                Some(thread_id) => match chat_index(next, thread_id) {
                    Some(index) => Some(chat_thread_id(&next.chat[index]).to_owned()),
                    None => {
                        return Ok(ContentApplied {
                            state: None,
                            steps: Vec::new(),
                            body: "null".to_owned(),
                            kind: ContentKind::Json { read: false },
                            messages: Vec::new(),
                            sync: Vec::new(),
                        });
                    }
                },
                None => None,
            };
            let id = random_id::<8>().map_err(|_| ContentFailure::Random)?;
            let chat = CanvasChat {
                id,
                canvas_id: next.id.clone(),
                thread_id: root,
                from_name: from.clone(),
                from_user_id: None,
                agent: true,
                text: clean,
                context: None,
                design: None,
                plan: plan.clone(),
                runner: runner.clone(),
                at: next_chat_at(next, now),
                for_agent: false,
                target_agent: None,
                claimed_by: None,
                claimed_at: None,
                answered_at: None,
                failed_at: None,
                failure_reason: None,
            };
            let json = chat_json(&chat);
            let step = chat_upsert_step(&chat);
            let message = chat_message(&chat);
            push_chat(next, chat);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: json.to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: Vec::new(),
            })
        }
        ChatAction::DesignWaiting { id } => {
            let body = chat_index(next, id)
                .filter(|index| design_waiting(&next.chat[*index]))
                .map(|index| chat_json_text(&next.chat[index]).to_json())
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
        ChatAction::DesignTake { id, agent_name } => {
            let Some(index) =
                chat_index(next, id).filter(|index| design_waiting(&next.chat[*index]))
            else {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            };
            let chat = &mut next.chat[index];
            chat.claimed_by = Some(agent_name.clone());
            chat.claimed_at = Some(now);
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: json.to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: Vec::new(),
            })
        }
        ChatAction::PlanDesign { id, design } => {
            let Some(index) = chat_index(next, id).filter(|index| {
                let chat = &next.chat[*index];
                chat.for_agent && chat.answered_at.is_none() && chat.failed_at.is_none()
            }) else {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            };
            let chat = &mut next.chat[index];
            chat.design = Some(design.clone());
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: json.to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: Vec::new(),
            })
        }
        ChatAction::HandDesign { id } => {
            let Some(index) = chat_index(next, id).filter(|index| {
                let chat = &next.chat[*index];
                chat.design.is_some() && chat.answered_at.is_none() && chat.failed_at.is_none()
            }) else {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            };
            let chat = &mut next.chat[index];
            chat.claimed_by = None;
            chat.claimed_at = None;
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: json.to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: Vec::new(),
            })
        }
        ChatAction::Answer { id } => {
            let Some(index) = chat_index(next, id) else {
                return Ok(chat_result(None, false, false));
            };
            if next.chat[index].answered_at.is_some() || next.chat[index].failed_at.is_some() {
                return Ok(chat_result(
                    Some(chat_json_text(&next.chat[index])),
                    false,
                    false,
                ));
            }
            let chat = &mut next.chat[index];
            chat.answered_at = Some(now);
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: JsValue::object(vec![("message", json), ("changed", JsValue::Bool(true))])
                    .to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: Vec::new(),
            })
        }
        ChatAction::Await { id } => {
            let Some(index) = chat_index(next, id) else {
                return Ok(chat_result(None, false, true));
            };
            if next.chat[index].answered_at.is_some() || next.chat[index].failed_at.is_some() {
                return Ok(chat_result(
                    Some(chat_json_text(&next.chat[index])),
                    false,
                    true,
                ));
            }
            let waited = next.chat[index].for_agent;
            let chat = &mut next.chat[index];
            chat.answered_at = Some(now);
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: JsValue::object(vec![("message", json), ("waited", JsValue::Bool(waited))])
                    .to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: Vec::new(),
            })
        }
        ChatAction::Fail { id, reason } => {
            let Some(index) = chat_index(next, id) else {
                return Ok(chat_result(None, false, false));
            };
            if next.chat[index].answered_at.is_some() {
                return Ok(chat_result(
                    Some(chat_json_text(&next.chat[index])),
                    false,
                    false,
                ));
            }
            let chat = &mut next.chat[index];
            chat.failed_at = Some(now);
            chat.failure_reason = Some(reason.clone());
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: JsValue::object(vec![("message", json), ("changed", JsValue::Bool(true))])
                    .to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: Vec::new(),
            })
        }
        ChatAction::RevisePlans { root_id, except_id } => {
            let targets: Vec<usize> = next
                .chat
                .iter()
                .enumerate()
                .filter(|(_, chat)| {
                    chat.id != *except_id
                        && chat_thread_id(chat) == root_id
                        && chat.plan.as_ref().is_some_and(open_plan)
                })
                .map(|(index, _)| index)
                .collect();
            if targets.is_empty() {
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
            let mut updated = Vec::new();
            for index in targets {
                let chat = &mut next.chat[index];
                if let Some(plan) = &chat.plan {
                    chat.plan = Some(set_plan_status(plan, "revised"));
                }
                let json = chat_json(chat);
                steps.push(chat_upsert_step(chat));
                messages.push(chat_message(chat));
                updated.push(json);
            }
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps,
                body: JsValue::Array(updated).to_json(),
                kind: ContentKind::Json { read: false },
                messages,
                sync: Vec::new(),
            })
        }
        ChatAction::EditPlan { id, body } => {
            let Some(index) = chat_index(next, id) else {
                return Err(ContentFailure::NotFound("plan not found".to_owned()));
            };
            let Some(plan) = next.chat[index].plan.clone() else {
                return Err(ContentFailure::NotFound("plan not found".to_owned()));
            };
            let Some(mut clean) = clean_chat_plan(field(body, "plan")) else {
                return Err(ContentFailure::Invalid("not a plan".to_owned()));
            };
            if !open_plan(&plan) {
                return Err(ContentFailure::Conflict(format!(
                    "plan is {}",
                    plan_status(&plan)
                )));
            }
            if let JsValue::Object(fields) = &mut clean {
                fields.push(("status".to_owned(), JsValue::from("approved")));
            }
            let chat = &mut next.chat[index];
            chat.plan = Some(clean);
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            let sync = chat_action_sync(&next.id, "plan-edited", &json, None, None, None, None);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: json.to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        ChatAction::RemovePlanReference {
            id,
            screen,
            library_id,
        } => {
            let Some(index) = chat_index(next, id) else {
                return Err(ContentFailure::NotFound(
                    "reference not found or plan is closed".to_owned(),
                ));
            };
            let Some(plan) = next.chat[index].plan.clone() else {
                return Err(ContentFailure::NotFound(
                    "reference not found or plan is closed".to_owned(),
                ));
            };
            if !open_plan(&plan) {
                return Err(ContentFailure::NotFound(
                    "reference not found or plan is closed".to_owned(),
                ));
            }
            let valid_index = screen.is_finite()
                && screen.fract() == 0.0
                && *screen >= 0.0
                && *screen <= usize::MAX as f64;
            let Some(updated) = valid_index
                .then(|| remove_plan_reference(&plan, *screen as usize, library_id))
                .flatten()
            else {
                return Err(ContentFailure::NotFound(
                    "reference not found or plan is closed".to_owned(),
                ));
            };
            let chat = &mut next.chat[index];
            chat.plan = Some(updated);
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            let sync = chat_action_sync(&next.id, "plan-referenced", &json, None, None, None, None);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: json.to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        ChatAction::CancelPlan { id, by } => {
            let Some(index) = chat_index(next, id) else {
                return Err(ContentFailure::NotFound("plan not found".to_owned()));
            };
            let Some(plan) = next.chat[index].plan.clone() else {
                return Err(ContentFailure::NotFound("plan not found".to_owned()));
            };
            if !open_plan(&plan) {
                return Err(ContentFailure::Conflict(format!(
                    "plan is {}",
                    plan_status(&plan)
                )));
            }
            let root_id = chat_thread_id(&next.chat[index]).to_owned();
            let chat = &mut next.chat[index];
            chat.plan = Some(set_plan_status(&plan, "canceled"));
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            let thread = chat_thread_json(next, &root_id);
            let sync = chat_action_sync(
                &next.id,
                "plan-canceled",
                &json,
                Some(&thread),
                None,
                None,
                Some(by),
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: json.to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        ChatAction::RetryAsk { id } => {
            let Some(index) = chat_index(next, id) else {
                return Err(ContentFailure::Conflict(
                    "ask is not waiting for a retry".to_owned(),
                ));
            };
            let eligible = {
                let chat = &next.chat[index];
                chat.for_agent && chat.answered_at.is_none() && chat.failed_at.is_some()
            };
            if !eligible {
                return Err(ContentFailure::Conflict(
                    "ask is not waiting for a retry".to_owned(),
                ));
            }
            let chat = &mut next.chat[index];
            chat.failed_at = None;
            chat.failure_reason = None;
            chat.claimed_by = None;
            chat.claimed_at = None;
            let json = chat_json(chat);
            let step = chat_upsert_step(chat);
            let message = chat_message(chat);
            let sync = chat_action_sync(&next.id, "ask-retried", &json, None, None, None, None);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: json.to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        ChatAction::StopAsk {
            id,
            by,
            waiting,
            plan_id,
        } => {
            let Some(index) = chat_index(next, id) else {
                return Err(ContentFailure::Conflict(
                    "ask is not waiting or running".to_owned(),
                ));
            };
            let eligible = {
                let chat = &next.chat[index];
                chat.for_agent
                    && chat.failed_at.is_none()
                    && (chat.answered_at.is_none() || *waiting)
            };
            if !eligible {
                return Err(ContentFailure::Conflict(
                    "ask is not waiting or running".to_owned(),
                ));
            }
            let reason = format!("Stopped by {by}.");
            let stopped_json = {
                let chat = &mut next.chat[index];
                chat.answered_at = None;
                chat.failed_at = Some(now);
                chat.failure_reason = Some(reason);
                chat_json(chat)
            };
            let stopped_step = chat_upsert_step(&next.chat[index]);
            let mut steps = vec![stopped_step];
            let mut messages = vec![chat_message(&next.chat[index])];
            let mut plan_message = None;
            let mut plan_thread = None;
            if *waiting
                && let Some(plan_id) = plan_id
                && let Some(plan_index) = chat_index(next, plan_id)
                && let Some(plan) = next.chat[plan_index].plan.clone()
                && open_plan(&plan)
            {
                let root_id = chat_thread_id(&next.chat[plan_index]).to_owned();
                let chat = &mut next.chat[plan_index];
                chat.plan = Some(set_plan_status(&plan, "canceled"));
                steps.push(chat_upsert_step(chat));
                messages.push(chat_message(chat));
                plan_message = Some(chat_json(chat));
                plan_thread = Some(chat_thread_json(next, &root_id));
            }
            let sync = chat_action_sync(
                &next.id,
                "ask-stopped",
                &stopped_json,
                None,
                plan_message.as_ref(),
                plan_thread.as_deref(),
                Some(by),
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps,
                body: stopped_json.to_json(),
                kind: ContentKind::Json { read: false },
                messages,
                sync: vec![sync],
            })
        }
        ChatAction::LaunchPlan {
            id,
            launcher_name,
            launcher_user_id,
        } => {
            let Some(index) = chat_index(next, id) else {
                return Err(ContentFailure::NotFound("plan not found".to_owned()));
            };
            let Some(plan) = next.chat[index].plan.clone() else {
                return Err(ContentFailure::NotFound("plan not found".to_owned()));
            };
            if !open_plan(&plan) {
                return Err(ContentFailure::Conflict(
                    "plan is no longer open".to_owned(),
                ));
            }
            let chat = next.chat[index].clone();
            let root_id = chat_thread_id(&chat).to_owned();
            let plan_value = crate::canvas_tasks::js_to_value(&plan);
            let screens = crate::canvas_tasks::plan_screens(&plan_value);
            let runner = chat.runner.as_ref().map(crate::canvas_tasks::js_to_value);
            let mut cards = Vec::new();
            let mut added = Vec::new();
            let mut steps = Vec::new();
            let mut messages = Vec::new();
            for screen in &screens {
                let title = crate::canvas_tasks::chat_plan_card_title(&plan_value, screen);
                let input = crate::canvas_tasks::AddCardInput {
                    title,
                    from: launcher_name.clone(),
                    agents: None,
                    attachments: None,
                    from_user_id: Some(launcher_user_id.clone()),
                    scope: None,
                    runner: runner.clone(),
                    references: screen.get("references").cloned(),
                    route: None,
                    held_task: None,
                };
                let result = crate::canvas_tasks::add_queued_card(next, input, now)?;
                if result.fresh {
                    steps.push(crate::canvas_tasks::task_upsert_step(
                        &next.id,
                        &result.task,
                    ));
                    messages.push(crate::canvas_tasks::task_message(&result.task));
                    added.push(result.task.clone());
                }
                cards.push(result.task);
            }
            if cards.is_empty() {
                return Err(ContentFailure::Conflict(
                    "plan is no longer open".to_owned(),
                ));
            }
            let updated_plan =
                launch_plan_value(&plan, &cards, launcher_name, launcher_user_id, now);
            next.chat[index].plan = Some(updated_plan);
            let plan_json = chat_json(&next.chat[index]);
            steps.push(chat_upsert_step(&next.chat[index]));
            messages.push(chat_message(&next.chat[index]));
            let names = crate::canvas_tasks::plan_screen_names(&plan_value);
            let listed = names
                .iter()
                .map(|name| format!("“{name}”"))
                .collect::<Vec<_>>()
                .join(", ");
            let confirmation_text = format!(
                "Go design — queued {} card{} on the board: {}. The plan above says where each one stands.",
                cards.len(),
                if cards.len() == 1 { "" } else { "s" },
                listed
            );
            let confirmation = CanvasChat {
                id: random_id::<8>().map_err(|_| ContentFailure::Random)?,
                canvas_id: next.id.clone(),
                thread_id: Some(root_id.clone()),
                from_name: chat.from_name.clone(),
                from_user_id: None,
                agent: true,
                text: slice_utf16(js_trim(&confirmation_text), 4000).to_owned(),
                context: None,
                design: None,
                plan: None,
                runner: None,
                at: next_chat_at(next, now),
                for_agent: false,
                target_agent: None,
                claimed_by: None,
                claimed_at: None,
                answered_at: None,
                failed_at: None,
                failure_reason: None,
            };
            steps.push(chat_upsert_step(&confirmation));
            messages.push(chat_message(&confirmation));
            push_chat(next, confirmation);
            let mut sync = Vec::new();
            if !added.is_empty() {
                sync.push(crate::canvas_tasks::queued_sync(
                    next,
                    &added,
                    Some(&root_id),
                ));
            }
            let thread = chat_thread_json(next, &root_id);
            sync.push(chat_action_sync(
                &next.id,
                "plan-launched",
                &plan_json,
                Some(&thread),
                None,
                None,
                Some(launcher_name),
            ));
            let body = JsValue::object(vec![
                ("message", plan_json),
                (
                    "cards",
                    JsValue::Array(cards.iter().map(crate::canvas_tasks::task_json).collect()),
                ),
            ])
            .to_json();
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps,
                body,
                kind: ContentKind::Json { read: false },
                messages,
                sync,
            })
        }
        ChatAction::Message { id } => {
            let body = chat_index(next, id)
                .map(|index| chat_json_text(&next.chat[index]).to_json())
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
        ChatAction::Thread { root_id } => {
            let mut thread: Vec<usize> = next
                .chat
                .iter()
                .enumerate()
                .filter(|(_, chat)| chat_thread_id(chat) == root_id)
                .map(|(index, _)| index)
                .collect();
            thread.sort_by(|left, right| next.chat[*left].at.cmp(&next.chat[*right].at));
            let messages: Vec<JsValue> = thread
                .into_iter()
                .map(|index| chat_json_text(&next.chat[index]))
                .collect();
            Ok(ContentApplied {
                state: None,
                steps: Vec::new(),
                body: JsValue::Array(messages).to_json(),
                kind: ContentKind::Json { read: true },
                messages: Vec::new(),
                sync: Vec::new(),
            })
        }
    }
}

fn chat_result(message: Option<JsValue>, changed: bool, waited: bool) -> ContentApplied {
    let message = message.unwrap_or(JsValue::Null);
    let body = if waited {
        JsValue::object(vec![("message", message), ("waited", JsValue::Bool(false))])
    } else {
        JsValue::object(vec![
            ("message", message),
            ("changed", JsValue::Bool(changed)),
        ])
    };
    ContentApplied {
        state: None,
        steps: Vec::new(),
        body: body.to_json(),
        kind: ContentKind::Json { read: false },
        messages: Vec::new(),
        sync: Vec::new(),
    }
}

/// Applies one content route to a copy of the owner's canvas state. Media
/// routes are handled by the owner task directly against Postgres.
pub(crate) fn apply_content_route(
    mut next: CanvasState,
    op: &ContentOp,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    match op {
        ContentOp::SetGuideline { name, body, actor } => {
            apply_set_guideline(&mut next, name, body, actor, now)
        }
        ContentOp::Styleguide => {
            let body = styleguide_body(&next);
            Ok(ContentApplied {
                state: None,
                steps: Vec::new(),
                body,
                kind: ContentKind::Markdown,
                messages: Vec::new(),
                sync: Vec::new(),
            })
        }
        ContentOp::CreateFrameComment {
            frame_id,
            body,
            actor,
            user_id,
            streaming,
            mentioned,
            mentions,
        } => apply_frame_comment(
            &mut next,
            frame_id,
            body,
            actor,
            user_id,
            *streaming,
            mentioned.as_deref(),
            mentions,
            now,
        ),
        ContentOp::CreateCanvasComment {
            body,
            user_name,
            user_id,
            actor_kind,
            mentioned,
            mentions,
        } => apply_canvas_comment(
            &mut next,
            body,
            user_name,
            user_id,
            actor_kind,
            mentioned.as_deref(),
            mentions,
            now,
        ),
        ContentOp::Reply {
            comment_id,
            body,
            user_name,
            user_id,
            actor_kind,
            mentioned,
            mentions,
        } => apply_reply(
            &mut next,
            comment_id,
            body,
            user_name,
            user_id,
            actor_kind,
            mentioned.as_deref(),
            mentions,
            now,
        ),
        ContentOp::ResolveComment {
            comment_id,
            by,
            user_id,
        } => apply_resolve_comment(&mut next, comment_id, by, user_id, now),
        ContentOp::RetryComment { comment_id } => apply_retry_comment(&mut next, comment_id, now),
        ContentOp::CommentPrecheck { check } => apply_comment_precheck(&next, check),
        ContentOp::MoveComment {
            comment_id,
            by,
            body,
            streaming,
        } => apply_move_comment(&mut next, comment_id, by, body, *streaming, now),
        ContentOp::ElementId {
            frame_id,
            body,
            actor,
            streaming,
        } => apply_element_id(&mut next, frame_id, body, actor, *streaming, now),
        ContentOp::Chat(action) => apply_chat_action(&mut next, action, now),
        ContentOp::Review(action) => {
            crate::canvas_review_edits::apply_review_action(&mut next, action, now)
        }
        ContentOp::Task(action) => crate::canvas_tasks::apply_task_action(next, action, now),
        ContentOp::Feedback(action) => {
            crate::canvas_feedback::apply_feedback_action(next, action, now)
        }
        ContentOp::ListMedia { .. }
        | ContentOp::SaveMedia { .. }
        | ContentOp::DeleteMedia { .. } => {
            unreachable!("media routes are handled directly")
        }
    }
}
