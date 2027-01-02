//! Connections with other services (ADR 0017, DIA-65):
//! `GET /api/integrations`, `POST /api/integrations/meta/start`, the desktop
//! OAuth relay on `GET /api/integrations/<provider>/callback`,
//! `GET /api/github/app`, and the writes of the `integrations` table: the
//! Meta OAuth round trip (`callback`, `complete`), Meta disconnect, the
//! Linear personal key (`token`) and its disconnect. Outbound calls use the
//! HTTPS client in `outbound.rs`; any doubt before a call or a write goes
//! back to Node, never after.

use std::{error::Error, sync::Arc, time::Duration};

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
    automation_engine::encode_uri_component,
    database::{Database, Param, Value as DbValue, reasons},
    express_route,
    github_app::{self, CanvasAccess, GithubApp},
    json::Json,
    linear_oauth::{self, FinishOutcome as LinearFinish, LinearOAuth, StartError as LinearStart},
    node::{AWAY, Node},
    outbound::Outbound,
    preferences::fail,
    secret_box::SecretBox,
    session::{Sessions, now_ms},
    slack_oauth::{self, FinishOutcome, SlackOAuth, StartError},
    workspaces::random_id,
};

type Failure = Box<dyn Error + Send + Sync>;

enum ConnectError {
    Refused(String),
    Gone,
}

struct Identity {
    name: String,
    accounts: Vec<Value>,
}

struct LinearFailure {
    status: StatusCode,
    message: &'static str,
}

impl LinearFailure {
    fn new(status: u16, message: &'static str) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            message,
        }
    }
}

struct Account {
    name: String,
}

const INTEGRATION: &str = include_str!("../queries/connection_integration_get.sql");
const LINEAR_INSTALL: &str = include_str!("../queries/connection_linear_install.sql");
const SLACK_INSTALL: &str = include_str!("../queries/connection_slack_install.sql");
const UPSERT_META: &str = include_str!("../queries/connection_integration_upsert_meta.sql");
const UPSERT_LINEAR: &str = include_str!("../queries/connection_integration_upsert_linear.sql");
const DELETE_INTEGRATION: &str = include_str!("../queries/connection_integration_delete.sql");
const USER_EXISTS: &str = include_str!("../queries/connection_user_exists.sql");
const RESEAL_CANDIDATES: &str =
    include_str!("../queries/connection_integration_reseal_candidates.sql");
const RESEAL: &str = include_str!("../queries/connection_integration_reseal.sql");

const DESKTOP_PREFIX: &str = "desktop~";
const DESKTOP_CONNECT_PATH: &str = "/desktop/connect";
const META_STATE_TTL_MS: i64 = 15 * 60_000;
const META_DIALOG: &str = "https://www.facebook.com/v21.0/dialog/oauth";
const OUTBOUND_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_AD_ACCOUNT_PAGES: usize = 5;

const OAUTH_PROVIDERS: [&str; 3] = ["meta", "linear", "slack"];

pub struct Config {
    /// `BETTER_AUTH_SECRET`: signs the Meta OAuth state.
    pub secret: String,
    /// `BETTER_AUTH_URL`: the public origin of the callback.
    pub origin: String,
    pub meta_app_id: Option<String>,
    pub meta_app_secret: Option<String>,
    pub meta_api_url: String,
    pub linear_api_url: String,
    pub linear_token_url: String,
    pub linear_client_id: Option<String>,
    pub linear_client_secret: Option<String>,
    pub linear_configured: bool,
    pub slack_configured: bool,
    pub slack_client_id: Option<String>,
    pub slack_client_secret: Option<String>,
    pub slack_api_url: String,
    pub github_app_enabled: bool,
    pub github_app_slug: String,
    pub github_client_id: Option<String>,
    pub github_client_secret: Option<String>,
    pub github_api_url: String,
    pub github_oauth_token_url: String,
    pub secrets_config: String,
}

pub struct Connections {
    database: Arc<Database>,
    sessions: Sessions,
    node: Arc<Node>,
    config: Config,
    secrets: SecretBox,
    outbound: Outbound,
    github: GithubApp,
    linear: LinearOAuth,
    slack: SlackOAuth,
}

/// What is asked for, on a path this server may answer.
#[derive(Debug, PartialEq, Eq)]
pub enum Asked {
    Status,
    MetaStart,
    MetaCallback,
    MetaComplete,
    MetaDisconnect,
    LinearToken,
    LinearAgentStart,
    LinearAgentCallback,
    LinearAgentComplete,
    LinearDisconnect,
    SlackStart,
    SlackCallback,
    SlackComplete,
    SlackDisconnect,
    GithubApp,
    GithubStart(String),
    GithubInstall(String),
    GithubSetup,
    GithubRepos(String),
    GithubConnect(String),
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
        (&Method::GET, [api, integrations, meta, callback])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(meta, "meta")
                && literal(callback, "callback") =>
        {
            Some(Asked::MetaCallback)
        }
        (&Method::POST, [api, integrations, meta, complete])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(meta, "meta")
                && literal(complete, "complete") =>
        {
            Some(Asked::MetaComplete)
        }
        (&Method::DELETE, [api, integrations, meta])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(meta, "meta") =>
        {
            Some(Asked::MetaDisconnect)
        }
        (&Method::POST, [api, integrations, linear, token])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(linear, "linear")
                && literal(token, "token") =>
        {
            Some(Asked::LinearToken)
        }
        (&Method::POST, [api, integrations, linear, start])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(linear, "linear")
                && literal(start, "start") =>
        {
            Some(Asked::LinearAgentStart)
        }
        (&Method::GET, [api, integrations, linear, callback])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(linear, "linear")
                && literal(callback, "callback") =>
        {
            Some(Asked::LinearAgentCallback)
        }
        (&Method::POST, [api, integrations, linear, complete])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(linear, "linear")
                && literal(complete, "complete") =>
        {
            Some(Asked::LinearAgentComplete)
        }
        (&Method::DELETE, [api, integrations, linear])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(linear, "linear") =>
        {
            Some(Asked::LinearDisconnect)
        }
        (&Method::POST, [api, integrations, slack, start])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(slack, "slack")
                && literal(start, "start") =>
        {
            Some(Asked::SlackStart)
        }
        (&Method::GET, [api, integrations, slack, callback])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(slack, "slack")
                && literal(callback, "callback") =>
        {
            Some(Asked::SlackCallback)
        }
        (&Method::POST, [api, integrations, slack, complete])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(slack, "slack")
                && literal(complete, "complete") =>
        {
            Some(Asked::SlackComplete)
        }
        (&Method::DELETE, [api, integrations, slack])
            if literal(api, "api")
                && literal(integrations, "integrations")
                && literal(slack, "slack") =>
        {
            Some(Asked::SlackDisconnect)
        }
        (&Method::GET, [api, github, app])
            if literal(api, "api") && literal(github, "github") && literal(app, "app") =>
        {
            Some(Asked::GithubApp)
        }
        (&Method::POST, [api, canvases, canvas, github, app, start])
            if literal(api, "api")
                && literal(canvases, "canvases")
                && literal(github, "github")
                && literal(app, "app")
                && literal(start, "start") =>
        {
            Some(Asked::GithubStart(express_route::param(canvas)?))
        }
        (&Method::GET, [api, canvases, canvas, github, app, install])
            if literal(api, "api")
                && literal(canvases, "canvases")
                && literal(github, "github")
                && literal(app, "app")
                && literal(install, "install") =>
        {
            Some(Asked::GithubInstall(express_route::param(canvas)?))
        }
        (&Method::GET, [api, github, app, setup])
            if literal(api, "api")
                && literal(github, "github")
                && literal(app, "app")
                && literal(setup, "setup") =>
        {
            Some(Asked::GithubSetup)
        }
        (&Method::GET, [api, canvases, canvas, github, app, repos])
            if literal(api, "api")
                && literal(canvases, "canvases")
                && literal(github, "github")
                && literal(app, "app")
                && literal(repos, "repos") =>
        {
            Some(Asked::GithubRepos(express_route::param(canvas)?))
        }
        (&Method::POST, [api, canvases, canvas, github])
            if literal(api, "api")
                && literal(canvases, "canvases")
                && literal(github, "github") =>
        {
            Some(Asked::GithubConnect(express_route::param(canvas)?))
        }
        _ => None,
    }
}

