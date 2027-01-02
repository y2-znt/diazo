//! Canvas lifecycle, list and members in Rust (DIA-60-7): create, duplicate,
//! rename, link access, publish, thumbnail, workspace move, claim, delete,
//! people and members, behind the local trial `DIAZO_TEST_CANVAS_OWNER=1`.
//! Rust writes the canvas tables; Node hears what its memory and open rooms
//! need through `/internal/canvas-owner/events`, and empties the tables it
//! still owns for a deleted canvas through `/internal/canvas-owner/canvases/:id/purge`
//! before Rust deletes its own rows.
//!
//! Mutations of an existing canvas run in the canvas owner's task, so they
//! wait for the edits before them and clear the cached state once committed.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    error::Error,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tokio_postgres::Row;

use crate::{
    canvas_access::{Facts, Role, facts_of},
    canvas_owner::CanvasOwner,
    canvas_state::{column, opt_column, opt_text, text},
    database::{Database, Param, pool_wait, reasons},
    jsjson::JsValue,
    json::Json,
    node::{AWAY, CanvasEventOutcome, Node},
    preferences::{fail, is_js_space, parsed_body, secret_matches},
    session::{Sessions, now_ms},
    workspaces::random_id,
};

type Failure = Box<dyn Error + Send + Sync>;

const ROW: &str = include_str!("../queries/canvas_lifecycle_row.sql");
const LIST: &str = include_str!("../queries/canvas_lifecycle_list.sql");
const MEMBERS: &str = include_str!("../queries/canvas_lifecycle_members.sql");
const WORKSPACE_MEMBERS: &str = include_str!("../queries/canvas_lifecycle_workspace_members.sql");
const USER: &str = include_str!("../queries/canvas_lifecycle_user.sql");
const PERSON: &str = include_str!("../queries/canvas_lifecycle_person.sql");
const USER_BY_EMAIL: &str = include_str!("../queries/canvas_lifecycle_user_by_email.sql");
const USER_NAME: &str = include_str!("../queries/canvas_lifecycle_user_name.sql");
const CREATE: &str = include_str!("../queries/canvas_lifecycle_create.sql");
const CREATE_IN_WORKSPACE: &str =
    include_str!("../queries/canvas_lifecycle_create_in_workspace.sql");
const WORKSPACE: &str = include_str!("../queries/canvas_lifecycle_workspace.sql");
const SET_WORKSPACE: &str = include_str!("../queries/canvas_lifecycle_set_workspace.sql");
const SET_WORKSPACE_IN_WORKSPACE: &str =
    include_str!("../queries/canvas_lifecycle_set_workspace_in_workspace.sql");
const WORKSPACE_LOCK: &str = include_str!("../queries/workspace_lock.sql");
const RENAME: &str = include_str!("../queries/canvas_lifecycle_rename.sql");
const LINK_ACCESS: &str = include_str!("../queries/canvas_lifecycle_link_access.sql");
const THUMBNAIL: &str = include_str!("../queries/canvas_lifecycle_thumbnail.sql");
const FRAME_NAME: &str = include_str!("../queries/canvas_lifecycle_frame_name.sql");
const PUBLISHABLE: &str = include_str!("../queries/canvas_lifecycle_publishable.sql");
const PUBLISH: &str = include_str!("../queries/canvas_lifecycle_publish.sql");
const UNPUBLISH: &str = include_str!("../queries/canvas_lifecycle_unpublish.sql");
const CLAIM: &str = include_str!("../queries/canvas_lifecycle_claim.sql");
const MEMBER_ADD: &str = include_str!("../queries/canvas_lifecycle_member_add.sql");
const MEMBER_REMOVE: &str = include_str!("../queries/canvas_lifecycle_member_remove.sql");
const DELETE_ASSET_REFS: &str = include_str!("../queries/canvas_lifecycle_delete_asset_refs.sql");
const DELETE_ACTIVITY: &str = include_str!("../queries/canvas_lifecycle_delete_activity.sql");
const DELETE_DECISIONS: &str = include_str!("../queries/canvas_lifecycle_delete_decisions.sql");
const DELETE_FRAMES: &str = include_str!("../queries/canvas_lifecycle_delete_frames.sql");
const DELETE_FRAME_VERSIONS: &str =
    include_str!("../queries/canvas_lifecycle_delete_frame_versions.sql");
const DELETE_COMMENTS: &str = include_str!("../queries/canvas_lifecycle_delete_comments.sql");
const DELETE_TASKS: &str = include_str!("../queries/canvas_lifecycle_delete_tasks.sql");
const DELETE_AUTOMATION_RUNS: &str =
    include_str!("../queries/canvas_lifecycle_delete_automation_runs.sql");
const DELETE_FEEDBACK: &str = include_str!("../queries/canvas_lifecycle_delete_feedback.sql");
const DELETE_REVIEWS: &str = include_str!("../queries/canvas_lifecycle_delete_reviews.sql");
const DELETE_GUIDELINES: &str = include_str!("../queries/canvas_lifecycle_delete_guidelines.sql");
const DELETE_GUIDELINE_VERSIONS: &str =
    include_str!("../queries/canvas_lifecycle_delete_guideline_versions.sql");
const DELETE_DESIGN_TOKENS: &str =
    include_str!("../queries/canvas_lifecycle_delete_design_tokens.sql");
const DELETE_COMPONENTS: &str = include_str!("../queries/canvas_lifecycle_delete_components.sql");
const DELETE_SCENE_MEDIA: &str = include_str!("../queries/canvas_lifecycle_delete_scene_media.sql");
const DELETE_CANVAS_MEMBERS: &str =
    include_str!("../queries/canvas_lifecycle_delete_canvas_members.sql");
const DELETE_CANVAS_SKILLS: &str =
    include_str!("../queries/canvas_lifecycle_delete_canvas_skills.sql");
const DELETE_MEMORY_REFERENCES: &str =
    include_str!("../queries/canvas_lifecycle_delete_memory_references.sql");
const DELETE_COMPOSITIONS: &str =
    include_str!("../queries/canvas_lifecycle_delete_compositions.sql");
const DELETE_COMPOSITION_VERSIONS: &str =
    include_str!("../queries/canvas_lifecycle_delete_composition_versions.sql");
const DELETE_RENDER_JOBS: &str = include_str!("../queries/canvas_lifecycle_delete_render_jobs.sql");
const DELETE_CANVAS: &str = include_str!("../queries/canvas_lifecycle_delete_canvas.sql");
const PURGE_MEMBERS: &str = include_str!("../queries/canvas_lifecycle_purge_members.sql");
const MEMBER_OF: &str = include_str!("../queries/canvas_lifecycle_member_of.sql");
const DETACH_WORKSPACES: &str = include_str!("../queries/canvas_lifecycle_detach_workspaces.sql");
const PURGE_PRIVATE: &str = include_str!("../queries/canvas_lifecycle_purge_private.sql");
const COPY_SOURCE: &str = include_str!("../queries/canvas_lifecycle_copy_source.sql");
const COPY_FRAMES: &str = include_str!("../queries/canvas_lifecycle_copy_frames.sql");
const COPY_CANVAS: &str = include_str!("../queries/canvas_lifecycle_copy_canvas.sql");
const COPY_LIBRARY: &str = include_str!("../queries/canvas_lifecycle_copy_library.sql");
const COPY_FRAMES_INSERT: &str = include_str!("../queries/canvas_lifecycle_copy_frames_insert.sql");
const COPY_GUIDELINE: &str = include_str!("../queries/canvas_lifecycle_copy_guideline.sql");
const COPY_SKILL: &str = include_str!("../queries/canvas_lifecycle_copy_skill.sql");
const COPY_COMPOSITION: &str = include_str!("../queries/canvas_lifecycle_copy_composition.sql");
const COPY_COMPONENT: &str = include_str!("../queries/canvas_lifecycle_copy_component.sql");
const COPY_TOKEN: &str = include_str!("../queries/canvas_lifecycle_copy_token.sql");
const COPY_REFERENCE: &str = include_str!("../queries/canvas_lifecycle_copy_reference.sql");
const COPY_ASSET_REFS_INSERT: &str =
    include_str!("../queries/canvas_lifecycle_copy_asset_refs_insert.sql");
const CANVAS_LOCK: &str = include_str!("../queries/canvas_lock.sql");
const REFERENCES: &str = include_str!("../queries/canvas_load_references.sql");
const COMPONENTS: &str = include_str!("../queries/canvas_load_components.sql");
const GUIDELINES: &str = include_str!("../queries/canvas_load_guidelines.sql");
const SKILLS: &str = include_str!("../queries/canvas_load_skills.sql");
const COMPOSITIONS: &str = include_str!("../queries/canvas_load_compositions.sql");
const TOKENS: &str = include_str!("../queries/canvas_load_tokens.sql");

const CATEGORIES: [&str; 6] = [
    "website",
    "app",
    "dashboard",
    "mobile",
    "marketing",
    "other",
];
const MAX_DESCRIPTION: usize = 280;
const MAX_CLIENT_ID: usize = 64;
const DELIVERY_WAIT: Duration = Duration::from_millis(2_000);

/// What `/api/canvases` asks of this module. Express matches literal parts
/// whatever their case; ids and user ids are percent-decoded.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Asked {
    List,
    Create,
    Duplicate(String),
    Patch(String),
    Delete(String),
    Publish(String),
    Unpublish(String),
    Thumbnail(String),
    Workspace(String),
    Claim(String),
    People(String),
    Members(String),
    AddMember(String),
    RemoveMember(String, String),
}

impl Asked {
    fn is_read(&self) -> bool {
        matches!(self, Self::List | Self::People(_) | Self::Members(_))
    }
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    let path = uri.path();
    let path = path.strip_suffix('/').unwrap_or(path);
    let lower = path.to_ascii_lowercase();
    if lower == "/api/canvases" {
        return match *method {
            Method::GET => Some(Asked::List),
            Method::POST => Some(Asked::Create),
            _ => None,
        };
    }
    let prefix = "/api/canvases/";
    if !lower.starts_with(prefix) {
        return None;
    }
    let rest = &path[prefix.len()..];
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.iter().any(|part| part.is_empty()) {
        return None;
    }
    let decode = |part: &str| {
        percent_decode_str(part)
            .decode_utf8()
            .ok()
            .map(|text| text.into_owned())
    };
    let id = decode(parts[0])?;
    match parts.len() {
        1 => match *method {
            Method::PATCH => Some(Asked::Patch(id)),
            Method::DELETE => Some(Asked::Delete(id)),
            _ => None,
        },
        2 => {
            let word = parts[1];
            match *method {
                Method::POST if word.eq_ignore_ascii_case("duplicate") => {
                    Some(Asked::Duplicate(id))
                }
                Method::PUT if word.eq_ignore_ascii_case("publish") => Some(Asked::Publish(id)),
                Method::DELETE if word.eq_ignore_ascii_case("publish") => {
                    Some(Asked::Unpublish(id))
                }
                Method::PUT if word.eq_ignore_ascii_case("thumbnail") => Some(Asked::Thumbnail(id)),
                Method::PUT if word.eq_ignore_ascii_case("workspace") => Some(Asked::Workspace(id)),
                Method::POST if word.eq_ignore_ascii_case("claim") => Some(Asked::Claim(id)),
                Method::GET if word.eq_ignore_ascii_case("people") => Some(Asked::People(id)),
                Method::GET if word.eq_ignore_ascii_case("members") => Some(Asked::Members(id)),
                Method::POST if word.eq_ignore_ascii_case("members") => Some(Asked::AddMember(id)),
                _ => None,
            }
        }
        3 if parts[1].eq_ignore_ascii_case("members") && *method == Method::DELETE => {
            let user = decode(parts[2])?;
            Some(Asked::RemoveMember(id, user))
        }
        _ => None,
    }
}

#[derive(Clone)]
pub struct CanvasLifecycle {
    database: Arc<Database>,
    node: Arc<Node>,
    owner: Arc<CanvasOwner>,
    sessions: Sessions,
    versions: PathBuf,
    billing_enabled: bool,
    events: Option<Arc<Events>>,
}

struct QueuedEvent {
    event: Value,
    done: Option<oneshot::Sender<bool>>,
    resync: bool,
}

enum Delivery {
    Delivered,
    Refused(StatusCode),
    Retry,
}

/// Tells Node of each committed change until it hears it, in order. A room
/// keeps Node's memory in this trial until the native room (DIA-60-6).
pub struct Events {
    node: Arc<Node>,
    pending: Mutex<VecDeque<QueuedEvent>>,
    draining: AtomicBool,
}

fn next_event_id() -> String {
    random_id::<16>().unwrap_or_else(|_| format!("evt-{:x}", now_ms()))
}

/// The canvas whose state Node has to re-read when this event is refused.
/// A resync is never answered with another one.
fn event_canvas(event: &Value) -> Option<String> {
    let kind = event.get("kind").and_then(Value::as_str);
    if kind == Some("resync") {
        return None;
    }
    let canvas = match kind {
        Some("upsert") => event.get("canvas")?.get("id")?.as_str()?,
        _ => event.get("canvasId")?.as_str()?,
    };
    (!canvas.is_empty()).then(|| canvas.to_owned())
}

impl Events {
    pub fn new(node: Arc<Node>) -> Arc<Self> {
        Arc::new(Self {
            node,
            pending: Mutex::new(VecDeque::new()),
            draining: AtomicBool::new(false),
        })
    }

