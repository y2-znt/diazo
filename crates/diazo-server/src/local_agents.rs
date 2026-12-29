//! Whether a person's desktop agents (Claude, Devin, Grok) take work, and on
//! which model, written by Rust (ADR 0019): `GET` and `PUT /api/local-agent`
//! and `/api/local-agent/acp/<agent>`. Same hand-back as `preferences.rs`.
//!
//! The runs and the desktops that poll for them live in Node's memory: Rust
//! asks it who is online, to stop the runs of an agent switched off, and to
//! wake the work a change can make runnable.

use std::{error::Error, sync::Arc, time::Duration};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::Value;
use tokio::time::timeout;

use crate::{
    database::{Database, Value as Param, reasons},
    express_route,
    json::Json,
    node::{AWAY, Node},
    preferences::{fail, parsed_body},
    session::Sessions,
};

type Failure = Box<dyn Error + Send + Sync>;

const READ_CLAUDE: &str = include_str!("../queries/local_agent_read.sql");
const SAVE_CLAUDE: &str = include_str!("../queries/local_agent_save.sql");
const READ_ACP: &str = include_str!("../queries/acp_agent_read.sql");
const SAVE_ACP: &str = include_str!("../queries/acp_agent_save.sql");

/// `CLAUDE_EFFORTS` and `ACP_EFFORT_ORDER`; Grok's are the first four.
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// Node answers who is online from memory; a stuck one must not hold the page.
const ONLINE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub struct LocalAgents {
    database: Arc<Database>,
    sessions: Sessions,
    node: Arc<Node>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Agent {
    Claude,
    Devin,
    Grok,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Asked {
    Read(Agent),
    Write(Agent),
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
struct Preference {
    enabled: bool,
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
}

#[derive(Serialize)]
struct View {
    #[serde(flatten)]
    preference: Preference,
    online: bool,
}

/// What is asked for, when it is written as the app writes it.
pub fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    let parts = express_route::segments(uri)?;
    let literal = express_route::literal;
    let [api, base, rest @ ..] = parts.as_slice() else {
        return None;
    };
    if !literal(api, "api") || !literal(base, "local-agent") {
        return None;
    }
    let agent = match rest {
        [] => Agent::Claude,
        [acp, name] if literal(acp, "acp") && literal(name, "devin") => Agent::Devin,
        [acp, name] if literal(acp, "acp") && literal(name, "grok") => Agent::Grok,
        _ => return None,
    };
    match *method {
        Method::GET => Some(Asked::Read(agent)),
        Method::PUT => Some(Asked::Write(agent)),
        _ => None,
    }
}

impl Agent {
    /// `LocalAgentKind` on Node, and `agent` in `acp_agent_preferences`.
    fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Devin => "devin",
            Self::Grok => "grok",
        }
    }

    /// `isClaudeModel` or `isAcpModel`.
    fn knows_model(self, model: &str) -> bool {
        match self {
            Self::Claude => {
                ["default", "fable", "opus", "sonnet", "haiku"].contains(&model)
                    || model
                        .strip_prefix("claude-")
                        .is_some_and(|rest| is_id(rest, 99, b".-"))
            }
            Self::Devin | Self::Grok => is_id(model, 80, b"._-"),
        }
    }

    /// `isClaudeEffort` or `isAcpEffort`.
    fn knows_effort(self, effort: &str) -> bool {
        let known = match self {
            Self::Claude | Self::Devin => &EFFORTS[..],
            Self::Grok => &EFFORTS[..4],
        };
        known.contains(&effort)
    }

    /// `DEFAULT_CLAUDE_MODEL` or `DEFAULT_ACP_MODEL`.
    fn default_model(self) -> &'static str {
        match self {
            Self::Claude => "sonnet",
            Self::Devin | Self::Grok => "default",
        }
    }
}

/// `[a-z0-9]`, then the same or `more`, up to `longest` in all.
fn is_id(text: &str, longest: usize, more: &[u8]) -> bool {
    let plain = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    text.len() <= longest
        && text.as_bytes().first().is_some_and(plain)
        && text
            .bytes()
            .all(|byte| plain(&byte) || more.contains(&byte))
}

impl LocalAgents {
    pub fn new(database: Arc<Database>, sessions: Sessions, node: Arc<Node>) -> Self {
        Self {
            database,
            sessions,
            node,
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
            Asked::Read(agent) => self.say(agent, user, headers).await,
            Asked::Write(agent) => self.save(agent, user, headers, body).await,
        }
    }

