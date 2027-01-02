//! GitHub App install flow (DIA-65): the signed start/install states, the
//! setup callback that proves which installations the GitHub user may reach
//! through the user token, and the in-memory install pass behind the repo
//! picker and the connect step. No durable row; the pass lives in this
//! process like on Node.

use std::{
    collections::HashMap,
    error::Error,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::http::{Method, StatusCode};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::hmac;
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio_postgres::Row;

use crate::{
    automation_engine::encode_uri_component,
    database::{Database, reasons},
    outbound::{Answer, Outbound},
    session::now_ms,
};

type Failure = Box<dyn Error + Send + Sync>;

const ACCESS: &str = include_str!("../queries/canvas_access.sql");
const STATE_TTL_MS: i64 = 15 * 60_000;
const MAX_PAGES: usize = 5;
const MAX_PASS_INSTALLATIONS: usize = 10;
const MAX_REDIRECTS: usize = 20;
const OUTBOUND_TIMEOUT: Duration = Duration::from_secs(20);
const CANCELLED: &str = "GitHub authorization was cancelled — connect again when you’re ready";
const ACCOUNT_FAILED: &str = "GitHub couldn’t confirm your account — try connecting again";
const OWNERSHIP_FAILED: &str =
    "GitHub couldn’t confirm you own that installation — try connecting again";
const NO_INSTALLATION: &str = "GitHub sent no installation back — try connecting again";

pub struct Config {
    pub enabled: bool,
    pub slug: String,
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    /// `BETTER_AUTH_SECRET`: signs every state and pass.
    pub secret: String,
    /// `BETTER_AUTH_URL`: the public origin of the setup callback.
    pub origin: String,
    pub api_url: String,
    pub oauth_token_url: String,
}

pub struct GithubApp {
    database: Arc<Database>,
    client: Outbound,
    config: Config,
    passes: Mutex<HashMap<String, Pass>>,
}

pub enum CanvasAccess {
    Allowed,
    NotFound,
    NoAccess,
    LinkOnly,
    Unavailable,
}

#[derive(Clone, Serialize)]
pub struct Repo {
    #[serde(rename = "fullName")]
    full_name: String,
    /// GitHub normally sends a boolean; whatever it sends is passed on as
    /// Node passes it on, and a missing field stays missing.
    #[serde(skip_serializing_if = "Option::is_none")]
    private: Option<Value>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Grant {
    installation_id: String,
    repos: Vec<Repo>,
}

struct Pass {
    canvas_id: String,
    grants: Vec<Grant>,
    expires_at: i64,
}

impl GithubApp {
    pub fn new(database: Arc<Database>, client: Outbound, config: Config) -> Self {
        Self {
            database,
            client,
            config,
            passes: Mutex::new(HashMap::new()),
        }
    }

    pub fn enabled(&self) -> bool {
        self.config.enabled
    }

    pub fn install_url(&self, state: &str) -> String {
        format!(
            "https://github.com/apps/{}/installations/new?state={}",
            self.config.slug,
            encode_uri_component(state)
        )
    }

    pub fn oauth_bounce_url(&self, state: &str) -> String {
        let client_id = self.config.client_id.clone().unwrap_or_default();
        let redirect_uri = format!("{}/api/github/app/setup", self.config.origin);
        let params = crate::connections::form_pairs([
            ("client_id", client_id.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("state", state),
        ]);
        format!("https://github.com/login/oauth/authorize?{params}")
    }

    fn sign(&self, payload: &str) -> String {
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.config.secret.as_bytes());
        URL_SAFE_NO_PAD.encode(hmac::sign(&key, payload.as_bytes()).as_ref())
    }

    fn pack(&self, kind: &str, fields: &[&str], expires: i64) -> String {
        let mut parts: Vec<String> = vec![kind.to_owned()];
        parts.extend(fields.iter().map(|field| (*field).to_owned()));
        parts.push(expires.to_string());
        let payload = parts.join(".");
        format!("{payload}.{}", self.sign(&payload))
    }

    fn unpack(&self, kind: &str, value: &str, fields: usize) -> Option<Vec<String>> {
        let parts: Vec<&str> = value.split('.').collect();
        if parts.len() != fields + 3 || parts[0] != kind {
            return None;
        }
        let (body, mac) = parts.split_at(parts.len() - 1);
        let payload = body.join(".");
        let expected = self.sign(&payload);
        if !same_bytes(mac[0].as_bytes(), expected.as_bytes()) {
            return None;
        }
        let expiry: f64 = body[body.len() - 1].parse().ok()?;
        if !expiry.is_finite() || expiry < now_ms() as f64 {
            return None;
        }
        Some(
            body[1..body.len() - 1]
                .iter()
                .map(|part| (*part).to_owned())
                .collect(),
        )
    }

    fn sign_state(&self, kind: &str, fields: &[&str]) -> Option<String> {
        if fields.iter().any(|field| field.contains('.')) {
            return None;
        }
        Some(self.pack(kind, fields, now_ms() + STATE_TTL_MS))
    }

    pub fn sign_find_state(&self, canvas: &str, user: &str) -> Option<String> {
        self.sign_state("gh-find", &[canvas, user])
    }

    pub fn sign_install_state(&self, canvas: &str, user: &str) -> Option<String> {
        self.sign_state("gh-state", &[canvas, user])
    }

    pub fn sign_oauth_state(&self, canvas: &str, installation: &str) -> Option<String> {
        self.sign_state("gh-oauth", &[canvas, installation])
    }

    fn issue_install_pass(&self, canvas: &str, grants: &[Grant], now: i64) -> Option<String> {
        let kept: Vec<Grant> = grants
            .iter()
            .take(MAX_PASS_INSTALLATIONS)
            .cloned()
            .collect();
        if kept.is_empty()
            || canvas.contains('.')
            || !kept.iter().all(|grant| {
                !grant.installation_id.is_empty()
                    && grant.installation_id.bytes().all(|b| b.is_ascii_digit())
            })
        {
            return None;
        }
        let mut passes = self
            .passes
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        passes.retain(|_, entry| entry.expires_at >= now);
        let mut nonce_bytes = [0_u8; 16];
        getrandom::fill(&mut nonce_bytes).ok()?;
        let nonce = URL_SAFE_NO_PAD.encode(nonce_bytes);
        let expires_at = now + STATE_TTL_MS;
        passes.insert(
            nonce.clone(),
            Pass {
                canvas_id: canvas.to_owned(),
                grants: kept,
                expires_at,
            },
        );
        Some(self.pack("gh-pass", &[canvas, nonce.as_str()], expires_at))
    }

    pub(crate) fn redeem_install_pass(&self, pass: &str, canvas: &str) -> Option<Vec<Grant>> {
        let fields = self.unpack("gh-pass", pass, 2)?;
        if fields[0] != canvas {
            return None;
        }
        let passes = self
            .passes
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let entry = passes.get(&fields[1])?;
        if entry.canvas_id != canvas || entry.expires_at < now_ms() {
            return None;
        }
        Some(entry.grants.clone())
    }

    fn repos_across(grants: &[Grant]) -> Vec<Repo> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for grant in grants {
            for repo in &grant.repos {
                let key = repo.full_name.to_lowercase();
                if seen.insert(key) {
                    out.push(repo.clone());
                }
            }
        }
        out
    }

    pub async fn durable_canvas(&self, user: &str, canvas: &str) -> CanvasAccess {
        let rows = match self.database.owned_rows(ACCESS, &[canvas, user]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("github app left to node: {}", reasons(&*error));
                return CanvasAccess::Unavailable;
            }
        };
        let Some(row) = rows.first() else {
            return CanvasAccess::NotFound;
        };
        match access_of(row, user) {
            Ok(access) => access,
            Err(error) => {
                eprintln!("github app left to node: {}", reasons(&*error));
                CanvasAccess::Unavailable
            }
        }
    }

    /// The setup callback: each branch returns where the browser goes next.
    pub async fn setup(&self, state: &str, code: &str, installation_id: &str) -> String {
        if let Some(fields) = self.unpack("gh-find", state, 2) {
            let (canvas, user) = (&fields[0], &fields[1]);
            if code.is_empty() {
                return failed(canvas, CANCELLED);
            }
            match self.user_access(code, None).await {
                Some(grants) if !grants.is_empty() => return self.succeed(canvas, &grants),
                Some(_) => {
                    if let Some(install_state) = self.sign_install_state(canvas, user) {
                        return self.install_url(&install_state);
                    }
                    return failed(canvas, ACCOUNT_FAILED);
                }
                None => return failed(canvas, ACCOUNT_FAILED),
            }
        }
        if let Some(fields) = self.unpack("gh-oauth", state, 2) {
            let (canvas, installation_id) = (&fields[0], &fields[1]);
            match self
                .user_access(code, Some(std::slice::from_ref(installation_id)))
                .await
            {
                Some(grants) if !grants.is_empty() => return self.succeed(canvas, &grants),
                _ => return failed(canvas, OWNERSHIP_FAILED),
            }
        }
        let Some(fields) = self.unpack("gh-state", state, 2) else {
            return "/".to_owned();
        };
        let canvas = &fields[0];
        if installation_id.is_empty() || !installation_id.bytes().all(|byte| byte.is_ascii_digit())
        {
            return failed(canvas, NO_INSTALLATION);
        }
        if code.is_empty() {
            if let Some(oauth_state) = self.sign_oauth_state(canvas, installation_id) {
                return self.oauth_bounce_url(&oauth_state);
            }
            return "/".to_owned();
        }
        match self
            .user_access(
                code,
                Some(std::slice::from_ref(&installation_id.to_owned())),
            )
            .await
        {
            Some(grants) if !grants.is_empty() => self.succeed(canvas, &grants),
            _ => failed(canvas, OWNERSHIP_FAILED),
        }
    }

    fn succeed(&self, canvas: &str, grants: &[Grant]) -> String {
        let Some(pass) = self.issue_install_pass(canvas, grants, now_ms()) else {
            return failed(canvas, ACCOUNT_FAILED);
        };
        format!(
            "/c/{}?ghInstall={}",
            encode_uri_component(canvas),
            encode_uri_component(&pass)
        )
    }

    pub fn redeem_and_list(&self, pass: &str, canvas: &str) -> Option<Vec<Repo>> {
        let grants = self.redeem_install_pass(pass, canvas)?;
        Some(Self::repos_across(&grants))
    }

    async fn user_token(&self, code: &str) -> Option<String> {
        if code.is_empty() {
            return None;
        }
        let mut body = Map::new();
        if let Some(client_id) = &self.config.client_id {
            body.insert("client_id".into(), json!(client_id));
        }
        if let Some(client_secret) = &self.config.client_secret {
            body.insert("client_secret".into(), json!(client_secret));
        }
        body.insert("code".into(), json!(code));
        let payload = Value::Object(body).to_string();
        let headers = vec![
            ("accept".to_owned(), "application/json".to_owned()),
            ("content-type".to_owned(), "application/json".to_owned()),
            ("user-agent".to_owned(), "doop-import".to_owned()),
        ];
        let answer = send_following(
            &self.client,
            Method::POST,
            &self.config.oauth_token_url,
            &headers,
            Some(payload.as_bytes()),
        )
        .await?;
        if !answer.status.is_success() {
            return None;
        }
        let body: Value = serde_json::from_slice(&answer.body).ok()?;
        body.get("access_token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .map(str::to_owned)
    }

    pub async fn user_access(&self, code: &str, only: Option<&[String]>) -> Option<Vec<Grant>> {
        let token = self.user_token(code).await?;
        let ids = installation_ids(&self.client, &self.config.api_url, &token).await?;
        let chosen: Vec<String> = ids
            .into_iter()
            .filter(|id| only.is_none_or(|only| only.contains(id)))
            .take(MAX_PASS_INSTALLATIONS)
            .collect();
        let any_chosen = !chosen.is_empty();
        let mut set = tokio::task::JoinSet::new();
        for (index, id) in chosen.iter().cloned().enumerate() {
            let client = self.client.clone();
            let api_url = self.config.api_url.clone();
            let token = token.clone();
            set.spawn(async move {
                let repos = user_repos(&client, &api_url, &token, &id).await;
                (index, repos)
            });
        }
        let mut listed: Vec<Option<Vec<Repo>>> = vec![None; chosen.len()];
        while let Some(joined) = set.join_next().await {
            if let Ok((index, repos)) = joined {
                listed[index] = repos;
            }
        }
        let grants: Vec<Grant> = chosen
            .into_iter()
            .zip(listed)
            .filter_map(|(installation_id, repos)| {
                repos.map(|repos| Grant {
                    installation_id,
                    repos,
                })
            })
            .collect();
        if any_chosen && grants.is_empty() {
            None
        } else {
            Some(grants)
        }
    }
}

fn gh_headers(token: &str) -> Vec<(String, String)> {
    vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            "accept".to_owned(),
            "application/vnd.github+json".to_owned(),
        ),
        ("x-github-api-version".to_owned(), "2022-11-28".to_owned()),
        ("user-agent".to_owned(), "doop-import".to_owned()),
    ]
}

