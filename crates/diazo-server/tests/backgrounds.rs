use std::{error::Error, fs, path::PathBuf};

use axum::{
    body::Body,
    http::{Request, StatusCode, header},
    response::Response,
};
use http_body_util::BodyExt;
use tower::ServiceExt;

/// A store of its own per test, with a file that must stay out of reach.
fn store(test: &str) -> Result<PathBuf, Box<dyn Error>> {
    let store = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("backgrounds-{test}"));
    fs::create_dir_all(store.join("bg/folder.webp"))?;
    fs::write(store.join("bg/dawn.webp"), b"RIFF\0\xffWEBP")?;
    fs::write(store.join("private.webp"), b"private")?;
    Ok(store)
}

async fn get(test: &str, path: &str, tag: Option<&str>) -> Result<Response, Box<dyn Error>> {
    let mut request = Request::builder().uri(path);
    if let Some(tag) = tag {
        request = request.header(header::IF_NONE_MATCH, tag);
    }
    let router = diazo_server::backgrounds::router(store(test)?);
    Ok(router.oneshot(request.body(Body::empty())?).await?)
}

#[tokio::test]
async fn an_image_is_served_byte_for_byte() -> Result<(), Box<dyn Error>> {
    let response = get("bytes", "/bg/dawn.webp", None).await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "image/webp");
    let body = response.into_body().collect().await?.to_bytes();
    assert_eq!(body.as_ref(), b"RIFF\0\xffWEBP");
    Ok(())
}

#[tokio::test]
async fn its_own_tag_gets_an_empty_304() -> Result<(), Box<dyn Error>> {
    let first = get("tag", "/bg/dawn.webp", None).await?;
    let tag = first.headers()[header::ETAG].to_str()?;
    let second = get("tag", "/bg/dawn.webp", Some(tag)).await?;
    assert_eq!(second.status(), StatusCode::NOT_MODIFIED);
    assert!(second.into_body().collect().await?.to_bytes().is_empty());
    Ok(())
}

#[tokio::test]
async fn nothing_outside_the_library_is_readable() -> Result<(), Box<dyn Error>> {
    for path in [
        "/bg/missing.webp",
        "/bg/.webp",
        "/bg/dawn.png",
        "/bg/dawn.webp.webp",
        "/bg/../private.webp",
        "/bg/..%2Fprivate.webp",
        "/bg/..%5Cprivate.webp",
        "/bg/dawn%00.webp",
        "/private.webp",
    ] {
        let response = get("outside", path, None).await?;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
    }
    Ok(())
}

#[tokio::test]
async fn an_unreadable_file_is_an_error_not_a_miss() -> Result<(), Box<dyn Error>> {
    let response = get("unreadable", "/bg/folder.webp", None).await?;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    Ok(())
}
