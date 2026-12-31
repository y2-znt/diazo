//! Connections with other services, read from Rust (ADR 0017):
//! `GET /api/integrations`, `POST /api/integrations/meta/start`, the desktop
//! OAuth relay on `GET /api/integrations/<provider>/callback`,
//! `GET /api/github/app` and the list on `GET /api/webhooks`. Node keeps every
//! other route and every table; a malformed body or a doubt goes back to Node.

use std::{error::Error, sync::Arc};

use axum::{
    body::Body,
    http::{
        HeaderMap, HeaderValue, Method, StatusCode, Uri,
        header::{ACCEPT, CACHE_CONTROL, CONTENT_TYPE, LOCATION, VARY},
    },
    response::Response,
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use ring::hmac;
use serde_json::{Map, Value, json};
use tokio_postgres::Row;

use crate::{
    database::{Database, reasons},
    express_route,
    json::Json,
    preferences::fail,
    session::{Sessions, now_ms},
};

type Failure = Box<dyn Error + Send + Sync>;

const INTEGRATION: &str = include_str!("../queries/connection_integration_get.sql");
const LINEAR_INSTALL: &str = include_str!("../queries/connection_linear_install.sql");
const SLACK_INSTALL: &str = include_str!("../queries/connection_slack_install.sql");
const WEBHOOKS: &str = include_str!("../queries/connection_webhooks_list.sql");

const DESKTOP_PREFIX: &str = "desktop~";
const DESKTOP_CONNECT_PATH: &str = "/desktop/connect";
const META_STATE_TTL_MS: i64 = 15 * 60_000;
const META_DIALOG: &str = "https://www.facebook.com/v21.0/dialog/oauth";

/// `shared/webhooks.ts` WEBHOOK_EVENTS, as Node's `normalizeEvents` keeps them.
const WEBHOOK_EVENTS: [&str; 8] = [
    "comment.created",
    "comment.replied",
    "comment.resolved",
    "frame.created",
    "frame.updated",
    "review.sent",
    "task.completed",
    "task.failed",
];

const OAUTH_PROVIDERS: [&str; 3] = ["meta", "linear", "slack"];

pub struct Config {
    /// `BETTER_AUTH_SECRET`: signs the Meta OAuth state.
    pub secret: String,
    /// `BETTER_AUTH_URL`: the public origin of the callback.
    pub origin: String,
    pub meta_app_id: Option<String>,
    pub meta_app_secret: Option<String>,
    pub linear_configured: bool,
    pub slack_configured: bool,
    pub github_app_enabled: bool,
    pub github_app_slug: String,
}

pub struct Connections {
    database: Arc<Database>,
    sessions: Sessions,
    config: Config,
}

/// What is asked for, on a path this server may answer.
#[derive(Debug, PartialEq, Eq)]
pub enum Asked {
    Status,
    MetaStart,
    GithubApp,
    Webhooks,
}

/// What is asked for, when it is written as the app writes it.
pub fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    let parts = express_route::segments(uri)?;
    let literal = express_route::literal;
    match (method, parts.as_slice()) {
        (&Method::GET, [api, integrations])
            if literal(api, "api") && literal(integrations, "integrations") =>
        {
            Some(Asked::Status)
        }
        (&Method::POST, [api, integrations, meta, start])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(meta, "meta")
                && literal(start, "start") =>
        {
            Some(Asked::MetaStart)
        }
        (&Method::GET, [api, github, app])
            if literal(api, "api") && literal(github, "github") && literal(app, "app") =>
        {
            Some(Asked::GithubApp)
        }
        (&Method::GET, [api, webhooks]) if literal(api, "api") && literal(webhooks, "webhooks") => {
            Some(Asked::Webhooks)
        }
        _ => None,
    }
}

impl Connections {
    pub fn new(database: Arc<Database>, sessions: Sessions, config: Config) -> Self {
        Self {
            database,
            sessions,
            config,
        }
    }

