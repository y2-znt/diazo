//! Inbound Slack and Linear webhooks, checked by Rust (DIA-65):
//! `POST /webhooks/slack` and `POST /webhooks/linear`. Rust verifies the
//! signature, freshness and shape and gives the provider its answer; the
//! durable inbox stays on Node, whose workers own `slack_sessions` and
//! `linear_sessions`, through `/internal/webhooks/...`. Any doubt goes back
//! to Node's own route.

use std::sync::Arc;

use axum::{
    body::Body,
    http::{
        HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri,
        header::{CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, ETAG, TRANSFER_ENCODING},
    },
    response::{IntoResponse, Response},
};
use ring::hmac;
use serde_json::{Map, Value, json};

use crate::{express_route, fresh::express_etag, node::Node, session::now_ms};

/// `express.raw({ limit: '256kb' })` in both webhook routers.
pub const BODY_LIMIT: usize = 256 * 1024;
const SLACK_WINDOW_S: f64 = 5.0 * 60.0;
const LINEAR_WINDOW_MS: f64 = 60_000.0;
const NO_RETRY: HeaderName = HeaderName::from_static("x-slack-no-retry");

pub enum Provider {
    Slack,
    Linear,
}

pub enum Answer {
    Answered(Response),
    Pass,
}

pub struct Config {
    pub slack_signing_secret: Option<String>,
    pub linear_webhook_secret: Option<String>,
    pub linear_client_id: Option<String>,
}

pub struct ServiceWebhooks {
    node: Arc<Node>,
    config: Config,
}

/// What is asked for, when it is written as the app writes it.
pub fn asked(method: &Method, uri: &Uri) -> Option<Provider> {
    if *method != Method::POST {
        return None;
    }
    let parts = express_route::segments(uri)?;
    let literal = express_route::literal;
    match parts.as_slice() {
        [webhooks, slack] if literal(webhooks, "webhooks") && literal(slack, "slack") => {
            Some(Provider::Slack)
        }
        [webhooks, linear] if literal(webhooks, "webhooks") && literal(linear, "linear") => {
            Some(Provider::Linear)
        }
        _ => None,
    }
}

impl ServiceWebhooks {
    pub fn new(node: Arc<Node>, config: Config) -> Self {
        Self { node, config }
    }

    pub async fn answer(&self, provider: Provider, headers: &HeaderMap, body: &[u8]) -> Answer {
        if body.len() > BODY_LIMIT || !read_as_sent(headers, body) {
            return Answer::Pass;
        }
        match provider {
            Provider::Slack => self.slack(headers, body).await,
            Provider::Linear => self.linear(headers, body).await,
        }
    }

