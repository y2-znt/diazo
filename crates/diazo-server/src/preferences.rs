//! A person's own model menu, written by Rust (ADR 0019):
//! `GET /api/agent-preferences`, `PUT /api/agent-preferences/favorites` and
//! `PUT /api/agent-preferences/last-pick`. They are answered here only when
//! the session is fresh enough for Node to make no write on the way; every
//! other request goes back to Node, which answers these routes only then.

use std::{
    collections::HashSet,
    error::Error,
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    http::{
        HeaderMap, Method, StatusCode, Uri,
        header::{CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, TRANSFER_ENCODING},
    },
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::Value;
use tokio_postgres::Row;

use crate::{
    database::{Database, Value as Param},
    express_route,
    json::Json,
    node::{SECRET, secret_in},
    session::{Sessions, now_ms},
};

type Failure = Box<dyn Error + Send + Sync>;

/// Same limit as `express.json()` in `server/index.ts`.
pub(crate) const BODY_LIMIT: usize = 10 * 1024 * 1024;

/// `shared/modelPreferences.ts` and `shared/agentRunner.ts`.
const MAX_FAVORITES: usize = 30;
const MAX_MODEL_ID: usize = 120;
const MAX_EFFORT_ID: usize = 20;

/// `RUNNER_PROVIDERS` in `shared/agentRunner.ts`: the desktop agents, then
/// `ACCOUNT_KIND_LABELS` in `shared/modelMenu.ts`.
const RUNNER_PROVIDERS: [&str; 11] = [
    "claude-local",
    "devin-local",
    "grok-local",
    "chatgpt",
    "openai-key",
    "anthropic-key",
    "openrouter-key",
    "gemini-key",
    "deepseek-key",
    "kimi-key",
    "kimi-code",
];

const READ: &str = include_str!("../queries/preferences_read.sql");
const SAVE_FAVORITES: &str = include_str!("../queries/preferences_save_favorites.sql");
const SAVE_LAST_PICK: &str = include_str!("../queries/preferences_save_last_pick.sql");
const FORGET: &str = include_str!("../queries/settings_forget.sql");

pub struct Preferences {
    database: Arc<Database>,
    sessions: Sessions,
    /// The file holding the secret Node and Rust share (`node.rs`).
    versions: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Asked {
    Read,
    Favorites,
    LastPick,
}

/// What is asked for, when it is written as the app writes it.
pub fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    let parts = express_route::segments(uri)?;
    let literal = express_route::literal;
    match (method, parts.as_slice()) {
        (&Method::GET, [api, preferences])
            if literal(api, "api") && literal(preferences, "agent-preferences") =>
        {
            Some(Asked::Read)
        }
        (&Method::PUT, [api, preferences, leaf])
            if literal(api, "api")
                && literal(preferences, "agent-preferences")
                && literal(leaf, "favorites") =>
        {
            Some(Asked::Favorites)
        }
        (&Method::PUT, [api, preferences, leaf])
            if literal(api, "api")
                && literal(preferences, "agent-preferences")
                && literal(leaf, "last-pick") =>
        {
            Some(Asked::LastPick)
        }
        _ => None,
    }
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
struct Favorite {
    provider: String,
    model: String,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
struct LastPick {
    provider: String,
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
}

#[derive(Serialize)]
struct View {
    favorites: Vec<Favorite>,
    #[serde(rename = "lastPick", skip_serializing_if = "Option::is_none")]
    last_pick: Option<LastPick>,
}

#[derive(Serialize)]
pub(crate) struct Said<'a> {
    pub(crate) error: &'a str,
}

#[derive(Serialize)]
struct Done {
    ok: bool,
}

impl Preferences {
    pub fn new(database: Arc<Database>, sessions: Sessions, versions: PathBuf) -> Self {
        Self {
            database,
            sessions,
            versions,
        }
    }

    /// The user of a request this server may answer, or `None` when the
    /// request goes back to Node.
    pub async fn writer(&self, headers: &HeaderMap) -> Option<String> {
        self.sessions.writer(headers).await
    }

    /// Answers a request this server owns. It is never handed to Node once
    /// called: a refused or broken request writes nothing.
    pub async fn answer(
        &self,
        asked: Asked,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        match asked {
            Asked::Read => match self.read(user).await {
                Ok(view) => self.ok_read(&view, headers).await,
                Err(_) => {
                    fail(
                        headers,
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "preferences unavailable",
                    )
                    .await
                }
            },
            Asked::Favorites => self.save_favorites(user, headers, body).await,
            Asked::LastPick => self.save_last_pick(user, headers, body).await,
        }
    }

    /// `purgeUserData` asks this before the account goes. It empties every settings table
    /// Rust owns, in one statement: all of them or none.
    pub async fn forget(&self, headers: &HeaderMap, user: &str) -> Response {
        let said = self.secret_matches(headers);
        if !said {
            return StatusCode::NOT_FOUND.into_response();
        }
        match self.database.write(FORGET, &[Param::Text(user)]).await {
            Ok(_) => match Json::of(&Done { ok: true }).await {
                Ok(json) => json.changed_status(headers, StatusCode::OK).await,
                Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            },
            Err(_) => {
                fail(
                    headers,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "the server is not available, try again",
                )
                .await
            }
        }
    }

    fn secret_matches(&self, headers: &HeaderMap) -> bool {
        secret_matches(&self.versions, headers)
    }

    async fn read(&self, user: &str) -> Result<View, Failure> {
        view_of(&self.database.owned_rows(READ, &[user]).await?)
    }

    async fn save_favorites(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let favorites = match parse_favorites(&value) {
            Ok(favorites) => favorites,
            Err(error) => return fail(headers, StatusCode::BAD_REQUEST, error).await,
        };
        let saved = match serde_json::to_string(&favorites) {
            Ok(saved) => saved,
            Err(_) => {
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not save the favourites",
                )
                .await;
            }
        };
        let done = self
            .database
            .write(
                SAVE_FAVORITES,
                &[
                    Param::Text(user),
                    Param::Text(&saved),
                    Param::Bigint(now_ms()),
                ],
            )
            .await;
        match done.and_then(|rows| view_of(&rows)) {
            Ok(view) => self.ok_changed(&view, headers).await,
            Err(_) => {
                fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not save the favourites",
                )
                .await
            }
        }
    }

    async fn save_last_pick(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let pick = match parse_pick_body(&value) {
            Some(pick) => pick,
            None => {
                return fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "a pick names a connection and a model",
                )
                .await;
            }
        };
        let saved = match serde_json::to_string(&pick) {
            Ok(saved) => saved,
            Err(_) => {
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not save the pick",
                )
                .await;
            }
        };
        let done = self
            .database
            .write(
                SAVE_LAST_PICK,
                &[
                    Param::Text(user),
                    Param::Text(&saved),
                    Param::Bigint(now_ms()),
                ],
            )
            .await;
        match done.and_then(|rows| view_of(&rows)) {
            Ok(view) => self.ok_changed(&view, headers).await,
            Err(_) => {
                fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not save the pick",
                )
                .await
            }
        }
    }

    async fn ok_read(&self, view: &View, headers: &HeaderMap) -> Response {
        self.say(view, StatusCode::OK, headers, true).await
    }

    async fn ok_changed(&self, view: &View, headers: &HeaderMap) -> Response {
        self.say(view, StatusCode::OK, headers, false).await
    }

    async fn say(
        &self,
        view: &View,
        status: StatusCode,
        headers: &HeaderMap,
        read: bool,
    ) -> Response {
        match Json::of(view).await {
            Ok(json) if read => json.answer_status(headers, status).await,
            Ok(json) => json.changed_status(headers, status).await,
            Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    }
}

