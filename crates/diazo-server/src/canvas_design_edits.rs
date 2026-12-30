//! Pages, ruler guides and design tokens applied to a copy of the owner's
//! canvas state (DIA-60-4): the rules of `server/actions.ts`, `server/store.ts`
//! and `shared/designTokens.ts`, with the SQL steps that commit them and the
//! room messages sent once the commit lands.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::{
    canvas_edits::{
        RouteActor, Step, asset_ids, js_string, jsonb_js, message_frame, owner_frame_steps,
        owner_token_upsert, theme_list, upsert_field,
    },
    canvas_fonts::with_library_faces,
    canvas_state::{
        CanvasFrame, CanvasState, CanvasToken, Pages, frame_json, js_len, js_trim, token_json,
    },
    canvas_tokens::{
        MAX_TOKEN_DESCRIPTION, MAX_TOKEN_THEMES, MAX_TOKENS, alias_of, clean_description,
        is_theme_name, is_token_name, is_token_type, normalize_token_name, normalize_token_value,
        rename_theme_attrs, rename_token_refs, theme_pairs, tokens_css, tokens_markdown,
        tokens_tailwind, uses_token,
    },
    database::Param,
    jsjson::JsValue,
    workspaces::random_id,
};

const FRAMES_FIRST_PAGE: &str = include_str!("../queries/canvas_edit_frames_first_page.sql");
const CANVAS_PAGES: &str = include_str!("../queries/canvas_edit_canvas_pages.sql");
const CANVAS_PAGES_ONLY: &str = include_str!("../queries/canvas_edit_canvas_pages_only.sql");
const CANVAS_GUIDES: &str = include_str!("../queries/canvas_edit_canvas_guides.sql");
const CANVAS_THEMES: &str = include_str!("../queries/canvas_edit_canvas_token_themes.sql");
const CANVAS_TOUCH: &str = include_str!("../queries/canvas_edit_canvas_touch.sql");
const TOKEN_DELETE: &str = include_str!("../queries/canvas_edit_token_delete.sql");
const FRAME_UPSERT: &str = include_str!("../queries/canvas_edit_frame_upsert.sql");
const FRAME_COPY_INSERT: &str = include_str!("../queries/canvas_edit_frame_copy_insert.sql");
const ASSET_INSERT: &str = include_str!("../queries/canvas_edit_asset_ref_insert.sql");
const COMPOSITION_INSERT: &str = include_str!("../queries/canvas_edit_composition_insert.sql");
const COMPOSITION_VERSIONS_PAGE_DELETE: &str =
    include_str!("../queries/canvas_edit_composition_versions_page_delete.sql");
const COMPOSITION_PAGE_DELETE: &str =
    include_str!("../queries/canvas_edit_composition_page_delete.sql");
const RENDER_JOBS_PAGE_DELETE: &str =
    include_str!("../queries/canvas_edit_render_jobs_page_delete.sql");
const SCENE_MEDIA_PAGE_DELETE: &str =
    include_str!("../queries/canvas_edit_scene_media_page_delete.sql");

const MAX_PAGES: usize = 100;
const MAX_LIBRARY_PAGES: usize = 1000;
const MAX_GUIDES: usize = 500;
const MAX_GUIDE_POSITION: f64 = 1_000_000.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TokenKind {
    Json,
    Css,
    Tailwind,
    Markdown,
}

impl TokenKind {
    pub(crate) fn content_type(self) -> &'static str {
        match self {
            Self::Json => "application/json; charset=utf-8",
            Self::Css | Self::Tailwind => "text/css; charset=utf-8",
            Self::Markdown => "text/markdown; charset=utf-8",
        }
    }
}

pub(crate) enum DesignOp {
    SetPages {
        body: Value,
        actor: RouteActor,
    },
    SetBackground {
        page_id: String,
        body: Value,
        actor: RouteActor,
    },
    SetFlowStart {
        page_id: String,
        body: Value,
        actor: RouteActor,
    },
    DuplicatePage {
        page_id: String,
        actor: RouteActor,
    },
    SetGuide {
        guide_id: String,
        body: Value,
        actor: RouteActor,
    },
    DeleteGuide {
        guide_id: String,
        actor: RouteActor,
    },
    GetTokens {
        kind: TokenKind,
    },
    SetTokenThemes {
        body: Value,
        actor: RouteActor,
    },
    CreateTokens {
        inputs: Vec<Value>,
        actor: RouteActor,
    },
    UpdateToken {
        name: String,
        body: Value,
        actor: RouteActor,
    },
    DeleteToken {
        name: String,
        actor: RouteActor,
    },
}

impl DesignOp {
    pub(crate) fn is_read(&self) -> bool {
        matches!(self, Self::GetTokens { .. })
    }
}

pub(crate) enum DesignFailure {
    Invalid(String),
    NotFound(&'static str),
    PagesStale(JsValue),
    Random,
}

struct DesignWrites<'a> {
    steps: &'a mut Vec<Step>,
    messages: &'a mut Vec<String>,
    thumbs: &'a mut Vec<String>,
}

pub(crate) struct DesignApplied {
    pub state: CanvasState,
    pub steps: Vec<Step>,
    pub body: String,
    pub messages: Vec<String>,
    pub kind: TokenKind,
    /// Frames restyled by a token or theme edit, whose Node thumbnails drop.
    pub thumbs: Vec<String>,
    /// The design fields Node memory follows in the canvas owner trial.
    pub sync: Option<String>,
}

/// Applies one public design route request to a copy of the canvas state.
pub(crate) fn apply_design_route(
    mut next: CanvasState,
    op: &DesignOp,
    now: i64,
) -> Result<DesignApplied, DesignFailure> {
    let mut steps = Vec::new();
    let mut messages = Vec::new();
    let mut thumbs = Vec::new();
    let (body, kind) = match op {
        DesignOp::SetPages { body, actor } => (
            apply_set_pages(&mut next, body, actor, now, &mut steps, &mut messages)?,
            TokenKind::Json,
        ),
        DesignOp::SetBackground {
            page_id,
            body,
            actor,
        } => (
            apply_set_background(
                &mut next,
                page_id,
                body,
                actor,
                now,
                &mut steps,
                &mut messages,
            )?,
            TokenKind::Json,
        ),
        DesignOp::SetFlowStart {
            page_id,
            body,
            actor,
        } => (
            apply_set_flow_start(
                &mut next,
                page_id,
                body,
                actor,
                now,
                &mut steps,
                &mut messages,
            )?,
            TokenKind::Json,
        ),
        DesignOp::DuplicatePage { page_id, actor } => (
            apply_duplicate_page(&mut next, page_id, actor, now, &mut steps, &mut messages)?,
            TokenKind::Json,
        ),
        DesignOp::SetGuide {
            guide_id,
            body,
            actor,
        } => (
            apply_set_guide(
                &mut next,
                guide_id,
                body,
                actor,
                now,
                &mut steps,
                &mut messages,
            )?,
            TokenKind::Json,
        ),
        DesignOp::DeleteGuide { guide_id, actor } => (
            apply_delete_guide(&mut next, guide_id, actor, &mut steps, &mut messages)?,
            TokenKind::Json,
        ),
        DesignOp::GetTokens { kind } => {
            let body = match kind {
                TokenKind::Json => tokens_json(&next),
                TokenKind::Css => tokens_css(&next.tokens, &state_themes(&next)),
                TokenKind::Tailwind => tokens_tailwind(&next.tokens, &state_themes(&next)),
                TokenKind::Markdown => tokens_markdown(&next.tokens, &state_themes(&next)),
            };
            (body, *kind)
        }
        DesignOp::SetTokenThemes { body, actor } => {
            let mut writes = DesignWrites {
                steps: &mut steps,
                messages: &mut messages,
                thumbs: &mut thumbs,
            };
            (
                apply_set_token_themes(&mut next, body, actor, now, &mut writes)?,
                TokenKind::Json,
            )
        }
        DesignOp::CreateTokens { inputs, actor } => {
            let mut writes = DesignWrites {
                steps: &mut steps,
                messages: &mut messages,
                thumbs: &mut thumbs,
            };
            (
                apply_create_tokens(&mut next, inputs, actor, now, &mut writes)?,
                TokenKind::Json,
            )
        }
        DesignOp::UpdateToken { name, body, actor } => {
            let mut writes = DesignWrites {
                steps: &mut steps,
                messages: &mut messages,
                thumbs: &mut thumbs,
            };
            (
                apply_update_token(&mut next, name, body, actor, now, &mut writes)?,
                TokenKind::Json,
            )
        }
        DesignOp::DeleteToken { name, actor } => {
            let mut writes = DesignWrites {
                steps: &mut steps,
                messages: &mut messages,
                thumbs: &mut thumbs,
            };
            (
                apply_delete_token(&mut next, name, actor, now, &mut writes)?,
                TokenKind::Json,
            )
        }
    };
    thumbs.sort();
    thumbs.dedup();
    /* Only what this edit changes: Node routes still write the other fields,
    and this copy of them may be older than Node's. */
    let sync = (!steps.is_empty()).then(|| {
        let list =
            |value: &Option<JsValue>| value.clone().unwrap_or_else(|| JsValue::Array(Vec::new()));
        let mut fields = vec![
            ("kind", JsValue::from("design")),
            ("canvasId", JsValue::from(next.id.clone())),
        ];
        match op {
            DesignOp::SetGuide { .. } | DesignOp::DeleteGuide { .. } => {
                fields.push(("guides", list(&next.guides)));
            }
            DesignOp::SetPages { .. }
            | DesignOp::SetBackground { .. }
            | DesignOp::SetFlowStart { .. }
            | DesignOp::DuplicatePage { .. } => {
                fields.push(("pages", next.pages.value.clone()));
                if next.guides_shown || next.guides.as_ref().is_some_and(JsValue::has_length) {
                    fields.push(("guides", list(&next.guides)));
                }
                fields.push(("updatedAt", JsValue::from(next.updated_at)));
            }
            _ => {
                fields.push(("tokenThemes", list(&next.token_themes)));
                fields.push(("tokens", tokens_value(&next)));
                fields.push(("updatedAt", JsValue::from(next.updated_at)));
            }
        }
        JsValue::object(fields).to_json()
    });
    Ok(DesignApplied {
        state: next,
        steps,
        body,
        messages,
        kind,
        thumbs,
        sync,
    })
}

