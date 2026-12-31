//! Whether someone may do what they ask, in one line for a route:
//! `access.role(headers, On::Canvas(id)).await?`. `None` leaves the request to Node, so
//! that a refusal is always its own, status and words.
//!
//! Only for GET: Node refuses to write to an admin who views as someone else,
//! and that is not looked at here.
//!
//! The rights come from Node and are kept until the canvas changes: they move
//! its number on like any other change. Under `DIAZO_TEST_CANVAS_OWNER=1` they
//! come from Postgres instead (`canvas_access`), fresh on every check.

use std::{
    collections::HashMap,
    error::Error,
    sync::{Arc, Mutex},
};

use axum::http::{HeaderMap, HeaderName};

use crate::{
    canvas_access::{CanvasAccess, Role},
    canvases::lock,
    node::{Node, encoded},
    session::Sessions,
};

type Failure = Box<dyn Error + Send + Sync>;

const ROLE: HeaderName = HeaderName::from_static("x-canvas-role");
/// The canvas asked for, or the one the frame is on.
const CANVAS: HeaderName = HeaderName::from_static("x-canvas-id");

/// About 2 MB. Past it they are all asked again.
const MOST_RIGHTS: usize = 10_000;

/// `shared/canvasRole.ts`
const ROLES: [&str; 3] = ["view", "comment", "edit"];

/// What someone asks for: a canvas, or a frame, which has the rights of its canvas.
#[derive(Clone, Copy)]
pub enum On<'a> {
    Canvas(&'a str),
    Frame(&'a str),
}

/// What someone may do on a canvas, since that version of it at the latest.
#[derive(Clone)]
struct Right {
    canvas: String,
    role: &'static str,
    version: u64,
}

pub struct Access {
    sessions: Sessions,
    node: Arc<Node>,
    /// Set under `DIAZO_TEST_CANVAS_OWNER=1`: roles come from Postgres, never Node.
    canvas_access: Option<Arc<CanvasAccess>>,
    /// By what is asked for, as `Node` is asked, and user. Only of those who may open it.
    rights: Mutex<HashMap<(String, String), Right>>,
}

impl Access {
    pub fn new(sessions: Sessions, node: Arc<Node>) -> Self {
        Self {
            sessions,
            node,
            canvas_access: None,
            rights: Mutex::default(),
        }
    }

    /// Decides from Postgres instead of asking Node's `/role` route.
    pub fn deciding(sessions: Sessions, node: Arc<Node>, canvas_access: Arc<CanvasAccess>) -> Self {
        Self {
            sessions,
            node,
            canvas_access: Some(canvas_access),
            rights: Mutex::default(),
        }
    }

    /// What the sender of a GET request may do there.
    pub async fn role(&self, headers: &HeaderMap, on: On<'_>) -> Option<&'static str> {
        if let Some(access) = &self.canvas_access {
            return access.read_role(headers, on).await.map(Role::as_str);
        }
        let user = self.sessions.user(headers).await?;
        self.role_of(on, &user)
            .await
            .inspect_err(|error| eprintln!("rights left to node: {error}"))
            .ok()?
    }

    /// What this user may do there now, or `None` when they may not open it or
    /// it does not exist.
    async fn role_of(&self, on: On<'_>, user: &str) -> Result<Option<&'static str>, Failure> {
        let asked = match on {
            On::Canvas(id) => format!("canvases/{}", encoded(id)),
            On::Frame(id) => format!("frames/{}", encoded(id)),
        };
        let path = format!("{asked}/role?user={}", encoded(user));
        let name = (asked, user.to_owned());
        let kept = lock(&self.rights).get(&name).cloned();
        if let Some(right) = kept
            && right.version == self.node.version_of(&right.canvas)?
        {
            return Ok(Some(right.role));
        }
        let (response, version) = self.node.ask(&path).await?;
        let said = |name| response.headers().get(name)?.to_str().ok();
        let role = said(ROLE).and_then(|given| ROLES.into_iter().find(|role| given == *role));
        let right = role.zip(said(CANVAS)).map(|(role, canvas)| Right {
            canvas: canvas.to_owned(),
            role,
            version,
        });
        let mut rights = lock(&self.rights);
        if rights.len() >= MOST_RIGHTS {
            rights.clear();
        }
        match right {
            Some(right) => rights.insert(name, right),
            None => rights.remove(&name),
        };
        Ok(role)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use axum::{Router, extract::Path, http::StatusCode, routing::get};
    use tokio::net::TcpListener;

    use super::*;
    use crate::{
        database::Database,
        node::{VERSION, tests::versions},
        session::Settings,
    };

    #[tokio::test]
    async fn rights_take_a_bounded_room() -> Result<(), Failure> {
        let answer = async |Path(canvas): Path<String>| {
            let role = (canvas != "closed").then_some([(ROLE, "view"), (CANVAS, "a")]);
            (StatusCode::NO_CONTENT, [(VERSION, "0")], role, ())
        };
        let app = Router::new().route("/internal/canvases/{canvas}/role", get(answer));
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let origin = format!("http://{}", listener.local_addr()?);
        tokio::spawn(async { axum::serve(listener, app).await });
        let file = versions("rights")?;
        let database = Arc::new(Database::new("postgres://127.0.0.1:9/none", None)?);
        let settings = Settings {
            secret: "secret",
            origin: &origin,
        };
        let sessions = Sessions::new(database, &settings);
        let access = Access::new(sessions, Arc::new(Node::new(&origin, file.clone())));
        let kept = || lock(&access.rights).len();

        assert_eq!(access.role_of(On::Canvas("closed"), "7").await?, None);
        assert_eq!(kept(), 0);
        let right = || Right {
            canvas: "a".to_owned(),
            role: "edit",
            version: 0,
        };
        let users =
            (0..MOST_RIGHTS).map(|user| (("canvases/a".to_owned(), user.to_string()), right()));
        lock(&access.rights).extend(users);
        assert_eq!(access.role_of(On::Canvas("a"), "7").await?, Some("edit"));
        assert_eq!(access.role_of(On::Canvas("a"), "new").await?, Some("view"));
        assert_eq!(kept(), 1);
        Ok(fs::remove_file(file)?)
    }
}