/// The row a read finds, or the one a save leaves.
fn view_of(rows: &[Row]) -> Result<View, Failure> {
    let Some(row) = rows.first() else {
        return Ok(View {
            favorites: Vec::new(),
            last_pick: None,
        });
    };
    let stored_favorites: Option<String> = row.try_get("favorites")?;
    let stored_pick: Option<String> = row.try_get("last_pick")?;
    Ok(View {
        favorites: stored_favorites
            .as_deref()
            .map(read_favorites)
            .unwrap_or_default(),
        last_pick: stored_pick.as_deref().and_then(read_last_pick),
    })
}

/// A body past the limit Express reads.
pub(crate) async fn too_large(headers: &HeaderMap) -> Response {
    fail(
        headers,
        StatusCode::PAYLOAD_TOO_LARGE,
        "request entity too large",
    )
    .await
}

/// `res.status(status).json({ error })` for a reply that changes nothing.
pub(crate) async fn fail(headers: &HeaderMap, status: StatusCode, message: &str) -> Response {
    match Json::of(&Said { error: message }).await {
        Ok(json) => json.changed_status(headers, status).await,
        Err(_) => status.into_response(),
    }
}

/// Whether the caller holds the secret both servers share, in constant time.
pub(crate) fn secret_matches(versions: &Path, headers: &HeaderMap) -> bool {
    let Ok(expected) = secret_in(versions) else {
        return false;
    };
    let Some(given) = headers.get(SECRET) else {
        return false;
    };
    let (expected, given) = (expected.as_bytes(), given.as_bytes());
    expected.len() == given.len()
        && expected
            .iter()
            .zip(given)
            .fold(0_u8, |seen, (a, b)| seen | (a ^ b))
            == 0
}