    pub(crate) async fn say(self: &Arc<Self>, mut event: Value) -> bool {
        if let Value::Object(fields) = &mut event {
            fields.insert("id".to_owned(), Value::String(next_event_id()));
        }
        let (done, answer) = oneshot::channel();
        lock(&self.pending).push_back(QueuedEvent {
            event,
            done: Some(done),
            resync: false,
        });
        self.drain();
        match tokio::time::timeout(DELIVERY_WAIT, answer).await {
            Ok(Ok(delivered)) => delivered,
            _ => false,
        }
    }

    async fn deliver(&self, event: &Value) -> Delivery {
        for attempt in 0..2 {
            match self.node.canvas_event(event).await {
                CanvasEventOutcome::Delivered => return Delivery::Delivered,
                CanvasEventOutcome::Refused(status) => return Delivery::Refused(status),
                CanvasEventOutcome::Retry(error) => {
                    if attempt == 0 {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    } else {
                        eprintln!("canvas change not told to node: {error}");
                    }
                }
            }
        }
        Delivery::Retry
    }

    fn drain(self: &Arc<Self>) {
        if self.draining.swap(true, Ordering::SeqCst) {
            return;
        }
        let events = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                let head = lock(&events.pending)
                    .front()
                    .map(|queued| queued.event.clone());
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
                match events.deliver(&event).await {
                    Delivery::Delivered => {
                        let finished = lock(&events.pending).pop_front();
                        if let Some(queued) = finished
                            && let Some(done) = queued.done
                        {
                            let _ = done.send(true);
                        }
                    }
                    Delivery::Refused(status) => {
                        let Some(queued) = lock(&events.pending).pop_front() else {
                            continue;
                        };
                        let canvas = if queued.resync {
                            None
                        } else {
                            event_canvas(&queued.event)
                        };
                        match canvas {
                            Some(canvas) => {
                                eprintln!(
                                    "canvas change refused by node ({status}), resyncing {canvas}"
                                );
                                let event = json!({
                                    "id": next_event_id(),
                                    "kind": "resync",
                                    "canvasId": canvas,
                                    "copiedFrom": queued.event.get("copiedFrom"),
                                });
                                lock(&events.pending).push_front(QueuedEvent {
                                    event,
                                    done: queued.done,
                                    resync: true,
                                });
                            }
                            None => {
                                eprintln!("canvas event dropped: node answered {status}");
                                if let Some(done) = queued.done {
                                    let _ = done.send(false);
                                }
                            }
                        }
                    }
                    Delivery::Retry => {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                    }
                }
            }
        });
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

struct CanvasRow {
    name: String,
    owner_id: Option<String>,
    workspace_id: Option<String>,
    published_at: Option<i64>,
    facts: Facts,
}

fn parse_canvas_row(row: &Row) -> Result<CanvasRow, Failure> {
    Ok(CanvasRow {
        name: text(row, "name")?,
        owner_id: opt_text(row, "owner_id")?,
        workspace_id: opt_text(row, "workspace_id")?.filter(|id| !id.is_empty()),
        published_at: opt_column::<i64>(row, "published_at")?,
        facts: facts_of(row)?,
    })
}

fn owned(owner_id: Option<&str>) -> bool {
    owner_id.is_some_and(|id| !id.is_empty())
}

impl CanvasLifecycle {
    pub fn new(
        database: Arc<Database>,
        node: Arc<Node>,
        owner: Arc<CanvasOwner>,
        sessions: Sessions,
        versions: PathBuf,
        billing_enabled: bool,
        events: Option<Arc<Events>>,
    ) -> Self {
        Self {
            database,
            node,
            owner,
            sessions,
            versions,
            billing_enabled,
            events,
        }
    }

    pub(crate) fn permits(&self, headers: &HeaderMap) -> bool {
        secret_matches(&self.versions, headers)
    }

    async fn load_row(&self, canvas: &str, user: &str) -> Result<Option<CanvasRow>, Failure> {
        let rows = self.database.owned_rows(ROW, &[canvas, user]).await?;
        rows.first().map(parse_canvas_row).transpose()
    }