    /// The user of a request this server may answer, or `None` when the
    /// request goes back to Node.
    pub async fn writer(&self, headers: &HeaderMap) -> Option<String> {
        self.sessions.writer(headers).await
    }

    /// The desktop app's OAuth redirect relay (`server/integrations.ts`,
    /// `relayDesktopCallback`): a provider callback whose state began in the
    /// desktop app goes back to the app untouched. Any other callback is
    /// Node's.
    pub fn relay(&self, method: &Method, uri: &Uri, headers: &HeaderMap) -> Option<Response> {
        if *method != Method::GET {
            return None;
        }
        let parts = express_route::segments(uri)?;
        let [api, integrations, provider, callback] = parts.as_slice() else {
            return None;
        };
        if !(express_route::literal(api, "api")
            && express_route::literal(integrations, "integrations")
            && express_route::literal(callback, "callback"))
        {
            return None;
        }
        let provider = express_route::param(provider)?;
        if !OAUTH_PROVIDERS.contains(&provider.as_str()) {
            return None;
        }
        let mut query = callback_query(uri.query().unwrap_or(""));
        if !query
            .iter()
            .any(|(key, value)| key == "state" && value.starts_with(DESKTOP_PREFIX))
        {
            return None;
        }
        match query.iter_mut().find(|(key, _)| key == "provider") {
            Some(entry) => entry.1 = provider,
            None => query.push(("provider".to_owned(), provider)),
        }
        let encoded = query
            .iter()
            .map(|(key, value)| format!("{}={}", form_encode(key), form_encode(value)))
            .collect::<Vec<_>>()
            .join("&");
        let location = format!("{DESKTOP_CONNECT_PATH}?{encoded}");
        redirect(&location, headers)
    }

