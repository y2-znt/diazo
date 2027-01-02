//! One task owns each open canvas: its memory and one queue of operations
//! (DIA-60-1). Edits are applied to a copy of the state, committed, and only
//! then replace the state in memory. Any doubt drops the state and the next
//! request reloads it from Postgres. Nothing here runs without its test setting.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    error::Error,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use crate::rooms::native::{Action, Room, Subscription};
use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use tokio::sync::{mpsc, oneshot};

use crate::{
    canvas_activity::{ActivityWrite, DecisionWrite},
    canvas_content_edits::{
        ContentApplied, ContentFailure, ContentKind, ContentOp, apply_content_route,
        media_delete_step, media_list_sql, media_row_json, media_save_step, parse_media_body,
    },
    canvas_design::{json_answer, text_answer},
    canvas_design_edits::{DesignFailure, DesignOp, TokenKind, apply_design_route},
    canvas_edits::{
        ApplyError, Burst, EditTarget, FrameRouteOp, FrameVersionData, ParsedEdit, RouteActor,
        RouteApplied, RouteFailure, Step, apply_frame_route, apply_frame_update, apply_on_state,
        edit_creates_frame, edit_target, frame_id_taken, parse_edit,
    },
    canvas_lifecycle::Events,
    canvas_state::{
        self, CANVAS, CHAT, COMMENTS, COMPONENTS, COMPOSITIONS, CanvasState, FEEDBACK, FONTS,
        FRAME_HTML, FRAMES, GUIDELINES, LIBRARY, LIBRARY_COUNTS, LoadedCanvas, MEMBERS, REFERENCES,
        REVIEWS, Repairs, SKILLS, TASKS, TOKENS, attach_chat, attach_fonts, attach_history, column,
        content_stale, frame_json, is_sign_off, opt_text, parse_base, refusal_json_text,
        requested_status, statuses_from_db, text,
    },
    database::{Database, pool_wait, reasons},
    jsjson::JsValue,
    json::Json,
    node::Node,
    preferences::secret_matches,
    session::now_ms,
    workspaces::random_id,
};

type Failure = Box<dyn Error + Send + Sync>;

const VERSIONS: &str = include_str!("../queries/canvas_load_versions.sql");
const LATEST_VERSIONS: &str = include_str!("../queries/canvas_load_latest_versions.sql");
const PENDING_VERSIONS: &str = include_str!("../queries/canvas_load_pending_versions.sql");
const FRAME_CANVAS: &str = include_str!("../queries/canvas_edit_frame_canvas.sql");
const COMMENT_CANVAS: &str = include_str!("../queries/canvas_edit_comment_canvas.sql");
const CHAT_MESSAGE_CANVAS: &str = include_str!("../queries/chat_message_canvas.sql");
const TASK_CANVAS: &str = include_str!("../queries/task_canvas.sql");
const FEEDBACK_CANVAS: &str = include_str!("../queries/feedback_canvas.sql");
const TASK_RUN_KIND: &str = include_str!("../queries/task_run_kind.sql");
const PENDING_OF_FRAME: &str = include_str!("../queries/canvas_edit_pending_versions.sql");
const FRAME_VERSION: &str = include_str!("../queries/frame_version.sql");
const FRAME_STATUSES: &str = include_str!("../queries/canvas_frame_statuses.sql");
const CANVAS_LOCK: &str = include_str!("../queries/canvas_lock.sql");
const DESIGN_STATE: &str = include_str!("../queries/canvas_owner_design_state.sql");
const PREFLIGHT_IDS: &str = include_str!("../queries/canvas_owner_preflight_ids.sql");

pub(crate) const BURST_IDLE_MS: i64 = 2 * 60_000;
pub(crate) const EDIT_UNAVAILABLE: &str = "the edit was not saved, try again";
pub(crate) const LOAD_UNAVAILABLE: &str = "the canvas load is not available, try again";

/// Bytes of canvas states to keep, as for the proxy canvas cache. The least
/// recently used canvases are evicted while more than one stays in memory; a
/// single canvas larger than the budget is kept rather than reloaded for every
/// request.
const BUDGET_BYTES: usize = 128 * 1024 * 1024;

/// Operations one canvas may have queued or running at once. Past this the
/// request is refused instead of letting a stalled database grow the queue.
const MAX_PENDING: usize = 64;

/// How long a verified drain waits for the canvas queues to empty. Longer than
/// a statement (4 s) and its commit (10 s).
const DRAIN_TIMEOUT: Duration = Duration::from_secs(15);

/// A room message batch stays well under Node's 12 MB JSON limit, and a
/// stalled room holds at most this much per canvas.
const ROOM_BATCH_BYTES: usize = 8 * 1024 * 1024;
const ROOM_BATCH_MAX: usize = 512;
const ROOM_QUEUE_MAX_BATCHES: usize = 64;
const ROOM_QUEUE_MAX_BYTES: usize = 16 * 1024 * 1024;

pub struct CanvasOwner {
    inner: Arc<Inner>,
    versions: PathBuf,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DrainState {
    Normal,
    Draining,
    Drained,
}

struct Inner {
    database: Arc<Database>,
    node: Option<Arc<Node>>,
    events: Option<Arc<Events>>,
    owner_mode: bool,
    drain: Mutex<DrainState>,
    drain_serial: tokio::sync::Mutex<()>,
    base_url: String,
    idle: Duration,
    burst_idle_ms: i64,
    budget: usize,
    canvases: Mutex<HashMap<String, Arc<CanvasEntry>>>,
    active_writes: AtomicUsize,
    room_queues: Mutex<HashMap<String, Weak<RoomQueue>>>,
    pins: Mutex<HashMap<String, Pins>>,
    uncertain: Mutex<HashMap<String, String>>,
    depth: AtomicUsize,
    max_depth: AtomicUsize,
    wait_ms: AtomicU64,
    max_wait_ms: AtomicU64,
    queue_ops: AtomicU64,
    loads: AtomicU64,
    evictions: AtomicU64,
    reloads_after_doubt: AtomicU64,
}

#[derive(Default)]
struct Pins {
    rooms: usize,
    holds: usize,
}

struct CanvasEntry {
    room: Arc<Room>,
    canvas: String,
    sender: mpsc::UnboundedSender<Command>,
    pending: AtomicUsize,
    has_state: AtomicBool,
    bytes: AtomicUsize,
    last_used: Mutex<Instant>,
}

impl CanvasEntry {
    fn new(canvas: String, sender: mpsc::UnboundedSender<Command>) -> Self {
        Self {
            room: Arc::default(),
            canvas,
            sender,
            pending: AtomicUsize::new(0),
            has_state: AtomicBool::new(false),
            bytes: AtomicUsize::new(0),
            last_used: Mutex::new(Instant::now()),
        }
    }
}

struct RoomQueue {
    canvas: String,
    node: Arc<Node>,
    state: Mutex<RoomQueueState>,
}

#[derive(Default)]
struct RoomQueueState {
    items: VecDeque<Vec<String>>,
    bytes: usize,
    running: bool,
}

pub(crate) struct AgentEdit {
    canvas: String,
    actor: RouteActor,
    op: AgentOp,
}

pub(crate) enum AgentOp {
    CreateFrame {
        body: serde_json::Value,
    },
    UpdateFrame {
        frame_id: String,
        body: serde_json::Value,
    },
    EditHtml {
        frame_id: String,
        find: String,
        replace: String,
    },
    DeleteFrame {
        frame_id: String,
    },
    SetPages {
        body: serde_json::Value,
    },
    CreateTokens {
        inputs: Vec<serde_json::Value>,
    },
    UpdateToken {
        name: String,
        body: serde_json::Value,
    },
    DeleteToken {
        name: String,
    },
    SetTokenThemes {
        body: serde_json::Value,
    },
    CreateComment {
        frame_id: Option<String>,
        body: serde_json::Value,
    },
    ReplyComment {
        comment_id: String,
        body: serde_json::Value,
    },
    LintFrame {
        frame_id: String,
        lint: JsValue,
    },
}

fn agent_edit(body: &[u8]) -> Option<AgentEdit> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let canvas = value
        .get("canvasId")?
        .as_str()
        .filter(|text| !text.is_empty())?
        .to_owned();
    let agent = value.get("agent")?.as_object()?;
    let name = agent.get("name")?.as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    let run_id = agent
        .get("runId")?
        .as_str()
        .filter(|text| !text.is_empty())?
        .to_owned();
    let actor = RouteActor {
        name: name.to_owned(),
        kind: "agent",
        run_id: Some(run_id),
        client_id: None,
    };
    let text = |key: &str| {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    };
    let op = match value.get("op")?.as_str()? {
        "create_frame" => AgentOp::CreateFrame {
            body: value.get("frame")?.clone(),
        },
        "update_frame" => AgentOp::UpdateFrame {
            frame_id: text("frameId")?,
            body: value.get("patch")?.clone(),
        },
        "edit_html" => AgentOp::EditHtml {
            frame_id: text("frameId")?,
            find: text("find")?,
            replace: text("replace")?,
        },
        "delete_frame" => AgentOp::DeleteFrame {
            frame_id: text("frameId")?,
        },
        "set_pages" => AgentOp::SetPages {
            body: value.get("body")?.clone(),
        },
        "create_tokens" => AgentOp::CreateTokens {
            inputs: value.get("tokens")?.as_array()?.clone(),
        },
        "update_token" => AgentOp::UpdateToken {
            name: text("name")?,
            body: value.get("body")?.clone(),
        },
        "delete_token" => AgentOp::DeleteToken {
            name: text("name")?,
        },
        "set_token_themes" => AgentOp::SetTokenThemes {
            body: value.get("body")?.clone(),
        },
        "create_comment" => AgentOp::CreateComment {
            frame_id: text("frameId"),
            body: value.get("body")?.clone(),
        },
        "reply_comment" => AgentOp::ReplyComment {
            comment_id: text("commentId")?,
            body: value.get("body")?.clone(),
        },
        "lint_frame" => AgentOp::LintFrame {
            frame_id: text("frameId")?,
            lint: JsValue::from_serde(value.get("lint")?),
        },
        _ => return None,
    };
    Some(AgentEdit { canvas, actor, op })
}

fn replace_once(html: &str, find: &str, replace: &str) -> Result<String, String> {
    if find.is_empty() {
        return Err("find must be a non-empty exact HTML string".to_owned());
    }
    let mut occurrences = 0;
    let mut at = None;
    let mut cursor = 0;
    while let Some(offset) = html[cursor..].find(find) {
        let index = cursor + offset;
        if occurrences == 0 {
            at = Some(index);
        }
        occurrences += 1;
        if occurrences > 1 {
            break;
        }
        cursor = index + find.len();
    }
    if occurrences == 0 {
        return Err(
            "\"find\" text not found — call get_frame_html and copy the exact text".to_owned(),
        );
    }
    if occurrences > 1 {
        return Err(format!(
            "\"find\" text occurs {occurrences} times — include more surrounding context so it matches exactly once"
        ));
    }
    let index = at.unwrap_or(0);
    let mut out = String::with_capacity(html.len() - find.len() + replace.len());
    out.push_str(&html[..index]);
    out.push_str(replace);
    out.push_str(&html[index + find.len()..]);
    Ok(out)
}

enum Command {
    Room {
        action: Box<Action>,
        busy: Busy,
        queued_at: Instant,
        reply: oneshot::Sender<Result<Option<Subscription>, ()>>,
    },
    Edit {
        edit: Box<ParsedEdit>,
        queued_at: Instant,
        reply: oneshot::Sender<Response>,
        _busy: Busy,
    },
    Read {
        page: Option<String>,
        role: &'static str,
        queued_at: Instant,
        reply: oneshot::Sender<OwnerCanvasRead>,
        _busy: Busy,
    },
    Comments {
        queued_at: Instant,
        reply: oneshot::Sender<OwnerCommentsRead>,
        _busy: Busy,
    },
    ChatSnapshot {
        queued_at: Instant,
        reply: oneshot::Sender<OwnerChatRead>,
        _busy: Busy,
    },
    Frame {
        op: Box<FrameRouteOp>,
        streaming: Option<Result<bool, Failure>>,
        headers: HeaderMap,
        queued_at: Instant,
        reply: oneshot::Sender<Response>,
        _busy: Busy,
    },
    FrameRead {
        frame_id: String,
        headers: HeaderMap,
        queued_at: Instant,
        reply: oneshot::Sender<Response>,
        _busy: Busy,
    },
    /// A lifecycle write (DIA-60-7) in the canvas's own queue: it waits for
    /// the edits before it and clears the cached state once it commits.
    Exclusive {
        run: Pin<Box<dyn Future<Output = (Response, bool)> + Send>>,
        queued_at: Instant,
        reply: oneshot::Sender<Response>,
        _busy: Busy,
    },
    Design {
        op: Box<DesignOp>,
        headers: HeaderMap,
        queued_at: Instant,
        reply: oneshot::Sender<Response>,
        _busy: Busy,
    },
    Content {
        op: Box<ContentOp>,
        headers: HeaderMap,
        queued_at: Instant,
        reply: oneshot::Sender<Response>,
        _busy: Busy,
    },
    Agent {
        edit: Box<AgentEdit>,
        headers: HeaderMap,
        queued_at: Instant,
        reply: oneshot::Sender<Response>,
        _busy: Busy,
    },
    ForgetWorkspace {
        workspace: String,
        queued_at: Instant,
        reply: oneshot::Sender<()>,
        _busy: Busy,
    },
    Stop,
}

/// One queued or running operation. Dropped when its command is handled, or
/// when the queue is dropped, it always gives the counts back.
struct Busy {
    inner: Arc<Inner>,
    entry: Arc<CanvasEntry>,
}

impl Drop for Busy {
    fn drop(&mut self) {
        self.entry.pending.fetch_sub(1, Ordering::AcqRel);
        self.inner.depth.fetch_sub(1, Ordering::AcqRel);
        *self
            .entry
            .last_used
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Instant::now();
    }
}

pub(crate) enum OwnerCanvasRead {
    Answer(String),
    PageNotFound,
    Refused(Repairs),
    Missing,
    Unavailable,
}