/// The body as `express.json()` gives it to the route: `{}` when the body is
/// empty; only a JSON content type is read. `Err` is a body it refuses, except
/// that Express also reads gzip, deflate, the other `utf-` charsets, and what
/// serde_json does not: more than 127 levels, half of an emoji (`"\ud83d"`),
/// a number past the largest double.
pub(crate) fn parsed_body(
    headers: &HeaderMap,
    body: &[u8],
) -> Result<Value, (StatusCode, &'static str)> {
    let Some(charset) = json_charset(headers) else {
        return Ok(Value::Null);
    };
    // Express looks no further when nothing announces a body.
    if !headers.contains_key(CONTENT_LENGTH) && !headers.contains_key(TRANSFER_ENCODING) {
        return Ok(serde_json::json!({}));
    }
    if charset != b"utf-8" {
        return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported charset"));
    }
    let encodings: Vec<_> = headers.get_all(CONTENT_ENCODING).iter().collect();
    let plain = match encodings[..] {
        [] => true,
        [one] => one.is_empty() || one.as_bytes().eq_ignore_ascii_case(b"identity"),
        // Node joins them, and knows no such encoding.
        _ => false,
    };
    if !plain {
        let message = "unsupported content encoding";
        return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, message));
    }
    let text = String::from_utf8_lossy(body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if text.is_empty() {
        return Ok(serde_json::json!({}));
    }
    let invalid = (StatusCode::BAD_REQUEST, "invalid JSON");
    let trimmed = text.trim_start_matches([' ', '\t', '\n', '\r']);
    if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return Err(invalid);
    }
    serde_json::from_str(trimmed).map_err(|_| invalid)
}

/// The charset of a JSON body, in lower case, and `None` for a body of another
/// type. One whose parameters are malformed is not JSON for Express either.
fn json_charset(headers: &HeaderMap) -> Option<Vec<u8>> {
    let value = headers.get(CONTENT_TYPE)?.as_bytes();
    let end = value.iter().position(|&byte| byte == b';');
    let (media, mut rest) = value.split_at(end.unwrap_or(value.len()));
    let (kind, after) = spaces(media).split_at_checked(b"application/json".len())?;
    if !kind.eq_ignore_ascii_case(b"application/json") || !spaces(after).is_empty() {
        return None;
    }
    let mut charset = Vec::new();
    while !rest.is_empty() {
        let (name, after) = token(spaces(rest.strip_prefix(b";")?))?;
        let after = spaces(spaces(after).strip_prefix(b"=")?);
        let (value, after) = quoted(after).or_else(|| token(after))?;
        if name.eq_ignore_ascii_case(b"charset") {
            charset = value.to_ascii_lowercase();
        }
        rest = spaces(after);
    }
    if charset.is_empty() {
        charset = b"utf-8".to_vec();
    }
    Some(charset)
}

fn spaces(text: &[u8]) -> &[u8] {
    let end = text.iter().position(|&byte| byte != b' ');
    &text[end.unwrap_or(text.len())..]
}

/// A word of a header, and what follows it.
fn token(text: &[u8]) -> Option<(Vec<u8>, &[u8])> {
    let end = text
        .iter()
        .position(|byte| !byte.is_ascii_alphanumeric() && !b"!#$%&'*+-.^_`|~".contains(byte))
        .unwrap_or(text.len());
    (end > 0).then(|| (text[..end].to_vec(), &text[end..]))
}