    /// Answers a request this server owns, or `None` to leave it to Node.
    pub async fn answer(
        &self,
        asked: Asked,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Option<Response> {
        match asked {
            Asked::Status => self.status(user, headers).await,
            Asked::MetaStart => self.meta_start(user, headers, body).await,
            Asked::GithubApp => self.github_app(headers).await,
            Asked::Webhooks => self.webhooks(user, headers).await,
        }
    }

    async fn rows(&self, query: &str, parameters: &[&str]) -> Option<Vec<Row>> {
        match self.database.owned_rows(query, parameters).await {
            Ok(rows) => Some(rows),
            Err(error) => {
                eprintln!("connections left to node: {}", reasons(&*error));
                None
            }
        }
    }

    async fn status(&self, user: &str, headers: &HeaderMap) -> Option<Response> {
        let meta = self.rows(INTEGRATION, &[user, "meta"]).await?;
        let linear = self.rows(INTEGRATION, &[user, "linear"]).await?;
        let linear_agent = self.rows(LINEAR_INSTALL, &[user]).await?;
        let slack = self.rows(SLACK_INSTALL, &[user]).await?;
        let status = self.status_of(
            meta.first(),
            linear.first(),
            linear_agent.first(),
            slack.first(),
        );
        let status = match status {
            Ok(status) => status,
            Err(_) => return None,
        };
        let json = Json::of(&status).await.ok()?;
        Some(json.answer(headers).await)
    }

    fn status_of(
        &self,
        meta: Option<&Row>,
        linear: Option<&Row>,
        linear_agent: Option<&Row>,
        slack: Option<&Row>,
    ) -> Result<Value, Failure> {
        let mut root = Map::new();
        root.insert("meta".into(), self.meta_status(meta)?);
        root.insert(
            "linear".into(),
            linear_status(self.config.linear_configured, linear, linear_agent)?,
        );
        root.insert(
            "slack".into(),
            slack_status(self.config.slack_configured, slack)?,
        );
        Ok(Value::Object(root))
    }

    fn meta_enabled(&self) -> bool {
        self.config.meta_app_id.is_some() && self.config.meta_app_secret.is_some()
    }

    fn meta_status(&self, row: Option<&Row>) -> Result<Value, Failure> {
        let mut meta = Map::new();
        meta.insert("enabled".into(), json!(self.meta_enabled()));
        match row {
            None => {
                meta.insert("connected".into(), json!(false));
            }
            Some(row) => {
                meta.insert("connected".into(), json!(true));
                let name: Option<String> = row.try_get("account_name")?;
                if let Some(name) = name {
                    meta.insert("accountName".into(), json!(name));
                }
                let accounts: String = row.try_get("accounts")?;
                meta.insert("accounts".into(), serde_json::from_str(&accounts)?);
                let connected_at: i64 = row.try_get("connected_at")?;
                meta.insert("connectedAt".into(), json!(connected_at));
                let expires_at: Option<i64> = row.try_get("expires_at")?;
                meta.insert("expiresAt".into(), json!(expires_at));
            }
        }
        Ok(Value::Object(meta))
    }

    async fn meta_start(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Option<Response> {
        let desktop = wants_desktop(headers, body)?;
        let (Some(app_id), Some(_)) = (&self.config.meta_app_id, &self.config.meta_app_secret)
        else {
            return Some(
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "the Meta app is not configured on this server",
                )
                .await,
            );
        };
        // Node throws on an id with a dot: leave that answer to it.
        if user.contains('.') {
            return None;
        }
        let state = meta_state(user, &self.config.secret, now_ms());
        let redirect_uri = format!("{}/api/integrations/meta/callback", self.config.origin);
        let url = format!(
            "{META_DIALOG}?{}",
            form_pairs([
                ("client_id", app_id.as_str()),
                ("redirect_uri", redirect_uri.as_str()),
                ("state", state.as_str()),
                ("scope", "ads_read"),
                ("response_type", "code"),
            ])
        );
        let url = if desktop { mark_desktop(&url)? } else { url };
        let json = Json::of(&json!({ "url": url })).await.ok()?;
        Some(json.changed_status(headers, StatusCode::OK).await)
    }

    async fn github_app(&self, headers: &HeaderMap) -> Option<Response> {
        let value = json!({
            "enabled": self.config.github_app_enabled,
            "slug": self.config.github_app_slug,
        });
        let json = Json::of(&value).await.ok()?;
        Some(json.answer(headers).await)
    }

    async fn webhooks(&self, user: &str, headers: &HeaderMap) -> Option<Response> {
        let rows = self.rows(WEBHOOKS, &[user]).await?;
        let mut items = Vec::with_capacity(rows.len());
        let mut last_created = None;
        for row in &rows {
            let item = webhook_value(row).ok()?;
            let created_at = item.get("createdAt")?.as_i64()?;
            // Node keeps the order of its hydrated map when times are tied.
            if last_created == Some(created_at) {
                return None;
            }
            last_created = Some(created_at);
            items.push(item);
        }
        let json = Json::of(&items).await.ok()?;
        Some(json.answer(headers).await)
    }
}

fn linear_status(
    configured: bool,
    personal_row: Option<&Row>,
    agent_row: Option<&Row>,
) -> Result<Value, Failure> {
    let mut linear = Map::new();
    let personal = personal_row.is_some();
    match personal_row {
        Some(row) => {
            linear.insert("connected".into(), json!(true));
            let name: Option<String> = row.try_get("account_name")?;
            linear.insert("accountName".into(), json!(name));
            let at: i64 = row.try_get("connected_at")?;
            linear.insert("connectedAt".into(), json!(at));
        }
        None => {
            linear.insert("connected".into(), json!(false));
        }
    }
    let mut agent = Map::new();
    match agent_row {
        Some(row) => {
            let name: String = row.try_get("name")?;
            let at: i64 = row.try_get("connected_at")?;
            agent.insert("connected".into(), json!(true));
            agent.insert("workspaceName".into(), json!(name));
            agent.insert("connectedAt".into(), json!(at));
        }
        None => {
            agent.insert("connected".into(), json!(false));
        }
    }
    let connected = personal || agent_row.is_some();
    linear.insert("connected".into(), json!(connected));
    linear.insert("personalConnected".into(), json!(personal));
    linear.insert("agentConfigured".into(), json!(configured));
    linear.insert("agent".into(), Value::Object(agent));
    Ok(Value::Object(linear))
}

fn slack_status(configured: bool, install_row: Option<&Row>) -> Result<Value, Failure> {
    let mut slack = Map::new();
    slack.insert("connected".into(), json!(install_row.is_some()));
    slack.insert("agentConfigured".into(), json!(configured));
    if let Some(row) = install_row {
        let name: String = row.try_get("name")?;
        let at: i64 = row.try_get("connected_at")?;
        slack.insert("workspaceName".into(), json!(name));
        slack.insert("connectedAt".into(), json!(at));
    }
    Ok(Value::Object(slack))
}

fn webhook_value(row: &Row) -> Result<Value, Failure> {
    let id: String = row.try_get("id")?;
    let url: String = row.try_get("url")?;
    let events: String = row.try_get("events")?;
    let enabled: bool = row.try_get("enabled")?;
    let created_at: i64 = row.try_get("created_at")?;
    let last_status: Option<i32> = row.try_get("last_status")?;
    let last_at: Option<i64> = row.try_get("last_at")?;
    let last_error: Option<String> = row.try_get("last_error")?;
    let failures: i32 = row.try_get("failures")?;
    let canvas_id: Option<String> = row.try_get("canvas_id")?;
    let created_by_agent: Option<String> = row.try_get("created_by_agent")?;
    let canvas_name: Option<String> = row.try_get("canvas_name")?;
    let mut item = Map::new();
    item.insert("id".into(), json!(id));
    item.insert("url".into(), json!(url));
    item.insert("events".into(), json!(normalize_events(&events)));
    item.insert("enabled".into(), json!(enabled));
    item.insert("createdAt".into(), json!(created_at));
    item.insert("lastStatus".into(), json!(last_status));
    item.insert("lastAt".into(), json!(last_at));
    item.insert("lastError".into(), json!(last_error));
    item.insert("failures".into(), json!(failures));
    item.insert("canvasId".into(), json!(canvas_id));
    item.insert("createdByAgent".into(), json!(created_by_agent));
    item.insert("canvasName".into(), json!(canvas_name));
    Ok(Value::Object(item))
}

fn normalize_events(text: &str) -> Vec<String> {
    let Ok(Value::Array(list)) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    for item in list {
        let Some(name) = item.as_str() else { continue };
        if WEBHOOK_EVENTS.contains(&name) && !events.iter().any(|known| known == name) {
            events.push(name.to_owned());
        }
    }
    events
}

/// `meta.signState`: `meta-state.<user>.<expiry>.<signature>`, HMAC-SHA256
/// base64url without padding over the first three parts.
fn meta_state(user: &str, secret: &str, now: i64) -> String {
    let payload = format!("meta-state.{user}.{}", now + META_STATE_TTL_MS);
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let tag = hmac::sign(&key, payload.as_bytes());
    format!("{payload}.{}", URL_SAFE_NO_PAD.encode(tag.as_ref()))
}

/// `req.body?.desktop === true` after `express.json()`: `None` when Node's
/// parser would refuse the body itself, so that Node gives its own answer.
fn wants_desktop(headers: &HeaderMap, body: &[u8]) -> Option<bool> {
    if !is_json_body(headers) || body.is_empty() {
        return Some(false);
    }
    let first = body.iter().find(|byte| !byte.is_ascii_whitespace())?;
    if *first != b'{' && *first != b'[' {
        return None;
    }
    let value: Value = serde_json::from_slice(body).ok()?;
    Some(value.get("desktop") == Some(&Value::Bool(true)))
}

fn is_json_body(headers: &HeaderMap) -> bool {
    let Some(value) = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let media = value
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    media == "application/json" || (media.starts_with("application/") && media.ends_with("+json"))
}

/// `markDesktopState`: only the state parameter gains the prefix.
fn mark_desktop(url: &str) -> Option<String> {
    let bytes = url.as_bytes();
    for at in 0..bytes.len() {
        if (bytes[at] == b'?' || bytes[at] == b'&') && url[at + 1..].starts_with("state=") {
            let after = at + 1 + "state=".len();
            return Some(format!(
                "{}{DESKTOP_PREFIX}{}",
                &url[..after],
                &url[after..]
            ));
        }
    }
    None
}

/// `application/x-www-form-urlencoded` as `URLSearchParams` writes it.
fn form_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                out.push(char::from(*byte))
            }
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

