//! Public guideline, page-media and comment-row routes served by the canvas
//! owner (DIA-60-5): the same paths, bodies, refusals and room messages as
//! Express. Only mounted behind the local trial `DIAZO_TEST_CANVAS_OWNER=1`.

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
    canvas_content_edits::{ContentOp, MAX_ELEMENT_SELECTOR_CHARS},
    canvas_frames::{route_actor, user_actor},
    canvas_owner::{CanvasOwner, EDIT_UNAVAILABLE, error_response, error_with_role},
    database::reasons,
    express_route,
    node::AWAY,
    preferences::{BODY_LIMIT, fail, parsed_body, too_large},
    session::Viewer,
};

const PRIVATE: &str = "this canvas is private — ask the owner for access";
const ROLE_DENIED_EDIT: &str =
    "you can view this canvas but not edit it — ask the owner for edit access";
const ROLE_DENIED_COMMENT: &str =
    "you can view this canvas but not comment — ask the owner for access";

pub struct ContentRoutes {
    owner: Arc<CanvasOwner>,
    access: Arc<CanvasAccess>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ContentAsked {
    SetGuideline {
        canvas: String,
        name: String,
    },
    Styleguide {
        canvas: String,
    },
    ListMedia {
        canvas: String,
        page: String,
    },
    SaveMedia {
        canvas: String,
        page: String,
        asset: String,
    },
    DeleteMedia {
        canvas: String,
        page: String,
        media: String,
    },
    CreateCanvasComment {
        canvas: String,
    },
    CreateFrameComment {
        frame: String,
    },
    Reply {
        comment: String,
    },
    ResolveComment {
        comment: String,
    },
    MoveComment {
        comment: String,
    },
    ElementId {
        frame: String,
    },
}

fn role_denied(need: Role) -> &'static str {
    match need {
        Role::Edit => ROLE_DENIED_EDIT,
        Role::Comment => ROLE_DENIED_COMMENT,
        Role::View => PRIVATE,
    }
}

impl ContentRoutes {
    pub fn new(owner: Arc<CanvasOwner>, access: Arc<CanvasAccess>) -> Self {
        Self { owner, access }
    }

