use std::{error::Error, net::SocketAddr, time::Duration};

use axum::{
    Json, Router,
    body::Body,
    extract::ConnectInfo,
    http::{HeaderMap, Method, Request, StatusCode, Uri, header},
    response::Response,
};
use diazo_server::front::Parts;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{sleep, timeout},
};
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
    Ok(diazo_server::front::router(&node, Parts::default())?)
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

fn hello() -> Result<Request<Body>, Box<dyn Error>> {
    let request = Request::get("/").header(header::HOST, "diazo.example");
    Ok(request.body(Body::empty())?)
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
        .header(header::HOST, "diazo.example")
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
async fn connection_cannot_hide_who_asks_from_node() -> Result<(), Box<dyn Error>> {
    let request = Request::get("/")
        .header(header::HOST, "diazo.example")
        .header(header::CONNECTION, "Host, X-Forwarded-For, Forwarded")
        .header("x-forwarded-for", "203.0.113.9")
        .header("forwarded", "for=203.0.113.9")
        .body(Body::empty())?;
    let seen = json(send(front().await?, LOCAL, request).await?).await?;
    assert_eq!(values(&seen, "host"), ["diazo.example"]);
    assert_eq!(values(&seen, "x-forwarded-for"), ["203.0.113.9"]);
    assert_eq!(values(&seen, "forwarded"), ["for=203.0.113.9"]);
    Ok(())
}

#[tokio::test]
async fn a_request_names_its_site() -> Result<(), Box<dyn Error>> {
    let nameless = Request::get("/").body(Body::empty())?;
    let response = send(front().await?, LOCAL, nameless).await?;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    Ok(())
}

#[tokio::test]
async fn a_websocket_needs_http_11() -> Result<(), Box<dyn Error>> {
    for (protocol, answered) in [("WebSocket", 426), ("h2c", 200)] {
        let mut client = connect(front().await?).await?;
        let head = format!(
            "GET /ws HTTP/1.0\r\nHost: a\r\nConnection: upgrade\r\nUpgrade: {protocol}\r\n\r\n"
        );
        client.write_all(head.as_bytes()).await?;
        let answer = until_closed(&mut client).await?;
        let status = format!("HTTP/1.0 {answered}");
        assert!(answer.starts_with(&status), "{protocol}: {answer}");
    }
    Ok(())
}

#[tokio::test]
async fn node_learns_who_asks() -> Result<(), Box<dyn Error>> {
    let cases: [(&str, Option<&str>, &[&str]); 8] = [
        ("203.0.113.9:4000", None, &["203.0.113.9"]),
        ("[::ffff:203.0.113.9]:4000", None, &["203.0.113.9"]),
        // Only these may be a person on this machine, for Node.
        (LOCAL, None, &[]),
        ("[::ffff:127.0.0.1]:4000", None, &[]),
        // The proxy that names the client is the one that connects.
        ("10.0.0.2:4000", Some("203.0.113.9"), &["203.0.113.9"]),
        // Empty, it names nobody: Node would see a caller on this machine.
        ("203.0.113.9:4000", Some(""), &["203.0.113.9"]),
        ("203.0.113.9:4000", Some(" , "), &["203.0.113.9"]),
        (LOCAL, Some(""), &[""]),
    ];
    for (peer, named, expected) in cases {
        let mut request = Request::get("/").header(header::HOST, "diazo.example");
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
    let front = diazo_server::front::router(&format!("http://{closed}"), Parts::default())?;
    let response = send(front, LOCAL, hello()?).await?;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let body = json(response).await?;
    assert_eq!(body["error"], "the server is not available, try again");
    Ok(())
}

#[test]
fn node_is_an_http_origin() {
    for good in ["http://127.0.0.1:4400", "http://localhost:4400/"] {
        assert!(
            diazo_server::front::router(good, Parts::default()).is_ok(),
            "{good}"
        );
    }
    for bad in [
        "",
        "127.0.0.1:4400",
        "https://127.0.0.1:4400",
        "http://127.0.0.1:4400/api",
        "http://127.0.0.1:4400/?a",
    ] {
        assert!(
            diazo_server::front::router(bad, Parts::default()).is_err(),
            "{bad}"
        );
    }
}

const LIMIT: Duration = Duration::from_millis(200);

async fn connect(app: Router) -> Result<TcpStream, Box<dyn Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    tokio::spawn(diazo_server::serve::serve(
        listener,
        app,
        LIMIT,
        std::future::pending(),
    ));
    Ok(TcpStream::connect(address).await?)
}

/// Everything until the server closes, which it must do.
async fn until_closed(connection: &mut TcpStream) -> Result<String, Box<dyn Error>> {
    let mut answer = Vec::new();
    timeout(LIMIT * 20, connection.read_to_end(&mut answer)).await??;
    Ok(String::from_utf8(answer)?)
}

#[tokio::test]
async fn a_connection_without_a_whole_request_is_closed() -> Result<(), Box<dyn Error>> {
    for (sent, answered) in [
        ("", false),
        ("GET / HTTP/1.1\r\nHost: a\r\nX-Slow: ", false),
        ("GET / HTTP/1.1\r\nHost: a\r\n\r\n", true),
    ] {
        let mut client = connect(front().await?).await?;
        client.write_all(sent.as_bytes()).await?;
        let answer = until_closed(&mut client).await?;
        assert_eq!(answer.starts_with("HTTP/1.1 200"), answered, "{sent:?}");
    }
    Ok(())
}

#[tokio::test]
async fn a_request_may_have_many_headers_but_fewer_than_node_drops() -> Result<(), Box<dyn Error>> {
    for (count, status) in [(989, "200"), (990, "431")] {
        let mut client = connect(Router::new().fallback(echo)).await?;
        let many: String = (0..count).map(|n| format!("x-{n}: 1\r\n")).collect();
        let head = format!("GET / HTTP/1.1\r\nHost: a\r\n{many}\r\n");
        client.write_all(head.as_bytes()).await?;
        let answer = until_closed(&mut client).await?;
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status}")),
            "{answer}"
        );
        assert_eq!(answer.contains("x-988: 1"), status == "200", "{answer}");
    }
    Ok(())
}