fn form_pairs<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    pairs
        .into_iter()
        .map(|(key, value)| format!("{}={}", form_encode(key), form_encode(value)))
        .collect::<Vec<_>>()
        .join("&")
}

/// `qs` as Express reads it, for the callback query: a repeated or nested
/// parameter is not a string, so `callbackQuery` drops it.
fn callback_query(raw: &str) -> Vec<(String, String)> {
    let mut seen: Vec<(String, Option<String>)> = Vec::new();
    for pair in raw.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = match pair.split_once('=') {
            Some((key, value)) => (form_decode(key), form_decode(value)),
            None => (form_decode(pair), String::new()),
        };
        let nested = key.contains('[') || key.contains(']');
        match seen.iter_mut().find(|(known, _)| *known == key) {
            Some((_, slot)) => *slot = None,
            None if nested => seen.push((key, None)),
            None => seen.push((key, Some(value))),
        }
    }
    seen.into_iter()
        .filter_map(|(key, value)| value.map(|value| (key, value)))
        .collect()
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

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

enum Accepted {
    Text,
    Html,
    None,
}

fn redirect(location: &str, headers: &HeaderMap) -> Option<Response> {
    let location_header = HeaderValue::from_str(location).ok()?;
    let (body, kind) = match accepted(headers) {
        Accepted::Text => (
            format!("Found. Redirecting to {location}"),
            Some("text/plain; charset=utf-8"),
        ),
        Accepted::Html => (
            format!("<p>Found. Redirecting to {}</p>", escape_html(location)),
            Some("text/html; charset=utf-8"),
        ),
        Accepted::None => (String::new(), None),
    };
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = StatusCode::FOUND;
    let headers = response.headers_mut();
    headers.insert(LOCATION, location_header);
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(VARY, HeaderValue::from_static("Accept"));
    if let Some(kind) = kind {
        headers.insert(CONTENT_TYPE, HeaderValue::from_static(kind));
    }
    Some(response)
}