    async fn slack(&self, headers: &HeaderMap, body: &[u8]) -> Answer {
        let Some(secret) = &self.config.slack_signing_secret else {
            return Answer::Answered(said(
                StatusCode::SERVICE_UNAVAILABLE,
                "Slack webhooks are not configured.",
                false,
            ));
        };
        let timestamp = header_text(headers, "x-slack-request-timestamp");
        let signature = header_text(headers, "x-slack-signature");
        if !has_body(headers, body)
            || !slack_signature_valid(body, &timestamp, &signature, secret, now_ms())
        {
            return Answer::Answered(said(
                StatusCode::UNAUTHORIZED,
                "Invalid Slack signature.",
                true,
            ));
        }
        let raw = String::from_utf8_lossy(body);
        if is_form(headers) {
            let form = form_values(&raw);
            if form.iter().any(|(key, _)| key == "payload") {
                return Answer::Answered(empty_ok());
            }
            let Some(command) = slack_command(&form) else {
                return Answer::Answered(said(
                    StatusCode::BAD_REQUEST,
                    "Invalid Slack command.",
                    true,
                ));
            };
            if js_trim(&command.text).is_empty() {
                let body = json!({
                    "response_type": "ephemeral",
                    "text": "Add a design brief, for example `/doop design a pricing page for a note-taking app`.",
                });
                return Answer::Answered(json_response(StatusCode::OK, &body, true));
            }
            let mut payload = json!({
                "kind": "command",
                "id": format!("cmd:{}", command.trigger_id),
                "teamId": command.team_id,
                "channelId": command.channel_id,
                "requesterId": command.user_id,
                "text": command.text,
            });
            if let Some(response_url) = command.response_url {
                payload["responseUrl"] = json!(response_url);
            }
            if self
                .node
                .service_webhook("webhooks/slack", &payload)
                .await
                .is_err()
            {
                return Answer::Pass;
            }
            let body = json!({
                "response_type": "in_channel",
                "text": "Diazo is on it — designing from your brief.",
            });
            return Answer::Answered(json_response(StatusCode::OK, &body, true));
        }
        // JSON.parse accepts bodies serde_json refuses (lone surrogates, deep
        // nesting, huge exponents): let Node parse and answer them.
        let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
            return Answer::Pass;
        };
        let Some(event) = slack_event(&parsed) else {
            return Answer::Answered(said(StatusCode::BAD_REQUEST, "Invalid Slack event.", true));
        };
        match event {
            SlackEvent::Challenge(challenge) => Answer::Answered(text_response(&challenge)),
            SlackEvent::Ignore => {
                Answer::Answered(json_response(StatusCode::OK, &json!({ "ok": true }), true))
            }
            SlackEvent::Uninstall { team_id } => {
                let payload = json!({ "kind": "uninstall", "teamId": team_id });
                if self
                    .node
                    .service_webhook("webhooks/slack", &payload)
                    .await
                    .is_err()
                {
                    return Answer::Pass;
                }
                Answer::Answered(json_response(StatusCode::OK, &json!({ "ok": true }), true))
            }
            SlackEvent::Mention {
                id,
                team_id,
                channel_id,
                thread_ts,
                requester_id,
                text,
            } => {
                let payload = json!({
                    "kind": "mention",
                    "id": id,
                    "teamId": team_id,
                    "channelId": channel_id,
                    "threadTs": thread_ts,
                    "requesterId": requester_id,
                    "text": text,
                });
                if self
                    .node
                    .service_webhook("webhooks/slack", &payload)
                    .await
                    .is_err()
                {
                    return Answer::Pass;
                }
                Answer::Answered(json_response(StatusCode::OK, &json!({ "ok": true }), true))
            }
        }
    }

    async fn linear(&self, headers: &HeaderMap, body: &[u8]) -> Answer {
        let Some(secret) = &self.config.linear_webhook_secret else {
            return Answer::Answered(said(
                StatusCode::SERVICE_UNAVAILABLE,
                "Linear webhooks are not configured.",
                false,
            ));
        };
        let signature = header_text(headers, "linear-signature");
        if !has_body(headers, body) || !linear_signature_valid(body, &signature, secret) {
            return Answer::Answered(said(
                StatusCode::UNAUTHORIZED,
                "Invalid Linear signature.",
                false,
            ));
        }
        let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
            return Answer::Pass;
        };
        let Some(envelope) = linear_envelope(&parsed) else {
            return Answer::Answered(said(
                StatusCode::BAD_REQUEST,
                "Invalid or expired Linear event.",
                false,
            ));
        };
        if (envelope.timestamp - now_ms() as f64).abs() > LINEAR_WINDOW_MS {
            return Answer::Answered(said(
                StatusCode::BAD_REQUEST,
                "Invalid or expired Linear event.",
                false,
            ));
        }
        if envelope.kind == "OAuthApp"
            && envelope.action == "revoked"
            && envelope.oauth_client_id.as_deref() == self.config.linear_client_id.as_deref()
            && let Some(organization_id) = envelope
                .organization_id
                .filter(|organization| !organization.is_empty())
        {
            let payload = json!({ "kind": "revoke", "organizationId": organization_id });
            if self
                .node
                .service_webhook("webhooks/linear", &payload)
                .await
                .is_err()
            {
                return Answer::Pass;
            }
        } else if envelope.kind == "AgentSessionEvent" {
            if !valid_linear_session(&parsed) {
                return Answer::Answered(said(
                    StatusCode::BAD_REQUEST,
                    "Invalid Linear agent event.",
                    false,
                ));
            }
            let payload = json!({ "kind": "session", "event": parsed });
            if self
                .node
                .service_webhook("webhooks/linear", &payload)
                .await
                .is_err()
            {
                return Answer::Pass;
            }
        }
        Answer::Answered(json_response(StatusCode::OK, &json!({ "ok": true }), false))
    }
}

