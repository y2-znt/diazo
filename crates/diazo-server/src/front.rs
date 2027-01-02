//! Standing in front of the Node server: every request goes to it, and its
//! answer comes back as it is sent, WebSocket included. The canvas route and
//! the rooms, when they are there, take what they can before that.

use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Once},
    time::Duration,
};

use axum::{
    Json, Router,
    body::{Body, Bytes, HttpBody, to_bytes},
    extract::{ConnectInfo, Path, Query, Request, State},
    http::{
        HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, Version,
        header::{
            CONNECTION, FORWARDED, HOST, PROXY_AUTHENTICATE, PROXY_AUTHORIZATION, TE, TRAILER,
            TRANSFER_ENCODING, UPGRADE, VIA,
        },
        request,
        uri::Scheme,
    },
    response::{IntoResponse, Response},
    routing::{any, delete, get, post},
};
use hyper::upgrade::{self, OnUpgrade};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioIo, TokioTimer},
};
use serde::Serialize;
use tokio::io::copy_bidirectional;

use crate::webhook_outbound::WebhookOutbound;

use crate::{
    agent_default::{self, AgentDefault},
    agent_keys::{self, AgentKeys},
    automations::{self, Automations},
    canvas_access::CanvasAccess,
    canvas_activity::{ActivityWrite, DecisionWrite},
    canvas_cards::{self, CardRoutes},
    canvas_chat::{self, ChatRoutes},
    canvas_components::{self, ComponentRoutes},
    canvas_content::{self, ContentRoutes},
    canvas_design::{self, DesignRoutes},
    canvas_edits::CanvasEdits,
    canvas_feedback_routes::{self, FeedbackRoutes},
    canvas_frames::{self, FrameRoutes},
    canvas_lifecycle::{self, CanvasLifecycle},
    canvas_load::CanvasLoad,
    canvas_owner::{CanvasOwner, OwnerCanvasRead},
    canvas_reviews::{self, ReviewRoutes},
    canvas_route::CanvasRoute,
    canvas_runs_routes::{self, RunRoutes},
    connections::{self, Connections},
    job_host::{self, JobHost},
    local_agents::{self, LocalAgents},
    mail::Mail,
    mcp_connections::McpConnections,
    mcp_metadata::McpMetadata,
    model_accounts::ModelAccounts,
    notifications::{self, Notifications},
    preferences::{self, BODY_LIMIT, Preferences, too_large},
    rooms::Rooms,
    service_webhooks::{self, ServiceWebhooks},
    session::Sessions,
    session_writes::SessionWrites,
    web::Web,
    workspaces::{self, Workspaces},
};

const FORWARDED_FOR: HeaderName = HeaderName::from_static("x-forwarded-for");

/// `server/rustForward.ts` looks for this name, so that the two servers never
/// send one request back and forth.
const NAME: HeaderValue = HeaderValue::from_static("1.1 diazo-server");

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Node closes a connection unused for 5 s. Reusing it at that moment would
/// lose the request, so it is given up first.
const IDLE_TIMEOUT: Duration = Duration::from_secs(3);

/// They speak about one connection, and there are two here.
const HOP_BY_HOP: [HeaderName; 9] = [
    CONNECTION,
    HeaderName::from_static("keep-alive"),
    HeaderName::from_static("proxy-connection"),
    PROXY_AUTHENTICATE,
    PROXY_AUTHORIZATION,
    TE,
    TRAILER,
    TRANSFER_ENCODING,
    UPGRADE,
];

/// Node decides who asks, and for which site, from these: a client may not have
/// them removed by naming them in `Connection`.
const NEVER_STRIPPED: [HeaderName; 3] = [HOST, FORWARDED, FORWARDED_FOR];

#[derive(Clone)]
struct Front {
    node: Uri,
    client: Client<HttpConnector, Body>,
    parts: Arc<Parts>,
}

/// What this server does itself. Without them, it is all for Node.
#[derive(Default)]
pub struct Parts {
    /// CANVAS_OWNER=rust: owned canvas routes never fall back to Node.
    pub strict_canvas: bool,
    pub mcp_metadata: Option<McpMetadata>,
    pub mcp_connections: Option<McpConnections>,
    pub canvases: Option<CanvasRoute>,
    pub canvas_load: Option<CanvasLoad>,
    pub canvas_edits: Option<CanvasEdits>,
    pub canvas_lifecycle: Option<Arc<CanvasLifecycle>>,
    pub canvas_access: Option<Arc<CanvasAccess>>,
    pub canvas_owner: Option<Arc<CanvasOwner>>,
    pub frame_routes: Option<FrameRoutes>,
    pub component_routes: Option<ComponentRoutes>,
    pub design_routes: Option<DesignRoutes>,
    pub content_routes: Option<ContentRoutes>,
    pub review_routes: Option<ReviewRoutes>,
    pub chat_routes: Option<ChatRoutes>,
    pub card_routes: Option<CardRoutes>,
    pub feedback_routes: Option<FeedbackRoutes>,
    pub run_routes: Option<RunRoutes>,
    pub job_host: Option<Arc<JobHost>>,
    pub rooms: Option<Arc<Rooms>>,
    pub mail: Option<Mail>,
    pub webhooks: Option<WebhookOutbound>,
    pub connections: Option<Connections>,
    pub service_webhooks: Option<ServiceWebhooks>,
    pub preferences: Option<Preferences>,
    pub notifications: Option<Notifications>,
    pub automations: Option<Automations>,
    pub local_agents: Option<LocalAgents>,
    pub agent_default: Option<AgentDefault>,
    pub agent_keys: Option<AgentKeys>,
    pub model_accounts: Option<Arc<ModelAccounts>>,
    pub workspaces: Option<Workspaces>,
    pub session_preview: Option<Sessions>,
    pub session_writes: Option<SessionWrites>,
    pub web: Option<Web>,
}