    /// Answers a lifecycle route this server owns. Errors before any write
    /// are refusals; an error after one is the server being away. It never
    /// falls back to Node.
    pub(crate) async fn answer(&self, asked: Asked, headers: &HeaderMap, body: &[u8]) -> Response {
        let read = asked.is_read();
        let user = match self.sessions.current(headers).await {
            Ok(Some(viewer)) => {
                if !read && viewer.impersonated {
                    return fail(
                        headers,
                        StatusCode::FORBIDDEN,
                        "viewing as another user — read only",
                    )
                    .await;
                }
                viewer.user_id
            }
            Ok(None) => return fail(headers, StatusCode::UNAUTHORIZED, "unauthorized").await,
            Err(error) => {
                eprintln!("canvas lifecycle session failed: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        match asked {
            Asked::List => self.list(&user, headers).await,
            Asked::Create => self.create(&user, headers, body).await,
            Asked::Duplicate(id) => self.duplicate(&id, &user, headers).await,
            Asked::People(id) => self.people(&id, &user, headers).await,
            Asked::Members(id) => self.members(&id, &user, headers).await,
            Asked::Patch(id) => {
                let value = match parsed_body(headers, body) {
                    Ok(value) => value,
                    Err((status, message)) => return fail(headers, status, message).await,
                };
                self.in_canvas(&id, headers, move |life, canvas, queued_at, headers| {
                    Box::pin(async move {
                        life.patch_inner(&canvas, &user, &value, queued_at, &headers)
                            .await
                    })
                })
                .await
            }
            Asked::Publish(id) => {
                let value = match parsed_body(headers, body) {
                    Ok(value) => value,
                    Err((status, message)) => return fail(headers, status, message).await,
                };
                self.in_canvas(&id, headers, move |life, canvas, queued_at, headers| {
                    Box::pin(async move {
                        life.publish_inner(&canvas, &user, &value, queued_at, &headers)
                            .await
                    })
                })
                .await
            }
            Asked::Unpublish(id) => {
                self.in_canvas(&id, headers, move |life, canvas, queued_at, headers| {
                    Box::pin(async move {
                        life.unpublish_inner(&canvas, &user, queued_at, &headers)
                            .await
                    })
                })
                .await
            }
            Asked::Thumbnail(id) => {
                let value = match parsed_body(headers, body) {
                    Ok(value) => value,
                    Err((status, message)) => return fail(headers, status, message).await,
                };
                self.in_canvas(&id, headers, move |life, canvas, queued_at, headers| {
                    Box::pin(async move {
                        life.thumbnail_inner(&canvas, &user, &value, queued_at, &headers)
                            .await
                    })
                })
                .await
            }
            Asked::Workspace(id) => {
                let value = match parsed_body(headers, body) {
                    Ok(value) => value,
                    Err((status, message)) => return fail(headers, status, message).await,
                };
                self.in_canvas(&id, headers, move |life, canvas, queued_at, headers| {
                    Box::pin(async move {
                        life.workspace_inner(&canvas, &user, &value, queued_at, &headers)
                            .await
                    })
                })
                .await
            }
            Asked::Claim(id) => {
                self.in_canvas(&id, headers, move |life, canvas, queued_at, headers| {
                    Box::pin(
                        async move { life.claim_inner(&canvas, &user, queued_at, &headers).await },
                    )
                })
                .await
            }
            Asked::Delete(id) => {
                self.in_canvas(&id, headers, move |life, canvas, queued_at, headers| {
                    Box::pin(
                        async move { life.delete_inner(&canvas, &user, queued_at, &headers).await },
                    )
                })
                .await
            }
            Asked::AddMember(id) => {
                let value = match parsed_body(headers, body) {
                    Ok(value) => value,
                    Err((status, message)) => return fail(headers, status, message).await,
                };
                self.in_canvas(&id, headers, move |life, canvas, queued_at, headers| {
                    Box::pin(async move {
                        life.add_member_inner(&canvas, &user, &value, queued_at, &headers)
                            .await
                    })
                })
                .await
            }
            Asked::RemoveMember(id, target) => {
                self.in_canvas(&id, headers, move |life, canvas, queued_at, headers| {
                    Box::pin(async move {
                        life.remove_member_inner(&canvas, &user, &target, queued_at, &headers)
                            .await
                    })
                })
                .await
            }
        }
    }

    /// Runs a mutation of an existing canvas in its owner's queue.
    async fn in_canvas<F>(&self, canvas: &str, headers: &HeaderMap, run: F) -> Response
    where
        F: FnOnce(
                CanvasLifecycle,
                String,
                Instant,
                HeaderMap,
            ) -> Pin<Box<dyn Future<Output = (Response, bool)> + Send>>
            + Send
            + 'static,
    {
        let life = self.clone();
        let name = canvas.to_owned();
        let owned_headers = headers.clone();
        match self
            .owner
            .exclusive(canvas, move |queued_at| {
                run(life, name, queued_at, owned_headers)
            })
            .await
        {
            Some(response) => response,
            None => fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
        }
    }

    async fn list(&self, user: &str, headers: &HeaderMap) -> Response {
        let rows = match self.database.owned_rows(LIST, &[user]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("canvas list failed: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let mut users: HashMap<String, (String, Option<String>)> = HashMap::new();
        let mut items = Vec::with_capacity(rows.len());
        for row in &rows {
            let id = match text(row, "id") {
                Ok(id) => id,
                Err(_) => return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
            };
            match self.list_item(row, &id, user, &mut users).await {
                Ok(item) => items.push(item),
                Err(error) => {
                    eprintln!("canvas list failed: {}", reasons(&*error));
                    return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
                }
            }
        }
        say_json(headers, StatusCode::OK, &JsValue::Array(items), true).await
    }

    async fn list_item(
        &self,
        row: &Row,
        id: &str,
        user: &str,
        users: &mut HashMap<String, (String, Option<String>)>,
    ) -> Result<JsValue, Failure> {
        let name = text(row, "name")?;
        let owner_id = opt_text(row, "owner_id")?;
        let workspace_id = opt_text(row, "workspace_id")?;
        let created_at = column::<i64>(row, "created_at")?;
        let updated_at = column::<i64>(row, "updated_at")?;
        let frame_count = column::<i32>(row, "frame_count")?;
        let preview_frame_id = opt_text(row, "preview_frame_id")?;
        let member_rows = self.database.owned_rows(MEMBERS, &[id]).await?;
        let mut people_ids: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        if let Some(owner) = owner_id.as_deref().filter(|owner| !owner.is_empty())
            && seen.insert(owner.to_owned())
        {
            people_ids.push(owner.to_owned());
        }
        for member in &member_rows {
            let member = text(member, "user_id")?;
            if seen.insert(member.clone()) {
                people_ids.push(member);
            }
        }
        for person in &people_ids {
            if users.contains_key(person) {
                continue;
            }
            let rows = self.database.owned_rows(USER, &[person]).await?;
            if let Some(found) = rows.first() {
                users.insert(
                    person.clone(),
                    (text(found, "name")?, opt_text(found, "image")?),
                );
            }
        }
        let people = people_ids
            .iter()
            .map(|person| {
                let found = users.get(person);
                let mut fields = vec![
                    ("id", JsValue::from(person.clone())),
                    (
                        "name",
                        JsValue::from(
                            found
                                .map(|(name, _)| name.clone())
                                .unwrap_or_else(|| "Unknown".to_owned()),
                        ),
                    ),
                ];
                if let Some(image) = found.and_then(|(_, image)| avatar_url(image.as_deref())) {
                    fields.push(("image", JsValue::from(image)));
                }
                JsValue::object(fields)
            })
            .collect();

        let mut fields: Vec<(&str, JsValue)> = vec![
            ("id", JsValue::from(id.to_owned())),
            ("name", JsValue::from(name)),
        ];
        if let Some(owner) = owner_id.as_deref() {
            fields.push(("ownerId", JsValue::from(owner.to_owned())));
        }
        if owner_id.as_deref() != Some(user) {
            fields.push(("shared", JsValue::Bool(true)));
        }
        if let Some(workspace) = workspace_id.as_deref().filter(|ws| !ws.is_empty()) {
            fields.push(("workspaceId", JsValue::from(workspace.to_owned())));
        }
        fields.push(("createdAt", JsValue::from(created_at)));
        fields.push(("updatedAt", JsValue::from(updated_at)));
        fields.push(("frameCount", JsValue::from(frame_count)));
        if let Some(preview) = preview_frame_id {
            fields.push(("previewFrameId", JsValue::from(preview)));
        }
        fields.push(("people", JsValue::Array(people)));
        fields.push(("agents", JsValue::Array(Vec::new())));
        fields.push(("activeTasks", JsValue::Array(Vec::new())));
        Ok(JsValue::object(fields))
    }

    async fn create(&self, user: &str, headers: &HeaderMap, body: &[u8]) -> Response {
        let _write = match self.owner.begin_write() {
            Some(guard) => guard,
            None => return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
        };
        let value = match parsed_body(headers, body) {
            Ok(value) => value,
            Err((status, message)) => return fail(headers, status, message).await,
        };
        let name = match value.get("name") {
            Some(raw) if js_truthy(raw) => js_string(raw),
            _ => "Untitled canvas".to_owned(),
        };
        let workspace_id = value
            .get("workspaceId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        let id = match random_id::<10>() {
            Ok(id) => id,
            Err(error) => {
                eprintln!("canvas not created: {error}");
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let now = now_ms();
        let pages = default_pages(&id);
        let created = JsValue::object(vec![
            ("id", JsValue::from(id.clone())),
            ("name", JsValue::from(name.clone())),
            ("ownerId", JsValue::from(user.to_owned())),
            ("createdAt", JsValue::from(now)),
            ("updatedAt", JsValue::from(now)),
            ("frames", JsValue::Array(Vec::new())),
        ]);
        let mut canvas_fields = match created {
            JsValue::Object(fields) => fields,
            _ => Vec::new(),
        };
        if let Some(workspace) = &workspace_id {
            canvas_fields.push(("workspaceId".to_owned(), JsValue::from(workspace.clone())));
        }
        canvas_fields.push(("pages".to_owned(), pages.clone()));
        let canvas = JsValue::Object(canvas_fields);
        let mut params = vec![
            Param::Text(id.clone()),
            Param::Text(name),
            Param::Text(pages.to_json()),
            Param::Text(user.to_owned()),
            Param::NullableText(workspace_id.clone()),
            Param::Bigint(now),
            Param::Bigint(now),
        ];
        let written = if let Some(workspace_id) = &workspace_id {
            params.push(Param::Bool(self.billing_enabled));
            self.database
                .write_owned_locks(
                    &[(WORKSPACE_LOCK, workspace_id)],
                    &[(CREATE_IN_WORKSPACE, params)],
                )
                .await
        } else {
            self.database.write_owned_steps(&[(CREATE, params)]).await
        };
        match written {
            Ok(rows)
                if workspace_id.is_none() || rows.first().is_some_and(|rows| !rows.is_empty()) => {}
            Ok(_) => {
                if let Some(workspace_id) = &workspace_id
                    && let Some(refused) = self.growable(workspace_id, user, headers).await
                {
                    return refused;
                }
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
            Err(error) => {
                eprintln!("canvas not created: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        }
        self.tell_upsert(&canvas, None).await;
        say_json(headers, StatusCode::OK, &canvas, false).await
    }

    async fn tell_upsert(&self, canvas: &JsValue, copied_from: Option<&str>) {
        let text = canvas.to_json();
        let mut value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        // Node loads frame HTML from Postgres when a room opens the canvas.
        if let Some(frames) = value.get_mut("frames").and_then(Value::as_array_mut) {
            for frame in frames {
                if let Some(frame) = frame.as_object_mut() {
                    frame.remove("html");
                }
            }
        }
        self.tell(json!({ "kind": "upsert", "canvas": value, "copiedFrom": copied_from }))
            .await;
    }

    async fn tell(&self, event: Value) {
        self.owner.room_event(&event).await;
        if let Some(events) = &self.events
            && !events.say(event).await
        {
            eprintln!("canvas change is waiting for node to hear it");
        }
    }

    /// `requireGrowableWorkspace` on Node: a workspace the caller belongs to
    /// and that may still take canvases.
    async fn growable(
        &self,
        workspace_id: &str,
        user: &str,
        headers: &HeaderMap,
    ) -> Option<Response> {
        let rows = match self
            .database
            .owned_rows(WORKSPACE, &[workspace_id, user])
            .await
        {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("workspace not read: {}", reasons(&*error));
                return Some(fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await);
            }
        };
        let Some(row) = rows.first() else {
            return Some(fail(headers, StatusCode::NOT_FOUND, "workspace not found").await);
        };
        let member = row.try_get::<_, bool>("member").unwrap_or(false);
        if !member {
            return Some(fail(headers, StatusCode::NOT_FOUND, "workspace not found").await);
        }
        let active = !self.billing_enabled
            || row
                .try_get::<_, String>("status")
                .is_ok_and(|status| matches!(status.as_str(), "active" | "trialing" | "past_due"));
        if active {
            return None;
        }
        let id = row.try_get::<_, String>("id").unwrap_or_default();
        let name = row.try_get::<_, String>("name").unwrap_or_default();
        let body = JsValue::object(vec![
            ("error", JsValue::from("workspace_plan_required")),
            ("workspaceId", JsValue::from(id)),
            (
                "message",
                JsValue::from(format!("\"{name}\" needs a Team plan before it can grow")),
            ),
        ]);
        Some(say_json(headers, StatusCode::PAYMENT_REQUIRED, &body, false).await)
    }

    /// The workspace a copy goes to: the source's when the copier belongs to
    /// it and it may still grow, else the copier's personal space.
    async fn copy_workspace(
        &self,
        source: Option<&str>,
        user: &str,
    ) -> Result<Option<String>, Failure> {
        let Some(workspace_id) = source.filter(|ws| !ws.is_empty()) else {
            return Ok(None);
        };
        let rows = self
            .database
            .owned_rows(WORKSPACE, &[workspace_id, user])
            .await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let member = row.try_get::<_, bool>("member").unwrap_or(false);
        let active = !self.billing_enabled
            || row
                .try_get::<_, String>("status")
                .is_ok_and(|status| matches!(status.as_str(), "active" | "trialing" | "past_due"));
        Ok((member && active).then(|| workspace_id.to_owned()))
    }

    async fn people(&self, canvas: &str, user: &str, headers: &HeaderMap) -> Response {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => return fail(headers, StatusCode::NOT_FOUND, "not found").await,
            Err(error) => {
                eprintln!("canvas not read: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let role = row.facts.role(Some(user));
        if role_denied(role, Role::Comment) {
            return denied(headers, role, Role::Comment).await;
        }
        let mut ids: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        if let Some(owner) = row.owner_id.as_deref().filter(|owner| !owner.is_empty())
            && seen.insert(owner.to_owned())
        {
            ids.push(owner.to_owned());
        }
        let members = match self.database.owned_rows(MEMBERS, &[canvas]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("canvas people failed: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        for member in &members {
            if let Ok(member) = text(member, "user_id")
                && seen.insert(member.clone())
            {
                ids.push(member);
            }
        }
        if let Some(workspace) = row.workspace_id.as_deref().filter(|ws| !ws.is_empty()) {
            let workspace_members = match self
                .database
                .owned_rows(WORKSPACE_MEMBERS, &[workspace])
                .await
            {
                Ok(rows) => rows,
                Err(error) => {
                    eprintln!("canvas people failed: {}", reasons(&*error));
                    return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
                }
            };
            for member in &workspace_members {
                if let Ok(member) = text(member, "user_id")
                    && seen.insert(member.clone())
                {
                    ids.push(member);
                }
            }
        }
        let mut people = Vec::new();
        for id in &ids {
            let rows = match self.database.owned_rows(PERSON, &[id]).await {
                Ok(rows) => rows,
                Err(error) => {
                    eprintln!("canvas people failed: {}", reasons(&*error));
                    return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
                }
            };
            let Some(found) = rows.first() else {
                continue;
            };
            let name = match text(found, "name") {
                Ok(name) => name,
                Err(_) => return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
            };
            let mut fields = vec![
                ("id", JsValue::from(id.clone())),
                ("name", JsValue::from(name)),
            ];
            if let Some(image) = opt_text(found, "image").ok().flatten()
                && let Some(image) = avatar_url(Some(&image))
            {
                fields.push(("image", JsValue::from(image)));
            }
            people.push(JsValue::object(fields));
        }
        say_json(headers, StatusCode::OK, &JsValue::Array(people), true).await
    }

    async fn members(&self, canvas: &str, user: &str, headers: &HeaderMap) -> Response {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => return fail(headers, StatusCode::NOT_FOUND, "not found").await,
            Err(error) => {
                eprintln!("canvas not read: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let role = row.facts.role(Some(user));
        if role_denied(role, Role::View) {
            return denied(headers, role, Role::View).await;
        }
        let mut ids: Vec<String> = Vec::new();
        if let Some(owner) = row.owner_id.as_deref().filter(|owner| !owner.is_empty()) {
            ids.push(owner.to_owned());
        }
        let member_rows = match self.database.owned_rows(MEMBERS, &[canvas]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("canvas members failed: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        for member in &member_rows {
            if let Ok(member) = text(member, "user_id") {
                ids.push(member);
            }
        }
        let mut list = Vec::with_capacity(ids.len());
        for id in &ids {
            let rows = match self.database.owned_rows(USER, &[id]).await {
                Ok(rows) => rows,
                Err(error) => {
                    eprintln!("canvas members failed: {}", reasons(&*error));
                    return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
                }
            };
            let found = rows.first();
            let name = found
                .and_then(|row| row.try_get::<_, String>("name").ok())
                .unwrap_or_else(|| "Unknown".to_owned());
            let email = found
                .and_then(|row| row.try_get::<_, String>("email").ok())
                .unwrap_or_default();
            let image = found
                .and_then(|row| row.try_get::<_, Option<String>>("image").ok())
                .flatten();
            let mut fields = vec![
                ("userId", JsValue::from(id.clone())),
                ("name", JsValue::from(name)),
                ("email", JsValue::from(email)),
            ];
            if let Some(image) = avatar_url(image.as_deref()) {
                fields.push(("image", JsValue::from(image)));
            }
            fields.push((
                "owner",
                JsValue::Bool(row.owner_id.as_deref() == Some(id.as_str())),
            ));
            list.push(JsValue::object(fields));
        }
        say_json(headers, StatusCode::OK, &JsValue::Array(list), true).await
    }

    async fn patch_inner(
        &self,
        canvas: &str,
        user: &str,
        value: &Value,
        queued_at: Instant,
        headers: &HeaderMap,
    ) -> (Response, bool) {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return (
                    fail(headers, StatusCode::NOT_FOUND, "not found").await,
                    false,
                );
            }
            Err(error) => return (away(headers, &*error).await, false),
        };
        let role = row.facts.role(Some(user));
        if role_denied(role, Role::Edit) {
            return (denied(headers, role, Role::Edit).await, false);
        }
        let mut link = None;
        if let Some(raw) = value.get("linkAccess") {
            if row.owner_id.as_deref() != Some(user) {
                return (
                    fail(
                        headers,
                        StatusCode::FORBIDDEN,
                        "only the owner can change link access",
                    )
                    .await,
                    false,
                );
            }
            match raw.as_str() {
                Some(mode) if matches!(mode, "none" | "view" | "comment" | "edit") => {
                    link = Some(mode.to_owned());
                }
                _ => {
                    return (
                        fail(
                            headers,
                            StatusCode::BAD_REQUEST,
                            "linkAccess must be \"none\", \"view\", \"comment\" or \"edit\"",
                        )
                        .await,
                        false,
                    );
                }
            }
        }
        let mut rename = None;
        if let Some(Value::String(raw)) = value.get("name") {
            let name = js_trim(raw);
            if !name.is_empty() && name != row.name {
                rename = Some(name.to_owned());
            }
        }
        let now = now_ms();
        let mut actor = Value::Null;
        if rename.is_some() {
            match actor_json(&self.database, user, client_id(value)).await {
                Ok(found) => actor = found,
                Err(error) => return (away(headers, &*error).await, false),
            }
        }
        let mut steps: Vec<(&str, Vec<Param>)> = Vec::new();
        if let Some(mode) = &link {
            let stored = (mode != "none").then(|| mode.clone());
            steps.push((
                LINK_ACCESS,
                vec![Param::Text(canvas.to_owned()), Param::NullableText(stored)],
            ));
        }
        if let Some(name) = &rename {
            steps.push((
                RENAME,
                vec![
                    Param::Text(canvas.to_owned()),
                    Param::Text(name.clone()),
                    Param::Bigint(now),
                ],
            ));
        }
        if steps.is_empty() {
            return (ok(headers).await, false);
        }
        if let Err(error) = self
            .database
            .write_owner_steps(Some((CANVAS_LOCK, canvas)), &steps, queued_at.into())
            .await
        {
            return (away(headers, &*error).await, !pool_wait(&*error));
        }
        if let Some(mode) = &link {
            self.tell(json!({ "kind": "link-access", "canvasId": canvas, "linkAccess": mode }))
                .await;
        }
        if let Some(name) = &rename {
            self.tell(json!({
                "kind": "renamed",
                "canvasId": canvas,
                "name": name,
                "updatedAt": now,
                "actor": actor,
            }))
            .await;
        }
        (ok(headers).await, true)
    }

    async fn publish_inner(
        &self,
        canvas: &str,
        user: &str,
        value: &Value,
        queued_at: Instant,
        headers: &HeaderMap,
    ) -> (Response, bool) {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return (
                    fail(headers, StatusCode::NOT_FOUND, "not found").await,
                    false,
                );
            }
            Err(error) => return (away(headers, &*error).await, false),
        };
        let role = row.facts.role(Some(user));
        if role_denied(role, Role::Edit) {
            return (denied(headers, role, Role::Edit).await, false);
        }
        if row.owner_id.as_deref() != Some(user) {
            return (
                fail(
                    headers,
                    StatusCode::FORBIDDEN,
                    "only the owner can publish a canvas",
                )
                .await,
                false,
            );
        }
        let publishable = match self.database.owned_rows(PUBLISHABLE, &[canvas]).await {
            Ok(rows) => rows
                .first()
                .and_then(|row| row.try_get::<_, i32>("n").ok())
                .unwrap_or(0),
            Err(error) => return (away(headers, &*error).await, false),
        };
        if publishable == 0 {
            return (
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "add a frame before publishing",
                )
                .await,
                false,
            );
        }
        let listing = match parse_listing(value) {
            Ok(listing) => listing,
            Err(message) => return (fail(headers, StatusCode::BAD_REQUEST, message).await, false),
        };
        let now = now_ms();
        let published_at = row.published_at.unwrap_or(now);
        let description = (!listing.description.is_empty()).then(|| listing.description.clone());
        let params = vec![
            Param::Text(canvas.to_owned()),
            Param::Bigint(published_at),
            Param::NullableText(description.clone()),
            Param::Text(listing.category.clone()),
        ];
        if let Err(error) = self
            .database
            .write_owner_steps(
                Some((CANVAS_LOCK, canvas)),
                &[(PUBLISH, params)],
                queued_at.into(),
            )
            .await
        {
            return (away(headers, &*error).await, !pool_wait(&*error));
        }
        self.tell(json!({
            "kind": "publish",
            "canvasId": canvas,
            "publishedAt": published_at,
            "description": description,
            "category": listing.category,
        }))
        .await;
        let mut fields = vec![("publishedAt", JsValue::from(published_at))];
        if let Some(description) = &description {
            fields.push(("description", JsValue::from(description.clone())));
        }
        fields.push(("category", JsValue::from(listing.category)));
        (
            say_json(headers, StatusCode::OK, &JsValue::object(fields), false).await,
            true,
        )
    }

    async fn unpublish_inner(
        &self,
        canvas: &str,
        user: &str,
        queued_at: Instant,
        headers: &HeaderMap,
    ) -> (Response, bool) {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return (
                    fail(headers, StatusCode::NOT_FOUND, "not found").await,
                    false,
                );
            }
            Err(error) => return (away(headers, &*error).await, false),
        };
        let role = row.facts.role(Some(user));
        if role_denied(role, Role::Edit) {
            return (denied(headers, role, Role::Edit).await, false);
        }
        if row.owner_id.as_deref() != Some(user) {
            return (
                fail(
                    headers,
                    StatusCode::FORBIDDEN,
                    "only the owner can unpublish a canvas",
                )
                .await,
                false,
            );
        }
        let params = vec![Param::Text(canvas.to_owned())];
        if let Err(error) = self
            .database
            .write_owner_steps(
                Some((CANVAS_LOCK, canvas)),
                &[(UNPUBLISH, params)],
                queued_at.into(),
            )
            .await
        {
            return (away(headers, &*error).await, !pool_wait(&*error));
        }
        self.tell(json!({ "kind": "unpublish", "canvasId": canvas }))
            .await;
        (ok(headers).await, true)
    }

    async fn thumbnail_inner(
        &self,
        canvas: &str,
        user: &str,
        value: &Value,
        queued_at: Instant,
        headers: &HeaderMap,
    ) -> (Response, bool) {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return (
                    fail(headers, StatusCode::NOT_FOUND, "not found").await,
                    false,
                );
            }
            Err(error) => return (away(headers, &*error).await, false),
        };
        let role = row.facts.role(Some(user));
        if role_denied(role, Role::Edit) {
            return (denied(headers, role, Role::Edit).await, false);
        }
        let frame_id = match value.get("frameId") {
            None => {
                return (
                    fail(
                        headers,
                        StatusCode::BAD_REQUEST,
                        "frameId must be a frame id or null",
                    )
                    .await,
                    false,
                );
            }
            Some(Value::Null) => None,
            Some(Value::String(id)) => Some(id.clone()),
            Some(_) => {
                return (
                    fail(
                        headers,
                        StatusCode::BAD_REQUEST,
                        "frameId must be a frame id or null",
                    )
                    .await,
                    false,
                );
            }
        };
        let mut frame_name = None;
        if let Some(id) = &frame_id {
            let rows = match self.database.owned_rows(FRAME_NAME, &[id, canvas]).await {
                Ok(rows) => rows,
                Err(error) => return (away(headers, &*error).await, false),
            };
            let Some(found) = rows.first() else {
                return (
                    fail(
                        headers,
                        StatusCode::NOT_FOUND,
                        "no such frame on this canvas",
                    )
                    .await,
                    false,
                );
            };
            match text(found, "name") {
                Ok(name) => frame_name = Some(name),
                Err(error) => return (away(headers, &*error).await, false),
            }
        }
        let actor = match actor_json(&self.database, user, client_id(value)).await {
            Ok(actor) => actor,
            Err(error) => return (away(headers, &*error).await, false),
        };
        let params = vec![
            Param::Text(canvas.to_owned()),
            Param::NullableText(frame_id.clone()),
        ];
        if let Err(error) = self
            .database
            .write_owner_steps(
                Some((CANVAS_LOCK, canvas)),
                &[(THUMBNAIL, params)],
                queued_at.into(),
            )
            .await
        {
            return (away(headers, &*error).await, !pool_wait(&*error));
        }
        self.tell(json!({
            "kind": "thumbnail",
            "canvasId": canvas,
            "frameId": frame_id,
            "frameName": frame_name,
            "actor": actor,
        }))
        .await;
        let body = JsValue::object(vec![(
            "thumbnailFrameId",
            match &frame_id {
                Some(id) => JsValue::from(id.clone()),
                None => JsValue::Null,
            },
        )]);
        (say_json(headers, StatusCode::OK, &body, false).await, true)
    }

    async fn workspace_inner(
        &self,
        canvas: &str,
        user: &str,
        value: &Value,
        queued_at: Instant,
        headers: &HeaderMap,
    ) -> (Response, bool) {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return (
                    fail(headers, StatusCode::NOT_FOUND, "not found").await,
                    false,
                );
            }
            Err(error) => return (away(headers, &*error).await, false),
        };
        let role = row.facts.role(Some(user));
        if role_denied(role, Role::Edit) {
            return (denied(headers, role, Role::Edit).await, false);
        }
        let target = match value.get("workspaceId") {
            None => {
                return (
                    fail(
                        headers,
                        StatusCode::BAD_REQUEST,
                        "workspaceId must be a workspace id or null",
                    )
                    .await,
                    false,
                );
            }
            Some(Value::Null) => None,
            Some(Value::String(id)) => Some(id.clone()),
            Some(_) => {
                return (
                    fail(
                        headers,
                        StatusCode::BAD_REQUEST,
                        "workspaceId must be a workspace id or null",
                    )
                    .await,
                    false,
                );
            }
        };
        if !row.facts.manage(Some(user)) {
            return (
                fail(
                    headers,
                    StatusCode::FORBIDDEN,
                    "only the canvas owner or a workspace admin can move it",
                )
                .await,
                false,
            );
        }
        if let Some(target) = &target {
            if row.workspace_id.as_deref() == Some(target.as_str()) {
                return (ok(headers).await, false);
            }
            if row.owner_id.as_deref() != Some(user) {
                return (
                    fail(
                        headers,
                        StatusCode::FORBIDDEN,
                        "only the canvas owner can move it into a workspace",
                    )
                    .await,
                    false,
                );
            }
            let params = vec![
                Param::Text(canvas.to_owned()),
                Param::Text(target.clone()),
                Param::Text(user.to_owned()),
                Param::Bool(self.billing_enabled),
            ];
            match self
                .database
                .write_owner_locks(
                    &[(CANVAS_LOCK, canvas), (WORKSPACE_LOCK, target)],
                    &[(SET_WORKSPACE_IN_WORKSPACE, params)],
                    queued_at.into(),
                )
                .await
            {
                Ok(rows) if rows.first().is_some_and(|rows| !rows.is_empty()) => {}
                Ok(_) => {
                    if let Some(refused) = self.growable(target, user, headers).await {
                        return (refused, false);
                    }
                    return (
                        fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
                        false,
                    );
                }
                Err(error) => return (away(headers, &*error).await, !pool_wait(&*error)),
            }
        } else {
            let params = vec![Param::Text(canvas.to_owned()), Param::NullableText(None)];
            if let Err(error) = self
                .database
                .write_owner_steps(
                    Some((CANVAS_LOCK, canvas)),
                    &[(SET_WORKSPACE, params)],
                    queued_at.into(),
                )
                .await
            {
                return (away(headers, &*error).await, !pool_wait(&*error));
            }
        }
        self.tell(json!({ "kind": "workspace", "canvasId": canvas, "workspaceId": target }))
            .await;
        (ok(headers).await, true)
    }

    async fn claim_inner(
        &self,
        canvas: &str,
        user: &str,
        queued_at: Instant,
        headers: &HeaderMap,
    ) -> (Response, bool) {
        let row = match self.load_row(canvas, user).await {
            Ok(row) => row,
            Err(error) => return (away(headers, &*error).await, false),
        };
        let already = match &row {
            Some(row) => owned(row.owner_id.as_deref()),
            None => true,
        };
        if already {
            return (
                fail(headers, StatusCode::CONFLICT, "not found or already owned").await,
                false,
            );
        }
        let params = vec![Param::Text(canvas.to_owned()), Param::Text(user.to_owned())];
        match self
            .database
            .write_owner_steps(
                Some((CANVAS_LOCK, canvas)),
                &[(CLAIM, params)],
                queued_at.into(),
            )
            .await
        {
            Ok(rows) if rows.first().is_some_and(|rows| !rows.is_empty()) => {}
            Ok(_) => {
                return (
                    fail(headers, StatusCode::CONFLICT, "not found or already owned").await,
                    false,
                );
            }
            Err(error) => return (away(headers, &*error).await, !pool_wait(&*error)),
        }
        self.tell(json!({ "kind": "claim", "canvasId": canvas, "ownerId": user }))
            .await;
        (ok(headers).await, true)
    }

    async fn delete_inner(
        &self,
        canvas: &str,
        user: &str,
        queued_at: Instant,
        headers: &HeaderMap,
    ) -> (Response, bool) {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return (
                    fail(headers, StatusCode::NOT_FOUND, "not found").await,
                    false,
                );
            }
            Err(error) => return (away(headers, &*error).await, false),
        };
        if !owned(row.owner_id.as_deref()) {
            return (
                fail(headers, StatusCode::FORBIDDEN, "claim it first").await,
                false,
            );
        }
        if !row.facts.manage(Some(user)) {
            return (
                fail(headers, StatusCode::FORBIDDEN, "not yours").await,
                false,
            );
        }
        // 1. Node deletes the rows it still owns; nothing here has changed yet.
        if let Err(error) = self.node.purge_canvas(canvas).await {
            eprintln!("canvas {canvas} not deleted, node rows not purged: {error}");
            return (
                fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
                false,
            );
        }
        // 2. Rust deletes its tables and the canvases row last, in one transaction.
        if let Err(error) = delete_rust_rows(&self.database, canvas, queued_at).await {
            eprintln!("canvas {canvas} not deleted: {}", reasons(&*error));
            return (away(headers, &*error).await, !pool_wait(&*error));
        }
        self.tell(json!({ "kind": "deleted", "canvasId": canvas }))
            .await;
        (ok(headers).await, true)
    }

    async fn add_member_inner(
        &self,
        canvas: &str,
        user: &str,
        value: &Value,
        queued_at: Instant,
        headers: &HeaderMap,
    ) -> (Response, bool) {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return (
                    fail(headers, StatusCode::NOT_FOUND, "not found").await,
                    false,
                );
            }
            Err(error) => return (away(headers, &*error).await, false),
        };
        let role = row.facts.role(Some(user));
        if role_denied(role, Role::Edit) {
            return (denied(headers, role, Role::Edit).await, false);
        }
        if row.owner_id.as_deref() != Some(user) {
            return (
                fail(
                    headers,
                    StatusCode::FORBIDDEN,
                    "only the owner can invite people",
                )
                .await,
                false,
            );
        }
        let email = value
            .get("email")
            .and_then(Value::as_str)
            .map(|email| js_trim(email).to_lowercase())
            .unwrap_or_default();
        if email.is_empty() {
            return (
                fail(headers, StatusCode::BAD_REQUEST, "email required").await,
                false,
            );
        }
        let rows = match self.database.owned_rows(USER_BY_EMAIL, &[&email]).await {
            Ok(rows) => rows,
            Err(error) => return (away(headers, &*error).await, false),
        };
        let Some(target) = rows.first() else {
            return (
                fail(
                    headers,
                    StatusCode::NOT_FOUND,
                    "no Diazo account with that email — ask them to sign up first",
                )
                .await,
                false,
            );
        };
        let parsed = (|| -> Result<(String, String, String, Option<String>), Failure> {
            Ok((
                text(target, "id")?,
                text(target, "name")?,
                text(target, "email")?,
                opt_text(target, "image")?,
            ))
        })();
        let (target_id, target_name, target_email, target_image) = match parsed {
            Ok(parsed) => parsed,
            Err(error) => return (away(headers, &*error).await, false),
        };
        if row.owner_id.as_deref() == Some(target_id.as_str()) {
            return (
                fail(
                    headers,
                    StatusCode::BAD_REQUEST,
                    "the owner already has access",
                )
                .await,
                false,
            );
        }
        let now = now_ms();
        let params = vec![
            Param::Text(canvas.to_owned()),
            Param::Text(target_id.clone()),
            Param::Text(user.to_owned()),
            Param::Bigint(now),
        ];
        let inserted = match self
            .database
            .write_owner_steps(
                Some((CANVAS_LOCK, canvas)),
                &[(MEMBER_ADD, params)],
                queued_at.into(),
            )
            .await
        {
            Ok(rows) => rows.first().is_some_and(|rows| !rows.is_empty()),
            Err(error) => return (away(headers, &*error).await, !pool_wait(&*error)),
        };
        if inserted {
            let inviter = self.inviter(user).await;
            self.tell(json!({
                "kind": "member-added",
                "canvasId": canvas,
                "userId": target_id,
                "addedBy": user,
                "addedAt": now,
                "inviter": inviter,
            }))
            .await;
        }
        let mut fields = vec![
            ("userId", JsValue::from(target_id)),
            ("name", JsValue::from(target_name)),
            ("email", JsValue::from(target_email)),
        ];
        if let Some(image) = avatar_url(target_image.as_deref()) {
            fields.push(("image", JsValue::from(image)));
        }
        fields.push(("owner", JsValue::Bool(false)));
        (
            say_json(headers, StatusCode::OK, &JsValue::object(fields), false).await,
            inserted,
        )
    }

