//! Native sockets share the relay's wire format, compression and mailboxes.
//! The canvas actor orders subscription, HTML reads and committed changes.
use super::*;
use crate::{
    canvas_access::{CanvasAccess, Change, Join, Role, Who, room_message_needs},
    canvas_activity::RoomMemory,
    canvas_edits::color_for,
    canvas_lifecycle::avatar_url,
    canvas_owner::CanvasOwner,
    canvas_runs::RoomData,
    canvas_state::{CanvasAnswer, CanvasState},
};
use serde_json::{Value, json};
use std::sync::{OnceLock, atomic::AtomicBool};

pub(crate) fn open(
    request: &mut Request<Body>,
    owner: Arc<CanvasOwner>,
    access: Arc<CanvasAccess>,
) -> Response {
    let Some(handshake) = Handshake::read(request.headers()) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if request.method() != Method::GET
        || request.version() != Version::HTTP_11
        || !request.body().is_end_stream()
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let browser = upgrade::on(&mut *request);
    let headers = request.headers().clone();
    let packs = handshake.packs;
    let mut response = StatusCode::SWITCHING_PROTOCOLS.into_response();
    let answer = response.headers_mut();
    answer.insert(CONNECTION, HeaderValue::from_static("upgrade"));
    answer.insert(UPGRADE, HeaderValue::from_static("websocket"));
    handshake.write(answer);
    tokio::spawn(async move {
        if let Ok(browser) = browser.await {
            let (read, write) = split(TokioIo::new(browser));
            let mut reader = Reader::new(BufReader::new(read), packs);
            let (mail, letters) = mpsc::unbounded_channel();
            let (cut, is_cut) = oneshot::channel();
            let mailbox = Mailbox {
                mail,
                waiting: Waiting::new(),
            };
            let mut writer = BufWriter::new(Noted {
                to: write,
                waiting: mailbox.waiting.clone(),
            });
            let peer = Arc::new(Peer {
                headers,
                access,
                mailbox: mailbox.clone(),
                cut: Mutex::new(Some(cut)),
                closed: AtomicBool::new(false),
            });
            let listen = async {
                let mut joined: Option<Subscription> = None;
                let mut tick = tokio::time::interval(Duration::from_secs(10));
                loop {
                    // A tick must not discard a partially read WebSocket frame.
                    let next = reader.next();
                    tokio::pin!(next);
                    let incoming = loop {
                        tokio::select! {
                            received = &mut next => break received?,
                            _ = tick.tick() => {
                                if mailbox.waiting.bytes.load(Ordering::Relaxed) > MOST_WAITING
                                    && lock(&mailbox.waiting.since).elapsed() >= STUCK {
                                    return Err(Ended::Gone);
                                }
                                if let Some(sub) = &joined {
                                    sub.room.refresh_one(&peer, &sub.canvas, false).await;
                                }
                            }
                        }
                    };
                    match incoming {
                        Received::Goodbye(bye) => return Ok(bye),
                        Received::Ping(data) => {
                            mailbox.post(Mail::Pong(data)).map_err(|_| Ended::Gone)?
                        }
                        Received::Message(bytes) => {
                            let Ok(msg) = serde_json::from_slice::<Value>(&bytes) else {
                                continue;
                            };
                            let kind = msg["type"].as_str().unwrap_or("");
                            if kind == "join" {
                                let (Some(canvas), Some(client)) =
                                    (msg["canvasId"].as_str(), msg["clientId"].as_str())
                                else {
                                    continue;
                                };
                                if canvas.is_empty()
                                    || client.is_empty()
                                    || client.len() > 512
                                    || canvas.len() > 512
                                {
                                    continue;
                                }
                                drop(joined.take());
                                let who = Who::SignedIn(&peer.headers);
                                match peer.access.join(who, canvas).await {
                                    Join::Close(code) => return Ok(refusal(code)),
                                    Join::Unavailable => return Ok(refusal(1011)),
                                    _ => (),
                                }
                                let pin = PinRoom::new(owner.clone(), canvas);
                                let action = Action::Join(peer.clone(), msg.clone(), pin);
                                joined = Some(
                                    owner
                                        .room_action(canvas, action)
                                        .await
                                        .map_err(|_| Ended::Broken(refusal(1011)))?
                                        .ok_or_else(|| Ended::Broken(refusal(1011)))?,
                                );
                            } else if let Some(sub) = &joined {
                                if !sub.room.refresh_speaker(&peer).await {
                                    continue;
                                }
                                if kind == "frames:load" {
                                    owner
                                        .room_action(&sub.canvas, Action::Load(peer.clone(), msg))
                                        .await
                                        .map_err(|_| Ended::Broken(refusal(1011)))?;
                                } else {
                                    sub.room.presence(&peer, &msg);
                                }
                            }
                        }
                    }
                }
            };
            let said_goodbye = tokio::select! {
                _ = is_cut => false,
                said = converse(listen, speak(letters, &mailbox.waiting.bytes, packs, &mut writer), &mailbox) => said.is_some(),
            };
            if said_goodbye {
                // Closing with something left to read would take the goodbye back.
                let _ = writer.shutdown().await;
                let mut read = reader.into_inner();
                let _ = timeout(GOODBYE, tokio::io::copy(&mut read, &mut sink())).await;
            }
        }
    });
    response
}

