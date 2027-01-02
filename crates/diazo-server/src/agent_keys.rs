//! The bearer keys of agents without a browser, written by Rust (ADR 0019):
//! `GET` and `POST /api/agent-keys`, `DELETE /api/agent-keys/<id>`. Same
//! hand-back as `preferences.rs`.
//!
//! Node still checks a key on each MCP call, by reading the table, and asks
//! Rust to note that it was used.

use std::{error::Error, path::PathBuf, sync::Arc};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{
    database::{Database, Value as Param, reasons},
    express_route,
    json::Json,
    preferences::{fail, is_js_space, parsed_body, secret_matches},
    session::{Sessions, now_ms},
};

type Failure = Box<dyn Error + Send + Sync>;

const LIST: &str = include_str!("../queries/agent_keys_list.sql");
const LOCK: &str = include_str!("../queries/agent_keys_lock.sql");
const CREATE: &str = include_str!("../queries/agent_keys_create.sql");
const DELETE: &str = include_str!("../queries/agent_keys_delete.sql");
const USED: &str = include_str!("../queries/agent_keys_used.sql");

const PREFIX: &str = "dpk_";

/// The letters of `nanoid`. There are 64, so each random byte picks one evenly.
const LETTERS: &[u8; 64] = b"useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict";

/// In UTF-16 units, as JavaScript counts.
const LONGEST_NAME: usize = 60;

pub struct AgentKeys {
    database: Arc<Database>,
    sessions: Sessions,
    versions: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Asked {
    List,
    Create,
    Delete(String),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Key {
    id: String,
    name: String,
    /// The first letters of the secret: enough to recognise it, never to use it.
    start: String,
    created_at: i64,
    last_used_at: Option<i64>,
}

#[derive(Serialize)]
struct Created {
    #[serde(flatten)]
    key: Key,
    /// Sent this once: only its hash is kept.
    secret: String,
}

#[derive(Serialize)]
struct Done {
    ok: bool,
}

/// What is asked for, when it is written as the app writes it.
pub fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    let parts = express_route::segments(uri)?;
    let [api, keys, rest @ ..] = parts.as_slice() else {
        return None;
    };
    if !express_route::literal(api, "api") || !express_route::literal(keys, "agent-keys") {
        return None;
    }
    match (method, rest) {
        (&Method::GET, []) => Some(Asked::List),
        (&Method::POST, []) => Some(Asked::Create),
        (&Method::DELETE, [id]) => {
            let id = express_route::param(id)?;
            let plain = !id.is_empty() && id.bytes().all(|byte| LETTERS.contains(&byte));
            plain.then_some(Asked::Delete(id))
        }
        _ => None,
    }
}

impl AgentKeys {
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
            Asked::List => self.list(user, headers).await,
            Asked::Create => self.create(user, headers, body).await,
            Asked::Delete(id) => self.delete(user, &id, headers).await,
        }
    }

    /// `verifyAgentKey` on Node, at most once a minute for each key.
    pub async fn used(&self, headers: &HeaderMap, id: &str) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let values = [Param::Text(id), Param::Bigint(now_ms())];
        match self.database.write(USED, &values).await {
            Ok(_) => StatusCode::NO_CONTENT.into_response(),
            Err(error) => {
                eprintln!("use of an agent key not saved: {}", reasons(&*error));
                StatusCode::SERVICE_UNAVAILABLE.into_response()
            }
        }
    }

    async fn list(&self, user: &str, headers: &HeaderMap) -> Response {
        match self.read(user).await {
            Ok(json) => json.answer(headers).await,
            Err(error) => {
                eprintln!("agent keys not read: {}", reasons(&*error));
                broken(headers, "could not read the agent keys").await
            }
        }
    }

    async fn read(&self, user: &str) -> Result<Json, Failure> {
        let mut keys = Vec::new();
        for row in self.database.owned_rows(LIST, &[user]).await? {
            keys.push(Key {
                id: row.try_get("id")?,
                name: row.try_get("name")?,
                start: row.try_get("start")?,
                created_at: row.try_get("created_at")?,
                last_used_at: row.try_get("last_used_at")?,
            });
        }
        Json::of(&keys).await
    }

    async fn create(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        match self.insert(user, name_of(&value)).await {
            Ok(Some(json)) => json.changed_status(headers, StatusCode::OK).await,
            Ok(None) => {
                let message = "agent key limit reached — revoke one you no longer use";
                fail(headers, StatusCode::BAD_REQUEST, message).await
            }
            Err(error) => {
                eprintln!("agent key not created: {}", reasons(&*error));
                broken(headers, "could not create the agent key").await
            }
        }
    }

    /// `None` when the account has as many keys as it may. The lock is the one
    /// `createAgentKey` takes on Node: two requests cannot both see room for
    /// the last key.
    async fn insert(&self, user: &str, name: String) -> Result<Option<Json>, Failure> {
        let secret = format!("{PREFIX}{}", random::<32>()?);
        let key = Key {
            id: random::<8>()?,
            name,
            start: secret.chars().take(PREFIX.len() + 4).collect(),
            created_at: now_ms(),
            last_used_at: None,
        };
        let hash = hash(&secret);
        let created = Created { key, secret };
        // Before the row: a key nobody was told of could not be used.
        let json = Json::of(&created).await?;
        let key = &created.key;
        let values = [
            Param::Text(user),
            Param::Text(&key.id),
            Param::Text(&hash),
            Param::Text(&key.name),
            Param::Text(&key.start),
            Param::Bigint(key.created_at),
        ];
        let rows = self
            .database
            .write_locked((LOCK, user), CREATE, &values)
            .await?;
        Ok((!rows.is_empty()).then_some(json))
    }

    async fn delete(&self, user: &str, id: &str, headers: &HeaderMap) -> Response {
        let values = [Param::Text(user), Param::Text(id)];
        match self.database.write(DELETE, &values).await {
            Ok(rows) if rows.is_empty() => {
                fail(headers, StatusCode::NOT_FOUND, "agent key not found").await
            }
            Ok(_) => match Json::of(&Done { ok: true }).await {
                Ok(json) => json.changed_status(headers, StatusCode::OK).await,
                Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            },
            Err(error) => {
                eprintln!("agent key not deleted: {}", reasons(&*error));
                broken(headers, "could not delete the agent key").await
            }
        }
    }
}

