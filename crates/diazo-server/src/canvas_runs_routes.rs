//! Public read routes for runs (DIA-210): list, run list, one run and its
//! events, replay timeline, reviewed frames and the usage meter. Node keeps
//! writing the run rows; Rust only reads them.

use std::{collections::HashSet, sync::Arc};

use axum::{
    extract::Request,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;

use crate::{
    canvas_access::{CanvasAccess, Role},
    canvas_chat::gate_role,
    canvas_owner::{error_message, error_response},
    canvas_runs::{
        RunListError, RunListQuery, find_run, list_runs, read_run_page, run_frames_response,
        run_list, run_timeline, usage_report,
    },
    database::reasons,
    express_route,
    json::Json,
    node::AWAY,
};

pub struct RunRoutes {
    database: Arc<crate::database::Database>,
    access: Arc<CanvasAccess>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RunAsked {
    ListRuns { canvas: String },
    RunList { canvas: String },
    ReadRun { run: String },
    Timeline { canvas: String, run: String },
    Frames { run: String },
    Usage { canvas: String },
}

impl RunRoutes {
    pub fn new(database: Arc<crate::database::Database>, access: Arc<CanvasAccess>) -> Self {
        Self { database, access }
    }

    pub(crate) async fn answer(&self, asked: RunAsked, request: Request) -> Response {
        let headers = request.headers().clone();
        let query = request.uri().query().map(str::to_owned);
        let viewer = match self.access.signed_in(&headers).await {
            Ok(Some(viewer)) => viewer,
            Ok(None) => {
                return error_response(&headers, StatusCode::UNAUTHORIZED, "unauthorized").await;
            }
            Err(error) => {
                eprintln!("run route auth failed: {}", reasons(&*error));
                return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let values = parse_query(query.as_deref());
        match asked {
            RunAsked::ListRuns { canvas } => {
                let role =
                    match gate_role(&self.access, &viewer, &canvas, &headers, Role::View).await {
                        Ok(role) => role,
                        Err(response) => return response,
                    };
                let with_cost = role.allows(Role::Edit);
                let limit = list_limit(&values);
                match list_runs(&self.database, &canvas, limit, with_cost).await {
                    Ok(body) => json_ok(&headers, body.to_json()).await,
                    Err(error) => {
                        eprintln!("could not list runs: {}", reasons(&*error));
                        error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await
                    }
                }
            }
            RunAsked::RunList { canvas } => {
                let role =
                    match gate_role(&self.access, &viewer, &canvas, &headers, Role::View).await {
                        Ok(role) => role,
                        Err(response) => return response,
                    };
                let with_cost = role.allows(Role::Edit);
                let query = match parse_run_list_query(&values) {
                    Ok(query) => query,
                    Err(message) => {
                        return error_message(&headers, StatusCode::BAD_REQUEST, message).await;
                    }
                };
                match run_list(&self.database, &canvas, &query, with_cost).await {
                    Ok(body) => json_ok(&headers, body.to_json()).await,
                    Err(RunListError::BadRequest(message)) => {
                        error_message(&headers, StatusCode::BAD_REQUEST, message).await
                    }
                    Err(RunListError::Failure(error)) => {
                        eprintln!("could not list a page of runs: {}", reasons(&*error));
                        error_message(
                            &headers,
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "The runs could not be listed",
                        )
                        .await
                    }
                }
            }
            RunAsked::ReadRun { run } => {
                let record = match find_run(&self.database, &run).await {
                    Ok(Some(record)) => record,
                    Ok(None) => {
                        return error_message(&headers, StatusCode::NOT_FOUND, "run not found")
                            .await;
                    }
                    Err(error) => {
                        eprintln!("could not read run: {}", reasons(&*error));
                        return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY)
                            .await;
                    }
                };
                let role = match gate_role(
                    &self.access,
                    &viewer,
                    &record.canvas_id,
                    &headers,
                    Role::View,
                )
                .await
                {
                    Ok(role) => role,
                    Err(response) => return response,
                };
                let after = after_of(&values);
                let limit = page_limit(&values);
                match read_run_page(
                    &self.database,
                    &record,
                    after,
                    limit,
                    role.allows(Role::Edit),
                )
                .await
                {
                    Ok(body) => json_ok(&headers, body.to_json()).await,
                    Err(error) => {
                        eprintln!("could not read run events: {}", reasons(&*error));
                        error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await
                    }
                }
            }
            RunAsked::Timeline { canvas, run } => {
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                match run_timeline(&self.database, &canvas, &run).await {
                    Ok(Some(body)) => json_ok(&headers, body.to_json()).await,
                    Ok(None) => {
                        error_message(
                            &headers,
                            StatusCode::NOT_FOUND,
                            "No such run on this canvas",
                        )
                        .await
                    }
                    Err(error) => {
                        eprintln!("could not read run replay: {}", reasons(&*error));
                        error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await
                    }
                }
            }
            RunAsked::Frames { run } => {
                let record = match find_run(&self.database, &run).await {
                    Ok(Some(record)) => record,
                    Ok(None) => {
                        return error_message(&headers, StatusCode::NOT_FOUND, "run not found")
                            .await;
                    }
                    Err(error) => {
                        eprintln!("could not read run frames: {}", reasons(&*error));
                        return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY)
                            .await;
                    }
                };
                // Node's requireRun answers a missing or private canvas like a
                // missing run, not like a canvas route.
                let facts = match self.access.facts_for(&viewer, &record.canvas_id).await {
                    Ok(Some(facts)) => facts,
                    Ok(None) => {
                        return error_message(&headers, StatusCode::NOT_FOUND, "run not found")
                            .await;
                    }
                    Err(error) => {
                        eprintln!("run frames access failed: {}", reasons(&*error));
                        return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY)
                            .await;
                    }
                };
                let Some(role) = facts.role(Some(&viewer.user_id)) else {
                    return error_message(&headers, StatusCode::NOT_FOUND, "run not found").await;
                };
                match run_frames_response(&self.database, &record, role.allows(Role::Edit)).await {
                    Ok(body) => json_ok(&headers, body.to_json()).await,
                    Err(error) => {
                        eprintln!("could not read run frames: {}", reasons(&*error));
                        error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await
                    }
                }
            }
            RunAsked::Usage { canvas } => {
                if let Err(response) =
                    gate_role(&self.access, &viewer, &canvas, &headers, Role::Edit).await
                {
                    return response;
                }
                match usage_report(&self.database, &canvas).await {
                    Ok(body) => json_ok(&headers, body.to_json()).await,
                    Err(error) => {
                        eprintln!("could not read usage: {}", reasons(&*error));
                        error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await
                    }
                }
            }
        }
    }
}

async fn json_ok(headers: &HeaderMap, body: String) -> Response {
    match Json::from_text(body) {
        Ok(json) => json.answer_status(headers, StatusCode::OK).await,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<RunAsked> {
    let parts = express_route::segments(uri)?;
    let literal = express_route::literal;
    match (method, parts.as_slice()) {
        (&Method::GET, [api, canvases, canvas, runs])
            if literal(api, "api") && literal(canvases, "canvases") && literal(runs, "runs") =>
        {
            Some(RunAsked::ListRuns {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::GET, [api, canvases, canvas, run_list])
            if literal(api, "api")
                && literal(canvases, "canvases")
                && literal(run_list, "run-list") =>
        {
            Some(RunAsked::RunList {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::GET, [api, canvases, canvas, runs, run])
            if literal(api, "api") && literal(canvases, "canvases") && literal(runs, "runs") =>
        {
            Some(RunAsked::Timeline {
                canvas: express_route::param(canvas)?,
                run: express_route::param(run)?,
            })
        }
        (&Method::GET, [api, canvases, canvas, usage])
            if literal(api, "api") && literal(canvases, "canvases") && literal(usage, "usage") =>
        {
            Some(RunAsked::Usage {
                canvas: express_route::param(canvas)?,
            })
        }
        (&Method::GET, [api, runs, run]) if literal(api, "api") && literal(runs, "runs") => {
            Some(RunAsked::ReadRun {
                run: express_route::param(run)?,
            })
        }
        (&Method::GET, [api, runs, run, frames])
            if literal(api, "api") && literal(runs, "runs") && literal(frames, "frames") =>
        {
            Some(RunAsked::Frames {
                run: express_route::param(run)?,
            })
        }
        _ => None,
    }
}

/* ---- query values as Express' parser hands them over ---- */

#[derive(Default)]
struct QueryValues {
    pairs: Vec<(String, String)>,
    complex: HashSet<String>,
}

enum Scalar {
    Absent,
    Value(String),
    Other,
}

fn decode_query(raw: &str) -> String {
    let spaced = raw.replace('+', " ");
    percent_decode_str(&spaced)
        .decode_utf8()
        .map(|text| text.into_owned())
        .unwrap_or_else(|_| spaced)
}

fn root_key(key: &str) -> &str {
    key.split_once('[').map_or(key, |(root, _)| root)
}

fn parse_query(raw: Option<&str>) -> QueryValues {
    let mut values = QueryValues::default();
    let Some(raw) = raw else {
        return values;
    };
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = decode_query(key);
        let value = decode_query(value);
        let root = root_key(&key).to_owned();
        if key.contains('[') {
            values.complex.insert(root.clone());
        }
        if values.pairs.iter().any(|(seen, _)| *seen == root) {
            values.complex.insert(root.clone());
        }
        values.pairs.push((root, value));
    }
    values
}

impl QueryValues {
    fn scalar(&self, key: &str) -> Scalar {
        if self.complex.contains(key) {
            return Scalar::Other;
        }
        let mut found = self
            .pairs
            .iter()
            .filter(|(name, _)| name == key)
            .map(|(_, value)| value);
        let Some(first) = found.next() else {
            return Scalar::Absent;
        };
        if found.next().is_some() {
            Scalar::Other
        } else {
            Scalar::Value(first.clone())
        }
    }
}

fn js_number_text(raw: &str) -> f64 {
    let text = raw.trim();
    if text.is_empty() {
        return 0.0;
    }
    if text == "Infinity" || text == "+Infinity" {
        return f64::INFINITY;
    }
    if text == "-Infinity" {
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
        if let Some(rest) = text.strip_prefix(prefix) {
            if rest.is_empty() {
                return f64::NAN;
            }
            let mut value = 0.0;
            for digit in rest.chars() {
                let Some(number) = digit.to_digit(radix) else {
                    return f64::NAN;
                };
                value = value * f64::from(radix) + f64::from(number);
            }
            return value;
        }
    }
    if text.to_ascii_lowercase().contains("inf") {
        return f64::NAN;
    }
    text.parse::<f64>().unwrap_or(f64::NAN)
}

fn number_scalar(values: &QueryValues, key: &str, default: f64) -> f64 {
    let raw = match values.scalar(key) {
        Scalar::Value(value) => value,
        _ => return default,
    };
    let number = js_number_text(&raw);
    if number.is_nan() || number == 0.0 {
        default
    } else {
        number
    }
}

fn clamped(number: f64, min: f64, max: f64) -> f64 {
    number.min(max).max(min)
}

fn list_limit(values: &QueryValues) -> i64 {
    clamped(number_scalar(values, "limit", 50.0), 1.0, 200.0).floor() as i64
}

/// Node floors the list page's limit before its default: 0.5 reads as 50.
fn run_list_limit(values: &QueryValues) -> i64 {
    match number_scalar(values, "limit", 50.0).floor() {
        0.0 => 50,
        limit => clamped(limit, 1.0, 200.0) as i64,
    }
}

fn page_limit(values: &QueryValues) -> i64 {
    clamped(number_scalar(values, "limit", 500.0), 1.0, 500.0).floor() as i64
}

fn after_of(values: &QueryValues) -> i64 {
    let number = number_scalar(values, "after", 0.0).floor().max(0.0);
    if number.is_finite() {
        number as i64
    } else if number.is_sign_positive() {
        i64::MAX
    } else {
        0
    }
}

fn parse_run_list_query(values: &QueryValues) -> Result<RunListQuery, &'static str> {
    let filter = match values.scalar("filter") {
        Scalar::Absent => None,
        Scalar::Value(value) if value == "needs_me" || value == "working" || value == "settled" => {
            Some(value)
        }
        _ => return Err("filter is one of needs_me, working, settled"),
    };
    let kind = match values.scalar("kind") {
        Scalar::Absent => None,
        Scalar::Value(value)
            if matches!(
                value.as_str(),
                "chat" | "task" | "review" | "duel" | "automation" | "external"
            ) =>
        {
            Some(value)
        }
        _ => return Err("kind is not a kind of run"),
    };
    let agent = match values.scalar("agent") {
        Scalar::Absent => None,
        Scalar::Value(value) if value.is_empty() => None,
        Scalar::Value(value) => Some(value),
        Scalar::Other => return Err("agent is one name"),
    };
    let thread = match values.scalar("thread") {
        Scalar::Absent => None,
        Scalar::Value(value) if value.is_empty() => None,
        Scalar::Value(value) => Some(value),
        Scalar::Other => return Err("thread is one id"),
    };
    let cursor = match values.scalar("cursor") {
        Scalar::Absent => None,
        Scalar::Value(value) if value.is_empty() => None,
        Scalar::Value(value) => Some(value),
        Scalar::Other => return Err("cursor is one value"),
    };
    let since = match values.scalar("since") {
        Scalar::Absent => None,
        Scalar::Value(value) => {
            let number = js_number_text(&value);
            if !(number.is_finite()
                && number >= 0.0
                && number.fract() == 0.0
                && number <= 9_007_199_254_740_991.0)
            {
                return Err("since is a time in milliseconds");
            }
            Some(if number == 0.0 { 0 } else { number as i64 })
        }
        Scalar::Other => return Err("since is a time in milliseconds"),
    };
    Ok(RunListQuery {
        filter,
        agent,
        kind,
        thread,
        cursor,
        since,
        limit: run_list_limit(values),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uri(path: &'static str) -> Uri {
        Uri::from_static(path)
    }

    #[test]
    fn owns_only_the_run_read_routes() {
        for (method, path) in [
            (Method::GET, "/api/canvases/c/runs"),
            (Method::GET, "/api/canvases/c/run-list"),
            (Method::GET, "/api/canvases/c/runs/r"),
            (Method::GET, "/api/canvases/c/usage"),
            (Method::GET, "/api/runs/r"),
            (Method::GET, "/api/runs/r/frames"),
        ] {
            assert!(asked(&method, &uri(path)).is_some(), "{method} {path}");
        }
        for (method, path) in [
            (Method::POST, "/api/canvases/c/runs"),
            (Method::POST, "/api/runs/r/stop"),
            (Method::POST, "/api/runs/r/frames"),
            (Method::GET, "/api/runs/r/decision"),
            (Method::GET, "/api/canvases/c/runs/r/extra"),
        ] {
            assert!(asked(&method, &uri(path)).is_none(), "{method} {path}");
        }
    }

    #[test]
    fn parses_query_values_like_express() {
        let values = parse_query(Some("filter=working&agent=Codex&limit=2.9&since=0"));
        assert!(matches!(values.scalar("filter"), Scalar::Value(value) if value == "working"));
        assert!(matches!(values.scalar("agent"), Scalar::Value(value) if value == "Codex"));
        assert_eq!(list_limit(&values), 2);
        let query = parse_run_list_query(&values).expect("valid");
        assert_eq!(query.since, Some(0));
        let half = parse_query(Some("limit=0.5"));
        assert_eq!(parse_run_list_query(&half).expect("valid").limit, 50);
        let negative = parse_query(Some("limit=-0.5"));
        assert_eq!(parse_run_list_query(&negative).expect("valid").limit, 1);
        let duplicate = parse_query(Some("filter=working&filter=settled"));
        assert!(matches!(duplicate.scalar("filter"), Scalar::Other));
        assert!(parse_run_list_query(&duplicate).is_err());
        let bracket = parse_query(Some("filter%5B%5D=working"));
        assert!(matches!(bracket.scalar("filter"), Scalar::Other));
        assert_eq!(js_number_text("0x10"), 16.0);
        assert_eq!(js_number_text("  "), 0.0);
        assert!(js_number_text("inf").is_nan());
    }
}