/// One request as `fetch` sends it: redirects followed up to 20 hops, the
/// Authorization header dropped when the host changes, POST turned into GET
/// on 301/302/303, as undici does for Node.
async fn send_following(
    client: &Outbound,
    method: Method,
    url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
) -> Option<Answer> {
    let mut method = method;
    let mut current_url = url.to_owned();
    let mut current_headers = headers.to_vec();
    let mut current_body: Option<Vec<u8>> = body.map(<[u8]>::to_vec);
    for hop in 0..=MAX_REDIRECTS {
        let borrowed: Vec<(&str, &str)> = current_headers
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        let answer = client
            .send(
                method.clone(),
                &current_url,
                &borrowed,
                current_body.as_deref(),
                OUTBOUND_TIMEOUT,
            )
            .await
            .ok()?;
        let Some(location) = answer.location.clone() else {
            return Some(answer);
        };
        let status = answer.status;
        if !matches!(
            status,
            StatusCode::MOVED_PERMANENTLY
                | StatusCode::FOUND
                | StatusCode::SEE_OTHER
                | StatusCode::TEMPORARY_REDIRECT
                | StatusCode::PERMANENT_REDIRECT
        ) {
            return Some(answer);
        }
        if hop == MAX_REDIRECTS {
            return None;
        }
        let next = resolve_url(&current_url, &location)?;
        if origin_of(&current_url) != origin_of(&next) {
            current_headers.retain(|(name, _)| {
                !name.eq_ignore_ascii_case("authorization")
                    && !name.eq_ignore_ascii_case("cookie")
                    && !name.eq_ignore_ascii_case("proxy-authorization")
            });
        }
        let switch_to_get = (status == StatusCode::SEE_OTHER && method != Method::HEAD)
            || (matches!(status, StatusCode::MOVED_PERMANENTLY | StatusCode::FOUND)
                && method == Method::POST);
        if switch_to_get {
            method = Method::GET;
            current_body = None;
            current_headers.retain(|(name, _)| {
                !name.eq_ignore_ascii_case("content-type")
                    && !name.eq_ignore_ascii_case("content-length")
                    && !name.eq_ignore_ascii_case("content-encoding")
                    && !name.eq_ignore_ascii_case("content-language")
                    && !name.eq_ignore_ascii_case("location")
            });
        }
        current_url = next;
    }
    None
}

