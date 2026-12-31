//! Public task feedback routes and the internal feedback calls the Node
//! worker makes while Rust owns the `feedback` rows (DIA-209).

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
    canvas_content_edits::ContentOp,
    canvas_feedback::{FeedbackAction, ReconcileFeedback},
    canvas_owner::{CanvasOwner, OwnerChatRead, error_message, error_response},
    canvas_state::CanvasState,
    database::reasons,
    express_route,
    json::Json,
    node::{AWAY, Node},
    preferences::{BODY_LIMIT, fail, parsed_body, too_large},
    session::Viewer,
};

pub struct FeedbackRoutes {
    owner: Arc<CanvasOwner>,
    access: Arc<CanvasAccess>,
    node: Arc<Node>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FeedbackAsked {
    Add { task: String },
    Retry { feedback: String },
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

fn feedback_op(action: FeedbackAction) -> ContentOp {
    ContentOp::Feedback(Box::new(action))
}

impl FeedbackRoutes {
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

    pub(crate) async fn answer(&self, asked: FeedbackAsked, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        let headers = parts.headers;
        let bytes = match to_bytes(body, BODY_LIMIT).await {
            Ok(bytes) => bytes,
            Err(_) => return too_large(&headers).await,
        };
        let body = match parsed_body(&headers, &bytes) {
            Ok(value) => value,
            Err((status, message)) => return fail(&headers, status, message).await,
        };
        let viewer = match self.access.signed_in(&headers).await {
            Ok(Some(viewer)) => viewer,
            Ok(None) => {
                return error_response(&headers, StatusCode::UNAUTHORIZED, "unauthorized").await;
            }
            Err(error) => {
                eprintln!("feedback route auth failed: {}", reasons(&*error));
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
            FeedbackAsked::Add { task } => self.add_feedback(&viewer, &task, &body, &headers).await,
            FeedbackAsked::Retry { feedback } => {
                self.retry_feedback(&viewer, &feedback, &headers).await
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

    async fn consume(&self, user_id: &str, headers: &HeaderMap) -> Result<bool, Response> {
        let gate = match self.node.chat_consume(user_id).await {
            Ok(value) => value,
            Err(error) => {
                eprintln!("feedback allowance failed: {error}");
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
            eprintln!("feedback allowance refund failed: {error}");
        }
    }

    async fn add_feedback(
        &self,
        viewer: &Viewer,
        task_id: &str,
        body: &Value,
        headers: &HeaderMap,
    ) -> Response {
        let canvas = match self.owner.task_canvas(task_id).await {
            Ok(Some(canvas)) => canvas,
            Ok(None) => {
                return error_message(headers, StatusCode::NOT_FOUND, "task not found").await;
            }
            Err(error) => {
                eprintln!("task canvas lookup failed: {}", reasons(&*error));
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let state = match self.snapshot(&canvas, headers).await {
            Ok(state) => state,
            Err(response) => return response,
        };
        if !state.tasks.iter().any(|task| task.id == task_id) {
            return error_message(headers, StatusCode::NOT_FOUND, "task not found").await;
        }
        if let Err(response) = gate_role(&self.access, viewer, &canvas, headers, Role::Edit).await {
            return response;
        }
        let raw_text = match field(body, "text") {
            None | Some(Value::Null) => String::new(),
            Some(value) => crate::canvas_edits::js_string(value),
        };
        let clean_text = crate::canvas_state::js_trim(&raw_text).to_owned();
        if clean_text.is_empty() {
            return fail(headers, StatusCode::BAD_REQUEST, "empty text").await;
        }
        let metered = match self.consume(&viewer.user_id, headers).await {
            Ok(metered) => metered,
            Err(response) => return response,
        };
        let op = feedback_op(FeedbackAction::Add {
            task_id: task_id.to_owned(),
            from: viewer.name.clone(),
            from_user_id: Some(viewer.user_id.clone()),
            text: clean_text,
        });
        let response = self.owner.content_route(&canvas, op, headers.clone()).await;
        if response.status().is_server_error() && metered {
            self.refund(&viewer.user_id).await;
        }
        response
    }

    async fn retry_feedback(
        &self,
        viewer: &Viewer,
        feedback_id: &str,
        headers: &HeaderMap,
    ) -> Response {
        let canvas = match self.owner.feedback_canvas(feedback_id).await {
            Ok(Some(canvas)) => canvas,
            Ok(None) => {
                return error_message(headers, StatusCode::NOT_FOUND, "feedback not found").await;
            }
            Err(error) => {
                eprintln!("feedback canvas lookup failed: {}", reasons(&*error));
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let state = match self.snapshot(&canvas, headers).await {
            Ok(state) => state,
            Err(response) => return response,
        };
        if !state
            .feedback
            .iter()
            .any(|feedback| feedback.id == feedback_id)
        {
            return error_message(headers, StatusCode::NOT_FOUND, "feedback not found").await;
        }
        if let Err(response) = gate_role(&self.access, viewer, &canvas, headers, Role::Edit).await {
            return response;
        }
        let metered = match self.consume(&viewer.user_id, headers).await {
            Ok(metered) => metered,
            Err(response) => return response,
        };
        let op = feedback_op(FeedbackAction::Retry {
            id: feedback_id.to_owned(),
            by: viewer.name.clone(),
        });
        let response = self.owner.content_route(&canvas, op, headers.clone()).await;
        if response.status().is_server_error() && metered {
            self.refund(&viewer.user_id).await;
        }
        response
    }

    pub(crate) async fn internal(
        &self,
        action: &str,
        headers: &HeaderMap,
        body: &Value,
    ) -> Response {
        let empty = HeaderMap::new();
        let _ = headers;
        let canvas = match string_field(body, "canvasId") {
            Some(canvas) => canvas.to_owned(),
            None => return fail(&empty, StatusCode::BAD_REQUEST, "canvasId required").await,
        };
        let op = match action {
            "take" => feedback_op(FeedbackAction::Take {
                agent_name: string_field(body, "agentName").unwrap_or("").to_owned(),
                payer: optional_string(body, "payer"),
                runner: optional_string(body, "runner"),
            }),
            "fail" => feedback_op(FeedbackAction::Fail {
                id: string_field(body, "feedbackId").unwrap_or("").to_owned(),
                reason: string_field(body, "reason").unwrap_or("").to_owned(),
            }),
            "complete" => feedback_op(FeedbackAction::Complete {
                id: string_field(body, "feedbackId").unwrap_or("").to_owned(),
            }),
            "retry" => feedback_op(FeedbackAction::Retry {
                id: string_field(body, "feedbackId").unwrap_or("").to_owned(),
                by: string_field(body, "by").unwrap_or("").to_owned(),
            }),
            "add" => feedback_op(FeedbackAction::Add {
                task_id: string_field(body, "taskId").unwrap_or("").to_owned(),
                from: string_field(body, "from").unwrap_or("").to_owned(),
                from_user_id: optional_string(body, "fromUserId"),
                text: string_field(body, "text").unwrap_or("").to_owned(),
            }),
            "reconcile" => {
                let feedbacks = field(body, "feedbacks")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| {
                                let id = item.get("id")?.as_str()?.to_owned();
                                Some(ReconcileFeedback {
                                    id,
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
                feedback_op(FeedbackAction::Reconcile { feedbacks })
            }
            _ => return AxumJson(json!({"error": "unknown feedback action"})).into_response(),
        };
        self.owner.content_route(&canvas, op, empty).await
    }
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<FeedbackAsked> {
    let parts = express_route::segments(uri)?;
    let literal = express_route::literal;
    match (method, parts.as_slice()) {
        (&Method::POST, [api, tasks, task, feedback])
            if literal(api, "api") && literal(tasks, "tasks") && literal(feedback, "feedback") =>
        {
            Some(FeedbackAsked::Add {
                task: express_route::param(task)?,
            })
        }
        (&Method::POST, [api, feedback, id, retry])
            if literal(api, "api") && literal(feedback, "feedback") && literal(retry, "retry") =>
        {
            Some(FeedbackAsked::Retry {
                feedback: express_route::param(id)?,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_feedback_routes_are_ours() {
        for (method, uri) in [
            (Method::POST, "/api/tasks/t1/feedback"),
            (Method::POST, "/api/feedback/f1/retry"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_some(),
                "{method} {uri}"
            );
        }
        for (method, uri) in [
            (Method::GET, "/api/tasks/t1/feedback"),
            (Method::POST, "/api/feedback/f1"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_none(),
                "{method} {uri}"
            );
        }
    }
}