fn slack_signature_valid(
    raw: &[u8],
    timestamp: &str,
    signature: &str,
    secret: &str,
    now_ms: i64,
) -> bool {
    if secret.is_empty() || !valid_timestamp(timestamp) || !signature_starts_with_v0(signature) {
        return false;
    }
    let Ok(seconds) = timestamp.parse::<f64>() else {
        return false;
    };
    if (now_ms as f64 / 1000.0 - seconds).abs() > SLACK_WINDOW_S {
        return false;
    }
    let Some(given) = hex_decode(&signature[3..]) else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let mut context = hmac::Context::with_key(&key);
    context.update(b"v0:");
    context.update(timestamp.as_bytes());
    context.update(b":");
    context.update(raw);
    let expected = context.sign();
    same_bytes(expected.as_ref(), &given)
}

fn linear_signature_valid(raw: &[u8], signature: &str, secret: &str) -> bool {
    if secret.is_empty() || !valid_hex64(signature) {
        return false;
    }
    let Some(given) = hex_decode(signature) else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let expected = hmac::sign(&key, raw);
    same_bytes(expected.as_ref(), &given)
}

fn same_bytes(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference = 0_u8;
    for (a, b) in left.iter().zip(right) {
        difference |= a ^ b;
    }
    difference == 0
}

fn valid_timestamp(value: &str) -> bool {
    !value.is_empty() && value.len() <= 12 && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn signature_starts_with_v0(signature: &str) -> bool {
    signature.len() == 67
        && signature.as_bytes()[..3].eq_ignore_ascii_case(b"v0=")
        && signature.as_bytes()[3..]
            .iter()
            .all(|byte| byte.is_ascii_hexdigit())
}

fn valid_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    let (pairs, rest) = text.as_bytes().as_chunks::<2>();
    if !rest.is_empty() {
        return None;
    }
    pairs
        .iter()
        .map(|[high, low]| Some((hex(*high)? << 4) | hex(*low)?))
        .collect()
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn header_text(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned()
}

/// Whether `express.raw` hands over these exact bytes: it inflates an encoded
/// body and skips one whose Content-Type it cannot parse.
fn read_as_sent(headers: &HeaderMap, body: &[u8]) -> bool {
    let typed = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains('/'));
    !headers.contains_key(CONTENT_ENCODING) && (typed || body.is_empty())
}

/// `String.prototype.trim`: JavaScript also trims the byte order mark.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
}

/// Node's `type-is` `hasBody`: a transfer encoding, or any Content-Length.
fn has_body(headers: &HeaderMap, body: &[u8]) -> bool {
    if !body.is_empty() || headers.contains_key(TRANSFER_ENCODING) {
        return true;
    }
    headers
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.trim().parse::<f64>().is_ok())
}

fn is_form(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|media| {
            media
                .trim()
                .eq_ignore_ascii_case("application/x-www-form-urlencoded")
        })
}

fn form_values(raw: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let raw = raw.strip_prefix('?').unwrap_or(raw);
    for pair in raw.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = match pair.split_once('=') {
            Some((key, value)) => (form_decode(key), form_decode(value)),
            None => (form_decode(pair), String::new()),
        };
        match out.iter_mut().find(|(known, _)| *known == key) {
            Some((_, slot)) => *slot = value,
            None => out.push((key, value)),
        }
    }
    out
}

fn form_get<'a>(form: &'a [(String, String)], key: &str) -> Option<&'a str> {
    form.iter()
        .find(|(known, _)| known == key)
        .map(|(_, value)| value.as_str())
}