    async fn inviter(&self, user: &str) -> Value {
        let Ok(rows) = self.database.owned_rows(USER, &[user]).await else {
            return Value::Null;
        };
        let Some(row) = rows.first() else {
            return Value::Null;
        };
        let name = row.try_get::<_, String>("name").ok();
        let email = row.try_get::<_, String>("email").ok();
        match (name, email) {
            (Some(name), Some(email)) => json!({ "name": name, "email": email }),
            _ => Value::Null,
        }
    }

    async fn remove_member_inner(
        &self,
        canvas: &str,
        user: &str,
        target: &str,
        queued_at: Instant,
        headers: &HeaderMap,
    ) -> (Response, bool) {
        let row = match self.load_row(canvas, user).await {
            Ok(Some(row)) => row,
            Ok(None) => {
                return (
                    fail(headers, StatusCode::NOT_FOUND, "not found").await,
                    false,
                );
            }
            Err(error) => return (away(headers, &*error).await, false),
        };
        let role = row.facts.role(Some(user));
        if role_denied(role, Role::View) {
            return (denied(headers, role, Role::View).await, false);
        }
        if row.owner_id.as_deref() != Some(user) && target != user {
            return (
                fail(
                    headers,
                    StatusCode::FORBIDDEN,
                    "only the owner can remove collaborators",
                )
                .await,
                false,
            );
        }
        let params = vec![
            Param::Text(canvas.to_owned()),
            Param::Text(target.to_owned()),
        ];
        let removed = match self
            .database
            .write_owner_steps(
                Some((CANVAS_LOCK, canvas)),
                &[(MEMBER_REMOVE, params)],
                queued_at.into(),
            )
            .await
        {
            Ok(rows) => rows.first().is_some_and(|rows| !rows.is_empty()),
            Err(error) => return (away(headers, &*error).await, !pool_wait(&*error)),
        };
        if !removed {
            return (
                fail(headers, StatusCode::NOT_FOUND, "not a collaborator").await,
                false,
            );
        }
        self.tell(json!({ "kind": "member-removed", "canvasId": canvas, "userId": target }))
            .await;
        (ok(headers).await, true)
    }