#[tokio::test]
async fn a_body_may_take_longer_than_the_headers() -> Result<(), Box<dyn Error>> {
    let mut client = connect(front().await?).await?;
    let head = "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\n\r\n";
    client.write_all(head.as_bytes()).await?;
    for byte in b"slow" {
        sleep(LIMIT / 2).await;
        client.write_all(&[*byte]).await?;
    }
    let answer = until_closed(&mut client).await?;
    assert!(answer.contains(r#""body":"slow""#), "{answer}");
    Ok(())
}

#[tokio::test]
async fn an_answer_and_a_socket_may_stay_silent() -> Result<(), Box<dyn Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let node = format!("http://{}", listener.local_addr()?);
    tokio::spawn(async move {
        let (mut client, _) = listener.accept().await?;
        let _ = client.read(&mut [0; 1024]).await?;
        sleep(LIMIT * 3).await;
        let switched =
            "HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: websocket\r\n\r\n";
        client.write_all(switched.as_bytes()).await?;
        sleep(LIMIT * 3).await;
        client.write_all(b"late").await
    });
    let mut client = connect(diazo_server::front::router(&node, Parts::default())?).await?;
    let head = "GET / HTTP/1.1\r\nHost: a\r\nConnection: upgrade\r\nUpgrade: websocket\r\n\r\n";
    client.write_all(head.as_bytes()).await?;
    let answer = until_closed(&mut client).await?;
    assert!(answer.starts_with("HTTP/1.1 101"), "{answer}");
    assert!(answer.ends_with("late"), "{answer}");
    Ok(())
}