/// `res.format({ text, html })` on a redirect: what `req.accepts(['text',
/// 'html'])` picks from the request's `Accept` header.
fn accepted(headers: &HeaderMap) -> Accepted {
    let mut raw = Vec::new();
    for value in headers.get_all(ACCEPT).iter() {
        if let Ok(text) = value.to_str() {
            raw.push(text);
        }
    }
    let joined = raw.join(", ");
    if joined.trim().is_empty() {
        return Accepted::Text;
    }
    let ranges = parse_accept(&joined);
    let (text_specificity, text_q) = quality_of(&ranges, "text", "plain");
    let (html_specificity, html_q) = quality_of(&ranges, "text", "html");
    if text_q <= 0.0 && html_q <= 0.0 {
        Accepted::None
    } else if html_q > text_q || (html_q == text_q && html_specificity > text_specificity) {
        Accepted::Html
    } else {
        Accepted::Text
    }
}

struct Range {
    kind: String,
    subtype: String,
    q: f32,
    order: usize,
}

fn parse_accept(value: &str) -> Vec<Range> {
    let mut ranges = Vec::new();
    for (order, part) in value.split(',').enumerate() {
        let mut pieces = part.split(';');
        let media = pieces
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let Some((kind, subtype)) = media.split_once('/') else {
            continue;
        };
        let mut q = 1.0_f32;
        for parameter in pieces {
            let parameter = parameter.trim().to_ascii_lowercase();
            if let Some(raw) = parameter.strip_prefix("q=")
                && let Ok(value) = raw.trim().parse::<f32>()
            {
                q = value;
            }
        }
        ranges.push(Range {
            kind: kind.trim().to_owned(),
            subtype: subtype.trim().to_owned(),
            q,
            order,
        });
    }
    ranges
}