/// A request on rows this server owns, and the part that answers it.
enum Own<'a> {
    Preferences(&'a Preferences, preferences::Asked),
    Notifications(&'a Notifications, notifications::Asked),
    Automations(&'a Automations, automations::Asked),
    LocalAgents(&'a LocalAgents, local_agents::Asked),
    AgentDefault(&'a AgentDefault),
    AgentKeys(&'a AgentKeys, agent_keys::Asked),
    Workspaces(&'a Workspaces, workspaces::Asked),
    Connections(&'a Connections, connections::Asked),
}

impl<'a> Own<'a> {
    fn of(parts: &'a Parts, method: &Method, uri: &Uri) -> Option<Self> {
        if let Some(part) = &parts.connections
            && let Some(asked) = connections::asked(method, uri)
        {
            return Some(Self::Connections(part, asked));
        }
        if let Some(part) = &parts.preferences
            && let Some(asked) = preferences::asked(method, uri)
        {
            return Some(Self::Preferences(part, asked));
        }
        if let Some(part) = &parts.notifications
            && let Some(asked) = notifications::asked(method, uri)
        {
            return Some(Self::Notifications(part, asked));
        }
        if (!parts.strict_canvas || method == Method::GET)
            && let Some(part) = &parts.automations
            && let Some(asked) = automations::asked(method, uri)
        {
            return Some(Self::Automations(part, asked));
        }
        if let Some(part) = &parts.local_agents
            && let Some(asked) = local_agents::asked(method, uri)
        {
            return Some(Self::LocalAgents(part, asked));
        }
        if let Some(part) = &parts.agent_default
            && agent_default::asked(method, uri)
        {
            return Some(Self::AgentDefault(part));
        }
        if let Some(part) = &parts.agent_keys
            && let Some(asked) = agent_keys::asked(method, uri)
        {
            return Some(Self::AgentKeys(part, asked));
        }
        if let Some(part) = &parts.workspaces
            && let Some(asked) = workspaces::asked(method, uri)
        {
            return Some(Self::Workspaces(part, asked));
        }
        None
    }

    /// The user of a request answered here, or `None` when it is Node's.
    async fn writer(&self, headers: &HeaderMap) -> Option<String> {
        match self {
            Self::Preferences(part, _) => part.writer(headers).await,
            Self::Notifications(part, _) => part.writer(headers).await,
            Self::Automations(part, _) => part.writer(headers).await,
            Self::LocalAgents(part, _) => part.writer(headers).await,
            Self::AgentDefault(part) => part.writer(headers).await,
            Self::AgentKeys(part, _) => part.writer(headers).await,
            Self::Workspaces(part, _) => part.writer(headers).await,
            Self::Connections(part, _) => part.writer(headers).await,
        }
    }

    async fn answer(
        self,
        user: &str,
        headers: &HeaderMap,
        uri: &Uri,
        body: &[u8],
    ) -> Option<Response> {
        match self {
            Self::Preferences(part, asked) => Some(part.answer(asked, user, headers, body).await),
            Self::Notifications(part, asked) => Some(part.answer(asked, user, headers, body).await),
            Self::Automations(part, asked) => Some(part.answer(asked, user, headers, body).await),
            Self::LocalAgents(part, asked) => Some(part.answer(asked, user, headers, body).await),
            Self::AgentDefault(part) => Some(part.save(user, headers, body).await),
            Self::AgentKeys(part, asked) => Some(part.answer(asked, user, headers, body).await),
            Self::Workspaces(part, asked) => Some(part.answer(asked, user, headers, body).await),
            Self::Connections(part, asked) => part.answer(asked, user, headers, uri, body).await,
        }
    }
}

#[derive(Serialize)]
struct Unavailable {
    error: &'static str,
}

/// `node` is the origin of the Node server, `http://127.0.0.1:4400`.
/// It needs the `ConnectInfo` that [`crate::serve::serve`] adds.
pub fn router(node: &str, parts: Parts) -> Result<Router, String> {
    let refused = || format!("not an http origin: {node}");
    let origin: Uri = node.parse().map_err(|_| refused())?;
    let bare = matches!(origin.path(), "" | "/") && origin.query().is_none();
    if origin.scheme() != Some(&Scheme::HTTP) || !bare {
        return Err(refused());
    }
    let mut connector = HttpConnector::new();
    connector.set_nodelay(true);
    connector.set_connect_timeout(Some(CONNECT_TIMEOUT));
    let client = Client::builder(TokioExecutor::new())
        .pool_timer(TokioTimer::new())
        .pool_idle_timeout(IDLE_TIMEOUT)
        .build(connector);
    let front = Front {
        node: origin,
        client,
        parts: Arc::new(parts),
    };
    let mut router = Router::new();
    if front.parts.preferences.is_some() {
        router = router.route("/internal/users/{user}/settings", delete(forget));
    }
    if front.parts.agent_keys.is_some() {
        router = router.route("/internal/agent-keys/{id}/used", post(used));
    }
    if front.parts.mail.is_some() {
        router = router.route("/internal/mail", post(mail_send));
    }
    if front.parts.webhooks.is_some() {
        router = router
            .route(
                "/internal/webhooks/screen",
                post(webhook_screen).layer(axum::extract::DefaultBodyLimit::max(BODY_LIMIT)),
            )
            .route(
                "/internal/webhooks/post",
                post(webhook_post).layer(axum::extract::DefaultBodyLimit::max(BODY_LIMIT)),
            );
    }
    if front.parts.session_writes.is_some() {
        router = router.route("/internal/session/writes", post(session_write));
    }
    if front.parts.model_accounts.is_some() {
        router = router.route(
            "/internal/model-accounts/{user}",
            post(model_account_change),
        );
    }
    if front.parts.canvas_load.is_some() {
        router = router.route(
            "/internal/test/canvases/{canvas}/comments",
            get(canvas_comments),
        );
    }
    if front.parts.canvas_access.is_some() {
        router = router.route(
            "/internal/test/canvases/{canvas}/access",
            get(canvas_access),
        );
        router = router.route(
            "/internal/canvas-owner/role/{canvas}",
            get(canvas_owner_role),
        );
    }
    if front.parts.canvas_edits.is_some() || front.parts.canvas_owner.is_some() {
        router = router.route(
            "/internal/canvas-edits",
            post(canvas_edit).layer(axum::extract::DefaultBodyLimit::max(10 * 1024 * 1024)),
        );
    }
    if front.parts.canvas_owner.is_some() {
        router = router
            .route("/internal/canvas-drain", post(canvas_drain))
            .route("/internal/rooms/{canvas}/emit", post(owner_emit))
            .route("/internal/canvas-owner/health", get(owner_health))
            .route("/internal/canvas-activity/log", post(canvas_activity_log))
            .route(
                "/internal/canvas-decisions/write",
                post(canvas_decision_write),
            )
            .route(
                "/internal/canvas-agent/read/{canvas}",
                get(owner_agent_read),
            )
            .route("/internal/canvas-agent/edit", post(owner_agent_edit))
            .route("/internal/canvas-chat/{action}", post(owner_chat))
            .route("/internal/canvas-tasks/{action}", post(owner_tasks))
            .route("/internal/canvas-feedback/{action}", post(owner_feedback))
            .route(
                "/internal/canvas-owner/{canvas}/{pin}",
                post(owner_pin_add).delete(owner_pin_remove),
            );
    }
    if front.parts.canvas_lifecycle.is_some() {
        router = router.route(
            "/internal/canvas-owner/purge-user/{user}",
            post(canvas_purge_user).layer(axum::extract::DefaultBodyLimit::max(1024 * 1024)),
        );
    }
    if cfg!(debug_assertions) && !front.parts.strict_canvas && front.parts.automations.is_some() {
        router = router
            .route("/internal/test/automations/tick", post(automations_tick))
            .route(
                "/internal/test/automations/workflows",
                post(automations_workflows),
            );
    }
    if let Some(jobs) = front.parts.job_host.as_ref() {
        if jobs.serves_public() {
            router = router.route("/agent-jobs/{id}/{verb}", any(job_public));
        }
        router = router
            .route("/internal/agent-jobs/control", post(job_control))
            .route("/internal/agent-jobs/clear", post(job_clear))
            .route("/internal/agent-jobs/purge", post(job_purge))
            .route("/internal/agent-jobs/close-ended", post(job_close_ended))
            .route("/internal/agent-jobs/run/{run}/close", post(job_close_run))
            .route(
                "/internal/agent-jobs/{id}/write",
                post(job_write).layer(axum::extract::DefaultBodyLimit::max(BODY_LIMIT)),
            )
            .route("/internal/agent-jobs/{id}/close", post(job_close))
            .route("/internal/agent-jobs/{id}/delete", post(job_delete));
    }
    if front.parts.workspaces.is_some() {
        router = router
            .route("/internal/users/{user}/purge", delete(workspace_purge))
            .route("/internal/workspaces/act", post(workspace_act))
            .route(
                "/internal/workspaces/{workspace}/members/{user}",
                delete(workspace_remove_member),
            )
            .route(
                "/internal/workspaces/{workspace}/members",
                post(workspace_add_member),
            )
            .route(
                "/internal/workspaces/{workspace}/invites/{invite}/accept",
                post(workspace_accept_invite),
            )
            .route(
                "/internal/workspaces/{workspace}/billing",
                post(workspace_billing),
            )
            .route(
                "/internal/workspaces/{workspace}/customer",
                post(workspace_customer),
            )
            .route(
                "/internal/workspaces/{workspace}/seats",
                post(workspace_seats),
            )
            .route(
                "/internal/workspace-invites/{invite}",
                delete(workspace_delete_invite),
            );
    }
    Ok(router.fallback(pass).with_state(front))
}

async fn session_write(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(writes) = front.parts.session_writes.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !writes.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    tokio::spawn(async move { writes.write(&body).await })
        .await
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn canvas_edit(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(owner) = front.parts.canvas_owner.as_ref() {
        if !peer.ip().to_canonical().is_loopback() || !owner.permits(&headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        return owner.edit(&body).await;
    }
    let Some(edits) = front.parts.canvas_edits.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !edits.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    edits.edit(&body).await
}

async fn owner_emit(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(canvas): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> StatusCode {
    let Some(owner) = front.parts.canvas_owner.as_ref() else {
        return StatusCode::NOT_FOUND;
    };
    if !peer.ip().to_canonical().is_loopback() || !owner.permits(&headers) {
        return StatusCode::NOT_FOUND;
    }
    let Ok(msg) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    if !matches!(
        msg["type"].as_str(),
        Some("status" | "frame:streaming" | "run" | "run:event" | "run:frame")
    ) {
        return StatusCode::BAD_REQUEST;
    }
    match owner
        .room_action(&canvas, crate::rooms::native::Action::Emit(msg))
        .await
    {
        Ok(_) => StatusCode::OK,
        Err(()) => StatusCode::SERVICE_UNAVAILABLE,
    }
}
async fn canvas_activity_log(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> StatusCode {
    let Some(owner) = front.parts.canvas_owner.as_ref() else {
        return StatusCode::NOT_FOUND;
    };
    if !peer.ip().to_canonical().is_loopback() || !owner.permits(&headers) {
        return StatusCode::NOT_FOUND;
    }
    let Ok(write) = serde_json::from_slice::<ActivityWrite>(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    match owner.log_activity(write).await {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(error) => {
            eprintln!(
                "canvas activity not saved: {}",
                crate::database::reasons(&*error)
            );
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}

async fn canvas_decision_write(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> StatusCode {
    let Some(owner) = front.parts.canvas_owner.as_ref() else {
        return StatusCode::NOT_FOUND;
    };
    if !peer.ip().to_canonical().is_loopback() || !owner.permits(&headers) {
        return StatusCode::NOT_FOUND;
    }
    let Ok(write) = serde_json::from_slice::<DecisionWrite>(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    match owner.write_decision(write).await {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(error) => {
            eprintln!(
                "canvas decision not saved: {}",
                crate::database::reasons(&*error)
            );
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}

async fn owner_chat(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(action): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let Some(chat) = front.parts.chat_routes.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !chat.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(body) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    chat.internal(&action, &headers, &body).await
}

async fn owner_tasks(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(action): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let Some(cards) = front.parts.card_routes.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !cards.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(body) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    cards.internal(&action, &headers, &body).await
}

async fn owner_feedback(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(action): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let Some(feedback) = front.parts.feedback_routes.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !feedback.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(body) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    feedback.internal(&action, &headers, &body).await
}

async fn canvas_drain(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let Some(owner) = front.parts.canvas_owner.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !owner.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match owner.drain().await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(failed) => {
            let failed: Vec<_> = failed
                .into_iter()
                .map(|(table, error)| serde_json::json!({ "table": table, "error": error }))
                .collect();
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({ "ok": false, "failed": failed })),
            )
                .into_response()
        }
    }
}

async fn owner_agent_read(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(canvas): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(owner) = front.parts.canvas_owner.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !owner.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match owner.read_canvas(&canvas, None, "edit").await {
        OwnerCanvasRead::Answer(text) => axum::http::Response::builder()
            .status(StatusCode::OK)
            .header(
                axum::http::header::CONTENT_TYPE,
                "application/json; charset=utf-8",
            )
            .body(Body::from(text))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        OwnerCanvasRead::Refused(repairs) => (
            StatusCode::CONFLICT,
            [(
                axum::http::header::CONTENT_TYPE,
                "application/json; charset=utf-8",
            )],
            crate::canvas_state::refusal_json_text(&repairs),
        )
            .into_response(),
        OwnerCanvasRead::Missing | OwnerCanvasRead::PageNotFound => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "not found" })),
        )
            .into_response(),
        OwnerCanvasRead::Unavailable => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "error": "the canvas load is not available, try again" })),
        )
            .into_response(),
    }
}

async fn owner_agent_edit(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    let Some(owner) = front.parts.canvas_owner.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let headers = request.headers().clone();
    if !peer.ip().to_canonical().is_loopback() || !owner.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let body = match to_bytes(request.into_body(), 10 * 1024 * 1024).await {
        Ok(body) => body,
        Err(_) => return too_large(&headers).await,
    };
    owner.agent_edit(&body).await
}

async fn owner_health(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let Some(owner) = front.parts.canvas_owner.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !owner.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    Json(owner.health()).into_response()
}

async fn owner_pin_add(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((canvas, pin)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    owner_pin(&front, peer, &canvas, &pin, &headers, true)
}

async fn owner_pin_remove(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((canvas, pin)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    owner_pin(&front, peer, &canvas, &pin, &headers, false)
}

fn owner_pin(
    front: &Front,
    peer: SocketAddr,
    canvas: &str,
    pin: &str,
    headers: &HeaderMap,
    add: bool,
) -> Response {
    let Some(owner) = front.parts.canvas_owner.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !owner.permits(headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match (pin, add) {
        ("room", true) => owner.retain_room(canvas),
        ("room", false) => owner.release_room(canvas),
        ("hold", true) => owner.retain_hold(canvas),
        ("hold", false) => owner.release_hold(canvas),
        _ => return StatusCode::NOT_FOUND.into_response(),
    }
    Json(serde_json::json!({ "ok": true })).into_response()
}

async fn automations_tick(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(automations) = front.parts.automations.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !automations.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let now = if body.is_empty() {
        crate::session::now_ms()
    } else {
        match serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|value| value.get("now").and_then(serde_json::Value::as_i64))
        {
            Some(now) => now,
            None => return StatusCode::BAD_REQUEST.into_response(),
        }
    };
    match automations.tick(now).await {
        Ok(fired) => Json(serde_json::json!({ "fired": fired })).into_response(),
        Err(error) => {
            eprintln!(
                "automations tick failed: {}",
                crate::database::reasons(&*error)
            );
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    }
}

async fn automations_workflows(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let Some(automations) = front.parts.automations.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !automations.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match automations.tick_workflows().await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

async fn canvas_purge_user(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(user): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(lifecycle) = front.parts.canvas_lifecycle.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !lifecycle.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    lifecycle.purge_user(&user, &body).await
}

async fn canvas_comments(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(canvas): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(load) = front.parts.canvas_load.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !load.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    load.comments(&canvas, &headers).await
}

async fn canvas_access(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(canvas): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let Some(access) = front.parts.canvas_access.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !access.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let message = query.get("message").map_or("cursor", String::as_str);
    let editing = query.get("editing").is_some_and(|value| value == "1");
    access
        .snapshot_answer(&canvas, &headers, message, editing)
        .await
}

async fn canvas_owner_role(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(canvas): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(access) = front.parts.canvas_access.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !access.permits(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match access.role_decision(&headers, &canvas).await {
        Ok(decision) => Json(serde_json::json!({
            "exists": decision.exists,
            "role": decision.role.map(|role| role.as_str()),
        }))
        .into_response(),
        Err(error) => {
            eprintln!(
                "canvas role decision failed: {}",
                crate::database::reasons(&*error)
            );
            crate::canvas_owner::error_response(
                &headers,
                StatusCode::SERVICE_UNAVAILABLE,
                crate::node::AWAY,
            )
            .await
        }
    }
}

async fn model_account_change(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(user): Path<String>,
    request: Request,
) -> Response {
    let Some(accounts) = front.parts.model_accounts.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !peer.ip().to_canonical().is_loopback() || !accounts.permits(request.headers()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(body) = to_bytes(request.into_body(), BODY_LIMIT + 32 * 1024).await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    tokio::spawn(async move { accounts.change(&user, &body).await })
        .await
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn workspace_purge(
    State(front): State<Front>,
    Path(user): Path<String>,
    headers: HeaderMap,
) -> Response {
    tokio::spawn(async move {
        let Some(workspaces) = &front.parts.workspaces else {
            return StatusCode::NOT_FOUND.into_response();
        };
        workspaces.internal_purge(&user, &headers).await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn workspace_act(State(front): State<Front>, headers: HeaderMap, body: Bytes) -> Response {
    tokio::spawn(async move {
        let Some(workspaces) = &front.parts.workspaces else {
            return StatusCode::NOT_FOUND.into_response();
        };
        workspaces.internal_act(&headers, &body).await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn workspace_remove_member(
    State(front): State<Front>,
    Path((workspace, user)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    tokio::spawn(async move {
        let Some(workspaces) = &front.parts.workspaces else {
            return StatusCode::NOT_FOUND.into_response();
        };
        workspaces
            .internal_remove_member(&workspace, &user, &headers)
            .await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn workspace_add_member(
    State(front): State<Front>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    tokio::spawn(async move {
        let Some(workspaces) = &front.parts.workspaces else {
            return StatusCode::NOT_FOUND.into_response();
        };
        workspaces
            .internal_add_member(&workspace, &headers, &body)
            .await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn workspace_accept_invite(
    State(front): State<Front>,
    Path((workspace, invite)): Path<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    tokio::spawn(async move {
        let Some(workspaces) = &front.parts.workspaces else {
            return StatusCode::NOT_FOUND.into_response();
        };
        workspaces
            .internal_accept_invite(&workspace, &invite, &headers, &body)
            .await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn workspace_delete_invite(
    State(front): State<Front>,
    Path(invite): Path<String>,
    headers: HeaderMap,
) -> Response {
    tokio::spawn(async move {
        let Some(workspaces) = &front.parts.workspaces else {
            return StatusCode::NOT_FOUND.into_response();
        };
        workspaces.internal_delete_invite(&invite, &headers).await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn workspace_billing(
    State(front): State<Front>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    tokio::spawn(async move {
        let Some(workspaces) = &front.parts.workspaces else {
            return StatusCode::NOT_FOUND.into_response();
        };
        workspaces
            .internal_billing(&workspace, &headers, &body)
            .await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn workspace_customer(
    State(front): State<Front>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    tokio::spawn(async move {
        let Some(workspaces) = &front.parts.workspaces else {
            return StatusCode::NOT_FOUND.into_response();
        };
        workspaces
            .internal_customer(&workspace, &headers, &body)
            .await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn workspace_seats(
    State(front): State<Front>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    tokio::spawn(async move {
        let Some(workspaces) = &front.parts.workspaces else {
            return StatusCode::NOT_FOUND.into_response();
        };
        workspaces.internal_seats(&workspace, &headers, &body).await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// `purgeUserData` on Node, before an account goes: the tables are Rust's.
async fn forget(
    State(front): State<Front>,
    Path(user): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(preferences) = &front.parts.preferences else {
        return StatusCode::NOT_FOUND.into_response();
    };
    preferences.forget(&headers, &user).await
}

/// `sendMail` on Node, when Rust is in front: the SMTP connection is Rust's.
async fn mail_send(State(front): State<Front>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(mail) = &front.parts.mail else {
        return StatusCode::NOT_FOUND.into_response();
    };
    mail.send(&headers, &body).await
}

async fn webhook_screen(State(front): State<Front>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(webhooks) = &front.parts.webhooks else {
        return StatusCode::NOT_FOUND.into_response();
    };
    webhooks.screen(&headers, &body).await
}

async fn webhook_post(State(front): State<Front>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(webhooks) = &front.parts.webhooks else {
        return StatusCode::NOT_FOUND.into_response();
    };
    webhooks.post(&headers, &body).await
}

/// `verifyAgentKey` on Node, when an agent comes with this key.
async fn used(State(front): State<Front>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let Some(agent_keys) = &front.parts.agent_keys else {
        return StatusCode::NOT_FOUND.into_response();
    };
    agent_keys.used(&headers, &id).await
}

async fn job_public(
    State(front): State<Front>,
    Path((id, verb)): Path<(String, String)>,
    request: Request,
) -> Response {
    let Some(jobs) = front.parts.job_host.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    jobs.answer(id, verb, request).await
}

fn job_permits(front: &Front, peer: SocketAddr, headers: &HeaderMap) -> Option<Arc<JobHost>> {
    let jobs = front.parts.job_host.as_ref()?;
    if !peer.ip().to_canonical().is_loopback() || !jobs.permits(headers) {
        return None;
    }
    Some(Arc::clone(jobs))
}

fn clock_field(body: &Bytes, key: &str) -> Result<i64, Response> {
    let value: serde_json::Value =
        serde_json::from_slice(body).map_err(|_| StatusCode::BAD_REQUEST.into_response())?;
    value
        .get(key)
        .and_then(serde_json::Value::as_i64)
        .ok_or_else(|| StatusCode::BAD_REQUEST.into_response())
}

async fn job_control(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(jobs) = job_permits(&front, peer, &headers) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let value = match job_host::callback_body(&body) {
        Ok(value) => value,
        Err(refused) => return refused,
    };
    job_host::callback_result(jobs.control(&value).await)
}

async fn job_clear(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let Some(jobs) = job_permits(&front, peer, &headers) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    job_host::callback_result(jobs.clear().await)
}

async fn job_purge(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(jobs) = job_permits(&front, peer, &headers) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let before = match clock_field(&body, "before") {
        Ok(value) => value,
        Err(refused) => return refused,
    };
    let created_before = match clock_field(&body, "createdBefore") {
        Ok(value) => value,
        Err(refused) => return refused,
    };
    job_host::callback_result(jobs.purge(before, created_before).await)
}

async fn job_close_ended(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(jobs) = job_permits(&front, peer, &headers) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let now = match clock_field(&body, "now") {
        Ok(value) => value,
        Err(refused) => return refused,
    };
    job_host::callback_result(jobs.close_ended(now).await)
}

async fn job_close_run(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(run): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(jobs) = job_permits(&front, peer, &headers) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let value: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    let now = match value.get("now").and_then(serde_json::Value::as_i64) {
        Some(now) => now,
        None => return StatusCode::BAD_REQUEST.into_response(),
    };
    let except = value.get("except").and_then(serde_json::Value::as_str);
    job_host::callback_result(jobs.close_run(&run, except, now).await)
}

async fn job_write(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(jobs) = job_permits(&front, peer, &headers) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let value = match job_host::callback_body(&body) {
        Ok(value) => value,
        Err(refused) => return refused,
    };
    job_host::callback_result(jobs.write(&id, &value).await)
}

async fn job_close(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(jobs) = job_permits(&front, peer, &headers) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let now = match clock_field(&body, "now") {
        Ok(value) => value,
        Err(refused) => return refused,
    };
    job_host::callback_result(jobs.close(&id, now).await)
}

async fn job_delete(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(jobs) = job_permits(&front, peer, &headers) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    job_host::callback_result(jobs.delete(&id).await)
}

async fn pass(
    State(front): State<Front>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    if Own::of(&front.parts, request.method(), request.uri()).is_none() {
        return route(front, peer, request).await;
    }
    // A browser that leaves drops this future. On rows this server owns, what
    // was asked is still carried out, as Node does.
    let done = tokio::spawn(route(front, peer, request)).await;
    done.unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn route(front: Front, peer: SocketAddr, mut request: Request) -> Response {
    // Our own request to Node always has one, which would hide its absence.
    if request.version() == Version::HTTP_11 && !request.headers().contains_key(HOST) {
        return (StatusCode::BAD_REQUEST, [(CONNECTION, "close")]).into_response();
    }
    let Some(uri) = on_node(&front.node, request.uri()) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let protocol = asked_protocol(request.headers());
    if request.version() == Version::HTTP_10 && protocol.as_ref().is_some_and(is_websocket) {
        return needs_http_11();
    }
    if protocol.is_none()
        && request.body().is_end_stream()
        && let Some(web) = &front.parts.web
        && let Some(answer) = web
            .answer(request.method(), request.uri(), request.headers())
            .await
    {
        return answer;
    }
    if protocol.is_none()
        && let Some(frames) = &front.parts.frame_routes
        && let Some(asked) = canvas_frames::asked(request.method(), request.uri())
    {
        return frames.answer(asked, request).await;
    }
    if protocol.is_none()
        && let Some(components) = &front.parts.component_routes
        && let Some(asked) = canvas_components::asked(request.method(), request.uri())
    {
        return components.answer(asked, request.headers()).await;
    }
    if protocol.is_none()
        && let Some(design) = &front.parts.design_routes
        && let Some(asked) = canvas_design::asked(request.method(), request.uri())
    {
        return design.answer(asked, request).await;
    }
    if protocol.is_none()
        && let Some(reviews) = &front.parts.review_routes
        && let Some(asked) = canvas_reviews::asked(request.method(), request.uri())
    {
        return reviews.answer(asked, request).await;
    }
    if protocol.is_none()
        && let Some(cards) = &front.parts.card_routes
        && let Some(asked) = canvas_cards::asked(request.method(), request.uri())
    {
        return cards.answer(asked, request).await;
    }
    if protocol.is_none()
        && let Some(feedback) = &front.parts.feedback_routes
        && let Some(asked) = canvas_feedback_routes::asked(request.method(), request.uri())
    {
        return feedback.answer(asked, request).await;
    }
    if protocol.is_none()
        && let Some(chat) = &front.parts.chat_routes
        && let Some(asked) = canvas_chat::asked(request.method(), request.uri())
    {
        return chat.answer(asked, request).await;
    }
    if protocol.is_none()
        && let Some(runs) = &front.parts.run_routes
        && let Some(asked) = canvas_runs_routes::asked(request.method(), request.uri())
    {
        return runs.answer(asked, request).await;
    }
    if protocol.is_none()
        && let Some(content) = &front.parts.content_routes
        && let Some(asked) = canvas_content::asked(request.method(), request.uri())
    {
        return content.answer(asked, request).await;
    }
    if peer.ip().to_canonical().is_loopback()
        && protocol.is_none()
        && request.body().is_end_stream()
        && let Some(sessions) = &front.parts.session_preview
        && let Some(answer) = sessions
            .preview(request.method(), request.uri(), request.headers())
            .await
    {
        return answer;
    }
    if protocol.is_none()
        && let Some(lifecycle) = &front.parts.canvas_lifecycle
        && let Some(asked) = canvas_lifecycle::asked(request.method(), request.uri())
    {
        let (parts, body) = match whole(request).await {
            Ok(whole) => whole,
            Err(refused) => return refused,
        };
        return lifecycle.answer(asked, &parts.headers, &body).await;
    }
    if protocol.is_none() && request.body().is_end_stream() {
        let (method, uri, headers) = (request.method(), request.uri(), request.headers());
        if let Some(load) = &front.parts.canvas_load
            && let Some(answer) = load.answer(method, uri, headers).await
        {
            return answer;
        }
        if let Some(canvases) = &front.parts.canvases
            && let Some(answer) = canvases.answer(method, uri, headers).await
        {
            return answer;
        }
    }
    if protocol.is_none()
        && let Some(connections) = &front.parts.connections
        && let Some(answer) = connections.relay(request.method(), request.uri(), request.headers())
    {
        return answer;
    }
    if protocol.is_none()
        && let Some(webhooks) = &front.parts.service_webhooks
        && let Some(provider) = service_webhooks::asked(request.method(), request.uri())
        && content_length_within(request.headers(), service_webhooks::BODY_LIMIT)
    {
        let (parts, body) = match whole(request).await {
            Ok(whole) => whole,
            Err(refused) => return refused,
        };
        match webhooks.answer(provider, &parts.headers, &body).await {
            service_webhooks::Answer::Answered(response) => return response,
            service_webhooks::Answer::Pass => {
                request = Request::from_parts(parts, Body::from(body));
            }
        }
    }
    if front.parts.strict_canvas
        && protocol.is_none()
        && is_owned_canvas_request(request.method(), request.uri())
    {
        return strict_unavailable(request.headers()).await;
    }
    if protocol.is_none()
        && let Some(own) = Own::of(&front.parts, request.method(), request.uri())
        && let Some(user) = own.writer(request.headers()).await
    {
        let body_to_come = !request.body().is_end_stream();
        let (parts, body) = match whole(request).await {
            Ok(whole) => whole,
            Err(refused) => return refused,
        };
        // The session may have been closed while the body was on its way, and
        // Node reads it after. When it no longer says the same person, the
        // request goes to Node, which refuses or writes as it would alone.
        if (!body_to_come || own.writer(&parts.headers).await.as_ref() == Some(&user))
            && let Some(answer) = own.answer(&user, &parts.headers, &parts.uri, &body).await
        {
            return answer;
        }
        request = Request::from_parts(parts, Body::from(body));
    }
    if peer.ip().to_canonical().is_loopback()
        && protocol.is_none()
        && request.body().is_end_stream()
        && let Some(metadata) = &front.parts.mcp_metadata
        && let Some(answer) = metadata.answer(request.method(), request.uri(), request.headers())
    {
        return answer;
    }
    if peer.ip().to_canonical().is_loopback()
        && protocol.is_none()
        && request.body().is_end_stream()
        && let Some(connections) = &front.parts.mcp_connections
        && let Some(answer) = connections
            .answer(request.method(), request.uri(), request.headers())
            .await
    {
        return answer;
    }
    if request.uri().path() == "/ws"
        && let (Some(owner), Some(access)) = (&front.parts.canvas_owner, &front.parts.canvas_access)
    {
        if protocol.is_none() {
            return StatusCode::BAD_REQUEST.into_response();
        }
        return crate::rooms::native::open(&mut request, owner.clone(), access.clone());
    }
    if front.parts.strict_canvas && request.uri().path() == "/ws" {
        return strict_unavailable(request.headers()).await;
    }
    let rooms = front.parts.rooms.as_ref();
    let entrance = rooms.and_then(|rooms| rooms.entrance(&request));
    let from_client = protocol.as_ref().map(|_| upgrade::on(&mut request));

    *request.uri_mut() = uri;
    *request.version_mut() = Version::HTTP_11;
    let headers = request.headers_mut();
    strip_hop_by_hop(headers);
    name_the_client(headers, peer.ip());
    headers.append(VIA, NAME);
    let from_client = match (entrance, from_client) {
        (Some(entrance), Some(browser)) => return entrance.open(browser, headers),
        (_, from_client) => from_client,
    };
    if let Some(protocol) = protocol {
        switch_to(headers, protocol);
    }

    let mut response = match front.client.request(request).await {
        Ok(response) => response,
        Err(error) => {
            eprintln!("node did not answer: {error:?}");
            let body = Unavailable {
                error: "the server is not available, try again",
            };
            return (StatusCode::BAD_GATEWAY, Json(body)).into_response();
        }
    };

    let switched = response.status() == StatusCode::SWITCHING_PROTOCOLS;
    let protocol = asked_protocol(response.headers()).filter(|_| switched);
    strip_hop_by_hop(response.headers_mut());
    if let (Some(from_client), Some(protocol)) = (from_client, protocol) {
        switch_to(response.headers_mut(), protocol);
        tokio::spawn(join(from_client, upgrade::on(&mut response)));
    }
    response.map(Body::new)
}

fn is_owned_canvas_request(method: &Method, uri: &Uri) -> bool {
    /* GitHub App links and connections are answered by `connections` in
    Rust, writes included (their row stays Node's through an internal call). */
    if crate::connections::asked(method, uri).is_some() {
        return false;
    }
    if crate::canvas_frames::asked(method, uri).is_some()
        || crate::canvas_design::asked(method, uri).is_some()
        || crate::canvas_content::asked(method, uri).is_some()
        || crate::canvas_lifecycle::asked(method, uri).is_some()
        || crate::canvas_route::asked(method, uri).is_some()
    {
        return true;
    }
    let path = uri.path().to_ascii_lowercase();
    let path = path.trim_end_matches('/');
    let under = |prefix: &str| path == prefix || path.starts_with(&format!("{prefix}/"));
    if *method == Method::POST && path.starts_with("/api/canvases/") && path.ends_with("/assets") {
        return false;
    }
    under("/api/canvases") || under("/api/frames") || under("/api/comments")
}

async fn strict_unavailable(headers: &HeaderMap) -> Response {
    crate::canvas_owner::error_response(headers, StatusCode::SERVICE_UNAVAILABLE, crate::node::AWAY)
        .await
}

/// A body whose announced length fits `limit`; an absent one streams in.
fn content_length_within(headers: &HeaderMap, limit: usize) -> bool {
    match headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
    {
        None => true,
        Some(value) => value
            .trim()
            .parse::<u64>()
            .is_ok_and(|length| length <= limit as u64),
    }
}

/// The head and the body of a request answered here, as far as Express reads.
async fn whole(request: Request) -> Result<(request::Parts, Bytes), Response> {
    let (parts, body) = request.into_parts();
    match to_bytes(body, BODY_LIMIT).await {
        Ok(body) => Ok((parts, body)),
        Err(_) => Err(too_large(&parts.headers).await),
    }
}

fn is_websocket(protocol: &HeaderValue) -> bool {
    protocol.as_bytes().eq_ignore_ascii_case(b"websocket")
}

/// Node switches protocols for HTTP/1.0 too, hyper does not. Browsers never ask
/// so: it is a proxy, and only its settings can change that.
fn needs_http_11() -> Response {
    static SAID: Once = Once::new();
    SAID.call_once(|| {
        eprintln!(
            "a WebSocket was asked for over HTTP/1.0, so no canvas can open: \
             set `proxy_http_version 1.1;` in nginx, or the same in the proxy in front"
        );
    });
    let headers = [(CONNECTION, "upgrade"), (UPGRADE, "websocket")];
    (StatusCode::UPGRADE_REQUIRED, headers).into_response()
}

/// The same path and query, byte for byte, on the Node server.
fn on_node(node: &Uri, asked: &Uri) -> Option<Uri> {
    let mut parts = asked.clone().into_parts();
    parts.scheme = node.scheme().cloned();
    parts.authority = node.authority().cloned();
    Uri::from_parts(parts).ok()
}

/// What `Upgrade` names, when `Connection` says it is meant.
fn asked_protocol(headers: &HeaderMap) -> Option<HeaderValue> {
    connection_names(headers)
        .any(|name| name.eq_ignore_ascii_case("upgrade"))
        .then(|| headers.get(UPGRADE).cloned())
        .flatten()
}

fn switch_to(headers: &mut HeaderMap, protocol: HeaderValue) {
    headers.insert(CONNECTION, HeaderValue::from_static("upgrade"));
    headers.insert(UPGRADE, protocol);
}

fn connection_names(headers: &HeaderMap) -> impl Iterator<Item = &str> {
    headers
        .get_all(CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
}

fn strip_hop_by_hop(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = connection_names(headers)
        .filter_map(|name| name.parse().ok())
        .filter(|name| !NEVER_STRIPPED.contains(name))
        .collect();
    for name in HOP_BY_HOP.iter().chain(&named) {
        headers.remove(name);
    }
}

/// Node takes the client from the last hop of `X-Forwarded-For`, or from the
/// connection, which is now ours. A proxy before us has already named the
/// client. One on this machine stays unnamed, as it is without us: Node treats
/// a direct local caller apart (`isSameMachine`), and nobody else may pass for it.
fn name_the_client(headers: &mut HeaderMap, peer: IpAddr) {
    let peer = peer.to_canonical();
    // For Node an empty one names nobody, and the caller is then our own address.
    let named = headers
        .get_all(FORWARDED_FOR)
        .iter()
        .any(|value| !value.as_bytes().iter().all(|byte| b" \t,".contains(byte)));
    if named || peer.is_loopback() {
        return;
    }
    if let Ok(peer) = HeaderValue::from_str(&peer.to_string()) {
        headers.insert(FORWARDED_FOR, peer);
    }
}

async fn join(client: OnUpgrade, node: OnUpgrade) {
    let (Ok(client), Ok(node)) = tokio::join!(client, node) else {
        return;
    };
    // An error is one side leaving without a goodbye. Both are closed after it.
    let _ = copy_bidirectional(&mut TokioIo::new(client), &mut TokioIo::new(node)).await;
}