    pub(crate) async fn answer(&self, asked: ContentAsked, request: Request) -> Response {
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
                eprintln!("canvas content route auth failed: {}", reasons(&*error));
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
        let (canvas, op) = match asked {
            ContentAsked::SetGuideline { canvas, name } => {
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Edit)
                    .await
                {
                    return response;
                }
                (
                    canvas.clone(),
                    ContentOp::SetGuideline {
                        name,
                        body: body.clone(),
                        actor: user_actor(&viewer, &body),
                    },
                )
            }
            ContentAsked::Styleguide { canvas } => {
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::View)
                    .await
                {
                    return response;
                }
                (canvas.clone(), ContentOp::Styleguide)
            }
            ContentAsked::ListMedia { canvas, page } => {
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::View)
                    .await
                {
                    return response;
                }
                (canvas.clone(), ContentOp::ListMedia { page_id: page })
            }
            ContentAsked::SaveMedia {
                canvas,
                page,
                asset,
            } => {
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Edit)
                    .await
                {
                    return response;
                }
                (
                    canvas.clone(),
                    ContentOp::SaveMedia {
                        page_id: page,
                        asset_id: asset,
                        body: body.clone(),
                    },
                )
            }
            ContentAsked::DeleteMedia {
                canvas,
                page,
                media,
            } => {
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Edit)
                    .await
                {
                    return response;
                }
                (
                    canvas.clone(),
                    ContentOp::DeleteMedia {
                        page_id: page,
                        media_id: media,
                    },
                )
            }
            ContentAsked::CreateCanvasComment { canvas } => {
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Comment)
                    .await
                {
                    return response;
                }
                (
                    canvas.clone(),
                    ContentOp::CreateCanvasComment {
                        body: body.clone(),
                        user_name: viewer.name.clone(),
                        user_id: viewer.user_id.clone(),
                    },
                )
            }
            ContentAsked::CreateFrameComment { frame } => {
                let canvas = match self
                    .gate_frame(&viewer, &frame, &headers, Role::Comment)
                    .await
                {
                    Ok(canvas) => canvas,
                    Err(response) => return response,
                };
                let streaming = self.owner.frame_streaming(&frame).await;
                (
                    canvas,
                    ContentOp::CreateFrameComment {
                        frame_id: frame,
                        body: body.clone(),
                        actor: route_actor(&viewer, None),
                        user_id: viewer.user_id.clone(),
                        streaming,
                    },
                )
            }
            ContentAsked::Reply { comment } => {
                let canvas = match self.resolve_comment(&comment, &headers).await {
                    Ok(canvas) => canvas,
                    Err(response) => return response,
                };
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Comment)
                    .await
                {
                    return response;
                }
                (
                    canvas,
                    ContentOp::Reply {
                        comment_id: comment,
                        body: body.clone(),
                        user_name: viewer.name.clone(),
                        user_id: viewer.user_id.clone(),
                    },
                )
            }
            ContentAsked::ResolveComment { comment } => {
                let canvas = match self.resolve_comment(&comment, &headers).await {
                    Ok(canvas) => canvas,
                    Err(response) => return response,
                };
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Comment)
                    .await
                {
                    return response;
                }
                (
                    canvas,
                    ContentOp::ResolveComment {
                        comment_id: comment,
                        by: viewer.name.clone(),
                        user_id: viewer.user_id.clone(),
                    },
                )
            }
            ContentAsked::MoveComment { comment } => {
                let canvas = match self.resolve_comment(&comment, &headers).await {
                    Ok(canvas) => canvas,
                    Err(response) => return response,
                };
                if let Err(response) = self
                    .gate_canvas(&viewer, &canvas, &headers, Role::Comment)
                    .await
                {
                    return response;
                }
                let streaming = match body.get("frameId") {
                    Some(Value::String(frame)) => self.owner.frame_streaming(frame).await,
                    _ => false,
                };
                (
                    canvas,
                    ContentOp::MoveComment {
                        comment_id: comment,
                        by: viewer.name.clone(),
                        body: body.clone(),
                        streaming,
                    },
                )
            }
            ContentAsked::ElementId { frame } => {
                let canvas = match self
                    .gate_frame(&viewer, &frame, &headers, Role::Comment)
                    .await
                {
                    Ok(canvas) => canvas,
                    Err(response) => return response,
                };
                let selector = match body.get("selector") {
                    Some(Value::String(selector)) => {
                        crate::canvas_state::js_trim(selector).to_owned()
                    }
                    _ => String::new(),
                };
                if selector.is_empty()
                    || crate::canvas_state::js_len(&selector) > MAX_ELEMENT_SELECTOR_CHARS
                {
                    return fail(&headers, StatusCode::BAD_REQUEST, "selector required").await;
                }
                let streaming = self.owner.frame_streaming(&frame).await;
                (
                    canvas,
                    ContentOp::ElementId {
                        frame_id: frame,
                        body: body.clone(),
                        actor: route_actor(&viewer, None),
                        streaming,
                    },
                )
            }
        };
        self.owner.content_route(&canvas, op, headers).await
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
                eprintln!("canvas content route access failed: {}", reasons(&*error));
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

    async fn gate_frame(
        &self,
        viewer: &Viewer,
        frame: &str,
        headers: &HeaderMap,
        need: Role,
    ) -> Result<String, Response> {
        let canvas = match self.owner.frame_canvas(frame).await {
            Ok(Some(canvas)) => canvas,
            Ok(None) => {
                return Err(
                    error_response(headers, StatusCode::NOT_FOUND, "frame not found").await,
                );
            }
            Err(error) => {
                eprintln!("canvas content frame lookup failed: {}", reasons(&*error));
                return Err(error_response(
                    headers,
                    StatusCode::SERVICE_UNAVAILABLE,
                    EDIT_UNAVAILABLE,
                )
                .await);
            }
        };
        let facts = match self.access.facts_for(viewer, &canvas).await {
            Ok(facts) => facts,
            Err(error) => {
                eprintln!("canvas content route access failed: {}", reasons(&*error));
                return Err(error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await);
            }
        };
        let Some(facts) = facts else {
            return Err(error_response(headers, StatusCode::FORBIDDEN, PRIVATE).await);
        };
        let Some(role) = facts.role(Some(&viewer.user_id)) else {
            return Err(error_response(headers, StatusCode::FORBIDDEN, PRIVATE).await);
        };
        if !role.allows(need) {
            return Err(error_with_role(headers, role_denied(need), role.as_str()).await);
        }
        Ok(canvas)
    }

    async fn resolve_comment(
        &self,
        comment: &str,
        headers: &HeaderMap,
    ) -> Result<String, Response> {
        match self.owner.comment_canvas(comment).await {
            Ok(Some(canvas)) => Ok(canvas),
            Ok(None) => {
                Err(error_response(headers, StatusCode::NOT_FOUND, "comment not found").await)
            }
            Err(error) => {
                eprintln!("canvas content comment lookup failed: {}", reasons(&*error));
                Err(
                    error_response(headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                        .await,
                )
            }
        }
    }
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<ContentAsked> {
    let parts = express_route::segments(uri)?;
    let [api, ..] = parts.as_slice() else {
        return None;
    };
    if !express_route::literal(api, "api") {
        return None;
    }
    let literal = express_route::literal;
    match (method, parts.as_slice()) {
        (&Method::PUT, [_, canvases, canvas, guidelines, name])
            if literal(canvases, "canvases") && literal(guidelines, "guidelines") =>
        {
            Some(ContentAsked::SetGuideline {
                canvas: express_route::param(canvas)?,
                name: express_route::param(name)?,
            })
        }
        (&Method::GET, [_, canvases, canvas, styleguide])
            if literal(canvases, "canvases") && literal(styleguide, "styleguide.md") =>
        {
            Some(ContentAsked::Styleguide {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::GET, [_, canvases, canvas, pages, page, media])
            if literal(canvases, "canvases")
                && literal(pages, "pages")
                && literal(media, "media") =>
        {
            Some(ContentAsked::ListMedia {
                canvas: express_route::param(canvas)?,
                page: express_route::param(page)?,
            })
        }
        (&Method::PUT, [_, canvases, canvas, pages, page, media, asset])
            if literal(canvases, "canvases")
                && literal(pages, "pages")
                && literal(media, "media") =>
        {
            Some(ContentAsked::SaveMedia {
                canvas: express_route::param(canvas)?,
                page: express_route::param(page)?,
                asset: express_route::param(asset)?,
            })
        }
        (&Method::DELETE, [_, canvases, canvas, pages, page, media, media_id])
            if literal(canvases, "canvases")
                && literal(pages, "pages")
                && literal(media, "media") =>
        {
            Some(ContentAsked::DeleteMedia {
                canvas: express_route::param(canvas)?,
                page: express_route::param(page)?,
                media: express_route::param(media_id)?,
            })
        }
        (&Method::POST, [_, canvases, canvas, comments])
            if literal(canvases, "canvases") && literal(comments, "comments") =>
        {
            Some(ContentAsked::CreateCanvasComment {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::POST, [_, frames, frame, comments])
            if literal(frames, "frames") && literal(comments, "comments") =>
        {
            Some(ContentAsked::CreateFrameComment {
                frame: express_route::param(frame)?,
            })
        }
        (&Method::POST, [_, comments, comment, replies])
            if literal(comments, "comments") && literal(replies, "replies") =>
        {
            Some(ContentAsked::Reply {
                comment: express_route::param(comment)?,
            })
        }
        (&Method::POST, [_, comments, comment, resolve])
            if literal(comments, "comments") && literal(resolve, "resolve") =>
        {
            Some(ContentAsked::ResolveComment {
                comment: express_route::param(comment)?,
            })
        }
        (&Method::PATCH, [_, comments, comment, anchor])
            if literal(comments, "comments") && literal(anchor, "anchor") =>
        {
            Some(ContentAsked::MoveComment {
                comment: express_route::param(comment)?,
            })
        }
        (&Method::POST, [_, frames, frame, element])
            if literal(frames, "frames") && literal(element, "element-id") =>
        {
            Some(ContentAsked::ElementId {
                frame: express_route::param(frame)?,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_content_routes_are_ours() {
        for (method, uri) in [
            (Method::PUT, "/api/canvases/c1/guidelines/brand"),
            (Method::GET, "/api/canvases/c1/styleguide.md"),
            (Method::GET, "/api/canvases/c1/pages/p1/media"),
            (Method::PUT, "/api/canvases/c1/pages/p1/media/a1"),
            (Method::DELETE, "/api/canvases/c1/pages/p1/media/m1"),
            (Method::POST, "/api/canvases/c1/comments"),
            (Method::POST, "/api/frames/f1/comments"),
            (Method::POST, "/api/comments/cm1/replies"),
            (Method::POST, "/api/comments/cm1/resolve"),
            (Method::PATCH, "/api/comments/cm1/anchor"),
            (Method::POST, "/api/frames/f1/element-id"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_some(),
                "{method} {uri}"
            );
        }
        for (method, uri) in [
            (Method::POST, "/api/canvases/c1/guidelines/brand"),
            (Method::GET, "/api/canvases/c1/guidelines/brand"),
            (Method::DELETE, "/api/canvases/c1/guidelines/brand"),
            (Method::GET, "/api/canvases/c1/guidelines/brand/history"),
            (Method::PUT, "/api/canvases/c1/styleguide.md"),
            (Method::POST, "/api/canvases/c1/pages/p1/media"),
            (Method::GET, "/api/canvases/c1/pages/p1/media/a1"),
            (Method::PUT, "/api/canvases/c1/pages/p1/media"),
            (Method::DELETE, "/api/canvases/c1/comments"),
            (Method::PATCH, "/api/frames/f1/element-id"),
            (Method::POST, "/api/frames/f1/element"),
            (Method::POST, "/api/comments/cm1/reply"),
            (Method::POST, "/api/comments/cm1/anchor"),
            (Method::PATCH, "/api/comments/cm1/resolve"),
            (Method::DELETE, "/api/comments/cm1/resolve"),
            (Method::POST, "/api/canvases/c1/comments/x"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_none(),
                "{method} {uri}"
            );
        }
    }

    #[test]
    fn expresses_other_spellings_and_decodes_params() {
        assert_eq!(
            asked(
                &Method::PUT,
                &Uri::from_static("/API/Canvases/c%201/GuideLines/Feature%20Image/")
            ),
            Some(ContentAsked::SetGuideline {
                canvas: "c 1".to_owned(),
                name: "Feature Image".to_owned(),
            })
        );
        assert_eq!(
            asked(
                &Method::GET,
                &Uri::from_static("/api/CANVASES/c1/StyleGuide.md")
            ),
            Some(ContentAsked::Styleguide {
                canvas: "c1".to_owned(),
            })
        );
        assert_eq!(
            asked(
                &Method::POST,
                &Uri::from_static("/api/frames/f%2D1/element-id/")
            ),
            Some(ContentAsked::ElementId {
                frame: "f-1".to_owned(),
            })
        );
        for (method, uri) in [
            (Method::PUT, "/api/canvases/c1/guidelines/brand//"),
            (Method::POST, "/api/frames//comments"),
            (Method::POST, "/api/canvases/%ZZ/comments"),
            (Method::GET, "/api/canvases/c1/styleguide"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_none(),
                "{method} {uri}"
            );
        }
    }

    #[test]
    fn media_bodies_parse_like_node() {
        use crate::canvas_content_edits::parse_media_body;
        assert!(
            parse_media_body(&serde_json::json!({"kind": "video", "trimIn": 1, "trimOut": 2}))
                .is_some()
        );
        assert!(
            parse_media_body(&serde_json::json!({"kind": "video", "trimIn": 2, "trimOut": 2}))
                .is_none()
        );
        assert!(parse_media_body(&serde_json::json!({"kind": "image"})).is_none());
        assert!(
            parse_media_body(&serde_json::json!({"kind": "audio", "trimOut": "bad"})).is_some()
        );
    }
}
