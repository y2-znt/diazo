use std::{error::Error, net::SocketAddr};

use axum::{
    Json, Router,
    body::Body,
    extract::ConnectInfo,
    http::{HeaderMap, Method, Request, StatusCode, Uri, header},
    response::Response,
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tower::ServiceExt;

const LOCAL: &str = "127.0.0.1:50000";

/// Says what reached it, one entry per header line.
async fn echo(method: Method, uri: Uri, headers: HeaderMap, body: String) -> Json<Value> {
    let headers: Vec<String> = headers
        .iter()
        .map(|(name, value)| format!("{name}: {}", String::from_utf8_lossy(value.as_bytes())))
        .collect();
    Json(json!({
        "method": method.as_str(), "url": uri.to_string(), "headers": headers, "body": body,
    }))
}

async fn front() -> Result<Router, Box<dyn Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let node = format!("http://{}", listener.local_addr()?);
    tokio::spawn(axum::serve(listener, Router::new().fallback(echo)).into_future());
    Ok(diazo_server::front::router(&node)?)
}

async fn send(
    front: Router,
    peer: &str,
    mut request: Request<Body>,
) -> Result<Response, Box<dyn Error>> {
    let peer: SocketAddr = peer.parse()?;
    request.extensions_mut().insert(ConnectInfo(peer));
    Ok(front.oneshot(request).await?)
}

async fn json(response: Response) -> Result<Value, Box<dyn Error>> {
    let body = response.into_body().collect().await?.to_bytes();
    Ok(serde_json::from_slice(&body)?)
}

fn values<'a>(seen: &'a Value, name: &str) -> Vec<&'a str> {
    let prefix = format!("{name}: ");
    let lines = seen["headers"].as_array().into_iter().flatten();
    lines
        .filter_map(|line| line.as_str()?.strip_prefix(&prefix))
        .collect()
}

#[tokio::test]
async fn node_gets_the_request_as_it_was_sent() -> Result<(), Box<dyn Error>> {
    let request = Request::post("/api/%2e%2E//a%2Fb/?q=%20+&&x")
        .header(header::HOST, "diazo.example")
        .header(header::COOKIE, "a=1")
        .header(header::COOKIE, "b=2")
        .body(Body::from("hello"))?;
    let seen = json(send(front().await?, LOCAL, request).await?).await?;
    assert_eq!(seen["method"], "POST");
    assert_eq!(seen["url"], "/api/%2e%2E//a%2Fb/?q=%20+&&x");
    assert_eq!(seen["body"], "hello");
    assert_eq!(values(&seen, "host"), ["diazo.example"]);
    assert_eq!(values(&seen, "cookie"), ["a=1", "b=2"]);
    assert_eq!(values(&seen, "via"), ["1.1 diazo-server"]);
    Ok(())
}

#[tokio::test]
async fn what_speaks_about_one_connection_stays_on_it() -> Result<(), Box<dyn Error>> {
    let request = Request::get("/")
        .header(header::CONNECTION, "close, X-Mine")
        .header("keep-alive", "timeout=5")
        .header(header::TE, "trailers")
        .header(header::UPGRADE, "h2c")
        .header("x-mine", "1")
        .header("x-other", "1")
        .body(Body::empty())?;
    let seen = json(send(front().await?, LOCAL, request).await?).await?;
    for gone in ["connection", "keep-alive", "te", "upgrade", "x-mine"] {
        assert!(values(&seen, gone).is_empty(), "{gone}");
    }
    assert_eq!(values(&seen, "x-other"), ["1"]);
    Ok(())
}

#[tokio::test]
async fn node_learns_who_asks() -> Result<(), Box<dyn Error>> {
    let cases: [(&str, Option<&str>, &[&str]); 5] = [
        ("203.0.113.9:4000", None, &["203.0.113.9"]),
        ("[::ffff:203.0.113.9]:4000", None, &["203.0.113.9"]),
        // Only these may be a person on this machine, for Node.
        (LOCAL, None, &[]),
        ("[::ffff:127.0.0.1]:4000", None, &[]),
        // The proxy that names the client is the one that connects.
        ("10.0.0.2:4000", Some("203.0.113.9"), &["203.0.113.9"]),
    ];
    for (peer, named, expected) in cases {
        let mut request = Request::get("/");
        if let Some(named) = named {
            request = request.header("x-forwarded-for", named);
        }
        let response = send(front().await?, peer, request.body(Body::empty())?).await?;
        let seen = json(response).await?;
        assert_eq!(values(&seen, "x-forwarded-for"), expected, "{peer}");
    }
    Ok(())
}

#[tokio::test]
async fn without_node_the_client_is_told_to_try_again() -> Result<(), Box<dyn Error>> {
    // Bound, then dropped: nobody listens there.
    let closed = TcpListener::bind("127.0.0.1:0").await?.local_addr()?;
    let front = diazo_server::front::router(&format!("http://{closed}"))?;
    let response = send(front, LOCAL, Request::get("/").body(Body::empty())?).await?;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let body = json(response).await?;
    assert_eq!(body["error"], "the server is not available, try again");
    Ok(())
}

#[test]
fn node_is_an_http_origin() {
    for good in ["http://127.0.0.1:4400", "http://localhost:4400/"] {
        assert!(diazo_server::front::router(good).is_ok(), "{good}");
    }
    for bad in [
        "",
        "127.0.0.1:4400",
        "https://127.0.0.1:4400",
        "http://127.0.0.1:4400/api",
        "http://127.0.0.1:4400/?a",
    ] {
        assert!(diazo_server::front::router(bad).is_err(), "{bad}");
    }
}