fn refusal(code: u16) -> Goodbye {
    Goodbye::new(
        code,
        match code {
            4401 => b"unauthorized",
            4403 => b"no access",
            4404 => b"not found",
            _ => b"unavailable",
        },
    )
}
pub(crate) struct Peer {
    headers: HeaderMap,
    access: Arc<CanvasAccess>,
    mailbox: Mailbox,
    cut: Mutex<Option<oneshot::Sender<()>>>,
    closed: AtomicBool,
}
impl Peer {
    fn post(&self, mail: Mail) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let before = self.mailbox.waiting.bytes.load(Ordering::Relaxed);
        if before > 2 * MOST_WAITING || self.mailbox.post(mail).is_err() {
            self.closed.store(true, Ordering::Release);
            lock(&self.cut).take();
        }
    }
    fn close(&self, code: u16) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if self.mailbox.post(Mail::Goodbye(refusal(code))).is_err() {
            let _ = lock(&self.cut).take();
            return;
        }
        if let Some(cut) = lock(&self.cut).take() {
            tokio::spawn(async move {
                sleep(GOODBYE).await;
                drop(cut);
            });
        }
    }
    fn send(&self, msg: &Value) {
        self.post(Mail::Message(Arc::new(wire(msg))))
    }
}
fn wire(msg: &Value) -> Message {
    Message::new(vec![Arc::new(Piece::new(Bytes::from(msg.to_string())))])
}

pub(crate) struct PinRoom {
    owner: Arc<CanvasOwner>,
    canvas: String,
}
impl PinRoom {
    fn new(owner: Arc<CanvasOwner>, canvas: &str) -> Self {
        owner.retain_room(canvas);
        Self {
            owner,
            canvas: canvas.into(),
        }
    }
}
impl Drop for PinRoom {
    fn drop(&mut self) {
        self.owner.release_room(&self.canvas)
    }
}
pub(crate) struct Subscription {
    room: Arc<Room>,
    canvas: String,
    peer: Arc<Peer>,
    _pin: PinRoom,
}
impl Drop for Subscription {
    fn drop(&mut self) {
        let mut people = lock(&self.room.people);
        if let Some(i) = people.iter().position(|p| Arc::ptr_eq(&p.peer, &self.peer)) {
            let old = people.remove(i);
            if !old.silent {
                broadcast(
                    &people,
                    &json!({"type":"presence:leave","clientId":old.presence["clientId"]}),
                    None,
                )
            }
        }
    }
}
struct Member {
    peer: Arc<Peer>,
    presence: Value,
    guest: bool,
    silent: bool,
    /// The cached role: read at join, then refreshed only by `refresh_one`.
    role: Role,
}
#[derive(Default)]
pub(crate) struct Room {
    people: Mutex<Vec<Member>>,
}
pub(crate) enum Action {
    Join(Arc<Peer>, Value, PinRoom),
    Load(Arc<Peer>, Value),
    Emit(Value),
    FrameStatuses { workspace: String, statuses: Value },
}
fn private_type(kind: &str) -> bool {
    matches!(
        kind,
        "comment"
            | "comment:deleted"
            | "chat"
            | "guidelines"
            | "skill"
            | "review"
            | "activity"
            | "status"
            | "reference"
            | "decision"
            | "proposal"
            | "task"
            | "feedback"
            | "run"
            | "run:event"
            | "run:frame"
    )
}

