//! Public frame routes served by the canvas owner (DIA-60-3): the same rules,
//! statuses, bodies and refusals as `server/actions.ts` and `server/index.ts`.
//! Only mounted behind the local trial `DIAZO_TEST_CANVAS_OWNER=1`.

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
    canvas_edits::{FrameRouteOp, RouteActor},
    canvas_owner::{
        CanvasOwner, EDIT_UNAVAILABLE, LOAD_UNAVAILABLE, error_response, error_with_role,
    },
    database::reasons,
    express_route,
    jsjson::JsValue,
    node::AWAY,
    preferences::{BODY_LIMIT, fail, parsed_body, too_large},
    session::Viewer,
};

const PRIVATE: &str = "this canvas is private — ask the owner for access";
const ROLE_DENIED_EDIT: &str =
    "you can view this canvas but not edit it — ask the owner for edit access";
const MAX_STACK_WRITES: usize = 2000;

pub struct FrameRoutes {
    owner: Arc<CanvasOwner>,
    access: Arc<CanvasAccess>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FrameAsked {
    GetFrame { frame: String },
    CreateFrame { canvas: String },
    PatchFrame { frame: String },
    DeleteFrame { frame: String },
    Stack { canvas: String },
    Approval { frame: String },
    Lint { frame: String },
    Restore { frame: String, version: String },
}

impl FrameRoutes {
    pub fn new(owner: Arc<CanvasOwner>, access: Arc<CanvasAccess>) -> Self {
        Self { owner, access }
    }

    pub(crate) async fn answer(&self, asked: FrameAsked, request: Request) -> Response {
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
                eprintln!("canvas frame route auth failed: {}", reasons(&*error));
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
            FrameAsked::GetFrame { frame } => self.get_frame(frame, &viewer, &headers).await,
            FrameAsked::CreateFrame { canvas } => {
                self.create_frame(canvas, &body, &viewer, &headers).await
            }
            FrameAsked::PatchFrame { frame } => {
                self.patch_frame(frame, &body, &viewer, &headers).await
            }
            FrameAsked::DeleteFrame { frame } => {
                self.delete_frame(frame, &body, &viewer, &headers).await
            }
            FrameAsked::Stack { canvas } => self.stack(canvas, &body, &viewer, &headers).await,
            FrameAsked::Approval { frame } => self.approval(frame, &body, &viewer, &headers).await,
            FrameAsked::Lint { frame } => self.lint(frame, &body, &viewer, &headers).await,
            FrameAsked::Restore { frame, version } => {
                self.restore(frame, version, &body, &viewer, &headers).await
            }
        }
    }

    async fn canvas_gate(
        &self,
        viewer: &Viewer,
        canvas: &str,
        headers: &HeaderMap,
        missing_not_found: bool,
    ) -> Result<(), Response> {
        let facts = match self.access.facts_for(viewer, canvas).await {
            Ok(facts) => facts,
            Err(error) => {
                eprintln!("canvas frame route access failed: {}", reasons(&*error));
                return Err(error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await);
            }
        };
        let Some(facts) = facts else {
            return Err(if missing_not_found {
                error_response(headers, StatusCode::NOT_FOUND, "not found").await
            } else {
                error_response(headers, StatusCode::FORBIDDEN, PRIVATE).await
            });
        };
        let Some(role) = facts.role(Some(&viewer.user_id)) else {
            return Err(error_response(headers, StatusCode::FORBIDDEN, PRIVATE).await);
        };
        if !role.allows(Role::Edit) {
            return Err(error_with_role(headers, ROLE_DENIED_EDIT, role.as_str()).await);
        }
        Ok(())
    }

    async fn frame_canvas(
        &self,
        frame: &str,
        headers: &HeaderMap,
        read: bool,
    ) -> Result<String, Response> {
        match self.owner.frame_canvas(frame).await {
            Ok(Some(canvas)) => Ok(canvas),
            Ok(None) => {
                Err(error_response(headers, StatusCode::NOT_FOUND, "frame not found").await)
            }
            Err(error) => {
                eprintln!("canvas frame lookup failed: {}", reasons(&*error));
                Err(error_response(
                    headers,
                    StatusCode::SERVICE_UNAVAILABLE,
                    if read {
                        LOAD_UNAVAILABLE
                    } else {
                        EDIT_UNAVAILABLE
                    },
                )
                .await)
            }
        }
    }

