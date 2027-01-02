//! Slack agent OAuth (DIA-65): the state kept in `slack_oauth_states` while a
//! person installs the app, the code exchange with Slack through the HTTPS
//! client, and the handoff to Node for the installation row it owns.

use std::{sync::Arc, time::Duration};

use axum::http::Method;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    connections::form_pairs,
    database::{Database, Value as DbValue},
    node::Node,
    outbound::Outbound,
    session::now_ms,
};

const SCOPES: &str = "app_mentions:read,chat:write,commands,files:write,channels:history,groups:history,im:history,mpim:history";
const STATE_TTL_MS: i64 = 10 * 60_000;
const OUTBOUND_TIMEOUT: Duration = Duration::from_secs(20);
const NOT_CONFIGURED: &str = "The Slack agent is not configured.";
const HANDOFF_EXPIRED: &str = "The Slack handoff expired. Start the installation again.";
const UNREACHABLE: &str = "Could not reach Slack. Try installing again.";
const REJECTED: &str = "Slack authorization expired or was rejected. Install Diazo again.";
const GENERIC: &str = "Could not install Diazo in Slack.";

const PRUNE: &str = include_str!("../queries/connection_slack_states_prune.sql");
const INSERT: &str = include_str!("../queries/connection_slack_state_insert.sql");
const CONSUME: &str = include_str!("../queries/connection_slack_state_consume.sql");

pub enum StartError {
    NotConfigured,
    Unavailable,
}

pub enum FinishOutcome {
    Done,
    Refused(String),
    Unavailable,
}

pub struct Config {
    pub enabled: bool,
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub origin: String,
    pub api_url: String,
}

pub struct SlackOAuth {
    database: Arc<Database>,
    client: Outbound,
    node: Arc<Node>,
    config: Config,
}

struct Grant {
    access_token: String,
    bot_user_id: String,
    team_id: String,
    team_name: String,
}

impl SlackOAuth {
    pub fn new(database: Arc<Database>, client: Outbound, node: Arc<Node>, config: Config) -> Self {
        Self {
            database,
            client,
            node,
            config,
        }
    }

    pub async fn start(&self, user: &str) -> Result<String, StartError> {
        if !self.config.enabled {
            return Err(StartError::NotConfigured);
        }
        let mut bytes = [0_u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| StartError::Unavailable)?;
        let state = URL_SAFE_NO_PAD.encode(bytes);
        let hash = hash_state(&state);
        let now = now_ms();
        self.database
            .write(PRUNE, &[DbValue::Bigint(now)])
            .await
            .map_err(|_| StartError::Unavailable)?;
        let expires_at = now_ms() + STATE_TTL_MS;
        self.database
            .write(
                INSERT,
                &[
                    DbValue::Text(&hash),
                    DbValue::Text(user),
                    DbValue::Bigint(expires_at),
                ],
            )
            .await
            .map_err(|_| StartError::Unavailable)?;
        let redirect_uri = format!("{}/api/integrations/slack/callback", self.config.origin);
        let client_id = self.config.client_id.clone().unwrap_or_default();
        let params = form_pairs([
            ("client_id", client_id.as_str()),
            ("scope", SCOPES),
            ("redirect_uri", redirect_uri.as_str()),
            ("state", state.as_str()),
        ]);
        Ok(format!("https://slack.com/oauth/v2/authorize?{params}"))
    }

    pub async fn finish(&self, user: &str, state: &str, code: &str) -> FinishOutcome {
        if !self.config.enabled {
            return FinishOutcome::Refused(NOT_CONFIGURED.to_owned());
        }
        let hash = hash_state(state);
        let rows = match self
            .database
            .write(
                CONSUME,
                &[
                    DbValue::Text(&hash),
                    DbValue::Text(user),
                    DbValue::Bigint(now_ms()),
                ],
            )
            .await
        {
            Ok(rows) => rows,
            Err(_) => return FinishOutcome::Unavailable,
        };
        if rows.is_empty() || code.is_empty() {
            return FinishOutcome::Refused(HANDOFF_EXPIRED.to_owned());
        }
        let grant = match self.exchange(code).await {
            Ok(grant) => grant,
            Err(message) => return FinishOutcome::Refused(message),
        };
        let payload = json!({
            "userId": user,
            "teamId": grant.team_id,
            "teamName": grant.team_name,
            "botUserId": grant.bot_user_id,
            "botToken": grant.access_token,
        });
        match self.node.slack_install(&payload).await {
            Ok(Ok(())) => FinishOutcome::Done,
            Ok(Err(message)) => FinishOutcome::Refused(message),
            Err(_) => FinishOutcome::Refused(GENERIC.to_owned()),
        }
    }

    async fn exchange(&self, code: &str) -> Result<Grant, String> {
        let redirect_uri = format!("{}/api/integrations/slack/callback", self.config.origin);
        let client_id = self.config.client_id.clone().unwrap_or_default();
        let client_secret = self.config.client_secret.clone().unwrap_or_default();
        let payload = form_pairs([
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("code", code),
            ("redirect_uri", redirect_uri.as_str()),
        ]);
        let url = format!("{}/oauth.v2.access", self.config.api_url);
        let answer = self
            .client
            .send(
                Method::POST,
                &url,
                &[("content-type", "application/x-www-form-urlencoded")],
                Some(payload.as_bytes()),
                OUTBOUND_TIMEOUT,
            )
            .await
            .map_err(|_| UNREACHABLE.to_owned())?;
        let body: Value = parse_slack_body(&answer.body);
        if !answer.status.is_success() {
            return Err(REJECTED.to_owned());
        }
        let Some(root) = body.as_object() else {
            return Err(REJECTED.to_owned());
        };
        let field = |name: &str| root.get(name).and_then(Value::as_str);
        let token = field("access_token").filter(|value| !value.is_empty());
        let bot_user = field("bot_user_id").filter(|value| !value.is_empty());
        let team = root.get("team").and_then(Value::as_object);
        let team_id = team
            .and_then(|team| team.get("id"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let team_name = team
            .and_then(|team| team.get("name"))
            .and_then(Value::as_str);
        let valid = root.get("ok") == Some(&Value::Bool(true))
            && field("token_type") == Some("bot")
            && token.is_some()
            && bot_user.is_some()
            && team_id.is_some()
            && team_name.is_some();
        if !valid {
            return Err(REJECTED.to_owned());
        }
        Ok(Grant {
            access_token: token.unwrap_or_default().to_owned(),
            bot_user_id: bot_user.unwrap_or_default().to_owned(),
            team_id: team_id.unwrap_or_default().to_owned(),
            team_name: team_name.unwrap_or_default().to_owned(),
        })
    }
}

/// JSON as Node's `response.json()` reads it: a leading BOM is dropped and
/// an unpaired surrogate escape is kept as U+FFFD, as JSON.parse does.
fn parse_slack_body(bytes: &[u8]) -> Value {
    let text = String::from_utf8_lossy(bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    serde_json::from_str(text)
        .or_else(|_| serde_json::from_str(&crate::connections::repair_lone_surrogates(text)))
        .unwrap_or(Value::Null)
}

fn hash_state(state: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(state.as_bytes()))
}