fn split_url(url: &str) -> Option<(&str, &str, &str)> {
    let (scheme, rest) = url.split_once("://")?;
    if scheme.is_empty() || rest.is_empty() {
        return None;
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    if authority.is_empty() {
        return None;
    }
    Some((scheme, authority, &rest[end..]))
}

fn origin_of(url: &str) -> String {
    match split_url(url) {
        Some((scheme, authority, _)) => {
            format!(
                "{}://{}",
                scheme.to_ascii_lowercase(),
                authority.to_ascii_lowercase()
            )
        }
        None => url.to_ascii_lowercase(),
    }
}

fn strip_fragment(value: &str) -> &str {
    value.split('#').next().unwrap_or("")
}

/// A location header against the URL that answered, as a browser resolves it.
fn resolve_url(base: &str, location: &str) -> Option<String> {
    let location = location.trim();
    if location.is_empty() || location.bytes().any(|byte| byte < b' ' || byte == b'\x7f') {
        return None;
    }
    let location = location.replace(' ', "%20");
    let lower = location.to_ascii_lowercase();
    let absolute = lower.starts_with("http://") || lower.starts_with("https://");
    if !absolute && let Some((prefix, _)) = location.split_once(':') {
        let scheme = !prefix.is_empty()
            && prefix.as_bytes()[0].is_ascii_alphabetic()
            && prefix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.'));
        if scheme {
            return None;
        }
    }
    let (base_scheme, base_authority, base_tail) = split_url(base)?;
    let (scheme, authority, path) = if absolute {
        let (scheme, authority, tail) = split_url(&location)?;
        if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")) {
            return None;
        }
        let path = strip_fragment(tail);
        let path = if path.is_empty() {
            "/".to_owned()
        } else if path.starts_with('?') {
            format!("/{path}")
        } else {
            path.to_owned()
        };
        (scheme.to_owned(), authority.to_owned(), path)
    } else if let Some(rest) = location.strip_prefix("//") {
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority = &rest[..end];
        if authority.is_empty() {
            return None;
        }
        let tail = strip_fragment(&rest[end..]);
        let path = if tail.is_empty() {
            "/".to_owned()
        } else if tail.starts_with('?') {
            format!("/{tail}")
        } else {
            tail.to_owned()
        };
        (base_scheme.to_owned(), authority.to_owned(), path)
    } else if let Some(rest) = location.strip_prefix('/') {
        (
            base_scheme.to_owned(),
            base_authority.to_owned(),
            format!("/{}", strip_fragment(rest)),
        )
    } else if let Some(query) = location.strip_prefix('?') {
        let base_path = strip_fragment(base_tail).split('?').next().unwrap_or("/");
        let base_path = if base_path.is_empty() { "/" } else { base_path };
        (
            base_scheme.to_owned(),
            base_authority.to_owned(),
            format!("{base_path}?{}", strip_fragment(query)),
        )
    } else if location.starts_with('#') {
        (
            base_scheme.to_owned(),
            base_authority.to_owned(),
            strip_fragment(base_tail).to_owned(),
        )
    } else {
        let target = strip_fragment(&location);
        let (relative, query) = match target.split_once('?') {
            Some((path, query)) => (path, Some(query)),
            None => (target, None),
        };
        let base_path = strip_fragment(base_tail).split('?').next().unwrap_or("/");
        let directory = match base_path.rfind('/') {
            Some(at) => &base_path[..=at],
            None => "/",
        };
        let mut joined = join_path(directory, relative);
        if let Some(query) = query {
            joined.push('?');
            joined.push_str(query);
        }
        (base_scheme.to_owned(), base_authority.to_owned(), joined)
    };
    Some(format!("{scheme}://{authority}{path}"))
}

