//! Linear agent OAuth (DIA-65): the PKCE state kept in `linear_oauth_states`
//! while a person installs the app, the code exchange and identity lookup
//! through the HTTPS client, and the handoff to Node for the installation row
//! it owns.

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

const SCOPE: &str = "read,write,app:assignable";
const STATE_TTL_MS: i64 = 10 * 60_000;
const OUTBOUND_TIMEOUT: Duration = Duration::from_secs(20);
const NOT_CONFIGURED: &str = "The Linear agent is not configured.";
const HANDOFF_EXPIRED: &str = "The Linear handoff expired. Start the installation again.";
const TOKEN_UNREACHABLE: &str = "Could not reach Linear. Try connecting again.";
const TOKEN_REJECTED: &str = "Linear authorization expired or was rejected. Reinstall the agent.";
const API_UNREACHABLE: &str = "Could not reach Linear. Try again.";
const API_REJECTED: &str =
    "Linear rejected this key. Reconnect with a valid key that has read access.";
const API_RATE_LIMIT: &str = "Linear rate limit reached. Try again later.";
const API_FAILED: &str = "Linear could not complete this request.";
const API_UNEXPECTED: &str = "Linear returned an unexpected response.";
const GENERIC: &str = "Could not install the Linear agent.";
const IDENTITY_QUERY: &str =
    "query DoopAgentIdentity { viewer { id name } organization { id name } }";

const PRUNE: &str = include_str!("../queries/connection_linear_oauth_states_prune.sql");
const INSERT: &str = include_str!("../queries/connection_linear_oauth_state_insert.sql");
const CONSUME: &str = include_str!("../queries/connection_linear_oauth_state_consume.sql");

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
    pub token_url: String,
}

pub struct LinearOAuth {
    database: Arc<Database>,
    client: Outbound,
    node: Arc<Node>,
    config: Config,
}

struct Tokens {
    access_token: String,
    refresh_token: String,
    expires_at: i64,
}

struct Identity {
    viewer_id: String,
    organization_id: String,
    organization_name: String,
}