impl Connections {
    pub fn new(
        database: Arc<Database>,
        sessions: Sessions,
        node: Arc<Node>,
        config: Config,
    ) -> Result<Self, &'static str> {
        let secrets = SecretBox::new(&config.secrets_config)?;
        let outbound = Outbound::new().map_err(|_| "could not build the HTTPS client")?;
        let github = GithubApp::new(
            Arc::clone(&database),
            outbound.clone(),
            github_app::Config {
                enabled: config.github_app_enabled,
                slug: config.github_app_slug.clone(),
                client_id: config.github_client_id.clone(),
                client_secret: config.github_client_secret.clone(),
                secret: config.secret.clone(),
                origin: config.origin.clone(),
                api_url: config.github_api_url.clone(),
                oauth_token_url: config.github_oauth_token_url.clone(),
            },
        );
        let linear = LinearOAuth::new(
            Arc::clone(&database),
            outbound.clone(),
            Arc::clone(&node),
            linear_oauth::Config {
                enabled: config.linear_configured,
                client_id: config.linear_client_id.clone(),
                client_secret: config.linear_client_secret.clone(),
                origin: config.origin.clone(),
                api_url: config.linear_api_url.clone(),
                token_url: config.linear_token_url.clone(),
            },
        );
        let slack = SlackOAuth::new(
            Arc::clone(&database),
            outbound.clone(),
            Arc::clone(&node),
            slack_oauth::Config {
                enabled: config.slack_configured,
                client_id: config.slack_client_id.clone(),
                client_secret: config.slack_client_secret.clone(),
                origin: config.origin.clone(),
                api_url: config.slack_api_url.clone(),
            },
        );
        Ok(Self {
            database,
            sessions,
            node,
            config,
            secrets,
            outbound,
            github,
            linear,
            slack,
        })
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
        redirect(&location, headers, false, true)
    }

    /// Answers a request this server owns, or `None` to leave it to Node.
    pub async fn answer(
        &self,
        asked: Asked,
        user: &str,
        headers: &HeaderMap,
        uri: &Uri,
        body: &[u8],
    ) -> Option<Response> {
        match asked {
            Asked::Status => self.status(user, headers).await,
            Asked::MetaStart => self.meta_start(user, headers, body).await,
            Asked::MetaCallback => Some(self.meta_callback(user, headers, uri).await),
            Asked::MetaComplete => self.meta_complete(user, headers, body).await,
            Asked::MetaDisconnect => Some(self.meta_disconnect(user, headers).await),
            Asked::LinearToken => self.linear_token(user, headers, body).await,
            Asked::LinearAgentStart => self.linear_agent_start(user, headers, body).await,
            Asked::LinearAgentCallback => self.linear_agent_callback(user, headers, uri).await,
            Asked::LinearAgentComplete => self.linear_agent_complete(user, headers, body).await,
            Asked::LinearDisconnect => Some(self.linear_disconnect(user, headers).await),
            Asked::SlackStart => self.slack_start(user, headers, body).await,
            Asked::SlackCallback => self.slack_callback(user, headers, uri).await,
            Asked::SlackComplete => self.slack_complete(user, headers, body).await,
            Asked::SlackDisconnect => Some(self.slack_disconnect(user, headers).await),
            Asked::GithubApp => self.github_app(headers).await,
            Asked::GithubStart(canvas) => self.github_start(user, &canvas, headers).await,
            Asked::GithubInstall(canvas) => self.github_install(user, &canvas, headers).await,
            Asked::GithubSetup => Some(self.github_setup(headers, uri).await),
            Asked::GithubRepos(canvas) => self.github_repos(user, &canvas, headers, uri).await,
            Asked::GithubConnect(canvas) => self.github_connect(user, &canvas, headers, body).await,
        }
    }

    async fn status(&self, user: &str, headers: &HeaderMap) -> Option<Response> {
        let status = match self.build_status(user).await {
            Ok(status) => status,
            Err(error) => {
                eprintln!("connections left to node: {}", reasons(&*error));
                return None;
            }
        };
        let json = Json::of(&status).await.ok()?;
        Some(json.answer(headers).await)
    }

    async fn build_status(&self, user: &str) -> Result<Value, Failure> {
        let meta = self
            .database
            .owned_rows(INTEGRATION, &[user, "meta"])
            .await?;
        let linear = self
            .database
            .owned_rows(INTEGRATION, &[user, "linear"])
            .await?;
        let linear_agent = self.database.owned_rows(LINEAR_INSTALL, &[user]).await?;
        let slack = self.database.owned_rows(SLACK_INSTALL, &[user]).await?;
        self.status_of(
            meta.first(),
            linear.first(),
            linear_agent.first(),
            slack.first(),
        )
    }

    /// `res.json(await statusFor(user))` after a write: no 304, and a read
    /// failure never goes back to Node once the write is committed.
    async fn respond_status(&self, user: &str, headers: &HeaderMap) -> Response {
        match self.build_status(user).await {
            Ok(status) => match Json::of(&status).await {
                Ok(json) => json.changed_status(headers, StatusCode::OK).await,
                Err(_) => fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
            },
            Err(_) => fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
        }
    }

    async fn meta_callback(&self, user: &str, headers: &HeaderMap, uri: &Uri) -> Response {
        let query = callback_query(uri.query().unwrap_or(""));
        let to = self.finish_meta(user, &query).await;
        match redirect(&to, headers, true, false) {
            Some(response) => response,
            None => {
                fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not redirect",
                )
                .await
            }
        }
    }

    async fn meta_complete(
        &self,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Option<Response> {
        let parsed = json_body(headers, body)?;
        let mut query = Vec::new();
        if let Some(Value::Object(root)) = parsed
            && let Some(Value::Object(inner)) = root.get("query")
        {
            for (key, value) in inner {
                if let Value::String(value) = value {
                    query.push((key.clone(), value.clone()));
                }
            }
        }
        if let Some((_, state)) = query.iter_mut().find(|(key, _)| key == "state")
            && let Some(plain) = state.strip_prefix(DESKTOP_PREFIX)
        {
            *state = plain.to_owned();
        }
        let to = self.finish_meta(user, &query).await;
        let json = Json::of(&json!({ "to": to })).await.ok()?;
        let mut response = json.changed_status(headers, StatusCode::OK).await;
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        Some(response)
    }

    async fn finish_meta(&self, user: &str, query: &[(String, String)]) -> String {
        let failed =
            |reason: &str| format!("/integrations?metaError={}", encode_uri_component(reason));
        let state = query_value(query, "state").unwrap_or("");
        let Some(state_user) = verify_meta_state(state, &self.config.secret, now_ms()) else {
            return failed("the Meta handoff expired — try connecting again");
        };
        if state_user != user {
            return failed("the Meta handoff expired — try connecting again");
        }
        let Some(code) = query_value(query, "code").filter(|code| !code.is_empty()) else {
            let reason = query_value(query, "error_description")
                .or_else(|| query_value(query, "error"))
                .unwrap_or("Meta sent no code back");
            return failed(reason);
        };
        match self.meta_connect(user, code).await {
            Ok(()) => "/integrations?meta=connected".to_owned(),
            Err(ConnectError::Refused(message)) => failed(&message),
            Err(ConnectError::Gone) => failed("this account was deleted"),
        }
    }

    async fn meta_connect(&self, user: &str, code: &str) -> Result<(), ConnectError> {
        let app_id = self.config.meta_app_id.clone().unwrap_or_default();
        let app_secret = self.config.meta_app_secret.clone().unwrap_or_default();
        let redirect_uri = format!("{}/api/integrations/meta/callback", self.config.origin);
        let short = self
            .meta_graph(
                "/oauth/access_token",
                &[
                    ("client_id", app_id.as_str()),
                    ("client_secret", app_secret.as_str()),
                    ("redirect_uri", redirect_uri.as_str()),
                    ("code", code),
                ],
                None,
            )
            .await
            .map_err(ConnectError::Refused)?;
        let short_token = js_string_of(short.get("access_token"));
        let long = self
            .meta_graph(
                "/oauth/access_token",
                &[
                    ("grant_type", "fb_exchange_token"),
                    ("client_id", app_id.as_str()),
                    ("client_secret", app_secret.as_str()),
                    ("fb_exchange_token", short_token.as_str()),
                ],
                None,
            )
            .await
            .map_err(ConnectError::Refused)?;
        let Some(token) = long
            .get("access_token")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            return Err(ConnectError::Refused("Meta sent no token back".to_owned()));
        };
        let expires_at = match long.get("expires_in") {
            Some(value) if js_truthy(value) => {
                let seconds = match value {
                    Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
                    Value::String(text) => text.parse::<f64>().unwrap_or(f64::NAN),
                    _ => f64::NAN,
                };
                let expires = now_ms() as f64 + seconds * 1000.0;
                if expires.is_finite() {
                    Some(expires.trunc() as i64)
                } else {
                    None
                }
            }
            _ => None,
        };
        let identity = self
            .meta_identity(&token)
            .await
            .map_err(ConnectError::Refused)?;
        let sealed = self
            .secrets
            .seal(&token)
            .map_err(|reason| ConnectError::Refused(reason.to_owned()))?;
        let id = random_id::<8>().map_err(|error| ConnectError::Refused(error.to_string()))?;
        let now = now_ms();
        let accounts = Value::Array(identity.accounts).to_string();
        let params = vec![
            Param::Text(id),
            Param::Text(user.to_owned()),
            Param::Text(sealed),
            Param::NullableBigint(expires_at),
            Param::NullableText(Some(identity.name)),
            Param::Text(accounts),
            Param::Bigint(now),
            Param::Bigint(now),
        ];
        self.database
            .write_owned_steps(&[(UPSERT_META, params)])
            .await
            .map_err(|error| ConnectError::Refused(reasons(&*error)))?;
        if self
            .account_gone(user)
            .await
            .map_err(ConnectError::Refused)?
        {
            let _ = self.delete_integration(user, "meta").await;
            return Err(ConnectError::Gone);
        }
        Ok(())
    }

    async fn meta_graph(
        &self,
        path: &str,
        params: &[(&str, &str)],
        token: Option<&str>,
    ) -> Result<Value, String> {
        let mut pairs: Vec<(&str, &str)> = params.to_vec();
        if let Some(token) = token {
            pairs.push(("access_token", token));
        }
        let url = format!(
            "{}{}?{}",
            self.config.meta_api_url.trim_end_matches('/'),
            path,
            form_pairs(pairs)
        );
        let answer = self
            .outbound
            .send(Method::GET, &url, &[], None, OUTBOUND_TIMEOUT)
            .await
            .map_err(|_| "Meta could not be reached".to_owned())?;
        let body: Value = serde_json::from_slice(&answer.body).unwrap_or_else(|_| json!({}));
        let error = body.get("error");
        if !answer.status.is_success() || error.is_some_and(js_truthy) {
            let message = error
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("Meta responded {}", answer.status.as_u16()));
            return Err(message);
        }
        Ok(body)
    }

    async fn meta_identity(&self, token: &str) -> Result<Identity, String> {
        let me = self
            .meta_graph("/me", &[("fields", "name")], Some(token))
            .await?;
        let name = match me.get("name") {
            Some(Value::String(name)) => name.clone(),
            Some(Value::Null) | None => "Meta account".to_owned(),
            Some(other) => js_display(other),
        };
        let mut accounts = Vec::new();
        let mut after: Option<String> = None;
        for _ in 0..MAX_AD_ACCOUNT_PAGES {
            let mut params = vec![("fields", "name,account_id"), ("limit", "100")];
            if let Some(value) = after.as_deref() {
                params.push(("after", value));
            }
            let page = self
                .meta_graph("/me/adaccounts", &params, Some(token))
                .await?;
            let Some(data) = page.get("data").and_then(Value::as_array) else {
                return Err("res.data is not iterable".to_owned());
            };
            for account in data {
                if account.is_null() {
                    return Err("Cannot read properties of null (reading 'id')".to_owned());
                }
                let id = js_string_of(account.get("id"));
                let account_id = account
                    .get("account_id")
                    .map(js_display)
                    .unwrap_or_else(|| "undefined".to_owned());
                let name = match account.get("name") {
                    Some(value) if js_truthy(value) => js_display(value),
                    _ => format!("Account {account_id}"),
                };
                let mut entry = Map::new();
                entry.insert("id".to_owned(), Value::String(id));
                entry.insert("name".to_owned(), Value::String(name));
                accounts.push(Value::Object(entry));
            }
            let next = page
                .get("paging")
                .and_then(|paging| paging.get("next"))
                .is_some_and(js_truthy);
            if !next {
                break;
            }
            after = page
                .get("paging")
                .and_then(|paging| paging.get("cursors"))
                .and_then(|cursors| cursors.get("after"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            if after.is_none() {
                break;
            }
        }
        Ok(Identity { name, accounts })
    }

    async fn meta_disconnect(&self, user: &str, headers: &HeaderMap) -> Response {
        match self.delete_integration(user, "meta").await {
            Ok(()) => self.respond_status(user, headers).await,
            Err(_) => fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
        }
    }

    async fn linear_agent_start(
        &self,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Option<Response> {
        let desktop = wants_desktop(headers, body)?;
        match self.linear.start(user).await {
            Ok(url) => {
                let url = if desktop { mark_desktop(&url)? } else { url };
                let json = Json::of(&json!({ "url": url })).await.ok()?;
                Some(json.changed_status(headers, StatusCode::OK).await)
            }
            Err(LinearStart::NotConfigured) => Some(
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "The Linear agent is not configured on this server.",
                )
                .await,
            ),
            Err(LinearStart::Unavailable) => None,
        }
    }

    async fn linear_agent_callback(
        &self,
        user: &str,
        headers: &HeaderMap,
        uri: &Uri,
    ) -> Option<Response> {
        let query = callback_query(uri.query().unwrap_or(""));
        let to = self.finish_linear(user, &query).await?;
        match redirect(&to, headers, true, false) {
            Some(response) => Some(response),
            None => Some(
                fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not redirect",
                )
                .await,
            ),
        }
    }

    async fn linear_agent_complete(
        &self,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Option<Response> {
        let parsed = json_body(headers, body)?;
        let mut query = Vec::new();
        if let Some(Value::Object(root)) = parsed
            && let Some(Value::Object(inner)) = root.get("query")
        {
            for (key, value) in inner {
                if let Value::String(value) = value {
                    query.push((key.clone(), value.clone()));
                }
            }
        }
        if let Some((_, state)) = query.iter_mut().find(|(key, _)| key == "state")
            && let Some(plain) = state.strip_prefix(DESKTOP_PREFIX)
        {
            *state = plain.to_owned();
        }
        let to = self.finish_linear(user, &query).await?;
        let json = Json::of(&json!({ "to": to })).await.ok()?;
        let mut response = json.changed_status(headers, StatusCode::OK).await;
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        Some(response)
    }

    async fn finish_linear(&self, user: &str, query: &[(String, String)]) -> Option<String> {
        let state = query_value(query, "state").unwrap_or("");
        let code = query_value(query, "code").unwrap_or("");
        match self.linear.finish(user, state, code).await {
            LinearFinish::Done => Some("/integrations?linear=connected".to_owned()),
            LinearFinish::Refused(message) => Some(format!(
                "/integrations?linearError={}",
                encode_uri_component(&message)
            )),
            LinearFinish::Unavailable => None,
        }
    }

    async fn linear_token(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Option<Response> {
        let parsed = json_body(headers, body)?;
        let token = match parsed {
            Some(Value::Object(root)) => match root.get("token") {
                Some(Value::String(token)) => trim_js(token).to_owned(),
                _ => {
                    return Some(
                        fail(
                            headers,
                            StatusCode::BAD_REQUEST,
                            "Enter a Linear personal API key.",
                        )
                        .await,
                    );
                }
            },
            _ => {
                return Some(
                    fail(
                        headers,
                        StatusCode::BAD_REQUEST,
                        "Enter a Linear personal API key.",
                    )
                    .await,
                );
            }
        };
        if !valid_linear_key(&token) {
            return Some(
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "Enter a valid Linear personal API key.",
                )
                .await,
            );
        }
        match self.linear_connect(user, &token).await {
            Ok(()) => Some(self.respond_status(user, headers).await),
            Err(failure) => Some(fail(headers, failure.status, failure.message).await),
        }
    }

    async fn linear_connect_identity(
        &self,
        token: &str,
    ) -> Result<(Account, Account), LinearFailure> {
        let query = "query DoopConnection { viewer { id name } organization { id name } }";
        let payload = json!({ "query": query, "variables": {} }).to_string();
        let answer = self
            .outbound
            .send(
                Method::POST,
                &self.config.linear_api_url,
                &[
                    ("authorization", token),
                    ("content-type", "application/json"),
                ],
                Some(payload.as_bytes()),
                OUTBOUND_TIMEOUT,
            )
            .await
            .map_err(|_| LinearFailure::new(502, "Could not reach Linear. Try again."))?;
        let (viewer, organization) = linear_identity(answer.status, &answer.body)?;
        Ok((viewer, organization))
    }

    async fn linear_connect(&self, user: &str, token: &str) -> Result<(), LinearFailure> {
        let (viewer, organization) = self.linear_connect_identity(token).await?;
        let sealed = self.secrets.seal(token).map_err(|_| {
            LinearFailure::new(500, "The connection could not be saved. Try again.")
        })?;
        let id = random_id::<8>().map_err(|_| {
            LinearFailure::new(500, "The connection could not be saved. Try again.")
        })?;
        let now = now_ms();
        let params = vec![
            Param::Text(id),
            Param::Text(user.to_owned()),
            Param::Text(sealed),
            Param::Text(format!("{} · {}", viewer.name, organization.name)),
            Param::Bigint(now),
        ];
        self.database
            .write_owned_steps(&[(UPSERT_LINEAR, params)])
            .await
            .map_err(|_| {
                LinearFailure::new(500, "The connection could not be saved. Try again.")
            })?;
        match self.account_gone(user).await {
            Ok(true) => {
                let _ = self.delete_integration(user, "linear").await;
                Err(LinearFailure::new(500, "this account was deleted"))
            }
            Ok(false) => Ok(()),
            Err(_) => Err(LinearFailure::new(
                500,
                "The connection could not be saved. Try again.",
            )),
        }
    }

    async fn linear_disconnect(&self, user: &str, headers: &HeaderMap) -> Response {
        if self.node.linear_agent_disconnect(user).await.is_err() {
            return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
        }
        if self.delete_integration(user, "linear").await.is_err() {
            return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
        }
        self.respond_status(user, headers).await
    }

    async fn delete_integration(&self, user: &str, provider: &str) -> Result<(), Failure> {
        self.database
            .write(
                DELETE_INTEGRATION,
                &[DbValue::Text(user), DbValue::Text(provider)],
            )
            .await
            .map(|_| ())
    }

    async fn account_gone(&self, user: &str) -> Result<bool, String> {
        match self.database.owned_rows(USER_EXISTS, &[user]).await {
            Ok(rows) => Ok(rows.is_empty()),
            Err(error) => Err(reasons(&*error)),
        }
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

    async fn slack_start(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Option<Response> {
        let desktop = wants_desktop(headers, body)?;
        match self.slack.start(user).await {
            Ok(url) => {
                let url = if desktop { mark_desktop(&url)? } else { url };
                let json = Json::of(&json!({ "url": url })).await.ok()?;
                Some(json.changed_status(headers, StatusCode::OK).await)
            }
            Err(StartError::NotConfigured) => Some(
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "The Slack agent is not configured on this server.",
                )
                .await,
            ),
            Err(StartError::Unavailable) => None,
        }
    }

    async fn slack_callback(&self, user: &str, headers: &HeaderMap, uri: &Uri) -> Option<Response> {
        let query = callback_query(uri.query().unwrap_or(""));
        let to = self.finish_slack(user, &query).await?;
        match redirect(&to, headers, true, false) {
            Some(response) => Some(response),
            None => Some(
                fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not redirect",
                )
                .await,
            ),
        }
    }

    async fn slack_complete(
        &self,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Option<Response> {
        let parsed = json_body(headers, body)?;
        let mut query = Vec::new();
        if let Some(Value::Object(root)) = parsed
            && let Some(Value::Object(inner)) = root.get("query")
        {
            for (key, value) in inner {
                if let Value::String(value) = value {
                    query.push((key.clone(), value.clone()));
                }
            }
        }
        if let Some((_, state)) = query.iter_mut().find(|(key, _)| key == "state")
            && let Some(plain) = state.strip_prefix(DESKTOP_PREFIX)
        {
            *state = plain.to_owned();
        }
        let to = self.finish_slack(user, &query).await?;
        let json = Json::of(&json!({ "to": to })).await.ok()?;
        let mut response = json.changed_status(headers, StatusCode::OK).await;
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        Some(response)
    }

    async fn finish_slack(&self, user: &str, query: &[(String, String)]) -> Option<String> {
        let state = query_value(query, "state").unwrap_or("");
        let code = query_value(query, "code").unwrap_or("");
        match self.slack.finish(user, state, code).await {
            FinishOutcome::Done => Some("/integrations?slack=connected".to_owned()),
            FinishOutcome::Refused(message) => Some(format!(
                "/integrations?slackError={}",
                encode_uri_component(&message)
            )),
            FinishOutcome::Unavailable => None,
        }
    }

    async fn slack_disconnect(&self, user: &str, headers: &HeaderMap) -> Response {
        if self.node.slack_agent_disconnect(user).await.is_err() {
            return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
        }
        self.respond_status(user, headers).await
    }

    async fn github_app(&self, headers: &HeaderMap) -> Option<Response> {
        let value = json!({
            "enabled": self.config.github_app_enabled,
            "slug": self.config.github_app_slug,
        });
        let json = Json::of(&value).await.ok()?;
        Some(json.answer(headers).await)
    }

    /// `requireDurableCanvas` on Node: `None` leaves the request to Node,
    /// `Some(Err)` is the refusal Node would send, `Some(Ok)` lets it through.
    async fn github_canvas(
        &self,
        user: &str,
        canvas: &str,
        headers: &HeaderMap,
    ) -> Option<Result<(), Response>> {
        match self.github.durable_canvas(user, canvas).await {
            CanvasAccess::Unavailable => None,
            CanvasAccess::Allowed => Some(Ok(())),
            CanvasAccess::NotFound => {
                Some(Err(fail(headers, StatusCode::NOT_FOUND, "not found").await))
            }
            CanvasAccess::NoAccess => Some(Err(fail(
                headers,
                StatusCode::FORBIDDEN,
                "this canvas is private — ask the owner for access",
            )
            .await)),
            CanvasAccess::LinkOnly => Some(Err(fail(
                headers,
                StatusCode::FORBIDDEN,
                "sync keys are managed by the owner and invited members",
            )
            .await)),
        }
    }

    async fn github_start(
        &self,
        user: &str,
        canvas: &str,
        headers: &HeaderMap,
    ) -> Option<Response> {
        match self.github_canvas(user, canvas, headers).await? {
            Ok(()) => {}
            Err(response) => return Some(response),
        }
        if !self.github.enabled() {
            return Some(
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "the GitHub App is not configured",
                )
                .await,
            );
        }
        let state = self.github.sign_find_state(canvas, user)?;
        let url = self.github.oauth_bounce_url(&state);
        let json = Json::of(&json!({ "url": url })).await.ok()?;
        Some(json.changed_status(headers, StatusCode::OK).await)
    }

    async fn github_install(
        &self,
        user: &str,
        canvas: &str,
        headers: &HeaderMap,
    ) -> Option<Response> {
        match self.github_canvas(user, canvas, headers).await? {
            Ok(()) => {}
            Err(response) => return Some(response),
        }
        if !self.github.enabled() {
            return Some(
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "the GitHub App is not configured",
                )
                .await,
            );
        }
        let state = self.github.sign_install_state(canvas, user)?;
        let location = self.github.install_url(&state);
        redirect(&location, headers, true, false)
    }

    async fn github_setup(&self, headers: &HeaderMap, uri: &Uri) -> Response {
        let raw = uri.query().unwrap_or("");
        let state = query_js_string(raw, "state");
        let code = query_js_string(raw, "code");
        let installation = query_js_string(raw, "installation_id");
        let location = self.github.setup(&state, &code, &installation).await;
        match redirect(&location, headers, true, false) {
            Some(response) => response,
            None => {
                fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not redirect",
                )
                .await
            }
        }
    }

    async fn github_repos(
        &self,
        user: &str,
        canvas: &str,
        headers: &HeaderMap,
        uri: &Uri,
    ) -> Option<Response> {
        match self.github_canvas(user, canvas, headers).await? {
            Ok(()) => {}
            Err(response) => return Some(response),
        }
        let pass = query_js_string(uri.query().unwrap_or(""), "pass");
        match self.github.redeem_and_list(&pass, canvas) {
            Some(repos) => {
                let json = Json::of(&repos).await.ok()?;
                Some(json.answer(headers).await)
            }
            None => Some(
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "the GitHub install handoff expired — connect again",
                )
                .await,
            ),
        }
    }

    /// `POST /api/canvases/:id/github` with a pass: the pass and the grants
    /// live in this process, and the row still belongs to Node. Anything else
    /// (a PAT, malformed JSON) stays Node's own route.
    async fn github_connect(
        &self,
        user: &str,
        canvas: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Option<Response> {
        match self.github_canvas(user, canvas, headers).await? {
            Ok(()) => {}
            Err(response) => return Some(response),
        }
        let parsed = github_body(headers, body)?;
        let Value::Object(root) = parsed else {
            return None;
        };
        let Some(Value::String(pass)) = root.get("pass") else {
            return None;
        };
        let Some(grants) = self.github.redeem_install_pass(pass, canvas) else {
            return Some(
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "the GitHub install handoff expired — connect again",
                )
                .await,
            );
        };
        let mut payload = Map::new();
        payload.insert("canvasId".into(), json!(canvas));
        payload.insert("createdBy".into(), json!(user));
        payload.insert("grants".into(), serde_json::to_value(&grants).ok()?);
        for key in ["repo", "token", "branch"] {
            if let Some(value) = root.get(key) {
                payload.insert(key.to_owned(), value.clone());
            }
        }
        match self.node.github_connect(&Value::Object(payload)).await {
            Ok((status, value)) => {
                let json = Json::of(&value).await.ok()?;
                Some(json.changed_status(headers, status).await)
            }
            Err(error) => {
                eprintln!("github connect left to node: {error}");
                Some(fail(headers, StatusCode::SERVICE_UNAVAILABLE, crate::node::AWAY).await)
            }
        }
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

/// `req.body` after `express.json()`: `Some(None)` when the body is empty or
/// its content type is not JSON, `Some(Some(value))` when it parses, and
/// `None` when Node's parser would read or decode it differently, so that
/// Node gives its own answer.
fn json_body(headers: &HeaderMap, body: &[u8]) -> Option<Option<Value>> {
    if body.is_empty() {
        return Some(None);
    }
    let Some(content_type) = content_type(headers) else {
        return Some(None);
    };
    let media = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if media != "application/json" {
        return Some(None);
    }
    if !utf8_charset(&content_type) || !identity_encoding(headers) {
        return None;
    }
    let first = body.iter().find(|byte| !byte.is_ascii_whitespace())?;
    if *first != b'{' && *first != b'[' {
        return None;
    }
    let value: Value = serde_json::from_slice(body).ok()?;
    Some(Some(value))
}

/// A JSON body as `express.json()` reads it for the connect route: gzip and
/// deflate inflated, and JSON strings Node accepts kept (an unpaired
/// `\uD800` escape becomes U+FFFD). `None` when the body is not JSON or
/// cannot be read the same way, so Node answers it itself.
fn github_body(headers: &HeaderMap, body: &[u8]) -> Option<Value> {
    let content_type = content_type(headers)?;
    let media = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if media != "application/json" || !utf8_charset(&content_type) {
        return None;
    }
    let decoded = match headers
        .get(CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
    {
        None => body.to_vec(),
        Some(value) if value.trim().eq_ignore_ascii_case("identity") => body.to_vec(),
        Some(value) if value.trim().eq_ignore_ascii_case("gzip") => inflate(body, true)?,
        Some(value) if value.trim().eq_ignore_ascii_case("deflate") => inflate(body, false)?,
        Some(_) => return None,
    };
    let text = String::from_utf8_lossy(&decoded);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if text.trim().is_empty() {
        return Some(json!({}));
    }
    let trimmed = text.trim_start_matches([' ', '\t', '\n', '\r']);
    if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return None;
    }
    serde_json::from_str(trimmed)
        .or_else(|_| serde_json::from_str(&repair_lone_surrogates(trimmed)))
        .ok()
}

/// `None` past the size Express allows once inflated, so Node answers its 413.
fn inflate(body: &[u8], gzip: bool) -> Option<Vec<u8>> {
    use std::io::Read;
    let limit = crate::preferences::BODY_LIMIT;
    let reader: Box<dyn Read + '_> = if gzip {
        Box::new(flate2::read::MultiGzDecoder::new(body))
    } else {
        Box::new(flate2::read::ZlibDecoder::new(body))
    };
    let mut out = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut out).ok()?;
    (out.len() <= limit).then_some(out)
}

