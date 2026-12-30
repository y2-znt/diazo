//! Who may do what on a canvas, decided from Postgres (DIA-60-2): the rules
//! of `shared/canvasRole.ts` and `server/access.ts`, read fresh on every check.
//! Only behind the local trial `DIAZO_TEST_CANVAS_OWNER=1`; without it `Access`
//! still asks Node and caches its answer by canvas version.

use std::{error::Error, path::PathBuf, sync::Arc};

use axum::{
    http::{HeaderMap, StatusCode, header::COOKIE},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use tokio_postgres::Row;

use crate::{
    access::On,
    database::{Database, reasons},
    json::Json,
    preferences::secret_matches,
    session::{Sessions, Viewer},
};

type Failure = Box<dyn Error + Send + Sync>;

const ACCESS: &str = include_str!("../queries/canvas_access.sql");
const FRAME_CANVAS: &str = include_str!("../queries/canvas_access_frame.sql");
const FRAME_SESSION: &str = include_str!("../queries/frame_session_access.sql");
const CANVAS_SESSION: &str = include_str!("../queries/canvas_session_access.sql");

/// The close codes of a room (`server/index.ts`).
pub const GUEST_REFUSED: u16 = 4401;
pub const NO_ACCESS: u16 = 4403;
pub const MISSING_CANVAS: u16 = 4404;

/// `shared/canvasRole.ts`: what one person may do on a canvas, least to most.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    View,
    Comment,
    Edit,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::View => "view",
            Self::Comment => "comment",
            Self::Edit => "edit",
        }
    }

    /// `roleAllows`: does this role include everything `need` allows?
    pub fn allows(self, need: Self) -> bool {
        rank(self) >= rank(need)
    }
}

fn rank(role: Role) -> u8 {
    match role {
        Role::View => 0,
        Role::Comment => 1,
        Role::Edit => 2,
    }
}

fn link_role(link: Option<&str>) -> Option<Role> {
    match link {
        Some("view") => Some(Role::View),
        Some("comment") => Some(Role::Comment),
        Some("edit") => Some(Role::Edit),
        _ => None,
    }
}

/// `roomMessageNeeds` of `server/access.ts`: anything unknown needs edit.
pub fn room_message_needs(kind: &str) -> Role {
    match kind {
        "join" | "cursor" | "viewport" | "frames:load" | "composition:playhead" => Role::View,
        _ => Role::Edit,
    }
}

/// One canvas row and this person's memberships, as Postgres has them now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Facts {
    owner_id: Option<String>,
    link_access: Option<String>,
    workspace_id: Option<String>,
    member: bool,
    workspace_member: bool,
    workspace_admin: bool,
}

impl Facts {
    fn owned(&self) -> bool {
        self.owner_id.as_deref().is_some_and(|id| !id.is_empty())
    }

    fn in_workspace(&self) -> bool {
        self.workspace_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
    }

    /// `canvasRole` of `server/access.ts`. `None` is no role at all.
    pub fn role(&self, user: Option<&str>) -> Option<Role> {
        if !self.owned() {
            return Some(Role::Edit);
        }
        let user = user.filter(|id| !id.is_empty())?;
        if self.durable(Some(user)) {
            return Some(Role::Edit);
        }
        link_role(self.link_access.as_deref())
    }

    /// `guestCanvasRole`: a signed-out visitor may look at an owned canvas
    /// whose link is set, at most.
    pub fn guest_role(&self) -> Option<Role> {
        if !self.owned() {
            return None;
        }
        link_role(self.link_access.as_deref()).map(|_| Role::View)
    }

    /// `hasDurableCanvasAccess`: the owner, an invited member or a member of
    /// the canvas's workspace. A share link is never durable.
    pub fn durable(&self, user: Option<&str>) -> bool {
        let Some(user) = user.filter(|id| !id.is_empty()) else {
            return false;
        };
        if !self.owned() {
            return false;
        }
        self.owner_id.as_deref() == Some(user)
            || self.member
            || (self.in_workspace() && self.workspace_member)
    }