fn invalid(message: impl Into<String>) -> DesignFailure {
    DesignFailure::Invalid(message.into())
}

fn theme_strings(value: Option<&JsValue>) -> Vec<String> {
    theme_list(value)
}

fn state_themes(state: &CanvasState) -> Vec<String> {
    theme_strings(state.token_themes.as_ref())
}

fn themes_json(themes: &[String]) -> JsValue {
    JsValue::Array(themes.iter().cloned().map(JsValue::from).collect())
}

fn tokens_json(state: &CanvasState) -> String {
    JsValue::Array(state.tokens.iter().map(token_json).collect()).to_json()
}

fn tokens_value(state: &CanvasState) -> JsValue {
    JsValue::Array(state.tokens.iter().map(token_json).collect())
}

fn pages_array(state: &CanvasState) -> Vec<JsValue> {
    state
        .pages
        .value
        .as_array()
        .map(<[JsValue]>::to_vec)
        .unwrap_or_default()
}

fn page_limit(state: &CanvasState) -> usize {
    if state.library.is_some() {
        MAX_LIBRARY_PAGES
    } else {
        MAX_PAGES
    }
}

fn page_limit_text(limit: usize) -> String {
    if limit >= 1000 {
        format!("{},{:03}", limit / 1000, limit % 1000)
    } else {
        limit.to_string()
    }
}

fn actor_message(actor: &RouteActor) -> JsValue {
    actor.message_json()
}

fn pages_message(pages: &JsValue, actor: &RouteActor) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("canvas:pages")),
        ("pages", pages.clone()),
        ("actor", actor_message(actor)),
    ])
    .to_json()
}

fn guide_message(id: &str, guide: Option<JsValue>, actor: &RouteActor) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("guide")),
        ("id", JsValue::from(id)),
        ("guide", guide.unwrap_or(JsValue::Null)),
        ("actor", actor_message(actor)),
    ])
    .to_json()
}

fn composition_null_message(page_id: &str, actor: &RouteActor) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("composition")),
        ("pageId", JsValue::from(page_id)),
        ("composition", JsValue::Null),
        ("actor", actor_message(actor)),
    ])
    .to_json()
}

fn tokens_message(state: &CanvasState, themes: JsValue, actor: &RouteActor) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("tokens")),
        ("tokens", tokens_value(state)),
        ("themes", themes),
        ("actor", actor_message(actor)),
    ])
    .to_json()
}

fn ok_json() -> String {
    JsValue::object(vec![("ok", JsValue::Bool(true))]).to_json()
}

fn page_id_of(page: &JsValue) -> Option<&str> {
    page.get("id").and_then(JsValue::as_str)
}

fn page_name_of(page: &JsValue) -> Option<&str> {
    page.get("name").and_then(JsValue::as_str)
}

/* ------------------------------------------------------------------ */
/* Pages                                                              */
/* ------------------------------------------------------------------ */

fn apply_set_pages(
    next: &mut CanvasState,
    body: &Value,
    actor: &RouteActor,
    now: i64,
    steps: &mut Vec<Step>,
    messages: &mut Vec<String>,
) -> Result<String, DesignFailure> {
    let limit = page_limit(next);
    let message = format!(
        "Provide 1–{} pages with unique IDs and names of up to 100 characters.",
        page_limit_text(limit)
    );
    let Some(Value::Array(pages)) = body.get("pages") else {
        return Err(invalid(message));
    };
    if pages.is_empty() || pages.len() > limit {
        return Err(invalid(message));
    }
    let mut seen: HashSet<&str> = HashSet::new();
    let mut clean: Vec<(String, String)> = Vec::with_capacity(pages.len());
    for page in pages {
        let Value::Object(source) = page else {
            return Err(invalid(message));
        };
        let Some(Value::String(id)) = source.get("id") else {
            return Err(invalid(message));
        };
        let Some(Value::String(name)) = source.get("name") else {
            return Err(invalid(message));
        };
        if js_trim(id).is_empty()
            || js_len(id) > 100
            || js_trim(name).is_empty()
            || js_len(name) > 100
        {
            return Err(invalid(message));
        }
        if !seen.insert(id.as_str()) {
            return Err(invalid(message));
        }
        clean.push((id.clone(), js_trim(name).to_owned()));
    }
    let current = pages_array(next);
    let expected_ok = match body.get("expectedPages") {
        Some(Value::Array(expected)) if expected.len() == current.len() => {
            expected.iter().zip(current.iter()).all(|(given, have)| {
                let Some(given) = given.as_object() else {
                    return false;
                };
                given.get("id").and_then(Value::as_str) == page_id_of(have)
                    && given.get("name").and_then(Value::as_str) == page_name_of(have)
            })
        }
        _ => false,
    };
    if !expected_ok {
        return Err(DesignFailure::PagesStale(next.pages.value.clone()));
    }
    let first_id = next
        .pages
        .ids
        .first()
        .cloned()
        .unwrap_or_else(|| format!("{}:page1", next.id));
    if next.frames.iter().any(|frame| {
        !seen.contains(
            frame
                .page_id
                .clone()
                .unwrap_or_else(|| first_id.clone())
                .as_str(),
        )
    }) {
        return Err(invalid(
            "Move the frames to another page before deleting this page.",
        ));
    }
    let mut merged = Vec::with_capacity(clean.len());
    for (id, name) in &clean {
        let mut fields = vec![
            ("id".to_owned(), JsValue::from(id.clone())),
            ("name".to_owned(), JsValue::from(name.clone())),
        ];
        if let Some(kept) = current
            .iter()
            .find(|page| page_id_of(page) == Some(id.as_str()))
        {
            if let Some(value) = kept.get("startFrameId").filter(|value| value.truthy()) {
                fields.push(("startFrameId".to_owned(), value.clone()));
            }
            if let Some(value) = kept.get("background").filter(|value| value.truthy()) {
                fields.push(("background".to_owned(), value.clone()));
            }
        }
        merged.push(JsValue::Object(fields));
    }
    let merged_value = JsValue::Array(merged);
    let ids: Vec<String> = clean.iter().map(|(id, _)| id.clone()).collect();

    let (guides_next, dropped_guides) = match &next.guides {
        Some(JsValue::Array(items)) => {
            let kept = |guide: &JsValue| {
                guide
                    .get("pageId")
                    .and_then(JsValue::as_str)
                    .is_some_and(|page| ids.iter().any(|id| id == page))
            };
            let dropped: Vec<JsValue> =
                items.iter().filter(|guide| !kept(guide)).cloned().collect();
            if dropped.is_empty() {
                (next.guides.clone(), dropped)
            } else {
                let remaining: Vec<JsValue> =
                    items.iter().filter(|guide| kept(guide)).cloned().collect();
                (
                    (!remaining.is_empty()).then_some(JsValue::Array(remaining)),
                    dropped,
                )
            }
        }
        _ => (next.guides.clone(), Vec::new()),
    };
    let dropped_compositions: Vec<JsValue> = next
        .compositions
        .iter()
        .filter(|comp| {
            !comp
                .get("pageId")
                .and_then(JsValue::as_str)
                .is_some_and(|page| ids.iter().any(|id| id == page))
        })
        .cloned()
        .collect();

    if !first_id.is_empty() {
        steps.push((FRAMES_FIRST_PAGE, vec![text(&next.id), text(&first_id)]));
    }
    steps.push((
        CANVAS_PAGES,
        vec![
            text(&next.id),
            jsonb_js(Some(&merged_value)),
            jsonb_js(guides_next.as_ref()),
            bigint(now),
        ],
    ));
    for comp in &dropped_compositions {
        let Some(page_id) = comp.get("pageId").and_then(JsValue::as_str) else {
            continue;
        };
        steps.extend(drop_composition_steps(&next.id, page_id));
    }

    messages.push(pages_message(&merged_value, actor));
    for guide in &dropped_guides {
        let id = guide.get("id").and_then(JsValue::as_str).unwrap_or("");
        messages.push(guide_message(id, None, actor));
    }
    for comp in &dropped_compositions {
        let page_id = comp.get("pageId").and_then(JsValue::as_str).unwrap_or("");
        messages.push(composition_null_message(page_id, actor));
    }

    if !first_id.is_empty() {
        for frame in &mut next.frames {
            if frame.page_id.is_none() {
                frame.page_id = Some(first_id.clone());
            }
        }
    }
    next.pages = Pages {
        value: merged_value.clone(),
        ids,
    };
    if !dropped_guides.is_empty() {
        next.guides_shown = true;
    }
    next.guides = guides_next;
    if !dropped_compositions.is_empty() {
        next.compositions_shown = true;
    }
    next.compositions.retain(|comp| {
        comp.get("pageId")
            .and_then(JsValue::as_str)
            .is_some_and(|page| {
                merged_value
                    .as_array()
                    .is_some_and(|pages| pages.iter().any(|p| page_id_of(p) == Some(page)))
            })
    });
    next.updated_at = now;
    Ok(merged_value.to_json())
}

