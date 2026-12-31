//! The built web app, the files Vite copies from `public/`, and the crawler
//! files `/robots.txt` and `/sitemap.xml`, as Express serves them.

use std::{
    io,
    path::{Path as FsPath, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Router,
    body::Body,
    extract::{Request, State},
    http::{
        HeaderMap, HeaderValue, Method, StatusCode, Uri,
        header::{
            ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, ETAG,
            IF_MATCH, IF_RANGE, IF_UNMODIFIED_SINCE, LAST_MODIFIED, RANGE,
        },
    },
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, SeekFrom},
};

use crate::fresh::{express_etag, is_fresh};

/// A larger file goes to Node, which streams it: here it would sit in memory.
const MAX_BUFFERED: u64 = 1024 * 1024;
const NOT_FOUND: &[u8] = b"Not Found";
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
const REVALIDATE: &str = "public, max-age=0";

/// The folder Vite builds, `dist`, and the public origin crawler files name.
#[derive(Clone)]
pub struct Web {
    dist: PathBuf,
    base_url: String,
    production: bool,
}

impl Web {
    pub fn new(dist: impl Into<PathBuf>, base_url: impl Into<String>, production: bool) -> Self {
        Self {
            dist: dist.into(),
            base_url: base_url.into().trim_end_matches('/').to_owned(),
            production,
        }
    }

    /// `None` when Node has to answer.
    pub async fn answer(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Option<Response> {
        if method != Method::GET && method != Method::HEAD {
            return None;
        }
        let path = uri.path();
        if path == "/robots.txt" {
            if self.base_url.is_empty() {
                return None;
            }
            let body = format!(
                "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /c/\n\nSitemap: {}/sitemap.xml\n",
                self.base_url
            );
            return Some(special(
                method,
                headers,
                body.into_bytes(),
                "text/plain; charset=utf-8",
            ));
        }
        if path == "/sitemap.xml" {
            if self.base_url.is_empty() {
                return None;
            }
            let body = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n  <url><loc>{}/</loc></url>\n</urlset>\n",
                self.base_url
            );
            return Some(special(
                method,
                headers,
                body.into_bytes(),
                "application/xml; charset=utf-8",
            ));
        }
        if !self.production {
            return None;
        }
        let decoded = decoded_path(path)?;
        if decoded
            .split('/')
            .any(|segment| segment == "." || segment == "..")
        {
            // Node normalizes dot segments in its URL parser; its static
            // middleware owns the answer.
            return None;
        }
        if decoded.to_ascii_lowercase().starts_with("/assets/") {
            // Express matches the mount loosely; on a case-insensitive disk a
            // file found under /ASSETS would be served with the wrong cache.
            if !path.starts_with("/assets/") || !decoded.starts_with("/assets/") {
                return None;
            }
            return self.asset(method, &decoded, headers).await;
        }
        if let Some(answer) = self.public_file(method, &decoded, headers).await {
            return Some(answer);
        }
        if spa_path(&decoded) {
            let file = match open_file(&self.dist.join("index.html")).await {
                Ok(Opened::File(file)) => file,
                _ => return None,
            };
            return self
                .serve(file, "index.html", method, headers, REVALIDATE)
                .await;
        }
        None
    }

    async fn asset(&self, method: &Method, path: &str, headers: &HeaderMap) -> Option<Response> {
        let rel = path.strip_prefix("/assets/")?;
        if rel.is_empty() || rel.ends_with('/') {
            return None;
        }
        for part in rel.split('/') {
            if part.is_empty() || part == "." || part == ".." {
                return None;
            }
        }
        // serve-static ignores a dotfile only when the last part is one; a
        // dot directory such as `.vite/manifest.json` is served.
        if rel
            .rsplit('/')
            .next()
            .is_some_and(|name| name.starts_with('.'))
        {
            return Some(not_found(method, headers));
        }
        let file = match open_file(&self.dist.join("assets").join(rel)).await {
            Ok(Opened::File(file)) => file,
            Ok(Opened::Missing) => return Some(not_found(method, headers)),
            // A folder gets a redirect from serve-static; Node keeps it.
            Ok(Opened::Directory) => return None,
            Err(error) => {
                eprintln!("/assets/{rel}: {error}");
                return None;
            }
        };
        self.serve(file, rel, method, headers, IMMUTABLE).await
    }

