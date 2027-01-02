//! What Rust asks Node for itself, under `/internal/`, and the file
//! that says whether it still holds: Node moves the number of a canvas on
//! there at every change (`server/canvasVersions.ts`).

use std::{
    collections::HashMap,
    error::Error,
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    body::{Body, Bytes, to_bytes},
    http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode, header::CONTENT_TYPE},
    response::Response,
};
use hyper::body::Incoming;
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioTimer},
};
use percent_encoding::{NON_ALPHANUMERIC, PercentEncode, utf8_percent_encode};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub(crate) struct BridgeError {
    pub(crate) error: String,
    pub(crate) failure: Option<String>,
}
use serde_json::Value;
use tokio::time::timeout;

use crate::preferences::secret_matches;

type Failure = Box<dyn Error + Send + Sync>;

pub(crate) const SECRET: HeaderName = HeaderName::from_static("x-diazo-secret");
pub(crate) const VERSION: HeaderName = HeaderName::from_static("x-canvas-version");

/// The file, as `server/canvasVersions.ts` writes it.
const MAGIC: &[u8] = b"DIAZOCV1";
const SECRET_LENGTH: usize = 64;
const NUMBERS_AT: u64 = 128;
const NUMBERS: u32 = 65_536;

/// Node closes a connection unused for 5 s, so it is given up first.
const IDLE_TIMEOUT: Duration = Duration::from_secs(3);

/// Bytes of an answer that says one thing.
const SHORT_ANSWER: usize = 1024;

/// Bytes of a Settings view: a person may list many models of their own.
const LARGEST_VIEW: usize = 10 * 1024 * 1024;
const LARGEST_ANSWER: usize = 4 * 1024 * 1024;

/// Node updates its workspace memory and open rooms; a stuck one must not hold the write.
const EVENT_TIMEOUT: Duration = Duration::from_secs(5);
/// A pull or a message may take minutes; shorter than the run's lease.
const EFFECT_TIMEOUT: Duration = Duration::from_secs(240);

/// Slack and Linear give a webhook about three seconds before retrying, so the
/// hand-back to Node must leave room for Node's own route to answer.
const WEBHOOK_TIMEOUT: Duration = Duration::from_millis(1500);

/// What a person is told when Node does not answer.
pub(crate) const AWAY: &str = "the server is not available, try again";

/// Node's answer to one canvas lifecycle event: applied, refused for good
/// (a 4xx other than 404/408/429), or worth trying again.
pub(crate) enum CanvasEventOutcome {
    Delivered,
    Refused(StatusCode),
    Retry(String),
}

pub struct Node {
    origin: String,
    versions: PathBuf,
    client: Client<HttpConnector, Body>,
}

