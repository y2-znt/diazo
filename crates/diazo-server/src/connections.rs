//! Connections with other services, read from Rust (ADR 0017):
//! `GET /api/integrations`, `POST /api/integrations/meta/start`, the desktop
//! OAuth relay on `GET /api/integrations/<provider>/callback` and
//! `GET /api/github/app`. Node keeps every other route and every table; a
//! malformed body or a doubt goes back to Node.

use std::{error::Error, sync::Arc};

use axum::{
    body::Body,
    http::{
        HeaderMap, HeaderValue, Method, StatusCode, Uri,
        header::{ACCEPT, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE, LOCATION, VARY},
    },
    response::Response,
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD},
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

const DESKTOP_PREFIX: &str = "desktop~";
const DESKTOP_CONNECT_PATH: &str = "/desktop/connect";
const META_STATE_TTL_MS: i64 = 15 * 60_000;
const META_DIALOG: &str = "https://www.facebook.com/v21.0/dialog/oauth";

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

/// `meta.signState`: `meta-state.<user>.<expiry>.<signature>`, HMAC-SHA256
/// base64url without padding over the first three parts.
fn meta_state(user: &str, secret: &str, now: i64) -> String {
    let payload = format!("meta-state.{user}.{}", now + META_STATE_TTL_MS);
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let tag = hmac::sign(&key, payload.as_bytes());
    format!("{payload}.{}", URL_SAFE_NO_PAD.encode(tag.as_ref()))
}

/// `req.body?.desktop === true` after `express.json()`: `None` when Node's
/// parser would read or decode the body differently, so that Node gives its
/// own answer.
fn wants_desktop(headers: &HeaderMap, body: &[u8]) -> Option<bool> {
    if body.is_empty() {
        return Some(false);
    }
    let Some(content_type) = content_type(headers) else {
        return Some(false);
    };
    let media = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if media != "application/json" {
        return Some(false);
    }
    if !utf8_charset(&content_type) || !identity_encoding(headers) {
        return None;
    }
    let first = body.iter().find(|byte| !byte.is_ascii_whitespace())?;
    if *first != b'{' && *first != b'[' {
        return None;
    }
    let value: Value = serde_json::from_slice(body).ok()?;
    Some(value.get("desktop") == Some(&Value::Bool(true)))
}