    async fn get_frame(&self, frame: String, viewer: &Viewer, headers: &HeaderMap) -> Response {
        let canvas = match self.frame_canvas(&frame, headers, true).await {
            Ok(canvas) => canvas,
            Err(response) => return response,
        };
        let facts = match self.access.facts_for(viewer, &canvas).await {
            Ok(Some(facts)) => facts,
            Ok(None) => return error_response(headers, StatusCode::FORBIDDEN, PRIVATE).await,
            Err(error) => {
                eprintln!("canvas frame route access failed: {}", reasons(&*error));
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        if facts.role(Some(&viewer.user_id)).is_none() {
            return error_response(headers, StatusCode::FORBIDDEN, PRIVATE).await;
        }
        self.owner
            .read_frame(&canvas, &frame, headers.clone())
            .await
    }

    async fn create_frame(
        &self,
        canvas: String,
        body: &Value,
        viewer: &Viewer,
        headers: &HeaderMap,
    ) -> Response {
        if let Err(response) = self.canvas_gate(viewer, &canvas, headers, true).await {
            return response;
        }
        let actor = user_actor(viewer, body);
        let op = FrameRouteOp::Create {
            body: body.clone(),
            actor,
        };
        self.owner.frame_route(&canvas, op, headers.clone()).await
    }

    async fn patch_frame(
        &self,
        frame: String,
        body: &Value,
        viewer: &Viewer,
        headers: &HeaderMap,
    ) -> Response {
        let canvas = match self.frame_canvas(&frame, headers, false).await {
            Ok(canvas) => canvas,
            Err(response) => return response,
        };
        if let Err(response) = self.canvas_gate(viewer, &canvas, headers, false).await {
            return response;
        }
        let expected = match expected_field(body, headers).await {
            Ok(expected) => expected,
            Err(response) => return response,
        };
        let actor = user_actor(viewer, body);
        let op = FrameRouteOp::UpdateFrame {
            frame_id: frame,
            expected,
            body: body.clone(),
            actor,
        };
        self.owner.frame_route(&canvas, op, headers.clone()).await
    }

    async fn delete_frame(
        &self,
        frame: String,
        body: &Value,
        viewer: &Viewer,
        headers: &HeaderMap,
    ) -> Response {
        let canvas = match self.frame_canvas(&frame, headers, false).await {
            Ok(canvas) => canvas,
            Err(response) => return response,
        };
        if let Err(response) = self.canvas_gate(viewer, &canvas, headers, false).await {
            return response;
        }
        let expected = match expected_field(body, headers).await {
            Ok(expected) => expected,
            Err(response) => return response,
        };
        let actor = user_actor(viewer, body);
        let op = FrameRouteOp::Delete {
            frame_id: frame,
            expected,
            actor,
        };
        self.owner.frame_route(&canvas, op, headers.clone()).await
    }

    async fn stack(
        &self,
        canvas: String,
        body: &Value,
        viewer: &Viewer,
        headers: &HeaderMap,
    ) -> Response {
        if let Err(response) = self.canvas_gate(viewer, &canvas, headers, true).await {
            return response;
        }
        let Some(writes) = stack_writes(body) else {
            return error_response(
                headers,
                StatusCode::BAD_REQUEST,
                "frames must be a list of { id, z }",
            )
            .await;
        };
        let actor = user_actor(viewer, body);
        let op = FrameRouteOp::Stack { writes, actor };
        self.owner.frame_route(&canvas, op, headers.clone()).await
    }

    async fn approval(
        &self,
        frame: String,
        body: &Value,
        viewer: &Viewer,
        headers: &HeaderMap,
    ) -> Response {
        let canvas = match self.frame_canvas(&frame, headers, false).await {
            Ok(canvas) => canvas,
            Err(response) => return response,
        };
        if let Err(response) = self.canvas_gate(viewer, &canvas, headers, false).await {
            return response;
        }
        let expected = match expected_field(body, headers).await {
            Ok(Some(expected)) => expected,
            Ok(None) => {
                return error_response(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "expectedUpdatedAt is required to set the reviewed version’s status",
                )
                .await;
            }
            Err(response) => return response,
        };
        let status_id = body
            .get("statusId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let legacy_status = match body.get("status") {
            Some(Value::String(status)) if status == "ready_for_dev" || status == "draft" => {
                Some(status.clone())
            }
            _ => None,
        };
        let actor = route_actor(viewer, None);
        let op = FrameRouteOp::ApprovalRequest {
            frame_id: frame,
            expected,
            status_id,
            legacy_status,
            user_id: viewer.user_id.clone(),
            user_name: viewer.name.clone(),
            actor,
        };
        self.owner.frame_route(&canvas, op, headers.clone()).await
    }

    async fn lint(
        &self,
        frame: String,
        body: &Value,
        viewer: &Viewer,
        headers: &HeaderMap,
    ) -> Response {
        let canvas = match self.frame_canvas(&frame, headers, false).await {
            Ok(canvas) => canvas,
            Err(response) => return response,
        };
        if let Err(response) = self.canvas_gate(viewer, &canvas, headers, false).await {
            return response;
        }
        let Some(lint) = lint_payload(body.get("lint")) else {
            return error_response(headers, StatusCode::BAD_REQUEST, "bad lint payload").await;
        };
        let actor = user_actor(viewer, body);
        let op = FrameRouteOp::Lint {
            frame_id: frame,
            lint,
            actor,
        };
        self.owner.frame_route(&canvas, op, headers.clone()).await
    }

    async fn restore(
        &self,
        frame: String,
        version: String,
        body: &Value,
        viewer: &Viewer,
        headers: &HeaderMap,
    ) -> Response {
        let canvas = match self.frame_canvas(&frame, headers, false).await {
            Ok(canvas) => canvas,
            Err(response) => return response,
        };
        if let Err(response) = self.canvas_gate(viewer, &canvas, headers, false).await {
            return response;
        }
        let actor = user_actor(viewer, body);
        let op = FrameRouteOp::RestoreRequest {
            frame_id: frame,
            version_id: version,
            actor,
        };
        self.owner.frame_route(&canvas, op, headers.clone()).await
    }
}

pub(crate) fn route_actor(viewer: &Viewer, client_id: Option<String>) -> RouteActor {
    let trimmed = viewer.name.trim();
    let name = if trimmed.is_empty() {
        "Anonymous".to_owned()
    } else {
        trimmed.to_owned()
    };
    RouteActor {
        name,
        kind: "user",
        run_id: None,
        client_id,
    }
}

pub(crate) fn user_actor(viewer: &Viewer, body: &Value) -> RouteActor {
    route_actor(viewer, client_id_from_body(body))
}

fn client_id_from_body(body: &Value) -> Option<String> {
    let value = body
        .get("actor")
        .and_then(Value::as_object)
        .and_then(|actor| actor.get("clientId"))?
        .as_str()?;
    let mut out = String::new();
    let mut units = 0;
    for letter in value.chars() {
        let width = letter.len_utf16();
        if units + width > 64 {
            break;
        }
        out.push(letter);
        units += width;
    }
    Some(out)
}

async fn expected_field(body: &Value, headers: &HeaderMap) -> Result<Option<i64>, Response> {
    let Some(value) = body
        .as_object()
        .and_then(|map| map.get("expectedUpdatedAt"))
    else {
        return Ok(None);
    };
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(value)
                if value.is_finite()
                    && value.fract() == 0.0
                    && (0.0..=9_007_199_254_740_991.0).contains(&value) =>
            {
                Ok(Some(value as i64))
            }
            _ => Err(error_response(
                headers,
                StatusCode::BAD_REQUEST,
                "expectedUpdatedAt must be a nonnegative integer",
            )
            .await),
        },
        _ => Err(error_response(
            headers,
            StatusCode::BAD_REQUEST,
            "expectedUpdatedAt must be a nonnegative integer",
        )
        .await),
    }
}