/// The type a serialized room message starts with, as every message builder
/// writes `type` first. No need to parse the whole frame on every edit.
fn raw_type(raw: &str) -> Option<&str> {
    let rest = raw.strip_prefix("{\"type\":\"")?;
    let end = rest.find('"')?;
    Some(&rest[..end])
}

fn broadcast(people: &[Member], msg: &Value, exclude: Option<&Value>) {
    let private = msg["type"].as_str().is_some_and(private_type);
    let message = Arc::new(wire(msg));
    for p in people {
        if (p.guest && private) || exclude == Some(&p.presence["clientId"]) {
            continue;
        }
        p.peer.post(Mail::Message(message.clone()));
    }
}

/// The same message without the cost a run spent, as Node's runCost.ts does:
/// the top-level `costUsd` of a run, and the `costUsd` of a usage event.
fn without_cost(msg: &Value) -> Option<Value> {
    let mut out = msg.clone();
    match msg["type"].as_str()? {
        "run" => {
            let run = out.get_mut("run")?.as_object_mut()?;
            run.remove("costUsd")?;
            Some(out)
        }
        "run:event" => {
            if msg["event"]["type"].as_str() != Some("usage") {
                return None;
            }
            let event = out.get_mut("event")?;
            let payload = event.get_mut("payload")?.as_object_mut()?;
            payload.remove("costUsd")?;
            Some(out)
        }
        _ => None,
    }
}

