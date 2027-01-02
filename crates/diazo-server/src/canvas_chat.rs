//! Canvas chat in Rust (DIA-208): the public GET/POST routes, the room's
//! chat lines, and the internal calls the Node worker uses while it keeps
//! the model loop. Rust owns the `chat_messages` rows.

use std::sync::Arc;

use axum::{
    Json as AxumJson,
    body::{Body, to_bytes},
    extract::Request,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use crate::{
    canvas_access::{CanvasAccess, Role},
    canvas_content_edits::{ChatAction, ContentOp, js_to_number},
    canvas_edits::js_string,
    canvas_owner::{CanvasOwner, OwnerChatRead, error_response},
    canvas_state::{CanvasChat, CanvasState},
    database::reasons,
    element_ids::element_label,
    express_route,
    jsjson::JsValue,
    json::Json,
    node::{AWAY, Node},
    preferences::{BODY_LIMIT, fail, parsed_body, too_large},
    session::{Viewer, now_ms},
    workspaces::random_id,
};

const PRIVATE: &str = "this canvas is private — ask the owner for access";
const ROLE_DENIED_COMMENT: &str =
    "you can view this canvas but not comment — ask the owner for access";
const MAX_CHAT_TEXT_CHARS: usize = 4000;
const MAX_CONTEXT_FRAMES: usize = 12;
const MAX_CONTEXT_PAGES: usize = 8;
const MAX_ATTACHMENTS: usize = 4;
const MAX_SELECTOR_CHARS: usize = 1000;
const MAX_LABEL_CHARS: usize = 60;

pub struct ChatRoutes {
    owner: Arc<CanvasOwner>,
    access: Arc<CanvasAccess>,
    node: Arc<Node>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Asked {
    Get { canvas: String },
    Post { canvas: String },
    EditPlan { message: String },
    RemovePlanReference { message: String },
    CancelPlan { message: String },
    RetryAsk { message: String },
    StopAsk { message: String },
}

fn role_denied(need: Role) -> &'static str {
    match need {
        Role::Edit => "you can view this canvas but not edit it — ask the owner for edit access",
        Role::Comment => ROLE_DENIED_COMMENT,
        Role::View => PRIVATE,
    }
}

fn field<'a>(body: &'a Value, key: &str) -> Option<&'a Value> {
    body.as_object()?.get(key)
}

fn string_field<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    field(body, key).and_then(Value::as_str)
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

fn clip(text: &str, max: usize) -> String {
    let units = text.encode_utf16().count();
    if units <= max {
        return text.to_owned();
    }
    let mut out = String::new();
    let mut used = 0;
    for letter in text.chars() {
        let width = letter.len_utf16();
        if used + width > max - 1 {
            break;
        }
        out.push(letter);
        used += width;
    }
    out.push('…');
    out
}

struct ContextError {
    message: String,
    missing: Vec<String>,
}

impl ContextError {
    fn plain(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            missing: Vec::new(),
        }
    }
}

fn id_list(value: Option<&Value>, what: &str, max: usize) -> Result<Vec<String>, ContextError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err(ContextError::plain(format!(
            "context.{what} is a list of ids"
        )));
    };
    let mut ids: Vec<String> = Vec::new();
    for item in items {
        let Some(id) = item.as_str().filter(|id| !id.is_empty()) else {
            return Err(ContextError::plain(format!(
                "context.{what} is a list of ids"
            )));
        };
        if !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_owned());
        }
    }
    if ids.len() > max {
        return Err(ContextError::plain(format!(
            "an ask carries at most {max} {what}"
        )));
    }
    Ok(ids)
}

fn targets(
    ids: &[String],
    what: &str,
    find: impl Fn(&str) -> Option<String>,
) -> Result<Vec<(String, String)>, ContextError> {
    let mut found = Vec::with_capacity(ids.len());
    let mut missing = Vec::new();
    for id in ids {
        match find(id) {
            Some(name) => found.push((id.clone(), name)),
            None => missing.push(id.clone()),
        }
    }
    if !missing.is_empty() {
        return Err(ContextError {
            message: format!("not on this canvas: {what} {}", missing.join(", ")),
            missing,
        });
    }
    Ok(found)
}