fn join_path(directory: &str, relative: &str) -> String {
    let combined = format!("{directory}{relative}");
    let mut parts: Vec<&str> = Vec::new();
    for part in combined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    let mut path = format!("/{}", parts.join("/"));
    if combined.ends_with('/') && !path.ends_with('/') {
        path.push('/');
    }
    path
}

async fn user_pages<T, F>(
    client: &Outbound,
    api_url: &str,
    token: &str,
    path: &str,
    pick: F,
) -> Option<Vec<T>>
where
    F: Fn(&Value) -> Option<Vec<T>>,
{
    let headers = gh_headers(token);
    let mut items = Vec::new();
    for page in 1..=MAX_PAGES {
        let sep = if path.contains('?') { '&' } else { '?' };
        let url = format!(
            "{}{}{sep}per_page=100&page={page}",
            api_url.trim_end_matches('/'),
            path
        );
        let answer = send_following(client, Method::GET, &url, &headers, None).await?;
        if !answer.status.is_success() {
            return None;
        }
        let body: Value = serde_json::from_slice(&answer.body).ok()?;
        let batch = pick(&body)?;
        let count = batch.len();
        items.extend(batch);
        if count < 100 {
            break;
        }
    }
    Some(items)
}

async fn installation_ids(client: &Outbound, api_url: &str, token: &str) -> Option<Vec<String>> {
    user_pages(client, api_url, token, "/user/installations", |body| {
        let list = body.get("installations")?.as_array()?;
        let mut ids = Vec::with_capacity(list.len());
        for item in list {
            let id = item.get("id")?;
            match id {
                Value::Number(number) => ids.push(number.to_string()),
                Value::String(text) => ids.push(text.clone()),
                _ => return None,
            }
        }
        Some(ids)
    })
    .await
}