    async fn public_file(
        &self,
        method: &Method,
        path: &str,
        headers: &HeaderMap,
    ) -> Option<Response> {
        if path == "/" || path.ends_with('/') || reserved(path) {
            return None;
        }
        let rel = path.strip_prefix('/')?;
        for part in rel.split('/') {
            if part.is_empty() || part == "." || part == ".." {
                return None;
            }
        }
        if rel
            .rsplit('/')
            .next()
            .is_some_and(|name| name.starts_with('.'))
        {
            return None;
        }
        let file = match open_file(&self.dist.join(rel)).await {
            Ok(Opened::File(file)) => file,
            Ok(Opened::Missing | Opened::Directory) => return None,
            Err(error) => {
                eprintln!("{path}: {error}");
                return None;
            }
        };
        self.serve(file, rel, method, headers, REVALIDATE).await
    }

    async fn serve(
        &self,
        mut file: Open,
        name: &str,
        method: &Method,
        headers: &HeaderMap,
        cache: &'static str,
    ) -> Option<Response> {
        // `send` answers these with a 412.
        if headers.contains_key(IF_MATCH) || headers.contains_key(IF_UNMODIFIED_SINCE) {
            return None;
        }
        // A file type this module does not know keeps Node's MIME table.
        let content_type = mime_for(name)?;
        let etag = file_etag(file.len, file.modified);
        let last_modified = httpdate::fmt_http_date(file.modified);
        let fresh = is_fresh(headers, &etag, Some(file.modified));
        let common = [
            (ETAG, HeaderValue::from_str(&etag).ok()?),
            (LAST_MODIFIED, HeaderValue::from_str(&last_modified).ok()?),
            (CACHE_CONTROL, HeaderValue::from_static(cache)),
            (ACCEPT_RANGES, HeaderValue::from_static("bytes")),
        ];
        if fresh {
            return Some((StatusCode::NOT_MODIFIED, common).into_response());
        }
        let range = if headers.contains_key(RANGE) {
            if headers.contains_key(IF_RANGE) || headers.get_all(RANGE).iter().count() != 1 {
                return None;
            }
            let value = headers.get(RANGE)?.to_str().ok()?;
            match requested_range(value, file.len)? {
                Range::Full => None,
                Range::Single(start, end) => Some((start, end)),
                Range::ToNode => return None,
            }
        } else {
            None
        };
        let sent = range.map_or(file.len, |(start, end)| end - start + 1);
        if method == Method::GET && sent > MAX_BUFFERED {
            return None;
        }
        let (status, length, content_range, body) = match range {
            Some((start, end)) => {
                let length = end - start + 1;
                let body = if method == Method::HEAD {
                    Body::empty()
                } else {
                    file.file.seek(SeekFrom::Start(start)).await.ok()?;
                    let mut bytes = vec![0_u8; usize::try_from(length).ok()?];
                    file.file.read_exact(&mut bytes).await.ok()?;
                    Body::from(bytes)
                };
                (
                    StatusCode::PARTIAL_CONTENT,
                    length,
                    Some(format!("bytes {start}-{end}/{}", file.len)),
                    body,
                )
            }
            None => {
                let body = if method == Method::HEAD {
                    Body::empty()
                } else {
                    let mut bytes = Vec::new();
                    file.file.read_to_end(&mut bytes).await.ok()?;
                    Body::from(bytes)
                };
                (StatusCode::OK, file.len, None, body)
            }
        };
        let mut response = Response::new(body);
        *response.status_mut() = status;
        let out = response.headers_mut();
        for (name, value) in common {
            out.insert(name, value);
        }
        out.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
        out.insert(
            CONTENT_LENGTH,
            HeaderValue::from_str(&length.to_string()).ok()?,
        );
        if let Some(content_range) = content_range {
            out.insert(CONTENT_RANGE, HeaderValue::from_str(&content_range).ok()?);
        }
        Some(response)
    }
}

/// A router for a standalone Rust server. Node keeps all other paths.
pub fn router(web: Web) -> Router {
    Router::new().fallback(answer).with_state(web)
}

