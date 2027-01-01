//! GitHub App install flow (DIA-65): the signed start/install states, the
//! setup callback that proves which installations the GitHub user may reach
//! through the user token, and the in-memory install pass behind the repo
//! picker. No durable row; the pass lives in this process like on Node.

use std::{
    collections::HashMap,
    error::Error,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::hmac;
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio_postgres::Row;

use crate::{
    automation_engine::encode_uri_component,
    database::{Database, reasons},
    outbound::Outbound,
    session::now_ms,
};

type Failure = Box<dyn Error + Send + Sync>;

const ACCESS: &str = include_str!("../queries/canvas_access.sql");
const STATE_TTL_MS: i64 = 15 * 60_000;
const MAX_PAGES: usize = 5;
const MAX_PASS_INSTALLATIONS: usize = 10;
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
    private: bool,
}

#[derive(Clone)]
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
        let expiry = body[body.len() - 1].parse::<f64>().unwrap_or(f64::NAN);
        if expiry < now_ms() as f64 {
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

    fn redeem_install_pass(&self, pass: &str, canvas: &str) -> Option<Vec<Grant>> {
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

    pub fn repos_across(grants: &[Grant]) -> Vec<Repo> {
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
        let answer = self
            .client
            .send(
                axum::http::Method::POST,
                &self.config.oauth_token_url,
                &[
                    ("accept", "application/json"),
                    ("content-type", "application/json"),
                    ("user-agent", "doop-import"),
                ],
                Some(payload.as_bytes()),
                OUTBOUND_TIMEOUT,
            )
            .await
            .ok()?;
        if !answer.status.is_success() {
            return None;
        }
        let body: Value = serde_json::from_slice(&answer.body).ok()?;
        body.get("access_token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .map(str::to_owned)
    }

    fn gh_headers(token: &str) -> [(String, String); 4] {
        [
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                "accept".to_owned(),
                "application/vnd.github+json".to_owned(),
            ),
            ("x-github-api-version".to_owned(), "2022-11-28".to_owned()),
            ("user-agent".to_owned(), "doop-import".to_owned()),
        ]
    }

    async fn user_pages<T, F>(&self, token: &str, path: &str, pick: F) -> Option<Vec<T>>
    where
        F: Fn(&Value) -> Option<Vec<T>>,
    {
        let mut items = Vec::new();
        let headers = Self::gh_headers(token);
        let header_refs: Vec<(&str, &str)> = headers
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        for page in 1..=MAX_PAGES {
            let sep = if path.contains('?') { '&' } else { '?' };
            let url = format!(
                "{}{}{sep}per_page=100&page={page}",
                self.config.api_url.trim_end_matches('/'),
                path
            );
            let answer = self
                .client
                .send(
                    axum::http::Method::GET,
                    &url,
                    &header_refs,
                    None,
                    OUTBOUND_TIMEOUT,
                )
                .await
                .ok()?;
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

    async fn installation_ids(&self, token: &str) -> Option<Vec<String>> {
        self.user_pages(token, "/user/installations", |body| {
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

    async fn user_repos(&self, token: &str, installation_id: &str) -> Option<Vec<Repo>> {
        let path = format!(
            "/user/installations/{}/repositories",
            encode_uri_component(installation_id)
        );
        self.user_pages(token, &path, |body| {
            let list = body.get("repositories")?.as_array()?;
            let mut repos = Vec::with_capacity(list.len());
            for item in list {
                let full_name = item.get("full_name")?.as_str()?.to_owned();
                let private = item.get("private").and_then(Value::as_bool)?;
                repos.push(Repo { full_name, private });
            }
            Some(repos)
        })
        .await
    }

    pub async fn user_access(&self, code: &str, only: Option<&[String]>) -> Option<Vec<Grant>> {
        let token = self.user_token(code).await?;
        let ids = self.installation_ids(&token).await?;
        let chosen: Vec<String> = ids
            .into_iter()
            .filter(|id| only.is_none_or(|only| only.contains(id)))
            .take(MAX_PASS_INSTALLATIONS)
            .collect();
        let mut grants = Vec::new();
        for installation_id in &chosen {
            if let Some(repos) = self.user_repos(&token, installation_id).await {
                grants.push(Grant {
                    installation_id: installation_id.clone(),
                    repos,
                });
            }
        }
        if !chosen.is_empty() && grants.is_empty() {
            None
        } else {
            Some(grants)
        }
    }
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
        Ok(())
    }

    #[test]
    fn issues_and_redeems_passes_for_the_same_canvas_only() -> Result<(), Failure> {
        let app = app()?;
        let grants = vec![
            Grant {
                installation_id: "123".into(),
                repos: vec![Repo {
                    full_name: "me/site".into(),
                    private: true,
                }],
            },
            Grant {
                installation_id: "456".into(),
                repos: vec![Repo {
                    full_name: "org/app".into(),
                    private: false,
                }],
            },
        ];
        let pass = app
            .issue_install_pass("canvas1", &grants, now_ms())
            .ok_or("no pass")?;
        assert!(app.redeem_and_list(&pass, "canvas1").is_some());
        assert!(app.redeem_and_list(&pass, "canvas2").is_none());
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
                repos: vec![
                    Repo {
                        full_name: "me/site".into(),
                        private: true,
                    },
                    Repo {
                        full_name: "org/app".into(),
                        private: true,
                    },
                ],
            },
            Grant {
                installation_id: "2".into(),
                repos: vec![
                    Repo {
                        full_name: "Me/Site".into(),
                        private: false,
                    },
                    Repo {
                        full_name: "other/repo".into(),
                        private: true,
                    },
                ],
            },
        ];
        let repos = GithubApp::repos_across(&grants);
        let names: Vec<&str> = repos.iter().map(|repo| repo.full_name.as_str()).collect();
        assert_eq!(names, ["me/site", "org/app", "other/repo"]);
        assert!(repos[0].private);
        Ok(())
    }
}
