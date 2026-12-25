use std::{
    env,
    error::Error,
    io,
    net::{Ipv4Addr, Ipv6Addr},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use axum::Router;
use diazo_server::{
    access::Access,
    canvas_route::CanvasRoute,
    canvases::Canvases,
    database::Database,
    front::Parts,
    history::History,
    node::Node,
    preferences::Preferences,
    rooms::Rooms,
    serve::{HEADERS_TIMEOUT, serve},
    session::{Sessions, Settings},
};
use socket2::SockRef;
use tokio::{
    net::{TcpListener, TcpSocket},
    sync::oneshot,
    time::sleep,
};

type Failure = Box<dyn Error + Send + Sync>;

/// Next to the Node server (4400) and the Gemini cloud worker (4401).
const DEFAULT_PORT: u16 = 4410;

/// How long open requests may take to finish once asked to stop.
const DRAIN: Duration = Duration::from_secs(5);

/// Connections that may wait to be accepted, as for `TcpListener::bind`.
const BACKLOG: u32 = 1024;

/// Bytes of canvases to keep.
const CANVASES: usize = 128 * 1024 * 1024;

#[tokio::main]
async fn main() -> Result<(), Failure> {
    let port = match env::var("PORT") {
        Ok(value) => value
            .parse()
            .map_err(|_| format!("PORT is not a port number: {value}"))?,
        Err(env::VarError::NotPresent) => DEFAULT_PORT,
        Err(error) => return Err(error.into()),
    };
    // In front it takes the place of Node, which listens on every address.
    let (listener, app) = match variable("NODE_SERVER_URL")? {
        Some(url) => {
            let versions = variable("CANVAS_VERSIONS_FILE")?.map(PathBuf::from);
            let parts = match versions {
                Some(versions) => Parts {
                    rooms: Some(Rooms::new(&url, versions.clone())?),
                    canvases: canvas_route(&url, versions.clone()),
                    preferences: preferences_route(versions),
                },
                None => Parts::default(),
            };
            let app = diazo_server::front::router(&url, parts)
                .map_err(|reason| format!("NODE_SERVER_URL: {reason}"))?;
            (bind_everywhere(port).await?, app)
        }
        None => (TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?, app()),
    };
    // Before the line below: whoever reads it may stop the server at once.
    let shutdown = shutdown_signal()?;
    println!("diazo-server http://{}", listener.local_addr()?);
    let (stop, stopped) = oneshot::channel::<()>();
    let server = serve(listener, app, HEADERS_TIMEOUT, async {
        let _ = stopped.await;
    });
    let drained = async {
        shutdown.await;
        let _ = stop.send(());
        sleep(DRAIN).await;
    };
    tokio::select! {
        () = server => {},
        () = drained => eprintln!("requests still open after {DRAIN:?}, stopping anyway"),
    }
    Ok(())
}

/// An empty variable is one that is not set, as for Node.
fn variable(name: &str) -> Result<Option<String>, Failure> {
    match env::var(name) {
        Ok(value) => Ok(Some(value).filter(|value| !value.is_empty())),
        Err(env::VarError::NotPresent) => Ok(None),
        // Its own message repeats the value, and it may be a secret.
        Err(env::VarError::NotUnicode(_)) => Err(format!("{name} is not valid UTF-8").into()),
    }
}

/// What is wrong with its settings takes nothing away: Node answers these
/// routes too.
fn canvas_route(node: &str, versions: PathBuf) -> Option<CanvasRoute> {
    let build = || {
        let needed = |name| -> Result<String, Failure> {
            Ok(variable(name)?.ok_or_else(|| format!("{name} is not set"))?)
        };
        let database = Arc::new(Database::new(
            &needed("DATABASE_URL")?,
            variable("PGSSLMODE")?.as_deref(),
        )?);
        let settings = Settings {
            secret: &needed("BETTER_AUTH_SECRET")?,
            origin: &needed("BETTER_AUTH_URL")?,
        };
        let sessions = Sessions::new(Arc::clone(&database), &settings);
        let node = Arc::new(Node::new(node, versions));
        Ok(CanvasRoute {
            access: Access::new(sessions, Arc::clone(&node)),
            canvases: Canvases::new(node, CANVASES),
            history: History(database),
        })
    };
    build()
        .inspect_err(|error: &Failure| eprintln!("every canvas is left to node: {error}"))
        .ok()
}

/// The preferences a person stars or picks, written here (ADR 0019). Without
/// the database settings they stay with Node.
fn preferences_route(versions: PathBuf) -> Option<Preferences> {
    let build = || -> Result<Preferences, Failure> {
        let needed = |name| -> Result<String, Failure> {
            Ok(variable(name)?.ok_or_else(|| format!("{name} is not set"))?)
        };
        let database = Arc::new(Database::new(
            &needed("DATABASE_URL")?,
            variable("PGSSLMODE")?.as_deref(),
        )?);
        let secret = needed("BETTER_AUTH_SECRET")?;
        let origin = needed("BETTER_AUTH_URL")?;
        let sessions = Sessions::new(
            Arc::clone(&database),
            &Settings {
                secret: &secret,
                origin: &origin,
            },
        );
        Ok(Preferences::new(database, sessions, versions))
    };
    build()
        .inspect_err(|error| eprintln!("preferences stay with node: {error}"))
        .ok()
}

/// IPv6 and IPv4 at once, or IPv4 alone where there is no IPv6.
async fn bind_everywhere(port: u16) -> io::Result<TcpListener> {
    match bind_both(port) {
        Err(error) if error.kind() != io::ErrorKind::AddrInUse => {
            TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await
        }
        bound => bound,
    }
}

/// Windows, and a Linux with `net.ipv6.bindv6only`, keep IPv4 out unless told
/// otherwise. Node tells them too.
fn bind_both(port: u16) -> io::Result<TcpListener> {
    let socket = TcpSocket::new_v6()?;
    SockRef::from(&socket).set_only_v6(false)?;
    // As `TcpListener::bind` does. On Windows, it would let two servers share a port.
    #[cfg(unix)]
    socket.set_reuseaddr(true)?;
    socket.bind((Ipv6Addr::UNSPECIFIED, port).into())?;
    socket.listen(BACKLOG)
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpStream;

    #[tokio::test]
    async fn ipv4_and_ipv6_both_reach_it() -> io::Result<()> {
        let listener = bind_everywhere(0).await?;
        let port = listener.local_addr()?.port();
        TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
        if listener.local_addr()?.is_ipv6() {
            TcpStream::connect((Ipv6Addr::LOCALHOST, port)).await?;
        }
        Ok(())
    }
}