/// Most specific matching range decides; none is a quality of zero.
fn quality_of(ranges: &[Range], kind: &str, subtype: &str) -> (i32, f32) {
    let mut best: Option<(i32, usize, f32)> = None;
    for range in ranges {
        let type_matches = range.kind == "*" || range.kind == kind;
        let subtype_matches = range.subtype == "*" || range.subtype == subtype;
        if !(type_matches && subtype_matches) {
            continue;
        }
        let specificity = match (range.kind == "*", range.subtype == "*") {
            (true, true) => 0,
            (false, true) => 1,
            _ => 2,
        };
        let replace = match best {
            None => true,
            Some((known, order, _)) => {
                specificity > known || (specificity == known && range.order < order)
            }
        };
        if replace {
            best = Some((specificity, range.order, range.q));
        }
    }
    match best {
        Some((specificity, _, q)) => (specificity, q),
        None => (-1, 0.0),
    }
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            other => out.push(other),
        }
    }
    out
}

/// `githubApp.privateKey()`: raw or base64-encoded PEM, looked for a BEGIN line.
pub fn private_key_present(raw: &str) -> bool {
    if raw.contains("BEGIN") {
        return true;
    }
    let compact: String = raw.chars().filter(|ch| !ch.is_whitespace()).collect();
    let decoded = STANDARD
        .decode(&compact)
        .or_else(|_| STANDARD_NO_PAD.decode(compact.trim_end_matches('=')))
        .unwrap_or_default();
    String::from_utf8_lossy(&decoded).contains("BEGIN")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uri(path: &'static str) -> Uri {
        Uri::from_static(path)
    }

    #[test]
    fn matches_only_the_routes_of_this_slice() -> Result<(), Failure> {
        assert_eq!(
            asked(&Method::GET, &uri("/api/integrations")),
            Some(Asked::Status)
        );
        assert_eq!(
            asked(&Method::GET, &uri("/API/Integrations/")),
            Some(Asked::Status)
        );
        assert_eq!(
            asked(&Method::POST, &uri("/api/integrations/meta/start")),
            Some(Asked::MetaStart)
        );
        assert_eq!(
            asked(&Method::GET, &uri("/api/github/app")),
            Some(Asked::GithubApp)
        );
        assert_eq!(
            asked(&Method::GET, &uri("/api/webhooks")),
            Some(Asked::Webhooks)
        );
        assert_eq!(asked(&Method::POST, &uri("/api/integrations")), None);
        assert_eq!(
            asked(&Method::GET, &uri("/api/integrations/meta/start")),
            None
        );
        assert_eq!(asked(&Method::POST, &uri("/api/webhooks")), None);
        assert_eq!(
            asked(&Method::GET, &uri("/api/integrations/linear/token")),
            None
        );
        Ok(())
    }

    #[test]
    fn signs_the_meta_state_as_node_does() -> Result<(), Failure> {
        let state = meta_state("user-1", "secret", 1_700_000_000_000);
        let parts: Vec<&str> = state.split('.').collect();
        assert_eq!(parts.len(), 4);
        assert_eq!(parts[0], "meta-state");
        assert_eq!(parts[1], "user-1");
        assert_eq!(
            parts[2],
            (1_700_000_000_000_i64 + META_STATE_TTL_MS).to_string()
        );
        let payload = format!("{}.{}.{}", parts[0], parts[1], parts[2]);
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"secret");
        assert_eq!(
            parts[3],
            URL_SAFE_NO_PAD.encode(hmac::sign(&key, payload.as_bytes()).as_ref())
        );
        Ok(())
    }

    #[test]
    fn marks_only_the_state_parameter() -> Result<(), Failure> {
        let url = "https://example.test/oauth?client=a&state=meta-state.u.1.s&scope=b";
        let marked = mark_desktop(url).ok_or("no state")?;
        assert_eq!(
            marked,
            "https://example.test/oauth?client=a&state=desktop~meta-state.u.1.s&scope=b"
        );
        assert!(mark_desktop("https://example.test/oauth?client=a").is_none());
        Ok(())
    }

    #[test]
    fn encodes_form_values_like_url_search_params() -> Result<(), Failure> {
        assert_eq!(
            form_encode("d~x y+z/é!*()'"),
            "d%7Ex+y%2Bz%2F%C3%A9%21*%28%29%27"
        );
        assert_eq!(
            form_pairs([("state", "desktop~a&b"), ("code", "c d")]),
            "state=desktop%7Ea%26b&code=c+d"
        );
        Ok(())
    }

    #[test]
    fn keeps_only_string_query_values() -> Result<(), Failure> {
        let query = callback_query("state=desktop~a&code=c%20d&x=1&x=2&nested[a]=b");
        assert_eq!(
            query,
            vec![
                ("state".to_owned(), "desktop~a".to_owned()),
                ("code".to_owned(), "c d".to_owned()),
            ]
        );
        assert_eq!(
            callback_query("flag&empty="),
            vec![
                ("flag".to_owned(), String::new()),
                ("empty".to_owned(), String::new()),
            ]
        );
        Ok(())
    }

    #[test]
    fn picks_text_or_html_as_express_formats_a_redirect() -> Result<(), Failure> {
        let mut headers = HeaderMap::new();
        assert!(matches!(accepted(&headers), Accepted::Text));
        headers.insert(
            ACCEPT,
            HeaderValue::from_static(
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            ),
        );
        assert!(matches!(accepted(&headers), Accepted::Html));
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        assert!(matches!(accepted(&headers), Accepted::None));
        headers.insert(ACCEPT, HeaderValue::from_static("text/plain"));
        assert!(matches!(accepted(&headers), Accepted::Text));
        headers.insert(ACCEPT, HeaderValue::from_static("text/html;q=0, */*;q=1"));
        assert!(matches!(accepted(&headers), Accepted::Text));
        headers.insert(ACCEPT, HeaderValue::from_static("*/*"));
        assert!(matches!(accepted(&headers), Accepted::Text));
        Ok(())
    }

    #[test]
    fn sees_a_github_private_key_raw_or_base64() -> Result<(), Failure> {
        assert!(private_key_present("-----BEGIN PRIVATE KEY-----\nx\n"));
        let encoded = STANDARD.encode("-----BEGIN RSA PRIVATE KEY-----\ny\n");
        assert!(private_key_present(&encoded));
        assert!(!private_key_present("not a key"));
        Ok(())
    }

    #[test]
    fn reads_desktop_only_from_a_json_object() -> Result<(), Failure> {
        let mut headers = HeaderMap::new();
        assert_eq!(wants_desktop(&headers, b"not json"), Some(false));
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert_eq!(wants_desktop(&headers, b""), Some(false));
        assert_eq!(wants_desktop(&headers, b"{\"desktop\":true}"), Some(true));
        assert_eq!(wants_desktop(&headers, b"{\"desktop\":false}"), Some(false));
        assert_eq!(wants_desktop(&headers, b"[1]"), Some(false));
        assert_eq!(wants_desktop(&headers, b"{bad"), None);
        assert_eq!(wants_desktop(&headers, b"null"), None);
        assert_eq!(wants_desktop(&headers, b"true"), None);
        Ok(())
    }
}