/// A text between quotes, without them nor its escapes, and what follows it.
fn quoted(text: &[u8]) -> Option<(Vec<u8>, &[u8])> {
    let mut rest = text.strip_prefix(b"\"")?;
    let mut value = Vec::new();
    loop {
        let (&first, after) = rest.split_first()?;
        rest = after;
        value.push(match first {
            b'"' => return Some((value, rest)),
            b'\\' => {
                let (&escaped, after) = rest.split_first()?;
                rest = after;
                matches!(escaped, b' '..=b'~').then_some(escaped)?
            }
            b'\t' => return None,
            byte => byte,
        });
    }
}

/// `isRunnerProvider`: a known connection, or `custom:<id>`.
pub(crate) fn runner_provider(value: &Value) -> Option<&str> {
    let provider = value.as_str()?;
    if RUNNER_PROVIDERS.contains(&provider) {
        return Some(provider);
    }
    let id = provider.strip_prefix("custom:")?;
    (8..=32)
        .contains(&id.len())
        .then_some(id)
        .filter(|id| {
            id.bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
        .map(|_| provider)
}

/// JavaScript's `String.prototype.trim`.
fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// What `trim` removes in JavaScript, which is not quite Unicode's white space.
pub(crate) fn is_js_space(letter: char) -> bool {
    letter == '\u{feff}' || (letter.is_whitespace() && letter != '\u{85}')
}

/// JavaScript's `string.length`, in UTF-16 code units.
fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `parseFavorite` in `shared/modelPreferences.ts`.
fn parse_favorite(value: &Value) -> Option<Favorite> {
    let object = value.as_object()?;
    let provider = runner_provider(object.get("provider")?)?.to_owned();
    let model = match object.get("model") {
        Some(Value::String(text)) => js_trim(text).to_owned(),
        _ => return None,
    };
    if model.is_empty() || js_len(&model) > MAX_MODEL_ID {
        return None;
    }
    Some(Favorite { provider, model })
}

/// `parseFavorites`: the list a request sent, each model once, in order.
fn parse_favorites(value: &Value) -> Result<Vec<Favorite>, &'static str> {
    let Value::Object(object) = value else {
        return Err("favorites must be a list");
    };
    let Some(Value::Array(entries)) = object.get("favorites") else {
        return Err("favorites must be a list");
    };
    let mut seen = HashSet::new();
    let mut favorites: Vec<Favorite> = Vec::new();
    for entry in entries {
        let favorite =
            parse_favorite(entry).ok_or("each favourite names a connection and a model")?;
        if seen.insert((favorite.provider.clone(), favorite.model.clone())) {
            favorites.push(favorite);
        }
    }
    if favorites.len() > MAX_FAVORITES {
        return Err("at most 30 favourites");
    }
    Ok(favorites)
}

/// `readFavorites`: a stored list, whatever became of its entries' providers.
fn read_favorites(text: &str) -> Vec<Favorite> {
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Array(entries)) => entries.iter().filter_map(parse_favorite).collect(),
        _ => Vec::new(),
    }
}

/// The `text(field, max)` of `parseRunnerPick`: trimmed, not empty, its
/// untrimmed length within `max`.
fn short_text(field: Option<&Value>, max: usize) -> Option<String> {
    let Value::String(text) = field? else {
        return None;
    };
    let trimmed = js_trim(text);
    (!trimmed.is_empty() && js_len(text) <= max).then(|| trimmed.to_owned())
}

/// `toRunEffort` in `shared/runs.ts`.
fn run_effort(level: Option<String>) -> Option<String> {
    let level = level?;
    let notch = match level.as_str() {
        "none" | "minimal" | "low" => "low",
        "medium" => "medium",
        "high" => "high",
        "xhigh" | "max" => "max",
        _ => return None,
    };
    Some(notch.to_owned())
}

/// `parseLastPick` without `toRunEffort`, on the value itself.
fn last_pick_of(value: &Value) -> Option<LastPick> {
    let object = value.as_object()?;
    let provider = runner_provider(object.get("provider")?)?.to_owned();
    let model = short_text(object.get("model"), MAX_MODEL_ID)?;
    let effort = run_effort(short_text(object.get("effort"), MAX_EFFORT_ID));
    Some(LastPick {
        provider,
        model,
        effort,
    })
}