fn form_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'+' => {
                out.push(b' ');
                at += 1;
            }
            b'%' if at + 2 < bytes.len() => {
                if let (Some(high), Some(low)) = (hex(bytes[at + 1]), hex(bytes[at + 2])) {
                    out.push((high << 4) | low);
                    at += 3;
                } else {
                    out.push(bytes[at]);
                    at += 1;
                }
            }
            byte => {
                out.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

struct Command {
    text: String,
    team_id: String,
    channel_id: String,
    user_id: String,
    trigger_id: String,
    response_url: Option<String>,
}

fn slack_command(form: &[(String, String)]) -> Option<Command> {
    form_get(form, "command").filter(|value| !value.is_empty())?;
    let text = match form_get(form, "text") {
        None => String::new(),
        Some(text) if utf16_len(text) <= 100_000 => text.to_owned(),
        Some(_) => return None,
    };
    let required = |key: &str| {
        form_get(form, key)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let response_url = match form_get(form, "response_url") {
        None => None,
        Some(url) if utf16_len(url) <= 2000 && valid_url(url) => Some(url.to_owned()),
        Some(_) => return None,
    };
    Some(Command {
        text,
        team_id: required("team_id")?,
        channel_id: required("channel_id")?,
        user_id: required("user_id")?,
        trigger_id: required("trigger_id")?,
        response_url,
    })
}

enum SlackEvent {
    Challenge(String),
    Ignore,
    Uninstall {
        team_id: String,
    },
    Mention {
        id: String,
        team_id: String,
        channel_id: String,
        thread_ts: String,
        requester_id: String,
        text: String,
    },
}

fn slack_event(value: &Value) -> Option<SlackEvent> {
    let root = value.as_object()?;
    match root.get("type")?.as_str()? {
        "url_verification" => {
            let challenge = root.get("challenge")?.as_str()?;
            let len = utf16_len(challenge);
            (1..=1000)
                .contains(&len)
                .then(|| SlackEvent::Challenge(challenge.to_owned()))
        }
        "event_callback" => {
            let team_id = required_text(root, "team_id", 1)?;
            let event_id = required_text(root, "event_id", 1)?;
            let event = root.get("event")?.as_object()?;
            match event.get("type")?.as_str()? {
                "app_uninstalled" | "tokens_revoked" => Some(SlackEvent::Uninstall { team_id }),
                "app_mention" => {
                    let channel = required_text(event, "channel", 1)?;
                    let ts = required_text(event, "ts", 1)?;
                    let text = match event.get("text") {
                        None => String::new(),
                        Some(Value::String(text)) if utf16_len(text) <= 100_000 => text.clone(),
                        Some(_) => return None,
                    };
                    let user = optional_text(event, "user", 1)?;
                    let bot_id = optional_text(event, "bot_id", 0)?;
                    let subtype = optional_text(event, "subtype", 0)?;
                    let thread_ts = optional_text(event, "thread_ts", 1)?;
                    if let Some(user) = user {
                        let bot_silent = bot_id.as_deref().is_none_or(str::is_empty);
                        let subtype_silent = subtype.as_deref().is_none_or(str::is_empty);
                        if bot_silent && subtype_silent {
                            return Some(SlackEvent::Mention {
                                id: event_id,
                                team_id,
                                channel_id: channel,
                                thread_ts: thread_ts.unwrap_or(ts),
                                requester_id: user,
                                text,
                            });
                        }
                    }
                    Some(SlackEvent::Ignore)
                }
                _ => None,
            }
        }
        _ => None,
    }
}

fn required_text(map: &Map<String, Value>, key: &str, min: usize) -> Option<String> {
    match map.get(key)? {
        Value::String(text) if utf16_len(text) >= min => Some(text.clone()),
        _ => None,
    }
}

/// `None` when the field is present with the wrong type or is too short;
/// `Some(None)` when it is absent.
fn optional_text(map: &Map<String, Value>, key: &str, min: usize) -> Option<Option<String>> {
    match map.get(key) {
        None => Some(None),
        Some(Value::String(text)) if utf16_len(text) >= min => Some(Some(text.clone())),
        Some(_) => None,
    }
}

fn plain_string(map: &Map<String, Value>, key: &str) -> bool {
    matches!(map.get(key), Some(Value::String(_)))
}

fn nullish_string(map: &Map<String, Value>, key: &str, max: Option<usize>) -> bool {
    match map.get(key) {
        None | Some(Value::Null) => true,
        Some(Value::String(text)) => max.is_none_or(|max| utf16_len(text) <= max),
        Some(_) => false,
    }
}

struct Envelope {
    kind: String,
    action: String,
    timestamp: f64,
    oauth_client_id: Option<String>,
    organization_id: Option<String>,
}

fn linear_envelope(value: &Value) -> Option<Envelope> {
    let root = value.as_object()?;
    let kind = root.get("type")?.as_str()?.to_owned();
    let action = root.get("action")?.as_str()?.to_owned();
    let timestamp = match root.get("webhookTimestamp")? {
        Value::Number(number) => number.as_f64()?,
        _ => return None,
    };
    if !timestamp.is_finite() {
        return None;
    }
    let string_field = |key: &str| -> Option<Option<String>> {
        match root.get(key) {
            None => Some(None),
            Some(Value::String(text)) => Some(Some(text.clone())),
            Some(_) => None,
        }
    };
    Some(Envelope {
        kind,
        action,
        timestamp,
        oauth_client_id: string_field("oauthClientId")?,
        organization_id: string_field("organizationId")?,
    })
}

fn valid_linear_session(value: &Value) -> bool {
    let Some(root) = value.as_object() else {
        return false;
    };
    if root.get("type").and_then(Value::as_str) != Some("AgentSessionEvent") {
        return false;
    }
    if !matches!(root.get("action"), Some(Value::String(_))) {
        return false;
    }
    if !string_at_least(root, "organizationId", 1)
        || !string_at_least(root, "oauthClientId", 1)
        || !string_at_least(root, "appUserId", 1)
    {
        return false;
    }
    let Some(timestamp) = root.get("webhookTimestamp").and_then(Value::as_f64) else {
        return false;
    };
    if !timestamp.is_finite() || !nullish_string(root, "promptContext", Some(100_000)) {
        return false;
    }
    let Some(Value::Object(session)) = root.get("agentSession") else {
        return false;
    };
    if !string_at_least(session, "id", 1)
        || !plain_string(session, "appUserId")
        || !plain_string(session, "organizationId")
        || !nullish_string(session, "issueId", None)
    {
        return false;
    }
    match session.get("issue") {
        None | Some(Value::Null) => {}
        Some(Value::Object(issue)) => {
            if !plain_string(issue, "id")
                || !plain_string(issue, "identifier")
                || !plain_string(issue, "title")
                || !nullish_string(issue, "description", None)
            {
                return false;
            }
        }
        Some(_) => return false,
    }
    match root.get("agentActivity") {
        None | Some(Value::Null) => {}
        Some(Value::Object(activity)) => {
            if !plain_string(activity, "id")
                || !plain_string(activity, "agentSessionId")
                || !nullish_string(activity, "signal", None)
            {
                return false;
            }
            let Some(Value::Object(content)) = activity.get("content") else {
                return false;
            };
            if !matches!(content.get("body"), None | Some(Value::String(_))) {
                return false;
            }
        }
        Some(_) => return false,
    }
    true
}

fn string_at_least(map: &Map<String, Value>, key: &str, min: usize) -> bool {
    matches!(map.get(key), Some(Value::String(text)) if utf16_len(text) >= min)
}

/// `new URL(value)` as Zod's `.url()` checks it, for the shapes Slack puts in
/// `response_url`.
fn valid_url(input: &str) -> bool {
    let trimmed = input.trim_matches(|ch: char| ch <= ' ');
    if trimmed.is_empty() {
        return false;
    }
    let cleaned: String = trimmed
        .chars()
        .filter(|ch| !matches!(ch, '\t' | '\n' | '\r'))
        .collect();
    let Some((scheme, rest)) = cleaned.split_once(':') else {
        return false;
    };
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphabetic()
        || !chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
    {
        return false;
    }
    let lower = scheme.to_ascii_lowercase();
    if !matches!(lower.as_str(), "http" | "https" | "ws" | "wss" | "ftp") {
        return true;
    }
    let after = rest.trim_start_matches('/');
    let authority = after.split(['/', '?', '#']).next().unwrap_or_default();
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host_port)| host_port);
    let (host, port) = if let Some(rest) = host_port.strip_prefix('[') {
        let Some((inside, tail)) = rest.split_once(']') else {
            return false;
        };
        let port = match tail {
            "" => "",
            tail => match tail.strip_prefix(':') {
                Some(port) => port,
                None => return false,
            },
        };
        if inside.is_empty() {
            return false;
        }
        (inside, port)
    } else {
        if host_port.contains(['[', ']']) {
            return false;
        }
        match host_port.rsplit_once(':') {
            Some((host, port)) => (host, port),
            None => (host_port, ""),
        }
    };
    let valid_port = port.is_empty()
        || (port.bytes().all(|byte| byte.is_ascii_digit()) && port.parse::<u16>().is_ok());
    !host.is_empty()
        && valid_port
        && !host.chars().any(|ch| {
            ch.is_whitespace()
                || ch.is_control()
                || matches!(ch, '\\' | '<' | '>' | '"' | '`' | '{' | '}' | '|' | '^')
        })
}