async fn user_repos(
    client: &Outbound,
    api_url: &str,
    token: &str,
    installation_id: &str,
) -> Option<Vec<Repo>> {
    let path = format!(
        "/user/installations/{}/repositories",
        encode_uri_component(installation_id)
    );
    user_pages(client, api_url, token, &path, |body| {
        let list = body.get("repositories")?.as_array()?;
        let mut repos = Vec::with_capacity(list.len());
        for item in list {
            let full_name = item.get("full_name")?.as_str()?.to_owned();
            let private = item.get("private").cloned();
            repos.push(Repo { full_name, private });
        }
        Some(repos)
    })
    .await
}

fn access_of(row: &Row, user: &str) -> Result<CanvasAccess, Failure> {
    let owner_id: Option<String> = row.try_get("owner_id")?;
    let link_access: Option<String> = row.try_get("link_access")?;
    let workspace_id: Option<String> = row.try_get("workspace_id")?;
    let member: bool = row.try_get("member")?;
    let workspace_member: bool = row.try_get("workspace_member")?;
    let owned = owner_id.as_deref().is_some_and(|id| !id.is_empty());
    let durable = owned
        && (owner_id.as_deref() == Some(user)
            || member
            || (workspace_id.as_deref().is_some_and(|id| !id.is_empty()) && workspace_member));
    let link_role = matches!(link_access.as_deref(), Some("view" | "comment" | "edit"));
    let has_role = !owned || durable || link_role;
    Ok(if !has_role {
        CanvasAccess::NoAccess
    } else if !durable {
        CanvasAccess::LinkOnly
    } else {
        CanvasAccess::Allowed
    })
}