async fn answer(State(web): State<Web>, request: Request) -> Response {
    let method = request.method().clone();
    let uri = request.uri().clone();
    let headers = request.headers().clone();
    web.answer(&method, &uri, &headers)
        .await
        .unwrap_or_else(|| StatusCode::NOT_FOUND.into_response())
}

struct Open {
    file: File,
    len: u64,
    modified: SystemTime,
}

enum Opened {
    File(Open),
    Missing,
    Directory,
}

async fn open_file(path: &FsPath) -> io::Result<Opened> {
    let file = match File::open(path).await {
        Ok(file) => file,
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::InvalidFilename
            ) =>
        {
            return Ok(Opened::Missing);
        }
        Err(error) => return Err(error),
    };
    let metadata = file.metadata().await?;
    if !metadata.is_file() {
        return Ok(Opened::Directory);
    }
    // Node rounds a file date to the nearest millisecond; the tag uses it.
    let modified = metadata.modified()? + Duration::from_micros(500);
    Ok(Opened::File(Open {
        file,
        len: metadata.len(),
        modified,
    }))
}

fn special(
    method: &Method,
    headers: &HeaderMap,
    body: Vec<u8>,
    content_type: &'static str,
) -> Response {
    let etag = express_etag(&body);
    let Ok(etag_value) = HeaderValue::from_str(&etag) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if is_fresh(headers, &etag, None) {
        return (StatusCode::NOT_MODIFIED, [(ETAG, etag_value)]).into_response();
    }
    let mut response = Response::new(if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(body.clone())
    });
    let out = response.headers_mut();
    out.insert(ETAG, etag_value);
    out.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    if let Ok(length) = HeaderValue::from_str(&body.len().to_string()) {
        out.insert(CONTENT_LENGTH, length);
    }
    response
}

fn not_found(method: &Method, _headers: &HeaderMap) -> Response {
    let etag = express_etag(NOT_FOUND);
    let mut response = Response::new(if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(NOT_FOUND)
    });
    *response.status_mut() = StatusCode::NOT_FOUND;
    let out = response.headers_mut();
    out.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    out.insert(CONTENT_LENGTH, HeaderValue::from_static("9"));
    if let Ok(value) = HeaderValue::from_str(&etag) {
        out.insert(ETAG, value);
    }
    response
}

enum Range {
    Full,
    Single(u64, u64),
    ToNode,
}

/// Only a single, satisfiable byte range is answered here. The other forms
/// go to Node, which has the whole of `send`'s range and 416 answers.
fn requested_range(value: &str, len: u64) -> Option<Range> {
    let value = value.trim_start();
    let Some(spec) = value.strip_prefix("bytes=") else {
        return Some(Range::Full);
    };
    if spec.contains(',') || len == 0 {
        return Some(Range::ToNode);
    }
    let spec = spec.trim();
    let Some((start, end)) = spec.split_once('-') else {
        return Some(Range::ToNode);
    };
    if start.is_empty() {
        let suffix: u64 = end.parse().ok()?;
        if suffix == 0 || suffix > len {
            return Some(Range::ToNode);
        }
        return Some(Range::Single(len - suffix, len - 1));
    }
    let start: u64 = start.parse().ok()?;
    if start >= len {
        return Some(Range::ToNode);
    }
    let end = if end.is_empty() {
        len - 1
    } else {
        let end: u64 = end.parse().ok()?;
        if end < start {
            return Some(Range::ToNode);
        }
        end.min(len - 1)
    };
    Some(Range::Single(start, end))
}

/// `etag` for a file as `send` writes it: the size and the file date in hex.
fn file_etag(length: u64, modified: SystemTime) -> String {
    let millis = modified
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis());
    format!(r#"W/"{length:x}-{millis:x}""#)
}

/// The value Express sends for the kinds of file a build contains. Other
/// extensions go to Node, whose MIME table knows more.
fn mime_for(name: &str) -> Option<&'static str> {
    let extension = name.rsplit_once('.').map(|(_, extension)| extension);
    let extension = extension.unwrap_or_default().to_ascii_lowercase();
    Some(match extension.as_str() {
        "html" | "htm" => "text/html; charset=UTF-8",
        "js" | "mjs" => "application/javascript; charset=UTF-8",
        "css" => "text/css; charset=UTF-8",
        "json" | "map" => "application/json; charset=UTF-8",
        "txt" => "text/plain; charset=UTF-8",
        "md" => "text/markdown; charset=UTF-8",
        "yaml" => "text/yaml; charset=UTF-8",
        "csv" => "text/csv; charset=UTF-8",
        "xml" => "application/xml",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "webmanifest" => "application/manifest+json",
        _ => return None,
    })
}