    /// `canManageCanvas`: the owner, or an owner or admin of its workspace.
    pub fn manage(&self, user: Option<&str>) -> bool {
        let Some(user) = user.filter(|id| !id.is_empty()) else {
            return false;
        };
        self.owner_id.as_deref() == Some(user) || (self.in_workspace() && self.workspace_admin)
    }

    /// What a signed-in session may do: a view-as session only views and may
    /// not manage the canvas. It keeps durable access, to read sync keys.
    pub fn rights(&self, user: &str, impersonated: bool) -> Option<Rights> {
        let role = self.role(Some(user))?;
        Some(Rights {
            role: acting_role(role, impersonated),
            durable: self.durable(Some(user)),
            manage: !impersonated && self.manage(Some(user)),
        })
    }

    pub fn join_member(&self, user: &str, impersonated: bool) -> Join {
        match self.role(Some(user)) {
            Some(role) => Join::Enter {
                role: acting_role(role, impersonated),
                guest: false,
                silent: impersonated,
            },
            None => Join::Close(NO_ACCESS),
        }
    }

    pub fn join_guest(&self) -> Join {
        match self.guest_role() {
            Some(role) => Join::Enter {
                role,
                guest: true,
                silent: true,
            },
            None => Join::Close(GUEST_REFUSED),
        }
    }

    pub fn message(&self, user: &str, impersonated: bool, kind: &str) -> Message {
        let Some(role) = self.role(Some(user)) else {
            return Message::Close;
        };
        // Node sends HTML before the silent guard, for any signed-in member.
        if kind == "frames:load" {
            return Message::Allow;
        }
        if impersonated {
            return Message::Drop;
        }
        if role.allows(room_message_needs(kind)) {
            Message::Allow
        } else {
            Message::Drop
        }
    }

    pub fn guest_message(&self, kind: &str) -> Message {
        if self.guest_role().is_none() {
            return Message::Close;
        }
        // Node answers frames:load with `sendFrameHtml`, whose `canvasRole`
        // has no user to read: a guest asking for frames is closed; every
        // other message of a silent guest is dropped.
        if kind == "frames:load" {
            Message::Close
        } else {
            Message::Drop
        }
    }

    pub fn change(&self, user: &str, impersonated: bool, editing: bool) -> Change {
        let Some(role) = self.role(Some(user)) else {
            return Change::Cut;
        };
        let role = acting_role(role, impersonated);
        Change::Tell {
            role,
            clear_editing: editing && !role.allows(Role::Edit),
        }
    }

    pub fn guest_change(&self, editing: bool) -> Change {
        match self.guest_role() {
            Some(role) => Change::Tell {
                role,
                clear_editing: editing && !role.allows(Role::Edit),
            },
            None => Change::Cut,
        }
    }
}

/// A view-as session only views: Node refuses its changes as read-only and
/// never relays what its room connection says.
fn acting_role(role: Role, impersonated: bool) -> Role {
    if impersonated { Role::View } else { role }
}

/// Whether a canvas exists and the role a signed-in viewer has on it.
pub(crate) struct RoleDecision {
    pub exists: bool,
    pub role: Option<Role>,
}

/// A signed-in caller, the canvas and this caller's memberships, read in one
/// query for a frame route.
pub(crate) struct Door {
    pub(crate) viewer: Viewer,
    pub(crate) exists: bool,
    pub(crate) canvas: Option<String>,
    facts: Option<Facts>,
}

impl Door {
    pub(crate) fn role(&self) -> Option<Role> {
        self.facts
            .as_ref()
            .and_then(|facts| facts.role(Some(&self.viewer.user_id)))
    }
}

