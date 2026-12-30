//! What is read of a canvas, answered in front of Node: `GET /api/canvases/<id>`,
//! a version of a frame and the past of a design doc. The session comes from
//! Postgres and the rights from Node, kept until they change. Everything but an
//! answer someone may have is left to Node.

use std::{sync::Arc, time::Duration};

use axum::{
    http::{HeaderMap, Method, Uri},
    response::Response,
};
use tokio::time::timeout;

use crate::{
    access::{Access, On},
    canvases::Canvases,
    history::History,
    json::Json,
};

/// Waiting for another request's copy included. Past it the caller asks Node.
const TIMEOUT: Duration = Duration::from_secs(10);

pub struct CanvasRoute {
    pub access: Access,
    pub canvases: Option<Canvases>,
    pub history: History,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Asked<'a> {
    Canvas { id: &'a str, page: Option<&'a str> },
    Guideline { canvas: &'a str, name: &'a str },
    FrameVersion { frame: &'a str, id: &'a str },
    FrameVersions { frame: &'a str },
}

impl CanvasRoute {
    /// `None` when Node has to answer.
    pub async fn answer(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Option<Response> {
        let asked = asked(method, uri)?;
        let on = asked.on();
        let (role, json) = in_time(async {
            let role = self.access.role(headers, on).await?;
            Some((role, self.read(asked, role).await?))
        })
        .await?;
        let response = json.answer(headers).await;
        // Reading and packing take time: someone may have lost access meanwhile.
        let now = in_time(self.access.role(headers, on)).await?;
        (now == role).then_some(response)
    }

    async fn read(&self, asked: Asked<'_>, role: &'static str) -> Option<Arc<Json>> {
        match asked {
            Asked::Canvas { id, page } => self.canvases.as_ref()?.open(id, role, page).await,
            Asked::Guideline { canvas, name } => {
                self.history.of_guideline(canvas, name).await.map(Arc::new)
            }
            Asked::FrameVersion { frame, id } => {
                self.history.frame_version(frame, id).await.map(Arc::new)
            }
            Asked::FrameVersions { .. } => None,
        }
    }
}

impl<'a> Asked<'a> {
    fn on(&self) -> On<'a> {
        match *self {
            Asked::Canvas { id, .. } => On::Canvas(id),
            Asked::Guideline { canvas, .. } => On::Canvas(canvas),
            Asked::FrameVersion { frame, .. } | Asked::FrameVersions { frame } => On::Frame(frame),
        }
    }
}

async fn in_time<T>(work: impl Future<Output = Option<T>>) -> Option<T> {
    timeout(TIMEOUT, work)
        .await
        .inspect_err(|_| eprintln!("left to node: no answer in time"))
        .ok()?
}

/// What is asked for, when it is written as the app writes it. The other ways
/// Express reads an address are its own business.
pub(crate) fn asked<'a>(method: &Method, uri: &'a Uri) -> Option<Asked<'a>> {
    if method != Method::GET {
        return None;
    }
    let path: Vec<_> = uri.path().strip_prefix("/api/")?.split('/').collect();
    match (path.as_slice(), uri.query()) {
        (&["canvases", id], query) => {
            let page = match query {
                Some(query) => Some(query.strip_prefix("pageId=")?),
                None => None,
            };
            (is_plain(id) && page.is_none_or(is_plain_page)).then_some(Asked::Canvas { id, page })
        }
        (&["canvases", canvas, "guidelines", name, "history"], None) => {
            (is_plain(canvas) && is_plain_name(name)).then_some(Asked::Guideline { canvas, name })
        }
        (&["frames", frame, "versions", id], None) => {
            (is_plain(frame) && is_plain(id)).then_some(Asked::FrameVersion { frame, id })
        }
        (&["frames", frame, "versions"], None) => {
            is_plain(frame).then_some(Asked::FrameVersions { frame })
        }
        _ => None,
    }
}

/// The first page of a canvas is named `<canvas>:page1`.
fn is_plain_page(id: &str) -> bool {
    id.split(':').all(is_plain)
}

/// A design doc is named like a file, `design.md`.
fn is_plain_name(name: &str) -> bool {
    name.split('.').all(is_plain)
}

fn is_plain(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_address_is_ours() {
        let canvas = |id, page| Asked::Canvas { id, page };
        for (uri, expected) in [
            ("/api/canvases/a_B-9", canvas("a_B-9", None)),
            ("/api/canvases/a?pageId=page-1", canvas("a", Some("page-1"))),
            (
                "/api/canvases/a?pageId=a:page1",
                canvas("a", Some("a:page1")),
            ),
            (
                "/api/canvases/a/guidelines/Design.md/history",
                Asked::Guideline {
                    canvas: "a",
                    name: "Design.md",
                },
            ),
            (
                "/api/frames/f/versions/v-1",
                Asked::FrameVersion {
                    frame: "f",
                    id: "v-1",
                },
            ),
            (
                "/api/frames/f/versions",
                Asked::FrameVersions { frame: "f" },
            ),
        ] {
            let uri = Uri::from_static(uri);
            assert_eq!(asked(&Method::GET, &uri), Some(expected), "{uri}");
        }
    }

    #[test]
    fn the_others_are_for_node() {
        for uri in [
            "/api/canvases",
            "/api/canvases/",
            "/api/canvases/a/",
            "/api/canvases/a/frames",
            "/api//canvases/a",
            "/API/canvases/a",
            "/api/canvases/%61",
            "/api/canvases/a:page1",
            "/api/canvases/a?",
            "/api/canvases/a?pageId=",
            "/api/canvases/a?pageId=x&pageId=y",
            "/api/canvases/a?pageId[]=x",
            "/api/canvases/a?pageId=x+y",
            "/api/canvases/a?pageId=%78",
            "/api/canvases/a?pageId=:",
            "/api/canvases/a?pageid=x",
            "/api/canvases/a?v=1",
            "/api/canvases/a/guidelines/design.md",
            "/api/canvases/a/guidelines/design.md/history/",
            "/api/canvases/a/guidelines/design.md/history?v=1",
            "/api/canvases/a/guidelines/my%20doc/history",
            "/api/canvases/a/guidelines/../history",
            "/api/canvases/a:b/guidelines/design.md/history",
            "/api/frames/f/versions/",
            "/api/frames/f/versions/v/",
            "/api/frames/f/versions/v?x=1",
            "/api/frames/f/versions/v/restore",
            "/api/frames/f%20/versions/v",
        ] {
            assert_eq!(asked(&Method::GET, &Uri::from_static(uri)), None, "{uri}");
        }
        for method in [Method::HEAD, Method::DELETE, Method::OPTIONS] {
            let uri = Uri::from_static("/api/canvases/a");
            assert_eq!(asked(&method, &uri), None, "{method}");
        }
    }
}