    async fn duplicate(&self, source_id: &str, user: &str, headers: &HeaderMap) -> Response {
        let _write = match self.owner.begin_write() {
            Some(guard) => guard,
            None => return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await,
        };
        let row = match self.load_row(source_id, user).await {
            Ok(Some(row)) => row,
            Ok(None) => return fail(headers, StatusCode::NOT_FOUND, "not found").await,
            Err(error) => {
                eprintln!("canvas duplicate failed: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        if !row.facts.durable(Some(user)) {
            return fail(headers, StatusCode::FORBIDDEN, "access denied").await;
        }
        let workspace_id = match self.copy_workspace(row.workspace_id.as_deref(), user).await {
            Ok(workspace) => workspace,
            Err(error) => {
                eprintln!("canvas duplicate failed: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let by = match self.database.owned_rows(USER_NAME, &[user]).await {
            Ok(rows) => rows
                .first()
                .and_then(|row| text(row, "name").ok())
                .unwrap_or_else(|| "Anonymous".to_owned()),
            Err(error) => {
                eprintln!("canvas duplicate failed: {}", reasons(&*error));
                return fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let statements: [(&str, &[&str]); 9] = [
            (COPY_SOURCE, &[source_id]),
            (COPY_FRAMES, &[source_id]),
            (REFERENCES, &[source_id]),
            (COMPONENTS, &[source_id]),
            (GUIDELINES, &[source_id]),
            (SKILLS, &[source_id]),
            (COMPOSITIONS, &[source_id]),
            (TOKENS, &[source_id]),
            (COPY_LIBRARY, &[source_id]),
        ];
        let rows = match self.database.owned_snapshot(&statements).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("canvas duplicate failed: {}", reasons(&*error));
                return fail(
                    headers,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "could not duplicate canvas",
                )
                .await;
            }
        };
        let source = match parse_copy_source(&rows) {
            Ok(Some(source)) => source,
            Ok(None) => return fail(headers, StatusCode::NOT_FOUND, "not found").await,
            Err(error) => {
                eprintln!("canvas duplicate failed: {}", reasons(&*error));
                return fail(
                    headers,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "could not duplicate canvas",
                )
                .await;
            }
        };
        let now = now_ms();
        let mut copy = match build_copy(
            &source,
            user,
            &by,
            workspace_id.clone(),
            self.billing_enabled,
            now,
            false,
        ) {
            Ok(copy) => copy,
            Err(error) => {
                eprintln!("canvas duplicate failed: {error}");
                return fail(
                    headers,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "could not duplicate canvas",
                )
                .await;
            }
        };
        let written = match workspace_id.as_deref() {
            Some(workspace) => {
                self.database
                    .write_owned_locks(&[(WORKSPACE_LOCK, workspace)], &copy.steps)
                    .await
            }
            None => self.database.write_owned_steps(&copy.steps).await,
        };
        let rows = match written {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("canvas duplicate failed: {}", reasons(&*error));
                return fail(
                    headers,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "could not duplicate canvas",
                )
                .await;
            }
        };
        let attached = rows
            .first()
            .and_then(|rows| rows.first())
            .and_then(|row| row.try_get::<_, Option<String>>("workspace_id").ok())
            .flatten()
            .filter(|workspace| !workspace.is_empty());
        if let JsValue::Object(fields) = &mut copy.canvas {
            fields.retain(|(key, _)| key != "workspaceId");
            if let Some(workspace) = attached {
                fields.push(("workspaceId".to_owned(), JsValue::from(workspace)));
            }
        }
        self.tell_upsert(&copy.canvas, Some(source_id)).await;
        say_json(headers, StatusCode::OK, &copy.canvas, false).await
    }

    /// `POST /internal/canvas-owner/purge-user/:user`: the Rust-owned rows an
    /// account deletion has to empty, idempotently. The private canvases are
    /// the user's own, outside any workspace that still lives, with no other
    /// member; their memberships everywhere else go too.
    pub(crate) async fn purge_user(&self, user: &str, body: &[u8]) -> Response {
        let _write = match self.owner.begin_write() {
            Some(guard) => guard,
            None => return internal_away(),
        };
        let value: Value = if body.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(body).unwrap_or(Value::Null)
        };
        let doomed: Vec<String> = value
            .get("doomedWorkspaces")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        if !doomed.is_empty() {
            let joined = doomed.join(",");
            if let Err(error) = self
                .database
                .write_owned_steps(&[(DETACH_WORKSPACES, vec![Param::Text(joined)])])
                .await
            {
                eprintln!("account canvas purge failed: {}", reasons(&*error));
                return internal_away();
            }
        }
        let private = match self.database.owned_rows(PURGE_PRIVATE, &[user]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("account canvas purge failed: {}", reasons(&*error));
                return internal_away();
            }
        };
        let member_of = match self.database.owned_rows(MEMBER_OF, &[user]).await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("account canvas purge failed: {}", reasons(&*error));
                return internal_away();
            }
        };
        if let Err(error) = self
            .database
            .write_owned_steps(&[(PURGE_MEMBERS, vec![Param::Text(user.to_owned())])])
            .await
        {
            eprintln!("account canvas purge failed: {}", reasons(&*error));
            return internal_away();
        }
        let mut failed = false;
        let mut deleted: HashSet<String> = HashSet::new();
        for row in &private {
            let Ok(canvas) = text(row, "id") else {
                failed = true;
                continue;
            };
            deleted.insert(canvas.clone());
            let life = self.clone();
            let name = canvas.clone();
            let leaving = user.to_owned();
            let response = self
                .owner
                .exclusive(&canvas, move |queued_at| {
                    Box::pin(async move {
                        match life
                            .database
                            .owned_rows(PURGE_PRIVATE, &[leaving.as_str()])
                            .await
                        {
                            Ok(rows)
                                if !rows
                                    .iter()
                                    .any(|row| text(row, "id").is_ok_and(|id| id == name)) =>
                            {
                                return (internal_done(), true);
                            }
                            Ok(_) => {}
                            Err(_) => return (internal_away(), true),
                        }
                        match delete_rust_rows(&life.database, &name, queued_at).await {
                            Ok(()) => (internal_done(), true),
                            Err(error) => {
                                eprintln!(
                                    "account canvas purge failed for {name}: {}",
                                    reasons(&*error)
                                );
                                (internal_away(), !pool_wait(&*error))
                            }
                        }
                    })
                })
                .await;
            if response.is_none_or(|response| response.status() != StatusCode::OK) {
                failed = true;
            }
        }
        for row in &member_of {
            let Ok(canvas) = text(row, "canvas_id") else {
                continue;
            };
            if deleted.contains(&canvas) {
                continue;
            }
            // A membership went: the cached state holds the old member list.
            let _ = self
                .owner
                .exclusive(&canvas, |_| Box::pin(async { (internal_done(), true) }))
                .await;
        }
        if failed {
            internal_away()
        } else {
            internal_done()
        }
    }
}

struct Duplicate {
    steps: Vec<(&'static str, Vec<Param>)>,
    canvas: JsValue,
}

struct CopyFrame {
    id: String,
    page_id: Option<String>,
    name: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    html: String,
    created_at: i64,
    demo: Option<bool>,
    hidden: Option<bool>,
    locked: Option<bool>,
    z: Option<f64>,
    rotation: Option<f64>,
    lint: Option<String>,
    checks: Option<String>,
}

impl CopyFrame {
    fn stack(&self) -> f64 {
        self.z.unwrap_or(self.created_at as f64)
    }
}

struct CopyReference {
    frame_id: String,
    title: String,
    html: String,
    width: f64,
    height: f64,
}

struct CopyComponent {
    id: String,
    name: String,
    description: String,
    template: String,
    css: String,
    raw_css: String,
    head: String,
    props: String,
    slots: String,
    rev: i32,
    main_frame_id: Option<String>,
    code: Option<String>,
    source: Option<String>,
    history: String,
    created_at: i64,
}

struct CopyGuideline {
    name: String,
    markdown: String,
    title: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
}

struct CopySkill {
    name: String,
    description: String,
    markdown: String,
}

struct CopyComposition {
    page_id: String,
    duration: f64,
    fps: i32,
    width: i32,
    height: i32,
    poster_time: Option<f64>,
    tracks: String,
    direction: Option<String>,
    motion_blur: Option<String>,
    revision: i32,
}

struct CopyToken {
    name: String,
    token_type: String,
    value: String,
    themes: Option<String>,
    description: Option<String>,
    order: f64,
}

struct CopySource {
    id: String,
    name: String,
    pages: Option<String>,
    guides: Option<String>,
    token_themes: Option<String>,
    thumbnail_frame_id: Option<String>,
    frames: Vec<CopyFrame>,
    references: Vec<CopyReference>,
    components: Vec<CopyComponent>,
    guidelines: Vec<CopyGuideline>,
    skills: Vec<CopySkill>,
    compositions: Vec<CopyComposition>,
    tokens: Vec<CopyToken>,
    library: Option<CopyLibrary>,
}

struct CopyLibrary {
    description: String,
    rules_version: i32,
    describe_items: bool,
}

fn parse_copy_source(rows: &[Vec<Row>]) -> Result<Option<CopySource>, Failure> {
    if rows.len() < 9 {
        return Err("canvas copy rows missing".into());
    }
    let Some(canvas) = rows[0].first() else {
        return Ok(None);
    };
    let mut frames = Vec::with_capacity(rows[1].len());
    for row in &rows[1] {
        frames.push(CopyFrame {
            id: text(row, "id")?,
            page_id: opt_text(row, "page_id")?,
            name: text(row, "name")?,
            x: column::<f64>(row, "x")?,
            y: column::<f64>(row, "y")?,
            width: column::<f64>(row, "width")?,
            height: column::<f64>(row, "height")?,
            html: text(row, "html")?,
            created_at: column::<i64>(row, "created_at")?,
            demo: opt_column::<bool>(row, "demo")?,
            hidden: opt_column::<bool>(row, "hidden")?,
            locked: opt_column::<bool>(row, "locked")?,
            z: opt_column::<f64>(row, "z")?,
            rotation: opt_column::<f64>(row, "rotation")?,
            lint: opt_text(row, "lint")?,
            checks: opt_text(row, "checks")?,
        });
    }
    frames.sort_by(compare_stack);
    let mut references = Vec::with_capacity(rows[2].len());
    for row in &rows[2] {
        references.push(CopyReference {
            frame_id: text(row, "frame_id")?,
            title: text(row, "title")?,
            html: text(row, "html")?,
            width: column::<f64>(row, "width")?,
            height: column::<f64>(row, "height")?,
        });
    }
    let mut components = Vec::with_capacity(rows[3].len());
    for row in &rows[3] {
        components.push(CopyComponent {
            id: text(row, "id")?,
            name: text(row, "name")?,
            description: text(row, "description")?,
            template: text(row, "template")?,
            css: text(row, "css")?,
            raw_css: text(row, "raw_css")?,
            head: text(row, "head")?,
            props: text(row, "props")?,
            slots: text(row, "slots")?,
            rev: column::<i32>(row, "rev")?,
            main_frame_id: opt_text(row, "main_frame_id")?,
            code: opt_text(row, "code")?,
            source: opt_text(row, "source")?,
            history: text(row, "history")?,
            created_at: column::<i64>(row, "created_at")?,
        });
    }
    let mut guidelines = Vec::with_capacity(rows[4].len());
    for row in &rows[4] {
        guidelines.push(CopyGuideline {
            name: text(row, "name")?,
            markdown: text(row, "markdown")?,
            title: opt_text(row, "title")?,
            x: opt_column::<f64>(row, "x")?,
            y: opt_column::<f64>(row, "y")?,
        });
    }
    let mut skills = Vec::with_capacity(rows[5].len());
    for row in &rows[5] {
        skills.push(CopySkill {
            name: text(row, "name")?,
            description: text(row, "description")?,
            markdown: text(row, "markdown")?,
        });
    }
    let mut compositions = Vec::with_capacity(rows[6].len());
    for row in &rows[6] {
        compositions.push(CopyComposition {
            page_id: text(row, "page_id")?,
            duration: column::<f64>(row, "duration")?,
            fps: column::<i32>(row, "fps")?,
            width: column::<i32>(row, "width")?,
            height: column::<i32>(row, "height")?,
            poster_time: opt_column::<f64>(row, "poster_time")?,
            tracks: text(row, "tracks")?,
            direction: opt_text(row, "direction")?,
            motion_blur: opt_text(row, "motion_blur")?,
            revision: column::<i32>(row, "revision")?,
        });
    }
    let mut tokens = Vec::with_capacity(rows[7].len());
    for row in &rows[7] {
        tokens.push(CopyToken {
            name: text(row, "name")?,
            token_type: text(row, "type")?,
            value: text(row, "value")?,
            themes: opt_text(row, "themes")?,
            description: opt_text(row, "description")?,
            order: column::<f64>(row, "order")?,
        });
    }
    let library = rows[8]
        .first()
        .map(|row| {
            Ok::<CopyLibrary, Failure>(CopyLibrary {
                description: text(row, "description")?,
                rules_version: column::<i32>(row, "rules_version")?,
                describe_items: column::<bool>(row, "describe_items")?,
            })
        })
        .transpose()?;
    Ok(Some(CopySource {
        id: text(canvas, "id")?,
        name: text(canvas, "name")?,
        pages: opt_text(canvas, "pages")?,
        guides: opt_text(canvas, "guides")?,
        token_themes: opt_text(canvas, "token_themes")?,
        thumbnail_frame_id: opt_text(canvas, "thumbnail_frame_id")?,
        frames,
        references,
        components,
        guidelines,
        skills,
        compositions,
        tokens,
        library,
    }))
}

fn compare_stack(a: &CopyFrame, b: &CopyFrame) -> std::cmp::Ordering {
    let left = a.stack();
    let right = b.stack();
    let delta = left - right;
    if delta.is_nan() || delta == 0.0 {
        a.created_at.cmp(&b.created_at)
    } else if delta < 0.0 {
        std::cmp::Ordering::Less
    } else {
        std::cmp::Ordering::Greater
    }
}

fn json_of(raw: &str) -> JsValue {
    JsValue::from_jsonb(raw).unwrap_or(JsValue::Null)
}

fn parse_listing(value: &Value) -> Result<Listing, &'static str> {
    let category = match value.get("category").and_then(Value::as_str) {
        Some(category) if CATEGORIES.contains(&category) => category.to_owned(),
        _ => return Err("category must be one of the gallery shelves"),
    };
    let description = match value.get("description") {
        None => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(_) => return Err("description must be text"),
    };
    let clean = js_trim(&description).to_owned();
    if js_len(&clean) > MAX_DESCRIPTION {
        return Err("description must be 280 characters or fewer");
    }
    Ok(Listing {
        description: clean,
        category,
    })
}