    async fn say(&self, agent: Agent, user: &str, headers: &HeaderMap) -> Response {
        let (preference, online) =
            tokio::join!(self.read(agent, user), self.is_online(agent, user));
        let preference = match preference {
            Ok(preference) => preference,
            Err(error) => {
                eprintln!("local agent not read: {}", reasons(&*error));
                let status = StatusCode::INTERNAL_SERVER_ERROR;
                return fail(headers, status, "local agent unavailable").await;
            }
        };
        let online = match online {
            Ok(online) => online,
            Err(error) => {
                eprintln!("desktop not known, node did not answer: {error}");
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        match Json::of(&View { preference, online }).await {
            Ok(json) => json.answer(headers).await,
            Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    }

    async fn is_online(&self, agent: Agent, user: &str) -> Result<bool, Failure> {
        timeout(ONLINE_TIMEOUT, self.node.has_desktop(user, agent.name())).await?
    }

    async fn read(&self, agent: Agent, user: &str) -> Result<Preference, Failure> {
        let rows = match agent {
            Agent::Claude => self.database.owned_rows(READ_CLAUDE, &[user]).await?,
            Agent::Devin | Agent::Grok => {
                self.database
                    .owned_rows(READ_ACP, &[user, agent.name()])
                    .await?
            }
        };
        let Some(row) = rows.first() else {
            return Ok(stored(agent, false, String::new(), None));
        };
        Ok(stored(
            agent,
            row.try_get("enabled")?,
            row.try_get("model")?,
            row.try_get("effort")?,
        ))
    }

    async fn save(&self, agent: Agent, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let Some(preference) = preference_of(agent, &value) else {
            return fail(
                headers,
                StatusCode::BAD_REQUEST,
                "Invalid local agent preference",
            )
            .await;
        };
        // On its own: a browser that leaves must not stop it between the runs
        // it ended and the row that says why.
        let (this, person, wanted) = (self.clone(), user.to_owned(), preference.clone());
        let done = tokio::spawn(async move { this.apply(agent, &person, &wanted).await }).await;
        match done {
            Ok(Ok(())) => match Json::of(&preference).await {
                Ok(json) => json.changed_status(headers, StatusCode::OK).await,
                Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            },
            Ok(Err(refused)) => refused.answer(headers).await,
            Err(_) => Refused::NotSaved.answer(headers).await,
        }
    }

    /// In the order of Node: the runs of an agent switched off end, the row is
    /// written, then the waiting work is looked at again.
    async fn apply(
        &self,
        agent: Agent,
        user: &str,
        preference: &Preference,
    ) -> Result<(), Refused> {
        if !preference.enabled
            && let Err(error) = self.node.stop_runs(user, agent.name()).await
        {
            eprintln!("local agent not switched off, node did not stop its runs: {error}");
            return Err(Refused::NodeAway);
        }
        let enabled = Param::Bool(preference.enabled);
        let model = Param::Text(&preference.model);
        let effort = Param::Nullable(preference.effort.as_deref());
        let written = match agent {
            Agent::Claude => {
                let values = [Param::Text(user), enabled, model, effort];
                self.database.write(SAVE_CLAUDE, &values).await
            }
            Agent::Devin | Agent::Grok => {
                let name = Param::Text(agent.name());
                let values = [Param::Text(user), name, enabled, model, effort];
                self.database.write(SAVE_ACP, &values).await
            }
        };
        if let Err(error) = written {
            eprintln!("local agent not saved: {}", reasons(&*error));
            return Err(Refused::NotSaved);
        }
        self.node.wake(user);
        Ok(())
    }
}

enum Refused {
    NodeAway,
    NotSaved,
}

impl Refused {
    async fn answer(self, headers: &HeaderMap) -> Response {
        let (status, message) = match self {
            Self::NodeAway => (StatusCode::SERVICE_UNAVAILABLE, AWAY),
            Self::NotSaved => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not save the local agent preference",
            ),
        };
        fail(headers, status, message).await
    }
}

/// A row as it will run: a model or an effort no longer known is the default.
fn stored(agent: Agent, enabled: bool, model: String, effort: Option<String>) -> Preference {
    Preference {
        enabled,
        model: if agent.knows_model(&model) {
            model
        } else {
            agent.default_model().to_owned()
        },
        effort: effort.filter(|effort| agent.knows_effort(effort)),
    }
}

/// The zod schemas of `server/localAgent.ts`: `effort` may be left out, not null.
fn preference_of(agent: Agent, value: &Value) -> Option<Preference> {
    let object = value.as_object()?;
    let enabled = object.get("enabled")?.as_bool()?;
    let model = object.get("model")?.as_str()?;
    let effort = match object.get("effort") {
        Some(effort) => Some(
            effort
                .as_str()
                .filter(|effort| agent.knows_effort(effort))?,
        ),
        None => None,
    };
    agent.knows_model(model).then(|| Preference {
        enabled,
        model: model.to_owned(),
        effort: effort.map(str::to_owned),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_plain_address_is_ours() {
        let asked = |method: Method, uri: &'static str| asked(&method, &Uri::from_static(uri));
        for (uri, agent) in [
            ("/api/local-agent", Agent::Claude),
            ("/api/local-agent/", Agent::Claude),
            ("/api/local-agent?x=1", Agent::Claude),
            ("/api/local-agent/acp/devin", Agent::Devin),
            ("/api/local-agent/acp/grok/", Agent::Grok),
            ("/API/Local-Agent/", Agent::Claude),
            ("/api/local-agent/ACP/Devin/", Agent::Devin),
        ] {
            assert_eq!(asked(Method::GET, uri), Some(Asked::Read(agent)), "{uri}");
            assert_eq!(asked(Method::PUT, uri), Some(Asked::Write(agent)), "{uri}");
            assert_eq!(asked(Method::POST, uri), None, "{uri}");
        }
        for uri in [
            "/api/local-agent/poll",
            "/api/local-agent/stop",
            "/api/local-agent/acp",
            "/api/local-agent/acp/claude",
            "/api/local-agent/acp/devin/poll",
            "/api/local-agent//",
            "/api/local-agents",
            "/api/local-agent/acp//devin",
            "/api/%6cocal-agent",
        ] {
            assert_eq!(asked(Method::GET, uri), None, "{uri}");
        }
    }

    #[test]
    fn models_are_checked_like_node() {
        let long = |start: &str, length: usize| format!("{start}{}", "a".repeat(length));
        for model in [
            "default",
            "opus",
            "claude-opus-5-6",
            "claude-3.5",
            &long("claude-", 99),
        ] {
            assert!(Agent::Claude.knows_model(model), "{model}");
        }
        for model in [
            "",
            "gpt-5",
            "claude-",
            "claude--x",
            "claude-Opus",
            "claude-a_b",
            "claude-a\n",
            &long("claude-", 100),
        ] {
            assert!(!Agent::Claude.knows_model(model), "{model}");
        }
        for model in ["default", "swe-2-1", "a_b.c", "0", &long("", 80)] {
            assert!(Agent::Devin.knows_model(model), "{model}");
        }
        for model in ["", "-flag", "_a", "Swe", "é", "a b", &long("", 81)] {
            assert!(!Agent::Grok.knows_model(model), "{model}");
        }
    }

    #[test]
    fn a_preference_is_checked_like_zod() {
        let read = |agent, body: Value| preference_of(agent, &body);
        let on = json!({ "enabled": true, "model": "default", "effort": "max", "other": 1 });
        let wanted = Preference {
            enabled: true,
            model: "default".into(),
            effort: Some("max".into()),
        };
        assert_eq!(read(Agent::Claude, on.clone()), Some(wanted.clone()));
        assert_eq!(read(Agent::Devin, on.clone()), Some(wanted));
        assert_eq!(read(Agent::Grok, on), None, "Grok stops at xhigh");
        assert!(read(Agent::Grok, json!({ "enabled": false, "model": "grok-5" })).is_some());
        for body in [
            json!(null),
            json!([]),
            json!({}),
            json!({ "enabled": true }),
            json!({ "enabled": 1, "model": "default" }),
            json!({ "enabled": true, "model": 1 }),
            json!({ "enabled": true, "model": "default", "effort": null }),
            json!({ "enabled": true, "model": "default", "effort": "none" }),
        ] {
            assert_eq!(read(Agent::Claude, body.clone()), None, "{body}");
        }
    }

    #[test]
    fn a_stored_row_is_read_like_node() {
        let old = |agent| stored(agent, true, "Old Model".into(), Some("max".into()));
        assert_eq!(old(Agent::Claude).model, "sonnet");
        assert_eq!(old(Agent::Claude).effort.as_deref(), Some("max"));
        assert_eq!(old(Agent::Grok).model, "default");
        assert_eq!(old(Agent::Grok).effort, None);
    }
}
