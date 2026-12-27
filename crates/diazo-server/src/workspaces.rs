//! Shared workspaces and their members, written by Rust (ADR 0019):
//! `/api/workspaces` routes, with the same answers and rows as Node.
//!
//! Node keeps canvases and their rooms in memory: every committed change is
//! told to Node (`/internal/workspaces/events`) before the answer goes out, so
//! a removed member loses their canvases at once, open rooms included.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    error::Error,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{
    body::to_bytes,
    http::{
        HeaderMap, HeaderValue, Method, StatusCode, Uri,
        header::{CONTENT_LENGTH, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{sync::oneshot, time::sleep};
use tokio_postgres::Row;

use crate::{
    canvases::lock,
    database::{Database, Value as Param, commit_uncertain, reasons},
    json::Json,
    node::{AWAY, Node},
    preferences::{fail, is_js_space, parsed_body, secret_matches},
    session::{Sessions, now_ms},
};

type Failure = Box<dyn Error + Send + Sync>;

const LIST: &str = include_str!("../queries/workspace_list.sql");
const FOR_USER: &str = include_str!("../queries/workspace_for_user.sql");
const EXISTS: &str = include_str!("../queries/workspace_exists.sql");
const LOCK: &str = include_str!("../queries/workspace_lock.sql");
const CREATE: &str = include_str!("../queries/workspace_create.sql");
const RENAME: &str = include_str!("../queries/workspace_rename.sql");
const FRAME_STATUSES: &str = include_str!("../queries/workspace_frame_statuses.sql");
const DELETE_MEMBERS: &str = include_str!("../queries/workspace_delete_members.sql");
const DELETE_INVITES: &str = include_str!("../queries/workspace_delete_invites.sql");
const DELETE: &str = include_str!("../queries/workspace_delete.sql");
const MEMBERS: &str = include_str!("../queries/workspace_members.sql");
const INVITES: &str = include_str!("../queries/workspace_invites.sql");
const MEMBER_ADD: &str = include_str!("../queries/workspace_member_add.sql");
const MEMBER_ROLE: &str = include_str!("../queries/workspace_member_role.sql");
const MEMBER_REMOVE: &str = include_str!("../queries/workspace_member_remove.sql");
const INVITE_UPSERT: &str = include_str!("../queries/workspace_invite_upsert.sql");
const INVITE_ACCEPT: &str = include_str!("../queries/workspace_invite_accept.sql");
const INVITE_DELETE: &str = include_str!("../queries/workspace_invite_delete.sql");
const INVITE_DELETE_BY_ID: &str = include_str!("../queries/workspace_invite_delete_by_id.sql");
const USER_BY_EMAIL: &str = include_str!("../queries/workspace_user_by_email.sql");
const USER_NAME: &str = include_str!("../queries/workspace_user_name.sql");
const SET_BILLING: &str = include_str!("../queries/workspace_set_billing.sql");
const SET_CUSTOMER: &str = include_str!("../queries/workspace_set_customer.sql");
const SET_SEATS: &str = include_str!("../queries/workspace_set_seats.sql");
const OWNER: &str = include_str!("../queries/workspace_owner.sql");
const TRANSFER_OWNER: &str = include_str!("../queries/workspace_transfer_owner.sql");
const REPLACEMENT: &str = include_str!("../queries/workspace_member_replacement.sql");
const WORKSPACES_FOR_MEMBER: &str = include_str!("../queries/workspaces_for_member.sql");
const PURGE: &str = include_str!("../queries/account_purge.sql");
const PURGE_REFUSED: &str = include_str!("../queries/account_purge_refused.sql");
const BILLING: &str = include_str!("../queries/workspace_billing.sql");
const PURGE_DUE: &str = include_str!("../queries/workspace_purge_due.sql");
const PURGE_CANCEL: &str = include_str!("../queries/workspace_purge_cancel.sql");
const PURGE_DELETE: &str = include_str!("../queries/workspace_purges_delete.sql");

/// The letters of `nanoid`. There are 64, so each random byte picks one evenly.
const LETTERS: &[u8; 64] = b"useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict";

const MAX_FRAME_STATUSES: usize = 20;
const MAX_FRAME_STATUS_NAME: usize = 40;
const CATEGORIES: [&str; 4] = ["draft", "review", "approved", "done"];
const DEFAULTS: [(&str, &str, &str, &str); 5] = [
    ("draft", "Draft", "#9298a2", "draft"),
    ("changes", "Changes requested", "#e5322d", "draft"),
    ("review", "Ready for review", "#d97706", "review"),
    ("approved", "Approved", "#16a34a", "approved"),
    ("done", "Implemented", "#1f5fff", "done"),
];

pub struct Workspaces {
    database: Arc<Database>,
    sessions: Sessions,
    node: Arc<Node>,
    events: Arc<Events>,
    versions: PathBuf,
    /// One workspace change at a time: two requests cannot both check the
    /// owner and then change who is in it, and Node hears changes in order.
    writes: Arc<tokio::sync::Mutex<()>>,
    billing_enabled: bool,
    mailer_configured: bool,
    production: bool,
}

struct QueuedEvent {
    event: Value,
    done: Option<oneshot::Sender<bool>>,
}

/// Tells Node of each change until it hears it, in order and independently of
/// the caller: a browser or Node that goes away cannot lose a revocation.
struct Events {
    node: Arc<Node>,
    pending: std::sync::Mutex<VecDeque<QueuedEvent>>,
    draining: AtomicBool,
}

/// How long a route waits for Node to apply its change before answering 503.
const DELIVERY_WAIT: Duration = Duration::from_millis(2_000);

impl Events {
    async fn say(self: &Arc<Self>, event: Value) -> bool {
        let (done, answer) = oneshot::channel();
        lock(&self.pending).push_back(QueuedEvent {
            event,
            done: Some(done),
        });
        self.drain();
        match tokio::time::timeout(DELIVERY_WAIT, answer).await {
            Ok(Ok(delivered)) => delivered,
            _ => false,
        }
    }

    async fn deliver(&self, event: &Value) -> bool {
        for attempt in 0..2 {
            match self.node.workspace_event(event).await {
                Ok(()) => return true,
                Err(error) => {
                    if attempt == 0 {
                        sleep(Duration::from_millis(25)).await;
                    } else {
                        eprintln!("workspace change not told to node: {error}");
                    }
                }
            }
        }
        let kind = event.get("kind").and_then(Value::as_str);
        if kind == Some("invite-mail") {
            return false;
        }
        let purge_owner = if matches!(kind, Some("deleted" | "resync")) {
            event.get("purgeOwnerId").and_then(Value::as_str)
        } else {
            None
        };
        match self.node.workspace_resync(purge_owner).await {
            Ok(()) => true,
            Err(error) => {
                eprintln!("workspace change not told to node: {error}");
                false
            }
        }
    }

    fn drain(self: &Arc<Self>) {
        if self.draining.swap(true, Ordering::SeqCst) {
            return;
        }
        let events = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                let head = {
                    let pending = lock(&events.pending);
                    pending.front().map(|queued| queued.event.clone())
                };
                let Some(event) = head else {
                    events.draining.store(false, Ordering::SeqCst);
                    if lock(&events.pending).is_empty() {
                        break;
                    }
                    if events.draining.swap(true, Ordering::SeqCst) {
                        break;
                    }
                    continue;
                };
                if events.deliver(&event).await {
                    let finished = lock(&events.pending).pop_front();
                    if let Some(queued) = finished
                        && let Some(done) = queued.done
                    {
                        let _ = done.send(true);
                    }
                } else {
                    sleep(Duration::from_millis(500)).await;
                }
            }
        });
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActBody {
    method: String,
    path: String,
    user_id: String,
    body: Option<Value>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Asked {
    List,
    Create,
    Detail(String),
    Rename(String),
    FrameStatuses(String),
    Delete(String),
    AddMember(String),
    SetRole(String, String),
    RemoveMember(String, String),
    DeleteInvite(String, String),
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct FrameStatus {
    id: String,
    name: String,
    color: String,
    category: String,
}

#[derive(Clone)]
struct WorkspaceRow {
    id: String,
    name: String,
    owner_id: String,
    status: String,
    plan: Option<String>,
    interval: Option<String>,
    seats: i32,
    stripe_customer_id: Option<String>,
    stripe_subscription_id: Option<String>,
    current_period_end: Option<i64>,
    cancel_at_period_end: bool,
    billing_event_at: Option<i64>,
    frame_statuses: Option<String>,
    created_at: i64,
    updated_at: i64,
}

struct ForUser {
    row: WorkspaceRow,
    viewer_role: String,
    member_count: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: String,
    name: String,
    owner_id: String,
    role: String,
    status: String,
    active: bool,
    plan: Option<String>,
    interval: Option<String>,
    seats: i32,
    member_count: i64,
    canvas_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_period_end: Option<i64>,
    cancel_at_period_end: bool,
    frame_statuses: Vec<FrameStatus>,
    frame_statuses_custom: bool,
    created_at: i64,
    updated_at: i64,
}

#[derive(Serialize)]
struct BillingEnabled {
    enabled: bool,
}

#[derive(Serialize)]
struct BillingDetail {
    enabled: bool,
    portal: bool,
}

#[derive(Serialize)]
struct ListSaid {
    workspaces: Vec<Summary>,
    billing: BillingEnabled,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Member {
    user_id: String,
    name: String,
    email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<String>,
    role: String,
    added_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Invite {
    id: String,
    email: String,
    role: String,
    invited_by_name: String,
    created_at: i64,
}

#[derive(Serialize)]
struct Detail {
    #[serde(flatten)]
    summary: Summary,
    members: Vec<Member>,
    invites: Vec<Invite>,
    billing: BillingDetail,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanRequired {
    error: &'static str,
    workspace_id: String,
    message: String,
}

#[derive(Serialize)]
struct Done {
    ok: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MemberAdded {
    member: Member,
}

#[derive(Serialize)]
struct InviteSaid {
    invite: Invite,
    emailed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacePayload {
    id: String,
    name: String,
    owner_id: String,
    status: String,
    plan: Option<String>,
    interval: Option<String>,
    seats: i32,
    stripe_customer_id: Option<String>,
    stripe_subscription_id: Option<String>,
    current_period_end: Option<i64>,
    cancel_at_period_end: bool,
    billing_event_at: Option<i64>,
    frame_statuses: Option<Vec<FrameStatus>>,
    created_at: i64,
    updated_at: i64,
}

struct UserRow {
    id: String,
    name: String,
    email: String,
    image: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemberBody {
    user_id: String,
    role: String,
    added_by: String,
    added_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcceptBody {
    user_id: String,
    added_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BillingBody {
    status: String,
    plan: Option<String>,
    interval: Option<String>,
    seats: i64,
    stripe_customer_id: Option<String>,
    stripe_subscription_id: Option<String>,
    current_period_end: Option<i64>,
    cancel_at_period_end: bool,
    billing_event_at: Option<i64>,
    updated_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomerBody {
    stripe_customer_id: String,
}

#[derive(Deserialize)]
struct SeatsBody {
    seats: i64,
}

/// What is asked for, when it is written as the app writes it. Express matches
/// `/api/workspaces` and its literal parts whatever their case.
pub fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    let path = uri.path();
    let path = path.strip_suffix('/').unwrap_or(path);
    let lower = path.to_ascii_lowercase();
    const PREFIX: &str = "/api/workspaces";
    if lower == PREFIX {
        return match *method {
            Method::GET => Some(Asked::List),
            Method::POST => Some(Asked::Create),
            _ => None,
        };
    }
    lower.strip_prefix("/api/workspaces/")?;
    let rest = &path[PREFIX.len() + 1..];
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.iter().any(|part| part.is_empty()) {
        return None;
    }
    let decode = |part: &str| {
        percent_decode_str(part)
            .decode_utf8()
            .ok()
            .map(|s| s.into_owned())
    };
    let id = decode(parts[0])?;
    match parts.len() {
        1 => match *method {
            Method::GET => Some(Asked::Detail(id)),
            Method::PATCH => Some(Asked::Rename(id)),
            Method::DELETE => Some(Asked::Delete(id)),
            _ => None,
        },
        2 if parts[1].eq_ignore_ascii_case("frame-statuses") && *method == Method::PUT => {
            Some(Asked::FrameStatuses(id))
        }
        2 if parts[1].eq_ignore_ascii_case("members") && *method == Method::POST => {
            Some(Asked::AddMember(id))
        }
        3 if parts[1].eq_ignore_ascii_case("members") => {
            let user = decode(parts[2])?;
            match *method {
                Method::PATCH => Some(Asked::SetRole(id, user)),
                Method::DELETE => Some(Asked::RemoveMember(id, user)),
                _ => None,
            }
        }
        3 if parts[1].eq_ignore_ascii_case("invites") && *method == Method::DELETE => {
            let invite = decode(parts[2])?;
            Some(Asked::DeleteInvite(id, invite))
        }
        _ => None,
    }
}

/// An account purge that Stripe refused to finish stays due in
/// `workspace_purges`: the account is gone, its doomed workspaces still have a
/// `purge_id`, and a workspace created after the refusal while the purge is
/// due (by its owner, whose account is being deleted all the same) takes the
/// same `purge_id` and is cancelled with it. One failed cancellation never
/// holds back another account.
async fn settle_purges(database: &Database, node: &Node) -> Result<(), String> {
    let rows = match database.owned_rows(PURGE_DUE, &[]).await {
        Ok(rows) => rows,
        Err(error) => {
            eprintln!("pending purges not read: {}", reasons(&*error));
            return Err(error.to_string());
        }
    };
    let mut failed = Vec::new();
    for row in rows {
        let Some(id) = row.try_get::<_, String>("id").ok() else {
            continue;
        };
        let Some(purge_id) = row.try_get::<_, Option<String>>("purge_id").ok().flatten() else {
            continue;
        };
        let name = row.try_get::<_, String>("name").unwrap_or_default();
        let customer = row
            .try_get::<_, Option<String>>("stripe_customer_id")
            .ok()
            .flatten();
        let subscription = row
            .try_get::<_, Option<String>>("stripe_subscription_id")
            .ok()
            .flatten();
        if let Err(error) = node
            .cancel_workspace_subscription(&id, &name, customer.as_deref(), subscription.as_deref())
            .await
        {
            eprintln!("pending subscription not cancelled: {error}");
            failed.push(purge_id);
            continue;
        }
        let params = [Param::Text(&purge_id)];
        if let Err(error) = database.write(PURGE_CANCEL, &params).await {
            eprintln!("pending purge not cleared: {}", reasons(&*error));
            failed.push(purge_id);
            continue;
        }
        // A purge is finished once no workspace carries its id any more; a
        // failure here keeps the row, and it is read again next time.
        let left = match database.owned_rows(PURGE_DUE, &[]).await {
            Ok(rows) => rows.iter().any(|r| {
                r.try_get::<_, Option<String>>("purge_id")
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some(purge_id.as_str())
            }),
            Err(_) => true,
        };
        if !left {
            let _ = database
                .write(PURGE_DELETE, &[Param::Text(&purge_id)])
                .await;
        }
    }
    if failed.is_empty() {
        Ok(())
    } else {
        Err("pending subscription cancellations still failing".to_owned())
    }
}

impl Workspaces {
    pub fn new(
        database: Arc<Database>,
        sessions: Sessions,
        node: Arc<Node>,
        versions: PathBuf,
        billing_enabled: bool,
        mailer_configured: bool,
        production: bool,
    ) -> Self {
        let events = Arc::new(Events {
            node: Arc::clone(&node),
            pending: std::sync::Mutex::new(VecDeque::new()),
            draining: AtomicBool::new(false),
        });
        Self {
            database,
            sessions,
            node,
            events,
            versions,
            writes: Arc::new(tokio::sync::Mutex::new(())),
            billing_enabled,
            mailer_configured,
            production,
        }
    }

    /// Once Node is reachable again (a new Rust process, a missed event), its
    /// memory and open rooms are brought back to what Postgres says.
    pub fn start(&self) {
        let database = Arc::clone(&self.database);
        let node = Arc::clone(&self.node);
        let events = Arc::clone(&self.events);
        let writes = Arc::clone(&self.writes);
        tokio::spawn(async move {
            let _guard = writes.lock().await;
            let _ = settle_purges(&database, &node).await;
            events.say(json!({ "kind": "resync" })).await;
        });
    }

    /// Retries the subscriptions a failed purge or a dead process left behind.
    async fn settle(&self) {
        if let Err(error) = settle_purges(&self.database, &self.node).await {
            eprintln!("pending cancellations still failing: {error}");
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
            Asked::Detail(id) => self.detail(&id, user, headers).await,
            Asked::Rename(id) => self.rename(&id, user, headers, body).await,
            Asked::FrameStatuses(id) => self.set_frame_statuses(&id, user, headers, body).await,
            Asked::Delete(id) => self.delete(&id, user, headers).await,
            Asked::AddMember(id) => self.add_member(&id, user, headers, body).await,
            Asked::SetRole(id, target) => self.set_role(&id, &target, user, headers, body).await,
            Asked::RemoveMember(id, target) => {
                self.remove_member(&id, &target, user, headers).await
            }
            Asked::DeleteInvite(id, invite) => {
                self.delete_invite(&id, &invite, user, headers).await
            }
        }
    }

    async fn list(&self, user: &str, headers: &HeaderMap) -> Response {
        let rows = match self.database.owned_rows(LIST, &[user]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("workspaces not read: {}", reasons(&*error));
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "workspaces unavailable",
                )
                .await;
            }
        };
        let counts = match self.counts().await {
            Ok(counts) => counts,
            Err(error) => {
                eprintln!("workspace counts left to node: {error}");
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let mut workspaces = Vec::with_capacity(rows.len());
        for row in &rows {
            match parse_for_user(row) {
                Ok(entry) => {
                    let canvas_count = counts.get(&entry.row.id).copied().unwrap_or(0);
                    workspaces.push(self.summary(
                        &entry.row,
                        &entry.viewer_role,
                        entry.member_count,
                        canvas_count,
                    ));
                }
                Err(error) => {
                    eprintln!("workspace row not read: {}", reasons(&*error));
                    return fail(
                        headers,
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "workspaces unavailable",
                    )
                    .await;
                }
            }
        }
        let said = ListSaid {
            workspaces,
            billing: BillingEnabled {
                enabled: self.billing_enabled,
            },
        };
        say(headers, StatusCode::OK, &said, true).await
    }

    async fn detail(&self, id: &str, user: &str, headers: &HeaderMap) -> Response {
        let entry = match self.for_user(id, user).await {
            Ok(Some(entry)) => entry,
            Ok(None) => {
                return fail(headers, StatusCode::NOT_FOUND, "workspace not found").await;
            }
            Err(error) => {
                eprintln!("workspace not read: {}", reasons(&*error));
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "workspaces unavailable",
                )
                .await;
            }
        };
        let member_rows = match self.database.owned_rows(MEMBERS, &[id]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("workspace members not read: {}", reasons(&*error));
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "workspaces unavailable",
                )
                .await;
            }
        };
        let mut members = Vec::with_capacity(member_rows.len());
        for row in &member_rows {
            match member_from_row(row) {
                Ok(member) => members.push(member),
                Err(error) => {
                    eprintln!("workspace member not read: {}", reasons(&*error));
                    return fail(
                        headers,
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "workspaces unavailable",
                    )
                    .await;
                }
            }
        }
        members.sort_by(|a, b| {
            let rank = |role: &str| role_rank(role).unwrap_or(0);
            rank(&b.role)
                .cmp(&rank(&a.role))
                .then_with(|| a.added_at.cmp(&b.added_at))
        });
        let mut invites = Vec::new();
        if has_role(&entry.viewer_role, "admin") {
            let invite_rows = match self.database.owned_rows(INVITES, &[id]).await {
                Ok(rows) => rows,
                Err(error) => {
                    eprintln!("workspace invites not read: {}", reasons(&*error));
                    return fail(
                        headers,
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "workspaces unavailable",
                    )
                    .await;
                }
            };
            for row in &invite_rows {
                match invite_from_row(row) {
                    Ok(invite) => invites.push(invite),
                    Err(error) => {
                        eprintln!("workspace invite not read: {}", reasons(&*error));
                        return fail(
                            headers,
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "workspaces unavailable",
                        )
                        .await;
                    }
                }
            }
        }
        let counts = match self.counts().await {
            Ok(counts) => counts,
            Err(error) => {
                eprintln!("workspace counts left to node: {error}");
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let canvas_count = counts.get(id).copied().unwrap_or(0);
        let summary = self.summary(
            &entry.row,
            &entry.viewer_role,
            entry.member_count,
            canvas_count,
        );
        let said = Detail {
            summary,
            members,
            invites,
            billing: BillingDetail {
                enabled: self.billing_enabled,
                portal: entry.row.stripe_customer_id.is_some(),
            },
        };
        say(headers, StatusCode::OK, &said, true).await
    }

    async fn create(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let _guard = self.writes.lock().await;
        let name = name_80(&value);
        if name.is_empty() {
            return fail(headers, StatusCode::BAD_REQUEST, "name required").await;
        }
        let now = now_ms();
        let id = match random_id::<10>() {
            Ok(id) => id,
            Err(_) => {
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not create the workspace",
                )
                .await;
            }
        };
        let create = [
            Param::Text(&id),
            Param::Text(&name),
            Param::Text(user),
            Param::Bigint(now),
        ];
        let member = [
            Param::Text(&id),
            Param::Text(user),
            Param::Text("owner"),
            Param::Text(user),
            Param::Bigint(now),
        ];
        let statements: [(&str, &[Param<'_>]); 2] = [(CREATE, &create), (MEMBER_ADD, &member)];
        if let Err(error) = self
            .database
            .write_steps(Some((LOCK, id.as_str())), &statements)
            .await
        {
            eprintln!("workspace not created: {}", reasons(&*error));
            self.resync_if_uncertain(&error).await;
            return fail(
                headers,
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not create the workspace",
            )
            .await;
        }
        let row = WorkspaceRow {
            id: id.clone(),
            name: name.clone(),
            owner_id: user.to_owned(),
            status: "inactive".to_owned(),
            plan: None,
            interval: None,
            seats: 0,
            stripe_customer_id: None,
            stripe_subscription_id: None,
            current_period_end: None,
            cancel_at_period_end: false,
            billing_event_at: None,
            frame_statuses: None,
            created_at: now,
            updated_at: now,
        };
        let event = json!({ "kind": "created", "workspace": payload(&row) });
        if !self.tell(event).await {
            return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
        }
        let summary = self.summary(&row, "owner", 1, 0);
        say(headers, StatusCode::OK, &summary, false).await
    }

    async fn rename(&self, id: &str, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let _guard = self.writes.lock().await;
        let entry = match self.required(id, user, None, headers).await {
            Ok(entry) => entry,
            Err(response) => return response,
        };
        if !has_role(&entry.viewer_role, "admin") {
            return forbidden(headers, "admin").await;
        }
        let name = name_80(&value);
        if name.is_empty() {
            return fail(headers, StatusCode::BAD_REQUEST, "name required").await;
        }
        let counts = match self.counts().await {
            Ok(counts) => counts,
            Err(error) => {
                eprintln!("workspace counts left to node: {error}");
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let now = now_ms();
        let values = [Param::Text(id), Param::Text(&name), Param::Bigint(now)];
        match self.database.write(RENAME, &values).await {
            Ok(rows) if rows.is_empty() => {
                return fail(headers, StatusCode::NOT_FOUND, "workspace not found").await;
            }
            Ok(_) => {}
            Err(error) => {
                eprintln!("workspace not renamed: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not rename the workspace",
                )
                .await;
            }
        }
        let mut row = entry.row;
        row.name = name.clone();
        row.updated_at = now;
        if !self
            .tell(json!({
                "kind": "renamed",
                "id": id,
                "name": name,
                "updatedAt": now,
            }))
            .await
        {
            return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
        }
        let canvas_count = counts.get(id).copied().unwrap_or(0);
        let summary = self.summary(&row, &entry.viewer_role, entry.member_count, canvas_count);
        say(headers, StatusCode::OK, &summary, false).await
    }

    async fn set_frame_statuses(
        &self,
        id: &str,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let _guard = self.writes.lock().await;
        let entry = match self.required(id, user, None, headers).await {
            Ok(entry) => entry,
            Err(response) => return response,
        };
        if !has_role(&entry.viewer_role, "admin") {
            return forbidden(headers, "admin").await;
        }
        let statuses = match value.get("statuses") {
            Some(Value::Null) => None,
            Some(raw) => match parse_frame_statuses(raw) {
                Ok(statuses) => Some(statuses),
                Err(message) => return fail(headers, StatusCode::BAD_REQUEST, &message).await,
            },
            None => {
                return fail(headers, StatusCode::BAD_REQUEST, "statuses must be a list").await;
            }
        };
        let counts = match self.counts().await {
            Ok(counts) => counts,
            Err(error) => {
                eprintln!("workspace counts left to node: {error}");
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let stored = match &statuses {
            Some(list) => match serde_json::to_string(list) {
                Ok(text) => Some(text),
                Err(_) => {
                    return fail(
                        headers,
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "could not save the statuses",
                    )
                    .await;
                }
            },
            None => None,
        };
        let now = now_ms();
        let values = [
            Param::Text(id),
            Param::Nullable(stored.as_deref()),
            Param::Bigint(now),
        ];
        match self.database.write(FRAME_STATUSES, &values).await {
            Ok(rows) if rows.is_empty() => {
                return fail(headers, StatusCode::NOT_FOUND, "workspace not found").await;
            }
            Ok(_) => {}
            Err(error) => {
                eprintln!("workspace statuses not saved: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not save the statuses",
                )
                .await;
            }
        }
        let mut row = entry.row;
        row.frame_statuses = stored.clone();
        row.updated_at = now;
        let sent = match &statuses {
            Some(list) => serde_json::to_value(list).unwrap_or(Value::Null),
            None => Value::Null,
        };
        if !self
            .tell(json!({
                "kind": "frame-statuses",
                "id": id,
                "frameStatuses": sent,
                "updatedAt": now,
            }))
            .await
        {
            return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
        }
        let canvas_count = counts.get(id).copied().unwrap_or(0);
        let summary = self.summary(&row, &entry.viewer_role, entry.member_count, canvas_count);
        say(headers, StatusCode::OK, &summary, false).await
    }

    async fn delete(&self, id: &str, user: &str, headers: &HeaderMap) -> Response {
        let _guard = self.writes.lock().await;
        let entry = match self.required(id, user, None, headers).await {
            Ok(entry) => entry,
            Err(response) => return response,
        };
        if entry.viewer_role != "owner" {
            return forbidden(headers, "owner").await;
        }
        if let Err(error) = self.node.before_delete_workspace(id).await {
            eprintln!("workspace not deleted, node did not prepare: {error}");
            return fail(
                headers,
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not delete the workspace — try again",
            )
            .await;
        }
        let params = [Param::Text(id)];
        let statements: [(&str, &[Param<'_>]); 3] = [
            (DELETE_MEMBERS, &params),
            (DELETE_INVITES, &params),
            (DELETE, &params),
        ];
        if let Err(error) = self
            .database
            .write_steps(Some((LOCK, id)), &statements)
            .await
        {
            eprintln!("workspace not deleted: {}", reasons(&*error));
            self.resync_if_uncertain(&error).await;
            return fail(
                headers,
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not delete the workspace — try again",
            )
            .await;
        }
        if !self.tell(json!({ "kind": "deleted", "id": id })).await {
            return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
        }
        say(headers, StatusCode::OK, &Done { ok: true }, false).await
    }

    async fn add_member(&self, id: &str, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let _guard = self.writes.lock().await;
        let entry = match self.required(id, user, None, headers).await {
            Ok(entry) => entry,
            Err(response) => return response,
        };
        if !has_role(&entry.viewer_role, "admin") {
            return forbidden(headers, "admin").await;
        }
        if !self.active(&entry.row) {
            return plan_required(headers, &entry.row).await;
        }
        let email = email_of(&value);
        if email.is_empty() || !email.contains('@') {
            return fail(
                headers,
                StatusCode::BAD_REQUEST,
                "a valid email is required",
            )
            .await;
        }
        let role = match value.get("role").and_then(Value::as_str) {
            Some("admin") => "admin",
            _ => "member",
        };
        let user_rows = match self.database.owned_rows(USER_BY_EMAIL, &[&email]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("workspace member not looked up: {}", reasons(&*error));
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not add the member",
                )
                .await;
            }
        };
        if let Some(row) = user_rows.first() {
            let target = match user_from_row(row) {
                Ok(target) => target,
                Err(error) => {
                    eprintln!("workspace member not read: {}", reasons(&*error));
                    return fail(
                        headers,
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "could not add the member",
                    )
                    .await;
                }
            };
            let added_at = now_ms();
            let values = [
                Param::Text(id),
                Param::Text(&target.id),
                Param::Text(role),
                Param::Text(user),
                Param::Bigint(added_at),
            ];
            match self
                .database
                .write_locked((LOCK, id), MEMBER_ADD, &values)
                .await
            {
                Ok(rows) if rows.is_empty() => {
                    return fail(headers, StatusCode::BAD_REQUEST, "already a member").await;
                }
                Ok(_) => {}
                Err(error) => {
                    eprintln!("workspace member not added: {}", reasons(&*error));
                    self.resync_if_uncertain(&error).await;
                    return fail(
                        headers,
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "could not add the member",
                    )
                    .await;
                }
            }
            if !self
                .tell(json!({
                    "kind": "member-added",
                    "workspaceId": id,
                    "userId": target.id.clone(),
                    "role": role,
                    "addedAt": added_at,
                }))
                .await
            {
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
            let member = Member {
                user_id: target.id,
                name: target.name,
                email: target.email,
                image: avatar_url(target.image.as_deref()),
                role: role.to_owned(),
                added_at,
            };
            return say(headers, StatusCode::OK, &MemberAdded { member }, false).await;
        }
        if !self.unknown_email_invites_allowed() {
            return fail(
                headers,
                StatusCode::NOT_FOUND,
                "no Diazo account with that email — ask them to sign up first",
            )
            .await;
        }
        let inviter_name = match self.database.owned_rows(USER_NAME, &[user]).await {
            Ok(rows) => rows
                .first()
                .and_then(|row| row.try_get::<_, String>("name").ok())
                .unwrap_or_default(),
            Err(_) => String::new(),
        };
        let invite_id = match random_id::<12>() {
            Ok(id) => id,
            Err(_) => {
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not invite the person",
                )
                .await;
            }
        };
        let created_at = now_ms();
        let values = [
            Param::Text(&invite_id),
            Param::Text(id),
            Param::Text(&email),
            Param::Text(role),
            Param::Text(user),
            Param::Bigint(created_at),
        ];
        let stored_id = match self.database.write(INVITE_UPSERT, &values).await {
            Ok(rows) => match rows
                .first()
                .and_then(|row| row.try_get::<_, String>("id").ok())
            {
                Some(stored) => stored,
                None => {
                    return fail(
                        headers,
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "could not invite the person",
                    )
                    .await;
                }
            },
            Err(error) => {
                eprintln!("workspace invite not saved: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not invite the person",
                )
                .await;
            }
        };
        if self.mailer_configured {
            let _ = self
                .tell(json!({
                    "kind": "invite-mail",
                    "to": email,
                    "inviterName": inviter_name,
                    "workspaceName": entry.row.name,
                }))
                .await;
        }
        let said = InviteSaid {
            invite: Invite {
                id: stored_id,
                email,
                role: role.to_owned(),
                invited_by_name: inviter_name,
                created_at,
            },
            emailed: self.mailer_configured,
        };
        say(headers, StatusCode::OK, &said, false).await
    }

    async fn set_role(
        &self,
        id: &str,
        target: &str,
        user: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let _guard = self.writes.lock().await;
        let entry = match self.required(id, user, None, headers).await {
            Ok(entry) => entry,
            Err(response) => return response,
        };
        if !has_role(&entry.viewer_role, "admin") {
            return forbidden(headers, "admin").await;
        }
        let role = match value.get("role").and_then(Value::as_str) {
            Some("admin") => "admin",
            Some("member") => "member",
            _ => {
                return fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "role must be admin or member",
                )
                .await;
            }
        };
        if target == entry.row.owner_id {
            return fail(
                headers,
                StatusCode::BAD_REQUEST,
                "the owner keeps the owner role",
            )
            .await;
        }
        let values = [Param::Text(id), Param::Text(target), Param::Text(role)];
        match self
            .database
            .write_locked((LOCK, id), MEMBER_ROLE, &values)
            .await
        {
            Ok(rows) if rows.is_empty() => {
                return fail(headers, StatusCode::NOT_FOUND, "not a member").await;
            }
            Ok(_) => {}
            Err(error) => {
                eprintln!("workspace member role not changed: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not change the role",
                )
                .await;
            }
        }
        if !self
            .tell(json!({
                "kind": "member-role",
                "workspaceId": id,
                "userId": target,
                "role": role,
            }))
            .await
        {
            return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
        }
        say(headers, StatusCode::OK, &Done { ok: true }, false).await
    }

    async fn remove_member(
        &self,
        id: &str,
        target: &str,
        user: &str,
        headers: &HeaderMap,
    ) -> Response {
        let _guard = self.writes.lock().await;
        let entry = match self.required(id, user, None, headers).await {
            Ok(entry) => entry,
            Err(response) => return response,
        };
        let leaving = target == user;
        if !leaving && !has_role(&entry.viewer_role, "admin") {
            return fail(
                headers,
                StatusCode::FORBIDDEN,
                "only workspace admins can remove people",
            )
            .await;
        }
        if target == entry.row.owner_id {
            let message = if leaving {
                "delete the workspace instead of leaving it"
            } else {
                "the owner cannot be removed"
            };
            return fail(headers, StatusCode::BAD_REQUEST, message).await;
        }
        let values = [Param::Text(id), Param::Text(target)];
        match self
            .database
            .write_locked((LOCK, id), MEMBER_REMOVE, &values)
            .await
        {
            Ok(rows) if rows.is_empty() => {
                return fail(headers, StatusCode::NOT_FOUND, "not a member").await;
            }
            Ok(_) => {}
            Err(error) => {
                eprintln!("workspace member not removed: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                return fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not remove the member",
                )
                .await;
            }
        }
        if !self
            .tell(json!({
                "kind": "member-removed",
                "workspaceId": id,
                "userId": target,
            }))
            .await
        {
            return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
        }
        say(headers, StatusCode::OK, &Done { ok: true }, false).await
    }

    async fn delete_invite(
        &self,
        id: &str,
        invite: &str,
        user: &str,
        headers: &HeaderMap,
    ) -> Response {
        let _guard = self.writes.lock().await;
        let entry = match self.required(id, user, None, headers).await {
            Ok(entry) => entry,
            Err(response) => return response,
        };
        if !has_role(&entry.viewer_role, "admin") {
            return forbidden(headers, "admin").await;
        }
        let values = [Param::Text(id), Param::Text(invite)];
        if let Err(error) = self.database.write(INVITE_DELETE, &values).await {
            eprintln!("workspace invite not deleted: {}", reasons(&*error));
            self.resync_if_uncertain(&error).await;
            return fail(
                headers,
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not delete the invite",
            )
            .await;
        }
        say(headers, StatusCode::OK, &Done { ok: true }, false).await
    }

    async fn required(
        &self,
        id: &str,
        user: &str,
        at_least: Option<&str>,
        headers: &HeaderMap,
    ) -> Result<ForUser, Response> {
        let entry = match self.for_user(id, user).await {
            Ok(Some(entry)) => entry,
            Ok(None) => {
                return Err(fail(headers, StatusCode::NOT_FOUND, "workspace not found").await);
            }
            Err(error) => {
                eprintln!("workspace not read: {}", reasons(&*error));
                return Err(fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "workspaces unavailable",
                )
                .await);
            }
        };
        if let Some(role) = at_least
            && !has_role(&entry.viewer_role, role)
        {
            return Err(forbidden(headers, role).await);
        }
        Ok(entry)
    }

    async fn for_user(&self, id: &str, user: &str) -> Result<Option<ForUser>, Failure> {
        let rows = self.database.owned_rows(FOR_USER, &[id, user]).await?;
        rows.first().map(parse_for_user).transpose()
    }

    async fn counts(&self) -> Result<HashMap<String, i64>, Failure> {
        self.node.workspace_counts().await
    }

    async fn tell(&self, event: Value) -> bool {
        self.events.say(event).await
    }

    async fn resync_if_uncertain(&self, error: &Failure) -> bool {
        self.resync_if_uncertain_for(error, None).await
    }

    async fn resync_if_uncertain_for(&self, error: &Failure, purge_owner: Option<&str>) -> bool {
        if !commit_uncertain(error.as_ref()) {
            return false;
        }
        let event = match purge_owner {
            Some(owner) => json!({ "kind": "resync", "purgeOwnerId": owner }),
            None => json!({ "kind": "resync" }),
        };
        self.tell(event).await;
        true
    }

    fn active(&self, row: &WorkspaceRow) -> bool {
        !self.billing_enabled || matches!(row.status.as_str(), "active" | "trialing" | "past_due")
    }

    fn unknown_email_invites_allowed(&self) -> bool {
        self.mailer_configured || !self.production
    }

    fn summary(
        &self,
        row: &WorkspaceRow,
        role: &str,
        member_count: i64,
        canvas_count: i64,
    ) -> Summary {
        let stored = stored_statuses(row.frame_statuses.as_deref());
        let custom = stored.is_some();
        Summary {
            id: row.id.clone(),
            name: row.name.clone(),
            owner_id: row.owner_id.clone(),
            role: role.to_owned(),
            status: row.status.clone(),
            active: self.active(row),
            plan: row.plan.clone(),
            interval: row.interval.clone(),
            seats: row.seats,
            member_count,
            canvas_count,
            current_period_end: row.current_period_end.filter(|value| *value != 0),
            cancel_at_period_end: row.cancel_at_period_end,
            frame_statuses: stored.unwrap_or_else(frame_statuses_default),
            frame_statuses_custom: custom,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }

    /* ---- calls Node makes for its own writes (account deletion, signup hooks) ---- */

    /// A workspace change Node met while refreshing a session: it runs the
    /// same route here, with the person Node just authenticated.
    pub async fn internal_act(&self, headers: &HeaderMap, payload: &[u8]) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let value = match parsed_body(headers, payload) {
            Ok(value) => value,
            Err((status, message)) => return internal_refused(status, message),
        };
        let parsed: ActBody = match serde_json::from_value(value) {
            Ok(parsed) => parsed,
            Err(_) => return internal_bad("invalid body"),
        };
        let method = match Method::from_bytes(parsed.method.as_bytes()) {
            Ok(method) => method,
            Err(_) => return internal_bad("invalid method"),
        };
        let uri: Uri = match parsed.path.parse() {
            Ok(uri) => uri,
            Err(_) => return internal_bad("invalid path"),
        };
        let Some(asked) = asked(&method, &uri) else {
            return internal_bad("not a workspace route");
        };
        let bytes = match parsed.body {
            Some(body) => match serde_json::to_vec(&body) {
                Ok(bytes) => bytes,
                Err(_) => return internal_bad("invalid body"),
            },
            None => Vec::new(),
        };
        let mut inner = HeaderMap::new();
        inner.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if let Ok(length) = HeaderValue::from_str(&bytes.len().to_string()) {
            inner.insert(CONTENT_LENGTH, length);
        }
        let response = self.answer(asked, &parsed.user_id, &inner, &bytes).await;
        let status = response.status().as_u16();
        let body = match to_bytes(response.into_body(), usize::MAX).await {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(_) => String::new(),
        };
        internal_json(&json!({ "status": status, "body": body }))
    }

    async fn remove_one_member(
        &self,
        workspace: &str,
        user: &str,
    ) -> Result<(bool, bool), Failure> {
        let owner = self.database.owned_rows(OWNER, &[workspace]).await?;
        let owner = owner
            .first()
            .and_then(|row| row.try_get::<_, String>("owner_id").ok());
        if owner.as_deref() == Some(user) {
            let replacement = self
                .database
                .owned_rows(REPLACEMENT, &[workspace, user])
                .await?;
            let replacement = replacement
                .first()
                .and_then(|row| row.try_get::<_, String>("user_id").ok());
            if let Some(next) = replacement {
                let transfer = [Param::Text(workspace), Param::Text(&next)];
                let role = [
                    Param::Text(workspace),
                    Param::Text(&next),
                    Param::Text("owner"),
                ];
                let leaving = [Param::Text(workspace), Param::Text(user)];
                let statements: [(&str, &[Param<'_>]); 3] = [
                    (TRANSFER_OWNER, &transfer),
                    (MEMBER_ROLE, &role),
                    (MEMBER_REMOVE, &leaving),
                ];
                let results = match self
                    .database
                    .write_steps(Some((LOCK, workspace)), &statements)
                    .await
                {
                    Ok(results) => results,
                    Err(error) => {
                        self.resync_if_uncertain(&error).await;
                        return Err(error);
                    }
                };
                let removed = results.get(2).is_some_and(|rows| !rows.is_empty());
                let told = if removed {
                    self.tell(json!({
                        "kind": "owner-changed",
                        "workspaceId": workspace,
                        "previousOwnerId": user,
                        "userId": next,
                    }))
                    .await
                } else {
                    true
                };
                return Ok((removed, told));
            }
            self.node
                .before_delete_workspace(workspace)
                .await
                .map_err(|error| format!("node did not prepare: {error}"))?;
            let params = [Param::Text(workspace)];
            let statements: [(&str, &[Param<'_>]); 3] = [
                (DELETE_MEMBERS, &params),
                (DELETE_INVITES, &params),
                (DELETE, &params),
            ];
            let results = match self
                .database
                .write_steps(Some((LOCK, workspace)), &statements)
                .await
            {
                Ok(results) => results,
                Err(error) => {
                    self.resync_if_uncertain_for(&error, Some(user)).await;
                    return Err(error);
                }
            };
            let removed = results.get(2).is_some_and(|rows| !rows.is_empty());
            let told = if removed {
                self.tell(json!({
                    "kind": "deleted",
                    "id": workspace,
                    "purgeOwnerId": user,
                }))
                .await
            } else {
                true
            };
            return Ok((removed, told));
        }
        let values = [Param::Text(workspace), Param::Text(user)];
        let rows = match self
            .database
            .write_locked((LOCK, workspace), MEMBER_REMOVE, &values)
            .await
        {
            Ok(rows) => rows,
            Err(error) => {
                self.resync_if_uncertain(&error).await;
                return Err(error);
            }
        };
        let removed = !rows.is_empty();
        let told = if removed {
            self.tell(json!({
                "kind": "member-removed",
                "workspaceId": workspace,
                "userId": user,
            }))
            .await
        } else {
            true
        };
        Ok((removed, told))
    }

    pub async fn internal_remove_member(
        &self,
        workspace: &str,
        user: &str,
        headers: &HeaderMap,
    ) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let _guard = self.writes.lock().await;
        match self.remove_one_member(workspace, user).await {
            Ok((removed, true)) => internal_json(&json!({ "removed": removed })),
            Ok((_removed, false)) => internal_away(),
            Err(error) => {
                eprintln!("workspace member not removed: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                internal_error("could not remove the member")
            }
        }
    }

    /// `purgeUserData`: leaving every workspace, transferring or deleting the
    /// owned ones, emptying the settings. The subscriptions of the doomed
    /// workspaces are cancelled before the account goes; when Stripe refuses
    /// one, that purge stays due in `workspace_purges` and its workspaces go
    /// on without the account, while a later attempt, a start or the next
    /// purge picks the cancellation up again. Only those workspaces are kept.
    pub async fn internal_purge(&self, user: &str, headers: &HeaderMap) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let _guard = self.writes.lock().await;
        self.settle().await;
        let rows = match self
            .database
            .owned_rows(WORKSPACES_FOR_MEMBER, &[user])
            .await
        {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("workspaces of member not read: {}", reasons(&*error));
                return internal_error("could not leave the workspaces");
            }
        };
        let workspace_ids: Vec<String> = rows
            .iter()
            .filter_map(|row| row.try_get::<_, String>("workspace_id").ok())
            .collect();
        let mut events = Vec::with_capacity(workspace_ids.len());
        let mut doomed = Vec::new();
        for workspace in &workspace_ids {
            let owner = match self.database.owned_rows(OWNER, &[workspace]).await {
                Ok(rows) => rows
                    .first()
                    .and_then(|row| row.try_get::<_, String>("owner_id").ok()),
                Err(error) => {
                    eprintln!("workspace owner not read: {}", reasons(&*error));
                    return internal_error("could not leave the workspaces");
                }
            };
            if owner.as_deref() == Some(user) {
                let replacement = match self
                    .database
                    .owned_rows(REPLACEMENT, &[workspace, user])
                    .await
                {
                    Ok(rows) => rows
                        .first()
                        .and_then(|row| row.try_get::<_, String>("user_id").ok()),
                    Err(error) => {
                        eprintln!("workspace successor not read: {}", reasons(&*error));
                        return internal_error("could not leave the workspaces");
                    }
                };
                if let Some(next) = replacement {
                    events.push(json!({
                        "kind": "owner-changed",
                        "workspaceId": workspace,
                        "previousOwnerId": user,
                        "userId": next,
                    }));
                } else {
                    events.push(json!({
                        "kind": "deleted",
                        "id": workspace,
                        "purgeOwnerId": user,
                    }));
                    let billing = match self.database.owned_rows(BILLING, &[workspace]).await {
                        Ok(rows) => rows.first().map(|row| {
                            (
                                row.try_get::<_, String>("name").unwrap_or_default(),
                                row.try_get::<_, Option<String>>("stripe_customer_id")
                                    .ok()
                                    .flatten(),
                                row.try_get::<_, Option<String>>("stripe_subscription_id")
                                    .ok()
                                    .flatten(),
                            )
                        }),
                        Err(error) => {
                            eprintln!("workspace billing not read: {}", reasons(&*error));
                            return internal_error("could not leave the workspaces");
                        }
                    };
                    if let Some((name, customer, subscription)) = billing {
                        doomed.push((workspace.clone(), name, customer, subscription));
                    }
                }
            } else {
                events.push(json!({
                    "kind": "member-removed",
                    "workspaceId": workspace,
                    "userId": user,
                }));
            }
        }
        let mut refused = Vec::new();
        for (id, name, customer, subscription) in &doomed {
            if let Err(error) = self
                .node
                .cancel_workspace_subscription(
                    id,
                    name,
                    customer.as_deref(),
                    subscription.as_deref(),
                )
                .await
            {
                eprintln!("workspace subscription not cancelled: {error}");
                refused.push(id.clone());
            }
        }
        if !refused.is_empty() {
            // One row for the purge, one attribution per refused workspace:
            // both go in the statement that deletes the account, so an
            // account is never gone without them. The purge stays due until
            // every one of those workspaces is cancelled.
            let subscriptions: Vec<_> = doomed
                .iter()
                .map(|(id, name, customer, subscription)| {
                    json!({
                        "id": id,
                        "name": name,
                        "stripeCustomerId": customer,
                        "stripeSubscriptionId": subscription,
                    })
                })
                .collect();
            let text = serde_json::to_string(&subscriptions).unwrap_or_else(|_| "[]".to_string());
            let refused_text = serde_json::to_string(&refused).unwrap_or_else(|_| "[]".to_string());
            let params = [
                Param::Text(user),
                Param::Text(&text),
                Param::Bigint(now_ms()),
                Param::Text(&refused_text),
            ];
            if let Err(error) = self.database.write(PURGE_REFUSED, &params).await {
                eprintln!(
                    "account workspaces and settings not purged: {}",
                    reasons(&*error)
                );
                self.resync_if_uncertain_for(&error, Some(user)).await;
                return internal_error("could not delete the account's workspaces");
            }
            return internal_error("could not cancel the subscription");
        }
        if let Err(error) = self.database.write(PURGE, &[Param::Text(user)]).await {
            eprintln!(
                "account workspaces and settings not purged: {}",
                reasons(&*error)
            );
            self.resync_if_uncertain_for(&error, Some(user)).await;
            return internal_error("could not delete the account's workspaces");
        }
        let mut delivered = true;
        for event in events {
            delivered &= self.tell(event).await;
        }
        if !delivered {
            return internal_away();
        }
        internal_json(&json!({ "ok": true }))
    }

    pub async fn internal_add_member(
        &self,
        workspace: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return internal_refused(status, message),
        };
        let parsed: MemberBody = match serde_json::from_value(value) {
            Ok(parsed) => parsed,
            Err(_) => return internal_bad("invalid body"),
        };
        let _guard = self.writes.lock().await;
        match self.database.owned_rows(EXISTS, &[workspace]).await {
            Ok(rows) if rows.is_empty() => return internal_json(&json!({ "inserted": false })),
            Ok(_) => {}
            Err(error) => {
                eprintln!("workspace not read: {}", reasons(&*error));
                return internal_error("could not add the member");
            }
        }
        let values = [
            Param::Text(workspace),
            Param::Text(&parsed.user_id),
            Param::Text(&parsed.role),
            Param::Text(&parsed.added_by),
            Param::Bigint(parsed.added_at),
        ];
        let rows = match self
            .database
            .write_locked((LOCK, workspace), MEMBER_ADD, &values)
            .await
        {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("workspace member not added: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                return internal_error("could not add the member");
            }
        };
        let inserted = !rows.is_empty();
        if inserted
            && !self
                .tell(json!({
                    "kind": "member-added",
                    "workspaceId": workspace,
                    "userId": parsed.user_id,
                    "role": parsed.role,
                    "addedAt": parsed.added_at,
                }))
                .await
        {
            return internal_away();
        }
        internal_json(&json!({ "inserted": inserted }))
    }

    pub async fn internal_accept_invite(
        &self,
        workspace: &str,
        invite: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return internal_refused(status, message),
        };
        let parsed: AcceptBody = match serde_json::from_value(value) {
            Ok(parsed) => parsed,
            Err(_) => return internal_bad("invalid body"),
        };
        let _guard = self.writes.lock().await;
        let values = [
            Param::Text(invite),
            Param::Text(workspace),
            Param::Text(&parsed.user_id),
            Param::Bigint(parsed.added_at),
        ];
        let rows = match self
            .database
            .write_locked((LOCK, workspace), INVITE_ACCEPT, &values)
            .await
        {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("workspace invite not accepted: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                return internal_error("could not accept the invite");
            }
        };
        let inserted = !rows.is_empty();
        if inserted {
            let role = rows
                .first()
                .and_then(|row| row.try_get::<_, String>("role").ok())
                .unwrap_or_else(|| "member".to_owned());
            if !self
                .tell(json!({
                    "kind": "member-added",
                    "workspaceId": workspace,
                    "userId": parsed.user_id,
                    "role": role,
                    "addedAt": parsed.added_at,
                }))
                .await
            {
                return internal_away();
            }
        }
        internal_json(&json!({ "inserted": inserted }))
    }

    pub async fn internal_delete_invite(&self, invite: &str, headers: &HeaderMap) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let _guard = self.writes.lock().await;
        let values = [Param::Text(invite)];
        match self.database.write(INVITE_DELETE_BY_ID, &values).await {
            Ok(rows) => internal_json(&json!({ "deleted": !rows.is_empty() })),
            Err(error) => {
                eprintln!("workspace invite not deleted: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                internal_error("could not delete the invite")
            }
        }
    }

    pub async fn internal_billing(
        &self,
        workspace: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return internal_refused(status, message),
        };
        let parsed: BillingBody = match serde_json::from_value(value) {
            Ok(parsed) => parsed,
            Err(_) => return internal_bad("invalid body"),
        };
        let _guard = self.writes.lock().await;
        let period = parsed.current_period_end.map(|number| number.to_string());
        let billed = parsed.billing_event_at.map(|number| number.to_string());
        let values = [
            Param::Text(workspace),
            Param::Text(&parsed.status),
            Param::Nullable(parsed.plan.as_deref()),
            Param::Nullable(parsed.interval.as_deref()),
            Param::Bigint(parsed.seats),
            Param::Nullable(parsed.stripe_customer_id.as_deref()),
            Param::Nullable(parsed.stripe_subscription_id.as_deref()),
            Param::Nullable(period.as_deref()),
            Param::Bool(parsed.cancel_at_period_end),
            Param::Nullable(billed.as_deref()),
            Param::Bigint(parsed.updated_at),
        ];
        match self.database.write(SET_BILLING, &values).await {
            Ok(rows) => internal_json(&json!({ "updated": !rows.is_empty() })),
            Err(error) => {
                eprintln!("workspace billing not saved: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                internal_error("could not save the billing state")
            }
        }
    }

    pub async fn internal_customer(
        &self,
        workspace: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return internal_refused(status, message),
        };
        let parsed: CustomerBody = match serde_json::from_value(value) {
            Ok(parsed) => parsed,
            Err(_) => return internal_bad("invalid body"),
        };
        let _guard = self.writes.lock().await;
        let values = [
            Param::Text(workspace),
            Param::Text(&parsed.stripe_customer_id),
        ];
        match self.database.write(SET_CUSTOMER, &values).await {
            Ok(rows) => internal_json(&json!({ "updated": !rows.is_empty() })),
            Err(error) => {
                eprintln!("workspace customer not saved: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                internal_error("could not save the customer")
            }
        }
    }

    pub async fn internal_seats(
        &self,
        workspace: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return internal_refused(status, message),
        };
        let parsed: SeatsBody = match serde_json::from_value(value) {
            Ok(parsed) => parsed,
            Err(_) => return internal_bad("invalid body"),
        };
        let _guard = self.writes.lock().await;
        let values = [Param::Text(workspace), Param::Bigint(parsed.seats)];
        match self.database.write(SET_SEATS, &values).await {
            Ok(rows) => internal_json(&json!({ "updated": !rows.is_empty() })),
            Err(error) => {
                eprintln!("workspace seats not saved: {}", reasons(&*error));
                self.resync_if_uncertain(&error).await;
                internal_error("could not save the seats")
            }
        }
    }
}

async fn say<T: Serialize>(
    headers: &HeaderMap,
    status: StatusCode,
    value: &T,
    read: bool,
) -> Response {
    match Json::of(value).await {
        Ok(json) if read => json.answer_status(headers, status).await,
        Ok(json) => json.changed_status(headers, status).await,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn forbidden(headers: &HeaderMap, at_least: &str) -> Response {
    let word = if at_least == "owner" {
        "owners"
    } else {
        "admins"
    };
    let message = format!("only workspace {word} can do that");
    fail(headers, StatusCode::FORBIDDEN, &message).await
}

async fn plan_required(headers: &HeaderMap, row: &WorkspaceRow) -> Response {
    let said = PlanRequired {
        error: "workspace_plan_required",
        workspace_id: row.id.clone(),
        message: format!("\"{}\" needs a Team plan before it can grow", row.name),
    };
    say(headers, StatusCode::PAYMENT_REQUIRED, &said, false).await
}

fn internal_json<T: Serialize>(value: &T) -> Response {
    (StatusCode::OK, axum::Json(value)).into_response()
}

fn internal_error(message: &str) -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        axum::Json(json!({ "error": message })),
    )
        .into_response()
}

fn internal_away() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        axum::Json(json!({ "error": AWAY })),
    )
        .into_response()
}

fn internal_bad(message: &str) -> Response {
    internal_refused(StatusCode::BAD_REQUEST, message)
}

fn internal_refused(status: StatusCode, message: &str) -> Response {
    (status, axum::Json(json!({ "error": message }))).into_response()
}

fn workspace_row(row: &Row) -> Result<WorkspaceRow, Failure> {
    Ok(WorkspaceRow {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        owner_id: row.try_get("owner_id")?,
        status: row.try_get("status")?,
        plan: row
            .try_get::<_, Option<String>>("plan")?
            .filter(|plan| plan == "team"),
        interval: row
            .try_get::<_, Option<String>>("interval")?
            .filter(|interval| interval == "month" || interval == "year"),
        seats: row.try_get("seats")?,
        stripe_customer_id: row.try_get("stripe_customer_id")?,
        stripe_subscription_id: row.try_get("stripe_subscription_id")?,
        current_period_end: row.try_get("current_period_end")?,
        cancel_at_period_end: row.try_get("cancel_at_period_end")?,
        billing_event_at: row.try_get("billing_event_at")?,
        frame_statuses: row.try_get("frame_statuses")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn parse_for_user(row: &Row) -> Result<ForUser, Failure> {
    Ok(ForUser {
        row: workspace_row(row)?,
        viewer_role: row.try_get("viewer_role")?,
        member_count: row.try_get("member_count")?,
    })
}

fn member_from_row(row: &Row) -> Result<Member, Failure> {
    let name: Option<String> = row.try_get("name")?;
    let email: Option<String> = row.try_get("email")?;
    let image: Option<String> = row.try_get("image")?;
    Ok(Member {
        user_id: row.try_get("user_id")?,
        name: name.unwrap_or_else(|| "Unknown".to_owned()),
        email: email.unwrap_or_default(),
        image: avatar_url(image.as_deref()),
        role: row.try_get("role")?,
        added_at: row.try_get("added_at")?,
    })
}

fn invite_from_row(row: &Row) -> Result<Invite, Failure> {
    let role: String = row.try_get("role")?;
    let invited_by_name: Option<String> = row.try_get("invited_by_name")?;
    Ok(Invite {
        id: row.try_get("id")?,
        email: row.try_get("email")?,
        role: if is_role(&role) {
            role
        } else {
            "member".to_owned()
        },
        invited_by_name: invited_by_name.unwrap_or_else(|| "someone".to_owned()),
        created_at: row.try_get("created_at")?,
    })
}

fn user_from_row(row: &Row) -> Result<UserRow, Failure> {
    Ok(UserRow {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        email: row.try_get("email")?,
        image: row.try_get("image")?,
    })
}

fn payload(row: &WorkspaceRow) -> WorkspacePayload {
    WorkspacePayload {
        id: row.id.clone(),
        name: row.name.clone(),
        owner_id: row.owner_id.clone(),
        status: row.status.clone(),
        plan: row.plan.clone(),
        interval: row.interval.clone(),
        seats: row.seats,
        stripe_customer_id: row.stripe_customer_id.clone(),
        stripe_subscription_id: row.stripe_subscription_id.clone(),
        current_period_end: row.current_period_end,
        cancel_at_period_end: row.cancel_at_period_end,
        billing_event_at: row.billing_event_at,
        frame_statuses: stored_statuses(row.frame_statuses.as_deref()),
        created_at: row.created_at,
        updated_at: row.updated_at,
    }
}

fn role_rank(role: &str) -> Option<u8> {
    match role {
        "member" => Some(0),
        "admin" => Some(1),
        "owner" => Some(2),
        _ => None,
    }
}

fn is_role(role: &str) -> bool {
    role_rank(role).is_some()
}

fn has_role(role: &str, at_least: &str) -> bool {
    match (role_rank(role), role_rank(at_least)) {
        (Some(have), Some(wanted)) => have >= wanted,
        _ => false,
    }
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

fn name_80(value: &Value) -> String {
    let Some(text) = value.get("name").and_then(Value::as_str) else {
        return String::new();
    };
    let trimmed = js_trim(text);
    let units: Vec<u16> = trimmed.encode_utf16().take(80).collect();
    if units.is_empty() {
        return String::new();
    }
    String::from_utf16_lossy(&units)
}

fn email_of(value: &Value) -> String {
    let raw = value
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or_default();
    js_trim(raw).to_lowercase()
}

fn avatar_url(image: Option<&str>) -> Option<String> {
    let image = image?;
    let name = image.strip_prefix("/a/")?;
    let (stem, ext) = name.rsplit_once('.')?;
    let plain = stem
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    (plain && ["png", "jpg", "webp", "gif"].contains(&ext)).then(|| image.to_owned())
}

fn random_id<const N: usize>() -> Result<String, Failure> {
    let mut bytes = [0_u8; N];
    getrandom::fill(&mut bytes)?;
    Ok(bytes
        .iter()
        .map(|byte| char::from(LETTERS[usize::from(byte % 64)]))
        .collect())
}

fn frame_statuses_default() -> Vec<FrameStatus> {
    DEFAULTS
        .iter()
        .map(|(id, name, color, category)| FrameStatus {
            id: (*id).to_owned(),
            name: (*name).to_owned(),
            color: (*color).to_owned(),
            category: (*category).to_owned(),
        })
        .collect()
}

fn stored_statuses(raw: Option<&str>) -> Option<Vec<FrameStatus>> {
    let raw = raw?;
    let value: Value = serde_json::from_str(raw).ok()?;
    parse_frame_statuses(&value).ok()
}

fn collapse_spaces(text: &str) -> String {
    let trimmed = text.trim_matches(is_js_space);
    let mut out = String::with_capacity(trimmed.len());
    let mut spaced = false;
    for letter in trimmed.chars() {
        if is_js_space(letter) {
            if !spaced {
                out.push(' ');
                spaced = true;
            }
        } else {
            out.push(letter);
            spaced = false;
        }
    }
    out
}

/// `parseFrameStatuses` in `shared/frameStatuses.ts`.
fn parse_frame_statuses(raw: &Value) -> Result<Vec<FrameStatus>, String> {
    let items = raw.as_array().ok_or("statuses must be a list")?;
    if items.len() > MAX_FRAME_STATUSES {
        return Err(format!("at most {MAX_FRAME_STATUSES} statuses"));
    }
    let mut out = Vec::with_capacity(items.len());
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    for item in items {
        let record = item.as_object().ok_or("every status must be an object")?;
        let id = record
            .get("id")
            .and_then(Value::as_str)
            .map(js_trim)
            .unwrap_or_default();
        let name = record
            .get("name")
            .and_then(Value::as_str)
            .map(collapse_spaces)
            .unwrap_or_default();
        let color = record
            .get("color")
            .and_then(Value::as_str)
            .map(|color| js_trim(color).to_lowercase())
            .unwrap_or_default();
        let id_ok = !id.is_empty()
            && id.len() <= 32
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
        if !id_ok {
            return Err("every status needs an id of letters, digits, - or _".to_owned());
        }
        if name.is_empty() {
            return Err("every status needs a name".to_owned());
        }
        if name.encode_utf16().count() > MAX_FRAME_STATUS_NAME {
            return Err(format!(
                "status names are at most {MAX_FRAME_STATUS_NAME} characters"
            ));
        }
        let color_ok = color.len() == 7
            && color.starts_with('#')
            && color[1..].bytes().all(|byte| byte.is_ascii_hexdigit());
        if !color_ok {
            return Err(format!("“{name}” needs a colour like #16a34a"));
        }
        let category = record
            .get("category")
            .and_then(Value::as_str)
            .filter(|category| CATEGORIES.contains(category));
        let Some(category) = category else {
            return Err(format!(
                "“{name}” needs a category: draft, review, approved or done"
            ));
        };
        if ids.contains(id) {
            return Err(format!("two statuses share the id {id}"));
        }
        let lowered = name.to_lowercase();
        if names.contains(&lowered) {
            return Err(format!("two statuses are called “{name}”"));
        }
        ids.insert(id.to_owned());
        names.insert(lowered);
        out.push(FrameStatus {
            id: id.to_owned(),
            name,
            color,
            category: category.to_owned(),
        });
    }
    for category in CATEGORIES {
        if !out.iter().any(|status| status.category == category) {
            return Err(format!("keep at least one {category} status"));
        }
    }
    Ok(CATEGORIES
        .iter()
        .flat_map(|category| {
            out.iter()
                .filter(move |status| status.category == *category)
                .cloned()
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn addresses_match_the_routes_of_node() {
        let asked = |method: Method, uri: &'static str| asked(&method, &Uri::from_static(uri));
        for uri in ["/api/workspaces", "/api/workspaces/", "/api/workspaces?x=1"] {
            assert_eq!(asked(Method::GET, uri), Some(Asked::List), "{uri}");
            assert_eq!(asked(Method::POST, uri), Some(Asked::Create), "{uri}");
            assert_eq!(asked(Method::DELETE, uri), None, "{uri}");
        }
        assert_eq!(
            asked(Method::GET, "/api/workspaces/abc"),
            Some(Asked::Detail("abc".to_owned()))
        );
        assert_eq!(
            asked(Method::PATCH, "/api/workspaces/abc/"),
            Some(Asked::Rename("abc".to_owned()))
        );
        assert_eq!(
            asked(Method::DELETE, "/api/workspaces/abc?x=1"),
            Some(Asked::Delete("abc".to_owned()))
        );
        assert_eq!(
            asked(Method::PUT, "/api/workspaces/abc/frame-statuses"),
            Some(Asked::FrameStatuses("abc".to_owned()))
        );
        assert_eq!(
            asked(Method::POST, "/api/workspaces/abc/members"),
            Some(Asked::AddMember("abc".to_owned()))
        );
        assert_eq!(
            asked(Method::PATCH, "/api/workspaces/abc/members/u-1"),
            Some(Asked::SetRole("abc".to_owned(), "u-1".to_owned()))
        );
        assert_eq!(
            asked(Method::DELETE, "/api/workspaces/abc/members/u-1"),
            Some(Asked::RemoveMember("abc".to_owned(), "u-1".to_owned()))
        );
        assert_eq!(
            asked(Method::DELETE, "/api/workspaces/abc/invites/i-1"),
            Some(Asked::DeleteInvite("abc".to_owned(), "i-1".to_owned()))
        );
        assert_eq!(
            asked(Method::PATCH, "/api/Workspaces/abc"),
            Some(Asked::Rename("abc".to_owned()))
        );
        assert_eq!(
            asked(Method::GET, "/API/workspaces/abc/"),
            Some(Asked::Detail("abc".to_owned()))
        );
        assert_eq!(
            asked(Method::DELETE, "/api/Workspaces/abc/INVITES/i-1"),
            Some(Asked::DeleteInvite("abc".to_owned(), "i-1".to_owned()))
        );
        for (method, uri) in [
            (Method::POST, "/api/workspaces/abc/billing/checkout"),
            (Method::POST, "/api/workspaces/abc/billing/portal"),
            (Method::POST, "/api/workspaces/abc/billing/sync"),
            (Method::PUT, "/api/workspaces/abc/members/u-1"),
            (Method::POST, "/api/workspaces/abc/frame-statuses"),
            (Method::GET, "/api/workspaces/abc/members"),
            (Method::GET, "/api/workspaces//"),
            (Method::GET, "/api/workspaces/a/b/c/d"),
            (Method::HEAD, "/api/workspaces"),
        ] {
            assert_eq!(asked(method.clone(), uri), None, "{method} {uri}");
        }
    }

    #[test]
    fn names_are_trimmed_and_cut_like_node() {
        for (name, kept) in [
            ("Acme Design", "Acme Design"),
            ("  \u{feff}\n Acme \u{a0}", "Acme"),
            ("", ""),
            ("   ", ""),
        ] {
            assert_eq!(name_80(&json!({ "name": name })), kept, "{name:?}");
        }
        assert_eq!(name_80(&json!({ "name": "é".repeat(81) })), "é".repeat(80));
        assert_eq!(
            name_80(&json!({ "name": format!("{}🔑", "a".repeat(79)) })),
            format!("{}\u{fffd}", "a".repeat(79))
        );
        for body in [json!(null), json!({}), json!([]), json!({ "name": null })] {
            assert_eq!(name_80(&body), "");
        }
    }

    #[test]
    fn statuses_are_checked_and_ordered_like_node() {
        let ok = json!([
            { "id": "done", "name": " Done ", "color": "#1F5FFF", "category": "done" },
            { "id": "d", "name": "Draft", "color": "#9298a2", "category": "draft" },
            { "id": "r", "name": "Review", "color": "#d97706", "category": "review" },
            { "id": "a", "name": "Approved", "color": "#16a34a", "category": "approved" },
            { "id": "c", "name": "  Changes   requested ", "color": "#E5322D", "category": "draft" }
        ]);
        let parsed = parse_frame_statuses(&ok).expect("valid");
        assert_eq!(
            parsed
                .iter()
                .map(|s| (s.id.as_str(), s.name.as_str(), s.color.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("d", "Draft", "#9298a2"),
                ("c", "Changes requested", "#e5322d"),
                ("r", "Review", "#d97706"),
                ("a", "Approved", "#16a34a"),
                ("done", "Done", "#1f5fff"),
            ]
        );
        let many = Value::Array(vec![
            json!({ "id": "x", "name": "X", "color": "#000000", "category": "draft" });
            21
        ]);
        for (bad, why) in [
            (json!(null), "statuses must be a list"),
            (many, "at most 20 statuses"),
            (json!(["x"]), "every status must be an object"),
            (
                json!([{ "id": "a b", "name": "X", "color": "#000000", "category": "draft" }]),
                "every status needs an id of letters, digits, - or _",
            ),
            (
                json!([{ "id": "a", "name": " ", "color": "#000000", "category": "draft" }]),
                "every status needs a name",
            ),
            (
                json!([{ "id": "a", "name": "x".repeat(41), "color": "#000000", "category": "draft" }]),
                "status names are at most 40 characters",
            ),
            (
                json!([{ "id": "a", "name": "X", "color": "red", "category": "draft" }]),
                "“X” needs a colour like #16a34a",
            ),
            (
                json!([{ "id": "a", "name": "X", "color": "#000000", "category": "other" }]),
                "“X” needs a category: draft, review, approved or done",
            ),
        ] {
            let error = match parse_frame_statuses(&bad) {
                Ok(_) => "ok".to_owned(),
                Err(why) => why,
            };
            assert_eq!(error, why);
        }
        let missing = json!([{ "id": "a", "name": "X", "color": "#000000", "category": "draft" }]);
        let error = match parse_frame_statuses(&missing) {
            Ok(_) => "ok".to_owned(),
            Err(why) => why,
        };
        assert_eq!(error, "keep at least one review status");
    }
}