fn content_type(headers: &HeaderMap) -> Option<String> {
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

/// `body-parser` decodes `utf-*` charsets; only UTF-8 is read here, so any
/// other one goes to Node.
fn utf8_charset(content_type: &str) -> bool {
    for parameter in content_type.split(';').skip(1) {
        let Some((key, value)) = parameter.split_once('=') else {
            continue;
        };
        if key.trim().eq_ignore_ascii_case("charset") {
            let value = value.trim().trim_matches('"').to_ascii_lowercase();
            return value.is_empty() || value == "utf-8";
        }
    }
    true
}

fn identity_encoding(headers: &HeaderMap) -> bool {
    let Some(value) = headers
        .get(CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
    else {
        return true;
    };
    value.trim().eq_ignore_ascii_case("identity")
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
/// parameter is not a string, so `callbackQuery` drops it. A nested key
/// sharing its name with a plain one also turns the plain value into a list.
fn callback_query(raw: &str) -> Vec<(String, String)> {
    let mut seen: Vec<(String, Option<String>)> = Vec::new();
    let mut nested: Vec<String> = Vec::new();
    for pair in raw.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = match pair.split_once('=') {
            Some((key, value)) => (form_decode(key), form_decode(value)),
            None => (form_decode(pair), String::new()),
        };
        let is_nested = key.contains('[') || key.contains(']');
        if is_nested {
            let base = key.split('[').next().unwrap_or(&key);
            if !base.is_empty() && !nested.iter().any(|known| known == base) {
                nested.push(base.to_owned());
            }
        }
        match seen.iter_mut().find(|(known, _)| *known == key) {
            Some((_, slot)) => *slot = None,
            None if is_nested => seen.push((key, None)),
            None => seen.push((key, Some(value))),
        }
    }
    seen.into_iter()
        .filter_map(|(key, value)| {
            if nested.iter().any(|base| base == &key) {
                return None;
            }
            value.map(|value| (key, value))
        })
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
/// 'html'])` picks from the request's `Accept` header, as negotiator does.
fn accepted(headers: &HeaderMap) -> Accepted {
    let mut raw = Vec::new();
    for value in headers.get_all(ACCEPT).iter() {
        if let Ok(text) = value.to_str() {
            raw.push(text);
        }
    }
    let joined = raw.join(", ");
    let ranges = parse_accept(if joined.is_empty() { "*/*" } else { &joined });
    let text = candidate(&ranges, "text", "plain", 0);
    let html = candidate(&ranges, "text", "html", 1);
    match (text.q > 0.0, html.q > 0.0) {
        (false, false) => Accepted::None,
        (true, false) => Accepted::Text,
        (false, true) => Accepted::Html,
        (true, true) => {
            // Higher quality, then higher specificity, then the earlier range
            // in the header, then the candidate order (text first).
            let html_wins = html.q > text.q
                || (html.q == text.q
                    && (html.specificity > text.specificity
                        || (html.specificity == text.specificity
                            && (html.order < text.order
                                || (html.order == text.order && html.index < text.index)))));
            if html_wins {
                Accepted::Html
            } else {
                Accepted::Text
            }
        }
    }
}

#[derive(Clone, Copy)]
struct Candidate {
    q: f32,
    specificity: i32,
    order: usize,
    index: usize,
}

fn candidate(ranges: &[Range], kind: &str, subtype: &str, index: usize) -> Candidate {
    let mut best = Candidate {
        q: 0.0,
        specificity: 0,
        order: usize::MAX,
        index,
    };
    let mut found = false;
    for range in ranges {
        let type_matches = range.kind == "*" || range.kind == kind;
        let subtype_matches = range.subtype == "*" || range.subtype == subtype;
        if !(type_matches && subtype_matches) {
            continue;
        }
        let specificity = (if range.kind == kind { 4 } else { 0 })
            | (if range.subtype == subtype { 2 } else { 0 });
        let better = !found
            || specificity > best.specificity
            || (specificity == best.specificity
                && (range.q > best.q || (range.q == best.q && range.order > best.order)));
        if better {
            found = true;
            best = Candidate {
                q: range.q,
                specificity,
                order: range.order,
                index,
            };
        }
    }
    best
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
        let (kind, subtype) = (kind.trim(), subtype.trim());
        if kind.is_empty() || subtype.is_empty() {
            continue;
        }
        let mut q = 1.0_f32;
        let mut usable = true;
        for parameter in pieces {
            let Some((key, raw)) = parameter.split_once('=') else {
                continue;
            };
            let key = key.trim().to_ascii_lowercase();
            let raw = raw.trim();
            if key == "q" {
                q = raw.parse::<f32>().unwrap_or(f32::NAN);
                break;
            }
            // Our candidates carry no parameters; negotiator only matches a
            // range with parameters when each one is `*`.
            if raw != "*" {
                usable = false;
            }
        }
        if usable {
            ranges.push(Range {
                kind: kind.to_owned(),
                subtype: subtype.to_owned(),
                q,
                order,
            });
        }
    }
    ranges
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

/// `githubApp.privateKey()`: raw or base64-encoded PEM, looked for a BEGIN
/// line. Node's base64 decoder accepts the URL alphabet and skips other
/// characters, so this does too.
pub fn private_key_present(raw: &str) -> bool {
    if raw.contains("BEGIN") {
        return true;
    }
    let normalized: String = raw
        .chars()
        .filter_map(|ch| match ch {
            '+' | '-' => Some('+'),
            '/' | '_' => Some('/'),
            ch if ch.is_ascii_alphanumeric() => Some(ch),
            _ => None,
        })
        .collect();
    let decoded = STANDARD_NO_PAD.decode(&normalized).unwrap_or_else(|_| {
        let cut = normalized.len() - normalized.len() % 4;
        STANDARD_NO_PAD
            .decode(&normalized[..cut])
            .unwrap_or_default()
    });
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
        assert_eq!(asked(&Method::POST, &uri("/api/integrations")), None);
        assert_eq!(
            asked(&Method::GET, &uri("/api/integrations/meta/start")),
            None
        );
        assert_eq!(asked(&Method::GET, &uri("/api/webhooks")), None);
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
        assert!(callback_query("state=desktop~a&state[b]=x").is_empty());
        assert!(callback_query("state[b]=x&state=desktop~a").is_empty());
        assert_eq!(
            callback_query("a=1&b=2&a[c]=3"),
            vec![("b".to_owned(), "2".to_owned())]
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
        headers.insert(ACCEPT, HeaderValue::from_static("text/html, text/plain"));
        assert!(matches!(accepted(&headers), Accepted::Html));
        headers.insert(ACCEPT, HeaderValue::from_static("text/plain, text/html"));
        assert!(matches!(accepted(&headers), Accepted::Text));
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("text/html;q=0.5, text/html;q=0.9, text/plain;q=0.8"),
        );
        assert!(matches!(accepted(&headers), Accepted::Html));
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("text/plain;q=0.8, text/html;q=0.8"),
        );
        assert!(matches!(accepted(&headers), Accepted::Text));
        Ok(())
    }

    #[test]
    fn sees_a_github_private_key_raw_or_base64() -> Result<(), Failure> {
        assert!(private_key_present("-----BEGIN PRIVATE KEY-----\nx\n"));
        let pem = "-----BEGIN RSA PRIVATE KEY-----\ny\n";
        assert!(private_key_present(&STANDARD_NO_PAD.encode(pem)));
        assert!(private_key_present(&URL_SAFE_NO_PAD.encode(pem)));
        assert!(private_key_present(&format!(
            "{}!",
            URL_SAFE_NO_PAD.encode(pem)
        )));
        assert!(!private_key_present("not a key"));
        Ok(())
    }

    #[test]
    fn reads_desktop_only_from_a_json_object() -> Result<(), Failure> {
        let mut headers = HeaderMap::new();
        assert_eq!(wants_desktop(&headers, b"not json"), Some(false));
        assert_eq!(wants_desktop(&headers, b""), Some(false));
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert_eq!(wants_desktop(&headers, b"{\"desktop\":true}"), Some(true));
        assert_eq!(wants_desktop(&headers, b"{\"desktop\":false}"), Some(false));
        assert_eq!(wants_desktop(&headers, b"[1]"), Some(false));
        assert_eq!(wants_desktop(&headers, b"{bad"), None);
        assert_eq!(wants_desktop(&headers, b"null"), None);
        assert_eq!(wants_desktop(&headers, b"true"), None);
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/merge-patch+json"),
        );
        assert_eq!(wants_desktop(&headers, b"{\"desktop\":true}"), Some(false));
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-16"),
        );
        assert_eq!(
            wants_desktop(&headers, b"{\"desktop\":true}"),
            None,
            "Node decodes another charset"
        );
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=latin1"),
        );
        assert_eq!(wants_desktop(&headers, b"{}"), None);
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=UTF-16"),
        );
        assert_eq!(
            wants_desktop(&headers, b""),
            Some(false),
            "an empty body skips the parser"
        );
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        assert_eq!(wants_desktop(&headers, b"{\"desktop\":true}"), None);
        headers.insert(CONTENT_ENCODING, HeaderValue::from_static("identity"));
        assert_eq!(wants_desktop(&headers, b"{\"desktop\":true}"), Some(true));
        Ok(())
    }
}