fn json_response(status: StatusCode, value: &Value, slack: bool) -> Response {
    let Ok(text) = serde_json::to_string(value) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let bytes = axum::body::Bytes::from(text);
    let etag = express_etag(&bytes);
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    if let Ok(tag) = HeaderValue::from_str(&etag) {
        headers.insert(ETAG, tag);
    }
    if slack {
        headers.insert(NO_RETRY, HeaderValue::from_static("1"));
    }
    response
}

fn said(status: StatusCode, message: &str, slack: bool) -> Response {
    json_response(status, &json!({ "error": message }), slack)
}

fn empty_ok() -> Response {
    let mut response = Response::new(Body::empty());
    response
        .headers_mut()
        .insert(NO_RETRY, HeaderValue::from_static("1"));
    response
}

fn text_response(text: &str) -> Response {
    let bytes = axum::body::Bytes::from(text.to_owned());
    let etag = express_etag(&bytes);
    let mut response = Response::new(Body::from(bytes));
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(NO_RETRY, HeaderValue::from_static("1"));
    if let Ok(tag) = HeaderValue::from_str(&etag) {
        headers.insert(ETAG, tag);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    type Failure = Box<dyn std::error::Error + Send + Sync>;

    fn uri(path: &'static str) -> Uri {
        Uri::from_static(path)
    }

    #[test]
    fn matches_only_the_two_webhook_routes() -> Result<(), Failure> {
        assert!(matches!(
            asked(&Method::POST, &uri("/webhooks/slack")),
            Some(Provider::Slack)
        ));
        assert!(matches!(
            asked(&Method::POST, &uri("/Webhooks/Linear/")),
            Some(Provider::Linear)
        ));
        assert!(asked(&Method::POST, &uri("/webhooks/slack/events")).is_none());
        assert!(asked(&Method::GET, &uri("/webhooks/slack")).is_none());
        assert!(asked(&Method::POST, &uri("/api/integrations")).is_none());
        Ok(())
    }

    #[test]
    fn verifies_the_slack_v0_signature_and_window() -> Result<(), Failure> {
        let raw = b"{\"type\":\"url_verification\",\"challenge\":\"x\"}";
        let timestamp = "1767200000";
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"signing-secret");
        let mut context = hmac::Context::with_key(&key);
        context.update(b"v0:");
        context.update(timestamp.as_bytes());
        context.update(b":");
        context.update(raw);
        let tag = context.sign();
        let signature = format!("v0={}", encode_hex(tag.as_ref()));
        let now = 1_767_200_000_000;
        assert!(slack_signature_valid(
            raw,
            timestamp,
            &signature,
            "signing-secret",
            now
        ));
        assert!(!slack_signature_valid(
            raw,
            timestamp,
            &signature,
            "other-secret",
            now
        ));
        assert!(!slack_signature_valid(
            raw,
            timestamp,
            &signature,
            "signing-secret",
            now + 301_000
        ));
        assert!(!slack_signature_valid(
            raw,
            "bad",
            &signature,
            "signing-secret",
            now
        ));
        Ok(())
    }

    fn encode_hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    #[test]
    fn validates_slack_events_and_commands() -> Result<(), Failure> {
        let challenge = json!({"type":"url_verification","challenge":"abc"});
        assert!(matches!(
            slack_event(&challenge),
            Some(SlackEvent::Challenge(_))
        ));
        let empty = json!({"type":"url_verification","challenge":""});
        assert!(slack_event(&empty).is_none());
        let mention = json!({
            "type":"event_callback","team_id":"T","event_id":"E",
            "event":{"type":"app_mention","user":"U","channel":"C","ts":"1","text":"hi"}
        });
        assert!(matches!(
            slack_event(&mention),
            Some(SlackEvent::Mention { .. })
        ));
        let mut with_null = mention.clone();
        with_null["event"]["user"] = Value::Null;
        assert!(slack_event(&with_null).is_none());
        let bot = json!({
            "type":"event_callback","team_id":"T","event_id":"E",
            "event":{"type":"app_mention","user":"U","bot_id":"B","channel":"C","ts":"1"}
        });
        assert!(matches!(slack_event(&bot), Some(SlackEvent::Ignore)));
        let unknown = json!({"type":"event_callback","team_id":"T","event_id":"E","event":{"type":"message"}});
        assert!(slack_event(&unknown).is_none());

        let form = form_values(
            "command=%2Fdoop&text=design+a+page&team_id=T&channel_id=C&user_id=U&trigger_id=1&response_url=https%3A%2F%2Fhooks.slack.com%2Fx",
        );
        let command = slack_command(&form).ok_or("valid command")?;
        assert_eq!(command.text, "design a page");
        assert_eq!(command.trigger_id, "1");
        assert!(command.response_url.is_some());
        let bad = form_values(
            "command=%2Fdoop&text=x&team_id=T&channel_id=C&user_id=U&trigger_id=1&response_url=not+a+url",
        );
        assert!(slack_command(&bad).is_none());
        let missing = form_values("command=%2Fdoop&team_id=T");
        assert!(slack_command(&missing).is_none());
        Ok(())
    }

    #[test]
    fn validates_linear_envelopes_and_agent_sessions() -> Result<(), Failure> {
        let envelope = json!({"type":"OAuthApp","action":"revoked","webhookTimestamp":1.0,"oauthClientId":"c","organizationId":"o"});
        let parsed = linear_envelope(&envelope).ok_or("envelope")?;
        assert_eq!(parsed.organization_id.as_deref(), Some("o"));
        let null_field = json!({"type":"OAuthApp","action":"revoked","webhookTimestamp":1.0,"oauthClientId":null});
        assert!(linear_envelope(&null_field).is_none());
        let string_time = json!({"type":"X","action":"a","webhookTimestamp":"1"});
        assert!(linear_envelope(&string_time).is_none());

        let event = json!({
            "type":"AgentSessionEvent","action":"created","organizationId":"o","oauthClientId":"c",
            "appUserId":"u","webhookTimestamp":1.0,"promptContext":"brief",
            "agentSession":{"id":"s","appUserId":"u","organizationId":"o","issue":{"id":"i","identifier":"ENG-1","title":"T"}},
            "agentActivity":{"id":"a","agentSessionId":"s","content":{"body":"b","extra":1}}
        });
        assert!(valid_linear_session(&event));
        let mut missing = event.clone();
        missing["agentSession"]["id"] = json!("");
        assert!(!valid_linear_session(&missing));
        let mut bad_activity = event.clone();
        bad_activity["agentActivity"]["content"] = Value::Null;
        assert!(!valid_linear_session(&bad_activity));
        let mut null_issue = event.clone();
        null_issue["agentSession"]["issue"] = Value::Null;
        assert!(valid_linear_session(&null_issue));
        Ok(())
    }

    #[test]
    fn reads_urls_as_zod_does() -> Result<(), Failure> {
        assert!(valid_url("https://hooks.slack.com/x"));
        assert!(valid_url("ftp://x"));
        assert!(valid_url("mailto:a@b.c"));
        assert!(valid_url("x:y"));
        assert!(!valid_url("not a url"));
        assert!(!valid_url("http://"));
        assert!(!valid_url("//x"));
        Ok(())
    }
}