/// JSON escaped strings with an unpaired UTF-16 surrogate are valid for
/// `JSON.parse` but not for serde_json: turn those escapes into U+FFFD.
pub(crate) fn repair_lone_surrogates(text: &str) -> String {
    fn hex4(bytes: &[u8]) -> Option<u16> {
        let text = std::str::from_utf8(bytes).ok()?;
        u16::from_str_radix(text, 16).ok()
    }
    let bytes = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'\\' && at + 1 < bytes.len() {
            if bytes[at + 1] == b'\\' {
                out.extend_from_slice(&bytes[at..at + 2]);
                at += 2;
                continue;
            }
            if bytes[at + 1] == b'u'
                && at + 6 <= bytes.len()
                && let Some(code) = hex4(&bytes[at + 2..at + 6])
            {
                if (0xd800..=0xdbff).contains(&code) {
                    let paired = at + 12 <= bytes.len()
                        && bytes[at + 6] == b'\\'
                        && bytes[at + 7] == b'u'
                        && hex4(&bytes[at + 8..at + 12])
                            .is_some_and(|low| (0xdc00..=0xdfff).contains(&low));
                    if paired {
                        out.extend_from_slice(&bytes[at..at + 12]);
                        at += 12;
                        continue;
                    }
                    out.extend_from_slice(b"\\ufffd");
                    at += 6;
                    continue;
                }
                if (0xdc00..=0xdfff).contains(&code) {
                    out.extend_from_slice(b"\\ufffd");
                    at += 6;
                    continue;
                }
                out.extend_from_slice(&bytes[at..at + 6]);
                at += 6;
                continue;
            }
        }
        out.push(bytes[at]);
        at += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_owned())
}