fn broadcast_run(people: &[Member], msg: &Value) {
    let Some(priceless) = without_cost(msg) else {
        broadcast(people, msg, None);
        return;
    };
    let full = Arc::new(wire(msg));
    let lean = Arc::new(wire(&priceless));
    for p in people {
        if p.guest {
            continue;
        }
        let message = if p.role.allows(Role::Edit) {
            Arc::clone(&full)
        } else {
            Arc::clone(&lean)
        };
        p.peer.post(Mail::Message(message));
    }
}
fn build() -> &'static str {
    use sha1::{Digest, Sha1};
    static BUILD: OnceLock<String> = OnceLock::new();
    BUILD.get_or_init(|| {
        std::fs::read("dist/index.html").map_or_else(
            |_| "dev".to_owned(),
            |bytes| {
                Sha1::digest(bytes)[..6]
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect()
            },
        )
    })
}
impl Room {
    pub(crate) async fn act(
        self: &Arc<Self>,
        state: &CanvasState,
        action: Action,
        memory: &RoomMemory,
        room_data: &RoomData,
    ) -> Option<Subscription> {
        match action {
            Action::Join(peer, msg, pin) => {
                let canvas = &state.id;
                let Ok(viewer) = peer.access.signed_in(&peer.headers).await else {
                    peer.close(1011);
                    return None;
                };
                let client = msg["clientId"].as_str()?;
                let key = viewer.as_ref().map_or(client, |v| &v.user_id);
                let color = color_for(key);
                let mut presence = json!({"clientId":client,"color":color,"kind":"user","activeFrameId":null,"name":""});
                if let Some(v) = &viewer {
                    presence["userId"] = json!(v.user_id);
                    presence["name"] = json!(v.name);
                    if let Some(image) = avatar_url(v.image.as_deref()) {
                        presence["image"] = json!(image)
                    }
                }
                let (role, guest, silent) =
                    match peer.access.join(Who::SignedIn(&peer.headers), canvas).await {
                        Join::Enter {
                            role,
                            guest,
                            silent,
                        } if guest == viewer.is_none() => (role, guest, silent),
                        Join::Close(code) => {
                            peer.close(code);
                            return None;
                        }
                        _ => {
                            peer.close(1011);
                            return None;
                        }
                    };
                let Some(mut init) = initial(state, &msg, role, guest, memory, room_data) else {
                    peer.close(1011);
                    return None;
                };
                let mut people = lock(&self.people);
                init["presences"] = Value::Array(
                    people
                        .iter()
                        .filter(|p| !p.silent)
                        .map(|p| p.presence.clone())
                        .collect(),
                );
                init["selfColor"] = json!(color);
                peer.send(&init);
                if !silent {
                    broadcast(
                        &people,
                        &json!({"type":"presence:join","presence":presence}),
                        Some(&presence["clientId"]),
                    )
                }
                people.push(Member {
                    peer: peer.clone(),
                    presence,
                    guest,
                    silent,
                    role,
                });
                Some(Subscription {
                    room: self.clone(),
                    canvas: canvas.clone(),
                    peer,
                    _pin: pin,
                })
            }
            Action::Load(peer, msg) => {
                if self.refresh_one(&peer, &state.id, false).await {
                    let guest = lock(&self.people)
                        .iter()
                        .any(|p| Arc::ptr_eq(&peer, &p.peer) && p.guest);
                    if guest {
                        peer.close(4403)
                    } else {
                        load(state, &msg, &peer)
                    }
                }
                None
            }
            Action::Emit(msg) => {
                let people = lock(&self.people);
                if matches!(msg["type"].as_str(), Some("run" | "run:event")) {
                    broadcast_run(&people, &msg);
                } else {
                    broadcast(&people, &msg, None);
                }
                None
            }
            Action::FrameStatuses {
                workspace,
                statuses,
            } => {
                if state.workspace_id.as_deref() == Some(workspace.as_str()) {
                    let msg = json!({"type":"frame-statuses","statuses":statuses});
                    broadcast(&lock(&self.people), &msg, None);
                }
                None
            }
        }
    }
    /// On an incoming message, a signed-in peer only has its session checked;
    /// its role stays the cached one until an access-change event or heartbeat.
    async fn refresh_speaker(&self, peer: &Arc<Peer>) -> bool {
        let guest = {
            let people = lock(&self.people);
            let Some(p) = people.iter().find(|p| Arc::ptr_eq(peer, &p.peer)) else {
                return false;
            };
            p.guest
        };
        if guest {
            return !peer.closed.load(Ordering::Acquire);
        }
        match peer.access.session_alive(&peer.headers).await {
            Ok(true) => {
                let mut people = lock(&self.people);
                let Some(p) = people.iter_mut().find(|p| Arc::ptr_eq(peer, &p.peer)) else {
                    return false;
                };
                if !p.role.allows(Role::Edit) && !p.presence["activeFrameId"].is_null() {
                    p.presence["activeFrameId"] = Value::Null;
                    let client = p.presence["clientId"].clone();
                    broadcast(
                        &people,
                        &json!({"type":"editing","clientId":client,"frameId":null}),
                        Some(&client),
                    );
                }
                !peer.closed.load(Ordering::Acquire)
            }
            Ok(false) => {
                peer.close(4403);
                false
            }
            Err(error) => {
                eprintln!(
                    "canvas access failed: {}",
                    crate::database::reasons(&*error)
                );
                peer.close(1011);
                false
            }
        }
    }

