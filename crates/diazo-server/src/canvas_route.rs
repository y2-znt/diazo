//! `GET /api/canvases/<id>`, the first route Rust answers in front of Node: the
//! session from Postgres, the rights and the canvas from Node, kept until they
//! change. Everything but a canvas someone may open is left to Node.

use std::time::Duration;

use axum::{
    http::{HeaderMap, Method, Uri},
    response::Response,
};
use tokio::time::timeout;

use crate::{access::Access, canvases::Canvases};

/// Waiting for another request's copy included. Past it the caller asks Node.
const TIMEOUT: Duration = Duration::from_secs(10);

pub struct CanvasRoute {
    pub access: Access,
    pub canvases: Canvases,
}

impl CanvasRoute {
    /// `None` when Node has to answer.
    pub async fn answer(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Option<Response> {
        let (canvas, page) = asked(method, uri)?;
        let opened = async {
            let role = self.access.role(headers, canvas).await?;
            self.canvases.open(headers, canvas, role, page).await
        };
        timeout(TIMEOUT, opened)
            .await
            .inspect_err(|_| eprintln!("canvas left to node: no copy in time"))
            .ok()?
    }
}

/// The canvas and the page, when they are written as the app writes them. The
/// other ways Express reads an address are its own business.
fn asked<'a>(method: &Method, uri: &'a Uri) -> Option<(&'a str, Option<&'a str>)> {
    if method != Method::GET {
        return None;
    }
    let canvas = uri.path().strip_prefix("/api/canvases/")?;
    let page = match uri.query() {
        Some(query) => Some(query.strip_prefix("pageId=")?),
        None => None,
    };
    (is_plain(canvas) && page.is_none_or(is_plain_page)).then_some((canvas, page))
}

/// The first page of a canvas is named `<canvas>:page1`.
fn is_plain_page(id: &str) -> bool {
    id.split(':').all(is_plain)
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
        let read = |uri: &'static str| {
            let uri = Uri::from_static(uri);
            asked(&Method::GET, &uri)
                .map(|(canvas, page)| (canvas.to_owned(), page.map(str::to_owned)))
        };
        assert_eq!(read("/api/canvases/a_B-9"), Some(("a_B-9".into(), None)));
        assert_eq!(
            read("/api/canvases/a?pageId=page-1"),
            Some(("a".into(), Some("page-1".into())))
        );
        assert_eq!(
            read("/api/canvases/a?pageId=a:page1"),
            Some(("a".into(), Some("a:page1".into())))
        );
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
        ] {
            assert_eq!(asked(&Method::GET, &Uri::from_static(uri)), None, "{uri}");
        }
        for method in [Method::HEAD, Method::DELETE, Method::OPTIONS] {
            let uri = Uri::from_static("/api/canvases/a");
            assert_eq!(asked(&method, &uri), None, "{method}");
        }
    }
}
