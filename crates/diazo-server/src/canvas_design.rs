//! Public pages, guides and design-token routes served by the canvas owner
//! (DIA-60-4): the same paths, bodies, refusals and exports as Express. Only
//! mounted behind the local trial `DIAZO_TEST_CANVAS_OWNER=1`.

use std::sync::Arc;

use axum::{
    body::{Body, Bytes, to_bytes},
    extract::Request,
    http::{
        HeaderMap, Method, StatusCode, Uri,
        header::{CONTENT_ENCODING, CONTENT_TYPE, ETAG, VARY},
    },
    response::{IntoResponse, Response},
};
use serde_json::Value;

use crate::{
    canvas_access::{CanvasAccess, Role},
    canvas_design_edits::{DesignOp, TokenKind},
    canvas_frames::user_actor,
    canvas_owner::{CanvasOwner, error_response, error_with_role},
    database::reasons,
    express_route,
    fresh::{express_etag, is_fresh},
    json::{Json, gzip, takes_gzip},
    node::AWAY,
    preferences::{BODY_LIMIT, fail, parsed_body, too_large},
    session::Viewer,
};

const PRIVATE: &str = "this canvas is private — ask the owner for access";
const ROLE_DENIED_EDIT: &str =
    "you can view this canvas but not edit it — ask the owner for edit access";
const MAX_TOKEN_INPUTS: usize = 200;

pub struct DesignRoutes {
    owner: Arc<CanvasOwner>,
    access: Arc<CanvasAccess>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DesignAsked {
    SetPages { canvas: String },
    SetBackground { canvas: String, page: String },
    SetFlowStart { canvas: String, page: String },
    DuplicatePage { canvas: String, page: String },
    SetGuide { canvas: String, guide: String },
    DeleteGuide { canvas: String, guide: String },
    GetTokens { canvas: String, kind: TokenKind },
    CreateTokens { canvas: String },
    UpdateToken { canvas: String, name: String },
    DeleteToken { canvas: String, name: String },
    SetTokenThemes { canvas: String },
}

impl DesignRoutes {
    pub fn new(owner: Arc<CanvasOwner>, access: Arc<CanvasAccess>) -> Self {
        Self { owner, access }
    }

    pub(crate) async fn answer(&self, asked: DesignAsked, request: Request) -> Response {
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
                eprintln!("canvas design route auth failed: {}", reasons(&*error));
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
        let (canvas, need, op) = match asked {
            DesignAsked::GetTokens { canvas, kind } => {
                (canvas, Role::View, DesignOp::GetTokens { kind })
            }
            DesignAsked::SetPages { canvas } => {
                let actor = user_actor(&viewer, &body);
                (
                    canvas,
                    Role::Edit,
                    DesignOp::SetPages {
                        body: body.clone(),
                        actor,
                    },
                )
            }
            DesignAsked::SetBackground { canvas, page } => {
                let actor = user_actor(&viewer, &body);
                (
                    canvas,
                    Role::Edit,
                    DesignOp::SetBackground {
                        page_id: page,
                        body: body.clone(),
                        actor,
                    },
                )
            }
            DesignAsked::SetFlowStart { canvas, page } => {
                let actor = user_actor(&viewer, &body);
                (
                    canvas,
                    Role::Edit,
                    DesignOp::SetFlowStart {
                        page_id: page,
                        body: body.clone(),
                        actor,
                    },
                )
            }
            DesignAsked::DuplicatePage { canvas, page } => {
                let actor = user_actor(&viewer, &body);
                (
                    canvas,
                    Role::Edit,
                    DesignOp::DuplicatePage {
                        page_id: page,
                        actor,
                    },
                )
            }
            DesignAsked::SetGuide { canvas, guide } => {
                let actor = user_actor(&viewer, &body);
                (
                    canvas,
                    Role::Edit,
                    DesignOp::SetGuide {
                        guide_id: guide,
                        body: body.clone(),
                        actor,
                    },
                )
            }
            DesignAsked::DeleteGuide { canvas, guide } => {
                let actor = user_actor(&viewer, &body);
                (
                    canvas,
                    Role::Edit,
                    DesignOp::DeleteGuide {
                        guide_id: guide,
                        actor,
                    },
                )
            }
            DesignAsked::SetTokenThemes { canvas } => {
                let actor = user_actor(&viewer, &body);
                (
                    canvas,
                    Role::Edit,
                    DesignOp::SetTokenThemes {
                        body: body.clone(),
                        actor,
                    },
                )
            }
            DesignAsked::CreateTokens { canvas } => {
                let actor = user_actor(&viewer, &body);
                let inputs = match body.get("tokens") {
                    Some(Value::Array(items)) => items.clone(),
                    _ => vec![body.clone()],
                };
                if inputs.len() > MAX_TOKEN_INPUTS {
                    if let Err(response) = self.gate(&viewer, &canvas, &headers, Role::Edit).await {
                        return response;
                    }
                    return fail(
                        &headers,
                        StatusCode::BAD_REQUEST,
                        "at most 200 tokens per request",
                    )
                    .await;
                }
                (canvas, Role::Edit, DesignOp::CreateTokens { inputs, actor })
            }
            DesignAsked::UpdateToken { canvas, name } => {
                let actor = user_actor(&viewer, &body);
                (
                    canvas,
                    Role::Edit,
                    DesignOp::UpdateToken {
                        name,
                        body: body.clone(),
                        actor,
                    },
                )
            }
            DesignAsked::DeleteToken { canvas, name } => {
                let actor = user_actor(&viewer, &body);
                (canvas, Role::Edit, DesignOp::DeleteToken { name, actor })
            }
        };
        if let Err(response) = self.gate(&viewer, &canvas, &headers, need).await {
            return response;
        }
        self.owner.design_route(&canvas, op, headers).await
    }