pub(crate) enum OwnerCommentsRead {
    Answer(String),
    Refused(Repairs),
    Missing,
    Unavailable,
}

pub(crate) enum OwnerChatRead {
    State(Box<CanvasState>),
    Refused(Repairs),
    Missing,
    Unavailable,
}

enum LoadProblem {
    Refused(Repairs),
    Missing,
    Unavailable,
}

#[derive(Serialize)]
struct Said {
    error: &'static str,
}

#[derive(Serialize)]
struct Done {
    ok: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Health {
    budget_bytes: usize,
    bytes: usize,
    canvases: usize,
    loads: u64,
    evictions: u64,
    reloads_after_doubt: u64,
    uncertain: usize,
    queues: Queues,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Queues {
    depth: usize,
    max_depth: usize,
    wait_ms: u64,
    max_wait_ms: u64,
    ops: u64,
}

/// A lifecycle write outside a canvas actor's queue (create, duplicate, purge).
/// Held across the write so a drain waits for it and refuses new ones.
pub(crate) struct ActiveWrite {
    inner: Arc<Inner>,
}

impl Drop for ActiveWrite {
    fn drop(&mut self) {
        self.inner.active_writes.fetch_sub(1, Ordering::AcqRel);
    }
}

impl CanvasOwner {
    pub fn new(database: Arc<Database>, versions: PathBuf, idle: Duration) -> Self {
        Self::serving(
            database,
            versions,
            idle,
            None,
            Duration::from_millis(BURST_IDLE_MS.unsigned_abs()),
            String::new(),
            None,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn serving(
        database: Arc<Database>,
        versions: PathBuf,
        idle: Duration,
        node: Option<Arc<Node>>,
        burst_idle: Duration,
        base_url: String,
        events: Option<Arc<Events>>,
        owner_mode: bool,
    ) -> Self {
        let inner = Arc::new(Inner {
            database,
            node,
            events,
            owner_mode,
            drain: Mutex::new(DrainState::Normal),
            drain_serial: tokio::sync::Mutex::new(()),
            base_url,
            idle,
            burst_idle_ms: i64::try_from(burst_idle.as_millis()).unwrap_or(BURST_IDLE_MS),
            budget: BUDGET_BYTES,
            canvases: Mutex::new(HashMap::new()),
            active_writes: AtomicUsize::new(0),
            room_queues: Mutex::new(HashMap::new()),
            pins: Mutex::new(HashMap::new()),
            uncertain: Mutex::new(HashMap::new()),
            depth: AtomicUsize::new(0),
            max_depth: AtomicUsize::new(0),
            wait_ms: AtomicU64::new(0),
            max_wait_ms: AtomicU64::new(0),
            queue_ops: AtomicU64::new(0),
            loads: AtomicU64::new(0),
            evictions: AtomicU64::new(0),
            reloads_after_doubt: AtomicU64::new(0),
        });
        let weak = Arc::downgrade(&inner);
        let every = (idle / 2)
            .max(Duration::from_millis(10))
            .min(Duration::from_secs(60));
        tokio::spawn(async move {
            let mut timer = tokio::time::interval(every);
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                timer.tick().await;
                let Some(inner) = weak.upgrade() else {
                    break;
                };
                inner.sweep();
            }
        });
        Self { inner, versions }
    }

    pub(crate) fn permits(&self, headers: &HeaderMap) -> bool {
        secret_matches(&self.versions, headers)
    }

    pub(crate) fn retain_room(&self, canvas: &str) {
        self.inner.change_pin(canvas, |pins| pins.rooms += 1);
    }

    pub(crate) fn release_room(&self, canvas: &str) {
        self.inner.change_pin(canvas, |pins| {
            pins.rooms = pins.rooms.saturating_sub(1);
        });
    }

    pub(crate) fn retain_hold(&self, canvas: &str) {
        self.inner.change_pin(canvas, |pins| pins.holds += 1);
    }

    pub(crate) fn release_hold(&self, canvas: &str) {
        self.inner.change_pin(canvas, |pins| {
            pins.holds = pins.holds.saturating_sub(1);
        });
    }

    pub(crate) fn begin_write(&self) -> Option<ActiveWrite> {
        let state = self
            .inner
            .drain
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *state != DrainState::Normal {
            return None;
        }
        self.inner.active_writes.fetch_add(1, Ordering::AcqRel);
        drop(state);
        Some(ActiveWrite {
            inner: Arc::clone(&self.inner),
        })
    }

    pub(crate) fn owner_mode(&self) -> bool {
        self.inner.owner_mode
    }

    /// Drops cached canvases of a workspace that was deleted, so the next read
    /// reloads them with the workspace id cleared in Postgres.
    pub(crate) async fn forget_workspace(&self, workspace: &str) {
        let entries: Vec<_> = crate::canvases::lock(&self.inner.canvases)
            .values()
            .cloned()
            .collect();
        for entry in entries {
            let receiver = match Inner::submit(
                &self.inner,
                &entry.canvas,
                false,
                |busy, queued_at, reply| Command::ForgetWorkspace {
                    workspace: workspace.to_owned(),
                    queued_at,
                    reply,
                    _busy: busy,
                },
            ) {
                Ok(receiver) => receiver,
                Err(()) => continue,
            };
            let _ = receiver.await;
        }
    }

    pub(crate) fn writes_closed(&self) -> bool {
        !matches!(
            *self
                .inner
                .drain
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
            DrainState::Normal
        )
    }

    /// Stops admitting canvas mutations, waits for the queues already inside
    /// to finish, and refuses if any canvas is uncertain. On success the owner
    /// stays closed to writes until the process restarts. On failure it stays
    /// the owner and accepts writes again.
    pub(crate) async fn drain(&self) -> Result<(), Vec<(String, String)>> {
        let _serial = self.inner.drain_serial.lock().await;
        {
            let mut state = self
                .inner
                .drain
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if *state == DrainState::Drained {
                return Ok(());
            }
            *state = DrainState::Draining;
        }
        let deadline = Instant::now() + DRAIN_TIMEOUT;
        let failure = loop {
            let pending: usize = self
                .inner
                .canvases
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .values()
                .map(|entry| entry.pending.load(Ordering::Acquire))
                .sum::<usize>()
                + self.inner.active_writes.load(Ordering::Acquire);
            let rooms: usize = self
                .inner
                .room_queues
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .values()
                .filter_map(Weak::upgrade)
                .map(|queue| {
                    let state = queue
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    state.items.len() + usize::from(state.running)
                })
                .sum();
            let uncertain: Vec<(String, String)> = self
                .inner
                .uncertain
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .iter()
                .map(|(canvas, cause)| (canvas.clone(), cause.clone()))
                .collect();
            if pending == 0 && rooms == 0 {
                if !uncertain.is_empty() {
                    break Some(
                        uncertain
                            .into_iter()
                            .map(|(canvas, cause)| {
                                ("canvas".to_owned(), format!("{canvas}: {cause}"))
                            })
                            .collect::<Vec<_>>(),
                    );
                }
                let mut state = self
                    .inner
                    .drain
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                *state = DrainState::Drained;
                return Ok(());
            }
            if Instant::now() >= deadline {
                let mut failed = uncertain
                    .into_iter()
                    .map(|(canvas, cause)| ("canvas".to_owned(), format!("{canvas}: {cause}")))
                    .collect::<Vec<_>>();
                if pending > 0 {
                    failed.push((
                        "queues".to_owned(),
                        format!("{pending} canvas operation(s) were still pending after {DRAIN_TIMEOUT:?}"),
                    ));
                }
                if rooms > 0 {
                    failed.push((
                        "rooms".to_owned(),
                        format!("{rooms} room message batch(es) were still pending after {DRAIN_TIMEOUT:?}"),
                    ));
                }
                if failed.is_empty() {
                    failed.push(("queues".to_owned(), "the canvas drain timed out".to_owned()));
                }
                break Some(failed);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        let mut state = self
            .inner
            .drain
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *state == DrainState::Draining {
            *state = DrainState::Normal;
        }
        Err(failure.unwrap_or_default())
    }

    pub(crate) fn health(&self) -> Health {
        let (bytes, canvases) = {
            let entries = self
                .inner
                .canvases
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut bytes = 0;
            let mut canvases = 0;
            for entry in entries.values() {
                if entry.has_state.load(Ordering::Acquire) {
                    canvases += 1;
                    bytes += entry.bytes.load(Ordering::Acquire);
                }
            }
            (bytes, canvases)
        };
        Health {
            budget_bytes: self.inner.budget,
            bytes,
            canvases,
            loads: self.inner.loads.load(Ordering::Relaxed),
            evictions: self.inner.evictions.load(Ordering::Relaxed),
            reloads_after_doubt: self.inner.reloads_after_doubt.load(Ordering::Relaxed),
            uncertain: self
                .inner
                .uncertain
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .len(),
            queues: Queues {
                depth: self.inner.depth.load(Ordering::Acquire),
                max_depth: self.inner.max_depth.load(Ordering::Relaxed),
                wait_ms: self.inner.wait_ms.load(Ordering::Relaxed),
                max_wait_ms: self.inner.max_wait_ms.load(Ordering::Relaxed),
                ops: self.inner.queue_ops.load(Ordering::Relaxed),
            },
        }
    }

    pub(crate) async fn edit(&self, body: &[u8]) -> Response {
        let edit = match parse_edit(body) {
            Ok(edit) => edit,
            Err(()) => return said(StatusCode::BAD_REQUEST, "invalid canvas edit").await,
        };
        let canvas = match edit_target(&edit) {
            EditTarget::Canvas(canvas) => canvas,
            EditTarget::Frame(frame) => match self.frame_canvas(&frame).await {
                Ok(Some(canvas)) => canvas,
                Ok(None) => return said(StatusCode::NOT_FOUND, "not found").await,
                Err(error) => return self.lookup_failed(&error).await,
            },
            EditTarget::Comment(comment) => match self.comment_canvas(&comment).await {
                Ok(Some(canvas)) => canvas,
                Ok(None) => return done().await,
                Err(error) => return self.lookup_failed(&error).await,
            },
        };
        let receiver = match Inner::submit(&self.inner, &canvas, true, |busy, queued_at, reply| {
            Command::Edit {
                edit: Box::new(edit),
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => {
                return said(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "the edit was not saved, try again",
                )
                .await;
            }
        };
        match receiver.await {
            Ok(response) => response,
            Err(_) => {
                self.inner
                    .mark_uncertain(&canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(&canvas);
                said(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "the edit was not saved, try again",
                )
                .await
            }
        }
    }

    pub(crate) async fn agent_edit(&self, body: &[u8]) -> Response {
        let Some(edit) = agent_edit(body) else {
            return said(StatusCode::BAD_REQUEST, "invalid canvas edit").await;
        };
        let canvas = edit.canvas.clone();
        let receiver = match Inner::submit(&self.inner, &canvas, true, |busy, queued_at, reply| {
            Command::Agent {
                edit: Box::new(edit),
                headers: HeaderMap::new(),
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => {
                return said(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "the edit was not saved, try again",
                )
                .await;
            }
        };
        match receiver.await {
            Ok(response) => response,
            Err(_) => {
                self.inner
                    .mark_uncertain(&canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(&canvas);
                said(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "the edit was not saved, try again",
                )
                .await
            }
        }
    }

    pub(crate) async fn room_action(
        &self,
        canvas: &str,
        action: Action,
    ) -> Result<Option<Subscription>, ()> {
        Inner::submit(&self.inner, canvas, false, |busy, queued_at, reply| {
            Command::Room {
                action: Box::new(action),
                busy,
                queued_at,
                reply,
            }
        })?
        .await
        .map_err(|_| ())?
    }

    /// Record an activity line in Postgres, then tell the native room.
    pub(crate) async fn log_activity(&self, write: ActivityWrite) -> Result<(), Failure> {
        let canvas = write.canvas_id.clone();
        let message = write.message();
        self.inner
            .database
            .write_owned_steps(&[write.step()])
            .await?;
        let value: serde_json::Value = serde_json::from_str(&message)?;
        if self
            .room_action(&canvas, Action::Emit(value))
            .await
            .is_err()
        {
            eprintln!("canvas {canvas} activity saved but the room did not hear it");
        }
        Ok(())
    }

    /// Store a design decision in Postgres, and tell the native room when asked.
    pub(crate) async fn write_decision(&self, write: DecisionWrite) -> Result<(), Failure> {
        let canvas = write.canvas_id.clone();
        let message = write.broadcast.then(|| write.message());
        self.inner
            .database
            .write_owned_steps(&[write.step()])
            .await?;
        if let Some(message) = message {
            let value: serde_json::Value = serde_json::from_str(&message)?;
            if self
                .room_action(&canvas, Action::Emit(value))
                .await
                .is_err()
            {
                eprintln!("canvas {canvas} decision saved but the room did not hear it");
            }
        }
        Ok(())
    }

    pub(crate) async fn refresh_rooms(&self) {
        let entries: Vec<_> = crate::canvases::lock(&self.inner.canvases)
            .values()
            .cloned()
            .collect();
        for entry in entries {
            entry.room.refresh(&entry.canvas, false).await;
        }
    }

    pub(crate) async fn workspace_statuses(&self, workspace: &str, statuses: serde_json::Value) {
        let entries: Vec<_> = crate::canvases::lock(&self.inner.canvases)
            .values()
            .cloned()
            .collect();
        for entry in entries {
            let action = Action::FrameStatuses {
                workspace: workspace.to_owned(),
                statuses: statuses.clone(),
            };
            let _ = self.room_action(&entry.canvas, action).await;
        }
    }

    pub(crate) async fn room_event(&self, event: &serde_json::Value) {
        if let Some(canvas) = event["canvasId"].as_str() {
            let entry = crate::canvases::lock(&self.inner.canvases)
                .get(canvas)
                .cloned();
            if let Some(entry) = entry {
                entry.room.lifecycle(canvas, event).await;
            }
        }
    }
    pub(crate) async fn read_canvas(
        &self,
        canvas: &str,
        page: Option<&str>,
        role: &'static str,
    ) -> OwnerCanvasRead {
        let receiver = match Inner::submit(&self.inner, canvas, false, |busy, queued_at, reply| {
            Command::Read {
                page: page.map(str::to_owned),
                role,
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => return OwnerCanvasRead::Unavailable,
        };
        match receiver.await {
            Ok(answer) => answer,
            Err(_) => {
                self.inner
                    .mark_uncertain(canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(canvas);
                OwnerCanvasRead::Unavailable
            }
        }
    }

    pub(crate) async fn frame_route(
        &self,
        canvas: &str,
        op: FrameRouteOp,
        headers: HeaderMap,
    ) -> Response {
        let fallback = headers.clone();
        if self.writes_closed() {
            return error_response(&fallback, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                .await;
        }
        // Asked before the canvas queue, so a stalled Node only holds this answer.
        let streaming = if self.inner.owner_mode {
            None
        } else {
            match (&op, &self.inner.node) {
                (FrameRouteOp::ApprovalRequest { frame_id, .. }, Some(node)) => {
                    Some(node.frame_streaming(frame_id).await)
                }
                _ => None,
            }
        };
        let receiver = match Inner::submit(&self.inner, canvas, true, |busy, queued_at, reply| {
            Command::Frame {
                op: Box::new(op),
                streaming,
                headers,
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => {
                return error_response(
                    &fallback,
                    StatusCode::SERVICE_UNAVAILABLE,
                    EDIT_UNAVAILABLE,
                )
                .await;
            }
        };
        match receiver.await {
            Ok(response) => response,
            Err(_) => {
                self.inner
                    .mark_uncertain(canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(canvas);
                error_response(&fallback, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE).await
            }
        }
    }

    pub(crate) async fn read_frame(
        &self,
        canvas: &str,
        frame: &str,
        headers: HeaderMap,
    ) -> Response {
        let fallback = headers.clone();
        let receiver = match Inner::submit(&self.inner, canvas, false, |busy, queued_at, reply| {
            Command::FrameRead {
                frame_id: frame.to_owned(),
                headers,
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => {
                return error_response(
                    &fallback,
                    StatusCode::SERVICE_UNAVAILABLE,
                    LOAD_UNAVAILABLE,
                )
                .await;
            }
        };
        match receiver.await {
            Ok(response) => response,
            Err(_) => {
                self.inner
                    .mark_uncertain(canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(canvas);
                error_response(&fallback, StatusCode::SERVICE_UNAVAILABLE, LOAD_UNAVAILABLE).await
            }
        }
    }

    pub(crate) async fn design_route(
        &self,
        canvas: &str,
        op: DesignOp,
        headers: HeaderMap,
    ) -> Response {
        let fallback = headers.clone();
        let read = op.is_read();
        let message = if read {
            LOAD_UNAVAILABLE
        } else {
            EDIT_UNAVAILABLE
        };
        if !read && self.writes_closed() {
            return error_response(&fallback, StatusCode::SERVICE_UNAVAILABLE, message).await;
        }
        let receiver = match Inner::submit(&self.inner, canvas, !read, |busy, queued_at, reply| {
            Command::Design {
                op: Box::new(op),
                headers,
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => {
                return error_response(&fallback, StatusCode::SERVICE_UNAVAILABLE, message).await;
            }
        };
        match receiver.await {
            Ok(response) => response,
            Err(_) => {
                self.inner
                    .mark_uncertain(canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(canvas);
                error_response(&fallback, StatusCode::SERVICE_UNAVAILABLE, message).await
            }
        }
    }

    pub(crate) async fn content_route(
        &self,
        canvas: &str,
        op: ContentOp,
        headers: HeaderMap,
    ) -> Response {
        let fallback = headers.clone();
        let read = op.is_read();
        let message = if read {
            LOAD_UNAVAILABLE
        } else {
            EDIT_UNAVAILABLE
        };
        if !read && self.writes_closed() {
            return error_response(&fallback, StatusCode::SERVICE_UNAVAILABLE, message).await;
        }
        let receiver = match Inner::submit(&self.inner, canvas, !read, |busy, queued_at, reply| {
            Command::Content {
                op: Box::new(op),
                headers,
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => {
                return error_response(&fallback, StatusCode::SERVICE_UNAVAILABLE, message).await;
            }
        };
        match receiver.await {
            Ok(response) => response,
            Err(_) => {
                self.inner
                    .mark_uncertain(canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(canvas);
                error_response(&fallback, StatusCode::SERVICE_UNAVAILABLE, message).await
            }
        }
    }

    /// Whether Node holds a live stream for this frame. A Node that does not
    /// answer leaves it false, so the stamp is attempted from the saved HTML.
    pub(crate) async fn frame_streaming(&self, frame: &str) -> bool {
        if self.inner.owner_mode {
            return false;
        }
        let Some(node) = self.inner.node.as_ref() else {
            return false;
        };
        match node.frame_streaming(frame).await {
            Ok(streaming) => streaming,
            Err(error) => {
                eprintln!("frame streaming state unknown: {}", reasons(&*error));
                false
            }
        }
    }

    pub(crate) async fn comments(&self, canvas: &str) -> OwnerCommentsRead {
        let receiver = match Inner::submit(&self.inner, canvas, false, |busy, queued_at, reply| {
            Command::Comments {
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => return OwnerCommentsRead::Unavailable,
        };
        match receiver.await {
            Ok(answer) => answer,
            Err(_) => {
                self.inner
                    .mark_uncertain(canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(canvas);
                OwnerCommentsRead::Unavailable
            }
        }
    }

    pub(crate) async fn chat_snapshot(&self, canvas: &str) -> OwnerChatRead {
        let receiver = match Inner::submit(&self.inner, canvas, false, |busy, queued_at, reply| {
            Command::ChatSnapshot {
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => return OwnerChatRead::Unavailable,
        };
        match receiver.await {
            Ok(answer) => answer,
            Err(_) => {
                self.inner
                    .mark_uncertain(canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(canvas);
                OwnerChatRead::Unavailable
            }
        }
    }

    pub(crate) async fn chat_canvas(&self, message: &str) -> Result<Option<String>, Failure> {
        let rows = self
            .inner
            .database
            .owned_rows(CHAT_MESSAGE_CANVAS, &[message])
            .await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(text(row, "canvas_id")?))
    }

    pub(crate) async fn task_canvas(&self, task: &str) -> Result<Option<String>, Failure> {
        let rows = self.inner.database.owned_rows(TASK_CANVAS, &[task]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(text(row, "canvas_id")?))
    }

    pub(crate) async fn feedback_canvas(&self, feedback: &str) -> Result<Option<String>, Failure> {
        let rows = self
            .inner
            .database
            .owned_rows(FEEDBACK_CANVAS, &[feedback])
            .await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(text(row, "canvas_id")?))
    }

    pub(crate) async fn task_is_duel(&self, canvas: &str, task: &str) -> Result<bool, Failure> {
        let rows = self
            .inner
            .database
            .owned_rows(TASK_RUN_KIND, &[canvas, task])
            .await?;
        Ok(rows
            .first()
            .map(|row| text(row, "kind").map(|kind| kind == "duel"))
            .transpose()?
            .unwrap_or(false))
    }

    /// Runs `work` in the canvas's queue, after the edits already queued and
    /// before the next ones. `work` gets the moment it entered the queue and
    /// answers its response and whether the cached state must be dropped.
    /// `None` when the queue refuses the operation or the owner stops.
    pub(crate) async fn exclusive(
        &self,
        canvas: &str,
        work: impl FnOnce(Instant) -> Pin<Box<dyn Future<Output = (Response, bool)> + Send>>,
    ) -> Option<Response> {
        if self.writes_closed() {
            return None;
        }
        let receiver = match Inner::submit(&self.inner, canvas, true, |busy, queued_at, reply| {
            Command::Exclusive {
                run: work(queued_at),
                queued_at,
                reply,
                _busy: busy,
            }
        }) {
            Ok(receiver) => receiver,
            Err(()) => return None,
        };
        match receiver.await {
            Ok(response) => Some(response),
            Err(_) => {
                self.inner
                    .mark_uncertain(canvas, "the canvas owner stopped");
                self.inner.forget_if_idle(canvas);
                None
            }
        }
    }

    pub(crate) async fn frame_canvas(&self, frame: &str) -> Result<Option<String>, Failure> {
        let rows = self
            .inner
            .database
            .owned_rows(FRAME_CANVAS, &[frame])
            .await?;
        rows.first().map(|row| column(row, "canvas_id")).transpose()
    }

    pub(crate) async fn comment_canvas(&self, comment: &str) -> Result<Option<String>, Failure> {
        let rows = self
            .inner
            .database
            .owned_rows(COMMENT_CANVAS, &[comment])
            .await?;
        rows.first().map(|row| column(row, "canvas_id")).transpose()
    }

    async fn lookup_failed(&self, error: &Failure) -> Response {
        eprintln!("canvas edit lookup failed: {}", reasons(&**error));
        said(
            StatusCode::SERVICE_UNAVAILABLE,
            "the edit was not saved, try again",
        )
        .await
    }
}

impl Inner {
    fn submit<T>(
        self: &Arc<Self>,
        canvas: &str,
        write: bool,
        make: impl FnOnce(Busy, Instant, oneshot::Sender<T>) -> Command,
    ) -> Result<oneshot::Receiver<T>, ()> {
        let (entry, sender) = {
            let drain = self
                .drain
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if write && *drain != DrainState::Normal {
                return Err(());
            }
            let mut entries = self
                .canvases
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let entry = if let Some(entry) = entries.get(canvas).cloned() {
                if entry.pending.load(Ordering::Acquire) >= MAX_PENDING {
                    return Err(());
                }
                entry
            } else {
                let (sender, receiver) = mpsc::unbounded_channel();
                let entry = Arc::new(CanvasEntry::new(canvas.to_owned(), sender));
                entries.insert(canvas.to_owned(), Arc::clone(&entry));
                let actor = CanvasActor {
                    inner: Arc::clone(self),
                    entry: Arc::clone(&entry),
                    state: None,
                    bursts: HashMap::new(),
                    grew: false,
                    last_filed: None,
                };
                tokio::spawn(actor.run(receiver));
                entry
            };
            entry.pending.fetch_add(1, Ordering::AcqRel);
            self.depth.fetch_add(1, Ordering::AcqRel);
            let depth = self.depth.load(Ordering::Relaxed);
            self.max_depth.fetch_max(depth, Ordering::Relaxed);
            let sender = entry.sender.clone();
            (entry, sender)
        };
        let busy = Busy {
            inner: Arc::clone(self),
            entry: Arc::clone(&entry),
        };
        let (reply, receiver) = oneshot::channel();
        let command = make(busy, Instant::now(), reply);
        if sender.send(command).is_err() {
            self.mark_uncertain(canvas, "the canvas owner stopped");
            self.forget_if_idle(canvas);
            return Err(());
        }
        Ok(receiver)
    }

    /// Node memory follows the fields Rust committed, in the same ordered
    /// retried event stream as the lifecycle writes.
    async fn sync_event(&self, payload: &str) {
        let Some(events) = self.events.as_ref() else {
            return;
        };
        let Ok(event) = serde_json::from_str::<serde_json::Value>(payload) else {
            return;
        };
        let _ = events.say(event).await;
    }

    /// Node drops the stored previews of restyled frames, as its own restyle
    /// does; a Node that does not answer costs the previews, not the edit.
    async fn invalidate_thumbs(&self, frames: &[String]) {
        if self.owner_mode {
            return;
        }
        let Some(node) = self.node.as_ref() else {
            return;
        };
        if frames.is_empty() {
            return;
        }
        if let Err(error) = node.invalidate_thumbs(frames).await {
            eprintln!("frame previews not invalidated: {}", reasons(&*error));
        }
    }

    /// Queues committed room messages for their canvas and returns at once.
    /// One task per canvas sends them in order; the queue is bounded, so a
    /// stalled Node loses room messages instead of holding the actor or memory.
    fn emit_room_messages(&self, canvas: &str, messages: &[String]) {
        if self.owner_mode {
            return;
        }
        let Some(node) = self.node.as_ref() else {
            return;
        };
        if messages.is_empty() {
            return;
        }
        self.enqueue_room_batches(canvas, Arc::clone(node), room_batches(messages));
    }

    fn enqueue_room_batches(&self, canvas: &str, node: Arc<Node>, batches: Vec<Vec<String>>) {
        let queue = {
            let mut queues = self
                .room_queues
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if queues.len() > 64 {
                queues.retain(|_, weak| weak.strong_count() > 0);
            }
            match queues.get(canvas).and_then(Weak::upgrade) {
                Some(queue) => queue,
                None => {
                    let queue = Arc::new(RoomQueue {
                        canvas: canvas.to_owned(),
                        node,
                        state: Mutex::new(RoomQueueState::default()),
                    });
                    queues.insert(canvas.to_owned(), Arc::downgrade(&queue));
                    queue
                }
            }
        };
        let bytes: usize = batches.iter().flatten().map(String::len).sum();
        let mut state = queue
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // One commit goes in whole or not at all, and an empty queue always
        // takes it: a big stack must reach a healthy room entirely.
        if !state.items.is_empty()
            && (state.items.len() + batches.len() > ROOM_QUEUE_MAX_BATCHES
                || state.bytes.saturating_add(bytes) > ROOM_QUEUE_MAX_BYTES)
        {
            eprintln!("canvas {canvas} room messages dropped: queue full");
            return;
        }
        state.items.extend(batches);
        state.bytes += bytes;
        if !state.running {
            state.running = true;
            drop(state);
            tokio::spawn(run_room_queue(Arc::clone(&queue)));
        }
    }

    fn change_pin(&self, canvas: &str, change: impl FnOnce(&mut Pins)) {
        let mut pins = self
            .pins
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let pin = pins.entry(canvas.to_owned()).or_default();
        change(pin);
        if pin.rooms == 0 && pin.holds == 0 {
            pins.remove(canvas);
        }
    }

    fn mark_uncertain(&self, canvas: &str, cause: &str) {
        self.uncertain
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(canvas.to_owned(), cause.to_owned());
    }

    fn forget_if_idle(&self, canvas: &str) {
        let mut entries = self
            .canvases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if entries
            .get(canvas)
            .is_some_and(|entry| entry.pending.load(Ordering::Acquire) == 0)
            && let Some(entry) = entries.remove(canvas)
        {
            let _ = entry.sender.send(Command::Stop);
        }
    }

    fn sweep(&self) {
        let now = Instant::now();
        let mut stops: Vec<(String, Arc<CanvasEntry>, bool)> = Vec::new();
        {
            let mut entries = self
                .canvases
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let pins = self
                .pins
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut candidates: Vec<(String, Arc<CanvasEntry>, Instant)> = Vec::new();
            for (canvas, entry) in entries.iter() {
                if entry.pending.load(Ordering::Acquire) != 0 {
                    continue;
                }
                if pins
                    .get(canvas)
                    .is_some_and(|pins| pins.rooms > 0 || pins.holds > 0)
                {
                    continue;
                }
                let last = *entry
                    .last_used
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if !entry.has_state.load(Ordering::Acquire) {
                    stops.push((canvas.clone(), Arc::clone(entry), false));
                } else if now.duration_since(last) >= self.idle {
                    stops.push((canvas.clone(), Arc::clone(entry), true));
                } else {
                    candidates.push((canvas.clone(), Arc::clone(entry), last));
                }
            }
            for (canvas, _, _) in &stops {
                entries.remove(canvas);
            }
            let mut total: usize = entries
                .values()
                .map(|entry| entry.bytes.load(Ordering::Acquire))
                .sum();
            if total > self.budget {
                let mut loaded = entries
                    .values()
                    .filter(|entry| entry.has_state.load(Ordering::Acquire))
                    .count();
                candidates.sort_by_key(|(_, _, last)| *last);
                for (canvas, entry, _) in candidates {
                    if total <= self.budget || loaded <= 1 {
                        break;
                    }
                    if entries.remove(&canvas).is_some() {
                        total = total.saturating_sub(entry.bytes.load(Ordering::Acquire));
                        loaded = loaded.saturating_sub(1);
                        stops.push((canvas, entry, true));
                    }
                }
            }
        }
        let evicted = stops.iter().filter(|(_, _, counted)| *counted).count() as u64;
        if evicted > 0 {
            self.evictions.fetch_add(evicted, Ordering::Relaxed);
        }
        for (canvas, entry, counted) in stops {
            if counted {
                eprintln!("canvas {canvas} evicted");
            }
            let _ = entry.sender.send(Command::Stop);
        }
    }
}

fn room_batches(messages: &[String]) -> Vec<Vec<String>> {
    let mut batches = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let mut bytes = 0_usize;
    for message in messages {
        let size = message.len();
        if !current.is_empty()
            && (current.len() >= ROOM_BATCH_MAX
                || bytes.saturating_add(size).saturating_add(1) > ROOM_BATCH_BYTES)
        {
            batches.push(std::mem::take(&mut current));
            bytes = 0;
        }
        bytes = bytes.saturating_add(size).saturating_add(1);
        current.push(message.clone());
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

async fn run_room_queue(queue: Arc<RoomQueue>) {
    loop {
        let next = {
            let mut state = queue
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match state.items.pop_front() {
                Some(batch) => {
                    let bytes: usize = batch.iter().map(String::len).sum();
                    state.bytes = state.bytes.saturating_sub(bytes);
                    Some(batch)
                }
                None => {
                    state.running = false;
                    None
                }
            }
        };
        let Some(batch) = next else {
            break;
        };
        if let Err(error) = queue.node.emit_room_messages(&queue.canvas, &batch).await {
            eprintln!(
                "canvas {} room messages not sent: {}",
                queue.canvas,
                reasons(&*error)
            );
        }
    }
}

struct CanvasActor {
    inner: Arc<Inner>,
    entry: Arc<CanvasEntry>,
    state: Option<CanvasState>,
    bursts: HashMap<String, Burst>,
    grew: bool,
    last_filed: Option<String>,
}

impl CanvasActor {
    async fn run(mut self, mut receiver: mpsc::UnboundedReceiver<Command>) {
        let mut deferred: VecDeque<Command> = VecDeque::new();
        loop {
            let command = match deferred.pop_front() {
                Some(command) => command,
                None => match receiver.recv().await {
                    Some(command) => command,
                    None => break,
                },
            };
            match command {
                Command::ForgetWorkspace {
                    workspace,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    if self.state.as_ref().is_some_and(|state| {
                        state.workspace_id.as_deref() == Some(workspace.as_str())
                    }) {
                        self.clear_state();
                    }
                    self.settle(busy, reply, ());
                }
                Command::Stop => break,
                Command::Room {
                    action,
                    busy,
                    queued_at,
                    reply,
                } => {
                    self.note_wait(queued_at);
                    let result = if self.ensure_loaded(queued_at).await.is_ok() {
                        if let Action::FrameStatuses {
                            workspace,
                            statuses,
                        } = action.as_ref()
                            && let Some(state) = self.state.as_mut()
                            && state.workspace_id.as_deref() == Some(workspace.as_str())
                        {
                            let next = JsValue::from_serde(statuses).canonical();
                            let bytes = self.entry.bytes.load(Ordering::Acquire);
                            self.entry.bytes.store(
                                bytes + next.weight() - state.frame_statuses.weight(),
                                Ordering::Release,
                            );
                            state.frame_statuses = next;
                        }
                        let room_memory = if matches!(action.as_ref(), Action::Join(..)) {
                            match crate::canvas_activity::RoomMemory::load(
                                &self.inner.database,
                                &self.entry.canvas,
                            )
                            .await
                            {
                                Ok(memory) => Some(memory),
                                Err(error) => {
                                    eprintln!(
                                        "canvas {} activity/decisions not read: {}",
                                        self.entry.canvas,
                                        crate::database::reasons(&*error)
                                    );
                                    None
                                }
                            }
                        } else {
                            Some(crate::canvas_activity::RoomMemory::empty())
                        };
                        match room_memory {
                            Some(room_memory) => {
                                let room_data = if matches!(action.as_ref(), Action::Join(..)) {
                                    match crate::canvas_runs::room_data(
                                        &self.inner.database,
                                        &self.entry.canvas,
                                    )
                                    .await
                                    {
                                        Ok(data) => data,
                                        Err(error) => {
                                            eprintln!(
                                                "canvas {} run lists not read: {}",
                                                self.entry.canvas,
                                                crate::database::reasons(&*error)
                                            );
                                            crate::canvas_runs::RoomData::default()
                                        }
                                    }
                                } else {
                                    crate::canvas_runs::RoomData::default()
                                };
                                let state = self.state.as_ref().expect("loaded canvas");
                                Ok(self
                                    .entry
                                    .room
                                    .act(state, *action, &room_memory, &room_data)
                                    .await)
                            }
                            None => Err(()),
                        }
                    } else {
                        Err(())
                    };
                    self.settle(busy, reply, result);
                }
                Command::Edit {
                    edit,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    let response = self.edit(*edit, queued_at).await;
                    self.settle(busy, reply, response);
                }
                Command::Read {
                    page,
                    role,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    let answer = self.read(page.as_deref(), role, queued_at).await;
                    self.settle(busy, reply, answer);
                }
                Command::Comments {
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    let answer = self.comments(queued_at).await;
                    self.settle(busy, reply, answer);
                }
                Command::ChatSnapshot {
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    let answer = self.chat_snapshot(queued_at).await;
                    self.settle(busy, reply, answer);
                }
                Command::Frame {
                    op,
                    streaming,
                    headers,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.frame_queued(
                        *op,
                        streaming,
                        headers,
                        queued_at,
                        reply,
                        busy,
                        &mut receiver,
                        &mut deferred,
                    )
                    .await;
                }
                Command::FrameRead {
                    frame_id,
                    headers,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    let answer = self.frame_read(&frame_id, headers, queued_at).await;
                    self.settle(busy, reply, answer);
                }
                Command::Exclusive {
                    run,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    let (response, drop_state) = run.await;
                    if drop_state {
                        self.clear_state();
                    }
                    self.settle(busy, reply, response);
                }
                Command::Design {
                    op,
                    headers,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    let answer = self.design(*op, headers, queued_at).await;
                    self.settle(busy, reply, answer);
                }
                Command::Content {
                    op,
                    headers,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    let answer = self.content(*op, headers, queued_at).await;
                    self.settle(busy, reply, answer);
                }
                Command::Agent {
                    edit,
                    headers,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    self.note_wait(queued_at);
                    let answer = self.agent(*edit, headers, queued_at).await;
                    self.settle(busy, reply, answer);
                }
            }
        }
        self.clear_state();
    }

    /// Gives the operation's slot back, trims memory to the budget if this
    /// operation loaded or grew a canvas, then answers the caller.
    fn settle<T>(&mut self, busy: Busy, reply: oneshot::Sender<T>, value: T) {
        drop(busy);
        if std::mem::take(&mut self.grew) {
            self.inner.sweep();
        }
        let _ = reply.send(value);
    }

    fn note_wait(&self, queued_at: Instant) {
        let wait = queued_at.elapsed().as_millis() as u64;
        self.inner.wait_ms.fetch_add(wait, Ordering::Relaxed);
        self.inner.max_wait_ms.fetch_max(wait, Ordering::Relaxed);
        self.inner.queue_ops.fetch_add(1, Ordering::Relaxed);
    }

    fn clear_state(&mut self) {
        self.state = None;
        self.entry.has_state.store(false, Ordering::Release);
        self.entry.bytes.store(0, Ordering::Release);
    }

    fn settle_uncertain(&self) {
        let cause = self
            .inner
            .uncertain
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.entry.canvas);
        if let Some(cause) = cause {
            self.inner
                .reloads_after_doubt
                .fetch_add(1, Ordering::Relaxed);
            eprintln!("canvas {} reloaded after doubt: {cause}", self.entry.canvas);
        }
    }

    fn install(&mut self, state: CanvasState) {
        let bytes = state.bytes();
        self.entry.bytes.store(bytes, Ordering::Release);
        self.entry.has_state.store(true, Ordering::Release);
        self.state = Some(state);
        self.grew = true;
        self.inner.loads.fetch_add(1, Ordering::Relaxed);
        self.settle_uncertain();
    }

    async fn design_state_stale(&self) -> bool {
        if self.inner.owner_mode {
            return false;
        }
        let rows = match self
            .inner
            .database
            .owned_rows(DESIGN_STATE, &[&self.entry.canvas])
            .await
        {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!(
                    "canvas {} state check failed: {}",
                    self.entry.canvas,
                    reasons(&*error)
                );
                return false;
            }
        };
        let Some(state) = self.state.as_ref() else {
            return false;
        };
        let mut db_pages: Vec<(i64, String, String)> = Vec::new();
        let mut db_frames: Vec<(String, Option<String>, i64)> = Vec::new();
        for row in &rows {
            let kind = match text(row, "kind") {
                Ok(kind) => kind,
                Err(_) => return false,
            };
            match kind.as_str() {
                "page" => {
                    let (Ok(id), Ok(position), Ok(name)) = (
                        text(row, "id"),
                        column::<i64>(row, "position"),
                        opt_text(row, "name"),
                    ) else {
                        return false;
                    };
                    db_pages.push((position, id, name.unwrap_or_default()));
                }
                "frame" => {
                    let (Ok(id), Ok(page_id), Ok(updated_at)) = (
                        text(row, "id"),
                        opt_text(row, "page_id"),
                        column::<i64>(row, "updated_at"),
                    ) else {
                        return false;
                    };
                    db_frames.push((id, page_id, updated_at));
                }
                /* Node bumps it with each token, theme, background or
                flow-start it writes. */
                "canvas" => match column::<i64>(row, "updated_at") {
                    Ok(updated_at) if updated_at != state.updated_at => return true,
                    Ok(_) => {}
                    Err(_) => return false,
                },
                _ => {}
            }
        }
        db_pages.sort_by_key(|(position, _, _)| *position);
        db_frames.sort();
        let state_pages: Vec<(String, String)> = state
            .pages
            .value
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .map(|page| {
                        (
                            page.get("id")
                                .and_then(JsValue::as_str)
                                .unwrap_or("")
                                .to_owned(),
                            page.get("name")
                                .and_then(JsValue::as_str)
                                .unwrap_or("")
                                .to_owned(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        let db_pages: Vec<(String, String)> = db_pages
            .into_iter()
            .map(|(_, id, name)| (id, name))
            .collect();
        let mut state_frames: Vec<(String, Option<String>, i64)> = state
            .frames
            .iter()
            .map(|frame| (frame.id.clone(), frame.page_id.clone(), frame.updated_at))
            .collect();
        state_frames.sort();
        db_pages != state_pages || db_frames != state_frames
    }

    async fn content_state_stale(&self) -> bool {
        if self.inner.owner_mode {
            return false;
        }
        let canvas = self.entry.canvas.clone();
        let rows = match self
            .inner
            .database
            .owned_snapshot(&[
                (GUIDELINES, &[canvas.as_str()]),
                (REVIEWS, &[canvas.as_str()]),
                (COMMENTS, &[canvas.as_str()]),
                (TASKS, &[canvas.as_str()]),
                (FEEDBACK, &[canvas.as_str()]),
            ])
            .await
        {
            Ok(rows) if rows.len() == 5 => rows,
            Ok(_) => return true,
            Err(error) => {
                eprintln!(
                    "canvas {canvas} content state check failed: {}",
                    reasons(&*error)
                );
                return true;
            }
        };
        let Some(state) = self.state.as_ref() else {
            return true;
        };
        match content_stale(state, &rows[0], &rows[1], &rows[2], &rows[3], &rows[4]) {
            Ok(stale) => stale,
            Err(error) => {
                eprintln!(
                    "canvas {canvas} content state parse failed: {}",
                    reasons(&*error)
                );
                true
            }
        }
    }

    async fn ensure_loaded(&mut self, queued_at: Instant) -> Result<(), LoadProblem> {
        if self.state.is_some() {
            return Ok(());
        }
        let doubted = self
            .inner
            .uncertain
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(&self.entry.canvas);
        // A COMMIT whose answer was lost may still land: its transaction holds
        // this lock, so the snapshot is only taken once it has ended.
        if doubted
            && let Err(error) = self
                .inner
                .database
                .write_owner_steps(
                    Some((CANVAS_LOCK, &self.entry.canvas)),
                    &[],
                    queued_at.into(),
                )
                .await
        {
            eprintln!(
                "canvas {} reload lock failed: {}",
                self.entry.canvas,
                reasons(&*error)
            );
            return Err(LoadProblem::Unavailable);
        }
        match load_canvas(
            &self.inner.database,
            &self.entry.canvas,
            &self.inner.base_url,
        )
        .await
        {
            Ok(LoadedCanvas::State(state)) => {
                self.install(*state);
                Ok(())
            }
            Ok(LoadedCanvas::Refused(repairs)) => {
                self.settle_uncertain();
                Err(LoadProblem::Refused(repairs))
            }
            Ok(LoadedCanvas::Missing) => {
                self.settle_uncertain();
                Err(LoadProblem::Missing)
            }
            Err(error) => {
                eprintln!(
                    "canvas {} load failed: {}",
                    self.entry.canvas,
                    reasons(&*error)
                );
                Err(LoadProblem::Unavailable)
            }
        }
    }

    fn doubt(&mut self, error: &(dyn Error + 'static)) {
        self.clear_state();
        let cause = reasons(error);
        self.inner.mark_uncertain(&self.entry.canvas, &cause);
        eprintln!("canvas {} edit failed: {cause}", self.entry.canvas);
    }

    async fn refresh_pending(&mut self, frame: &str) -> Result<(), Failure> {
        let rows = self
            .inner
            .database
            .owned_rows(PENDING_OF_FRAME, &[frame])
            .await?;
        let mut kept = HashSet::new();
        for row in &rows {
            let id: Option<String> = row.try_get("before_version_id")?;
            if let Some(id) = id {
                kept.insert(id);
            }
        }
        if let Some(state) = self.state.as_mut() {
            if kept.is_empty() {
                state.pending_versions.remove(frame);
            } else {
                state.pending_versions.insert(frame.to_owned(), kept);
            }
        }
        Ok(())
    }

    /// A metadata-only frame update that can share one commit with the next
    /// ones waiting in the queue: no HTML, size, expected stamp or missing frame.
    fn batchable_update<'a>(
        &self,
        op: &'a FrameRouteOp,
        state: &CanvasState,
    ) -> Option<(&'a str, &'a serde_json::Value, &'a RouteActor)> {
        if !self.inner.owner_mode {
            return None;
        }
        let FrameRouteOp::UpdateFrame {
            frame_id,
            expected,
            body,
            actor,
        } = op
        else {
            return None;
        };
        if expected.is_some() {
            return None;
        }
        let map = body.as_object()?;
        if ["html", "width", "height"]
            .iter()
            .any(|field| map.contains_key(*field))
        {
            return None;
        }
        state
            .frames
            .iter()
            .any(|frame| frame.id == *frame_id)
            .then_some((frame_id.as_str(), body, actor))
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "one queued frame request passes its parts straight through"
    )]
    async fn frame_queued(
        &mut self,
        op: FrameRouteOp,
        streaming: Option<Result<bool, Failure>>,
        headers: HeaderMap,
        queued_at: Instant,
        reply: oneshot::Sender<Response>,
        busy: Busy,
        receiver: &mut mpsc::UnboundedReceiver<Command>,
        deferred: &mut VecDeque<Command>,
    ) {
        let can_batch = self
            .state
            .as_ref()
            .is_some_and(|state| self.batchable_update(&op, state).is_some());
        if can_batch {
            self.frame_batch(op, headers, queued_at, reply, busy, receiver, deferred)
                .await;
            return;
        }
        self.note_wait(queued_at);
        let answer = self.frame(op, streaming, headers, queued_at).await;
        self.settle(busy, reply, answer);
    }

    /// Queued metadata-only frame updates are applied in order and committed
    /// together: one transaction, one fsync and one round trip for the batch.
    #[allow(
        clippy::too_many_arguments,
        reason = "one queued frame request passes its parts straight through"
    )]
    async fn frame_batch(
        &mut self,
        op: FrameRouteOp,
        headers: HeaderMap,
        queued_at: Instant,
        reply: oneshot::Sender<Response>,
        busy: Busy,
        receiver: &mut mpsc::UnboundedReceiver<Command>,
        deferred: &mut VecDeque<Command>,
    ) {
        struct Entry {
            op: FrameRouteOp,
            headers: HeaderMap,
            body: String,
            reply: oneshot::Sender<Response>,
            busy: Busy,
            queued_at: Instant,
        }
        const MAX_BATCH: usize = 16;
        let burst_idle_ms = self.inner.burst_idle_ms;
        let mut state = self.state.take().expect("loaded canvas");
        let mut bursts = std::mem::take(&mut self.bursts);
        let mut steps: Vec<Step> = Vec::new();
        let mut messages: Vec<String> = Vec::new();
        let mut entries: Vec<Entry> = Vec::new();
        let FrameRouteOp::UpdateFrame {
            frame_id,
            body,
            actor,
            ..
        } = &op
        else {
            unreachable!("only update commands are batched");
        };
        self.note_wait(queued_at);
        match apply_frame_update(
            &mut state,
            &mut bursts,
            frame_id,
            body,
            actor,
            now_ms(),
            burst_idle_ms,
        ) {
            Ok((done_steps, response, sent, _filed)) => {
                steps.extend(done_steps);
                messages.extend(sent);
                entries.push(Entry {
                    op,
                    headers,
                    body: response,
                    reply,
                    busy,
                    queued_at,
                });
            }
            Err(_) => {
                self.state = Some(state);
                self.bursts = bursts;
                let answer = self.frame(op, None, headers, queued_at).await;
                self.settle(busy, reply, answer);
                return;
            }
        }
        while entries.len() < MAX_BATCH {
            let Ok(command) = receiver.try_recv() else {
                break;
            };
            match command {
                Command::Frame {
                    op: next_op,
                    streaming,
                    headers,
                    queued_at,
                    reply,
                    _busy: busy,
                } => {
                    let eligible = self.batchable_update(&next_op, &state).is_some();
                    if !eligible {
                        deferred.push_back(Command::Frame {
                            op: next_op,
                            streaming,
                            headers,
                            queued_at,
                            reply,
                            _busy: busy,
                        });
                        break;
                    }
                    let FrameRouteOp::UpdateFrame {
                        frame_id,
                        body,
                        actor,
                        ..
                    } = &*next_op
                    else {
                        unreachable!("eligible updates are update commands");
                    };
                    self.note_wait(queued_at);
                    match apply_frame_update(
                        &mut state,
                        &mut bursts,
                        frame_id,
                        body,
                        actor,
                        now_ms(),
                        burst_idle_ms,
                    ) {
                        Ok((done_steps, response, sent, _filed)) => {
                            steps.extend(done_steps);
                            messages.extend(sent);
                            entries.push(Entry {
                                op: *next_op,
                                headers,
                                body: response,
                                reply,
                                busy,
                                queued_at,
                            });
                        }
                        Err(failure) => {
                            let answer = route_failure(&headers, failure).await;
                            self.settle(busy, reply, answer);
                        }
                    }
                }
                other => {
                    deferred.push_back(other);
                    break;
                }
            }
        }
        let first_queued = entries
            .iter()
            .map(|entry| entry.queued_at)
            .min()
            .expect("at least one update");
        self.last_filed = None;
        let wrote = self
            .inner
            .database
            .write_owner_steps(
                Some((CANVAS_LOCK, &self.entry.canvas)),
                &steps,
                first_queued.into(),
            )
            .await;
        match wrote {
            Ok(_) => {
                let bytes = state.bytes();
                self.entry.bytes.store(bytes, Ordering::Release);
                self.entry.has_state.store(true, Ordering::Release);
                self.state = Some(state);
                self.bursts = bursts;
                self.grew = true;
                self.entry.room.committed(&messages);
                self.inner.emit_room_messages(&self.entry.canvas, &messages);
                for entry in entries {
                    let answer = match Json::from_text(entry.body) {
                        Ok(json) => json.changed_status(&entry.headers, StatusCode::OK).await,
                        Err(_) => {
                            error_response(
                                &entry.headers,
                                StatusCode::SERVICE_UNAVAILABLE,
                                EDIT_UNAVAILABLE,
                            )
                            .await
                        }
                    };
                    self.settle(entry.busy, entry.reply, answer);
                }
            }
            Err(error) if pool_wait(&*error) => {
                eprintln!(
                    "canvas {} edit waited too long for a connection",
                    self.entry.canvas
                );
                for entry in entries {
                    let answer = error_response(
                        &entry.headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                    self.settle(entry.busy, entry.reply, answer);
                }
            }
            // Postgres refused the batch before any COMMIT: nothing was kept.
            // Replay each edit alone, so that only the faulty one fails.
            Err(error)
                if entries.len() > 1 && error.downcast_ref::<tokio_postgres::Error>().is_some() =>
            {
                self.clear_state();
                for entry in entries {
                    let answer = self
                        .frame(entry.op, None, entry.headers, entry.queued_at)
                        .await;
                    self.settle(entry.busy, entry.reply, answer);
                }
            }
            Err(error) => {
                self.doubt(&*error);
                for entry in entries {
                    let answer = error_response(
                        &entry.headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                    self.settle(entry.busy, entry.reply, answer);
                }
            }
        }
    }

    async fn frame(
        &mut self,
        mut op: FrameRouteOp,
        streaming: Option<Result<bool, Failure>>,
        headers: HeaderMap,
        queued_at: Instant,
    ) -> Response {
        /* A frame edit moves `canvas.updated_at` too: compare first so a
        Node write is not hidden from the next design edit. */
        if self.state.is_some() && self.design_state_stale().await {
            self.clear_state();
        }
        if let Err(problem) = self.ensure_loaded(queued_at).await {
            return match problem {
                LoadProblem::Refused(repairs) => refusal_response(&headers, &repairs).await,
                LoadProblem::Missing => {
                    error_response(&headers, StatusCode::NOT_FOUND, op.missing_canvas_error()).await
                }
                LoadProblem::Unavailable => {
                    error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                        .await
                }
            };
        }
        let conflict_frame: Option<JsValue> = {
            let state = self.state.as_ref().expect("loaded canvas");
            let find = |frame_id: &str| state.frames.iter().find(|frame| frame.id == frame_id);
            match &op {
                FrameRouteOp::UpdateFrame {
                    frame_id, expected, ..
                }
                | FrameRouteOp::Delete {
                    frame_id, expected, ..
                } => {
                    let Some(frame) = find(frame_id) else {
                        return error_response(&headers, StatusCode::NOT_FOUND, "frame not found")
                            .await;
                    };
                    expected
                        .is_some_and(|expected| frame.updated_at != expected)
                        .then(|| frame_json(frame, None, ""))
                }
                FrameRouteOp::ApprovalRequest {
                    frame_id, expected, ..
                } => {
                    let Some(frame) = find(frame_id) else {
                        return error_response(&headers, StatusCode::NOT_FOUND, "frame not found")
                            .await;
                    };
                    (frame.updated_at != *expected).then(|| frame_json(frame, None, ""))
                }
                FrameRouteOp::RestoreRequest { frame_id, .. } => {
                    if find(frame_id).is_none() {
                        return error_response(&headers, StatusCode::NOT_FOUND, "frame not found")
                            .await;
                    }
                    None
                }
                _ => None,
            }
        };
        if let Some(frame) = conflict_frame {
            return frame_conflict_response(&headers, frame).await;
        }
        if let FrameRouteOp::ApprovalRequest {
            frame_id,
            expected: _,
            status_id,
            legacy_status,
            user_id,
            user_name,
            actor,
        } = op
        {
            let rows = match self
                .inner
                .database
                .owned_rows(FRAME_STATUSES, &[self.entry.canvas.as_str()])
                .await
            {
                Ok(rows) => rows,
                Err(error) => {
                    eprintln!(
                        "canvas {} edit failed: {}",
                        self.entry.canvas,
                        reasons(&*error)
                    );
                    return error_response(
                        &headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                }
            };
            let raw = match rows.first() {
                Some(row) => match row.try_get::<_, Option<String>>("frame_statuses") {
                    Ok(value) => value,
                    Err(error) => {
                        eprintln!(
                            "canvas {} edit failed: {}",
                            self.entry.canvas,
                            reasons(&error)
                        );
                        return error_response(
                            &headers,
                            StatusCode::SERVICE_UNAVAILABLE,
                            EDIT_UNAVAILABLE,
                        )
                        .await;
                    }
                },
                None => None,
            };
            let statuses = statuses_from_db(raw);
            let Some(target) =
                requested_status(&statuses, status_id.as_deref(), legacy_status.as_deref())
            else {
                return error_response(
                    &headers,
                    StatusCode::BAD_REQUEST,
                    "statusId must be one of this canvas’s frame statuses",
                )
                .await;
            };
            if is_sign_off(target.3)
                && let Some(streaming) = streaming
            {
                match streaming {
                    Ok(true) => {
                        return error_response(
                            &headers,
                            StatusCode::CONFLICT,
                            "Wait for the design to finish before approving it.",
                        )
                        .await;
                    }
                    Ok(false) => {}
                    Err(error) => {
                        eprintln!(
                            "canvas {} edit failed, streaming state unknown: {}",
                            self.entry.canvas,
                            reasons(&*error)
                        );
                        return error_response(
                            &headers,
                            StatusCode::SERVICE_UNAVAILABLE,
                            EDIT_UNAVAILABLE,
                        )
                        .await;
                    }
                }
            }
            op = FrameRouteOp::Approval {
                frame_id,
                statuses,
                target,
                user_id,
                user_name,
                actor,
            };
        }
        if let FrameRouteOp::RestoreRequest {
            frame_id,
            version_id,
            actor,
        } = op
        {
            let rows = match self
                .inner
                .database
                .owned_rows(FRAME_VERSION, &[version_id.as_str(), frame_id.as_str()])
                .await
            {
                Ok(rows) => rows,
                Err(error) => {
                    eprintln!(
                        "canvas {} edit failed: {}",
                        self.entry.canvas,
                        reasons(&*error)
                    );
                    return error_response(
                        &headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                }
            };
            let Some(row) = rows.first() else {
                return error_response(&headers, StatusCode::NOT_FOUND, "version not found").await;
            };
            let parsed = (|| -> Result<FrameVersionData, Failure> {
                Ok(FrameVersionData {
                    html: column(row, "html")?,
                    width: column(row, "width")?,
                    height: column(row, "height")?,
                })
            })();
            let version = match parsed {
                Ok(version) => version,
                Err(error) => {
                    eprintln!(
                        "canvas {} edit failed: {}",
                        self.entry.canvas,
                        reasons(&*error)
                    );
                    return error_response(
                        &headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                }
            };
            op = FrameRouteOp::Restore {
                frame_id,
                version,
                actor,
            };
        }
        let pending_needed = match &op {
            FrameRouteOp::UpdateFrame { body, .. } => ["html", "width", "height"]
                .iter()
                .any(|field| body.get(*field).is_some()),
            FrameRouteOp::RestoreRequest { .. } | FrameRouteOp::Restore { .. } => true,
            _ => false,
        };
        // Pending versions only protect a version from the 50-per-frame purge.
        let may_purge = self.state.as_ref().is_some_and(|state| {
            op.pending_frame().is_some_and(|frame_id| {
                state
                    .versions
                    .iter()
                    .filter(|version| version.frame_id == frame_id)
                    .count()
                    >= 50
            })
        });
        if pending_needed
            && may_purge
            && let Some(frame_id) = op.pending_frame().map(str::to_owned)
            && let Err(error) = self.refresh_pending(&frame_id).await
        {
            eprintln!(
                "canvas {} edit failed: {}",
                self.entry.canvas,
                reasons(&*error)
            );
            return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                .await;
        }
        let now = now_ms();
        let burst_idle_ms = self.inner.burst_idle_ms;
        self.last_filed = None;
        let mut held: Option<(CanvasState, HashMap<String, Burst>)> = None;
        let applied = match &op {
            FrameRouteOp::UpdateFrame {
                frame_id,
                body: patch,
                actor,
                ..
            } => {
                let mut state = self.state.take().expect("loaded canvas");
                let mut bursts = std::mem::take(&mut self.bursts);
                match apply_frame_update(
                    &mut state,
                    &mut bursts,
                    frame_id,
                    patch,
                    actor,
                    now,
                    burst_idle_ms,
                ) {
                    Ok((steps, body, messages, filed_version)) => {
                        held = Some((state, bursts));
                        Ok((steps, body, messages, filed_version))
                    }
                    Err(failure) => {
                        held = None;
                        Err(failure)
                    }
                }
            }
            _ => {
                let state = self.state.as_ref().expect("loaded canvas");
                apply_frame_route(state, &self.bursts, &op, now, burst_idle_ms).map(
                    |RouteApplied {
                         state,
                         bursts,
                         steps,
                         body,
                         messages,
                         filed_version,
                     }| {
                        held = Some((state, bursts));
                        (steps, body, messages, filed_version)
                    },
                )
            }
        };
        let (steps, body, messages, filed_version) = match applied {
            Ok(applied) => applied,
            Err(RouteFailure::Invalid(message)) => {
                return error_response(&headers, StatusCode::BAD_REQUEST, message).await;
            }
            Err(RouteFailure::Conflict(message)) => {
                return error_response(&headers, StatusCode::CONFLICT, message).await;
            }
            Err(RouteFailure::FrameNotFound) => {
                return error_response(&headers, StatusCode::NOT_FOUND, "frame not found").await;
            }
            Err(RouteFailure::Random) => {
                eprintln!("canvas {} edit failed: no random id", self.entry.canvas);
                return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                    .await;
            }
        };
        if !steps.is_empty() {
            match self
                .inner
                .database
                .write_owner_steps(
                    Some((CANVAS_LOCK, &self.entry.canvas)),
                    &steps,
                    queued_at.into(),
                )
                .await
            {
                Ok(_) => {
                    let (next_state, next_bursts) = held.expect("next state");
                    let bytes = next_state.bytes();
                    self.entry.bytes.store(bytes, Ordering::Release);
                    self.entry.has_state.store(true, Ordering::Release);
                    self.state = Some(next_state);
                    self.bursts = next_bursts;
                    self.grew = true;
                    self.last_filed = filed_version;
                    self.entry.room.committed(&messages);
                    self.inner.emit_room_messages(&self.entry.canvas, &messages);
                }
                Err(error) if pool_wait(&*error) => {
                    eprintln!(
                        "canvas {} edit waited too long for a connection",
                        self.entry.canvas
                    );
                    return error_response(
                        &headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                }
                Err(error) => {
                    self.doubt(&*error);
                    return error_response(
                        &headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                }
            }
        } else if let Some((next_state, next_bursts)) = held {
            self.state = Some(next_state);
            self.bursts = next_bursts;
        }
        match Json::from_text(body) {
            Ok(json) => json.changed_status(&headers, StatusCode::OK).await,
            Err(_) => {
                error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE).await
            }
        }
    }

    async fn with_before_version(&self, response: Response) -> Response {
        let Some(version) = self.last_filed.clone() else {
            return response;
        };
        let (parts, body) = response.into_parts();
        let Ok(bytes) = axum::body::to_bytes(body, 16 * 1024 * 1024).await else {
            return Response::from_parts(parts, axum::body::Body::empty());
        };
        let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            return Response::from_parts(parts, axum::body::Body::from(bytes));
        };
        if let Some(map) = value.as_object_mut() {
            map.insert(
                "beforeVersionId".to_owned(),
                serde_json::Value::String(version),
            );
        }
        let text = serde_json::to_string(&value).unwrap_or_default();
        axum::http::Response::builder()
            .status(parts.status)
            .header(
                axum::http::header::CONTENT_TYPE,
                "application/json; charset=utf-8",
            )
            .body(axum::body::Body::from(text))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
    }

    async fn load_failure(
        &self,
        problem: LoadProblem,
        headers: &HeaderMap,
        missing: &'static str,
    ) -> Response {
        match problem {
            LoadProblem::Refused(repairs) => refusal_response(headers, &repairs).await,
            LoadProblem::Missing => error_response(headers, StatusCode::NOT_FOUND, missing).await,
            LoadProblem::Unavailable => {
                error_response(headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE).await
            }
        }
    }

    async fn agent(&mut self, edit: AgentEdit, headers: HeaderMap, queued_at: Instant) -> Response {
        let actor = edit.actor;
        match edit.op {
            AgentOp::CreateFrame { body } => {
                self.frame(
                    FrameRouteOp::Create { body, actor },
                    None,
                    headers,
                    queued_at,
                )
                .await
            }
            AgentOp::UpdateFrame { frame_id, body } => {
                let response = self
                    .frame(
                        FrameRouteOp::UpdateFrame {
                            frame_id,
                            expected: None,
                            body,
                            actor,
                        },
                        None,
                        headers,
                        queued_at,
                    )
                    .await;
                self.with_before_version(response).await
            }
            AgentOp::EditHtml {
                frame_id,
                find,
                replace,
            } => {
                if self.state.is_some() && self.design_state_stale().await {
                    self.clear_state();
                }
                if let Err(problem) = self.ensure_loaded(queued_at).await {
                    return self
                        .load_failure(problem, &headers, "frame not found")
                        .await;
                }
                let Some(frame) = self
                    .state
                    .as_ref()
                    .and_then(|state| state.frames.iter().find(|frame| frame.id == frame_id))
                    .cloned()
                else {
                    return error_response(&headers, StatusCode::NOT_FOUND, "frame not found")
                        .await;
                };
                let html = match replace_once(&frame.html, &find, &replace) {
                    Ok(html) => html,
                    Err(message) => {
                        return error_message(&headers, StatusCode::BAD_REQUEST, &message).await;
                    }
                };
                let mut body = serde_json::Map::new();
                body.insert("html".to_owned(), serde_json::Value::String(html));
                let response = self
                    .frame(
                        FrameRouteOp::UpdateFrame {
                            frame_id,
                            expected: Some(frame.updated_at),
                            body: serde_json::Value::Object(body),
                            actor,
                        },
                        None,
                        headers,
                        queued_at,
                    )
                    .await;
                self.with_before_version(response).await
            }
            AgentOp::DeleteFrame { frame_id } => {
                self.frame(
                    FrameRouteOp::Delete {
                        frame_id,
                        expected: None,
                        actor,
                    },
                    None,
                    headers,
                    queued_at,
                )
                .await
            }
            AgentOp::SetPages { body } => {
                self.design(DesignOp::SetPages { body, actor }, headers, queued_at)
                    .await
            }
            AgentOp::CreateTokens { inputs } => {
                self.design(DesignOp::CreateTokens { inputs, actor }, headers, queued_at)
                    .await
            }
            AgentOp::UpdateToken { name, body } => {
                self.design(
                    DesignOp::UpdateToken { name, body, actor },
                    headers,
                    queued_at,
                )
                .await
            }
            AgentOp::DeleteToken { name } => {
                self.design(DesignOp::DeleteToken { name, actor }, headers, queued_at)
                    .await
            }
            AgentOp::SetTokenThemes { body } => {
                self.design(DesignOp::SetTokenThemes { body, actor }, headers, queued_at)
                    .await
            }
            AgentOp::CreateComment { frame_id, body } => {
                let op = match frame_id {
                    Some(frame_id) => ContentOp::CreateFrameComment {
                        frame_id,
                        body,
                        actor: actor.clone(),
                        user_id: String::new(),
                        streaming: false,
                        mentioned: None,
                        mentions: Vec::new(),
                    },
                    None => ContentOp::CreateCanvasComment {
                        body,
                        user_name: actor.name.clone(),
                        user_id: String::new(),
                        actor_kind: actor.kind,
                        mentioned: None,
                        mentions: Vec::new(),
                    },
                };
                self.content(op, headers, queued_at).await
            }
            AgentOp::ReplyComment { comment_id, body } => {
                self.content(
                    ContentOp::Reply {
                        comment_id,
                        body,
                        user_name: actor.name.clone(),
                        user_id: String::new(),
                        actor_kind: actor.kind,
                        mentioned: None,
                        mentions: Vec::new(),
                    },
                    headers,
                    queued_at,
                )
                .await
            }
            AgentOp::LintFrame { frame_id, lint } => {
                self.frame(
                    FrameRouteOp::Lint {
                        frame_id,
                        lint,
                        actor,
                    },
                    None,
                    headers,
                    queued_at,
                )
                .await
            }
        }
    }

    async fn frame_read(
        &mut self,
        frame_id: &str,
        headers: HeaderMap,
        queued_at: Instant,
    ) -> Response {
        match self.ensure_loaded(queued_at).await {
            Ok(()) => {
                let Some(frame) = self
                    .state
                    .as_ref()
                    .expect("loaded canvas")
                    .frames
                    .iter()
                    .find(|frame| frame.id == frame_id)
                else {
                    return error_response(&headers, StatusCode::NOT_FOUND, "frame not found")
                        .await;
                };
                let body = frame_json(frame, None, "").to_json();
                match Json::from_text(body) {
                    Ok(json) => json.answer_status(&headers, StatusCode::OK).await,
                    Err(_) => {
                        error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, LOAD_UNAVAILABLE)
                            .await
                    }
                }
            }
            Err(LoadProblem::Refused(repairs)) => refusal_response(&headers, &repairs).await,
            Err(LoadProblem::Missing) => {
                error_response(&headers, StatusCode::NOT_FOUND, "frame not found").await
            }
            Err(LoadProblem::Unavailable) => {
                error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, LOAD_UNAVAILABLE).await
            }
        }
    }

    async fn design(&mut self, op: DesignOp, headers: HeaderMap, queued_at: Instant) -> Response {
        let is_read = op.is_read();
        let mut refreshed = false;
        loop {
            if let Err(problem) = self.ensure_loaded(queued_at).await {
                return match problem {
                    LoadProblem::Refused(repairs) => refusal_response(&headers, &repairs).await,
                    LoadProblem::Missing => {
                        error_response(&headers, StatusCode::NOT_FOUND, "not found").await
                    }
                    LoadProblem::Unavailable => {
                        error_response(
                            &headers,
                            StatusCode::SERVICE_UNAVAILABLE,
                            if is_read {
                                LOAD_UNAVAILABLE
                            } else {
                                EDIT_UNAVAILABLE
                            },
                        )
                        .await
                    }
                };
            }
            if is_read || refreshed || !self.design_state_stale().await {
                break;
            }
            /* A Node-owned route may have written frames or pages since this
            actor loaded: read the canvas again before this edit. */
            refreshed = true;
            self.clear_state();
        }
        let now = now_ms();
        let state = self.state.as_ref().expect("loaded canvas").clone();
        let outcome =
            tokio::task::spawn_blocking(move || apply_design_route(state, &op, now)).await;
        let outcome = match outcome {
            Ok(outcome) => outcome,
            Err(error) => {
                eprintln!("canvas {} design edit failed: {}", self.entry.canvas, error);
                return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                    .await;
            }
        };
        let applied = match outcome {
            Ok(applied) => applied,
            Err(DesignFailure::Invalid(message)) => {
                return error_message(&headers, StatusCode::BAD_REQUEST, &message).await;
            }
            Err(DesignFailure::NotFound(message)) => {
                return error_message(&headers, StatusCode::NOT_FOUND, message).await;
            }
            Err(DesignFailure::PagesStale(pages)) => {
                let body = JsValue::object(vec![
                    (
                        "error",
                        JsValue::from("Pages changed since you opened them. Please try again."),
                    ),
                    ("pages", pages),
                ]);
                return match Json::from_text(body.to_json()) {
                    Ok(json) => json.changed_status(&headers, StatusCode::CONFLICT).await,
                    Err(_) => StatusCode::CONFLICT.into_response(),
                };
            }
            Err(DesignFailure::Random) => {
                eprintln!(
                    "canvas {} design edit failed: no random id",
                    self.entry.canvas
                );
                return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                    .await;
            }
        };
        if !applied.steps.is_empty() {
            match self
                .inner
                .database
                .write_owner_steps(
                    Some((CANVAS_LOCK, &self.entry.canvas)),
                    &applied.steps,
                    queued_at.into(),
                )
                .await
            {
                Ok(_) => {
                    let bytes = applied.state.bytes();
                    self.entry.bytes.store(bytes, Ordering::Release);
                    self.entry.has_state.store(true, Ordering::Release);
                    self.state = Some(applied.state);
                    self.grew = true;
                    if let Some(sync) = &applied.sync {
                        self.inner.sync_event(sync).await;
                    }
                    if !applied.thumbs.is_empty() {
                        let inner = Arc::clone(&self.inner);
                        let thumbs = applied.thumbs;
                        tokio::spawn(async move { inner.invalidate_thumbs(&thumbs).await });
                    }
                    self.entry.room.committed(&applied.messages);
                    self.inner
                        .emit_room_messages(&self.entry.canvas, &applied.messages);
                }
                Err(error) if pool_wait(&*error) => {
                    eprintln!(
                        "canvas {} edit waited too long for a connection",
                        self.entry.canvas
                    );
                    return error_response(
                        &headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                }
                Err(error) => {
                    self.doubt(&*error);
                    return error_response(
                        &headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                }
            }
        }
        if applied.kind == TokenKind::Json {
            json_answer(&headers, applied.body, is_read).await
        } else {
            text_answer(&headers, applied.kind, applied.body, is_read).await
        }
    }

    async fn content(&mut self, op: ContentOp, headers: HeaderMap, queued_at: Instant) -> Response {
        if !op.needs_state() {
            return self.content_media(op, &headers, queued_at).await;
        }
        let is_read = op.is_read();
        let unavailable = if is_read {
            LOAD_UNAVAILABLE
        } else {
            EDIT_UNAVAILABLE
        };
        let mut refreshed = false;
        loop {
            if let Err(problem) = self.ensure_loaded(queued_at).await {
                return match problem {
                    LoadProblem::Refused(repairs) => refusal_response(&headers, &repairs).await,
                    LoadProblem::Missing => {
                        error_response(&headers, StatusCode::NOT_FOUND, "not found").await
                    }
                    LoadProblem::Unavailable => {
                        error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, unavailable).await
                    }
                };
            }
            if refreshed || (!self.design_state_stale().await && !self.content_state_stale().await)
            {
                break;
            }
            refreshed = true;
            self.clear_state();
        }
        let now = now_ms();
        let state = self.state.as_ref().expect("loaded canvas").clone();
        let outcome =
            tokio::task::spawn_blocking(move || apply_content_route(state, &op, now)).await;
        let outcome = match outcome {
            Ok(outcome) => outcome,
            Err(error) => {
                eprintln!(
                    "canvas {} content route failed: {}",
                    self.entry.canvas, error
                );
                return error_response(&headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                    .await;
            }
        };
        let ContentApplied {
            state,
            steps,
            body,
            kind,
            messages,
            sync,
        } = match outcome {
            Ok(applied) => applied,
            Err(failure) => return content_failure(&headers, failure).await,
        };
        if !steps.is_empty() {
            match self
                .inner
                .database
                .write_owner_steps(
                    Some((CANVAS_LOCK, &self.entry.canvas)),
                    &steps,
                    queued_at.into(),
                )
                .await
            {
                Ok(_) => {
                    if let Some(next_state) = state {
                        let bytes = next_state.bytes();
                        self.entry.bytes.store(bytes, Ordering::Release);
                        self.entry.has_state.store(true, Ordering::Release);
                        self.state = Some(next_state);
                        self.grew = true;
                    }
                    for sync in &sync {
                        self.inner.sync_event(sync).await;
                    }
                    self.entry.room.committed(&messages);
                    self.inner.emit_room_messages(&self.entry.canvas, &messages);
                }
                Err(error) if pool_wait(&*error) => {
                    eprintln!(
                        "canvas {} content edit waited too long for a connection",
                        self.entry.canvas
                    );
                    return error_response(
                        &headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                }
                Err(error) => {
                    self.doubt(&*error);
                    return error_response(
                        &headers,
                        StatusCode::SERVICE_UNAVAILABLE,
                        EDIT_UNAVAILABLE,
                    )
                    .await;
                }
            }
        } else {
            for sync in &sync {
                self.inner.sync_event(sync).await;
            }
        }
        match kind {
            ContentKind::Json { read } => json_answer(&headers, body, read).await,
            ContentKind::Markdown => text_answer(&headers, TokenKind::Markdown, body, true).await,
        }
    }

    async fn content_media(
        &mut self,
        op: ContentOp,
        headers: &HeaderMap,
        queued_at: Instant,
    ) -> Response {
        match op {
            ContentOp::ListMedia { page_id } => {
                let rows = match self
                    .inner
                    .database
                    .owned_rows(media_list_sql(), &[&self.entry.canvas, &page_id])
                    .await
                {
                    Ok(rows) => rows,
                    Err(error) => {
                        eprintln!(
                            "canvas {} media list failed: {}",
                            self.entry.canvas,
                            reasons(&*error)
                        );
                        return error_response(
                            headers,
                            StatusCode::SERVICE_UNAVAILABLE,
                            LOAD_UNAVAILABLE,
                        )
                        .await;
                    }
                };
                let mut media = Vec::with_capacity(rows.len());
                for row in &rows {
                    let Some(value) = media_row_json(row) else {
                        return error_response(
                            headers,
                            StatusCode::SERVICE_UNAVAILABLE,
                            LOAD_UNAVAILABLE,
                        )
                        .await;
                    };
                    media.push(value);
                }
                let body = JsValue::object(vec![("media", JsValue::Array(media))]).to_json();
                json_answer(headers, body, true).await
            }
            ContentOp::SaveMedia {
                page_id,
                asset_id,
                body,
            } => {
                let Some(parsed) = parse_media_body(&body) else {
                    return error_message(
                        headers,
                        StatusCode::BAD_REQUEST,
                        "not a valid scene_media body",
                    )
                    .await;
                };
                let now = now_ms();
                let id = match random_id::<10>() {
                    Ok(id) => id,
                    Err(_) => {
                        return error_response(
                            headers,
                            StatusCode::SERVICE_UNAVAILABLE,
                            EDIT_UNAVAILABLE,
                        )
                        .await;
                    }
                };
                let step =
                    media_save_step(&id, &self.entry.canvas, &page_id, &asset_id, &parsed, now);
                let result = self
                    .inner
                    .database
                    .write_owner_steps(
                        Some((CANVAS_LOCK, &self.entry.canvas)),
                        &[step],
                        queued_at.into(),
                    )
                    .await;
                match result {
                    Ok(rows) => {
                        let Some(row) = rows.first().and_then(|rows| rows.first()) else {
                            return error_response(
                                headers,
                                StatusCode::SERVICE_UNAVAILABLE,
                                EDIT_UNAVAILABLE,
                            )
                            .await;
                        };
                        let stored = (
                            row.try_get::<_, String>("id"),
                            row.try_get::<_, i64>("created_at"),
                        );
                        let (Ok(stored_id), Ok(created_at)) = stored else {
                            return error_response(
                                headers,
                                StatusCode::SERVICE_UNAVAILABLE,
                                EDIT_UNAVAILABLE,
                            )
                            .await;
                        };
                        let media = parsed.response_json(
                            &stored_id,
                            &self.entry.canvas,
                            &page_id,
                            &asset_id,
                            created_at,
                            now,
                        );
                        let body = JsValue::object(vec![("media", media)]).to_json();
                        json_answer(headers, body, false).await
                    }
                    Err(error) if pool_wait(&*error) => {
                        eprintln!(
                            "canvas {} media edit waited too long for a connection",
                            self.entry.canvas
                        );
                        error_response(headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                            .await
                    }
                    Err(error) => {
                        self.doubt(&*error);
                        error_response(headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                            .await
                    }
                }
            }
            ContentOp::DeleteMedia { page_id, media_id } => {
                let step = media_delete_step(&self.entry.canvas, &media_id, &page_id);
                let result = self
                    .inner
                    .database
                    .write_owner_steps(
                        Some((CANVAS_LOCK, &self.entry.canvas)),
                        &[step],
                        queued_at.into(),
                    )
                    .await;
                match result {
                    Ok(rows) => {
                        if rows.first().is_none_or(|rows| rows.is_empty()) {
                            return error_message(
                                headers,
                                StatusCode::NOT_FOUND,
                                "no such media row",
                            )
                            .await;
                        }
                        let body = JsValue::object(vec![("ok", JsValue::Bool(true))]).to_json();
                        json_answer(headers, body, false).await
                    }
                    Err(error) if pool_wait(&*error) => {
                        eprintln!(
                            "canvas {} media delete waited too long for a connection",
                            self.entry.canvas
                        );
                        error_response(headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                            .await
                    }
                    Err(error) => {
                        self.doubt(&*error);
                        error_response(headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE)
                            .await
                    }
                }
            }
            _ => unreachable!("state routes are not media routes"),
        }
    }

    async fn edit(&mut self, edit: ParsedEdit, queued_at: Instant) -> Response {
        if let Err(problem) = self.ensure_loaded(queued_at).await {
            return match problem {
                LoadProblem::Refused(repairs) => refusal(&repairs).await,
                LoadProblem::Missing => said(StatusCode::NOT_FOUND, "not found").await,
                LoadProblem::Unavailable => {
                    said(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "the edit was not saved, try again",
                    )
                    .await
                }
            };
        }
        // Node writes run_frames: what is kept is read again at each save.
        if let Some(frame) = edit.version_frame() {
            match self
                .inner
                .database
                .owned_rows(PENDING_OF_FRAME, &[frame])
                .await
            {
                Ok(rows) => {
                    let mut kept = HashSet::new();
                    for row in &rows {
                        let id: Option<String> = match row.try_get("before_version_id") {
                            Ok(id) => id,
                            Err(error) => {
                                eprintln!(
                                    "canvas {} edit failed: {}",
                                    self.entry.canvas,
                                    reasons(&error)
                                );
                                return said(
                                    StatusCode::SERVICE_UNAVAILABLE,
                                    "the edit was not saved, try again",
                                )
                                .await;
                            }
                        };
                        if let Some(id) = id {
                            kept.insert(id);
                        }
                    }
                    let state = self.state.as_mut().expect("loaded canvas");
                    if kept.is_empty() {
                        state.pending_versions.remove(frame);
                    } else {
                        state.pending_versions.insert(frame.to_owned(), kept);
                    }
                }
                Err(error) => {
                    eprintln!(
                        "canvas {} edit failed: {}",
                        self.entry.canvas,
                        reasons(&*error)
                    );
                    return said(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "the edit was not saved, try again",
                    )
                    .await;
                }
            }
        }
        let state = self.state.as_ref().expect("loaded canvas");
        let (next, steps) = match apply_on_state(state, &edit) {
            Ok(applied) => applied,
            Err(ApplyError::Invalid(message)) => {
                return said(StatusCode::BAD_REQUEST, message).await;
            }
            Err(ApplyError::NotFound) => {
                return said(StatusCode::NOT_FOUND, "not found").await;
            }
        };
        if !steps.is_empty() {
            match self
                .inner
                .database
                .write_owner_steps(
                    Some((CANVAS_LOCK, &self.entry.canvas)),
                    &steps,
                    queued_at.into(),
                )
                .await
            {
                Ok(rows) => {
                    if edit.saves_comment() && rows.first().is_none_or(Vec::is_empty) {
                        return said(StatusCode::CONFLICT, "comment belongs to another canvas")
                            .await;
                    }
                }
                Err(error) if edit_creates_frame(&edit) && frame_id_taken(&error) => {
                    // The transaction rolled back on a taken id: a refusal, not a doubt.
                    return said(StatusCode::BAD_REQUEST, "frame already exists").await;
                }
                Err(error) if pool_wait(&*error) => {
                    // No connection was taken: nothing was sent, the state stays good.
                    eprintln!(
                        "canvas {} edit waited too long for a connection",
                        self.entry.canvas
                    );
                    return said(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "the edit was not saved, try again",
                    )
                    .await;
                }
                Err(error) => {
                    self.doubt(&*error);
                    return said(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "the edit was not saved, try again",
                    )
                    .await;
                }
            }
        }
        let bytes = next.bytes();
        self.entry.bytes.store(bytes, Ordering::Release);
        self.entry.has_state.store(true, Ordering::Release);
        self.state = Some(next);
        self.grew = true;
        done().await
    }

    async fn read(
        &mut self,
        page: Option<&str>,
        role: &'static str,
        queued_at: Instant,
    ) -> OwnerCanvasRead {
        match self.ensure_loaded(queued_at).await {
            Ok(()) => match self
                .state
                .as_ref()
                .expect("loaded canvas")
                .answer(page, role)
            {
                canvas_state::CanvasAnswer::Answer(text) => OwnerCanvasRead::Answer(text),
                canvas_state::CanvasAnswer::PageNotFound => OwnerCanvasRead::PageNotFound,
            },
            Err(LoadProblem::Refused(repairs)) => OwnerCanvasRead::Refused(repairs),
            Err(LoadProblem::Missing) => OwnerCanvasRead::Missing,
            Err(LoadProblem::Unavailable) => OwnerCanvasRead::Unavailable,
        }
    }

    async fn comments(&mut self, queued_at: Instant) -> OwnerCommentsRead {
        match self.ensure_loaded(queued_at).await {
            Ok(()) => OwnerCommentsRead::Answer(
                self.state.as_ref().expect("loaded canvas").comments_json(),
            ),
            Err(LoadProblem::Refused(repairs)) => OwnerCommentsRead::Refused(repairs),
            Err(LoadProblem::Missing) => OwnerCommentsRead::Missing,
            Err(LoadProblem::Unavailable) => OwnerCommentsRead::Unavailable,
        }
    }

    async fn chat_snapshot(&mut self, queued_at: Instant) -> OwnerChatRead {
        let mut refreshed = false;
        loop {
            if let Err(problem) = self.ensure_loaded(queued_at).await {
                return match problem {
                    LoadProblem::Refused(repairs) => OwnerChatRead::Refused(repairs),
                    LoadProblem::Missing => OwnerChatRead::Missing,
                    LoadProblem::Unavailable => OwnerChatRead::Unavailable,
                };
            }
            if refreshed || (!self.design_state_stale().await && !self.content_state_stale().await)
            {
                break;
            }
            refreshed = true;
            self.clear_state();
        }
        OwnerChatRead::State(Box::new(
            self.state.as_ref().expect("loaded canvas").clone(),
        ))
    }
}

/// Read-only check of every canvas before CANVAS_OWNER=rust flips ownership:
/// returns the total and the canvases Rust would refuse (or could not read).
pub async fn preflight(
    database: &Database,
    base_url: &str,
) -> Result<(usize, Vec<(String, String)>), Failure> {
    let rows = database.owned_rows(PREFLIGHT_IDS, &[]).await?;
    let mut refused = Vec::new();
    for row in &rows {
        let id: String = row.try_get("id")?;
        match load_canvas(database, &id, base_url).await {
            Ok(LoadedCanvas::State(_)) => {}
            Ok(LoadedCanvas::Refused(repairs)) => {
                refused.push((id, refusal_json_text(&repairs)));
            }
            Ok(LoadedCanvas::Missing) => {}
            Err(error) => refused.push((id, reasons(&*error))),
        }
    }
    Ok((rows.len(), refused))
}

async fn load_canvas(
    database: &Database,
    canvas: &str,
    base_url: &str,
) -> Result<LoadedCanvas, Failure> {
    let statements: [(&str, &[&str]); 21] = [
        (CANVAS, &[canvas]),
        (FRAMES, &[canvas]),
        (FRAME_HTML, &[canvas]),
        (MEMBERS, &[canvas]),
        (REFERENCES, &[canvas]),
        (COMPONENTS, &[canvas]),
        (GUIDELINES, &[canvas]),
        (SKILLS, &[canvas]),
        (COMPOSITIONS, &[canvas]),
        (TOKENS, &[canvas]),
        (REVIEWS, &[canvas]),
        (COMMENTS, &[canvas]),
        (LIBRARY, &[canvas]),
        (LIBRARY_COUNTS, &[canvas]),
        (VERSIONS, &[canvas]),
        (LATEST_VERSIONS, &[canvas]),
        (PENDING_VERSIONS, &[canvas]),
        (FONTS, &[canvas]),
        (CHAT, &[canvas]),
        (TASKS, &[canvas]),
        (FEEDBACK, &[canvas]),
    ];
    let rows = database.owned_snapshot(&statements).await?;
    match parse_base(&rows[..14], true)? {
        LoadedCanvas::State(mut state) => {
            attach_history(&mut state, &rows[14], &rows[15], &rows[16])?;
            attach_fonts(&mut state, &rows[17], base_url)?;
            attach_chat(&mut state, &rows[18])?;
            crate::canvas_tasks::attach_tasks(&mut state, &rows[19])?;
            crate::canvas_feedback::attach_feedback(&mut state, &rows[20])?;
            Ok(LoadedCanvas::State(state))
        }
        LoadedCanvas::Refused(repairs) => Ok(LoadedCanvas::Refused(repairs)),
        LoadedCanvas::Missing => Ok(LoadedCanvas::Missing),
    }
}

async fn said(status: StatusCode, message: &'static str) -> Response {
    match Json::of(&Said { error: message }).await {
        Ok(json) => json.answer_status(&HeaderMap::new(), status).await,
        Err(_) => status.into_response(),
    }
}

async fn refusal(repairs: &Repairs) -> Response {
    match Json::from_text(refusal_json_text(repairs)) {
        Ok(json) => {
            json.answer_status(&HeaderMap::new(), StatusCode::CONFLICT)
                .await
        }
        Err(_) => StatusCode::CONFLICT.into_response(),
    }
}

async fn done() -> Response {
    match Json::of(&Done { ok: true }).await {
        Ok(json) => json.answer_status(&HeaderMap::new(), StatusCode::OK).await,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

async fn route_failure(headers: &HeaderMap, failure: RouteFailure) -> Response {
    match failure {
        RouteFailure::Invalid(message) => {
            error_response(headers, StatusCode::BAD_REQUEST, message).await
        }
        RouteFailure::Conflict(message) => {
            error_response(headers, StatusCode::CONFLICT, message).await
        }
        RouteFailure::FrameNotFound => {
            error_response(headers, StatusCode::NOT_FOUND, "frame not found").await
        }
        RouteFailure::Random => {
            eprintln!("canvas edit failed: no random id");
            error_response(headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE).await
        }
    }
}

pub(crate) async fn error_response(
    headers: &HeaderMap,
    status: StatusCode,
    message: &'static str,
) -> Response {
    let body = JsValue::object(vec![("error", JsValue::from(message))]).to_json();
    match Json::from_text(body) {
        Ok(json) => json.changed_status(headers, status).await,
        Err(_) => status.into_response(),
    }
}

pub(crate) async fn error_message(
    headers: &HeaderMap,
    status: StatusCode,
    message: &str,
) -> Response {
    let body = JsValue::object(vec![("error", JsValue::from(message))]).to_json();
    match Json::from_text(body) {
        Ok(json) => json.changed_status(headers, status).await,
        Err(_) => status.into_response(),
    }
}

async fn content_failure(headers: &HeaderMap, failure: ContentFailure) -> Response {
    match failure {
        ContentFailure::Invalid(message) => {
            error_message(headers, StatusCode::BAD_REQUEST, &message).await
        }
        ContentFailure::NotFound(message) => {
            error_message(headers, StatusCode::NOT_FOUND, &message).await
        }
        ContentFailure::Forbidden(message) => {
            error_message(headers, StatusCode::FORBIDDEN, &message).await
        }
        ContentFailure::Conflict(message) => {
            error_message(headers, StatusCode::CONFLICT, &message).await
        }
        ContentFailure::Unavailable(message) => {
            error_message(headers, StatusCode::SERVICE_UNAVAILABLE, &message).await
        }
        ContentFailure::Random => {
            eprintln!("canvas content route failed: no random id");
            error_response(headers, StatusCode::SERVICE_UNAVAILABLE, EDIT_UNAVAILABLE).await
        }
    }
}

pub(crate) async fn error_with_role(
    headers: &HeaderMap,
    message: &'static str,
    role: &'static str,
) -> Response {
    let body = JsValue::object(vec![
        ("error", JsValue::from(message)),
        ("role", JsValue::from(role)),
    ])
    .to_json();
    match Json::from_text(body) {
        Ok(json) => json.changed_status(headers, StatusCode::FORBIDDEN).await,
        Err(_) => StatusCode::FORBIDDEN.into_response(),
    }
}

pub(crate) async fn refusal_response(headers: &HeaderMap, repairs: &Repairs) -> Response {
    match Json::from_text(refusal_json_text(repairs)) {
        Ok(json) => json.changed_status(headers, StatusCode::CONFLICT).await,
        Err(_) => StatusCode::CONFLICT.into_response(),
    }
}

pub(crate) async fn frame_conflict_response(headers: &HeaderMap, frame: JsValue) -> Response {
    let body = JsValue::object(vec![
        (
            "error",
            JsValue::from("The frame changed while you were editing. Please try again."),
        ),
        ("frame", frame),
    ])
    .to_json();
    match Json::from_text(body) {
        Ok(json) => json.changed_status(headers, StatusCode::CONFLICT).await,
        Err(_) => StatusCode::CONFLICT.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn owner_with(idle: Duration) -> CanvasOwner {
        let database = Database::new("postgres://u@127.0.0.1:1/db", None)
            .map(Arc::new)
            .expect("database");
        CanvasOwner::new(database, PathBuf::from("versions"), idle)
    }

    fn add_entry(
        owner: &CanvasOwner,
        canvas: &str,
        bytes: usize,
    ) -> mpsc::UnboundedReceiver<Command> {
        let (sender, receiver) = mpsc::unbounded_channel();
        let entry = Arc::new(CanvasEntry::new(canvas.to_owned(), sender));
        entry.has_state.store(true, Ordering::Release);
        entry.bytes.store(bytes, Ordering::Release);
        owner
            .inner
            .canvases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(canvas.to_owned(), entry);
        receiver
    }

    fn age(owner: &CanvasOwner, canvas: &str, by: Duration) {
        let entries = owner
            .inner
            .canvases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let entry = entries.get(canvas).expect("entry");
        *entry
            .last_used
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Instant::now() - by;
    }

    #[tokio::test]
    async fn an_idle_canvas_without_pins_or_operations_is_evicted() {
        let owner = owner_with(Duration::from_secs(300));
        let _receiver = add_entry(&owner, "idle", 1024);
        owner.inner.sweep();
        assert_eq!(owner.health().canvases, 1);
        age(&owner, "idle", Duration::from_secs(301));
        owner.inner.sweep();
        let health = owner.health();
        assert_eq!((health.canvases, health.evictions, health.bytes), (0, 1, 0));
    }

    #[tokio::test]
    async fn a_room_hold_or_pending_operation_keeps_a_canvas() {
        let owner = owner_with(Duration::from_secs(300));
        let _receiver = add_entry(&owner, "pinned", 1024);
        age(&owner, "pinned", Duration::from_secs(301));
        owner.retain_room("pinned");
        owner.inner.sweep();
        assert_eq!(owner.health().canvases, 1);
        owner.release_room("pinned");
        owner.retain_hold("pinned");
        owner.inner.sweep();
        assert_eq!(owner.health().canvases, 1);
        owner.release_hold("pinned");
        let entry = owner
            .inner
            .canvases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get("pinned")
            .cloned()
            .expect("pinned entry");
        entry.pending.store(1, Ordering::Release);
        owner.inner.sweep();
        assert_eq!(owner.health().canvases, 1);
        entry.pending.store(0, Ordering::Release);
        owner.inner.sweep();
        let health = owner.health();
        assert_eq!((health.canvases, health.evictions), (0, 1));
    }

    #[tokio::test]
    async fn a_single_canvas_over_budget_is_kept() {
        let owner = owner_with(Duration::from_secs(300));
        let _receiver = add_entry(&owner, "huge", BUDGET_BYTES + 1);
        owner.inner.sweep();
        let health = owner.health();
        assert_eq!((health.canvases, health.evictions), (1, 0));
        assert!(health.bytes > health.budget_bytes);
    }

    #[tokio::test]
    async fn over_budget_evicts_the_least_recently_used_idle_canvas() {
        let owner = owner_with(Duration::from_secs(300));
        let _old = add_entry(&owner, "old", BUDGET_BYTES);
        let _new = add_entry(&owner, "new", 1024);
        age(&owner, "old", Duration::from_secs(10));
        owner.inner.sweep();
        let health = owner.health();
        assert_eq!((health.canvases, health.evictions), (1, 1));
        assert!(health.bytes <= health.budget_bytes);
        let entries = owner
            .inner
            .canvases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert!(entries.contains_key("new"));
    }

    #[tokio::test]
    async fn operations_past_the_queue_bound_are_refused() {
        let owner = owner_with(Duration::from_secs(300));
        let _receiver = add_entry(&owner, "busy", 1024);
        let entry = owner
            .inner
            .canvases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get("busy")
            .cloned()
            .expect("entry");
        entry.pending.store(MAX_PENDING, Ordering::Release);
        let refused =
            owner
                .inner
                .submit::<OwnerCommentsRead>("busy", false, |busy, queued_at, reply| {
                    Command::Comments {
                        queued_at,
                        reply,
                        _busy: busy,
                    }
                });
        assert!(refused.is_err());
        assert_eq!(entry.pending.load(Ordering::Acquire), MAX_PENDING);
        let health = owner.health();
        assert_eq!((health.queues.depth, health.queues.ops), (0, 0));
    }

    #[test]
    fn room_batches_stay_under_the_http_limit_and_keep_order() {
        let small: Vec<String> = (0..600).map(|at| format!("m{at}")).collect();
        let batches = room_batches(&small);
        assert_eq!(batches.len(), 2);
        assert_eq!((batches[0].len(), batches[1].len()), (512, 88));
        assert_eq!(batches[0][0], "m0");
        assert_eq!(batches[1][87], "m599");
        let big = vec!["x".repeat(5 * 1024 * 1024); 3];
        let batches = room_batches(&big);
        assert_eq!(batches.len(), 3);
        assert!(batches.iter().all(|batch| batch.len() == 1));
        let mixed = vec![
            "y".repeat(4 * 1024 * 1024),
            "z".repeat(4 * 1024 * 1024),
            "tiny".to_owned(),
        ];
        assert_eq!(room_batches(&mixed).len(), 2);
    }

    #[tokio::test]
    async fn an_empty_entry_is_dropped_without_counting_an_eviction() {
        let owner = owner_with(Duration::from_secs(300));
        let _receiver = add_entry(&owner, "dropped", 1024);
        owner
            .inner
            .canvases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get("dropped")
            .expect("entry")
            .has_state
            .store(false, Ordering::Release);
        owner.inner.sweep();
        let health = owner.health();
        assert_eq!((health.canvases, health.evictions), (0, 0));
    }

    #[test]
    fn agent_edits_replace_one_occurrence_and_require_a_run() {
        assert_eq!(
            replace_once("<p>one two</p>", "two", "three").as_deref(),
            Ok("<p>one three</p>")
        );
        assert!(replace_once("<p>one</p>", "", "x").is_err());
        assert!(replace_once("<p>one</p>", "missing", "x").is_err());
        assert!(replace_once("<p>a a</p>", "a", "b").is_err());
        let parsed = agent_edit(
            br#"{"canvasId":"c","agent":{"name":"Diazo","runId":"r"},"op":"edit_html","frameId":"f","find":"a","replace":"b"}"#,
        )
        .expect("valid edit");
        assert_eq!(
            (
                parsed.canvas.as_str(),
                parsed.actor.kind,
                parsed.actor.run_id.as_deref()
            ),
            ("c", "agent", Some("r"))
        );
        assert!(agent_edit(
            br#"{"canvasId":"c","agent":{"name":"Diazo"},"op":"edit_html","frameId":"f","find":"a","replace":"b"}"#
        )
        .is_none());
    }
}
