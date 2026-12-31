//! Serving an app on a port anybody may reach.

use std::{convert::Infallible, net::SocketAddr, pin::pin, time::Duration};

use axum::{
    Router,
    extract::ConnectInfo,
    http::{Request, StatusCode, header::CONTENT_LENGTH},
    response::Response,
    serve::{Listener, ListenerExt},
};
use hyper::{
    body::Incoming,
    server::conn::http1,
    service::{Service, service_fn},
};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use tokio::{net::TcpListener, sync::watch};

/// How long a connection may wait for the end of a request's headers, the time
/// spent unused before them included. Node counts the two apart: 60 s and 5 s.
pub const HEADERS_TIMEOUT: Duration = Duration::from_secs(30);

/// Node takes 1,000, and those we add must fit: older versions drop the rest
/// without a word, and `X-Forwarded-For` comes last. hyper stops at 100.
const HEADERS: usize = 990;

/// `axum::serve`, which has no such limit: there, a client that never finishes
/// its headers keeps its connection for ever.
///
/// Ends once `stop` resolved and the open requests are answered.
pub async fn serve(
    listener: TcpListener,
    app: Router,
    headers_timeout: Duration,
    stop: impl Future<Output = ()>,
) {
    let mut http = http1::Builder::new();
    http.timer(TokioTimer::new())
        .header_read_timeout(headers_timeout)
        .max_headers(HEADERS);
    // Small answers leave at once, as Node sends them.
    let mut listener = listener.tap_io(|connection| {
        let _ = connection.set_nodelay(true);
    });
    let app = TowerToHyperService::new(app);
    let (stopping, watcher) = watch::channel(());
    let mut stop = pin!(stop);
    loop {
        let (connection, peer) = tokio::select! {
            accepted = listener.accept() => accepted,
            () = &mut stop => break,
        };
        let app = app.clone();
        let answer = service_fn(move |request| answer(app.clone(), peer, request));
        let connection = http
            .serve_connection(TokioIo::new(connection), answer)
            .with_upgrades();
        let mut watcher = watcher.clone();
        tokio::spawn(async move {
            let mut connection = pin!(connection);
            // An error is a client leaving, or one that took too long.
            tokio::select! {
                _ = &mut connection => {}
                _ = watcher.changed() => {
                    connection.as_mut().graceful_shutdown();
                    let _ = connection.await;
                }
            }
        });
    }
    drop((listener, watcher));
    // Each connection holds a watcher until it is over.
    stopping.send_replace(());
    stopping.closed().await;
}

async fn answer(
    app: TowerToHyperService<Router>,
    peer: SocketAddr,
    mut request: Request<Incoming>,
) -> Result<Response, Infallible> {
    request.extensions_mut().insert(ConnectInfo(peer));
    let mut response = match app.call(request).await {
        Ok(response) => response,
        Err(never) => match never {},
    };
    // Axum adds `content-length: 0` to an empty response; Express sends none
    // on a 304, and hyper would keep it on a HEAD.
    if response.status() == StatusCode::NOT_MODIFIED {
        response.headers_mut().remove(CONTENT_LENGTH);
    }
    Ok(response)
}
