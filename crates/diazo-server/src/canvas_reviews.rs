//! Review Ink public routes served by the canvas owner (DIA-206): drawing,
//! editing and deleting draft marks, and sending a review to the agents.
//! The same paths, checks, bodies and room messages as Express.

use std::sync::Arc;

use axum::{
    body::to_bytes,
    extract::Request,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::Response,
};
use serde_json::Value;

use crate::{
    canvas_access::{CanvasAccess, Role},
    canvas_content_edits::ContentOp,
    canvas_owner::{CanvasOwner, EDIT_UNAVAILABLE, error_response, error_with_role},
    canvas_review_edits::ReviewAction,
    database::reasons,
    express_route,
    node::{AWAY, Node},
    preferences::{BODY_LIMIT, parsed_body, too_large},
    session::Viewer,
};

const PRIVATE: &str = "this canvas is private — ask the owner for access";
const ROLE_DENIED_EDIT: &str =
    "you can view this canvas but not edit it — ask the owner for edit access";
const ROLE_DENIED_COMMENT: &str =
    "you can view this canvas but not comment — ask the owner for access";

pub struct ReviewRoutes {
    owner: Arc<CanvasOwner>,
    access: Arc<CanvasAccess>,
    node: Arc<Node>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ReviewAsked {
    AddMark { canvas: String },
    UpdateMark { comment: String },
    DeleteMark { comment: String },
    SendReview { canvas: String, review: String },
}

fn role_denied(need: Role) -> &'static str {
    match need {
        Role::Edit => ROLE_DENIED_EDIT,
        Role::Comment => ROLE_DENIED_COMMENT,
        Role::View => PRIVATE,
    }
}

impl ReviewRoutes {
    pub fn new(owner: Arc<CanvasOwner>, access: Arc<CanvasAccess>, node: Arc<Node>) -> Self {
        Self {
            owner,
            access,
            node,
        }
    }

