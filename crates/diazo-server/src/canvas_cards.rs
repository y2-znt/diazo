//! Plan launch and board cards in the Rust canvas owner (DIA-209): the
//! public card routes and the internal task calls the Node worker makes while
//! Rust owns the `tasks` rows.

use std::sync::Arc;

use axum::{
    Json as AxumJson,
    body::to_bytes,
    extract::Request,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use crate::{
    canvas_access::{CanvasAccess, Role},
    canvas_chat::{gate_role, resident_limit_response},
    canvas_content_edits::{ChatAction, ContentOp},
    canvas_owner::{CanvasOwner, OwnerChatRead, error_message, error_response},
    canvas_state::{CanvasChat, CanvasState},
    canvas_tasks::{
        ActorFields, RouteChoice, TaskAction, parse_card_route, route_refusal_for, same_route,
    },
    database::reasons,
    express_route,
    jsjson::JsValue,
    json::Json,
    node::{AWAY, Node},
    preferences::{BODY_LIMIT, fail, parsed_body, too_large},
    session::Viewer,
};

const ROUTE_PROBLEM: &str = "route is { to: \"any\" } or { to: \"outside\", agent? }, where agent is the name of an outside agent";

pub struct CardRoutes {
    owner: Arc<CanvasOwner>,
    access: Arc<CanvasAccess>,
    node: Arc<Node>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CardAsked {
    LaunchPlan { message: String },
    Create { canvas: String },
    Route { canvas: String, card: String },
    Done { canvas: String, card: String },
    Retry { canvas: String, card: String },
    Stop { canvas: String, card: String },
}

fn task_op(action: TaskAction) -> ContentOp {
    ContentOp::Task(Box::new(action))
}

fn field<'a>(body: &'a Value, key: &str) -> Option<&'a Value> {
    body.as_object()?.get(key)
}

fn string_field<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    field(body, key).and_then(Value::as_str)
}

fn optional_string(body: &Value, key: &str) -> Option<String> {
    string_field(body, key).map(str::to_owned)
}

impl CardRoutes {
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