fn targets_json(targets: &[(String, String)]) -> JsValue {
    JsValue::Array(
        targets
            .iter()
            .map(|(id, name)| {
                JsValue::object(vec![
                    ("id", JsValue::from(id.as_str())),
                    ("name", JsValue::from(name.as_str())),
                ])
            })
            .collect(),
    )
}

fn page_name(state: &CanvasState, id: &str) -> Option<String> {
    let JsValue::Array(pages) = &state.pages.value else {
        return None;
    };
    pages.iter().find_map(|page| {
        let page_id = page.get("id").and_then(JsValue::as_str)?;
        (page_id == id).then(|| {
            page.get("name")
                .and_then(JsValue::as_str)
                .unwrap_or("")
                .to_owned()
        })
    })
}

fn check_context(
    state: &CanvasState,
    input: Option<&Value>,
) -> Result<Option<JsValue>, ContextError> {
    let Some(input) = input else {
        return Ok(None);
    };
    if input.is_null() {
        return Ok(None);
    }
    let Some(raw) = input.as_object() else {
        return Err(ContextError::plain("context is an object"));
    };
    let element = match raw.get("element") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let Some(object) = value.as_object() else {
                return Err(ContextError::plain(
                    "context.element names a frame and a selector",
                ));
            };
            let frame_id = object.get("frameId").and_then(Value::as_str);
            let selector = object
                .get("selector")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let Some(frame_id) = frame_id.filter(|id| !id.is_empty()) else {
                return Err(ContextError::plain(
                    "context.element names a frame and a selector",
                ));
            };
            if selector.is_empty() || selector.len() > MAX_SELECTOR_CHARS {
                return Err(ContextError::plain(
                    "context.element names a frame and a selector",
                ));
            }
            let found = targets(&[frame_id.to_owned()], "frame", |id| {
                state
                    .frames
                    .iter()
                    .find(|frame| frame.id == id)
                    .map(|frame| frame.name.clone())
            })?;
            let _ = found;
            let frame = state
                .frames
                .iter()
                .find(|frame| frame.id == frame_id)
                .expect("checked target");
            let label = element_label(&frame.html, selector).unwrap_or_else(|| {
                clip(
                    selector.rsplit('>').next().unwrap_or("").trim(),
                    MAX_LABEL_CHARS,
                )
            });
            Some(JsValue::object(vec![
                ("frameId", JsValue::from(frame_id)),
                ("selector", JsValue::from(selector)),
                ("label", JsValue::from(label)),
            ]))
        }
    };
    let frame_ids = id_list(raw.get("frames"), "frames", MAX_CONTEXT_FRAMES)?;
    let frames = targets(&frame_ids, "frame", |id| {
        state
            .frames
            .iter()
            .find(|frame| frame.id == id)
            .map(|frame| frame.name.clone())
    })?;
    let page_ids = id_list(raw.get("pages"), "pages", MAX_CONTEXT_PAGES)?;
    let pages = targets(&page_ids, "page", |id| page_name(state, id))?;
    let attachment_ids = id_list(raw.get("attachments"), "attachments", MAX_ATTACHMENTS)?;
    let attachments = targets(&attachment_ids, "frame", |id| {
        state
            .frames
            .iter()
            .find(|frame| frame.id == id)
            .map(|frame| frame.name.clone())
    })?;
    if element.is_none() && frames.is_empty() && pages.is_empty() && attachments.is_empty() {
        return Ok(None);
    }
    let mut fields: Vec<(String, JsValue)> = Vec::new();
    if !frames.is_empty() {
        fields.push(("frames".to_owned(), targets_json(&frames)));
    }
    if let Some(element) = element {
        fields.push(("element".to_owned(), element));
    }
    if !pages.is_empty() {
        fields.push(("pages".to_owned(), targets_json(&pages)));
    }
    if !attachments.is_empty() {
        fields.push(("attachments".to_owned(), targets_json(&attachments)));
    }
    Ok(Some(JsValue::Object(fields)))
}

fn chat_thread_id(chat: &CanvasChat) -> String {
    chat.thread_id.clone().unwrap_or_else(|| chat.id.clone())
}

fn chat_json_value(chat: &CanvasChat) -> Value {
    serde_json::from_str(&crate::canvas_state::chat_json(chat).to_json()).unwrap_or(Value::Null)
}

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

