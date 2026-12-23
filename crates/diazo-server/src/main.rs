use std::{
    env,
    error::Error,
    io,
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    time::Duration,
};

use axum::{Router, serve::ListenerExt};
use tokio::{net::TcpListener, sync::oneshot, time::sleep};

/// Next to the Node server (4400) and the Gemini cloud worker (4401).
const DEFAULT_PORT: u16 = 4410;

/// How long open requests may take to finish once asked to stop.
const DRAIN: Duration = Duration::from_secs(5);

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let port = match env::var("PORT") {
        Ok(value) => value
            .parse()
            .map_err(|_| format!("PORT is not a port number: {value}"))?,
        Err(env::VarError::NotPresent) => DEFAULT_PORT,
        Err(error) => return Err(error.into()),
    };
    let node = match env::var("NODE_SERVER_URL") {
        Ok(url) if !url.is_empty() => Some(url),
        Ok(_) | Err(env::VarError::NotPresent) => None,
        Err(error) => return Err(error.into()),
    };
    // In front it takes the place of Node, which listens on every address.
    let (listener, app) = match node {
        Some(url) => {
            let app = diazo_server::front::router(&url)
                .map_err(|reason| format!("NODE_SERVER_URL: {reason}"))?;
            (bind_everywhere(port).await?, app)
        }
        None => (TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?, app()),
    };
    // Before the line below: whoever reads it may stop the server at once.
    let shutdown = shutdown_signal()?;
    println!("diazo-server http://{}", listener.local_addr()?);
    let (stop, stopped) = oneshot::channel::<()>();
    // Small answers leave at once, as Node sends them.
    let listener = listener.tap_io(|connection| {
        let _ = connection.set_nodelay(true);
    });
    let app = app.into_make_service_with_connect_info::<SocketAddr>();
    let server = axum::serve(listener, app).with_graceful_shutdown(async {
        let _ = stopped.await;
    });
    let drained = async {
        shutdown.await;
        let _ = stop.send(());
        sleep(DRAIN).await;
    };
    tokio::select! {
        result = server.into_future() => result?,
        () = drained => eprintln!("requests still open after {DRAIN:?}, stopping anyway"),
    }
    Ok(())
}

/// IPv6 and IPv4 at once, or IPv4 alone where there is no IPv6.
async fn bind_everywhere(port: u16) -> io::Result<TcpListener> {
    match TcpListener::bind((Ipv6Addr::UNSPECIFIED, port)).await {
        Err(error) if error.kind() != io::ErrorKind::AddrInUse => {
            TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await
        }
        bound => bound,
    }
}

fn app() -> Router {
    let app = diazo_server::app();
    // With a bucket the images are not on this disk: only Node can answer.
    let bucket = env::var_os("BUCKET").is_some_and(|name| !name.is_empty());
    if bucket {
        app
    } else {
        app.merge(diazo_server::backgrounds::router("data/assets"))
    }
}

/// Listens from the moment it is called, and resolves on Ctrl+C or on the
/// SIGTERM a container runtime sends.
#[cfg(unix)]
fn shutdown_signal() -> io::Result<impl Future<Output = ()>> {
    use tokio::signal::unix::{SignalKind, signal};

    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
        }
    })
}

#[cfg(windows)]
fn shutdown_signal() -> io::Result<impl Future<Output = ()>> {
    let mut interrupt = tokio::signal::windows::ctrl_c()?;
    Ok(async move {
        interrupt.recv().await;
    })
}