    pub(crate) async fn answer(&self, asked: ReviewAsked, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        let headers = parts.headers;
        let method = parts.method;
        let body = if method == Method::DELETE {
            Value::Null
        } else {
            let bytes = match to_bytes(body, BODY_LIMIT).await {
                Ok(bytes) => bytes,
                Err(_) => return too_large(&headers).await,
            };
            match parsed_body(&headers, &bytes) {
                Ok(value) => value,
                Err((status, message)) => {
                    return crate::preferences::fail(&headers, status, message).await;
                }
            }
        };
        let viewer = match self.access.signed_in(&headers).await {
            Ok(Some(viewer)) => viewer,
            Ok(None) => {
                return error_response(&headers, StatusCode::UNAUTHORIZED, "unauthorized").await;
            }
            Err(error) => {
                eprintln!("canvas review route auth failed: {}", reasons(&*error));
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
            ReviewAsked::AddMark { canvas } => {
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Comment)
                    .await
                {
                    return response;
                }
                let op = ContentOp::Review(ReviewAction::AddMark {
                    body,
                    from: viewer.name.clone(),
                    user_id: viewer.user_id.clone(),
                });
                self.owner.content_route(&canvas, op, headers).await
            }
            ReviewAsked::UpdateMark { comment } => {
                let canvas = match self.mark_canvas(&comment, &headers).await {
                    Ok(canvas) => canvas,
                    Err(response) => return response,
                };
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Comment)
                    .await
                {
                    return response;
                }
                let op = ContentOp::Review(ReviewAction::UpdateMark {
                    id: comment,
                    body,
                    user_id: viewer.user_id.clone(),
                });
                self.owner.content_route(&canvas, op, headers).await
            }
            ReviewAsked::DeleteMark { comment } => {
                let canvas = match self.mark_canvas(&comment, &headers).await {
                    Ok(canvas) => canvas,
                    Err(response) => return response,
                };
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Comment)
                    .await
                {
                    return response;
                }
                let op = ContentOp::Review(ReviewAction::DeleteMark {
                    id: comment,
                    user_id: viewer.user_id.clone(),
                });
                self.owner.content_route(&canvas, op, headers).await
            }
            ReviewAsked::SendReview { canvas, review } => {
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Edit)
                    .await
                {
                    return response;
                }
                let gate = match self.node.chat_consume(&viewer.user_id).await {
                    Ok(gate) => gate,
                    Err(error) => {
                        eprintln!("review allowance failed: {error}");
                        return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY)
                            .await;
                    }
                };
                let ok = gate.get("ok").and_then(Value::as_bool) == Some(true);
                let metered = gate.get("metered").and_then(Value::as_bool) == Some(true);
                let response = self
                    .owner
                    .content_route(
                        &canvas,
                        ContentOp::Review(ReviewAction::SendReview {
                            review_id: review,
                            by: viewer.name.clone(),
                            user_id: viewer.user_id.clone(),
                        }),
                        headers,
                    )
                    .await;
                if !response.status().is_success() {
                    if metered && let Err(error) = self.node.chat_refund(&viewer.user_id).await {
                        eprintln!("review allowance refund failed: {error}");
                    }
                    return response;
                }
                if ok && let Err(error) = self.node.wake_canvas(&canvas).await {
                    eprintln!("review wake failed: {error}");
                }
                response
            }
        }
    }

    async fn gate_canvas(
        &self,
        viewer: &Viewer,
        canvas: &str,
        headers: &HeaderMap,
        need: Role,
    ) -> Result<(), Response> {
        let facts = match self.access.facts_for(viewer, canvas).await {
            Ok(facts) => facts,
            Err(error) => {
                eprintln!("canvas review route access failed: {}", reasons(&*error));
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
            return Err(error_with_role(headers, role_denied(need), role.as_str()).await);
        }
        Ok(())
    }

    async fn mark_canvas(&self, comment: &str, headers: &HeaderMap) -> Result<String, Response> {
        match self.owner.comment_canvas(comment).await {
            Ok(Some(canvas)) => Ok(canvas),
            Ok(None) => Err(error_response(headers, StatusCode::NOT_FOUND, "mark not found").await),
            Err(error) => {
                eprintln!("canvas review mark lookup failed: {}", reasons(&*error));
                Err(
                    error_response(headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                        .await,
                )
            }
        }
    }
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<ReviewAsked> {
    let parts = express_route::segments(uri)?;
    let [api, ..] = parts.as_slice() else {
        return None;
    };
    if !express_route::literal(api, "api") {
        return None;
    }
    let literal = express_route::literal;
    match (method, parts.as_slice()) {
        (&Method::POST, [_, canvases, canvas, marks])
            if literal(canvases, "canvases") && literal(marks, "marks") =>
        {
            Some(ReviewAsked::AddMark {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::PATCH, [_, comments, comment, mark])
            if literal(comments, "comments") && literal(mark, "mark") =>
        {
            Some(ReviewAsked::UpdateMark {
                comment: express_route::param(comment)?,
            })
        }
        (&Method::DELETE, [_, comments, comment, mark])
            if literal(comments, "comments") && literal(mark, "mark") =>
        {
            Some(ReviewAsked::DeleteMark {
                comment: express_route::param(comment)?,
            })
        }
        (&Method::POST, [_, canvases, canvas, reviews, review, send])
            if literal(canvases, "canvases")
                && literal(reviews, "reviews")
                && literal(send, "send") =>
        {
            Some(ReviewAsked::SendReview {
                canvas: express_route::param(canvas)?,
                review: express_route::param(review)?,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_review_routes_are_ours() {
        for (method, uri) in [
            (Method::POST, "/api/canvases/c1/marks"),
            (Method::PATCH, "/api/comments/cm1/mark"),
            (Method::DELETE, "/api/comments/cm1/mark"),
            (Method::POST, "/api/canvases/c1/reviews/r1/send"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_some(),
                "{method} {uri}"
            );
        }
        for (method, uri) in [
            (Method::GET, "/api/canvases/c1/marks"),
            (Method::PUT, "/api/canvases/c1/marks"),
            (Method::POST, "/api/comments/cm1/mark"),
            (Method::PATCH, "/api/comments/cm1/marks"),
            (Method::POST, "/api/canvases/c1/reviews/r1"),
            (Method::GET, "/api/canvases/c1/reviews/r1/send"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_none(),
                "{method} {uri}"
            );
        }
    }
}
