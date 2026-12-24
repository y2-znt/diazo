//! Whether someone may do what they ask, in one line for a route:
//! `access.role(headers, canvas).await?`. `None` leaves the request to Node, so
//! that a refusal is always its own, status and words.
//!
//! Only for GET: Node refuses to write to an admin who views as someone else,
//! and that is not looked at here.
//!
//! The rights come from Node and are kept until the canvas changes: they move
//! its number on like any other change.

use std::{
    collections::HashMap,
    error::Error,
    sync::{Arc, Mutex},
};

use axum::http::{HeaderMap, HeaderName};

use crate::{
    canvases::lock,
    node::{Node, encoded},
    session::Sessions,
};

type Failure = Box<dyn Error + Send + Sync>;

const ROLE: HeaderName = HeaderName::from_static("x-canvas-role");

/// About 2 MB. Past it they are all asked again.
const MOST_RIGHTS: usize = 10_000;

/// `shared/canvasRole.ts`
const ROLES: [&str; 3] = ["view", "comment", "edit"];

/// What someone may do on a canvas, since that version of it at the latest.
#[derive(Clone)]
struct Right {
    role: &'static str,
    version: u64,
}

pub struct Access {
    sessions: Sessions,
    node: Arc<Node>,
    /// By canvas and user. Only of those who may open it.
    rights: Mutex<HashMap<(String, String), Right>>,
}

impl Access {
    pub fn new(sessions: Sessions, node: Arc<Node>) -> Self {
        Self {
            sessions,
            node,
            rights: Mutex::default(),
        }
    }

    /// What the sender of a GET request may do on the canvas.
    pub async fn role(&self, headers: &HeaderMap, canvas: &str) -> Option<&'static str> {
        let user = self.sessions.user(headers).await?;
        self.role_of(canvas, &user)
            .await
            .inspect_err(|error| eprintln!("rights left to node: {error}"))
            .ok()?
    }

    /// What this user may do on the canvas now, or `None` when they may not
    /// open it or it does not exist.
    async fn role_of(&self, canvas: &str, user: &str) -> Result<Option<&'static str>, Failure> {
        let name = (canvas.to_owned(), user.to_owned());
        let kept = lock(&self.rights).get(&name).cloned();
        if let Some(Right { role, version }) = kept
            && version == self.node.version_of(canvas)?
        {
            return Ok(Some(role));
        }
        let path = format!("{}/role?user={}", encoded(canvas), encoded(user));
        let (response, version) = self.node.ask(&path).await?;
        let given = response.headers().get(ROLE);
        let role = given.and_then(|given| ROLES.into_iter().find(|role| given == role));
        let mut rights = lock(&self.rights);
        if rights.len() >= MOST_RIGHTS {
            rights.clear();
        }
        match role {
            Some(role) => rights.insert(name, Right { role, version }),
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
        node::{VERSION, tests::versions},
        session::Settings,
    };

    #[tokio::test]
    async fn rights_take_a_bounded_room() -> Result<(), Failure> {
        let answer = async |Path(canvas): Path<String>| {
            let role = (canvas != "closed").then_some([(ROLE, "view")]);
            (StatusCode::NO_CONTENT, [(VERSION, "0")], role, ())
        };
        let app = Router::new().route("/internal/canvases/{canvas}/role", get(answer));
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let origin = format!("http://{}", listener.local_addr()?);
        tokio::spawn(async { axum::serve(listener, app).await });
        let file = versions("rights")?;
        let sessions = Sessions::new(&Settings {
            database: "postgres://127.0.0.1:9/none",
            secret: "secret",
            origin: &origin,
        })?;
        let access = Access::new(sessions, Arc::new(Node::new(&origin, file.clone())));
        let kept = || lock(&access.rights).len();

        assert_eq!(access.role_of("closed", "7").await?, None);
        assert_eq!(kept(), 0);
        let right = || Right {
            role: "edit",
            version: 0,
        };
        let users = (0..MOST_RIGHTS).map(|user| (("a".to_owned(), user.to_string()), right()));
        lock(&access.rights).extend(users);
        assert_eq!(access.role_of("a", "7").await?, Some("edit"));
        assert_eq!(access.role_of("a", "new").await?, Some("view"));
        assert_eq!(kept(), 1);
        Ok(fs::remove_file(file)?)
    }
}