    async fn refresh_one(&self, peer: &Arc<Peer>, canvas: &str, force: bool) -> bool {
        let guest = {
            let people = lock(&self.people);
            let Some(p) = people.iter().find(|p| Arc::ptr_eq(peer, &p.peer)) else {
                return false;
            };
            p.guest
        };
        let who = if guest {
            Who::Guest
        } else {
            Who::SignedIn(&peer.headers)
        };
        let change = peer.access.refresh(who, canvas, true).await;
        let mut people = lock(&self.people);
        let Some(p) = people.iter_mut().find(|p| Arc::ptr_eq(peer, &p.peer)) else {
            return false;
        };
        match change {
            Change::Cut => {
                peer.close(4403);
                false
            }
            Change::Unavailable => {
                peer.close(1011);
                false
            }
            Change::Tell {
                role,
                clear_editing,
            } => {
                if force || p.role != role {
                    p.role = role;
                    peer.send(&json!({"type":"role","role":role.as_str()}))
                }
                if clear_editing && !p.presence["activeFrameId"].is_null() {
                    p.presence["activeFrameId"] = Value::Null;
                    let client = p.presence["clientId"].clone();
                    broadcast(
                        &people,
                        &json!({"type":"editing","clientId":client,"frameId":null}),
                        Some(&client),
                    );
                }
                !peer.closed.load(Ordering::Acquire)
            }
        }
    }
    pub(crate) async fn refresh(&self, canvas: &str, force: bool) {
        let peers: Vec<_> = lock(&self.people).iter().map(|p| p.peer.clone()).collect();
        for peer in peers {
            self.refresh_one(&peer, canvas, force).await;
        }
    }
    /// Roles stay cached in each member: they are read at join, refreshed on
    /// access-change events (`lifecycle`, `CanvasOwner::refresh_rooms`) and for
    /// a peer when it speaks or its heartbeat ticks. A committed change never
    /// reads access again.
    pub(crate) fn committed(&self, messages: &[String]) {
        let people = lock(&self.people);
        if people.is_empty() {
            return;
        }
        for raw in messages {
            let private = raw_type(raw).is_some_and(private_type);
            let message = Arc::new(Message::new(vec![Arc::new(Piece::new(Bytes::from(
                raw.clone(),
            )))]));
            for p in people.iter() {
                if p.guest && private {
                    continue;
                }
                p.peer.post(Mail::Message(message.clone()));
            }
        }
    }
    pub(crate) async fn lifecycle(&self, canvas: &str, event: &Value) {
        let msg = match event["kind"].as_str() {
            Some("deleted") => {
                let people = lock(&self.people);
                broadcast(&people, &json!({"type":"canvas:deleted"}), None);
                for p in people.iter() {
                    p.peer.close(4404)
                }
                return;
            }
            Some("renamed") => {
                json!({"type":"canvas:renamed","name":event["name"],"actor":event["actor"]})
            }
            Some("thumbnail") => {
                json!({"type":"canvas:thumbnail","frameId":event["frameId"],"actor":event["actor"]})
            }
            Some("link-access" | "member-added" | "member-removed" | "workspace" | "claim") => {
                self.refresh(canvas, true).await;
                return;
            }
            _ => return,
        };
        self.refresh(canvas, false).await;
        broadcast(&lock(&self.people), &msg, None);
    }
    fn presence(&self, peer: &Arc<Peer>, msg: &Value) {
        let mut people = lock(&self.people);
        let Some(p) = people.iter_mut().find(|p| Arc::ptr_eq(peer, &p.peer)) else {
            return;
        };
        let kind = msg["type"].as_str().unwrap_or("");
        if peer.closed.load(Ordering::Acquire)
            || p.silent
            || !p.role.allows(room_message_needs(kind))
        {
            return;
        }
        let client = p.presence["clientId"].clone();
        let mut out = json!({"type":kind,"clientId":client});
        let keys: &[&str] = match kind {
            "cursor" => {
                p.presence["cursor"] = json!({"x":msg["x"],"y":msg["y"]});
                &["x", "y"]
            }
            "editing" => {
                p.presence["activeFrameId"] = msg["frameId"].clone();
                &["frameId"]
            }
            "viewport" if viewport(&msg["viewport"]) => {
                p.presence["viewport"] = msg["viewport"].clone();
                &["viewport"]
            }
            "frame:drag" => &["frameId", "x", "y", "width", "height", "rotation"],
            "composition:playhead"
                if msg["t"]
                    .as_f64()
                    .is_some_and(|t| (0.0..=86400.0).contains(&t))
                    && page(&msg["pageId"]) =>
            {
                out["playing"] = json!(msg["playing"] == true);
                &["t", "pageId"]
            }
            _ => return,
        };
        for &key in keys {
            if let Some(v) = msg.get(key) {
                out[key] = v.clone()
            }
        }
        broadcast(&people, &out, Some(&client));
    }
}
fn page(v: &Value) -> bool {
    v.as_str().is_some_and(|s| s.encode_utf16().count() <= 100)
}
fn viewport(v: &Value) -> bool {
    v.get("pageId").is_none_or(page)
        && v["x"].is_number()
        && v["y"].is_number()
        && ["zoom", "height", "width"]
            .iter()
            .all(|k| v[*k].as_f64().is_some_and(|n| n > 0.0))
}
fn initial(
    state: &CanvasState,
    msg: &Value,
    role: Role,
    guest: bool,
    memory: &RoomMemory,
    room_data: &RoomData,
) -> Option<Value> {
    let first = state.pages.ids.first()?;
    let page = (!guest && msg["deferHtml"] == true).then(|| {
        state
            .pages
            .ids
            .iter()
            .find(|id| msg["pageId"] == **id)
            .cloned()
            .or_else(|| {
                state
                    .frames
                    .iter()
                    .find(|f| msg["frameId"] == f.id)
                    .map(|f| f.page(first))
            })
            .unwrap_or_else(|| first.clone())
    });
    let CanvasAnswer::Answer(text) = state.answer(page.as_deref(), role.as_str()) else {
        return None;
    };
    let mut canvas: Value = serde_json::from_str(&text).ok()?;
    if guest {
        for key in ["guidelines", "skills", "references", "memberIds"] {
            canvas.as_object_mut()?.remove(key);
        }
    }
    let mut init = json!({"type":"init","activity":[],"tasks":[],"feedback":[],"comments":[],"chat":[],"decisions":[],"proposals":[],"streams":[],"serverBuild":build()});
    init["canvas"] = canvas;
    if let Some(page) = page {
        init["pageId"] = json!(page)
    }
    if !guest {
        init["comments"] = serde_json::from_str(&state.comments_json()).ok()?;
        init["chat"] = serde_json::from_str(&crate::canvas_state::chats_json(&state.chat)).ok()?;
        init["tasks"] =
            serde_json::from_str(&crate::canvas_tasks::tasks_json(&state.tasks)).ok()?;
        init["feedback"] =
            serde_json::from_str(&crate::canvas_feedback::feedbacks_json(&state.feedback)).ok()?;
        init["reviews"] = Value::Array(
            state
                .reviews
                .iter()
                .filter_map(|review| {
                    serde_json::from_str(&crate::canvas_state::review_json(review).to_json()).ok()
                })
                .collect(),
        );
        init["activity"] = serde_json::from_str(&memory.activity).ok()?;
        init["decisions"] = serde_json::from_str(&memory.decisions).ok()?;
        init["runs"] = serde_json::from_str(&room_data.runs_json(role.allows(Role::Edit))).ok()?;
        init["pendingFrames"] = serde_json::from_str(&room_data.pending_json()).ok()?;
    }
    Some(init)
}
fn load(state: &CanvasState, msg: &Value, peer: &Peer) {
    let ids: std::collections::HashSet<_> = msg["frameIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .take(500)
        .collect();
    let first = state.pages.ids.first().map_or("", String::as_str);
    let mut batch = Vec::new();
    let mut size = 0;
    for f in &state.frames {
        if !ids.contains(f.id.as_str()) && msg["pageId"] != f.page(first) {
            continue;
        }
        let len = f.html.encode_utf16().count();
        if !batch.is_empty() && size + len > 1_000_000 {
            peer.send(&json!({"type":"frames:html","frames":batch}));
            batch.clear();
            size = 0
        }
        batch.push(json!({"id":f.id,"html":f.html}));
        size += len;
    }
    if !batch.is_empty() {
        peer.send(&json!({"type":"frames:html","frames":batch}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        database::Database,
        session::{Sessions, Settings},
    };

    #[tokio::test(start_paused = true)]
    async fn a_stalled_native_mailbox_does_not_stop_its_neighbour() {
        let db = Arc::new(Database::new("postgres://u@127.0.0.1:1/db", None).expect("database"));
        let sessions = Sessions::new(
            db.clone(),
            &Settings {
                secret: "test",
                origin: "http://localhost",
            },
        );
        let access = Arc::new(CanvasAccess::new(db, sessions, PathBuf::new()));
        let member = || {
            let (mail, letters) = mpsc::unbounded_channel();
            let (cut, is_cut) = oneshot::channel();
            let peer = Arc::new(Peer {
                headers: HeaderMap::new(),
                access: access.clone(),
                mailbox: Mailbox {
                    mail,
                    waiting: Waiting::new(),
                },
                cut: Mutex::new(Some(cut)),
                closed: AtomicBool::new(false),
            });
            (
                Member {
                    peer,
                    presence: json!({}),
                    role: Role::Edit,
                    silent: false,
                    guest: false,
                },
                letters,
                is_cut,
            )
        };
        let (slow, _unread, mut disconnected) = member();
        let (fast, mut letters, mut connected) = member();
        slow.peer
            .mailbox
            .waiting
            .bytes
            .store(MOST_WAITING + 1, Ordering::Relaxed);
        tokio::time::advance(STUCK + Duration::from_secs(1)).await;
        let members = [slow, fast];
        broadcast(&members, &json!({"type":"canvas:deleted"}), None);
        assert!(matches!(
            disconnected.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert!(matches!(letters.try_recv(), Ok(Mail::Message(_))));
        assert!(matches!(
            connected.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn a_closed_peer_stalled_below_the_cap_is_cut_after_the_goodbye() {
        let db = Arc::new(Database::new("postgres://u@127.0.0.1:1/db", None).expect("database"));
        let sessions = Sessions::new(
            db.clone(),
            &Settings {
                secret: "test",
                origin: "http://localhost",
            },
        );
        let access = Arc::new(CanvasAccess::new(db, sessions, PathBuf::new()));
        let (mail, mut letters) = mpsc::unbounded_channel();
        let (cut, mut is_cut) = oneshot::channel();
        let peer = Arc::new(Peer {
            headers: HeaderMap::new(),
            access,
            mailbox: Mailbox {
                mail,
                waiting: Waiting::new(),
            },
            cut: Mutex::new(Some(cut)),
            closed: AtomicBool::new(false),
        });
        peer.mailbox
            .waiting
            .bytes
            .store(12 * 1024 * 1024, Ordering::Relaxed);
        peer.close(4403);
        assert!(matches!(letters.try_recv(), Ok(Mail::Goodbye(_))));
        tokio::task::yield_now().await;
        assert!(matches!(
            is_cut.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        tokio::time::advance(GOODBYE - Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert!(matches!(
            is_cut.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        tokio::time::advance(Duration::from_secs(2)).await;
        tokio::task::yield_now().await;
        assert!(matches!(
            is_cut.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
    }

    #[tokio::test]
    async fn a_committed_change_reaches_fifty_peers_without_reading_access() {
        // 127.0.0.1:1 answers nothing: any access read would close the peer.
        let db = Arc::new(Database::new("postgres://u@127.0.0.1:1/db", None).expect("database"));
        let sessions = Sessions::new(
            db.clone(),
            &Settings {
                secret: "test",
                origin: "http://localhost",
            },
        );
        let access = Arc::new(CanvasAccess::new(db, sessions, PathBuf::new()));
        let mut members = Vec::new();
        let mut inboxes = Vec::new();
        for i in 0..50 {
            let (mail, inbox) = mpsc::unbounded_channel();
            let (cut, _is_cut) = oneshot::channel();
            members.push(Member {
                peer: Arc::new(Peer {
                    headers: HeaderMap::new(),
                    access: access.clone(),
                    mailbox: Mailbox {
                        mail,
                        waiting: Waiting::new(),
                    },
                    cut: Mutex::new(Some(cut)),
                    closed: AtomicBool::new(false),
                }),
                presence: json!({"clientId": format!("p{i}")}),
                guest: false,
                silent: false,
                role: Role::Edit,
            });
            inboxes.push(inbox);
        }
        let room = Arc::new(Room {
            people: Mutex::new(members),
        });
        let message = json!({"type":"frame:updated","frameId":"f1"}).to_string();
        room.committed(std::slice::from_ref(&message));
        for mut inbox in inboxes {
            match inbox.try_recv() {
                Ok(Mail::Message(sent)) => assert_eq!(sent.size(), message.len()),
                _ => panic!("a peer did not get the committed change"),
            }
            assert!(matches!(
                inbox.try_recv(),
                Err(mpsc::error::TryRecvError::Empty)
            ));
        }
        let people = lock(&room.people);
        assert!(
            people
                .iter()
                .all(|p| !p.peer.closed.load(Ordering::Acquire))
        );
    }
}