impl LinearOAuth {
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
        let state = random_b64().map_err(|_| StartError::Unavailable)?;
        let verifier = random_b64().map_err(|_| StartError::Unavailable)?;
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
                    DbValue::Text(&verifier),
                    DbValue::Bigint(expires_at),
                ],
            )
            .await
            .map_err(|_| StartError::Unavailable)?;
        let redirect_uri = format!("{}/api/integrations/linear/callback", self.config.origin);
        let client_id = self.config.client_id.clone().unwrap_or_default();
        let challenge = hash_state(&verifier);
        let params = form_pairs([
            ("client_id", client_id.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("response_type", "code"),
            ("actor", "app"),
            ("scope", SCOPE),
            ("state", state.as_str()),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
            ("prompt", "consent"),
        ]);
        Ok(format!("https://linear.app/oauth/authorize?{params}"))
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
        let verifier = rows
            .first()
            .and_then(|row| row.try_get::<_, String>("verifier").ok());
        if verifier.is_none() || code.is_empty() {
            return FinishOutcome::Refused(HANDOFF_EXPIRED.to_owned());
        }
        let tokens = match self.exchange(code, &verifier.unwrap_or_default()).await {
            Ok(tokens) => tokens,
            Err(message) => return FinishOutcome::Refused(message),
        };
        let identity = match self.identity(&tokens.access_token).await {
            Ok(identity) => identity,
            Err(message) => return FinishOutcome::Refused(message),
        };
        let payload = json!({
            "userId": user,
            "organizationId": identity.organization_id,
            "appUserId": identity.viewer_id,
            "name": identity.organization_name,
            "accessToken": tokens.access_token,
            "refreshToken": tokens.refresh_token,
            "expiresAt": tokens.expires_at,
        });
        match self.node.linear_install(&payload).await {
            Ok(Ok(())) => FinishOutcome::Done,
            Ok(Err(message)) => FinishOutcome::Refused(message),
            Err(_) => FinishOutcome::Refused(GENERIC.to_owned()),
        }
    }

    async fn exchange(&self, code: &str, verifier: &str) -> Result<Tokens, String> {
        let redirect_uri = format!("{}/api/integrations/linear/callback", self.config.origin);
        let client_id = self.config.client_id.clone().unwrap_or_default();
        let client_secret = self.config.client_secret.clone().unwrap_or_default();
        let payload = form_pairs([
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("code", code),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirect_uri.as_str()),
            ("code_verifier", verifier),
        ]);
        let answer = self
            .client
            .send(
                Method::POST,
                &self.config.token_url,
                &[("content-type", "application/x-www-form-urlencoded")],
                Some(payload.as_bytes()),
                OUTBOUND_TIMEOUT,
            )
            .await
            .map_err(|_| TOKEN_UNREACHABLE.to_owned())?;
        let body = parse_body(&answer.body);
        let Some(root) = body.as_object() else {
            return Err(TOKEN_REJECTED.to_owned());
        };
        let field = |name: &str| root.get(name).and_then(Value::as_str);
        let access_token = field("access_token").filter(|value| !value.is_empty());
        let refresh_token = field("refresh_token").filter(|value| !value.is_empty());
        let expires_in = root
            .get("expires_in")
            .and_then(Value::as_f64)
            .filter(|seconds| seconds.is_finite() && *seconds > 0.0);
        let valid = access_token.is_some() && refresh_token.is_some() && expires_in.is_some();
        if !answer.status.is_success() || !valid {
            return Err(TOKEN_REJECTED.to_owned());
        }
        Ok(Tokens {
            access_token: access_token.unwrap_or_default().to_owned(),
            refresh_token: refresh_token.unwrap_or_default().to_owned(),
            expires_at: now_ms() + (expires_in.unwrap_or_default() * 1000.0) as i64,
        })
    }

    async fn identity(&self, access_token: &str) -> Result<Identity, String> {
        let payload = json!({ "query": IDENTITY_QUERY, "variables": {} }).to_string();
        let authorization = format!("Bearer {access_token}");
        let answer = self
            .client
            .send(
                Method::POST,
                &self.config.api_url,
                &[
                    ("authorization", authorization.as_str()),
                    ("content-type", "application/json"),
                ],
                Some(payload.as_bytes()),
                OUTBOUND_TIMEOUT,
            )
            .await
            .map_err(|_| API_UNREACHABLE.to_owned())?;
        let body = parse_body(&answer.body);
        let (envelope, data, codes) = envelope_of(&body);
        let has_code = |wanted: &str| codes.iter().any(|code| code == wanted);
        if answer.status.as_u16() == 401
            || answer.status.as_u16() == 403
            || has_code("AUTHENTICATION_ERROR")
            || has_code("FORBIDDEN")
        {
            return Err(API_REJECTED.to_owned());
        }
        if answer.status.as_u16() == 429 || has_code("RATELIMITED") {
            return Err(API_RATE_LIMIT.to_owned());
        }
        if !answer.status.is_success()
            || !envelope
            || data
                .as_ref()
                .and_then(|data| data.as_object())
                .and_then(|root| root.get("errors"))
                .and_then(Value::as_array)
                .is_some_and(|errors| !errors.is_empty())
        {
            return Err(API_FAILED.to_owned());
        }
        let data = data
            .as_ref()
            .and_then(|data| data.get("data"))
            .and_then(Value::as_object)
            .ok_or_else(|| API_UNEXPECTED.to_owned())?;
        let named = |key: &str| -> Option<(&str, &str)> {
            let object = data.get(key)?.as_object()?;
            let id = object.get("id")?.as_str()?;
            let name = object.get("name")?.as_str()?;
            Some((id, name))
        };
        let (viewer_id, _) = named("viewer").ok_or_else(|| API_UNEXPECTED.to_owned())?;
        let (organization_id, organization_name) =
            named("organization").ok_or_else(|| API_UNEXPECTED.to_owned())?;
        Ok(Identity {
            viewer_id: viewer_id.to_owned(),
            organization_id: organization_id.to_owned(),
            organization_name: organization_name.to_owned(),
        })
    }
}

fn random_b64() -> Result<String, getrandom::Error> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn hash_state(state: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(state.as_bytes()))
}

/// JSON as Node's `response.json()` reads it: a leading BOM is dropped and
/// unpaired surrogate escapes become U+FFFD.
fn parse_body(bytes: &[u8]) -> Value {
    let text = String::from_utf8_lossy(bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    serde_json::from_str(text)
        .or_else(|_| serde_json::from_str(&repair_surrogates(text)))
        .unwrap_or(Value::Null)
}

fn repair_surrogates(text: &str) -> String {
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

fn valid_code_list(value: &Value) -> bool {
    let Some(errors) = value.as_array() else {
        return false;
    };
    errors.iter().all(|error| {
        let Some(object) = error.as_object() else {
            return false;
        };
        match object.get("extensions") {
            None => true,
            Some(extensions) => {
                let Some(extensions) = extensions.as_object() else {
                    return false;
                };
                match extensions.get("code") {
                    None => true,
                    Some(code) => code.is_string(),
                }
            }
        }
    })
}

/// The envelope `linearQuery` parses: whether it is an object whose optional
/// `errors` list matches the schema, the object itself, and the error codes.
fn envelope_of(body: &Value) -> (bool, Option<&Value>, Vec<String>) {
    let Some(root) = body.as_object() else {
        return (false, None, Vec::new());
    };
    let valid = match root.get("errors") {
        None => true,
        Some(errors) => errors.as_array().is_some() && valid_code_list(errors),
    };
    if !valid {
        return (false, None, Vec::new());
    }
    let codes = root
        .get("errors")
        .and_then(Value::as_array)
        .map(|errors| {
            errors
                .iter()
                .filter_map(|error| {
                    let code = error
                        .as_object()?
                        .get("extensions")?
                        .as_object()?
                        .get("code")?;
                    code.as_str().map(str::to_owned)
                })
                .collect()
        })
        .unwrap_or_default();
    (true, Some(body), codes)
}