fn door_of(row: &Row) -> Result<Option<Door>, Failure> {
    let expires_at_ms: i64 = row.try_get("expires_at_ms")?;
    if expires_at_ms < crate::session::now_ms() {
        return Ok(None);
    }
    let exists: bool = row.try_get("exists")?;
    let facts = if exists { Some(facts_of(row)?) } else { None };
    Ok(Some(Door {
        viewer: Viewer {
            user_id: row.try_get("user_id")?,
            name: row.try_get("user_name")?,
            image: row.try_get("user_image")?,
            impersonated: row.try_get("impersonated")?,
        },
        exists,
        canvas: row.try_get("canvas_id")?,
        facts,
    }))
}

/// What a signed-in session may do on a canvas right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rights {
    /// The role it may act with: `view` for a view-as session.
    pub role: Role,
    pub durable: bool,
    pub manage: bool,
}

impl Rights {
    /// A durable write, such as minting or removing a sync key, needs edit
    /// rights as well: a view-as session may read keys, never change them.
    pub fn may_write_durable(&self) -> bool {
        self.durable && self.role.allows(Role::Edit)
    }
}

/// What a room connection gets when it joins, read from Postgres now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Join {
    /// In the room; `silent` connections (guests and view-as) never speak.
    Enter {
        role: Role,
        guest: bool,
        silent: bool,
    },
    /// Refused with this WebSocket close code.
    Close(u16),
    /// Postgres did not answer: nothing is known. Not a refusal; try again.
    Unavailable,
}

/// What a room does with one message, checked against the role read now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Message {
    Allow,
    Drop,
    Close,
    /// Postgres did not answer: not sent on, and the connection is kept.
    Unavailable,
}

/// What a room does with one connection once access may have changed:
/// `refreshRoomRoles` in `server/index.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    Cut,
    Tell {
        role: Role,
        clear_editing: bool,
    },
    /// Postgres did not answer: nothing changes, ask again.
    Unavailable,
}

/// Who a room decision is about.
#[derive(Clone, Copy)]
pub enum Who<'a> {
    /// Headers with the session cookie: a signed-in request, or a member
    /// connection whose session is checked again.
    SignedIn(&'a HeaderMap),
    /// A signed-out room guest.
    Guest,
}

/// Decides canvas access from Postgres, fresh on every call.
pub struct CanvasAccess {
    database: Arc<Database>,
    sessions: Sessions,
    versions: PathBuf,
}

impl CanvasAccess {
    pub fn new(database: Arc<Database>, sessions: Sessions, versions: PathBuf) -> Self {
        Self {
            database,
            sessions,
            versions,
        }
    }

    pub fn permits(&self, headers: &HeaderMap) -> bool {
        secret_matches(&self.versions, headers)
    }

    async fn facts(&self, canvas: &str, user: &str) -> Result<Option<Facts>, Failure> {
        let rows = self.database.rows(ACCESS, &[canvas, user]).await?;
        rows.first().map(facts_of).transpose()
    }

    async fn facts_of(&self, on: On<'_>, user: &str) -> Result<Option<Facts>, Failure> {
        let canvas = match on {
            On::Canvas(id) => id.to_owned(),
            On::Frame(frame) => match self.database.rows(FRAME_CANVAS, &[frame]).await?.first() {
                Some(row) => row.try_get("canvas_id")?,
                None => return Ok(None),
            },
        };
        self.facts(&canvas, user).await
    }

    /// `canvasRole` for a GET: like Node's canvas response, a view-as session
    /// reads as the person it views. What it may change is `rights`.
    pub async fn read_role(&self, headers: &HeaderMap, on: On<'_>) -> Option<Role> {
        let viewer = self.sessions.viewer(headers).await?;
        match self.facts_of(on, &viewer.user_id).await {
            Ok(facts) => facts.and_then(|facts| facts.role(Some(&viewer.user_id))),
            Err(error) => {
                eprintln!("canvas access left to node: {}", reasons(&*error));
                None
            }
        }
    }