struct Listing {
    description: String,
    category: String,
}

fn remap_pages(raw: Option<&str>, ids: &HashMap<String, String>) -> JsValue {
    let pages = match raw.map(json_of) {
        Some(JsValue::Array(pages)) if !pages.is_empty() => pages,
        _ => return JsValue::Null,
    };
    let mut out = Vec::with_capacity(pages.len());
    for page in pages {
        let JsValue::Object(fields) = page else {
            out.push(page);
            continue;
        };
        let start = fields
            .iter()
            .find(|(key, _)| key == "startFrameId")
            .and_then(|(_, value)| match value {
                JsValue::String(id) if !id.is_empty() => Some(id.clone()),
                _ => None,
            });
        let mapped = start.as_deref().and_then(|id| ids.get(id)).cloned();
        match mapped {
            Some(mapped) => {
                let mut next: Vec<(String, JsValue)> = fields
                    .into_iter()
                    .filter(|(key, _)| key != "startFrameId")
                    .collect();
                next.push(("startFrameId".to_owned(), JsValue::from(mapped)));
                out.push(JsValue::Object(next));
            }
            None => out.push(JsValue::Object(
                fields
                    .into_iter()
                    .filter(|(key, _)| key != "startFrameId")
                    .collect(),
            )),
        }
    }
    JsValue::Array(out)
}

struct CopyFrameRow {
    id: String,
    canvas_id: String,
    page_id: Option<String>,
    name: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    html: String,
    created_at: i64,
    updated_at: i64,
    updated_by: String,
    demo: Option<bool>,
    hidden: Option<bool>,
    locked: Option<bool>,
    z: f64,
    rotation: Option<f64>,
    lint: Option<String>,
    checks: Option<String>,
}

const FRAME_INSERT_CHUNK: usize = 100;
const ASSET_REF_INSERT_CHUNK: usize = 1000;