/// `parseLastPick(req.body?.pick)`.
fn parse_pick_body(value: &Value) -> Option<LastPick> {
    last_pick_of(value.as_object()?.get("pick")?)
}

/// `parseLastPick(row.lastPick)` on a stored row.
fn read_last_pick(text: &str) -> Option<LastPick> {
    last_pick_of(&serde_json::from_str::<Value>(text).ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_plain_address_is_ours() {
        let asked = |method: Method, uri: &'static str| asked(&method, &Uri::from_static(uri));
        assert_eq!(
            asked(Method::GET, "/api/agent-preferences"),
            Some(Asked::Read)
        );
        assert_eq!(
            asked(Method::GET, "/api/agent-preferences/"),
            Some(Asked::Read)
        );
        assert_eq!(
            asked(Method::GET, "/api/agent-preferences?x=1"),
            Some(Asked::Read)
        );
        assert_eq!(
            asked(Method::PUT, "/api/agent-preferences/favorites"),
            Some(Asked::Favorites)
        );
        assert_eq!(
            asked(Method::PUT, "/api/agent-preferences/last-pick/"),
            Some(Asked::LastPick)
        );
        for (method, uri, expected) in [
            (
                Method::PUT,
                "/API/Agent-Preferences/Favorites/",
                Asked::Favorites,
            ),
            (
                Method::PUT,
                "/api/AGENT-PREFERENCES/last-pick",
                Asked::LastPick,
            ),
            (Method::GET, "/Api/Agent-Preferences/", Asked::Read),
        ] {
            assert_eq!(asked(method, uri), Some(expected), "{uri}");
        }
        for (method, uri) in [
            (Method::PUT, "/api/agent-preferences"),
            (Method::GET, "/api/agent-preferences/favorites"),
            (Method::POST, "/api/agent-preferences/favorites"),
            (Method::PUT, "/api/agent-preferences/favorites/1"),
            (Method::PUT, "/api/agent-preferences//favorites"),
            (Method::DELETE, "/api/agent-preferences"),
            (Method::GET, "/api/agent-preferences//"),
            (Method::PUT, "/api/%61gent-preferences/favorites"),
        ] {
            assert_eq!(asked(method.clone(), uri), None, "{method} {uri}");
        }
    }

    #[test]
    fn favourites_are_checked_like_node() {
        let read = |body: Value| parse_favorites(&body);
        let ok = |favorites: Value| read(json!({ "favorites": favorites })).map(|list| list.len());
        assert_eq!(read(json!({})).err(), Some("favorites must be a list"));
        assert_eq!(
            read(json!({ "favorites": "x" })).err(),
            Some("favorites must be a list")
        );
        assert_eq!(
            ok(json!([{ "provider": "nope", "model": "m" }])).err(),
            Some("each favourite names a connection and a model")
        );
        assert_eq!(
            ok(json!([{ "provider": "chatgpt", "model": "   " }])).err(),
            Some("each favourite names a connection and a model")
        );
        let long = "é".repeat(121);
        assert_eq!(
            ok(json!([{ "provider": "chatgpt", "model": long }])).err(),
            Some("each favourite names a connection and a model")
        );
        let many = |count: usize| {
            Value::Array(
                (0..count)
                    .map(|at| json!({ "provider": "chatgpt", "model": format!("m{at}") }))
                    .collect(),
            )
        };
        assert_eq!(ok(many(31)).err(), Some("at most 30 favourites"));
        assert_eq!(ok(many(30)), Ok(30));
        assert_eq!(
            ok(json!([
                { "provider": "chatgpt", "model": " a " },
                { "provider": "chatgpt", "model": "a" },
                { "provider": "custom:abcd1234", "model": "m" }
            ])),
            Ok(2)
        );
        let parsed = read(json!({ "favorites": [
            { "provider": "chatgpt", "model": " a " },
            { "provider": "custom:abcd1234", "model": "m" }
        ] }));
        assert_eq!(parsed.as_ref().map(|list| list.len()), Ok(2));
        let list = parsed.unwrap_or_default();
        assert_eq!(
            list[0],
            Favorite {
                provider: "chatgpt".into(),
                model: "a".into()
            }
        );
        assert_eq!(list[1].provider, "custom:abcd1234");
    }

    #[test]
    fn a_pick_is_checked_like_node() {
        let pick = |body: Value| parse_pick_body(&body);
        assert_eq!(pick(json!({})), None);
        assert_eq!(pick(json!({ "pick": { "provider": "chatgpt" } })), None);
        assert_eq!(
            pick(json!({ "pick": { "provider": "nope", "model": "m" } })),
            None
        );
        assert_eq!(
            pick(json!({ "pick": { "provider": "chatgpt", "model": " m ", "effort": "none" } })),
            Some(LastPick {
                provider: "chatgpt".into(),
                model: "m".into(),
                effort: Some("low".into())
            })
        );
        assert_eq!(
            pick(
                json!({ "pick": { "provider": "claude-local", "model": "m", "effort": "xhigh" } })
            )
            .and_then(|p| p.effort),
            Some("max".into())
        );
        assert_eq!(
            pick(
                json!({ "pick": { "provider": "claude-local", "model": "m", "effort": "unknown" } })
            ),
            Some(LastPick {
                provider: "claude-local".into(),
                model: "m".into(),
                effort: None
            })
        );
        assert_eq!(
            pick(
                json!({ "pick": { "provider": "chatgpt", "model": " m", "effort": "x".repeat(21) } })
            ),
            Some(LastPick {
                provider: "chatgpt".into(),
                model: "m".into(),
                effort: None
            })
        );
    }

    #[test]
    fn a_stored_row_is_read_like_node() {
        assert_eq!(
            read_favorites(
                "[{\"provider\":\"gone\",\"model\":\"m\"},{\"provider\":\"chatgpt\",\"model\":\" m \"}]"
            ),
            vec![Favorite {
                provider: "chatgpt".into(),
                model: "m".into()
            }]
        );
        assert!(read_favorites("nonsense").is_empty());
        assert_eq!(
            read_last_pick("{\"provider\":\"chatgpt\",\"model\":\"m\",\"effort\":\"none\"}"),
            Some(LastPick {
                provider: "chatgpt".into(),
                model: "m".into(),
                effort: Some("low".into())
            })
        );
        assert_eq!(read_last_pick("{\"provider\":\"chatgpt\"}"), None);
    }

    #[test]
    fn a_body_is_read_like_express_json() {
        let json_header = |value: &'static str| {
            let mut headers = HeaderMap::new();
            headers.insert(CONTENT_TYPE, value.parse().expect("a header"));
            headers.insert(CONTENT_LENGTH, 0.into());
            headers
        };
        let plain = HeaderMap::new();
        assert_eq!(
            parsed_body(&json_header("application/json"), b""),
            Ok(json!({}))
        );
        assert_eq!(
            parsed_body(&json_header("application/json; charset=utf-8"), b" \n{}"),
            Ok(json!({}))
        );
        assert_eq!(
            parsed_body(&json_header("application/vnd.api+json"), b"{\"a\":1}"),
            Ok(Value::Null)
        );
        assert!(parsed_body(&json_header("application/json"), b"nonsense").is_err());
        assert!(parsed_body(&json_header("application/json"), b"\"text\"").is_err());
        assert!(parsed_body(&json_header("application/json"), b"[1]").is_ok());
        assert_eq!(
            parsed_body(&json_header("text/plain"), b"{\"favorites\":[]}"),
            Ok(Value::Null)
        );
        assert_eq!(parsed_body(&plain, b"{}"), Ok(Value::Null));
        assert_eq!(
            parsed_body(
                &json_header("application/json"),
                b"\xef\xbb\xbf{\"a\":\"\xe9\"}"
            ),
            Ok(json!({"a": "\u{fffd}"}))
        );
        assert_eq!(
            parsed_body(&json_header("application/json; charset=latin1"), b"{}"),
            Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported charset"))
        );
        let mut unannounced = json_header("application/json; charset=latin1");
        unannounced.remove(CONTENT_LENGTH);
        assert_eq!(parsed_body(&unannounced, b""), Ok(json!({})));
        assert_eq!(js_trim("\u{85} a\u{feff}"), "\u{85} a");
    }
}