    /// The facts of a decision Rust makes alone, and who it is about: `None`
    /// for a visitor without a session. An error is no answer, never a refusal.
    async fn current(
        &self,
        who: Who<'_>,
        canvas: &str,
    ) -> Result<(Option<Viewer>, Option<Facts>), Failure> {
        let viewer = match who {
            Who::SignedIn(headers) => self.sessions.current(headers).await?,
            Who::Guest => None,
        };
        let user = viewer.as_ref().map_or("", |viewer| &viewer.user_id);
        let rows = self.database.owned_rows(ACCESS, &[canvas, user]).await?;
        let facts = rows.first().map(facts_of).transpose()?;
        Ok((viewer, facts))
    }

    /// What a signed-in session may do right now: a view-as session only views.
    /// An error is no answer (503), `None` is no access.
    pub async fn rights(
        &self,
        headers: &HeaderMap,
        canvas: &str,
    ) -> Result<Option<Rights>, Failure> {
        let (viewer, facts) = self.current(Who::SignedIn(headers), canvas).await?;
        Ok(viewer
            .zip(facts)
            .and_then(|(viewer, facts)| facts.rights(&viewer.user_id, viewer.impersonated)))
    }

    /// The signed-in viewer of a request, or `None` without a valid session.
    /// An error is the database not answering.
    pub(crate) async fn signed_in(&self, headers: &HeaderMap) -> Result<Option<Viewer>, Failure> {
        self.sessions.current(headers).await
    }

    /// Whether the session a connection carries still exists now. Access
    /// facts stay cached in the room until an access-change event refreshes them.
    pub(crate) async fn session_alive(&self, headers: &HeaderMap) -> Result<bool, Failure> {
        Ok(self.sessions.current(headers).await?.is_some())
    }

    /// A frame route's session, canvas and memberships in one read.
    pub(crate) async fn frame_door(
        &self,
        headers: &HeaderMap,
        frame: &str,
    ) -> Result<Option<Door>, Failure> {
        let Some(token) = self.sessions.token(headers) else {
            return Ok(None);
        };
        let rows = self
            .database
            .owned_rows(FRAME_SESSION, &[token.as_str(), frame])
            .await?;
        rows.first().map(door_of).transpose().map(Option::flatten)
    }

    /// A canvas route's session, canvas and memberships in one read.
    pub(crate) async fn canvas_door(
        &self,
        headers: &HeaderMap,
        canvas: &str,
    ) -> Result<Option<Door>, Failure> {
        let Some(token) = self.sessions.token(headers) else {
            return Ok(None);
        };
        let rows = self
            .database
            .owned_rows(CANVAS_SESSION, &[token.as_str(), canvas])
            .await?;
        rows.first().map(door_of).transpose().map(Option::flatten)
    }

    /// Whether the canvas exists and what this signed-in viewer may do on it,
    /// for Node's assets upload bridge (DIA-60-5). An error is no answer.
    pub(crate) async fn role_decision(
        &self,
        headers: &HeaderMap,
        canvas: &str,
    ) -> Result<RoleDecision, Failure> {
        let (viewer, facts) = self.current(Who::SignedIn(headers), canvas).await?;
        let Some(facts) = facts else {
            return Ok(RoleDecision {
                exists: false,
                role: None,
            });
        };
        let role = viewer.as_ref().and_then(|viewer| {
            facts
                .role(Some(&viewer.user_id))
                .map(|role| acting_role(role, viewer.impersonated))
        });
        Ok(RoleDecision { exists: true, role })
    }

    /// The canvas row and this viewer's memberships now, or `None` when there
    /// is no such canvas. A row says nothing about access; `Facts::role` does.
    pub(crate) async fn facts_for(
        &self,
        viewer: &Viewer,
        canvas: &str,
    ) -> Result<Option<Facts>, Failure> {
        let rows = self
            .database
            .owned_rows(ACCESS, &[canvas, &viewer.user_id])
            .await?;
        rows.first().map(facts_of).transpose()
    }