fn failed(canvas: &str, reason: &str) -> String {
    format!(
        "/c/{}?ghError={}",
        encode_uri_component(canvas),
        encode_uri_component(reason)
    )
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

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> Result<GithubApp, Failure> {
        let database = Arc::new(Database::new("postgres://127.0.0.1:9/x", None)?);
        let client = Outbound::new()?;
        Ok(GithubApp::new(
            database,
            client,
            Config {
                enabled: true,
                slug: "doop-import".into(),
                client_id: Some("Iv1.test".into()),
                client_secret: Some("secret".into()),
                secret: "hmac-secret".into(),
                origin: "https://diazo.test".into(),
                api_url: "https://api.github.test".into(),
                oauth_token_url: "https://github.test/token".into(),
            },
        ))
    }

    fn repo(name: &str, private: Option<bool>) -> Repo {
        Repo {
            full_name: name.into(),
            private: private.map(|value| json!(value)),
        }
    }

    #[test]
    fn signs_and_verifies_states_and_refuses_tampering() -> Result<(), Failure> {
        let app = app()?;
        let find = app.sign_find_state("canvas1", "user1").ok_or("no state")?;
        assert_eq!(
            app.unpack("gh-find", &find, 2),
            Some(vec!["canvas1".into(), "user1".into()])
        );
        assert!(app.unpack("gh-oauth", &find, 2).is_none());
        assert!(app.unpack("gh-find", &format!("{find}x"), 2).is_none());
        let oauth = app.sign_oauth_state("canvas1", "555").ok_or("no state")?;
        assert_eq!(
            app.unpack("gh-oauth", &oauth, 2),
            Some(vec!["canvas1".into(), "555".into()])
        );
        assert!(app.sign_find_state("can.vas", "user").is_none());
        let expired = app.pack("gh-find", &["canvas1", "user1"], now_ms() - 1_000);
        assert!(app.unpack("gh-find", &expired, 2).is_none());
        for garbage in ["", "zz"] {
            let payload = format!("gh-find.canvas1.user1.{garbage}");
            let signed = format!("{payload}.{}", app.sign(&payload));
            assert!(app.unpack("gh-find", &signed, 2).is_none());
        }
        Ok(())
    }

    #[test]
    fn issues_and_redeems_passes_for_the_same_canvas_only() -> Result<(), Failure> {
        let app = app()?;
        let grants = vec![
            Grant {
                installation_id: "123".into(),
                repos: vec![repo("me/site", Some(true))],
            },
            Grant {
                installation_id: "456".into(),
                repos: vec![repo("org/app", Some(false))],
            },
        ];
        let pass = app
            .issue_install_pass("canvas1", &grants, now_ms())
            .ok_or("no pass")?;
        assert!(app.redeem_and_list(&pass, "canvas1").is_some());
        assert!(app.redeem_and_list(&pass, "canvas2").is_none());
        assert!(app.redeem_install_pass(&pass, "canvas1").is_some());
        assert!(
            app.issue_install_pass(
                "canvas1",
                &[Grant {
                    installation_id: "1,2".into(),
                    repos: vec![],
                }],
                now_ms(),
            )
            .is_none()
        );
        assert!(app.issue_install_pass("canvas1", &[], now_ms()).is_none());
        Ok(())
    }

    #[test]
    fn lists_repos_across_grants_once_case_insensitively() -> Result<(), Failure> {
        let grants = vec![
            Grant {
                installation_id: "1".into(),
                repos: vec![repo("me/site", Some(true)), repo("org/app", Some(true))],
            },
            Grant {
                installation_id: "2".into(),
                repos: vec![repo("Me/Site", Some(false)), repo("other/repo", None)],
            },
        ];
        let repos = GithubApp::repos_across(&grants);
        let names: Vec<&str> = repos.iter().map(|repo| repo.full_name.as_str()).collect();
        assert_eq!(names, ["me/site", "org/app", "other/repo"]);
        assert_eq!(repos[0].private, Some(json!(true)));
        assert_eq!(
            serde_json::to_value(&repos[2]).ok(),
            Some(json!({"fullName": "other/repo"}))
        );
        Ok(())
    }

    #[test]
    fn resolves_redirect_locations() {
        let base = "https://api.github.test/user/installations?per_page=100";
        assert_eq!(
            resolve_url(base, "https://other.test/x?y=1#frag").as_deref(),
            Some("https://other.test/x?y=1")
        );
        assert_eq!(
            resolve_url(base, "/v2/installations").as_deref(),
            Some("https://api.github.test/v2/installations")
        );
        assert_eq!(
            resolve_url(base, "//other.test/x").as_deref(),
            Some("https://other.test/x")
        );
        assert_eq!(
            resolve_url(base, "next").as_deref(),
            Some("https://api.github.test/user/next")
        );
        assert_eq!(
            resolve_url(base, "?page=2").as_deref(),
            Some("https://api.github.test/user/installations?page=2")
        );
        assert!(resolve_url(base, "javascript:alert(1)").is_none());
        assert!(resolve_url(base, "ftp://other.test/x").is_none());
        assert_eq!(
            resolve_url(base, "/chemin?back=https://other.test/x").as_deref(),
            Some("https://api.github.test/chemin?back=https://other.test/x")
        );
        assert_eq!(
            resolve_url(base, "/a b?q=c d").as_deref(),
            Some("https://api.github.test/a%20b?q=c%20d")
        );
        assert_eq!(
            resolve_url(base, "https://other.test/a b").as_deref(),
            Some("https://other.test/a%20b")
        );
    }
}