fn drop_composition_steps(canvas: &str, page_id: &str) -> Vec<Step> {
    let params = || vec![text(canvas), text(page_id)];
    vec![
        (COMPOSITION_VERSIONS_PAGE_DELETE, params()),
        (COMPOSITION_PAGE_DELETE, params()),
        (RENDER_JOBS_PAGE_DELETE, params()),
        (SCENE_MEDIA_PAGE_DELETE, params()),
    ]
}

fn normalize_page_background(value: &Value) -> Option<String> {
    let Value::String(text) = value else {
        return None;
    };
    let trimmed = js_trim(text).to_lowercase();
    let hex = if trimmed.starts_with('#') {
        trimmed
    } else {
        format!("#{trimmed}")
    };
    let is_hex = |byte: u8| byte.is_ascii_hexdigit();
    let bytes = hex.as_bytes();
    if bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|byte| is_hex(*byte)) {
        return Some(hex);
    }
    if bytes.len() == 4 && bytes[0] == b'#' && bytes[1..].iter().all(|byte| is_hex(*byte)) {
        let c: Vec<char> = hex.chars().collect();
        return Some(format!("#{}{}{}{}{}{}", c[1], c[1], c[2], c[2], c[3], c[3]));
    }
    None
}

fn update_page(
    next: &mut CanvasState,
    page_id: &str,
    key: &str,
    value: Option<JsValue>,
) -> Vec<JsValue> {
    let pages: Vec<JsValue> = pages_array(next)
        .into_iter()
        .map(|page| {
            if page_id_of(&page) != Some(page_id) {
                return page;
            }
            let mut fields = match page {
                JsValue::Object(fields) => fields,
                _ => Vec::new(),
            };
            fields.retain(|(name, _)| name != key);
            if let Some(value) = &value
                && value.truthy()
            {
                fields.push((key.to_owned(), value.clone()));
            }
            JsValue::Object(fields)
        })
        .collect();
    next.pages.value = JsValue::Array(pages);
    pages_array(next)
}

fn apply_set_background(
    next: &mut CanvasState,
    page_id: &str,
    body: &Value,
    actor: &RouteActor,
    now: i64,
    steps: &mut Vec<Step>,
    messages: &mut Vec<String>,
) -> Result<String, DesignFailure> {
    let color = body.get("color");
    let background = match color {
        Some(Value::Null) => None,
        Some(value) => match normalize_page_background(value) {
            Some(background) => Some(background),
            None => {
                return Err(invalid(
                    "color must be a hex colour such as #f5f5f5, or null",
                ));
            }
        },
        None => {
            return Err(invalid(
                "color must be a hex colour such as #f5f5f5, or null",
            ));
        }
    };
    if !next.pages.ids.iter().any(|id| id == page_id) {
        return Err(DesignFailure::NotFound("page not found"));
    }
    let pages = update_page(next, page_id, "background", background.map(JsValue::from));
    let value = JsValue::Array(pages);
    steps.push((
        CANVAS_PAGES_ONLY,
        vec![text(&next.id), jsonb_js(Some(&value)), bigint(now)],
    ));
    messages.push(pages_message(&value, actor));
    next.updated_at = now;
    Ok(value.to_json())
}

fn apply_set_flow_start(
    next: &mut CanvasState,
    page_id: &str,
    body: &Value,
    actor: &RouteActor,
    now: i64,
    steps: &mut Vec<Step>,
    messages: &mut Vec<String>,
) -> Result<String, DesignFailure> {
    let frame_id = match body.get("frameId") {
        Some(Value::Null) => None,
        Some(Value::String(id)) => Some(id.clone()),
        _ => return Err(invalid("frameId must be a string or null")),
    };
    if !next.pages.ids.iter().any(|id| id == page_id) {
        return Err(DesignFailure::NotFound("page not found"));
    }
    if let Some(frame_id) = &frame_id {
        let Some(frame) = next.frames.iter().find(|frame| &frame.id == frame_id) else {
            return Err(invalid(format!("no frame {frame_id} on this canvas")));
        };
        let first_id = next.pages.ids.first().cloned().unwrap_or_default();
        if frame.page_id.clone().unwrap_or(first_id) != page_id {
            return Err(invalid("the start frame must be on the same page"));
        }
    }
    let pages = update_page(next, page_id, "startFrameId", frame_id.map(JsValue::from));
    let value = JsValue::Array(pages);
    steps.push((
        CANVAS_PAGES_ONLY,
        vec![text(&next.id), jsonb_js(Some(&value)), bigint(now)],
    ));
    messages.push(pages_message(&value, actor));
    next.updated_at = now;
    Ok(value.to_json())
}

/* ------------------------------------------------------------------ */
/* Duplicate page                                                     */
/* ------------------------------------------------------------------ */

fn slice_utf16(text: &str, max_units: usize) -> &str {
    let mut units = 0;
    let mut end = 0;
    for (index, letter) in text.char_indices() {
        let width = letter.len_utf16();
        if units + width > max_units {
            break;
        }
        units += width;
        end = index + letter.len_utf8();
    }
    &text[..end]
}