    /// What a room connection gets when it joins now. A cookie that no longer
    /// resolves is a guest, as Node's join treats it.
    pub async fn join(&self, who: Who<'_>, canvas: &str) -> Join {
        match self.current(who, canvas).await {
            Ok((Some(viewer), Some(facts))) => {
                facts.join_member(&viewer.user_id, viewer.impersonated)
            }
            Ok((Some(_), None)) => Join::Close(MISSING_CANVAS),
            Ok((None, Some(facts))) => facts.join_guest(),
            Ok((None, None)) => Join::Close(GUEST_REFUSED),
            Err(error) => {
                eprintln!("canvas access failed: {}", reasons(&*error));
                Join::Unavailable
            }
        }
    }

    /// What a room connection may send now: session and role are read again.
    /// Two reads per message, cursors included; the native room (60-6) decides
    /// whether every message keeps its own check.
    pub async fn message(&self, who: Who<'_>, canvas: &str, kind: &str) -> Message {
        match self.current(who, canvas).await {
            Ok((Some(viewer), Some(facts))) => {
                facts.message(&viewer.user_id, viewer.impersonated, kind)
            }
            Ok((None, Some(facts))) if matches!(who, Who::Guest) => facts.guest_message(kind),
            Ok(_) => Message::Close,
            Err(error) => {
                eprintln!("canvas access failed: {}", reasons(&*error));
                Message::Unavailable
            }
        }
    }

    /// What a room does with one connection after a link, member or workspace
    /// change (and on every check): cut it, or tell its role and clear editing.
    pub async fn refresh(&self, who: Who<'_>, canvas: &str, editing: bool) -> Change {
        match self.current(who, canvas).await {
            Ok((Some(viewer), Some(facts))) => {
                facts.change(&viewer.user_id, viewer.impersonated, editing)
            }
            Ok((None, Some(facts))) if matches!(who, Who::Guest) => facts.guest_change(editing),
            Ok(_) => Change::Cut,
            Err(error) => {
                eprintln!("canvas access failed: {}", reasons(&*error));
                Change::Unavailable
            }
        }
    }

    /// Every decision for the identity a request carries, for the internal
    /// test route (DIAZO-60-2), so 60-3 to 60-6 can compare with Node.
    pub async fn snapshot(
        &self,
        canvas: &str,
        headers: &HeaderMap,
        message: &str,
        editing: bool,
    ) -> Result<Value, Failure> {
        let who = if headers.contains_key(COOKIE) {
            Who::SignedIn(headers)
        } else {
            Who::Guest
        };
        let signed_in = matches!(who, Who::SignedIn(_));
        let read = if signed_in {
            self.read_role(headers, On::Canvas(canvas)).await
        } else {
            None
        };
        let rights = if signed_in {
            self.rights(headers, canvas).await?
        } else {
            None
        };
        Ok(json!({
            "read": read.map(Role::as_str),
            "rights": rights.map(|rights| json!({
                "role": rights.role.as_str(),
                "durable": rights.durable,
                "manage": rights.manage,
            })),
            "join": match self.join(who, canvas).await {
                Join::Enter { role, guest, silent } => json!({
                    "kind": "enter", "role": role.as_str(), "guest": guest, "silent": silent,
                }),
                Join::Close(code) => json!({"kind": "close", "code": code}),
                Join::Unavailable => json!({"kind": "unavailable"}),
            },
            "refresh": match self.refresh(who, canvas, editing).await {
                Change::Cut => json!({"kind": "cut"}),
                Change::Unavailable => json!({"kind": "unavailable"}),
                Change::Tell { role, clear_editing } => json!({
                    "kind": "tell", "role": role.as_str(), "clearEditing": clear_editing,
                }),
            },
            "message": match self.message(who, canvas, message).await {
                Message::Allow => "allow",
                Message::Drop => "drop",
                Message::Close => "close",
                Message::Unavailable => "unavailable",
            },
        }))
    }