fn push_frame_inserts(steps: &mut Vec<(&'static str, Vec<Param>)>, rows: &[CopyFrameRow]) {
    for chunk in rows.chunks(FRAME_INSERT_CHUNK) {
        steps.push((
            COPY_FRAMES_INSERT,
            vec![
                Param::TextArray(chunk.iter().map(|row| row.id.clone()).collect()),
                Param::TextArray(chunk.iter().map(|row| row.canvas_id.clone()).collect()),
                Param::NullableTextArray(chunk.iter().map(|row| row.page_id.clone()).collect()),
                Param::TextArray(chunk.iter().map(|row| row.name.clone()).collect()),
                Param::DoubleArray(chunk.iter().map(|row| row.x).collect()),
                Param::DoubleArray(chunk.iter().map(|row| row.y).collect()),
                Param::DoubleArray(chunk.iter().map(|row| row.width).collect()),
                Param::DoubleArray(chunk.iter().map(|row| row.height).collect()),
                Param::TextArray(chunk.iter().map(|row| row.html.clone()).collect()),
                Param::BigintArray(chunk.iter().map(|row| row.created_at).collect()),
                Param::BigintArray(chunk.iter().map(|row| row.updated_at).collect()),
                Param::TextArray(chunk.iter().map(|row| row.updated_by.clone()).collect()),
                Param::NullableBoolArray(chunk.iter().map(|row| row.demo).collect()),
                Param::NullableBoolArray(chunk.iter().map(|row| row.hidden).collect()),
                Param::NullableBoolArray(chunk.iter().map(|row| row.locked).collect()),
                Param::DoubleArray(chunk.iter().map(|row| row.z).collect()),
                Param::NullableDoubleArray(chunk.iter().map(|row| row.rotation).collect()),
                Param::NullableTextArray(chunk.iter().map(|row| row.lint.clone()).collect()),
                Param::NullableTextArray(chunk.iter().map(|row| row.checks.clone()).collect()),
            ],
        ));
    }
}

fn push_asset_ref_inserts(steps: &mut Vec<(&'static str, Vec<Param>)>, refs: &[(String, String)]) {
    for chunk in refs.chunks(ASSET_REF_INSERT_CHUNK) {
        steps.push((
            COPY_ASSET_REFS_INSERT,
            vec![
                Param::TextArray(chunk.iter().map(|(asset, _)| asset.clone()).collect()),
                Param::TextArray(chunk.iter().map(|(_, frame)| frame.clone()).collect()),
            ],
        ));
    }
}

/// `drop_demo` leaves product-made onboarding frames behind, as a gallery
/// copy does; the lifecycle route copies every frame.
fn build_copy(
    source: &CopySource,
    owner: &str,
    by: &str,
    workspace_id: Option<String>,
    billing_enabled: bool,
    now: i64,
    drop_demo: bool,
) -> Result<Duplicate, Failure> {
    let canvas_id = random_id::<10>()?;
    let frames: Vec<&CopyFrame> = source
        .frames
        .iter()
        .filter(|frame| !drop_demo || frame.demo != Some(true))
        .collect();
    let mut frame_ids: HashMap<String, String> = HashMap::new();
    for frame in &frames {
        frame_ids.insert(frame.id.clone(), random_id::<10>()?);
    }
    let pages = match remap_pages(source.pages.as_deref(), &frame_ids) {
        JsValue::Null => default_pages(&source.id),
        pages => pages,
    };
    let guides = source
        .guides
        .as_deref()
        .map(json_of)
        .filter(JsValue::has_length);
    let token_themes = source
        .token_themes
        .as_deref()
        .map(json_of)
        .filter(JsValue::has_length);
    let thumbnail = source
        .thumbnail_frame_id
        .as_deref()
        .and_then(|id| frame_ids.get(id))
        .cloned();

    let mut steps: Vec<(&'static str, Vec<Param>)> = Vec::new();
    steps.push((
        COPY_CANVAS,
        vec![
            Param::Text(canvas_id.clone()),
            Param::Text(format!("{} copy", source.name)),
            Param::Text(pages.to_json()),
            Param::NullableText(guides.as_ref().map(JsValue::to_json)),
            Param::NullableText(token_themes.as_ref().map(JsValue::to_json)),
            Param::Text(owner.to_owned()),
            Param::NullableText(workspace_id.clone()),
            Param::NullableText(thumbnail.clone()),
            Param::Bigint(now),
            Param::Bigint(now),
            Param::Bool(billing_enabled),
        ],
    ));

    let mut frame_values = Vec::with_capacity(frames.len());
    let mut frame_json = Vec::with_capacity(frames.len());
    let mut insert_rows = Vec::with_capacity(frames.len());
    for frame in &frames {
        let new_id = frame_ids.get(&frame.id).cloned().unwrap_or_default();
        let html = remap_frame_targets(&frame.html, &frame_ids);
        let z = frame.stack();
        insert_rows.push(CopyFrameRow {
            id: new_id.clone(),
            canvas_id: canvas_id.clone(),
            page_id: frame.page_id.clone(),
            name: frame.name.clone(),
            x: frame.x,
            y: frame.y,
            width: frame.width,
            height: frame.height,
            html: html.clone(),
            created_at: now,
            updated_at: now,
            updated_by: by.to_owned(),
            demo: frame.demo,
            hidden: frame.hidden,
            locked: frame.locked,
            z,
            rotation: frame.rotation,
            lint: frame.lint.clone(),
            checks: frame.checks.clone(),
        });
        let mut fields = vec![
            ("id", JsValue::from(new_id.clone())),
            ("canvasId", JsValue::from(canvas_id.clone())),
        ];
        if let Some(page_id) = &frame.page_id {
            fields.push(("pageId", JsValue::from(page_id.clone())));
        }
        fields.push(("name", JsValue::from(frame.name.clone())));
        fields.push(("x", JsValue::from(frame.x)));
        fields.push(("y", JsValue::from(frame.y)));
        fields.push(("width", JsValue::from(frame.width)));
        fields.push(("height", JsValue::from(frame.height)));
        fields.push(("createdAt", JsValue::from(now)));
        fields.push(("updatedAt", JsValue::from(now)));
        fields.push(("updatedBy", JsValue::from(by.to_owned())));
        if let Some(demo) = frame.demo {
            fields.push(("demo", JsValue::Bool(demo)));
        }
        if let Some(hidden) = frame.hidden {
            fields.push(("hidden", JsValue::Bool(hidden)));
        }
        if let Some(locked) = frame.locked {
            fields.push(("locked", JsValue::Bool(locked)));
        }
        fields.push(("z", JsValue::from(z)));
        if let Some(rotation) = frame.rotation {
            fields.push(("rotation", JsValue::from(rotation)));
        }
        fields.push(("approval", JsValue::Null));
        if let Some(lint) = &frame.lint {
            let value = json_of(lint);
            if value != JsValue::Null {
                fields.push(("lint", value));
            }
        }
        if let Some(checks) = &frame.checks {
            let value = json_of(checks);
            if value != JsValue::Null {
                fields.push(("checks", value));
            }
        }
        fields.push(("html", JsValue::from(html.clone())));
        frame_json.push(JsValue::object(fields));
        frame_values.push((new_id, html));
    }
    push_frame_inserts(&mut steps, &insert_rows);

    let mut guideline_json = Vec::with_capacity(source.guidelines.len());
    for guideline in &source.guidelines {
        steps.push((
            COPY_GUIDELINE,
            vec![
                Param::Text(canvas_id.clone()),
                Param::Text(guideline.name.clone()),
                Param::Text(guideline.markdown.clone()),
                Param::NullableText(guideline.title.clone()),
                Param::Bigint(now),
                Param::Text(by.to_owned()),
                Param::NullableDouble(guideline.x),
                Param::NullableDouble(guideline.y),
            ],
        ));
        let mut fields = vec![
            ("name", JsValue::from(guideline.name.clone())),
            ("markdown", JsValue::from(guideline.markdown.clone())),
        ];
        if let Some(title) = &guideline.title {
            fields.push(("title", JsValue::from(title.clone())));
        }
        fields.push(("updatedAt", JsValue::from(now)));
        fields.push(("updatedBy", JsValue::from(by.to_owned())));
        if let Some(x) = guideline.x {
            fields.push(("x", JsValue::from(x)));
        }
        if let Some(y) = guideline.y {
            fields.push(("y", JsValue::from(y)));
        }
        guideline_json.push(JsValue::object(fields));
    }

    let mut skill_json = Vec::with_capacity(source.skills.len());
    for skill in &source.skills {
        steps.push((
            COPY_SKILL,
            vec![
                Param::Text(canvas_id.clone()),
                Param::Text(skill.name.clone()),
                Param::Text(skill.description.clone()),
                Param::Text(skill.markdown.clone()),
                Param::Bigint(now),
                Param::Text(by.to_owned()),
            ],
        ));
        skill_json.push(JsValue::object(vec![
            ("name", JsValue::from(skill.name.clone())),
            ("description", JsValue::from(skill.description.clone())),
            ("markdown", JsValue::from(skill.markdown.clone())),
            ("updatedAt", JsValue::from(now)),
            ("updatedBy", JsValue::from(by.to_owned())),
        ]));
    }

    let mut composition_json = Vec::with_capacity(source.compositions.len());
    for composition in &source.compositions {
        let new_id = random_id::<10>()?;
        let tracks_value = remap_composition_refs(&json_of(&composition.tracks), &frame_ids);
        let tracks = tracks_value.to_json();
        steps.push((
            COPY_COMPOSITION,
            vec![
                Param::Text(new_id.clone()),
                Param::Text(canvas_id.clone()),
                Param::Text(composition.page_id.clone()),
                Param::Double(composition.duration),
                Param::Integer(composition.fps),
                Param::Integer(composition.width),
                Param::Integer(composition.height),
                Param::NullableDouble(composition.poster_time),
                Param::Text(tracks),
                Param::NullableText(composition.direction.clone()),
                Param::NullableText(composition.motion_blur.clone()),
                Param::Integer(composition.revision),
                Param::Bigint(now),
                Param::Bigint(now),
                Param::Text(by.to_owned()),
            ],
        ));
        let mut fields = vec![
            ("id", JsValue::from(new_id)),
            ("canvasId", JsValue::from(canvas_id.clone())),
            ("pageId", JsValue::from(composition.page_id.clone())),
            ("duration", JsValue::from(composition.duration)),
            ("fps", JsValue::from(composition.fps)),
            ("width", JsValue::from(composition.width)),
            ("height", JsValue::from(composition.height)),
        ];
        if let Some(poster) = composition.poster_time {
            fields.push(("posterTime", JsValue::from(poster)));
        }
        fields.push(("tracks", tracks_value));
        if let Some(direction) = &composition.direction {
            let value = json_of(direction);
            if value != JsValue::Null {
                fields.push(("direction", value));
            }
        }
        if let Some(motion_blur) = &composition.motion_blur {
            let value = json_of(motion_blur);
            if value != JsValue::Null {
                fields.push(("motionBlur", value));
            }
        }
        fields.push(("revision", JsValue::from(composition.revision)));
        fields.push(("createdAt", JsValue::from(now)));
        fields.push(("updatedAt", JsValue::from(now)));
        fields.push(("updatedBy", JsValue::from(by.to_owned())));
        composition_json.push(JsValue::object(fields));
    }

    let mut component_json = Vec::with_capacity(source.components.len());
    for component in &source.components {
        let main_frame_id = component
            .main_frame_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .and_then(|id| frame_ids.get(id))
            .cloned();
        steps.push((
            COPY_COMPONENT,
            vec![
                Param::Text(canvas_id.clone()),
                Param::Text(component.id.clone()),
                Param::Text(component.name.clone()),
                Param::Text(component.description.clone()),
                Param::Text(component.template.clone()),
                Param::Text(component.css.clone()),
                Param::Text(component.raw_css.clone()),
                Param::Text(component.head.clone()),
                Param::Text(component.props.clone()),
                Param::Text(component.slots.clone()),
                Param::Integer(component.rev),
                Param::NullableText(main_frame_id.clone()),
                Param::NullableText(component.code.clone()),
                Param::NullableText(component.source.clone()),
                Param::Text(component.history.clone()),
                Param::Bigint(component.created_at),
                Param::Bigint(now),
                Param::Text(by.to_owned()),
            ],
        ));
        let mut fields = vec![
            ("id", JsValue::from(component.id.clone())),
            ("name", JsValue::from(component.name.clone())),
            ("description", JsValue::from(component.description.clone())),
            ("template", JsValue::from(component.template.clone())),
            ("css", JsValue::from(component.css.clone())),
            ("rawCss", JsValue::from(component.raw_css.clone())),
            ("head", json_of(&component.head)),
            ("props", json_of(&component.props)),
            ("slots", json_of(&component.slots)),
            ("rev", JsValue::from(component.rev)),
            (
                "mainFrameId",
                match &main_frame_id {
                    Some(id) => JsValue::from(id.clone()),
                    None => JsValue::Null,
                },
            ),
            ("history", json_of(&component.history)),
            ("createdAt", JsValue::from(component.created_at)),
            ("updatedAt", JsValue::from(now)),
            ("updatedBy", JsValue::from(by.to_owned())),
        ];
        if let Some(code) = &component.code {
            let value = json_of(code);
            if value.truthy() {
                fields.push(("code", value));
            }
        }
        if let Some(source) = &component.source {
            let value = json_of(source);
            if value.truthy() {
                fields.push(("source", value));
            }
        }
        component_json.push(JsValue::object(fields));
    }

    let mut token_json = Vec::with_capacity(source.tokens.len());
    for token in &source.tokens {
        steps.push((
            COPY_TOKEN,
            vec![
                Param::Text(canvas_id.clone()),
                Param::Text(token.name.clone()),
                Param::Text(token.token_type.clone()),
                Param::Text(token.value.clone()),
                Param::NullableText(token.themes.clone()),
                Param::NullableText(token.description.clone()),
                Param::Double(token.order),
                Param::Bigint(now),
                Param::Text(by.to_owned()),
            ],
        ));
        let mut fields = vec![
            ("name", JsValue::from(token.name.clone())),
            ("type", JsValue::from(token.token_type.clone())),
            ("value", JsValue::from(token.value.clone())),
        ];
        if let Some(themes) = &token.themes {
            let value = json_of(themes);
            if value.has_keys() {
                fields.push(("themes", value));
            }
        }
        if let Some(description) = &token.description {
            fields.push(("description", JsValue::from(description.clone())));
        }
        fields.push(("order", JsValue::from(token.order)));
        fields.push(("updatedAt", JsValue::from(now)));
        fields.push(("updatedBy", JsValue::from(by.to_owned())));
        token_json.push(JsValue::object(fields));
    }

    let mut reference_json = Vec::with_capacity(source.references.len());
    for reference in &source.references {
        let id = random_id::<10>()?;
        let frame_id = frame_ids
            .get(&reference.frame_id)
            .cloned()
            .unwrap_or_else(|| reference.frame_id.clone());
        steps.push((
            COPY_REFERENCE,
            vec![
                Param::Text(id.clone()),
                Param::Text(canvas_id.clone()),
                Param::Text(frame_id.clone()),
                Param::Text(reference.title.clone()),
                Param::Text(reference.html.clone()),
                Param::Double(reference.width),
                Param::Double(reference.height),
                Param::Text(by.to_owned()),
                Param::Bigint(now),
            ],
        ));
        reference_json.push(JsValue::object(vec![
            ("id", JsValue::from(id)),
            ("frameId", JsValue::from(frame_id)),
            ("title", JsValue::from(reference.title.clone())),
            ("html", JsValue::from(reference.html.clone())),
            ("width", JsValue::from(reference.width)),
            ("height", JsValue::from(reference.height)),
            ("pinnedBy", JsValue::from(by.to_owned())),
            ("pinnedAt", JsValue::from(now)),
        ]));
    }

    let mut asset_refs = Vec::new();
    for (frame_id, html) in &frame_values {
        for asset in extract_asset_ids(html) {
            asset_refs.push((asset, frame_id.clone()));
        }
    }
    push_asset_ref_inserts(&mut steps, &asset_refs);

    let mut fields: Vec<(&str, JsValue)> = vec![
        ("id", JsValue::from(canvas_id.clone())),
        ("name", JsValue::from(format!("{} copy", source.name))),
        ("ownerId", JsValue::from(owner.to_owned())),
        ("createdAt", JsValue::from(now)),
        ("updatedAt", JsValue::from(now)),
        ("frames", JsValue::Array(frame_json)),
        ("pages", pages),
    ];
    if let Some(guides) = guides {
        fields.push(("guides", guides));
    }
    if let Some(workspace) = workspace_id {
        fields.push(("workspaceId", JsValue::from(workspace)));
    }
    if let Some(thumbnail) = thumbnail {
        fields.push(("thumbnailFrameId", JsValue::from(thumbnail)));
    }
    if !guideline_json.is_empty() {
        fields.push(("guidelines", JsValue::Array(guideline_json)));
    }
    if !skill_json.is_empty() {
        fields.push(("skills", JsValue::Array(skill_json)));
    }
    if !component_json.is_empty() {
        fields.push(("components", JsValue::Array(component_json)));
    }
    if !token_json.is_empty() {
        fields.push(("tokens", JsValue::Array(token_json)));
    }
    if let Some(themes) = token_themes {
        fields.push(("tokenThemes", themes));
    }
    if !reference_json.is_empty() {
        fields.push(("references", JsValue::Array(reference_json)));
    }
    if !composition_json.is_empty() {
        fields.push(("compositions", JsValue::Array(composition_json)));
    }
    if let Some(library) = &source.library {
        fields.push((
            "library",
            JsValue::object(vec![
                ("description", JsValue::from(library.description.clone())),
                ("visibility", JsValue::from("private")),
                ("items", JsValue::from(0)),
                ("variants", JsValue::from(0)),
                ("index", JsValue::Null),
                ("rulesVersion", JsValue::from(library.rules_version)),
                ("describeItems", JsValue::Bool(library.describe_items)),
            ]),
        ));
    }
    Ok(Duplicate {
        steps,
        canvas: JsValue::object(fields),
    })
}

/// `remapCompositionRefs`: frame ids inside tracks and clip sources follow
/// the copies.
fn remap_composition_refs(tracks: &JsValue, ids: &HashMap<String, String>) -> JsValue {
    let remap = |id: &str| ids.get(id).cloned().unwrap_or_else(|| id.to_owned());
    let JsValue::Array(tracks) = tracks else {
        return tracks.clone();
    };
    let mut out = Vec::with_capacity(tracks.len());
    for track in tracks {
        let JsValue::Object(fields) = track else {
            out.push(track.clone());
            continue;
        };
        let mut next = Vec::with_capacity(fields.len());
        for (key, value) in fields {
            let value = match key.as_str() {
                "frameId" => match value {
                    JsValue::String(id) if !id.is_empty() => JsValue::String(remap(id)),
                    other => other.clone(),
                },
                "clips" => match value {
                    JsValue::Array(clips) => {
                        JsValue::Array(clips.iter().map(|clip| remap_clip(clip, &remap)).collect())
                    }
                    other => other.clone(),
                },
                _ => value.clone(),
            };
            next.push((key.clone(), value));
        }
        out.push(JsValue::Object(next));
    }
    JsValue::Array(out)
}

fn remap_clip(clip: &JsValue, remap: &impl Fn(&str) -> String) -> JsValue {
    let JsValue::Object(fields) = clip else {
        return clip.clone();
    };
    let mut next = Vec::with_capacity(fields.len());
    for (key, value) in fields {
        let value = match (key.as_str(), value) {
            ("source", JsValue::Object(source)) => {
                let is_frame = source.iter().any(|(key, value)| {
                    key == "type" && matches!(value, JsValue::String(kind) if kind == "frame")
                });
                if !is_frame {
                    value.clone()
                } else {
                    let mut source = source.clone();
                    for (key, value) in &mut source {
                        if key == "frameId"
                            && let JsValue::String(id) = value
                            && !id.is_empty()
                        {
                            *value = JsValue::String(remap(id));
                        }
                    }
                    JsValue::Object(source)
                }
            }
            _ => value.clone(),
        };
        next.push((key.clone(), value));
    }
    JsValue::Object(next)
}

/// `remapFrameTargets`: `navigate:<frameId>` and `overlay:<frameId>` inside
/// `data-doop-action` and `data-doop-interactions` follow the copied frames.
fn remap_frame_targets(html: &str, ids: &HashMap<String, String>) -> String {
    let bytes = html.as_bytes();
    let mut out = String::with_capacity(html.len());
    let mut last = 0;
    let mut i = 0;
    while i < bytes.len() {
        if !html.is_char_boundary(i) || !is_js_space(html[i..].chars().next().unwrap_or(' ')) {
            i += 1;
            continue;
        }
        let Some((name_end, _)) = attribute_at(html, i) else {
            i += 1;
            continue;
        };
        let Some((value_start, value_end)) = attribute_value(html, name_end) else {
            i += 1;
            continue;
        };
        out.push_str(&html[last..value_start]);
        out.push_str(&remap_action_value(&html[value_start..value_end], ids));
        last = value_end;
        i = value_end;
    }
    out.push_str(&html[last..]);
    out
}

/// The index just past a `data-doop-action` or `data-doop-interactions`
/// name starting at `at`, and whether it is the interactions one.
fn attribute_at(html: &str, at: usize) -> Option<(usize, bool)> {
    let ws = html[at..].chars().next()?;
    let mut index = at + ws.len_utf8();
    let rest = &html[index..];
    for (name, interactions) in [
        ("data-doop-interactions", true),
        ("data-doop-action", false),
    ] {
        if rest.len() >= name.len()
            && rest.as_bytes()[..name.len()].eq_ignore_ascii_case(name.as_bytes())
        {
            index += name.len();
            let after = &html[index..];
            let trimmed = after.trim_start_matches(is_js_space);
            let before_eq = after.len() - trimmed.len();
            let after_eq = trimmed.strip_prefix('=')?;
            let value = after_eq.trim_start_matches(is_js_space);
            let after_ws = after_eq.len() - value.len();
            index += before_eq + 1 + after_ws;
            return Some((index, interactions));
        }
    }
    None
}

/// The value's byte range in `html`, starting right after the `=`.
fn attribute_value(html: &str, at: usize) -> Option<(usize, usize)> {
    let rest = &html[at..];
    let first = rest.chars().next()?;
    if first == '"' || first == '\'' {
        let start = at + 1;
        let end = html[start..].find(first)? + start;
        return Some((start, end));
    }
    let mut end = at;
    for (offset, ch) in rest.char_indices() {
        if is_js_space(ch) || matches!(ch, '"' | '\'' | '=' | '<' | '>' | '`') {
            break;
        }
        end = at + offset + ch.len_utf8();
    }
    (end > at).then_some((at, end))
}

fn remap_action_value(value: &str, ids: &HashMap<String, String>) -> String {
    let bytes = value.as_bytes();
    let mut out = String::with_capacity(value.len());
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        let boundary = i == 0 || !is_word(bytes[i - 1]);
        let kind = if boundary && bytes[i..].starts_with(b"navigate:") {
            Some((9, "navigate"))
        } else if boundary && bytes[i..].starts_with(b"overlay:") {
            Some((8, "overlay"))
        } else {
            None
        };
        let Some((colon, kind)) = kind else {
            i += 1;
            continue;
        };
        let target_start = i + colon;
        let mut target_end = target_start;
        while target_end < bytes.len() && (is_word(bytes[target_end]) || bytes[target_end] == b'-')
        {
            target_end += 1;
        }
        let len = target_end - target_start;
        if (1..=64).contains(&len) {
            let target = &value[target_start..target_end];
            if let Some(mapped) = ids.get(target) {
                out.push_str(&value[copied..i]);
                out.push_str(kind);
                out.push(':');
                out.push_str(mapped);
                copied = target_end;
            }
        }
        i = target_end.max(i + 1);
    }
    out.push_str(&value[copied..]);
    out
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// `extractAssetIds`: `/a/<id>.<ext>` filenames in frame HTML.
fn extract_asset_ids(html: &str) -> Vec<String> {
    let bytes = html.as_bytes();
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    let mut i = 0;
    while i + 3 <= bytes.len() {
        if &bytes[i..i + 3] != b"/a/" {
            i += 1;
            continue;
        }
        let start = i + 3;
        let mut end = start;
        while end < bytes.len() && (is_word(bytes[end]) || bytes[end] == b'-') {
            end += 1;
        }
        let mut matched = false;
        if end > start && end < bytes.len() && bytes[end] == b'.' {
            let mut ext = end + 1;
            while ext < bytes.len()
                && (bytes[ext].is_ascii_lowercase() || bytes[ext].is_ascii_digit())
            {
                ext += 1;
            }
            if ext > end + 1 {
                let id = html[start..end].to_owned();
                if seen.insert(id.clone()) {
                    ids.push(id);
                }
                i = ext;
                matched = true;
            }
        }
        if !matched {
            i += 1;
        }
    }
    ids
}

fn default_pages(canvas_id: &str) -> JsValue {
    JsValue::Array(vec![JsValue::object(vec![
        ("id", JsValue::from(format!("{canvas_id}:page1"))),
        ("name", JsValue::from("Page 1")),
    ])])
}

async fn delete_rust_rows(
    database: &Database,
    canvas: &str,
    queued_at: Instant,
) -> Result<(), Failure> {
    let id = vec![Param::Text(canvas.to_owned())];
    let steps = [
        (DELETE_ASSET_REFS, id.clone()),
        (DELETE_ACTIVITY, id.clone()),
        (DELETE_DECISIONS, id.clone()),
        (DELETE_FRAMES, id.clone()),
        (DELETE_FRAME_VERSIONS, id.clone()),
        (DELETE_COMMENTS, id.clone()),
        (DELETE_TASKS, id.clone()),
        (DELETE_AUTOMATION_RUNS, id.clone()),
        (DELETE_FEEDBACK, id.clone()),
        (DELETE_REVIEWS, id.clone()),
        (DELETE_GUIDELINES, id.clone()),
        (DELETE_GUIDELINE_VERSIONS, id.clone()),
        (DELETE_DESIGN_TOKENS, id.clone()),
        (DELETE_COMPONENTS, id.clone()),
        (DELETE_SCENE_MEDIA, id.clone()),
        (DELETE_CANVAS_SKILLS, id.clone()),
        (DELETE_MEMORY_REFERENCES, id.clone()),
        (DELETE_COMPOSITION_VERSIONS, id.clone()),
        (DELETE_COMPOSITIONS, id.clone()),
        (DELETE_RENDER_JOBS, id.clone()),
        (DELETE_CANVAS_MEMBERS, id.clone()),
        (DELETE_CANVAS, id),
    ];
    database
        .write_owner_steps(Some((CANVAS_LOCK, canvas)), &steps, queued_at.into())
        .await?;
    Ok(())
}

async fn actor_json(
    database: &Database,
    user: &str,
    client_id: Option<String>,
) -> Result<Value, Failure> {
    let name = database
        .owned_rows(USER_NAME, &[user])
        .await?
        .first()
        .map(|row| text(row, "name"))
        .transpose()?
        .unwrap_or_default();
    let mut actor = serde_json::Map::new();
    actor.insert("name".to_owned(), Value::String(name));
    if let Some(client_id) = client_id {
        actor.insert("clientId".to_owned(), Value::String(client_id));
    }
    Ok(Value::Object(actor))
}

fn client_id(value: &Value) -> Option<String> {
    let raw = value.get("actor")?.get("clientId")?.as_str()?;
    let units: Vec<u16> = raw.encode_utf16().take(MAX_CLIENT_ID).collect();
    Some(String::from_utf16_lossy(&units))
}

fn role_denied(role: Option<Role>, need: Role) -> bool {
    match role {
        Some(role) => !role.allows(need),
        None => true,
    }
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// JavaScript's `string.length`, in UTF-16 code units.
fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `String(value)` for the JSON values a request body can hold.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(value) => value.to_string(),
        Value::Number(number) => JsValue::Number(number.as_f64().unwrap_or(f64::NAN)).to_json(),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

pub(crate) fn avatar_url(image: Option<&str>) -> Option<String> {
    let image = image?;
    let name = image.strip_prefix("/a/")?;
    let (stem, ext) = name.rsplit_once('.')?;
    let plain = !stem.is_empty()
        && stem
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    (plain && ["png", "jpg", "webp", "gif"].contains(&ext)).then(|| image.to_owned())
}

async fn say_json(
    headers: &HeaderMap,
    status: StatusCode,
    value: &JsValue,
    read: bool,
) -> Response {
    match Json::from_text(value.to_json()) {
        Ok(json) if read => json.answer_status(headers, status).await,
        Ok(json) => json.changed_status(headers, status).await,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn ok(headers: &HeaderMap) -> Response {
    let value = JsValue::object(vec![("ok", JsValue::Bool(true))]);
    say_json(headers, StatusCode::OK, &value, false).await
}

async fn denied(headers: &HeaderMap, role: Option<Role>, need: Role) -> Response {
    let message = match (role, need) {
        (None, _) => "this canvas is private — ask the owner for access",
        (Some(_), Role::View) => "this canvas is private — ask the owner for access",
        (Some(_), Role::Comment) => {
            "you can view this canvas but not comment — ask the owner for access"
        }
        (Some(_), Role::Edit) => {
            "you can view this canvas but not edit it — ask the owner for edit access"
        }
    };
    let mut fields = vec![("error", JsValue::from(message))];
    if let Some(role) = role {
        fields.push(("role", JsValue::from(role.as_str())));
    }
    say_json(
        headers,
        StatusCode::FORBIDDEN,
        &JsValue::object(fields),
        false,
    )
    .await
}

async fn away(headers: &HeaderMap, error: &(dyn Error + Send + Sync + 'static)) -> Response {
    eprintln!("canvas lifecycle failed: {}", reasons(error));
    fail(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await
}

#[derive(Serialize)]
struct InternalDone {
    ok: bool,
}

#[derive(Serialize)]
struct InternalError {
    error: &'static str,
}

fn internal_done() -> Response {
    (StatusCode::OK, axum::Json(InternalDone { ok: true })).into_response()
}

fn internal_away() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        axum::Json(InternalError { error: AWAY }),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_routes_this_module_owns_are_recognised() {
        let asked = |method: Method, uri: &'static str| asked(&method, &Uri::from_static(uri));
        assert_eq!(asked(Method::GET, "/api/canvases"), Some(Asked::List));
        assert_eq!(asked(Method::POST, "/api/canvases/"), Some(Asked::Create));
        assert_eq!(
            asked(Method::POST, "/api/canvases/c1/duplicate"),
            Some(Asked::Duplicate("c1".into()))
        );
        assert_eq!(
            asked(Method::PATCH, "/api/canvases/c1"),
            Some(Asked::Patch("c1".into()))
        );
        assert_eq!(
            asked(Method::DELETE, "/api/canvases/c1/members/u1"),
            Some(Asked::RemoveMember("c1".into(), "u1".into()))
        );
        assert_eq!(asked(Method::GET, "/api/canvases/c1"), None);
        assert_eq!(asked(Method::GET, "/api/canvases/c1/pages"), None);
        assert_eq!(asked(Method::PUT, "/api/canvases"), None);
    }

    #[test]
    fn duplicate_remaps_prototype_targets_like_node() {
        let mut ids = HashMap::new();
        ids.insert("a".to_owned(), "x".to_owned());
        ids.insert("b-1".to_owned(), "y".to_owned());
        let html = r#"<div data-doop-action="navigate:a" data-doop-interactions='overlay:b-1, navigate:c'></div>"#;
        assert_eq!(
            remap_frame_targets(html, &ids),
            r#"<div data-doop-action="navigate:x" data-doop-interactions='overlay:y, navigate:c'></div>"#
        );
        assert_eq!(
            remap_frame_targets("<p data-doop-action=navigate:a></p>", &ids),
            "<p data-doop-action=navigate:x></p>"
        );
        assert_eq!(
            remap_frame_targets("<p data-doop-action=\"cnavigate:a\"></p>", &ids),
            "<p data-doop-action=\"cnavigate:a\"></p>"
        );
        let accented = r#"<p>Café — déjà vu</p><div data-doop-action="é navigate:a" data-doop-interactions='overlay:b-1, créé'></div>"#;
        assert_eq!(
            remap_frame_targets(accented, &ids),
            r#"<p>Café — déjà vu</p><div data-doop-action="é navigate:x" data-doop-interactions='overlay:y, créé'></div>"#
        );
    }

    #[test]
    fn duplicate_drops_a_start_frame_that_was_not_copied() {
        let mut ids = HashMap::new();
        ids.insert("kept".to_owned(), "copy".to_owned());
        let pages = remap_pages(
            Some(
                r#"[{"id":"p","name":"Home","startFrameId":"gone"},{"id":"q","name":"About","startFrameId":"kept"}]"#,
            ),
            &ids,
        );
        let parsed: Value = serde_json::from_str(&pages.to_json()).expect("pages json");
        let pages = parsed.as_array().expect("pages");
        assert!(pages[0].get("startFrameId").is_none());
        assert_eq!(
            pages[1].get("startFrameId").and_then(Value::as_str),
            Some("copy")
        );
    }

    #[test]
    fn asset_ids_are_found_in_frame_html() {
        assert_eq!(
            extract_asset_ids(
                "<img src='/a/one.png'><img src=\"/a/two-1.webp\"><img src='/a/one.png'>"
            ),
            vec!["one".to_owned(), "two-1".to_owned()]
        );
        assert!(extract_asset_ids("/a/.png /a/x.PNG").is_empty());
    }

    #[test]
    fn composition_refs_follow_frame_copies() {
        let mut ids = HashMap::new();
        ids.insert("f1".to_owned(), "n1".to_owned());
        let tracks = JsValue::from_jsonb(
            r#"[{"id":"t","frameId":"f1","clips":[{"source":{"type":"frame","frameId":"f1"}},{"source":{"type":"asset","assetId":"a"}}]}]"#,
        )
        .expect("json");
        assert_eq!(
            remap_composition_refs(&tracks, &ids).to_json(),
            r#"[{"id":"t","frameId":"n1","clips":[{"source":{"type":"frame","frameId":"n1"}},{"source":{"type":"asset","assetId":"a"}}]}]"#
        );
    }

    #[test]
    fn js_string_matches_javascript_for_bodies() {
        assert_eq!(js_string(&json!(42)), "42");
        assert_eq!(js_string(&json!(["a", null, 2])), "a,,2");
        assert_eq!(js_string(&json!({"a": 1})), "[object Object]");
        assert!(js_truthy(&json!({})));
        assert!(!js_truthy(&json!("")));
    }
}