fn copy_page_name(name: &str, taken: &[String]) -> String {
    let mut n = 1usize;
    loop {
        let suffix = if n == 1 {
            " copy".to_owned()
        } else {
            format!(" copy {n}")
        };
        let keep = 100usize.saturating_sub(suffix.len());
        let base = slice_utf16(name, keep).trim_end_matches(crate::canvas_state::js_space);
        let candidate = format!("{base}{suffix}");
        if !taken.contains(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

fn stack_of(frame: &CanvasFrame) -> f64 {
    frame.z.unwrap_or(frame.created_at as f64)
}

fn split_targets(value: &str, ids: &HashMap<String, String>) -> String {
    let bytes = value.as_bytes();
    let mut out = String::with_capacity(value.len());
    let mut last = 0;
    let mut at = 0;
    while at < bytes.len() {
        let boundary = at == 0
            || value[..at]
                .chars()
                .next_back()
                .is_none_or(|letter| !crate::canvas_tokens::is_word(letter));
        if boundary {
            let kind = if value[at..].starts_with("navigate:") {
                Some("navigate")
            } else if value[at..].starts_with("overlay:") {
                Some("overlay")
            } else {
                None
            };
            if let Some(kind) = kind {
                let target_start = at + kind.len() + 1;
                let mut cursor = target_start;
                while cursor < bytes.len() {
                    let byte = bytes[cursor];
                    if byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' {
                        cursor += 1;
                    } else {
                        break;
                    }
                }
                let target = &value[target_start..cursor];
                let next_char = value[cursor..].chars().next();
                let closed = next_char
                    .is_none_or(|letter| !crate::canvas_tokens::is_word(letter) && letter != '-');
                if !target.is_empty()
                    && target.len() <= 64
                    && closed
                    && let Some(next) = ids.get(target)
                {
                    out.push_str(&value[last..at]);
                    out.push_str(kind);
                    out.push(':');
                    out.push_str(next);
                    last = cursor;
                    at = cursor;
                    continue;
                }
                if !target.is_empty() && target.len() <= 64 && closed {
                    at = cursor;
                    continue;
                }
            }
        }
        let Some((letter, next)) = crate::canvas_tokens::next_char(value, at) else {
            break;
        };
        let _ = letter;
        at = next;
    }
    out.push_str(&value[last..]);
    out
}

/// `remapFrameTargets`: `navigate:` and `overlay:` targets in copied HTML.
fn remap_frame_targets(html: &str, ids: &HashMap<String, String>) -> String {
    const ATTRS: [&str; 2] = ["data-doop-action", "data-doop-interactions"];
    let mut out = String::with_capacity(html.len());
    let mut last = 0;
    let mut at = 0;
    while let Some((letter, next)) = crate::canvas_tokens::next_char(html, at) {
        if !crate::canvas_state::js_space(letter) {
            at = next;
            continue;
        }
        let attr_end = ATTRS.iter().find_map(|attr| {
            let end = at + letter.len_utf8();
            let rest = &html[end..];
            if rest.len() >= attr.len()
                && rest.as_bytes()[..attr.len()].eq_ignore_ascii_case(attr.as_bytes())
            {
                Some(end + attr.len())
            } else {
                None
            }
        });
        let Some(attr_end) = attr_end else {
            at = next;
            continue;
        };
        let after_space = crate::canvas_tokens::skip_js_space(html, attr_end);
        if html.as_bytes().get(after_space) != Some(&b'=') {
            at = next;
            continue;
        }
        let value_start = crate::canvas_tokens::skip_js_space(html, after_space + 1);
        let bytes = html.as_bytes();
        let value = if let Some(&quote) = bytes.get(value_start)
            && (quote == b'"' || quote == b'\'')
        {
            html[value_start + 1..].find(quote as char).map(|len| {
                (
                    value_start,
                    value_start + 1,
                    value_start + 1 + len,
                    value_start + 2 + len,
                )
            })
        } else {
            let mut cursor = value_start;
            while let Some((letter, next)) = crate::canvas_tokens::next_char(html, cursor) {
                if crate::canvas_state::js_space(letter)
                    || matches!(letter, '"' | '\'' | '=' | '<' | '>' | '`')
                {
                    break;
                }
                cursor = next;
            }
            (cursor > value_start).then_some((value_start, value_start, cursor, cursor))
        };
        let Some((start, inner_start, inner_end, end)) = value else {
            at = next;
            continue;
        };
        let original = &html[inner_start..inner_end];
        let replaced = split_targets(original, ids);
        out.push_str(&html[last..start]);
        if replaced == original {
            out.push_str(&html[start..end]);
        } else {
            out.push_str(&html[start..inner_start]);
            out.push_str(&replaced);
            out.push_str(&html[inner_end..end]);
        }
        last = end;
        at = end;
    }
    out.push_str(&html[last..]);
    out
}

fn remap_field(fields: &mut [(String, JsValue)], key: &str, ids: &HashMap<String, String>) {
    if let Some((_, JsValue::String(id))) = fields.iter_mut().find(|(name, _)| name == key)
        && let Some(next) = ids.get(id)
    {
        *id = next.clone();
    }
}

fn remap_composition(comp: &mut JsValue, ids: &HashMap<String, String>) {
    let JsValue::Object(fields) = comp else {
        return;
    };
    let Some((_, JsValue::Array(tracks))) = fields.iter_mut().find(|(key, _)| key == "tracks")
    else {
        return;
    };
    for track in tracks {
        let JsValue::Object(track) = track else {
            continue;
        };
        remap_field(track, "frameId", ids);
        let Some((_, JsValue::Array(clips))) = track.iter_mut().find(|(key, _)| key == "clips")
        else {
            continue;
        };
        for clip in clips {
            let JsValue::Object(clip) = clip else {
                continue;
            };
            let Some((_, JsValue::Object(source))) =
                clip.iter_mut().find(|(key, _)| key == "source")
            else {
                continue;
            };
            let is_frame = source
                .iter()
                .any(|(key, value)| key == "type" && value.as_str() == Some("frame"));
            if is_frame {
                remap_field(source, "frameId", ids);
            }
        }
    }
}

fn copied_frame_json(frame: &CanvasFrame) -> JsValue {
    let mut fields = vec![
        (
            "pageId".to_owned(),
            JsValue::from(frame.page_id.clone().unwrap_or_default()),
        ),
        ("id".to_owned(), JsValue::from(frame.id.clone())),
        (
            "canvasId".to_owned(),
            JsValue::from(frame.canvas_id.clone()),
        ),
        ("name".to_owned(), JsValue::from(frame.name.clone())),
        ("x".to_owned(), JsValue::from(frame.x)),
        ("y".to_owned(), JsValue::from(frame.y)),
        ("width".to_owned(), JsValue::from(frame.width)),
        ("height".to_owned(), JsValue::from(frame.height)),
        ("html".to_owned(), JsValue::from(frame.html.clone())),
        ("createdAt".to_owned(), JsValue::from(frame.created_at)),
        ("updatedAt".to_owned(), JsValue::from(frame.updated_at)),
        (
            "updatedBy".to_owned(),
            JsValue::from(frame.updated_by.clone()),
        ),
    ];
    if let Some(demo) = frame.demo {
        fields.push(("demo".to_owned(), JsValue::Bool(demo)));
    }
    if let Some(hidden) = frame.hidden {
        fields.push(("hidden".to_owned(), JsValue::Bool(hidden)));
    }
    if let Some(locked) = frame.locked {
        fields.push(("locked".to_owned(), JsValue::Bool(locked)));
    }
    if let Some(z) = frame.z {
        fields.push(("z".to_owned(), JsValue::from(z)));
    }
    if let Some(rotation) = frame.rotation {
        fields.push(("rotation".to_owned(), JsValue::from(rotation)));
    }
    fields.push(("approval".to_owned(), JsValue::Null));
    if let Some(lint) = &frame.lint {
        fields.push(("lint".to_owned(), lint.clone()));
    }
    if let Some(checks) = &frame.checks {
        fields.push(("checks".to_owned(), checks.clone()));
    }
    JsValue::Object(fields)
}

fn copied_frame_params(frame: &CanvasFrame) -> Vec<Param> {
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
    ]
}

fn apply_duplicate_page(
    next: &mut CanvasState,
    page_id: &str,
    actor: &RouteActor,
    now: i64,
    steps: &mut Vec<Step>,
    messages: &mut Vec<String>,
) -> Result<String, DesignFailure> {
    if !next.pages.ids.iter().any(|id| id == page_id) {
        return Err(DesignFailure::NotFound("page not found"));
    }
    let limit = page_limit(next);
    if next.pages.ids.len() >= limit {
        return Err(invalid(format!(
            "A canvas holds at most {} pages.",
            page_limit_text(limit)
        )));
    }
    let pages = pages_array(next);
    let Some(source) = pages
        .iter()
        .find(|page| page_id_of(page) == Some(page_id))
        .cloned()
    else {
        return Err(DesignFailure::NotFound("page not found"));
    };
    let source_name = page_name_of(&source).unwrap_or("").to_owned();
    let names: Vec<String> = pages
        .iter()
        .filter_map(|page| page_name_of(page).map(str::to_owned))
        .collect();
    let first_id = next.pages.ids.first().cloned().unwrap_or_default();
    let source_frames: Vec<CanvasFrame> = next
        .frames
        .iter()
        .filter(|frame| frame.page_id.clone().unwrap_or_else(|| first_id.clone()) == page_id)
        .cloned()
        .collect();
    let mut frame_ids: HashMap<String, String> = HashMap::new();
    for frame in &source_frames {
        let new_id = random_id::<10>().map_err(|_| DesignFailure::Random)?;
        frame_ids.insert(frame.id.clone(), new_id);
    }
    let new_page_id = random_id::<10>().map_err(|_| DesignFailure::Random)?;
    let start_frame = source
        .get("startFrameId")
        .filter(|value| value.truthy())
        .and_then(JsValue::as_str)
        .and_then(|id| frame_ids.get(id).cloned());
    let background = source
        .get("background")
        .filter(|value| value.truthy())
        .cloned();
    let mut page_fields = vec![
        ("id".to_owned(), JsValue::from(new_page_id.clone())),
        (
            "name".to_owned(),
            JsValue::from(copy_page_name(&source_name, &names)),
        ),
    ];
    if let Some(start_frame) = &start_frame {
        page_fields.push((
            "startFrameId".to_owned(),
            JsValue::from(start_frame.clone()),
        ));
    }
    if let Some(background) = &background {
        page_fields.push(("background".to_owned(), background.clone()));
    }
    let page = JsValue::Object(page_fields);

    let copied_frames: Vec<CanvasFrame> = source_frames
        .iter()
        .map(|frame| {
            let new_id = frame_ids
                .get(&frame.id)
                .cloned()
                .unwrap_or_else(|| frame.id.clone());
            CanvasFrame {
                id: new_id,
                canvas_id: frame.canvas_id.clone(),
                page_id: Some(new_page_id.clone()),
                name: frame.name.clone(),
                x: frame.x,
                y: frame.y,
                width: frame.width,
                height: frame.height,
                html: remap_frame_targets(&frame.html, &frame_ids),
                created_at: now,
                updated_at: now,
                updated_by: actor.name.clone(),
                demo: frame.demo,
                hidden: frame.hidden,
                locked: frame.locked,
                z: Some(stack_of(frame)),
                rotation: frame.rotation,
                approval: JsValue::Null,
                lint: frame.lint.clone(),
                checks: frame.checks.clone(),
            }
        })
        .collect();

    let mut copied_guides: Vec<JsValue> = Vec::new();
    if let Some(JsValue::Array(items)) = &next.guides {
        for guide in items {
            if guide.get("pageId").and_then(JsValue::as_str) != Some(page_id) {
                continue;
            }
            let new_id = random_id::<10>().map_err(|_| DesignFailure::Random)?;
            let mut fields = match guide {
                JsValue::Object(fields) => fields.clone(),
                _ => Vec::new(),
            };
            upsert_field(&mut fields, "id", JsValue::from(new_id));
            upsert_field(&mut fields, "pageId", JsValue::from(new_page_id.clone()));
            copied_guides.push(JsValue::Object(fields));
        }
    }
    let guide_count = guides_len(next.guides.as_ref());
    if guide_count + copied_guides.len() > MAX_GUIDES {
        return Err(invalid(format!(
            "A canvas holds at most {MAX_GUIDES} guides."
        )));
    }
    let mut combined_guides: Vec<JsValue> = match &next.guides {
        Some(JsValue::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    combined_guides.extend(copied_guides.iter().cloned());
    let combined_guides = (!combined_guides.is_empty()).then_some(JsValue::Array(combined_guides));

    let composition = match next
        .compositions
        .iter()
        .find(|comp| comp.get("pageId").and_then(JsValue::as_str) == Some(page_id))
        .cloned()
    {
        Some(mut comp) => {
            let new_id = random_id::<10>().map_err(|_| DesignFailure::Random)?;
            remap_composition(&mut comp, &frame_ids);
            if let JsValue::Object(fields) = &mut comp {
                upsert_field(fields, "id", JsValue::from(new_id));
                upsert_field(fields, "pageId", JsValue::from(new_page_id.clone()));
                upsert_field(fields, "createdAt", JsValue::from(now));
                upsert_field(fields, "updatedAt", JsValue::from(now));
                upsert_field(fields, "updatedBy", JsValue::from(actor.name.clone()));
            }
            Some(comp)
        }
        None => None,
    };

    let source_at = pages
        .iter()
        .position(|candidate| page_id_of(candidate) == Some(page_id))
        .unwrap_or(pages.len());
    let mut next_pages = pages.clone();
    next_pages.insert((source_at + 1).min(next_pages.len()), page.clone());
    let ids: Vec<String> = next_pages
        .iter()
        .filter_map(|page| page_id_of(page).map(str::to_owned))
        .collect();
    let next_pages_value = JsValue::Array(next_pages);

    steps.push((
        CANVAS_PAGES,
        vec![
            text(&next.id),
            jsonb_js(Some(&next_pages_value)),
            jsonb_js(combined_guides.as_ref()),
            bigint(now),
        ],
    ));
    if let Some(comp) = &composition {
        steps.push((
            COMPOSITION_INSERT,
            composition_insert_params(&next.id, comp),
        ));
    }
    for frame in &copied_frames {
        steps.push((FRAME_COPY_INSERT, copied_frame_params(frame)));
        for asset in asset_ids(&frame.html) {
            steps.push((ASSET_INSERT, vec![text(&asset), text(&frame.id)]));
        }
    }

    messages.push(pages_message(&next_pages_value, actor));
    for guide in &copied_guides {
        let id = guide.get("id").and_then(JsValue::as_str).unwrap_or("");
        messages.push(guide_message(id, Some(guide.clone()), actor));
    }
    for frame in &copied_frames {
        let json = copied_frame_json(frame);
        messages.push(message_frame("frame:created", json, actor));
    }

    next.pages = Pages {
        value: next_pages_value.clone(),
        ids,
    };
    if !copied_guides.is_empty() {
        next.guides_shown = true;
    }
    next.guides = combined_guides;
    let mut frames = next.frames.clone();
    frames.extend(copied_frames.iter().cloned());
    next.frames = frames;
    next.sort_frames();
    if let Some(comp) = composition {
        next.compositions.push(comp);
        next.compositions_shown = true;
    }
    next.updated_at = now;

    let frames_value = JsValue::Array(copied_frames.iter().map(copied_frame_json).collect());
    let body = JsValue::object(vec![
        ("page", page),
        ("pages", next_pages_value),
        ("frames", frames_value),
    ]);
    Ok(body.to_json())
}

fn guides_len(guides: Option<&JsValue>) -> usize {
    guides
        .and_then(JsValue::as_array)
        .map_or(0, <[JsValue]>::len)
}

fn composition_insert_params(canvas: &str, comp: &JsValue) -> Vec<Param> {
    let number = |key: &str| {
        comp.get(key).and_then(|value| match value {
            JsValue::Number(number) => Some(*number),
            _ => None,
        })
    };
    let int = |key: &str| number(key).map_or(0, |value| value as i32);
    let json_text = |key: &str| match comp.get(key) {
        None | Some(JsValue::Null) => None,
        Some(other) => Some(other.to_json()),
    };
    vec![
        text(comp.get("id").and_then(JsValue::as_str).unwrap_or("")),
        text(canvas),
        text(comp.get("pageId").and_then(JsValue::as_str).unwrap_or("")),
        double(number("duration").unwrap_or(0.0)),
        integer(int("fps")),
        integer(int("width")),
        integer(int("height")),
        nullable_double(number("posterTime")),
        text(json_text("tracks").as_deref().unwrap_or("[]")),
        nullable_text(json_text("direction")),
        nullable_text(json_text("motionBlur")),
        integer(int("revision")),
        bigint(number("createdAt").unwrap_or(0.0) as i64),
        bigint(number("updatedAt").unwrap_or(0.0) as i64),
        text(
            comp.get("updatedBy")
                .and_then(JsValue::as_str)
                .unwrap_or(""),
        ),
    ]
}

/* ------------------------------------------------------------------ */
/* Guides                                                             */
/* ------------------------------------------------------------------ */

fn is_guide_id(value: &str) -> bool {
    let len = value.len();
    (1..=40).contains(&len)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn round_guide_position(at: f64) -> f64 {
    ((at * 100.0 + 0.5).floor()) / 100.0
}

fn apply_set_guide(
    next: &mut CanvasState,
    guide_id: &str,
    body: &Value,
    actor: &RouteActor,
    now: i64,
    steps: &mut Vec<Step>,
    messages: &mut Vec<String>,
) -> Result<String, DesignFailure> {
    if !is_guide_id(guide_id) {
        return Err(invalid(
            "A guide id is 1–40 letters, digits, dashes or underscores.",
        ));
    }
    let empty = serde_json::Map::new();
    let input = body.as_object().unwrap_or(&empty);
    let axis = match input.get("axis") {
        Some(Value::String(axis)) if axis == "v" || axis == "h" => axis.clone(),
        _ => return Err(invalid("A guide's axis is 'v' or 'h'.")),
    };
    let at = match input.get("at") {
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|at| at.is_finite() && at.abs() <= MAX_GUIDE_POSITION),
        _ => None,
    };
    let Some(at) = at else {
        return Err(invalid(format!(
            "A guide sits within {MAX_GUIDE_POSITION:.0}px of the origin."
        )));
    };
    let page_id = match input.get("pageId") {
        Some(Value::String(page_id)) if next.pages.ids.iter().any(|id| id == page_id) => {
            page_id.clone()
        }
        _ => return Err(invalid("page not found")),
    };
    let guide = JsValue::object(vec![
        ("id", JsValue::from(guide_id)),
        ("pageId", JsValue::from(page_id)),
        ("axis", JsValue::from(axis)),
        ("at", JsValue::from(round_guide_position(at))),
    ]);
    let mut guides = match &next.guides {
        Some(JsValue::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    if let Some(existing) = guides
        .iter_mut()
        .find(|item| item.get("id").and_then(JsValue::as_str) == Some(guide_id))
    {
        *existing = guide.clone();
    } else {
        if guides.len() >= MAX_GUIDES {
            return Err(invalid(format!(
                "A canvas holds at most {MAX_GUIDES} guides."
            )));
        }
        guides.push(guide.clone());
    }
    let value = JsValue::Array(guides);
    steps.push((CANVAS_GUIDES, vec![text(&next.id), jsonb_js(Some(&value))]));
    messages.push(guide_message(guide_id, Some(guide.clone()), actor));
    next.guides = Some(value);
    next.guides_shown = true;
    let _ = now;
    Ok(guide.to_json())
}

fn apply_delete_guide(
    next: &mut CanvasState,
    guide_id: &str,
    actor: &RouteActor,
    steps: &mut Vec<Step>,
    messages: &mut Vec<String>,
) -> Result<String, DesignFailure> {
    let Some(JsValue::Array(items)) = &next.guides else {
        return Ok(ok_json());
    };
    let remaining: Vec<JsValue> = items
        .iter()
        .filter(|item| item.get("id").and_then(JsValue::as_str) != Some(guide_id))
        .cloned()
        .collect();
    if remaining.len() == items.len() {
        return Ok(ok_json());
    }
    let value = (!remaining.is_empty()).then_some(JsValue::Array(remaining));
    steps.push((
        CANVAS_GUIDES,
        vec![text(&next.id), jsonb_js(value.as_ref())],
    ));
    messages.push(guide_message(guide_id, None, actor));
    next.guides = value;
    next.guides_shown = true;
    Ok(ok_json())
}

/* ------------------------------------------------------------------ */
/* Design tokens                                                      */
/* ------------------------------------------------------------------ */

fn token_error(name: &str, message: impl Into<String>) -> JsValue {
    JsValue::object(vec![
        ("name", JsValue::from(name)),
        ("result", JsValue::from("error")),
        ("message", JsValue::from(message.into())),
    ])
}

fn token_result(name: &str, result: &'static str) -> JsValue {
    JsValue::object(vec![
        ("name", JsValue::from(name)),
        ("result", JsValue::from(result)),
    ])
}

fn token_themes_value(themes: &[(String, String)]) -> Option<JsValue> {
    (!themes.is_empty()).then(|| {
        JsValue::Object(
            themes
                .iter()
                .map(|(theme, value)| (theme.clone(), JsValue::from(value.clone())))
                .collect(),
        )
    })
}

fn effective_probe_value(token: &CanvasToken, theme: Option<&str>) -> String {
    if let Some(theme) = theme {
        for (key, value) in theme_pairs(token) {
            if key == theme {
                return value;
            }
        }
    }
    token.value.clone()
}

fn resolve_token(tokens: &[CanvasToken], name: &str, theme: Option<&str>) -> Option<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut current = name.to_owned();
    loop {
        if seen.contains(&current) {
            return None;
        }
        seen.push(current.clone());
        let token = tokens.iter().find(|token| token.name == current)?;
        let value = effective_probe_value(token, theme);
        match alias_of(&value) {
            None => return Some(value),
            Some(next) => current = next.to_owned(),
        }
    }
}

fn value_problem(
    tokens: &[CanvasToken],
    name: &str,
    value: &str,
    themes: &[(String, String)],
) -> Option<String> {
    for candidate in std::iter::once(value).chain(themes.iter().map(|(_, value)| value.as_str())) {
        let Some(target) = alias_of(candidate) else {
            continue;
        };
        if target == name {
            return Some("a token cannot alias itself".to_owned());
        }
        if !tokens.iter().any(|token| token.name == target) {
            return Some(format!(
                "aliases {target}, which does not exist — create it first"
            ));
        }
    }
    let mut probe: Vec<CanvasToken> = tokens
        .iter()
        .filter(|token| token.name != name)
        .cloned()
        .collect();
    probe.push(CanvasToken {
        name: name.to_owned(),
        token_type: "color".to_owned(),
        value: value.to_owned(),
        themes: token_themes_value(themes),
        description: None,
        order: 0.0,
        updated_at: 0,
        updated_by: String::new(),
    });
    let mut every: Vec<String> = Vec::new();
    for token in &probe {
        for (theme, _) in theme_pairs(token) {
            if !every.contains(&theme) {
                every.push(theme);
            }
        }
    }
    if resolve_token(&probe, name, None).is_none() {
        return Some("aliasing would loop".to_owned());
    }
    for theme in every {
        if resolve_token(&probe, name, Some(&theme)).is_none() {
            return Some(format!("aliasing would loop in {theme}"));
        }
    }
    None
}

fn js_object_entries(value: &Value) -> Vec<(String, Value)> {
    let Some(map) = value.as_object() else {
        return Vec::new();
    };
    let mut indices: Vec<(u32, String, Value)> = Vec::new();
    let mut others: Vec<(String, Value)> = Vec::new();
    for (key, item) in map {
        let digits = !(key.is_empty() || (key.len() > 1 && key.starts_with('0')))
            && key.bytes().all(|byte| byte.is_ascii_digit());
        let index = if digits {
            key.parse::<u32>().ok().filter(|index| *index != u32::MAX)
        } else {
            None
        };
        match index {
            Some(index) => indices.push((index, key.clone(), item.clone())),
            None => others.push((key.clone(), item.clone())),
        }
    }
    indices.sort_by_key(|(index, _, _)| *index);
    indices
        .into_iter()
        .map(|(_, key, item)| (key, item))
        .chain(others)
        .collect()
}

struct CleanedThemes {
    themes: Vec<(String, String)>,
    removed: Vec<String>,
}

/// `cleanThemes`: normalized theme values and removed theme names.
fn clean_themes(value: Option<&Value>) -> Result<Option<CleanedThemes>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    if !value.is_object() {
        return Err("themes must be an object".to_owned());
    }
    let mut themes = Vec::new();
    let mut removed = Vec::new();
    for (theme, raw) in js_object_entries(value) {
        if !is_theme_name(&theme) {
            return Err(format!(
                "invalid theme name “{theme}” — use a lowercase slug like \"dark\""
            ));
        }
        if raw.is_null() {
            removed.push(theme);
            continue;
        }
        let Some(text) = normalize_token_value(Some(&raw)) else {
            return Err(format!(
                "invalid value for theme {theme} — one CSS value, no semicolons or braces"
            ));
        };
        themes.push((theme, text));
    }
    Ok(Some(CleanedThemes { themes, removed }))
}

fn declare_themes(
    next: &mut CanvasState,
    themes: &[(String, String)],
    by: &str,
    now: i64,
    steps: &mut Vec<Step>,
) -> Result<(), String> {
    let known = state_themes(next);
    let fresh: Vec<String> = themes
        .iter()
        .map(|(theme, _)| theme.clone())
        .filter(|theme| !known.contains(theme))
        .collect();
    if fresh.is_empty() {
        return Ok(());
    }
    if known.len() + fresh.len() > MAX_TOKEN_THEMES {
        return Err(format!(
            "a canvas has at most {MAX_TOKEN_THEMES} token themes"
        ));
    }
    let mut all = known;
    all.extend(fresh);
    for token in &mut next.tokens {
        let Some(JsValue::Object(fields)) = &token.themes else {
            continue;
        };
        let kept: Vec<(String, JsValue)> = fields
            .iter()
            .filter(|(key, _)| all.contains(key))
            .cloned()
            .collect();
        if kept.len() == fields.len() {
            continue;
        }
        token.themes = (!kept.is_empty()).then_some(JsValue::Object(kept));
        token.updated_at = now;
        token.updated_by = by.to_owned();
        steps.push(owner_token_upsert(&next.id, token));
    }
    let themes_value = themes_json(&all);
    steps.push((
        CANVAS_THEMES,
        vec![text(&next.id), jsonb_js(Some(&themes_value)), bigint(now)],
    ));
    next.token_themes = Some(themes_value);
    next.updated_at = now;
    Ok(())
}

enum TokenRename {
    Token { from: String, to: String },
    Theme { from: String, to: String },
}

fn restyle_frames(
    next: &mut CanvasState,
    actor: &RouteActor,
    rename: Option<&TokenRename>,
    now: i64,
    steps: &mut Vec<Step>,
    messages: &mut Vec<String>,
    thumbs: &mut Vec<String>,
) -> usize {
    let tokens = next.tokens.clone();
    let themes = state_themes(next);
    let fonts = next.fonts.clone();
    let mut changed = 0;
    for index in 0..next.frames.len() {
        let before = next.frames[index].clone();
        let mut html = before.html.clone();
        if let Some(rename) = rename {
            html = match rename {
                TokenRename::Token { from, to } => rename_token_refs(&html, from, to),
                TokenRename::Theme { from, to } => rename_theme_attrs(&html, from, to),
            };
        }
        html = with_library_faces(&html, &tokens, &themes, &fonts);
        if html == before.html {
            continue;
        }
        let updated_at = now.max(before.updated_at + 1);
        let frame = CanvasFrame {
            html,
            updated_at,
            updated_by: actor.name.clone(),
            ..before
        };
        let mut frame_steps = owner_frame_steps(&frame, FRAME_UPSERT);
        steps.append(&mut frame_steps);
        steps.push((CANVAS_TOUCH, vec![text(&next.id), bigint(updated_at)]));
        thumbs.push(frame.id.clone());
        next.frames[index] = frame.clone();
        next.updated_at = updated_at;
        messages.push(message_frame(
            "frame:updated",
            frame_json(&frame, None, ""),
            actor,
        ));
        changed += 1;
    }
    changed
}

fn apply_set_token_themes(
    next: &mut CanvasState,
    body: &Value,
    actor: &RouteActor,
    now: i64,
    out: &mut DesignWrites,
) -> Result<String, DesignFailure> {
    let DesignWrites {
        steps,
        messages,
        thumbs,
    } = out;
    let empty = serde_json::Map::new();
    let map = body.as_object().unwrap_or(&empty);
    let themes_value = map.get("themes");
    let Some(themes) = themes_value.and_then(Value::as_array) else {
        return Err(invalid("themes must be an array of names"));
    };
    let renames_value = match map.get("renames") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value),
    };
    let renames = match renames_value {
        None => &[][..],
        Some(Value::Array(items)) => items.as_slice(),
        Some(_) => return Err(invalid("renames must be an array of { from, to }")),
    };
    let before = state_themes(next);
    let mut simulated = before.clone();
    let mut moves: Vec<(String, String)> = Vec::new();
    for raw in renames {
        let empty_entry = serde_json::Map::new();
        let entry = raw.as_object().unwrap_or(&empty_entry);
        let from = match entry.get("from") {
            Some(Value::String(text)) => js_trim(text).to_lowercase(),
            _ => String::new(),
        };
        let to = match entry.get("to") {
            Some(Value::String(text)) => js_trim(text).to_lowercase(),
            _ => String::new(),
        };
        if !is_theme_name(&to) {
            return Err(invalid(format!(
                "invalid theme name “{}” — use a lowercase slug like \"dark\"",
                js_string_or_undefined(entry.get("to"))
            )));
        }
        if from == to {
            continue;
        }
        if !simulated.contains(&from) {
            return Err(invalid(format!("no theme named “{from}”")));
        }
        if simulated.contains(&to) {
            return Err(invalid(format!("a theme named “{to}” already exists")));
        }
        for theme in &mut simulated {
            if *theme == from {
                *theme = to.clone();
            }
        }
        moves.push((from, to));
    }
    let mut names: Vec<String> = Vec::new();
    for raw in themes {
        let theme = match raw {
            Value::String(text) => js_trim(text).to_lowercase(),
            _ => String::new(),
        };
        if !is_theme_name(&theme) {
            return Err(invalid(format!(
                "invalid theme name “{}” — use a lowercase slug like \"dark\"",
                js_string(raw)
            )));
        }
        if !names.contains(&theme) {
            names.push(theme);
        }
    }
    if names.len() > MAX_TOKEN_THEMES {
        return Err(invalid(format!(
            "a canvas has at most {MAX_TOKEN_THEMES} token themes"
        )));
    }
    let same = simulated == names;
    if same && moves.is_empty() {
        let body = JsValue::object(vec![
            ("themes", themes_json(&names)),
            ("tokens", tokens_value(next)),
        ]);
        return Ok(body.to_json());
    }
    for (from, to) in &moves {
        let current = state_themes(next);
        if current.contains(from) {
            let renamed: Vec<String> = current
                .iter()
                .map(|theme| {
                    if theme == from {
                        to.clone()
                    } else {
                        theme.clone()
                    }
                })
                .collect();
            next.token_themes = Some(themes_json(&renamed));
            for token in &mut next.tokens {
                let Some(JsValue::Object(fields)) = &token.themes else {
                    continue;
                };
                let Some(moved) = fields
                    .iter()
                    .find(|(key, _)| key == from)
                    .map(|(_, value)| value.clone())
                else {
                    continue;
                };
                let mut next_fields: Vec<(String, JsValue)> = fields
                    .iter()
                    .filter(|(key, _)| key != from)
                    .cloned()
                    .collect();
                upsert_field(&mut next_fields, to, moved);
                token.themes = Some(JsValue::Object(next_fields));
                token.updated_at = now;
                token.updated_by = actor.name.clone();
                steps.push(owner_token_upsert(&next.id, token));
            }
            let renamed_value = themes_json(&renamed);
            steps.push((
                CANVAS_THEMES,
                vec![text(&next.id), jsonb_js(Some(&renamed_value)), bigint(now)],
            ));
            next.updated_at = now;
        }
        let rename = TokenRename::Theme {
            from: from.clone(),
            to: to.clone(),
        };
        restyle_frames(next, actor, Some(&rename), now, steps, messages, thumbs);
    }
    if !same {
        let mut touched = false;
        for token in &mut next.tokens {
            let Some(JsValue::Object(fields)) = &token.themes else {
                continue;
            };
            let kept: Vec<(String, JsValue)> = fields
                .iter()
                .filter(|(key, _)| names.contains(key))
                .cloned()
                .collect();
            if kept.len() == fields.len() {
                continue;
            }
            token.themes = (!kept.is_empty()).then_some(JsValue::Object(kept));
            token.updated_at = now;
            token.updated_by = actor.name.clone();
            steps.push(owner_token_upsert(&next.id, token));
            touched = true;
        }
        let _ = touched;
        next.token_themes = (!names.is_empty()).then(|| themes_json(&names));
        steps.push((
            CANVAS_THEMES,
            vec![
                text(&next.id),
                jsonb_js(next.token_themes.as_ref()),
                bigint(now),
            ],
        ));
        next.updated_at = now;
    }
    restyle_frames(next, actor, None, now, steps, messages, thumbs);
    messages.push(tokens_message(next, themes_json(&names), actor));
    let body = JsValue::object(vec![
        ("themes", themes_json(&names)),
        ("tokens", tokens_value(next)),
    ]);
    Ok(body.to_json())
}

fn js_string_or_undefined(value: Option<&Value>) -> String {
    match value {
        Some(value) => js_string(value),
        None => "undefined".to_owned(),
    }
}

struct TokenInsert {
    name: String,
    token_type: String,
    value: String,
    themes: Vec<(String, String)>,
    description: Option<String>,
}

fn apply_create_tokens(
    next: &mut CanvasState,
    inputs: &[Value],
    actor: &RouteActor,
    now: i64,
    out: &mut DesignWrites,
) -> Result<String, DesignFailure> {
    let DesignWrites {
        steps,
        messages,
        thumbs,
    } = out;
    let mut results: Vec<JsValue> = Vec::with_capacity(inputs.len());
    let mut accepted: Vec<TokenInsert> = Vec::new();
    let mut pending: Vec<CanvasToken> = next.tokens.clone();
    for raw in inputs {
        let empty = serde_json::Map::new();
        let input = raw.as_object().unwrap_or(&empty);
        let name = normalize_token_name(input.get("name"));
        if !is_token_name(&name) {
            let shown = if name.is_empty() { "?" } else { &name };
            results.push(token_error(
                shown,
                format!("invalid name “{name}” — letters, digits, hyphens and underscores only"),
            ));
            continue;
        }
        let token_type = match input.get("type") {
            Some(Value::String(text)) if is_token_type(Some(text)) => text.clone(),
            other => {
                results.push(token_error(
                    &name,
                    format!("unknown token type “{}”", js_string_or_undefined(other)),
                ));
                continue;
            }
        };
        let Some(value) = normalize_token_value(input.get("value")) else {
            results.push(token_error(
                &name,
                "invalid value — one CSS value, no semicolons or braces",
            ));
            continue;
        };
        let description = match clean_description(input.get("description")) {
            Ok(description) => description,
            Err(()) => {
                results.push(token_error(
                    &name,
                    format!("description must be text under {MAX_TOKEN_DESCRIPTION} characters"),
                ));
                continue;
            }
        };
        if pending.iter().any(|token| token.name == name) {
            results.push(token_error(
                &name,
                "a token with this name already exists — change it with set_tokens",
            ));
            continue;
        }
        if pending.len() >= MAX_TOKENS {
            results.push(token_error(
                &name,
                format!("this canvas already has {MAX_TOKENS} tokens"),
            ));
            continue;
        }
        let cleaned = match clean_themes(input.get("themes")) {
            Ok(cleaned) => cleaned,
            Err(message) => {
                results.push(token_error(&name, message));
                continue;
            }
        };
        let themes = cleaned.map(|cleaned| cleaned.themes).unwrap_or_default();
        if let Some(problem) = value_problem(&pending, &name, &value, &themes) {
            results.push(token_error(&name, problem));
            continue;
        }
        if let Err(problem) = declare_themes(next, &themes, &actor.name, now, steps) {
            results.push(token_error(&name, problem));
            continue;
        }
        pending.push(CanvasToken {
            name: name.clone(),
            token_type: token_type.clone(),
            value: value.clone(),
            themes: None,
            description: None,
            order: (pending.len() + 1) as f64,
            updated_at: 0,
            updated_by: String::new(),
        });
        accepted.push(TokenInsert {
            name: name.clone(),
            token_type,
            value,
            themes,
            description,
        });
        results.push(token_result(&name, "created"));
    }
    if !accepted.is_empty() {
        let mut last = next
            .tokens
            .iter()
            .map(|token| token.order)
            .fold(0.0_f64, f64::max);
        for insert in &accepted {
            last += 1.0;
            let row = CanvasToken {
                name: insert.name.clone(),
                token_type: insert.token_type.clone(),
                value: insert.value.clone(),
                themes: token_themes_value(&insert.themes),
                description: insert.description.clone().filter(|text| !text.is_empty()),
                order: last,
                updated_at: now,
                updated_by: actor.name.clone(),
            };
            steps.push(owner_token_upsert(&next.id, &row));
            next.tokens.push(row);
        }
        next.sort_tokens();
        next.tokens_shown = true;
        next.updated_at = now;
        steps.push((CANVAS_TOUCH, vec![text(&next.id), bigint(now)]));
        restyle_frames(next, actor, None, now, steps, messages, thumbs);
        messages.push(tokens_message(
            next,
            themes_json(&state_themes(next)),
            actor,
        ));
    }
    let body = JsValue::object(vec![
        ("results", JsValue::Array(results)),
        ("tokens", tokens_value(next)),
    ]);
    Ok(body.to_json())
}

struct TokenEdit<'a> {
    name: String,
    new_name: Option<&'a Value>,
    token_type: Option<&'a Value>,
    value: Option<&'a Value>,
    themes: Option<&'a Value>,
    description: Option<&'a Value>,
    order: Option<&'a Value>,
    delete: Option<&'a Value>,
}