    pub async fn snapshot_answer(
        &self,
        canvas: &str,
        headers: &HeaderMap,
        message: &str,
        editing: bool,
    ) -> Response {
        let value = match self.snapshot(canvas, headers, message, editing).await {
            Ok(value) => value,
            Err(error) => {
                eprintln!("canvas access failed: {}", reasons(&*error));
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
        };
        match Json::of(&value).await {
            Ok(json) => json.answer(headers).await,
            Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        }
    }
}

pub(crate) fn facts_of(row: &Row) -> Result<Facts, Failure> {
    Ok(Facts {
        owner_id: row.try_get("owner_id")?,
        link_access: row.try_get("link_access")?,
        workspace_id: row.try_get("workspace_id")?,
        member: row.try_get("member")?,
        workspace_member: row.try_get("workspace_member")?,
        workspace_admin: row.try_get("workspace_admin")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::Settings;

    #[tokio::test]
    async fn a_database_that_does_not_answer_is_not_a_refusal() -> Result<(), Failure> {
        let database = Arc::new(Database::new("postgres://127.0.0.1:9/none", None)?);
        let settings = Settings {
            secret: "secret",
            origin: "http://127.0.0.1",
        };
        let access = CanvasAccess::new(
            Arc::clone(&database),
            Sessions::new(database, &settings),
            PathBuf::from("/nonexistent"),
        );
        assert_eq!(access.join(Who::Guest, "c").await, Join::Unavailable);
        assert_eq!(
            access.message(Who::Guest, "c", "cursor").await,
            Message::Unavailable
        );
        assert_eq!(
            access.refresh(Who::Guest, "c", true).await,
            Change::Unavailable
        );
        assert!(access.rights(&HeaderMap::new(), "c").await.is_err());
        Ok(())
    }

    fn facts(
        owner: Option<&str>,
        link: Option<&str>,
        workspace: Option<&str>,
        member: bool,
        workspace_member: bool,
        workspace_admin: bool,
    ) -> Facts {
        Facts {
            owner_id: owner.map(str::to_owned),
            link_access: link.map(str::to_owned),
            workspace_id: workspace.map(str::to_owned),
            member,
            workspace_member,
            workspace_admin,
        }
    }

    const LINKS: [Option<&str>; 6] = [
        None,
        Some("none"),
        Some("view"),
        Some("comment"),
        Some("edit"),
        Some("EDIT"),
    ];

    #[test]
    fn an_owner_member_or_workspace_member_edits_whatever_the_link_says() {
        for link in LINKS {
            let owner = facts(Some("owner"), link, None, false, false, false);
            assert_eq!(owner.role(Some("owner")), Some(Role::Edit));
            let member = facts(Some("owner"), link, None, true, false, false);
            assert_eq!(member.role(Some("member")), Some(Role::Edit));
            let teammate = facts(Some("owner"), link, Some("ws"), false, true, false);
            assert_eq!(teammate.role(Some("teammate")), Some(Role::Edit));
            let without_workspace = facts(Some("owner"), link, None, false, true, false);
            assert_eq!(without_workspace.role(Some("teammate")), link_role(link));
            let stranger = facts(Some("owner"), link, Some("ws"), false, false, false);
            assert_eq!(stranger.role(Some("stranger")), link_role(link));
        }
    }

    #[test]
    fn a_link_grants_its_level_to_a_signed_in_stranger() {
        let at = |link| facts(Some("owner"), link, None, false, false, false);
        assert_eq!(at(Some("view")).role(Some("u")), Some(Role::View));
        assert_eq!(at(Some("comment")).role(Some("u")), Some(Role::Comment));
        assert_eq!(at(Some("edit")).role(Some("u")), Some(Role::Edit));
        for link in [None, Some("none"), Some("EDIT"), Some("admin")] {
            assert_eq!(at(link).role(Some("u")), None, "{link:?}");
            assert_eq!(at(link).guest_role(), None, "{link:?}");
        }
        assert_eq!(at(Some("none")).role(None), None);
        assert_eq!(at(Some("edit")).role(None), None);
    }

    #[test]
    fn an_ownerless_canvas_stays_open_for_any_signed_in_person() {
        for owner in [None, Some("")] {
            let open = facts(owner, None, None, false, false, false);
            assert_eq!(open.role(Some("anyone")), Some(Role::Edit));
            assert_eq!(open.role(None), Some(Role::Edit));
            assert_eq!(open.guest_role(), None);
            assert!(!open.durable(Some("anyone")));
            assert!(!open.manage(Some("anyone")));
        }
    }

    #[test]
    fn a_share_link_is_never_durable_and_only_admins_manage() {
        let shared = facts(Some("owner"), Some("edit"), None, false, false, false);
        assert!(!shared.durable(Some("stranger")));
        assert!(shared.manage(Some("owner")));
        assert!(!shared.manage(Some("stranger")));
        let owned = facts(Some("owner"), None, None, false, false, false);
        assert!(owned.durable(Some("owner")));
        assert!(!owned.durable(Some("stranger")));
        assert!(owned.manage(Some("owner")));
        assert!(!owned.manage(Some("stranger")));
        let member = facts(Some("owner"), None, None, true, false, false);
        assert!(member.durable(Some("member")));
        assert!(member.manage(Some("owner")));
        assert!(!member.manage(Some("member")));
        let team = facts(Some("owner"), None, Some("ws"), false, true, false);
        assert!(team.durable(Some("teammate")));
        assert!(!team.manage(Some("teammate")));
        let admin = facts(Some("owner"), None, Some("ws"), false, true, true);
        assert!(admin.durable(Some("teammate")));
        assert!(admin.manage(Some("teammate")));
        assert!(!admin.manage(Some("")));
        assert!(!admin.durable(None));
        let gone = facts(Some("owner"), None, Some("gone"), false, false, false);
        assert!(!gone.durable(Some("teammate")));
        assert!(!gone.manage(Some("teammate")));
        assert_eq!(gone.role(Some("teammate")), None);
    }

    #[test]
    fn a_view_as_session_only_views() {
        let owner = facts(Some("owner"), None, None, false, false, false);
        assert_eq!(
            owner.rights("owner", false),
            Some(Rights {
                role: Role::Edit,
                durable: true,
                manage: true
            })
        );
        assert!(
            owner
                .rights("owner", false)
                .is_some_and(|rights| rights.may_write_durable())
        );
        assert_eq!(
            owner.rights("owner", true),
            Some(Rights {
                role: Role::View,
                durable: true,
                manage: false
            })
        );
        assert!(
            !owner
                .rights("owner", true)
                .is_some_and(|rights| rights.may_write_durable()),
            "a view-as session never writes"
        );
        let admin = facts(Some("owner"), None, Some("ws"), false, true, true);
        assert_eq!(
            admin.rights("teammate", false).map(|rights| rights.manage),
            Some(true)
        );
        assert_eq!(
            admin.rights("teammate", true).map(|rights| rights.manage),
            Some(false)
        );
        let shared = facts(Some("owner"), Some("edit"), None, false, false, false);
        assert_eq!(
            shared.rights("visitor", false),
            Some(Rights {
                role: Role::Edit,
                durable: false,
                manage: false
            })
        );
        assert!(
            !shared
                .rights("visitor", false)
                .is_some_and(|rights| rights.may_write_durable()),
            "a share link is never durable"
        );
        assert_eq!(
            owner.join_member("owner", true),
            Join::Enter {
                role: Role::View,
                guest: false,
                silent: true
            }
        );
        assert_eq!(
            owner.join_member("owner", false),
            Join::Enter {
                role: Role::Edit,
                guest: false,
                silent: false
            }
        );
        assert_eq!(owner.message("owner", true, "cursor"), Message::Drop);
        assert_eq!(owner.message("owner", true, "frames:load"), Message::Allow);
        assert_eq!(
            owner.change("owner", true, true),
            Change::Tell {
                role: Role::View,
                clear_editing: true
            }
        );
    }

    #[test]
    fn a_guest_views_only_an_owned_canvas_with_a_link() {
        let shared = facts(Some("owner"), Some("edit"), None, false, false, false);
        assert_eq!(
            shared.join_guest(),
            Join::Enter {
                role: Role::View,
                guest: true,
                silent: true
            }
        );
        assert_eq!(shared.guest_message("cursor"), Message::Drop);
        assert_eq!(shared.guest_message("frames:load"), Message::Close);
        assert_eq!(
            shared.guest_change(true),
            Change::Tell {
                role: Role::View,
                clear_editing: true
            }
        );
        for link in [None, Some("none"), Some("EDIT")] {
            let closed = facts(Some("owner"), link, None, false, false, false);
            assert_eq!(closed.join_guest(), Join::Close(GUEST_REFUSED));
            assert_eq!(closed.guest_message("cursor"), Message::Close);
            assert_eq!(closed.guest_change(true), Change::Cut);
        }
        let ownerless = facts(None, Some("edit"), None, false, false, false);
        assert_eq!(ownerless.join_guest(), Join::Close(GUEST_REFUSED));
    }

    #[test]
    fn room_messages_need_the_level_of_their_kind() {
        for view_kind in [
            "join",
            "cursor",
            "viewport",
            "frames:load",
            "composition:playhead",
        ] {
            assert_eq!(room_message_needs(view_kind), Role::View, "{view_kind}");
        }
        for edit_kind in ["editing", "frame:drag", "frame:delete", ""] {
            assert_eq!(room_message_needs(edit_kind), Role::Edit, "{edit_kind}");
        }
        let viewer = facts(Some("owner"), Some("view"), None, false, false, false);
        let commenter = facts(Some("owner"), Some("comment"), None, false, false, false);
        let editor = facts(Some("owner"), Some("edit"), None, false, false, false);
        for (facts, can_edit) in [(&viewer, false), (&commenter, false), (&editor, true)] {
            assert_eq!(facts.message("u", false, "cursor"), Message::Allow);
            assert_eq!(
                facts.message("u", false, "composition:playhead"),
                Message::Allow
            );
            assert_eq!(facts.message("u", false, "frames:load"), Message::Allow);
            for kind in ["editing", "frame:drag", "frame:delete"] {
                let wanted = if can_edit {
                    Message::Allow
                } else {
                    Message::Drop
                };
                assert_eq!(facts.message("u", false, kind), wanted, "{kind}");
            }
        }
        let private = facts(Some("owner"), None, None, false, false, false);
        assert_eq!(private.message("u", false, "cursor"), Message::Close);
        assert_eq!(private.message("u", false, "frames:load"), Message::Close);
    }

    #[test]
    fn a_role_change_cuts_or_tells_and_clears_editing_for_non_editors() {
        let shared = facts(Some("owner"), Some("view"), None, false, false, false);
        assert_eq!(
            shared.change("u", false, true),
            Change::Tell {
                role: Role::View,
                clear_editing: true
            }
        );
        assert_eq!(
            shared.change("u", false, false),
            Change::Tell {
                role: Role::View,
                clear_editing: false
            }
        );
        let commented = facts(Some("owner"), Some("comment"), None, false, false, false);
        assert_eq!(
            commented.change("u", false, true),
            Change::Tell {
                role: Role::Comment,
                clear_editing: true
            }
        );
        let edited = facts(Some("owner"), Some("edit"), None, false, false, false);
        assert_eq!(
            edited.change("u", false, true),
            Change::Tell {
                role: Role::Edit,
                clear_editing: false
            }
        );
        let private = facts(Some("owner"), None, None, false, false, false);
        assert_eq!(private.change("u", false, true), Change::Cut);
    }
}
