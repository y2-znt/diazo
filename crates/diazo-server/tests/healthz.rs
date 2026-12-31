use std::error::Error;

use axum::{
    body::Body,
    http::{Method, Request, StatusCode, header},
    response::Response,
};
use http_body_util::BodyExt;
use tower::ServiceExt;

async fn send(method: Method, path: &str) -> Result<Response, Box<dyn Error>> {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .body(Body::empty())?;
    Ok(diazo_server::app().oneshot(request).await?)
}

#[tokio::test]
async fn get_says_ok_in_json() -> Result<(), Box<dyn Error>> {
    let response = send(Method::GET, "/healthz").await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/json; charset=utf-8"
    );
    let body = response.into_body().collect().await?.to_bytes();
    assert_eq!(body.as_ref(), br#"{"ok":true}"#);
    Ok(())
}

#[tokio::test]
async fn a_query_string_changes_nothing() -> Result<(), Box<dyn Error>> {
    let response = send(Method::GET, "/healthz?probe=1").await?;
    assert_eq!(response.status(), StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn a_trailing_slash_answers_too() -> Result<(), Box<dyn Error>> {
    let response = send(Method::GET, "/healthz/").await?;
    assert_eq!(response.status(), StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn head_answers_without_a_body() -> Result<(), Box<dyn Error>> {
    let response = send(Method::HEAD, "/healthz").await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.into_body().collect().await?.to_bytes().is_empty());
    Ok(())
}

#[tokio::test]
async fn other_methods_are_refused() -> Result<(), Box<dyn Error>> {
    let response = send(Method::POST, "/healthz").await?;
    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    Ok(())
}

#[tokio::test]
async fn routes_still_on_express_are_not_found() -> Result<(), Box<dyn Error>> {
    for path in ["/", "/api/canvases", "/healthz/store", "/healthz/renderer"] {
        let response = send(Method::GET, path).await?;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
    }
    Ok(())
}