/// `req.body?.desktop === true` after `express.json()`.
fn wants_desktop(headers: &HeaderMap, body: &[u8]) -> Option<bool> {
    Some(match json_body(headers, body)? {
        Some(value) => value.get("desktop") == Some(&Value::Bool(true)),
        None => false,
    })
}

/// `meta.verifyState`: the user id of a signed state that has not expired.
fn verify_meta_state(state: &str, secret: &str, now: i64) -> Option<String> {
    let parts: Vec<&str> = state.split('.').collect();
    if parts.len() != 4 || parts[0] != "meta-state" {
        return None;
    }
    let payload = format!("{}.{}.{}", parts[0], parts[1], parts[2]);
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let expected = URL_SAFE_NO_PAD.encode(hmac::sign(&key, payload.as_bytes()).as_ref());
    if !same_bytes(parts[3].as_bytes(), expected.as_bytes()) {
        return None;
    }
    let expiry = parts[2].parse::<f64>().unwrap_or(f64::NAN);
    if expiry < now as f64 {
        return None;
    }
    Some(parts[1].to_owned())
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

fn query_value<'a>(query: &'a [(String, String)], key: &str) -> Option<&'a str> {
    query
        .iter()
        .find(|(known, _)| known == key)
        .map(|(_, value)| value.as_str())
}