async fn broken(headers: &HeaderMap, message: &str) -> Response {
    fail(headers, StatusCode::INTERNAL_SERVER_ERROR, message).await
}

fn random<const LENGTH: usize>() -> Result<String, Failure> {
    let mut bytes = [0_u8; LENGTH];
    getrandom::fill(&mut bytes)?;
    Ok(bytes
        .iter()
        .map(|byte| char::from(LETTERS[usize::from(byte % 64)]))
        .collect())
}

/// What the table keeps of a secret: its SHA-256, in hexadecimal.
fn hash(secret: &str) -> String {
    Sha256::digest(secret)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `name.trim().slice(0, 60) || 'Agent key'`.
fn name_of(body: &Value) -> String {
    let name = body.get("name").and_then(Value::as_str).unwrap_or_default();
    let units: Vec<u16> = name
        .trim_matches(is_js_space)
        .encode_utf16()
        .take(LONGEST_NAME)
        .collect();
    if units.is_empty() {
        return "Agent key".to_owned();
    }
    String::from_utf16_lossy(&units)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashSet;

    #[test]
    fn a_plain_address_is_ours() {
        let asked = |method: Method, uri: &'static str| asked(&method, &Uri::from_static(uri));
        for uri in ["/api/agent-keys", "/api/agent-keys/", "/api/agent-keys?x=1"] {
            assert_eq!(asked(Method::GET, uri), Some(Asked::List), "{uri}");
            assert_eq!(asked(Method::POST, uri), Some(Asked::Create), "{uri}");
            assert_eq!(asked(Method::DELETE, uri), None, "{uri}");
            assert_eq!(asked(Method::HEAD, uri), None, "{uri}");
        }
        for uri in ["/api/agent-keys/a-B_9", "/api/agent-keys/a-B_9/?x=1"] {
            let key = Some(Asked::Delete("a-B_9".to_owned()));
            assert_eq!(asked(Method::DELETE, uri), key, "{uri}");
            assert_eq!(asked(Method::GET, uri), None, "{uri}");
        }
        for uri in ["/api/Agent-Keys/", "/api/AGENT-KEYS?x=1"] {
            assert_eq!(asked(Method::GET, uri), Some(Asked::List), "{uri}");
            assert_eq!(asked(Method::POST, uri), Some(Asked::Create), "{uri}");
        }
        assert_eq!(
            asked(Method::DELETE, "/api/agent-keys/a%62/"),
            Some(Asked::Delete("ab".to_owned()))
        );
        assert_eq!(
            asked(Method::DELETE, "/API/Agent-Keys/a-B_9"),
            Some(Asked::Delete("a-B_9".to_owned()))
        );
        for uri in [
            "/api/agent-keys//",
            "/api/agent-keys/a/b",
            "/api/agent-keys/a%2Fb",
            "/api/agent-keys/%62%61%64!",
            "/api/agent-keysabc",
            "/api/agent-runners",
            "/api/%61gent-keys/a",
        ] {
            for method in [Method::GET, Method::POST, Method::DELETE] {
                assert_eq!(asked(method, uri), None, "{uri}");
            }
        }
    }

    #[test]
    fn a_name_is_cut_like_node() {
        for (name, kept) in [
            ("CI", "CI"),
            ("  \u{feff}\n CI \u{a0}", "CI"),
            ("\u{85}CI", "\u{85}CI"),
            ("", "Agent key"),
            (" \t\u{3000} ", "Agent key"),
        ] {
            assert_eq!(name_of(&json!({ "name": name })), kept, "{name:?}");
        }
        let long = "é".repeat(61);
        assert_eq!(name_of(&json!({ "name": long })), "é".repeat(60));
        // The space the cut leaves at the end stays there.
        let spaced = format!("{} b", "a".repeat(59));
        assert_eq!(
            name_of(&json!({ "name": spaced })),
            format!("{} ", "a".repeat(59))
        );
        // An emoji takes two units.
        assert_eq!(
            name_of(&json!({ "name": "🔑".repeat(31) })),
            "🔑".repeat(30)
        );
        let halved = format!("{}🔑", "a".repeat(59));
        assert_eq!(
            name_of(&json!({ "name": halved })),
            format!("{}\u{fffd}", "a".repeat(59))
        );
        for body in [json!(null), json!({}), json!([]), json!({ "name": null })] {
            assert_eq!(name_of(&body), "Agent key", "{body}");
        }
    }

    #[test]
    fn letters_are_all_there_and_drawn_at_random() -> Result<(), Failure> {
        assert_eq!(LETTERS.iter().collect::<HashSet<_>>().len(), 64);
        let mut seen = HashSet::new();
        for _ in 0..200 {
            let drawn = random::<32>()?;
            assert_eq!(drawn.len(), 32);
            assert!(seen.insert(drawn));
        }
        let letters: HashSet<_> = seen.iter().flat_map(|drawn| drawn.bytes()).collect();
        assert_eq!(letters.len(), 64);
        Ok(())
    }

    #[test]
    fn a_hash_is_the_one_node_looks_for() {
        assert_eq!(
            hash("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