    async fn gate(
        &self,
        viewer: &Viewer,
        canvas: &str,
        headers: &HeaderMap,
        need: Role,
    ) -> Result<(), Response> {
        let facts = match self.access.facts_for(viewer, canvas).await {
            Ok(facts) => facts,
            Err(error) => {
                eprintln!("canvas design route access failed: {}", reasons(&*error));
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
            return Err(error_with_role(headers, ROLE_DENIED_EDIT, role.as_str()).await);
        }
        Ok(())
    }
}

/// `res.type(...)` + `res.send(text)`: Express' content type, weak tag, fresh
/// 304 for reads, and gzip when the caller takes it.
pub(crate) async fn text_answer(
    headers: &HeaderMap,
    kind: TokenKind,
    body: String,
    read: bool,
) -> Response {
    let bytes = Bytes::from(body);
    let etag = express_etag(&bytes);
    let Ok(etag_header) = axum::http::HeaderValue::from_str(&etag) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    if read && is_fresh(headers, &etag, None) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        response.headers_mut().insert(ETAG, etag_header);
        return response;
    }
    let mut response = StatusCode::OK.into_response();
    let out = response.headers_mut();
    out.insert(
        CONTENT_TYPE,
        axum::http::HeaderValue::from_static(kind.content_type()),
    );
    out.insert(ETAG, etag_header);
    out.insert(
        VARY,
        axum::http::HeaderValue::from_static("Accept-Encoding"),
    );
    let packed = if bytes.len() >= 1024 && takes_gzip(headers) {
        gzip(&bytes).ok()
    } else {
        None
    };
    if packed.is_some() {
        out.insert(
            CONTENT_ENCODING,
            axum::http::HeaderValue::from_static("gzip"),
        );
    }
    *response.body_mut() = Body::from(packed.unwrap_or(bytes));
    response
}

pub(crate) async fn json_answer(headers: &HeaderMap, body: String, read: bool) -> Response {
    if body.is_empty() {
        return StatusCode::OK.into_response();
    }
    match Json::from_text(body) {
        Ok(json) if read => json.answer_status(headers, StatusCode::OK).await,
        Ok(json) => json.changed_status(headers, StatusCode::OK).await,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

fn decode_query_value(raw: &str) -> Option<String> {
    let spaced = raw.replace('+', " ");
    percent_encoding::percent_decode_str(&spaced)
        .decode_utf8()
        .ok()
        .map(|text| text.into_owned())
}

fn token_kind(query: Option<&str>) -> TokenKind {
    let Some(query) = query else {
        return TokenKind::Json;
    };
    let mut format: Option<String> = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let Some(decoded_key) = decode_query_value(key) else {
            continue;
        };
        if decoded_key == "format" {
            if format.is_some() {
                // a repeated parameter is an array: the switch falls through
                return TokenKind::Json;
            }
            let Some(decoded) = decode_query_value(value) else {
                return TokenKind::Json;
            };
            format = Some(decoded);
        } else if decoded_key.starts_with("format[") {
            return TokenKind::Json;
        }
    }
    match format.as_deref() {
        Some("css") => TokenKind::Css,
        Some("tailwind") => TokenKind::Tailwind,
        Some("md") => TokenKind::Markdown,
        _ => TokenKind::Json,
    }
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<DesignAsked> {
    let parts = express_route::segments(uri)?;
    let [api, ..] = parts.as_slice() else {
        return None;
    };
    if !express_route::literal(api, "api") {
        return None;
    }
    let literal = express_route::literal;
    match (method, parts.as_slice()) {
        (&Method::PUT, [_, canvases, canvas, pages])
            if literal(canvases, "canvases") && literal(pages, "pages") =>
        {
            Some(DesignAsked::SetPages {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::PUT, [_, canvases, canvas, pages, page, background])
            if literal(canvases, "canvases")
                && literal(pages, "pages")
                && literal(background, "background") =>
        {
            Some(DesignAsked::SetBackground {
                canvas: express_route::param(canvas)?,
                page: express_route::param(page)?,
            })
        }
        (&Method::PUT, [_, canvases, canvas, pages, page, flow])
            if literal(canvases, "canvases")
                && literal(pages, "pages")
                && literal(flow, "flow-start") =>
        {
            Some(DesignAsked::SetFlowStart {
                canvas: express_route::param(canvas)?,
                page: express_route::param(page)?,
            })
        }
        (&Method::POST, [_, canvases, canvas, pages, page, duplicate])
            if literal(canvases, "canvases")
                && literal(pages, "pages")
                && literal(duplicate, "duplicate") =>
        {
            Some(DesignAsked::DuplicatePage {
                canvas: express_route::param(canvas)?,
                page: express_route::param(page)?,
            })
        }
        (&Method::PUT, [_, canvases, canvas, guides, guide])
            if literal(canvases, "canvases") && literal(guides, "guides") =>
        {
            Some(DesignAsked::SetGuide {
                canvas: express_route::param(canvas)?,
                guide: express_route::param(guide)?,
            })
        }
        (&Method::DELETE, [_, canvases, canvas, guides, guide])
            if literal(canvases, "canvases") && literal(guides, "guides") =>
        {
            Some(DesignAsked::DeleteGuide {
                canvas: express_route::param(canvas)?,
                guide: express_route::param(guide)?,
            })
        }
        (&Method::GET, [_, canvases, canvas, tokens])
            if literal(canvases, "canvases") && literal(tokens, "tokens") =>
        {
            Some(DesignAsked::GetTokens {
                canvas: express_route::param(canvas)?,
                kind: token_kind(uri.query()),
            })
        }
        (&Method::POST, [_, canvases, canvas, tokens])
            if literal(canvases, "canvases") && literal(tokens, "tokens") =>
        {
            Some(DesignAsked::CreateTokens {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::PUT, [_, canvases, canvas, tokens, name])
            if literal(canvases, "canvases") && literal(tokens, "tokens") =>
        {
            Some(DesignAsked::UpdateToken {
                canvas: express_route::param(canvas)?,
                name: express_route::param(name)?,
            })
        }
        (&Method::DELETE, [_, canvases, canvas, tokens, name])
            if literal(canvases, "canvases") && literal(tokens, "tokens") =>
        {
            Some(DesignAsked::DeleteToken {
                canvas: express_route::param(canvas)?,
                name: express_route::param(name)?,
            })
        }
        (&Method::PUT, [_, canvases, canvas, themes])
            if literal(canvases, "canvases") && literal(themes, "token-themes") =>
        {
            Some(DesignAsked::SetTokenThemes {
                canvas: express_route::param(canvas)?,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_design_routes_are_ours() {
        for (method, uri) in [
            (Method::PUT, "/api/canvases/c1/pages"),
            (Method::PUT, "/api/canvases/c1/pages/p1/background"),
            (Method::PUT, "/api/canvases/c1/pages/p1/flow-start"),
            (Method::POST, "/api/canvases/c1/pages/p1/duplicate"),
            (Method::PUT, "/api/canvases/c1/guides/g1"),
            (Method::DELETE, "/api/canvases/c1/guides/g1"),
            (Method::GET, "/api/canvases/c1/tokens"),
            (Method::POST, "/api/canvases/c1/tokens"),
            (Method::PUT, "/api/canvases/c1/tokens/--color-ink"),
            (Method::DELETE, "/api/canvases/c1/tokens/--color-ink"),
            (Method::PUT, "/api/canvases/c1/token-themes"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_some(),
                "{method} {uri}"
            );
        }
        for (method, uri) in [
            (Method::GET, "/api/canvases/c1/pages"),
            (Method::POST, "/api/canvases/c1/pages"),
            (Method::GET, "/api/canvases/c1/guides/g1"),
            (Method::POST, "/api/canvases/c1/tokens/--a"),
            (Method::PUT, "/api/canvases/c1/tokens"),
            (Method::GET, "/api/canvases/c1/token-themes"),
            (Method::DELETE, "/api/canvases/c1/pages/p1/duplicate"),
            (Method::PUT, "/api/canvases/c1/pages/p1/other"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_none(),
                "{method} {uri}"
            );
        }
    }

    #[test]
    fn expresses_other_spellings_and_exports() {
        assert_eq!(
            asked(
                &Method::PUT,
                &Uri::from_static("/API/Canvases/%63-1/Pages/")
            ),
            Some(DesignAsked::SetPages {
                canvas: "c-1".to_owned()
            })
        );
        assert_eq!(
            asked(
                &Method::POST,
                &Uri::from_static("/api/CANVASES/c-1/Pages/p%201/DUPLICATE/")
            ),
            Some(DesignAsked::DuplicatePage {
                canvas: "c-1".to_owned(),
                page: "p 1".to_owned()
            })
        );
        assert_eq!(
            asked(
                &Method::DELETE,
                &Uri::from_static("/api/canvases/c-1/tokens/%2D%2Dcolor-ink/")
            ),
            Some(DesignAsked::DeleteToken {
                canvas: "c-1".to_owned(),
                name: "--color-ink".to_owned()
            })
        );
        assert_eq!(
            asked(
                &Method::GET,
                &Uri::from_static("/api/canvases/c1/tokens?format=css")
            ),
            Some(DesignAsked::GetTokens {
                canvas: "c1".to_owned(),
                kind: TokenKind::Css
            })
        );
        assert_eq!(
            asked(
                &Method::GET,
                &Uri::from_static("/api/canvases/c1/tokens?format=tailwind")
            ),
            Some(DesignAsked::GetTokens {
                canvas: "c1".to_owned(),
                kind: TokenKind::Tailwind
            })
        );
        assert_eq!(
            asked(
                &Method::GET,
                &Uri::from_static("/api/canvases/c1/tokens?format=md")
            ),
            Some(DesignAsked::GetTokens {
                canvas: "c1".to_owned(),
                kind: TokenKind::Markdown
            })
        );
        for query in [
            "",
            "?format=json",
            "?format=CSS",
            "?format=css&format=md",
            "?format[0]=css",
        ] {
            let uri = Uri::from_static(match query {
                "" => "/api/canvases/c1/tokens",
                "?format=json" => "/api/canvases/c1/tokens?format=json",
                "?format=CSS" => "/api/canvases/c1/tokens?format=CSS",
                "?format=css&format=md" => "/api/canvases/c1/tokens?format=css&format=md",
                _ => "/api/canvases/c1/tokens?format[0]=css",
            });
            assert_eq!(
                asked(&Method::GET, &uri),
                Some(DesignAsked::GetTokens {
                    canvas: "c1".to_owned(),
                    kind: TokenKind::Json
                }),
                "{query}"
            );
        }
        for (method, uri) in [
            (Method::PUT, "/api/canvases/c1/pages//"),
            (Method::PUT, "/api/canvases//pages"),
            (Method::PUT, "/api/canvases/c1/pages/p1/background//"),
            (Method::PUT, "/api/canvases/%ZZ/pages"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_none(),
                "{method} {uri}"
            );
        }
    }
}