    pub(crate) async fn answer(&self, asked: CardAsked, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        let headers = parts.headers;
        let method = parts.method;
        let body = if method == Method::GET {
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
                eprintln!("canvas card route auth failed: {}", reasons(&*error));
                return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        if viewer.impersonated {
            return error_response(
                &headers,
                StatusCode::FORBIDDEN,
                "viewing as another user — read only",
            )
            .await;
        }
        match asked {
            CardAsked::LaunchPlan { message } => {
                self.launch_plan(&viewer, &message, &headers).await
            }
            CardAsked::Create { canvas } => {
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                self.create_card(&viewer, &canvas, &body, &headers).await
            }
            CardAsked::Route { canvas, card } => {
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                let Some(choice) = parse_card_route(Some(&body)) else {
                    return error_message(&headers, StatusCode::BAD_REQUEST, ROUTE_PROBLEM).await;
                };
                self.change_route(&viewer, &canvas, &card, choice, &headers)
                    .await
            }
            CardAsked::Done { canvas, card } => {
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                let op = task_op(TaskAction::Complete { id: card });
                self.owner.content_route(&canvas, op, headers).await
            }
            CardAsked::Retry { canvas, card } => {
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                self.retry_card(&viewer, &canvas, &card, &headers).await
            }
            CardAsked::Stop { canvas, card } => {
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                let op = task_op(TaskAction::Stop {
                    id: card,
                    by: viewer.name.clone(),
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

    async fn message_canvas(&self, id: &str, headers: &HeaderMap) -> Result<String, Response> {
        match self.owner.chat_canvas(id).await {
            Ok(Some(canvas)) => Ok(canvas),
            Ok(None) => Err(error_response(headers, StatusCode::NOT_FOUND, "plan not found").await),
            Err(error) => {
                eprintln!("plan message canvas lookup failed: {error}");
                Err(error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await)
            }
        }
    }

    async fn plan_context(
        &self,
        id: &str,
        headers: &HeaderMap,
    ) -> Result<(String, CanvasState, CanvasChat), Response> {
        let canvas = self.message_canvas(id, headers).await?;
        let state = self.snapshot(&canvas, headers).await?;
        let Some(message) = state.chat.iter().find(|chat| chat.id == id).cloned() else {
            return Err(error_response(headers, StatusCode::NOT_FOUND, "plan not found").await);
        };
        if message.plan.is_none() {
            return Err(error_response(headers, StatusCode::NOT_FOUND, "plan not found").await);
        }
        Ok((canvas, state, message))
    }

    async fn consume(&self, user_id: &str, headers: &HeaderMap) -> Result<bool, Response> {
        let gate = match self.node.chat_consume(user_id).await {
            Ok(value) => value,
            Err(error) => {
                eprintln!("card allowance failed: {error}");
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

    async fn refund(&self, user: &str) {
        if let Err(error) = self.node.chat_refund(user).await {
            eprintln!("cards allowance refund failed: {error}");
        }
    }

    async fn launch_plan(&self, viewer: &Viewer, id: &str, headers: &HeaderMap) -> Response {
        let (canvas, state, message) = match self.plan_context(id, headers).await {
            Ok(found) => found,
            Err(response) => return response,
        };
        if let Err(response) = gate_role(&self.access, viewer, &canvas, headers, Role::Edit).await {
            return response;
        }
        let plan = message.plan.clone().unwrap_or(JsValue::Null);
        let status = plan
            .get("status")
            .and_then(JsValue::as_str)
            .unwrap_or("undefined")
            .to_owned();
        if !matches!(status.as_str(), "proposed" | "approved") {
            return error_message(headers, StatusCode::CONFLICT, &format!("plan is {status}"))
                .await;
        }
        let screen_count = plan
            .get("screens")
            .and_then(JsValue::as_array)
            .map(<[JsValue]>::len)
            .unwrap_or(0);
        let mut metered = 0_usize;
        for _ in 0..screen_count {
            match self.consume(&viewer.user_id, headers).await {
                Ok(true) => metered += 1,
                Ok(false) => {}
                Err(response) => {
                    for _ in 0..metered {
                        self.refund(&viewer.user_id).await;
                    }
                    return response;
                }
            }
        }
        let _ = state;
        let op = ContentOp::Chat(ChatAction::LaunchPlan {
            id: id.to_owned(),
            launcher_name: viewer.name.clone(),
            launcher_user_id: viewer.user_id.clone(),
        });
        let response = self.owner.content_route(&canvas, op, headers.clone()).await;
        if !response.status().is_success() {
            for _ in 0..metered {
                self.refund(&viewer.user_id).await;
            }
        }
        response
    }

    async fn create_card(
        &self,
        viewer: &Viewer,
        canvas: &str,
        body: &Value,
        headers: &HeaderMap,
    ) -> Response {
        let raw_title = match field(body, "title") {
            None | Some(Value::Null) => String::new(),
            Some(value) => crate::canvas_edits::js_string(value),
        };
        if crate::canvas_state::js_trim(&raw_title).is_empty() {
            return fail(headers, StatusCode::BAD_REQUEST, "empty title").await;
        }
        let choice = match field(body, "route") {
            None | Some(Value::Null) => RouteChoice::Any,
            Some(value) => match parse_card_route(Some(value)) {
                Some(choice) => choice,
                None => {
                    return error_message(headers, StatusCode::BAD_REQUEST, ROUTE_PROBLEM).await;
                }
            },
        };
        let mut held_task = None;
        if matches!(choice, RouteChoice::Any) {
            match self.consume(&viewer.user_id, headers).await {
                Ok(true) => held_task = Some(viewer.user_id.clone()),
                Ok(false) => {}
                Err(response) => return response,
            }
        }
        let route = match &choice {
            RouteChoice::Any => None,
            RouteChoice::Outside { agent } => Some(json!({
                "to": "outside",
                "agent": agent,
            })),
        };
        let op = task_op(TaskAction::AddCard(Box::new(
            crate::canvas_tasks::AddCardAction {
                title: raw_title,
                from: viewer.name.clone(),
                agents: field(body, "agents").cloned(),
                attachments: field(body, "attachments").cloned(),
                from_user_id: Some(viewer.user_id.clone()),
                scope: field(body, "scope").cloned(),
                runner: field(body, "runner").cloned(),
                references: None,
                route,
                held_task,
                thread_id: None,
            },
        )));
        self.owner.content_route(canvas, op, headers.clone()).await
    }

    async fn change_route(
        &self,
        viewer: &Viewer,
        canvas: &str,
        card_id: &str,
        choice: RouteChoice,
        headers: &HeaderMap,
    ) -> Response {
        let state = match self.snapshot(canvas, headers).await {
            Ok(state) => state,
            Err(response) => return response,
        };
        let Some(card) = state
            .tasks
            .iter()
            .find(|task| task.id == card_id && task.queued_by.is_some())
            .cloned()
        else {
            return error_message(headers, StatusCode::NOT_FOUND, "card not found").await;
        };
        let duel = match self.owner.task_is_duel(canvas, card_id).await {
            Ok(duel) => duel,
            Err(error) => {
                eprintln!("card run lookup failed: {}", reasons(&*error));
                false
            }
        };
        if let Some(refusal) = route_refusal_for(&card, duel) {
            return error_message(headers, StatusCode::CONFLICT, &refusal).await;
        }
        let target = choice.route();
        if same_route(card.route.as_ref(), target.as_ref()) {
            let body = crate::canvas_tasks::task_json(&card).to_json();
            return match Json::from_text(body) {
                Ok(json) => json.changed_status(headers, StatusCode::OK).await,
                Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
            };
        }
        let mut held_task = None;
        let mut metered = false;
        if matches!(choice, RouteChoice::Any) {
            match self.consume(&viewer.user_id, headers).await {
                Ok(true) => {
                    metered = true;
                    held_task = Some(viewer.user_id.clone());
                }
                Ok(false) => {}
                Err(response) => return response,
            }
        }
        let op = task_op(TaskAction::SetRoute {
            id: card_id.to_owned(),
            choice,
            by: viewer.name.clone(),
            held_task: held_task.clone(),
        });
        let response = self.owner.content_route(canvas, op, headers.clone()).await;
        if !response.status().is_success() {
            if metered {
                self.refund(&viewer.user_id).await;
            }
            return response;
        }
        let (parts, response_body) = response.into_parts();
        let bytes = match to_bytes(response_body, 8 * 1024 * 1024).await {
            Ok(bytes) => bytes,
            Err(_) => {
                if metered {
                    self.refund(&viewer.user_id).await;
                }
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let metadata: Value = match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(_) => {
                if metered {
                    self.refund(&viewer.user_id).await;
                }
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let changed = metadata.get("changed").and_then(Value::as_bool) == Some(true);
        if !changed {
            if metered {
                self.refund(&viewer.user_id).await;
            }
        } else if let Some(released) = metadata.get("released").and_then(Value::as_str) {
            self.refund(released).await;
        }
        let card = metadata.get("card").cloned().unwrap_or(Value::Null);
        match Json::from_text(card.to_string()) {
            Ok(json) => {
                let _ = parts;
                json.changed_status(headers, StatusCode::OK).await
            }
            Err(_) => error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
        }
    }

    async fn retry_card(
        &self,
        viewer: &Viewer,
        canvas: &str,
        card_id: &str,
        headers: &HeaderMap,
    ) -> Response {
        let state = match self.snapshot(canvas, headers).await {
            Ok(state) => state,
            Err(response) => return response,
        };
        let Some(card) = state
            .tasks
            .iter()
            .find(|task| task.id == card_id && task.queued_by.is_some())
        else {
            return error_message(headers, StatusCode::NOT_FOUND, "card not found").await;
        };
        let outside = card.route.is_some();
        let mut held_task = None;
        if !outside {
            match self.consume(&viewer.user_id, headers).await {
                Ok(true) => held_task = Some(viewer.user_id.clone()),
                Ok(false) => {}
                Err(response) => return response,
            }
        }
        let op = task_op(TaskAction::Retry {
            id: card_id.to_owned(),
            by: viewer.name.clone(),
            held_task,
        });
        self.owner.content_route(canvas, op, headers.clone()).await
    }

    pub(crate) async fn internal(
        &self,
        action: &str,
        headers: &HeaderMap,
        body: &Value,
    ) -> Response {
        let empty = HeaderMap::new();
        let _ = headers;
        let canvas = string_field(body, "canvasId").map(str::to_owned);
        if action == "task-canvas" {
            let id = string_field(body, "id").unwrap_or("");
            let answer = match self.owner.task_canvas(id).await {
                Ok(Some(canvas)) => JsValue::from(canvas),
                Ok(None) => JsValue::Null,
                Err(error) => {
                    eprintln!("task canvas lookup failed: {}", reasons(&*error));
                    return error_response(&empty, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
                }
            };
            return internal_json(answer).await;
        }
        let Some(canvas) = canvas else {
            return fail(&empty, StatusCode::BAD_REQUEST, "canvasId required").await;
        };
        let op = match action {
            "waiting" | "take" => {
                let agent_name = string_field(body, "agentName").unwrap_or("").to_owned();
                let payer = optional_string(body, "payer");
                let runner = optional_string(body, "runner");
                if action == "waiting" {
                    task_op(TaskAction::Waiting {
                        agent_name,
                        payer,
                        runner,
                    })
                } else {
                    let only = field(body, "only").and_then(Value::as_array).map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect::<Vec<_>>()
                    });
                    task_op(TaskAction::Take {
                        agent_name,
                        payer,
                        runner,
                        only,
                    })
                }
            }
            "board" => task_op(TaskAction::Board {
                id: string_field(body, "cardId").unwrap_or("").to_owned(),
            }),
            "advance" => task_op(TaskAction::Advance {
                id: string_field(body, "cardId").unwrap_or("").to_owned(),
                actor: ActorFields::from_value(field(body, "actor")),
            }),
            "complete" => task_op(TaskAction::Complete {
                id: string_field(body, "cardId").unwrap_or("").to_owned(),
            }),
            "fail" => task_op(TaskAction::Fail {
                id: string_field(body, "cardId").unwrap_or("").to_owned(),
                reason: string_field(body, "reason").unwrap_or("").to_owned(),
            }),
            "stop" => task_op(TaskAction::Stop {
                id: string_field(body, "cardId").unwrap_or("").to_owned(),
                by: string_field(body, "by").unwrap_or("").to_owned(),
            }),
            "retry" => task_op(TaskAction::Retry {
                id: string_field(body, "cardId").unwrap_or("").to_owned(),
                by: string_field(body, "by").unwrap_or("").to_owned(),
                held_task: optional_string(body, "heldTask"),
            }),
            "await-answer" => task_op(TaskAction::AwaitAnswer {
                id: string_field(body, "cardId").unwrap_or("").to_owned(),
                agent_name: string_field(body, "agentName").unwrap_or("").to_owned(),
            }),
            "set-status" => task_op(TaskAction::SetStatus {
                actor: ActorFields::from_value(field(body, "actor")),
                status: string_field(body, "status").unwrap_or("").to_owned(),
            }),
            "add-card" => {
                let title = match field(body, "title") {
                    None | Some(Value::Null) => String::new(),
                    Some(value) => crate::canvas_edits::js_string(value),
                };
                task_op(TaskAction::AddCard(Box::new(
                    crate::canvas_tasks::AddCardAction {
                        title,
                        from: string_field(body, "from").unwrap_or("").to_owned(),
                        agents: field(body, "agents").cloned(),
                        attachments: field(body, "attachments").cloned(),
                        from_user_id: optional_string(body, "fromUserId"),
                        scope: field(body, "scope").cloned(),
                        runner: field(body, "runner").cloned(),
                        references: field(body, "references").cloned(),
                        route: field(body, "route").cloned(),
                        held_task: optional_string(body, "heldTask"),
                        thread_id: optional_string(body, "threadId"),
                    },
                )))
            }
            "reconcile" => {
                let tasks = field(body, "tasks")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| {
                                let id = item.get("id")?.as_str()?.to_owned();
                                Some(crate::canvas_tasks::ReconcileTask {
                                    id,
                                    ended_at: item.get("endedAt").and_then(Value::as_i64),
                                    failed_at: item.get("failedAt").and_then(Value::as_i64),
                                    failure_reason: item
                                        .get("failureReason")
                                        .and_then(Value::as_str)
                                        .map(str::to_owned),
                                })
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                task_op(TaskAction::Reconcile { tasks })
            }
            "set-route" => {
                let Some(choice) = parse_card_route(field(body, "choice")) else {
                    return error_message(&empty, StatusCode::BAD_REQUEST, ROUTE_PROBLEM).await;
                };
                task_op(TaskAction::SetRoute {
                    id: string_field(body, "cardId").unwrap_or("").to_owned(),
                    choice,
                    by: string_field(body, "by").unwrap_or("").to_owned(),
                    held_task: optional_string(body, "heldTask"),
                })
            }
            _ => {
                return AxumJson(json!({"error": "unknown task action"})).into_response();
            }
        };
        self.owner.content_route(&canvas, op, empty).await
    }
}

async fn internal_json(value: JsValue) -> Response {
    match Json::from_text(value.to_json()) {
        Ok(json) => json.changed_status(&HeaderMap::new(), StatusCode::OK).await,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<CardAsked> {
    let parts = express_route::segments(uri)?;
    let literal = express_route::literal;
    match (method, parts.as_slice()) {
        (&Method::POST, [api, chat, message, launch])
            if literal(api, "api") && literal(chat, "chat") && literal(launch, "launch") =>
        {
            Some(CardAsked::LaunchPlan {
                message: express_route::param(message)?,
            })
        }
        (&Method::POST, [api, canvases, canvas, cards])
            if literal(api, "api") && literal(canvases, "canvases") && literal(cards, "cards") =>
        {
            Some(CardAsked::Create {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::PATCH, [api, canvases, canvas, cards, card, route])
            if literal(api, "api")
                && literal(canvases, "canvases")
                && literal(cards, "cards")
                && literal(route, "route") =>
        {
            Some(CardAsked::Route {
                canvas: express_route::param(canvas)?,
                card: express_route::param(card)?,
            })
        }
        (&Method::POST, [api, canvases, canvas, cards, card, done])
            if literal(api, "api")
                && literal(canvases, "canvases")
                && literal(cards, "cards")
                && literal(done, "done") =>
        {
            Some(CardAsked::Done {
                canvas: express_route::param(canvas)?,
                card: express_route::param(card)?,
            })
        }
        (&Method::POST, [api, canvases, canvas, cards, card, retry])
            if literal(api, "api")
                && literal(canvases, "canvases")
                && literal(cards, "cards")
                && literal(retry, "retry") =>
        {
            Some(CardAsked::Retry {
                canvas: express_route::param(canvas)?,
                card: express_route::param(card)?,
            })
        }
        (&Method::POST, [api, canvases, canvas, cards, card, stop])
            if literal(api, "api")
                && literal(canvases, "canvases")
                && literal(cards, "cards")
                && literal(stop, "stop") =>
        {
            Some(CardAsked::Stop {
                canvas: express_route::param(canvas)?,
                card: express_route::param(card)?,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_card_routes_are_ours() {
        for (method, uri) in [
            (Method::POST, "/api/chat/m1/launch"),
            (Method::POST, "/api/canvases/c1/cards"),
            (Method::PATCH, "/api/canvases/c1/cards/k1/route"),
            (Method::POST, "/api/canvases/c1/cards/k1/done"),
            (Method::POST, "/api/canvases/c1/cards/k1/retry"),
            (Method::POST, "/api/canvases/c1/cards/k1/stop"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_some(),
                "{method} {uri}"
            );
        }
        for (method, uri) in [
            (Method::GET, "/api/canvases/c1/cards"),
            (Method::DELETE, "/api/canvases/c1/cards/k1/route"),
            (Method::POST, "/api/canvases/c1/cards/k1/feedback"),
            (Method::GET, "/api/chat/m1/launch"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_none(),
                "{method} {uri}"
            );
        }
    }
}