pub(crate) async fn gate_role(
    access: &CanvasAccess,
    viewer: &Viewer,
    canvas: &str,
    headers: &HeaderMap,
    need: Role,
) -> Result<Role, Response> {
    let facts = match access.facts_for(viewer, canvas).await {
        Ok(facts) => facts,
        Err(error) => {
            eprintln!("canvas chat route access failed: {}", reasons(&*error));
            return Err(error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await);
        }
    };
    let Some(facts) = facts else {
        return Err(error_response(headers, StatusCode::NOT_FOUND, "not found").await);
    };
    let Some(role) = facts.role(Some(&viewer.user_id)) else {
        return Err(error_response(headers, StatusCode::FORBIDDEN, PRIVATE).await);
    };
    if !role.allows(need) {
        let message = role_denied(need);
        let body = JsValue::object(vec![
            ("error", JsValue::from(message)),
            ("role", JsValue::from(role.as_str())),
        ])
        .to_json();
        return Err(match Json::from_text(body) {
            Ok(json) => json.changed_status(headers, StatusCode::FORBIDDEN).await,
            Err(_) => StatusCode::FORBIDDEN.into_response(),
        });
    }
    Ok(role)
}

async fn context_error_response(headers: &HeaderMap, error: &ContextError) -> Response {
    let mut fields = vec![("error", JsValue::from(error.message.as_str()))];
    if !error.missing.is_empty() {
        fields.push((
            "missing",
            JsValue::Array(
                error
                    .missing
                    .iter()
                    .map(|id| JsValue::from(id.as_str()))
                    .collect(),
            ),
        ));
    }
    let body = JsValue::object(fields).to_json();
    match Json::from_text(body) {
        Ok(json) => json.changed_status(headers, StatusCode::BAD_REQUEST).await,
        Err(_) => StatusCode::BAD_REQUEST.into_response(),
    }
}

pub(crate) async fn resident_limit_response(
    headers: &HeaderMap,
    used: u64,
    limit: u64,
) -> Response {
    let body = JsValue::object(vec![
        ("error", JsValue::from("resident_limit")),
        ("used", JsValue::from(used as f64)),
        ("limit", JsValue::from(limit as f64)),
    ])
    .to_json();
    match Json::from_text(body) {
        Ok(json) => json.changed_status(headers, StatusCode::FORBIDDEN).await,
        Err(_) => StatusCode::FORBIDDEN.into_response(),
    }
}

impl ChatRoutes {
    pub fn new(owner: Arc<CanvasOwner>, access: Arc<CanvasAccess>, node: Arc<Node>) -> Self {
        Self {
            owner,
            access,
            node,
        }
    }

    pub(crate) fn permits(&self, headers: &HeaderMap) -> bool {
        self.owner.permits(headers)
    }

