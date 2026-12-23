//! `/bg/<id>.webp` and `/bg/<id>-t.webp`: the curated background library, read
//! from the disk store of `server/storage.ts`.

use std::{io, path::PathBuf};

use axum::{
    Router,
    extract::{Path, State},
    http::{
        HeaderMap, StatusCode,
        header::{CACHE_CONTROL, CONTENT_TYPE, ETAG, X_CONTENT_TYPE_OPTIONS},
    },
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use sha1::{Digest, Sha1};

use crate::fresh::is_fresh;

/// `store` is the folder Node writes to, `data/assets`.
pub fn router(store: impl Into<PathBuf>) -> Router {
    Router::new()
        .route("/bg/{file}", get(background))
        .route("/bg/{file}/", get(background))
        .with_state(store.into().join("bg"))
}

async fn background(
    State(folder): State<PathBuf>,
    Path(file): Path<String>,
    request: HeaderMap,
) -> Response {
    if !is_background(&file) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let bytes = match tokio::fs::read(folder.join(&file)).await {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return StatusCode::NOT_FOUND.into_response();
        }
        Err(error) => {
            eprintln!("/bg/{file}: {error}");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let etag = express_etag(&bytes);
    let fresh = is_fresh(&request, &etag, None);
    let headers = [
        (ETAG, etag.as_str()),
        // An id never gets other bytes.
        (CACHE_CONTROL, "public, max-age=31536000, immutable"),
        (X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ];
    if fresh {
        (StatusCode::NOT_MODIFIED, headers).into_response()
    } else {
        (headers, [(CONTENT_TYPE, "image/webp")], bytes).into_response()
    }
}

/// The names `keyForFile` accepts. No dot or slash before the extension, so
/// the path cannot leave the folder.
fn is_background(file: &str) -> bool {
    file.strip_suffix(".webp").is_some_and(|id| {
        !id.is_empty()
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

/// The tag Express gives a body, so a copy cached from Node stays valid here.
fn express_etag(body: &[u8]) -> String {
    let hash = STANDARD_NO_PAD.encode(Sha1::digest(body));
    format!(r#"W/"{:x}-{hash}""#, body.len())
}