fn set_tokens_batch(
    next: &mut CanvasState,
    edit: TokenEdit<'_>,
    actor: &RouteActor,
    now: i64,
    out: &mut DesignWrites,
) -> JsValue {
    let DesignWrites {
        steps,
        messages,
        thumbs,
    } = out;
    let name = normalize_token_name(Some(&Value::String(edit.name)));
    let Some(token) = next.tokens.iter().find(|token| token.name == name).cloned() else {
        let shown = if name.is_empty() { "?" } else { &name };
        return token_error(shown, format!("no token named “{name}”"));
    };
    if edit.delete.is_some_and(js_truthy) {
        let dependant = next.tokens.iter().find(|other| {
            alias_of(&other.value) == Some(name.as_str())
                || theme_pairs(other)
                    .iter()
                    .any(|(_, value)| alias_of(value) == Some(name.as_str()))
        });
        if let Some(dependant) = dependant {
            return token_error(
                &name,
                format!("{} aliases it — change that token first", dependant.name),
            );
        }
        next.tokens.retain(|token| token.name != name);
        next.tokens_shown = true;
        steps.push((TOKEN_DELETE, vec![text(&next.id), text(&name)]));
        steps.push((CANVAS_TOUCH, vec![text(&next.id), bigint(now)]));
        next.updated_at = now;
        restyle_frames(next, actor, None, now, steps, messages, thumbs);
        messages.push(tokens_message(
            next,
            themes_json(&state_themes(next)),
            actor,
        ));
        return token_result(&name, "deleted");
    }
    let token_type = match edit.token_type {
        None => token.token_type.clone(),
        Some(Value::String(text)) if is_token_type(Some(text)) => text.clone(),
        Some(other) => {
            return token_error(&name, format!("unknown token type “{}”", js_string(other)));
        }
    };
    let value = match edit.value {
        None => token.value.clone(),
        Some(value) => match normalize_token_value(Some(value)) {
            Some(value) => value,
            None => {
                return token_error(
                    &name,
                    "invalid value — one CSS value, no semicolons or braces",
                );
            }
        },
    };
    let description = match clean_description(edit.description) {
        Ok(description) => description,
        Err(()) => {
            return token_error(
                &name,
                format!("description must be text under {MAX_TOKEN_DESCRIPTION} characters"),
            );
        }
    };
    let cleaned = match clean_themes(edit.themes) {
        Ok(cleaned) => cleaned,
        Err(message) => return token_error(&name, message),
    };
    let mut themes = theme_pairs(&token);
    if let Some(cleaned) = cleaned {
        for (theme, value) in cleaned.themes {
            upsert_pair(&mut themes, theme, value);
        }
        themes.retain(|(theme, _)| !cleaned.removed.contains(theme));
    }
    if let Some(problem) = value_problem(&next.tokens, &name, &value, &themes) {
        return token_error(&name, problem);
    }
    let mut new_name = name.clone();
    if let Some(raw_new) = edit.new_name {
        let normalized = normalize_token_name(Some(raw_new));
        if normalized != name {
            new_name = normalized;
            if !is_token_name(&new_name) {
                return token_error(
                    &name,
                    format!(
                        "invalid name “{new_name}” — letters, digits, hyphens and underscores only"
                    ),
                );
            }
            if next.tokens.iter().any(|token| token.name == new_name) {
                return token_error(&name, format!("a token named {new_name} already exists"));
            }
        }
    }
    if let Err(problem) = declare_themes(next, &themes, &actor.name, now, steps) {
        return token_error(&name, problem);
    }
    let mut renames = Vec::new();
    if new_name != name {
        let renamed = CanvasToken {
            name: new_name.clone(),
            updated_at: now,
            updated_by: actor.name.clone(),
            ..token.clone()
        };
        steps.push((TOKEN_DELETE, vec![text(&next.id), text(&name)]));
        steps.push(owner_token_upsert(&next.id, &renamed));
        steps.push((CANVAS_TOUCH, vec![text(&next.id), bigint(now)]));
        if let Some(slot) = next.tokens.iter_mut().find(|token| token.name == name) {
            *slot = renamed;
        }
        let referencing: Vec<CanvasToken> = next
            .tokens
            .iter()
            .filter(|token| {
                std::iter::once(token.value.as_str())
                    .chain(theme_pairs(token).iter().map(|(_, value)| value.as_str()))
                    .any(|value| uses_token(value, &name))
            })
            .map(|token| {
                let renamed_themes: Vec<(String, String)> = theme_pairs(token)
                    .into_iter()
                    .map(|(theme, value)| (theme, rename_token_refs(&value, &name, &new_name)))
                    .collect();
                CanvasToken {
                    value: rename_token_refs(&token.value, &name, &new_name),
                    themes: Some(JsValue::Object(
                        renamed_themes
                            .into_iter()
                            .map(|(theme, value)| (theme, JsValue::from(value)))
                            .collect(),
                    )),
                    description: token.description.clone(),
                    ..token.clone()
                }
            })
            .collect();
        for update in &referencing {
            if let Some(slot) = next
                .tokens
                .iter_mut()
                .find(|token| token.name == update.name)
            {
                slot.token_type = update.token_type.clone();
                slot.value = update.value.clone();
                slot.themes = update.themes.clone().filter(JsValue::has_keys);
                slot.description = update.description.clone();
                slot.updated_at = now;
                slot.updated_by = actor.name.clone();
                steps.push(owner_token_upsert(&next.id, slot));
            }
        }
        next.sort_tokens();
        next.updated_at = now;
        steps.push((CANVAS_TOUCH, vec![text(&next.id), bigint(now)]));
        renames.push(TokenRename::Token {
            from: name.clone(),
            to: new_name.clone(),
        });
    }
    let final_description = match description {
        Some(description) => Some(description),
        None => token.description.clone(),
    };
    let order = match edit.order {
        Some(Value::Number(number)) => number.as_f64().filter(|value| value.is_finite()),
        _ => None,
    };
    if let Some(slot) = next.tokens.iter_mut().find(|token| token.name == new_name) {
        slot.token_type = token_type;
        slot.value = value;
        slot.themes = token_themes_value(&themes);
        slot.description = final_description.filter(|text| !text.is_empty());
        if let Some(order) = order {
            slot.order = order;
        }
        slot.updated_at = now;
        slot.updated_by = actor.name.clone();
        steps.push(owner_token_upsert(&next.id, slot));
    }
    let _ = token;
    next.sort_tokens();
    next.tokens_shown = true;
    next.updated_at = now;
    steps.push((CANVAS_TOUCH, vec![text(&next.id), bigint(now)]));
    for rename in &renames {
        restyle_frames(next, actor, Some(rename), now, steps, messages, thumbs);
    }
    restyle_frames(next, actor, None, now, steps, messages, thumbs);
    messages.push(tokens_message(
        next,
        themes_json(&state_themes(next)),
        actor,
    ));
    token_result(&new_name, "updated")
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn edit_body_map(body: &Value) -> &serde_json::Map<String, Value> {
    static EMPTY: std::sync::OnceLock<serde_json::Map<String, Value>> = std::sync::OnceLock::new();
    body.as_object()
        .unwrap_or_else(|| EMPTY.get_or_init(serde_json::Map::new))
}

fn apply_update_token(
    next: &mut CanvasState,
    name: &str,
    body: &Value,
    actor: &RouteActor,
    now: i64,
    out: &mut DesignWrites,
) -> Result<String, DesignFailure> {
    let map = edit_body_map(body);
    let edit = TokenEdit {
        name: name.to_owned(),
        new_name: map.get("newName"),
        token_type: map.get("type"),
        value: map.get("value"),
        themes: map.get("themes"),
        description: map.get("description"),
        order: map.get("order"),
        delete: map.get("delete"),
    };
    let result = set_tokens_batch(next, edit, actor, now, out);
    if result.get("result").and_then(JsValue::as_str) == Some("error") {
        return Err(invalid(
            result
                .get("message")
                .and_then(JsValue::as_str)
                .unwrap_or("invalid token"),
        ));
    }
    let body = JsValue::object(vec![("result", result), ("tokens", tokens_value(next))]);
    Ok(body.to_json())
}

fn apply_delete_token(
    next: &mut CanvasState,
    name: &str,
    actor: &RouteActor,
    now: i64,
    out: &mut DesignWrites,
) -> Result<String, DesignFailure> {
    let edit = TokenEdit {
        name: name.to_owned(),
        new_name: None,
        token_type: None,
        value: None,
        themes: None,
        description: None,
        order: None,
        delete: Some(&Value::Bool(true)),
    };
    let result = set_tokens_batch(next, edit, actor, now, out);
    if result.get("result").and_then(JsValue::as_str) == Some("error") {
        return Err(invalid(
            result
                .get("message")
                .and_then(JsValue::as_str)
                .unwrap_or("invalid token"),
        ));
    }
    let body = JsValue::object(vec![
        ("ok", JsValue::Bool(true)),
        ("tokens", tokens_value(next)),
    ]);
    Ok(body.to_json())
}

/* ------------------------------------------------------------------ */
/* SQL parameters                                                     */
/* ------------------------------------------------------------------ */

fn upsert_pair(fields: &mut Vec<(String, String)>, key: String, value: String) {
    if let Some((_, existing)) = fields.iter_mut().find(|(name, _)| *name == key) {
        *existing = value;
    } else {
        fields.push((key, value));
    }
}

fn text(value: &str) -> Param {
    Param::Text(value.to_owned())
}

fn bigint(value: i64) -> Param {
    Param::Bigint(value)
}

fn integer(value: i32) -> Param {
    Param::Integer(value)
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
