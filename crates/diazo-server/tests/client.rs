use std::{error::Error, fs, path::PathBuf};

use axum::{
    body::Body,
    http::{Request, StatusCode, header},
    response::Response,
};
use http_body_util::BodyExt;
use tower::ServiceExt;

/// A build of its own per test, next to a file that must stay out of reach.
fn build(test: &str) -> Result<PathBuf, Box<dyn Error>> {
    let dist = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("client-{test}"));
    let assets = dist.join("assets");
    fs::create_dir_all(assets.join("folder.js"))?;
    fs::write(assets.join("index-Ab_1.js"), "x".repeat(600_000))?;
    fs::write(assets.join(".hidden.js"), "hidden")?;
    fs::write(assets.join("notes.txt"), "not from Vite")?;
    fs::create_dir_all(assets.join("sub"))?;
    fs::write(dist.join("private.js"), "private")?;
    Ok(assets)
}

async fn get(test: &str, path: &str, tag: Option<&str>) -> Result<Response, Box<dyn Error>> {
    let mut request = Request::builder().uri(path);
    if let Some(tag) = tag {
        request = request.header(header::IF_NONE_MATCH, tag);
    }
    let router = diazo_server::client::router(build(test)?);
    Ok(router.oneshot(request.body(Body::empty())?).await?)
}

#[tokio::test]
async fn a_file_larger_than_one_read_arrives_whole() -> Result<(), Box<dyn Error>> {
    let response = get("whole", "/assets/index-Ab_1.js", None).await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_LENGTH], "600000");
    let body = response.into_body().collect().await?.to_bytes();
    assert_eq!(body.as_ref(), "x".repeat(600_000).as_bytes());
    Ok(())
}

#[tokio::test]
async fn any_tag_gets_an_empty_304() -> Result<(), Box<dyn Error>> {
    let response = get("tag", "/assets/index-Ab_1.js", Some("*")).await?;
    assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    assert!(response.into_body().collect().await?.to_bytes().is_empty());
    Ok(())
}

#[tokio::test]
async fn only_files_of_the_build_are_readable() -> Result<(), Box<dyn Error>> {
    for path in [
        "/assets/",
        "/assets/missing.js",
        "/assets/folder.js",
        "/assets/.hidden.js",
        "/assets/notes.txt",
        "/assets/../private.js",
        "/assets/..%2Fprivate.js",
        "/assets/..%5Cprivate.js",
        // Does not start with a dot, and passes through a folder that exists.
        "/assets/sub%2F..%2F..%2Fprivate.js",
        "/assets/index-Ab_1.js%00",
        "/private.js",
    ] {
        let response = get("outside", path, None).await?;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
    }
    let too_long = format!("/assets/{}.js", "x".repeat(300));
    let response = get("outside", &too_long, None).await?;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    Ok(())
}