impl Node {
    /// `versions` is the file both servers were given as `CANVAS_VERSIONS_FILE`.
    pub fn new(origin: &str, versions: PathBuf) -> Self {
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            versions,
            client: Client::builder(TokioExecutor::new())
                .pool_timer(TokioTimer::new())
                .pool_idle_timeout(IDLE_TIMEOUT)
                .build(connector),
        }
    }

    /// What Node says at `path`, and the version of the canvas it says it at.
    pub(crate) async fn ask(&self, path: &str) -> Result<(Response<Incoming>, u64), Failure> {
        let response = self.send(Method::GET, path).await?;
        let status = response.status();
        // Without a version it is not the route that answered.
        let version = response.headers().get(VERSION);
        let Some(version) = version.filter(|_| status.as_u16() < 500) else {
            return Err(format!("node answered {status}").into());
        };
        let version = version.to_str()?.parse()?;
        Ok((response, version))
    }

    async fn send(&self, method: Method, path: &str) -> Result<Response<Incoming>, Failure> {
        let request = Request::builder()
            .method(method)
            .uri(format!("{}/internal/{path}", self.origin))
            .header(SECRET, secret_in(&self.versions)?)
            .body(Body::empty())?;
        Ok(self.client.request(request).await?)
    }

    async fn send_json(
        &self,
        method: Method,
        path: &str,
        body: &Value,
    ) -> Result<Response<Incoming>, Failure> {
        let bytes = serde_json::to_vec(body)?;
        let request = Request::builder()
            .method(method)
            .uri(format!("{}/internal/{path}", self.origin))
            .header(SECRET, secret_in(&self.versions)?)
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(bytes))?;
        Ok(self.client.request(request).await?)
    }

    /// Forward a request to an internal Node route, with the headers a worker
    /// sent along (`/internal/...`, ADR 0017). Used by the job host until the
    /// session lives in Rust (DIA-212).
    pub(crate) async fn forward_internal(
        &self,
        method: &Method,
        path: &str,
        headers: &HeaderMap,
        body: Bytes,
    ) -> Result<Response<Incoming>, Failure> {
        let mut builder = Request::builder().method(method.clone()).uri(format!(
            "{}/{}",
            self.origin,
            path.trim_start_matches('/')
        ));
        for (name, value) in headers.iter() {
            let lower = name.as_str();
            let skipped = lower.eq_ignore_ascii_case("host")
                || lower.eq_ignore_ascii_case("connection")
                || lower.eq_ignore_ascii_case("content-length")
                || lower.eq_ignore_ascii_case("transfer-encoding")
                || lower.eq_ignore_ascii_case("accept-encoding")
                || lower.eq_ignore_ascii_case("upgrade")
                || lower.eq_ignore_ascii_case("te")
                || lower.eq_ignore_ascii_case("trailer")
                || lower.eq_ignore_ascii_case("proxy-authorization")
                || lower.eq_ignore_ascii_case("proxy-authenticate")
                || lower.eq_ignore_ascii_case("x-diazo-secret");
            if skipped {
                continue;
            }
            builder = builder.header(name, value);
        }
        builder = builder.header(SECRET, secret_in(&self.versions)?);
        let request = builder.body(Body::from(body))?;
        Ok(self.client.request(request).await?)
    }

    /// Node's room for a canvas hears the messages Rust committed, in order,
    /// while the room still lives on Node (DIA-60-3). A stack's frames travel
    /// together in one request.
    pub(crate) async fn emit_room_messages(
        &self,
        canvas: &str,
        messages: &[String],
    ) -> Result<(), Failure> {
        let path = format!("rooms/{}/emit", encoded(canvas));
        let mut body = String::from("{\"messages\":[");
        for (at, message) in messages.iter().enumerate() {
            if at > 0 {
                body.push(',');
            }
            body.push_str(message);
        }
        body.push_str("]}");
        let request = Request::builder()
            .method(Method::POST)
            .uri(format!("{}/internal/{path}", self.origin))
            .header(SECRET, secret_in(&self.versions)?)
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(body))?;
        let response = timeout(EVENT_TIMEOUT, self.client.request(request)).await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Node drops the stored previews of the frames named, as it does after a
    /// restyle of its own. Node takes the frames by batches of 2,000.
    pub(crate) async fn invalidate_thumbs(&self, frames: &[String]) -> Result<(), Failure> {
        for chunk in frames.chunks(2000) {
            let response = timeout(
                EVENT_TIMEOUT,
                self.send_json(
                    Method::POST,
                    "thumbs/invalidate",
                    &serde_json::json!({ "frames": chunk }),
                ),
            )
            .await??;
            if response.status() != StatusCode::NO_CONTENT {
                return Err(format!("node answered {}", response.status()).into());
            }
        }
        Ok(())
    }

    /// Whether Node holds a live stream or playback for a frame, which blocks
    /// a sign-off in Rust as it does in Node.
    pub(crate) async fn frame_streaming(&self, frame: &str) -> Result<bool, Failure> {
        let path = format!("frames/{}/streaming", encoded(frame));
        let response = timeout(EVENT_TIMEOUT, self.send(Method::GET, &path)).await??;
        if response.status() != StatusCode::OK {
            return Err(format!("node answered {}", response.status()).into());
        }
        let bytes = to_bytes(Body::new(response.into_body()), SHORT_ANSWER).await?;
        let value: Value = serde_json::from_slice(&bytes)?;
        value
            .get("streaming")
            .and_then(Value::as_bool)
            .ok_or_else(|| "node answered without streaming".into())
    }

    /// Saves the Linear installation after Rust exchanged the OAuth code and
    /// read the identity: Node owns the row, seals its tokens and undoes it if
    /// the account vanished.
    pub(crate) async fn linear_install(&self, body: &Value) -> Result<Result<(), String>, Failure> {
        let response = timeout(
            EFFECT_TIMEOUT,
            self.send_json(Method::POST, "integrations/linear/install", body),
        )
        .await??;
        let status = response.status();
        let bytes = to_bytes(Body::new(response.into_body()), SHORT_ANSWER).await?;
        let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        if status.is_success() {
            if value.get("ok") == Some(&Value::Bool(true)) {
                return Ok(Ok(()));
            }
            return Err("node answered without ok".into());
        }
        if let Some(error) = value.get("error").and_then(Value::as_str) {
            return Ok(Err(error.to_owned()));
        }
        Err(format!("node answered {status}").into())
    }
    /// Disconnects the Slack agent installation from Node, which owns
    /// `slack_installations` and the sessions its worker reads.
    pub(crate) async fn slack_agent_disconnect(&self, user: &str) -> Result<(), Failure> {
        let path = format!("users/{}/slack-agent/disconnect", encoded(user));
        let response = timeout(EVENT_TIMEOUT, self.send(Method::POST, &path)).await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Saves the Slack installation after Rust exchanged the OAuth code:
    /// Node owns the row, seals its token and undoes it if the account vanished.
    pub(crate) async fn slack_install(&self, body: &Value) -> Result<Result<(), String>, Failure> {
        let response = timeout(
            EFFECT_TIMEOUT,
            self.send_json(Method::POST, "integrations/slack/install", body),
        )
        .await??;
        let status = response.status();
        let bytes = to_bytes(Body::new(response.into_body()), SHORT_ANSWER).await?;
        let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        if status.is_success() {
            if value.get("ok") == Some(&Value::Bool(true)) {
                return Ok(Ok(()));
            }
            return Err("node answered without ok".into());
        }
        if let Some(error) = value.get("error").and_then(Value::as_str) {
            return Ok(Err(error.to_owned()));
        }
        Err(format!("node answered {status}").into())
    }

    /// Disconnects the Linear agent installation from Node, whose worker owns
    /// `linear_sessions` and the published cards in memory (`DELETE
    /// /api/integrations/linear` answered by Rust).
    pub(crate) async fn linear_agent_disconnect(&self, user: &str) -> Result<(), Failure> {
        let path = format!("users/{}/linear-agent/disconnect", encoded(user));
        let response = timeout(EVENT_TIMEOUT, self.send(Method::POST, &path)).await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Creates the `github_connections` row behind a pass Rust redeemed:
    /// Node owns the table and probes GitHub with the installation token.
    pub(crate) async fn github_connect(
        &self,
        body: &Value,
    ) -> Result<(StatusCode, Value), Failure> {
        let response = timeout(
            EFFECT_TIMEOUT,
            self.send_json(Method::POST, "github/connections", body),
        )
        .await??;
        let status = response.status();
        let bytes = to_bytes(Body::new(response.into_body()), LARGEST_ANSWER).await?;
        if status != StatusCode::OK && status != StatusCode::BAD_REQUEST {
            return Err(format!("node answered {status}").into());
        }
        Ok((status, serde_json::from_slice(&bytes)?))
    }

    /// Whether a request carries the shared secret of the versions file.
    pub(crate) fn permits(&self, headers: &HeaderMap) -> bool {
        secret_matches(&self.versions, headers)
    }

    async fn automation_post(
        &self,
        path: &str,
        body: &Value,
        limit: Duration,
    ) -> Result<Result<Value, BridgeError>, Failure> {
        let response = timeout(limit, self.send_json(Method::POST, path, body)).await??;
        let status = response.status();
        let bytes = to_bytes(Body::new(response.into_body()), LARGEST_ANSWER).await?;
        if status.is_success() {
            let value: Value = if bytes.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&bytes)?
            };
            if let Some(error) = value.get("error").and_then(Value::as_str) {
                return Ok(Err(BridgeError {
                    error: error.to_owned(),
                    failure: value
                        .get("failure")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                }));
            }
            return Ok(Ok(value));
        }
        // Node is draining and did nothing: not an answer about the step.
        if status == StatusCode::SERVICE_UNAVAILABLE {
            return Err(format!("node answered {status}").into());
        }
        if let Ok(failed) = serde_json::from_slice::<BridgeError>(&bytes) {
            return Ok(Err(failed));
        }
        Err(format!("node answered {status}").into())
    }

    /// Runs a side effect of the Rust automation engine in Node: an agent
    /// task, a Meta pull, a Slack or Linear action, a frame check, or a card.
    pub(crate) async fn automation_bridge(
        &self,
        action: &str,
        body: &Value,
    ) -> Result<Result<Value, BridgeError>, Failure> {
        let limit = match action {
            "agent-task" | "pull" | "action" => EFFECT_TIMEOUT,
            _ => EVENT_TIMEOUT,
        };
        self.automation_post(&format!("automations/{action}"), body, limit)
            .await
    }

    pub(crate) async fn automation_fail_cards(&self, body: &Value) -> Result<(), Failure> {
        let response = timeout(
            EVENT_TIMEOUT,
            self.send_json(Method::POST, "automations/fail-cards", body),
        )
        .await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// A Slack or Linear webhook event, already verified, that Node writes to
    /// its durable inbox and wakes its worker for.
    pub(crate) async fn service_webhook(&self, path: &str, body: &Value) -> Result<(), Failure> {
        let response = timeout(WEBHOOK_TIMEOUT, self.send_json(Method::POST, path, body)).await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Node learns of a workspace change from Rust before the write answers.
    pub(crate) async fn workspace_event(&self, event: &Value) -> Result<(), Failure> {
        let response = timeout(
            EVENT_TIMEOUT,
            self.send_json(Method::POST, "workspaces/events", event),
        )
        .await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Node reads Postgres again and restores its memory and open rooms.
    pub(crate) async fn workspace_resync(&self, purge_owner: Option<&str>) -> Result<(), Failure> {
        let body = match purge_owner {
            Some(owner) => serde_json::json!({ "purgeOwnerId": owner }),
            None => serde_json::json!({}),
        };
        let response = timeout(
            EVENT_TIMEOUT,
            self.send_json(Method::POST, "workspaces/resync", &body),
        )
        .await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Node learns of a canvas lifecycle change from Rust before the write answers:
    /// its memory, open rooms and broadcasts follow (DIA-60-7).
    pub(crate) async fn canvas_event(&self, event: &Value) -> CanvasEventOutcome {
        let response = match timeout(
            EVENT_TIMEOUT,
            self.send_json(Method::POST, "canvas-owner/events", event),
        )
        .await
        {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => return CanvasEventOutcome::Retry(error.to_string()),
            Err(_) => return CanvasEventOutcome::Retry("node did not answer in time".to_owned()),
        };
        let status = response.status();
        if status == StatusCode::NO_CONTENT {
            return CanvasEventOutcome::Delivered;
        }
        if status.is_client_error()
            && status != StatusCode::NOT_FOUND // internal 404: secret or route, not a business refusal
            && status != StatusCode::REQUEST_TIMEOUT
            && status != StatusCode::TOO_MANY_REQUESTS
        {
            return CanvasEventOutcome::Refused(status);
        }
        CanvasEventOutcome::Retry(format!("node answered {status}"))
    }

    /// Node deletes the rows it still owns for a canvas, before Rust deletes its own.
    pub(crate) async fn purge_canvas(&self, canvas: &str) -> Result<(), Failure> {
        let path = format!("canvas-owner/canvases/{}/purge", encoded(canvas));
        let response = timeout(
            EVENT_TIMEOUT,
            self.send_json(Method::POST, &path, &serde_json::json!({})),
        )
        .await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Node cancels the Stripe subscription of a workspace before an account purge deletes it.
    pub(crate) async fn cancel_workspace_subscription(
        &self,
        id: &str,
        name: &str,
        customer: Option<&str>,
        subscription: Option<&str>,
    ) -> Result<(), Failure> {
        let path = format!("workspaces/{}/cancel-subscription", encoded(id));
        let body = serde_json::json!({
            "name": name,
            "stripeCustomerId": customer,
            "stripeSubscriptionId": subscription,
        });
        let response = timeout(EVENT_TIMEOUT, self.send_json(Method::POST, &path, &body)).await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// How many canvases each workspace holds in Node's memory.
    pub(crate) async fn workspace_counts(&self) -> Result<HashMap<String, i64>, Failure> {
        #[derive(Deserialize)]
        struct Counts {
            counts: HashMap<String, i64>,
        }
        let response =
            timeout(EVENT_TIMEOUT, self.send(Method::GET, "workspaces/counts")).await??;
        if response.status() != StatusCode::OK {
            return Err(format!("node answered {}", response.status()).into());
        }
        let said = to_bytes(Body::new(response.into_body()), LARGEST_VIEW).await?;
        Ok(serde_json::from_slice::<Counts>(&said)?.counts)
    }

    /// Node cancels any Stripe subscription before the workspace row goes.
    pub(crate) async fn before_delete_workspace(&self, id: &str) -> Result<(), Failure> {
        let path = format!("workspaces/{}/before-delete", encoded(id));
        let response = timeout(
            EVENT_TIMEOUT,
            self.send_json(Method::POST, &path, &serde_json::json!({})),
        )
        .await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Whether a desktop of this person takes work for `agent` now.
    pub(crate) async fn has_desktop(&self, user: &str, agent: &str) -> Result<bool, Failure> {
        #[derive(Deserialize)]
        struct Desktop {
            online: bool,
        }
        let path = format!("users/{}/local-agents/{agent}", encoded(user));
        let response = self.send(Method::GET, &path).await?;
        if response.status() != StatusCode::OK {
            return Err(format!("node answered {}", response.status()).into());
        }
        let said = to_bytes(Body::new(response.into_body()), SHORT_ANSWER).await?;
        Ok(serde_json::from_slice::<Desktop>(&said)?.online)
    }

    /// Ends the runs of `agent` for this person, and answers once they have.
    /// No time limit, as on Node: the tool a run is in finishes first.
    pub(crate) async fn stop_runs(&self, user: &str, agent: &str) -> Result<(), Failure> {
        self.tell(&format!(
            "users/{}/local-agents/{agent}/stop",
            encoded(user)
        ))
        .await
    }

    /// The Settings view of this person's accounts once `provider` is their
    /// default, as Node writes it, or `None` when they cannot use it now.
    pub(crate) async fn view_with_default(
        &self,
        user: &str,
        provider: &str,
    ) -> Result<Option<Bytes>, Failure> {
        let path = format!("users/{}/default/{}", encoded(user), encoded(provider));
        let response = self.send(Method::GET, &path).await?;
        match response.status() {
            StatusCode::OK => {
                let view = to_bytes(Body::new(response.into_body()), LARGEST_VIEW).await?;
                Ok(Some(view))
            }
            StatusCode::CONFLICT => Ok(None),
            status => Err(format!("node answered {status}").into()),
        }
    }

    /// Has Node look again, in the background, at the work waiting on the
    /// canvases this person can edit.
    pub(crate) fn wake(self: &Arc<Self>, user: &str) {
        let (node, path) = (Arc::clone(self), format!("users/{}/wake", encoded(user)));
        tokio::spawn(async move {
            if let Err(error) = node.tell(&path).await {
                eprintln!("waiting work not woken, node did not answer: {error}");
            }
        });
    }

    async fn post_json_answer(&self, path: &str, body: &Value) -> Result<Value, Failure> {
        let response = timeout(EVENT_TIMEOUT, self.send_json(Method::POST, path, body)).await??;
        if response.status() != StatusCode::OK {
            return Err(format!("node answered {}", response.status()).into());
        }
        let bytes = to_bytes(Body::new(response.into_body()), LARGEST_VIEW).await?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    /// Node decides what a chat line answers and parses its model pick.
    pub(crate) async fn chat_prepare(&self, body: &Value) -> Result<Value, Failure> {
        self.post_json_answer("chat/prepare", body).await
    }

    /// Spend one resident task for a chat ask, as Node's own route does.
    pub(crate) async fn chat_consume(&self, user: &str) -> Result<Value, Failure> {
        self.post_json_answer("chat/consume", &serde_json::json!({ "userId": user }))
            .await
    }

    /// Give back a chat ask's resident task that was never written.
    pub(crate) async fn chat_refund(&self, user: &str) -> Result<(), Failure> {
        let response = timeout(
            EVENT_TIMEOUT,
            self.send_json(
                Method::POST,
                "chat/refund",
                &serde_json::json!({ "userId": user }),
            ),
        )
        .await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Node resolves who a comment @mentions and which resident role it names.
    pub(crate) async fn comment_prepare(&self, body: &Value) -> Result<Value, Failure> {
        self.post_json_answer("comments/prepare", body).await
    }

    /// Spend one resident task for a comment that @mentions a resident role.
    pub(crate) async fn comment_consume(&self, user: &str) -> Result<Value, Failure> {
        self.post_json_answer("comments/consume", &serde_json::json!({ "userId": user }))
            .await
    }

    /// Give back a comment ask's resident task that was never written.
    pub(crate) async fn comment_refund(&self, user: &str) -> Result<(), Failure> {
        let response = timeout(
            EVENT_TIMEOUT,
            self.send_json(
                Method::POST,
                "comments/refund",
                &serde_json::json!({ "userId": user }),
            ),
        )
        .await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    /// Whether a chat ask is waiting on its plan (and which plan message), as
    /// the Node run registry knows it before Stop.
    pub(crate) async fn chat_stop_info(&self, id: &str) -> Result<Value, Failure> {
        self.post_json_answer("chat/stop-info", &serde_json::json!({ "id": id }))
            .await
    }

    /// Node applies the committed chat line to its memory, runs and wake-up.
    pub(crate) async fn chat_committed(&self, body: &Value) -> Result<(), Failure> {
        let response = timeout(
            EVENT_TIMEOUT,
            self.send_json(Method::POST, "chat/committed", body),
        )
        .await??;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(format!("node answered {}", response.status()).into());
        }
        Ok(())
    }

    async fn tell(&self, path: &str) -> Result<(), Failure> {
        let status = self.send(Method::POST, path).await?.status();
        // Any other success is not the route that answered.
        if status != StatusCode::NO_CONTENT {
            return Err(format!("node answered {status}").into());
        }
        Ok(())
    }

    /// The number the canvas has now. The file is opened each time: one deleted
    /// and made anew would otherwise be read in its old state for ever.
    pub(crate) fn version_of(&self, canvas: &str) -> io::Result<u64> {
        let mut number = [0; 8];
        let at = NUMBERS_AT + 8 * u64::from(number_of(canvas));
        read_at(&self.versions, at, &mut number)?;
        Ok(u64::from_le_bytes(number))
    }
}

pub(crate) fn encoded(name: &str) -> PercentEncode<'_> {
    utf8_percent_encode(name, NON_ALPHANUMERIC)
}

fn read_at(file: &Path, at: u64, bytes: &mut [u8]) -> io::Result<()> {
    let mut file = File::open(file)?;
    file.seek(SeekFrom::Start(at))?;
    file.read_exact(bytes)
}

/// Node takes a new secret each time it starts.
pub(crate) fn secret_in(file: &Path) -> Result<HeaderValue, Failure> {
    let mut head = [0; MAGIC.len() + SECRET_LENGTH];
    read_at(file, 0, &mut head)?;
    let secret = head
        .strip_prefix(MAGIC)
        .ok_or("not a file of canvas versions")?;
    let mut secret = HeaderValue::from_bytes(secret)?;
    secret.set_sensitive(true);
    Ok(secret)
}

/// FNV-1a, folded to the count of numbers, as `numberOf` does on Node.
fn number_of(canvas: &str) -> u32 {
    let hash = canvas.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    });
    ((hash >> 16) ^ hash) & (NUMBERS - 1)
}

#[cfg(test)]
pub(crate) mod tests {
    use std::{env, fs, process};

    use super::*;

    #[test]
    fn numbers_match_those_of_node() {
        // From `numberOf`, which tests/canvasVersions.test.ts holds to these.
        for (canvas, number) in [("", 7_385), ("9QOq59bIOD", 51_932), ("été-✓", 948)] {
            assert_eq!(number_of(canvas), number, "{canvas}");
        }
    }

    /// A file Node could have written, with every number at 0.
    pub(crate) fn versions(name: &str) -> io::Result<PathBuf> {
        let file = env::temp_dir().join(format!("diazo-canvases-{name}-{}", process::id()));
        let head = [MAGIC, &[b'a'; SECRET_LENGTH]].concat();
        let mut whole = vec![0; NUMBERS_AT as usize + 8 * NUMBERS as usize];
        whole[..head.len()].copy_from_slice(&head);
        fs::write(&file, whole)?;
        Ok(file)
    }
}