/// `String.prototype.trim`, which also trims the byte order mark.
fn trim_js(text: &str) -> &str {
    text.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
}

fn valid_linear_key(token: &str) -> bool {
    (20..=400).contains(&token.len())
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// JavaScript truthiness of a JSON value.
fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `String(value)`, for the fields Meta sends as text; a missing value is
/// JavaScript's `undefined`.
fn js_string_of(value: Option<&Value>) -> String {
    match value {
        Some(value) => js_string(value),
        None => "undefined".to_owned(),
    }
}

fn js_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => js_display(other),
    }
}

fn js_display(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(value) => value.to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        Value::Array(_) | Value::Object(_) => "[object Object]".to_owned(),
    }
}

/// `linear.client.ts` `linearQuery` on the identity query: what the personal
/// key unlocks, or the error the route reports with its status.
fn linear_identity(status: StatusCode, body: &[u8]) -> Result<(Account, Account), LinearFailure> {
    let parsed: Option<Value> = serde_json::from_slice(body).ok();
    let mut envelope_ok = false;
    let mut codes: Vec<String> = Vec::new();
    let mut data: Option<Value> = None;
    if let Some(Value::Object(root)) = &parsed {
        let mut valid = true;
        match root.get("errors") {
            None => {}
            Some(Value::Array(errors)) => {
                for error in errors {
                    let Some(error) = error.as_object() else {
                        valid = false;
                        break;
                    };
                    if let Some(extensions) = error.get("extensions") {
                        let Some(extensions) = extensions.as_object() else {
                            valid = false;
                            break;
                        };
                        if let Some(code) = extensions.get("code") {
                            let Some(code) = code.as_str() else {
                                valid = false;
                                break;
                            };
                            codes.push(code.to_owned());
                        }
                    }
                }
            }
            Some(_) => valid = false,
        }
        if valid {
            envelope_ok = true;
            data = root.get("data").cloned();
        }
    }
    if !envelope_ok {
        codes.clear();
    }
    let auth = status == StatusCode::UNAUTHORIZED
        || status == StatusCode::FORBIDDEN
        || codes
            .iter()
            .any(|code| code == "AUTHENTICATION_ERROR" || code == "FORBIDDEN");
    if auth {
        return Err(LinearFailure::new(
            409,
            "Linear rejected this key. Reconnect with a valid key that has read access.",
        ));
    }
    let rate =
        status == StatusCode::TOO_MANY_REQUESTS || codes.iter().any(|code| code == "RATELIMITED");
    if rate {
        return Err(LinearFailure::new(
            429,
            "Linear rate limit reached. Try again later.",
        ));
    }
    let has_errors = envelope_ok
        && parsed
            .as_ref()
            .and_then(Value::as_object)
            .and_then(|root| root.get("errors"))
            .and_then(Value::as_array)
            .is_some_and(|errors| !errors.is_empty());
    if !status.is_success() || !envelope_ok || has_errors {
        return Err(LinearFailure::new(
            502,
            "Linear could not complete this request.",
        ));
    }
    let Some(root) = data.as_ref().and_then(Value::as_object) else {
        return Err(LinearFailure::new(
            502,
            "Linear returned an unexpected response.",
        ));
    };
    let account = |value: Option<&Value>| -> Option<Account> {
        let object = value?.as_object()?;
        object.get("id")?.as_str()?;
        let name = object.get("name")?.as_str()?.to_owned();
        Some(Account { name })
    };
    let Some(viewer) = account(root.get("viewer")) else {
        return Err(LinearFailure::new(
            502,
            "Linear returned an unexpected response.",
        ));
    };
    let Some(organization) = account(root.get("organization")) else {
        return Err(LinearFailure::new(
            502,
            "Linear returned an unexpected response.",
        ));
    };
    Ok((viewer, organization))
}