    pub(crate) async fn answer(&self, asked: Asked, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        let headers = parts.headers;
        let is_get = parts.method == Method::GET;
        let body = if is_get {
            Value::Null
        } else {
            let bytes = match to_bytes(body, BODY_LIMIT).await {
                Ok(bytes) => bytes,
                Err(_) => return too_large(&headers).await,
            };
            match parsed_body(&headers, &bytes) {
                Ok(value) => value,
                Err((status, message)) => return fail(&headers, status, message).await,
            }
        };
        let viewer = match self.access.signed_in(&headers).await {
            Ok(Some(viewer)) => viewer,
            Ok(None) => {
                return error_response(&headers, StatusCode::UNAUTHORIZED, "unauthorized").await;
            }
            Err(error) => {
                eprintln!("canvas chat route auth failed: {}", reasons(&*error));
                return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        if viewer.impersonated && !is_get {
            return error_response(
                &headers,
                StatusCode::FORBIDDEN,
                "viewing as another user — read only",
            )
            .await;
        }
        match asked {
            Asked::Get { canvas } => {
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::View).await
                {
                    return response;
                }
                let response = self
                    .owner
                    .content_route(&canvas, ContentOp::Chat(ChatAction::List), headers)
                    .await;
                no_store(response)
            }
            Asked::Post { canvas } => self.post(&viewer, &canvas, &body, &headers).await,
            Asked::EditPlan { message } => {
                let (canvas, _state, _found) = match self.plan_context(&message, &headers).await {
                    Ok(found) => found,
                    Err(response) => return response,
                };
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                let op = ContentOp::Chat(ChatAction::EditPlan {
                    id: message,
                    body: body.clone(),
                });
                self.owner.content_route(&canvas, op, headers).await
            }
            Asked::RemovePlanReference { message } => {
                let (canvas, _state, _found) = match self.plan_context(&message, &headers).await {
                    Ok(found) => found,
                    Err(response) => return response,
                };
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                let screen = js_to_number(field(&body, "screen"));
                let library_id = match field(&body, "libraryId") {
                    Some(Value::String(id)) if !id.is_empty() => id.clone(),
                    _ => String::new(),
                };
                if !screen.is_finite()
                    || screen.fract() != 0.0
                    || screen < 0.0
                    || library_id.is_empty()
                {
                    return fail(
                        &headers,
                        StatusCode::BAD_REQUEST,
                        "screen index and libraryId required",
                    )
                    .await;
                }
                let op = ContentOp::Chat(ChatAction::RemovePlanReference {
                    id: message,
                    screen,
                    library_id,
                });
                self.owner.content_route(&canvas, op, headers).await
            }
            Asked::CancelPlan { message } => {
                let (canvas, _state, _found) = match self.plan_context(&message, &headers).await {
                    Ok(found) => found,
                    Err(response) => return response,
                };
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                let op = ContentOp::Chat(ChatAction::CancelPlan {
                    id: message,
                    by: viewer.name.clone(),
                });
                self.owner.content_route(&canvas, op, headers).await
            }
            Asked::RetryAsk { message } => {
                let (canvas, _found) = match self.ask_context(&message, &headers).await {
                    Ok(found) => found,
                    Err(response) => return response,
                };
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                let metered = match self.consume_meter(&viewer.user_id, &headers).await {
                    Ok(metered) => metered,
                    Err(response) => return response,
                };
                let op = ContentOp::Chat(ChatAction::RetryAsk { id: message });
                let response = self.owner.content_route(&canvas, op, headers).await;
                if !response.status().is_success()
                    && metered
                    && let Err(error) = self.node.chat_refund(&viewer.user_id).await
                {
                    eprintln!("chat allowance refund failed: {error}");
                }
                response
            }
            Asked::StopAsk { message } => {
                let (canvas, _found) = match self.ask_context(&message, &headers).await {
                    Ok(found) => found,
                    Err(response) => return response,
                };
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                let info = match self.node.chat_stop_info(&message).await {
                    Ok(value) => value,
                    Err(error) => {
                        eprintln!("chat stop info failed: {error}");
                        return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY)
                            .await;
                    }
                };
                let waiting = info.get("waiting").and_then(Value::as_bool) == Some(true);
                let plan_id = info
                    .get("planMessageId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let op = ContentOp::Chat(ChatAction::StopAsk {
                    id: message,
                    by: viewer.name.clone(),
                    waiting,
                    plan_id,
                });
                self.owner.content_route(&canvas, op, headers).await
            }
        }
    }

    async fn snapshot(&self, canvas: &str, headers: &HeaderMap) -> Result<CanvasState, Response> {
        match self.owner.chat_snapshot(canvas).await {
            OwnerChatRead::State(state) => Ok(*state),
            OwnerChatRead::Missing => {
                Err(error_response(headers, StatusCode::NOT_FOUND, "not found").await)
            }
            OwnerChatRead::Refused(repairs) => {
                let body = crate::canvas_state::refusal_json_text(&repairs);
                match Json::from_text(body) {
                    Ok(json) => Err(json.changed_status(headers, StatusCode::CONFLICT).await),
                    Err(_) => Err(StatusCode::CONFLICT.into_response()),
                }
            }
            OwnerChatRead::Unavailable => {
                Err(error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await)
            }
        }
    }

    async fn message_canvas(
        &self,
        id: &str,
        headers: &HeaderMap,
        missing: &'static str,
    ) -> Result<String, Response> {
        match self.owner.chat_canvas(id).await {
            Ok(Some(canvas)) => Ok(canvas),
            Ok(None) => Err(error_response(headers, StatusCode::NOT_FOUND, missing).await),
            Err(error) => {
                eprintln!("chat message canvas lookup failed: {error}");
                Err(error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await)
            }
        }
    }

    async fn plan_context(
        &self,
        id: &str,
        headers: &HeaderMap,
    ) -> Result<(String, CanvasState, CanvasChat), Response> {
        let canvas = self.message_canvas(id, headers, "plan not found").await?;
        let state = self.snapshot(&canvas, headers).await?;
        let Some(message) = state.chat.iter().find(|chat| chat.id == id).cloned() else {
            return Err(error_response(headers, StatusCode::NOT_FOUND, "plan not found").await);
        };
        if message.plan.is_none() {
            return Err(error_response(headers, StatusCode::NOT_FOUND, "plan not found").await);
        }
        Ok((canvas, state, message))
    }

    async fn ask_context(
        &self,
        id: &str,
        headers: &HeaderMap,
    ) -> Result<(String, CanvasChat), Response> {
        let canvas = self.message_canvas(id, headers, "ask not found").await?;
        let state = self.snapshot(&canvas, headers).await?;
        let Some(message) = state
            .chat
            .iter()
            .find(|chat| chat.id == id && chat.for_agent)
            .cloned()
        else {
            return Err(error_response(headers, StatusCode::NOT_FOUND, "ask not found").await);
        };
        Ok((canvas, message))
    }

    async fn consume_meter(&self, user_id: &str, headers: &HeaderMap) -> Result<bool, Response> {
        let gate = match self.node.chat_consume(user_id).await {
            Ok(value) => value,
            Err(error) => {
                eprintln!("chat allowance failed: {error}");
                return Err(error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await);
            }
        };
        if gate.get("ok").and_then(Value::as_bool) != Some(true) {
            let used = gate.get("used").and_then(Value::as_u64).unwrap_or(0);
            let limit = gate.get("limit").and_then(Value::as_u64).unwrap_or(0);
            return Err(resident_limit_response(headers, used, limit).await);
        }
        Ok(gate.get("metered").and_then(Value::as_bool) == Some(true))
    }

    async fn post(
        &self,
        viewer: &Viewer,
        canvas: &str,
        body: &Value,
        headers: &HeaderMap,
    ) -> Response {
        let role = match gate_role(&self.access, viewer, canvas, headers, Role::Comment).await {
            Ok(role) => role,
            Err(response) => return response,
        };
        let ask_agent = role.allows(Role::Edit);
        let raw_text = match field(body, "text") {
            None | Some(Value::Null) => String::new(),
            Some(value) => js_string(value),
        };
        let clean_text =
            slice_utf16(crate::canvas_state::js_trim(&raw_text), MAX_CHAT_TEXT_CHARS).to_owned();
        if clean_text.is_empty() {
            return fail(headers, StatusCode::BAD_REQUEST, "empty text").await;
        }
        let state = match self.owner.chat_snapshot(canvas).await {
            OwnerChatRead::State(state) => state,
            OwnerChatRead::Missing => {
                return error_response(headers, StatusCode::NOT_FOUND, "not found").await;
            }
            OwnerChatRead::Refused(repairs) => {
                let body = crate::canvas_state::refusal_json_text(&repairs);
                return match Json::from_text(body) {
                    Ok(json) => json.changed_status(headers, StatusCode::CONFLICT).await,
                    Err(_) => StatusCode::CONFLICT.into_response(),
                };
            }
            OwnerChatRead::Unavailable => {
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let thread_input = string_field(body, "threadId").filter(|id| !id.is_empty());
        let root = match thread_input {
            Some(thread_id) => match state.chat.iter().find(|chat| chat.id == thread_id) {
                Some(found) => Some(chat_thread_id(found)),
                None => {
                    return error_response(headers, StatusCode::NOT_FOUND, "thread not found")
                        .await;
                }
            },
            None => None,
        };
        let thread_messages: Vec<Value> = match &root {
            Some(root) => {
                let mut thread: Vec<&CanvasChat> = state
                    .chat
                    .iter()
                    .filter(|chat| chat_thread_id(chat) == *root)
                    .collect();
                thread.sort_by_key(|left| left.at);
                thread.iter().map(|chat| chat_json_value(chat)).collect()
            }
            None => Vec::new(),
        };
        let prepare_body = json!({
            "canvasId": canvas,
            "userId": viewer.user_id,
            "text": raw_text,
            "threadId": root,
            "thread": thread_messages,
            "askAgent": ask_agent,
            "runner": body.get("runner").cloned().unwrap_or(Value::Null),
        });
        let prepared = match self.node.chat_prepare(&prepare_body).await {
            Ok(value) => value,
            Err(error) => {
                eprintln!("chat prepare failed: {error}");
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let mentioned = prepared
            .get("mentionedName")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let runner_pick = prepared
            .get("runner")
            .filter(|value| !value.is_null())
            .map(JsValue::from_serde);
        let answers: Vec<(String, Option<String>)> = prepared
            .get("answers")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let run_id = item.get("runId")?.as_str()?.to_owned();
                        let message_id = item
                            .get("messageId")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        Some((run_id, message_id))
                    })
                    .collect()
            })
            .unwrap_or_default();
        if mentioned.is_some() && !ask_agent {
            return fail(
                headers,
                StatusCode::FORBIDDEN,
                "asking an agent to change the canvas needs edit access",
            )
            .await;
        }
        let context = match check_context(&state, field(body, "context")) {
            Ok(context) => context,
            Err(error) => return context_error_response(headers, &error).await,
        };
        let needs_meter = answers.is_empty() && (mentioned.is_some() || ask_agent);
        let mut metered = false;
        if needs_meter {
            let gate = match self.node.chat_consume(&viewer.user_id).await {
                Ok(value) => value,
                Err(error) => {
                    eprintln!("chat allowance failed: {error}");
                    return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
                }
            };
            if gate.get("ok").and_then(Value::as_bool) != Some(true) {
                let used = gate.get("used").and_then(Value::as_u64).unwrap_or(0);
                let limit = gate.get("limit").and_then(Value::as_u64).unwrap_or(0);
                return resident_limit_response(headers, used, limit).await;
            }
            metered = gate.get("metered").and_then(Value::as_bool) == Some(true);
        }
        let id = match random_id::<8>() {
            Ok(id) => id,
            Err(_) => {
                if metered {
                    let _ = self.node.chat_refund(&viewer.user_id).await;
                }
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let head = state.chat.iter().map(|chat| chat.at).max().unwrap_or(0);
        let at = now_ms().max(head.saturating_add(1));
        let for_agent = answers.is_empty() && (mentioned.is_some() || ask_agent);
        let target_agent =
            for_agent.then(|| mentioned.clone().unwrap_or_else(|| "Diazo".to_owned()));
        let message = CanvasChat {
            id: id.clone(),
            canvas_id: canvas.to_owned(),
            thread_id: root.clone(),
            from_name: viewer.name.clone(),
            from_user_id: Some(viewer.user_id.clone()),
            agent: false,
            text: clean_text,
            context,
            design: None,
            plan: None,
            runner: runner_pick,
            at,
            for_agent,
            target_agent,
            claimed_by: None,
            claimed_at: None,
            answered_at: None,
            failed_at: None,
            failure_reason: None,
        };
        let mut reopen_ids: Vec<String> = Vec::new();
        for (_, message_id) in &answers {
            if let Some(message_id) = message_id
                && !reopen_ids.contains(message_id)
            {
                reopen_ids.push(message_id.clone());
            }
        }
        let reopened_json: Vec<Value> = reopen_ids
            .iter()
            .filter_map(|message_id| {
                let found = state.chat.iter().find(|chat| &chat.id == message_id)?;
                let mut next = found.clone();
                next.answered_at = None;
                next.claimed_by = None;
                next.claimed_at = None;
                Some(chat_json_value(&next))
            })
            .collect();
        let response = self
            .owner
            .content_route(
                canvas,
                ContentOp::Chat(ChatAction::PostHuman {
                    message: Box::new(message.clone()),
                    reopen: reopen_ids,
                }),
                headers.clone(),
            )
            .await;
        if !response.status().is_success() {
            if metered && let Err(error) = self.node.chat_refund(&viewer.user_id).await {
                eprintln!("chat allowance refund failed: {error}");
            }
            return response;
        }
        let (parts, answer_body) = response.into_parts();
        let bytes = match to_bytes(answer_body, usize::MAX).await {
            Ok(bytes) => bytes,
            Err(error) => {
                eprintln!("chat post answer failed: {error}");
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let stored_message = match serde_json::from_slice::<Value>(&bytes) {
            Ok(value) => value,
            Err(_) => chat_json_value(&message),
        };
        let committed = json!({
            "canvasId": canvas,
            "message": stored_message,
            "reopened": reopened_json,
            "answerRunIds": answers.iter().map(|(run_id, _)| run_id).collect::<Vec<_>>(),
        });
        if let Err(error) = self.node.chat_committed(&committed).await {
            eprintln!("chat committed event failed: {error}; retrying");
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            if let Err(error) = self.node.chat_committed(&committed).await {
                eprintln!("chat committed event retry failed: {error}");
            }
        }
        no_store(Response::from_parts(parts, Body::from(bytes)))
    }

    pub(crate) async fn internal(
        &self,
        action: &str,
        headers: &HeaderMap,
        body: &Value,
    ) -> Response {
        let empty_headers = HeaderMap::new();
        let canvas = string_field(body, "canvasId").map(str::to_owned);
        let by_id = match action {
            "design-waiting" | "design-take" | "plan-design" | "hand-design" | "answer"
            | "await" | "fail" | "message" => match string_field(body, "id") {
                Some(id) => match self.owner.chat_canvas(id).await {
                    Ok(canvas) => canvas,
                    Err(error) => {
                        eprintln!("chat internal lookup failed: {error}");
                        return error_response(
                            &empty_headers,
                            StatusCode::SERVICE_UNAVAILABLE,
                            AWAY,
                        )
                        .await;
                    }
                },
                None => None,
            },
            _ => None,
        };
        let missing_by_id = |wait_or_changed: &str| -> Response {
            let body = match wait_or_changed {
                "await" => json!({"message": null, "waited": false}),
                "fail" => json!({"message": null, "changed": false}),
                "answer" => json!({"message": null, "changed": false}),
                _ => Value::Null,
            };
            AxumJson(body).into_response()
        };
        let op = match action {
            "waiting" | "take" => {
                let Some(canvas_id) = canvas.clone() else {
                    return fail(&empty_headers, StatusCode::BAD_REQUEST, "canvasId required")
                        .await;
                };
                let agent_name = string_field(body, "agentName").unwrap_or("").to_owned();
                let payer = string_field(body, "payer").map(str::to_owned);
                let runner = string_field(body, "runner").map(str::to_owned);
                let only = field(body, "only").and_then(Value::as_array).map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect::<Vec<_>>()
                });
                let _ = canvas_id;
                if action == "waiting" {
                    ContentOp::Chat(ChatAction::Waiting {
                        agent_name,
                        payer,
                        runner,
                        only,
                    })
                } else {
                    ContentOp::Chat(ChatAction::Take {
                        agent_name,
                        payer,
                        runner,
                        only,
                    })
                }
            }
            "agent-post" => {
                let from = string_field(body, "from").unwrap_or("").to_owned();
                let text = string_field(body, "text").unwrap_or("").to_owned();
                let thread_id = string_field(body, "threadId")
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned);
                let plan = field(body, "plan")
                    .filter(|value| !value.is_null())
                    .map(JsValue::from_serde);
                let runner = field(body, "runner")
                    .filter(|value| !value.is_null())
                    .map(JsValue::from_serde);
                ContentOp::Chat(ChatAction::AgentPost {
                    from,
                    text,
                    thread_id,
                    plan,
                    runner,
                })
            }
            "design-waiting" => match by_id.clone() {
                Some(_) => ContentOp::Chat(ChatAction::DesignWaiting {
                    id: string_field(body, "id").unwrap_or("").to_owned(),
                }),
                None => return missing_by_id(""),
            },
            "design-take" => match by_id.clone() {
                Some(_) => ContentOp::Chat(ChatAction::DesignTake {
                    id: string_field(body, "id").unwrap_or("").to_owned(),
                    agent_name: string_field(body, "agentName").unwrap_or("").to_owned(),
                }),
                None => return missing_by_id(""),
            },
            "plan-design" => match by_id.clone() {
                Some(_) => ContentOp::Chat(ChatAction::PlanDesign {
                    id: string_field(body, "id").unwrap_or("").to_owned(),
                    design: field(body, "design")
                        .map(JsValue::from_serde)
                        .unwrap_or(JsValue::Null),
                }),
                None => return missing_by_id(""),
            },
            "hand-design" => match by_id.clone() {
                Some(_) => ContentOp::Chat(ChatAction::HandDesign {
                    id: string_field(body, "id").unwrap_or("").to_owned(),
                }),
                None => return missing_by_id(""),
            },
            "answer" => match by_id.clone() {
                Some(_) => ContentOp::Chat(ChatAction::Answer {
                    id: string_field(body, "id").unwrap_or("").to_owned(),
                }),
                None => return missing_by_id("answer"),
            },
            "await" => match by_id.clone() {
                Some(_) => ContentOp::Chat(ChatAction::Await {
                    id: string_field(body, "id").unwrap_or("").to_owned(),
                }),
                None => return missing_by_id("await"),
            },
            "fail" => match by_id.clone() {
                Some(_) => ContentOp::Chat(ChatAction::Fail {
                    id: string_field(body, "id").unwrap_or("").to_owned(),
                    reason: string_field(body, "reason").unwrap_or("").to_owned(),
                }),
                None => return missing_by_id("fail"),
            },
            "revise-plans" => ContentOp::Chat(ChatAction::RevisePlans {
                root_id: string_field(body, "rootId").unwrap_or("").to_owned(),
                except_id: string_field(body, "exceptId").unwrap_or("").to_owned(),
            }),
            "message" => match by_id.clone() {
                Some(_) => ContentOp::Chat(ChatAction::Message {
                    id: string_field(body, "id").unwrap_or("").to_owned(),
                }),
                None => return missing_by_id(""),
            },
            "thread" => ContentOp::Chat(ChatAction::Thread {
                root_id: string_field(body, "rootId").unwrap_or("").to_owned(),
            }),
            _ => return AxumJson(json!({"error": "unknown chat action"})).into_response(),
        };
        let target = match canvas.or(by_id) {
            Some(canvas) => canvas,
            None => return AxumJson(Value::Null).into_response(),
        };
        let _ = headers;
        self.owner.content_route(&target, op, empty_headers).await
    }
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    let parts = express_route::segments(uri)?;
    match (method, parts.as_slice()) {
        (&Method::GET, [api, canvases, canvas, chat])
            if express_route::literal(api, "api")
                && express_route::literal(canvases, "canvases")
                && express_route::literal(chat, "chat") =>
        {
            Some(Asked::Get {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::POST, [api, canvases, canvas, chat])
            if express_route::literal(api, "api")
                && express_route::literal(canvases, "canvases")
                && express_route::literal(chat, "chat") =>
        {
            Some(Asked::Post {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::PATCH, [api, chat, message, plan])
            if express_route::literal(api, "api")
                && express_route::literal(chat, "chat")
                && express_route::literal(plan, "plan") =>
        {
            Some(Asked::EditPlan {
                message: express_route::param(message)?,
            })
        }
        (&Method::DELETE, [api, chat, message, plan, references])
            if express_route::literal(api, "api")
                && express_route::literal(chat, "chat")
                && express_route::literal(plan, "plan")
                && express_route::literal(references, "references") =>
        {
            Some(Asked::RemovePlanReference {
                message: express_route::param(message)?,
            })
        }
        (&Method::POST, [api, chat, message, cancel])
            if express_route::literal(api, "api")
                && express_route::literal(chat, "chat")
                && express_route::literal(cancel, "cancel") =>
        {
            Some(Asked::CancelPlan {
                message: express_route::param(message)?,
            })
        }
        (&Method::POST, [api, chat, message, retry])
            if express_route::literal(api, "api")
                && express_route::literal(chat, "chat")
                && express_route::literal(retry, "retry") =>
        {
            Some(Asked::RetryAsk {
                message: express_route::param(message)?,
            })
        }
        (&Method::POST, [api, chat, message, stop])
            if express_route::literal(api, "api")
                && express_route::literal(chat, "chat")
                && express_route::literal(stop, "stop") =>
        {
            Some(Asked::StopAsk {
                message: express_route::param(message)?,
            })
        }
        _ => None,
    }
}