fn stack_writes(body: &Value) -> Option<Vec<(String, f64)>> {
    let frames = body.get("frames")?.as_array()?;
    if frames.is_empty() || frames.len() > MAX_STACK_WRITES {
        return None;
    }
    let mut writes = Vec::with_capacity(frames.len());
    for write in frames {
        let object = write.as_object()?;
        let id = object.get("id")?.as_str()?.to_owned();
        let z = match object.get("z")? {
            Value::Number(number) => number.as_f64().filter(|value| value.is_finite())?,
            _ => return None,
        };
        writes.push((id, z));
    }
    Some(writes)
}

fn str_field(object: &serde_json::Map<String, Value>, key: &str, max: usize) -> Option<String> {
    match object.get(key)? {
        Value::String(text) if crate::canvas_state::js_len(text) <= max => Some(text.clone()),
        _ => None,
    }
}

fn int_field(
    object: &serde_json::Map<String, Value>,
    key: &str,
    min: f64,
    max: f64,
) -> Option<f64> {
    match object.get(key)? {
        Value::Number(number) => {
            let value = number.as_f64()?;
            (value.is_finite() && value.fract() == 0.0 && value >= min && value <= max)
                .then_some(value)
        }
        _ => None,
    }
}

fn lint_payload(value: Option<&Value>) -> Option<JsValue> {
    let Some(Value::Object(object)) = value else {
        return None;
    };
    let score = match object.get("score")? {
        Value::Number(number) => number
            .as_f64()
            .filter(|value| value.is_finite() && (0.0..=100.0).contains(value))?,
        _ => return None,
    };
    let errors = int_field(object, "errors", 0.0, 500.0)?;
    let warnings = int_field(object, "warnings", 0.0, 500.0)?;
    let issues = object.get("issues")?.as_array()?;
    if issues.len() > 60 {
        return None;
    }
    let mut issue_values = Vec::with_capacity(issues.len());
    for issue in issues {
        let Value::Object(item) = issue else {
            return None;
        };
        let rule_id = str_field(item, "ruleId", 40)?;
        let severity = str_field(item, "severity", usize::MAX)?;
        if severity != "error" && severity != "warning" {
            return None;
        }
        let message = str_field(item, "message", 400)?;
        let mut fields = vec![
            ("ruleId", JsValue::from(rule_id)),
            ("severity", JsValue::from(severity)),
            ("message", JsValue::from(message)),
        ];
        if item.contains_key("elementId") {
            fields.push((
                "elementId",
                JsValue::from(str_field(item, "elementId", 120)?),
            ));
        }
        if item.contains_key("selector") {
            fields.push(("selector", JsValue::from(str_field(item, "selector", 400)?)));
        }
        if item.contains_key("detail") {
            fields.push(("detail", JsValue::from(str_field(item, "detail", 300)?)));
        }
        issue_values.push(JsValue::object(fields));
    }
    let mut fields = vec![
        ("score", JsValue::Number(score)),
        ("errors", JsValue::Number(errors)),
        ("warnings", JsValue::Number(warnings)),
        ("issues", JsValue::Array(issue_values)),
    ];
    if object.contains_key("checkedAt") {
        fields.push((
            "checkedAt",
            JsValue::Number(int_field(object, "checkedAt", 0.0, f64::MAX)?),
        ));
    }
    if object.contains_key("version") {
        fields.push((
            "version",
            JsValue::Number(int_field(object, "version", 0.0, 100.0)?),
        ));
    }
    if object.contains_key("engine") {
        let engine = str_field(object, "engine", usize::MAX)?;
        if engine != "dom" && engine != "static" {
            return None;
        }
        fields.push(("engine", JsValue::from(engine)));
    }
    if object.contains_key("truncated") {
        let Value::Bool(truncated) = object.get("truncated")? else {
            return None;
        };
        fields.push(("truncated", JsValue::Bool(*truncated)));
    }
    if object.contains_key("doc") {
        fields.push(("doc", JsValue::from(str_field(object, "doc", 80)?)));
    }
    Some(JsValue::object(fields))
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<FrameAsked> {
    let parts = express_route::segments(uri)?;
    let [api, ..] = parts.as_slice() else {
        return None;
    };
    if !express_route::literal(api, "api") {
        return None;
    }
    let literal = express_route::literal;
    match (method, parts.as_slice()) {
        (&Method::GET, [_, frames, frame]) if literal(frames, "frames") => {
            Some(FrameAsked::GetFrame {
                frame: express_route::param(frame)?,
            })
        }
        (&Method::POST, [_, canvases, canvas, frames])
            if literal(canvases, "canvases") && literal(frames, "frames") =>
        {
            Some(FrameAsked::CreateFrame {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::PATCH, [_, frames, frame]) if literal(frames, "frames") => {
            Some(FrameAsked::PatchFrame {
                frame: express_route::param(frame)?,
            })
        }
        (&Method::DELETE, [_, frames, frame]) if literal(frames, "frames") => {
            Some(FrameAsked::DeleteFrame {
                frame: express_route::param(frame)?,
            })
        }
        (&Method::PUT, [_, canvases, canvas, stack])
            if literal(canvases, "canvases") && literal(stack, "stack") =>
        {
            Some(FrameAsked::Stack {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::PUT, [_, frames, frame, approval])
            if literal(frames, "frames") && literal(approval, "approval") =>
        {
            Some(FrameAsked::Approval {
                frame: express_route::param(frame)?,
            })
        }
        (&Method::PUT, [_, frames, frame, lint])
            if literal(frames, "frames") && literal(lint, "lint") =>
        {
            Some(FrameAsked::Lint {
                frame: express_route::param(frame)?,
            })
        }
        (&Method::POST, [_, frames, frame, versions, version, restore])
            if literal(frames, "frames")
                && literal(versions, "versions")
                && literal(restore, "restore") =>
        {
            Some(FrameAsked::Restore {
                frame: express_route::param(frame)?,
                version: express_route::param(version)?,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_frame_routes_are_ours() {
        for (method, uri) in [
            (Method::GET, "/api/frames/f1"),
            (Method::POST, "/api/canvases/c1/frames"),
            (Method::PATCH, "/api/frames/f1"),
            (Method::DELETE, "/api/frames/f1"),
            (Method::PUT, "/api/canvases/c1/stack"),
            (Method::PUT, "/api/frames/f1/approval"),
            (Method::PUT, "/api/frames/f1/lint"),
            (Method::POST, "/api/frames/f1/versions/v1/restore"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_some(),
                "{method} {uri}"
            );
        }
        for (method, uri) in [
            (Method::GET, "/api/frames/f1/versions"),
            (Method::GET, "/api/frames/f1/versions/v1"),
            (Method::POST, "/api/frames/f1/append"),
            (Method::POST, "/api/frames/f1/comments"),
            (Method::GET, "/api/canvases/c1"),
            (Method::POST, "/api/canvases/c1/stack"),
            (Method::PUT, "/api/frames/f1/checks"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_none(),
                "{method} {uri}"
            );
        }
    }

    #[test]
    fn expresses_other_spellings_reach_us_too() {
        let patched = |frame: &str| FrameAsked::PatchFrame {
            frame: frame.to_owned(),
        };
        assert_eq!(
            asked(&Method::GET, &Uri::from_static("/API/Frames/f-1/")),
            Some(FrameAsked::GetFrame {
                frame: "f-1".to_owned()
            })
        );
        assert_eq!(
            asked(&Method::GET, &Uri::from_static("/api/frames/f%20")),
            Some(FrameAsked::GetFrame {
                frame: "f ".to_owned()
            })
        );
        assert_eq!(
            asked(
                &Method::POST,
                &Uri::from_static("/api/canvases/%63-1/frames/")
            ),
            Some(FrameAsked::CreateFrame {
                canvas: "c-1".to_owned()
            })
        );
        assert_eq!(
            asked(&Method::PATCH, &Uri::from_static("/api/frames/%66-1")),
            Some(patched("f-1"))
        );
        assert_eq!(
            asked(&Method::PATCH, &Uri::from_static("/api/frames/f-1/")),
            Some(patched("f-1"))
        );
        assert_eq!(
            asked(&Method::PATCH, &Uri::from_static("/API/FRAMES/f-1")),
            Some(patched("f-1"))
        );
        assert_eq!(
            asked(&Method::DELETE, &Uri::from_static("/API/Frames/f-1/")),
            Some(FrameAsked::DeleteFrame {
                frame: "f-1".to_owned()
            })
        );
        assert_eq!(
            asked(
                &Method::PUT,
                &Uri::from_static("/api/canvases/%63-1/STACK/")
            ),
            Some(FrameAsked::Stack {
                canvas: "c-1".to_owned()
            })
        );
        assert_eq!(
            asked(&Method::PUT, &Uri::from_static("/api/frames/f-1/Approval/")),
            Some(FrameAsked::Approval {
                frame: "f-1".to_owned()
            })
        );
        assert_eq!(
            asked(&Method::PUT, &Uri::from_static("/API/frames/%66-1/lint")),
            Some(FrameAsked::Lint {
                frame: "f-1".to_owned()
            })
        );
        assert_eq!(
            asked(
                &Method::POST,
                &Uri::from_static("/api/frames/%66-1/versions/%76-1/RESTORE/")
            ),
            Some(FrameAsked::Restore {
                frame: "f-1".to_owned(),
                version: "v-1".to_owned()
            })
        );
        for (method, uri) in [
            (Method::PATCH, "/api/frames/f-1//"),
            (Method::PATCH, "/api/frames//f-1"),
            (Method::PATCH, "/api/%66rames/f-1"),
            (Method::PATCH, "/api/frames/%"),
            (Method::PATCH, "/api/frames/%ZZ"),
            (Method::PUT, "/api/frames/f-1/approval//"),
        ] {
            assert!(
                asked(&method, &Uri::from_static(uri)).is_none(),
                "{method} {uri}"
            );
        }
    }
}