/// Seals integration tokens written before encryption existed, or under a
/// key since rotated out, as Node's `resealSecrets` does.
pub async fn reseal(database: Arc<Database>, config: &str) {
    let Ok(secrets) = SecretBox::new(config) else {
        return;
    };
    if !secrets.configured() {
        return;
    }
    let rows = match database.owned_rows(RESEAL_CANDIDATES, &[]).await {
        Ok(rows) => rows,
        Err(error) => {
            eprintln!(
                "integration secrets could not be read: {}",
                reasons(&*error)
            );
            return;
        }
    };
    for row in rows {
        let result: Result<(), Failure> = async {
            let id: String = row.try_get("id")?;
            let stored: String = row.try_get("access_token")?;
            if !secrets.needs_reseal(&stored) {
                return Ok(());
            }
            let sealed = secrets
                .seal(&secrets.open(&stored)?)
                .map_err(Failure::from)?;
            database
                .write(
                    RESEAL,
                    &[
                        DbValue::Text(&id),
                        DbValue::Text(&sealed),
                        DbValue::Text(&stored),
                    ],
                )
                .await?;
            Ok(())
        }
        .await;
        if result.is_err() {
            eprintln!("an integration secret could not be resealed");
        }
    }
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

pub(crate) fn form_pairs<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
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

/// `String(req.query[key] ?? '')` as Express (qs) gives it: repeated keys
/// become an array joined by commas, a nested object is "[object Object]".
fn query_js_string(raw: &str, key: &str) -> String {
    let mut values: Vec<String> = Vec::new();
    let mut nested = 0_usize;
    let base = format!("{key}[");
    for pair in raw.split('&').filter(|pair| !pair.is_empty()) {
        let (name, value) = match pair.split_once('=') {
            Some((name, value)) => (form_decode(name), form_decode(value)),
            None => (form_decode(pair), String::new()),
        };
        if name == key || name == format!("{key}[]") {
            values.push(value);
        } else if name.starts_with(&base) {
            nested += 1;
        }
    }
    if nested > 0 {
        if values.is_empty() {
            return "[object Object]".to_owned();
        }
        if nested == 1 {
            values.push("[object Object]".to_owned());
        } else {
            values.extend((0..nested).map(|_| "[object Object]".to_owned()));
        }
    }
    values.join(",")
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

pub(crate) fn redirect(
    location: &str,
    headers: &HeaderMap,
    compression: bool,
    no_store: bool,
) -> Option<Response> {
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
    if no_store {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    let vary = if compression && kind.is_some() {
        "Accept, Accept-Encoding"
    } else {
        "Accept"
    };
    headers.insert(VARY, HeaderValue::from_static(vary));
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
    fn verifies_a_signed_state_and_its_expiry() -> Result<(), Failure> {
        let now = 1_700_000_000_000;
        let state = meta_state("user-1", "secret", now);
        assert_eq!(
            verify_meta_state(&state, "secret", now + 1),
            Some("user-1".to_owned())
        );
        assert_eq!(
            verify_meta_state(&state, "secret", now + META_STATE_TTL_MS + 1),
            None
        );
        assert_eq!(verify_meta_state(&state, "other", now), None);
        assert_eq!(
            verify_meta_state(&state.replace("user-1", "user-2"), "secret", now),
            None
        );
        assert_eq!(verify_meta_state("nope", "secret", now), None);
        Ok(())
    }

    #[test]
    fn reports_linear_identity_errors_as_the_client_does() -> Result<(), Failure> {
        let identity = json!({
            "data": {
                "viewer": { "id": "v", "name": "Viewer" },
                "organization": { "id": "o", "name": "Org" }
            }
        });
        let (viewer, organization) =
            linear_identity(StatusCode::OK, identity.to_string().as_bytes())
                .map_err(|failure| failure.message)?;
        assert_eq!(
            (viewer.name.as_str(), organization.name.as_str()),
            ("Viewer", "Org")
        );

        let checks: [(StatusCode, Value, &str); 6] = [
            (
                StatusCode::UNAUTHORIZED,
                json!({ "errors": [] }),
                "Linear rejected this key. Reconnect with a valid key that has read access.",
            ),
            (
                StatusCode::OK,
                json!({ "errors": [{ "extensions": { "code": "AUTHENTICATION_ERROR" } }] }),
                "Linear rejected this key. Reconnect with a valid key that has read access.",
            ),
            (
                StatusCode::TOO_MANY_REQUESTS,
                json!({}),
                "Linear rate limit reached. Try again later.",
            ),
            (
                StatusCode::OK,
                json!({ "errors": [{ "extensions": { "code": "RATELIMITED" } }] }),
                "Linear rate limit reached. Try again later.",
            ),
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({}),
                "Linear could not complete this request.",
            ),
            (
                StatusCode::OK,
                json!({ "data": { "viewer": { "id": 1, "name": "x" } } }),
                "Linear returned an unexpected response.",
            ),
        ];
        for (status, body, message) in checks {
            let failed = match linear_identity(status, body.to_string().as_bytes()) {
                Ok(_) => return Err(format!("expected a failure for {body}").into()),
                Err(failure) => failure,
            };
            assert_eq!(failed.message, message, "{body}");
        }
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
