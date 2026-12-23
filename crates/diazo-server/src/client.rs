//! `/assets/<file>`: the built client. Only Vite writes that folder, and each
//! name carries a hash of its content.

use std::{
    io,
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Router,
    body::Body,
    extract::{Path, State},
    http::{
        HeaderMap, Method, StatusCode,
        header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG, LAST_MODIFIED},
    },
    response::{IntoResponse, Response},
    routing::get,
};
use tokio::fs::File;
use tokio_util::io::ReaderStream;

use crate::fresh::is_fresh;

/// Every read goes through another thread: by 64 KB, a file cost twice the CPU.
const CHUNK: usize = 256 * 1024;

/// `assets` is the folder Vite builds, `dist/assets`.
pub fn router(assets: impl Into<PathBuf>) -> Router {
    Router::new()
        .route("/assets/{file}", get(asset))
        .with_state(assets.into())
}

async fn asset(
    State(folder): State<PathBuf>,
    Path(name): Path<String>,
    method: Method,
    request: HeaderMap,
) -> Response {
    let Some(content_type) = content_type(&name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (file, length, modified) = match open(folder.join(&name)).await {
        Ok(Some(found)) => found,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            eprintln!("/assets/{name}: {error}");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let etag = express_etag(length, modified);
    let fresh = is_fresh(&request, &etag, Some(modified));
    let headers = [
        (ETAG, etag),
        (LAST_MODIFIED, httpdate::fmt_http_date(modified)),
        (
            CACHE_CONTROL,
            "public, max-age=31536000, immutable".to_owned(),
        ),
    ];
    if fresh {
        return (StatusCode::NOT_MODIFIED, headers).into_response();
    }
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from_stream(ReaderStream::with_capacity(file, CHUNK))
    };
    let entity = [
        (CONTENT_TYPE, content_type.to_owned()),
        (CONTENT_LENGTH, length.to_string()),
    ];
    (headers, entity, body).into_response()
}

/// None when there is no such file. Its size and date come from the open file,
/// so they describe the bytes that will be sent.
async fn open(path: PathBuf) -> io::Result<Option<(File, u64, SystemTime)>> {
    let file = match File::open(path).await {
        Ok(file) => file,
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::InvalidFilename
            ) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    let metadata = file.metadata().await?;
    if !metadata.is_file() {
        return Ok(None);
    }
    // Node rounds a file date to the nearest millisecond; the tag cuts it.
    let modified = metadata.modified()? + Duration::from_micros(500);
    Ok(Some((file, metadata.len(), modified)))
}

/// The value Express sends for the kinds of file a build contains. None for a
/// name Vite does not write, which also keeps the path inside the folder.
fn content_type(name: &str) -> Option<&'static str> {
    let plain = name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'));
    if !plain || name.starts_with('.') {
        return None;
    }
    Some(match name.rsplit_once('.')?.1 {
        "js" => "application/javascript; charset=UTF-8",
        "css" => "text/css; charset=UTF-8",
        "json" | "map" => "application/json; charset=UTF-8",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "webp" => "image/webp",
        _ => return None,
    })
}

/// The tag Express gives a file, so a copy cached from Node stays valid here.
fn express_etag(length: u64, modified: SystemTime) -> String {
    let millis = modified
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis());
    format!(r#"W/"{length:x}-{millis:x}""#)
}