/// Percent-decoded path, only when every escape is well formed.
fn decoded_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len()
                || !bytes[index + 1].is_ascii_hexdigit()
                || !bytes[index + 2].is_ascii_hexdigit()
            {
                return None;
            }
            index += 3;
        } else {
            index += 1;
        }
    }
    let decoded = percent_decode_str(raw).decode_utf8().ok()?.into_owned();
    if decoded.contains('\0') || decoded.contains('\\') {
        return None;
    }
    Some(decoded)
}

/// Routes Node owns or that are not files. A file in `dist` never shadows them.
fn reserved(path: &str) -> bool {
    matches!(
        path,
        "/healthz"
            | "/healthz/"
            | "/healthz/store"
            | "/healthz/renderer"
            | "/mcp"
            | "/mcp/"
            | "/relay"
            | "/relay/"
            | "/robots.txt"
            | "/sitemap.xml"
    ) || [
        "/api",
        "/internal",
        "/i",
        "/a",
        "/bg",
        "/u",
        "/relay",
        "/webhooks",
        "/ingest",
        "/gemini-cloud",
        "/local-agent",
        "/.well-known",
        "/oauth2",
        "/ws",
    ]
    .iter()
    .any(|prefix| {
        path == *prefix
            || path
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

/// The client routes from `src/App.tsx`. A new route left out still reaches
/// Node; one listed here gets the shell from Rust.
fn spa_path(path: &str) -> bool {
    path == "/"
        || path == "/oauth/consent"
        || ["/c/", "/desktop/", "/w/", "/l/"]
            .iter()
            .any(|prefix| path.starts_with(prefix))
        || [
            "/admin",
            "/settings",
            "/community",
            "/integrations",
            "/libraries",
            "/automations",
        ]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shell_paths_are_the_apps() {
        for path in [
            "/",
            "/c/abc",
            "/c/abc/proto",
            "/desktop/signin",
            "/desktop/handoff",
            "/desktop/connect/codex",
            "/oauth/consent",
            "/admin",
            "/settings/account",
            "/community",
            "/integrations",
            "/libraries",
            "/automations/1",
            "/w/ws-1",
            "/l/lib-1",
        ] {
            assert!(spa_path(path), "{path}");
        }
        for path in [
            "/api/me",
            "/assets/x.js",
            "/favicon.ico",
            "/unknown",
            "/healthz",
        ] {
            assert!(!spa_path(path), "{path}");
        }
    }

    #[test]
    fn node_routes_never_come_from_dist() {
        for path in ["/healthz", "/mcp", "/api/me", "/a/x.png", "/bg/x.webp"] {
            assert!(reserved(path), "{path}");
        }
        for path in ["/", "/favicon.ico", "/doop-sync.js", "/assets/x.js"] {
            assert!(!reserved(path), "{path}");
        }
    }

    #[test]
    fn only_a_plain_single_range_is_ours() {
        assert!(matches!(
            requested_range("bytes=0-9", 20),
            Some(Range::Single(0, 9))
        ));
        assert!(matches!(
            requested_range("bytes=10-", 20),
            Some(Range::Single(10, 19))
        ));
        assert!(matches!(
            requested_range("bytes=-5", 20),
            Some(Range::Single(15, 19))
        ));
        assert!(matches!(
            requested_range("bytes=-999", 20),
            Some(Range::ToNode)
        ));
        assert!(matches!(
            requested_range("bytes=15-99", 20),
            Some(Range::Single(15, 19))
        ));
        assert!(matches!(
            requested_range("items=0-9", 20),
            Some(Range::Full)
        ));
        assert!(matches!(
            requested_range("bytes=0-1,3-4", 20),
            Some(Range::ToNode)
        ));
        assert!(matches!(
            requested_range("bytes=20-", 20),
            Some(Range::ToNode)
        ));
        assert!(matches!(
            requested_range("bytes=9-2", 20),
            Some(Range::ToNode)
        ));
    }
}
