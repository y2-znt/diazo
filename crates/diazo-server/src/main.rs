mod password;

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
    agent_default::AgentDefault,
    agent_keys::AgentKeys,
    automations::Automations,
    canvas_access::CanvasAccess,
    canvas_cards::CardRoutes,
    canvas_chat::ChatRoutes,
    canvas_components::ComponentRoutes,
    canvas_content::ContentRoutes,
    canvas_design::DesignRoutes,
    canvas_edits::CanvasEdits,
    canvas_feedback_routes::FeedbackRoutes,
    canvas_frames::FrameRoutes,
    canvas_lifecycle::{CanvasLifecycle, Events},
    canvas_load::CanvasLoad,
    canvas_owner::CanvasOwner,
    canvas_reviews::ReviewRoutes,
    canvas_route::CanvasRoute,
    canvas_runs_routes::RunRoutes,
    canvases::Canvases,
    connections::{self, Config as ConnectionsConfig, Connections},
    database::Database,
    front::Parts,
    history::History,
    job_host::JobHost,
    linear_api::{Config as LinearApiConfig, LinearApi},
    local_agents::LocalAgents,
    mail::{Config as MailConfig, Mail},
    mcp_connections::McpConnections,
    mcp_metadata::McpMetadata,
    model_accounts::ModelAccounts,
    node::Node,
    notifications::Notifications,
    preferences::Preferences,
    rooms::Rooms,
    serve::{HEADERS_TIMEOUT, serve},
    service_webhooks::{Config as ServiceWebhooksConfig, ServiceWebhooks},
    session::{Sessions, Settings},
    session_writes::SessionWrites,
    web::Web,
    webhook_outbound::WebhookOutbound,
    workspaces::Workspaces,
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

/// A canvas left unused this long leaves the owner's memory, as in Node.
const CANVAS_IDLE_MS: u64 = 10 * 60_000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum CanvasMode {
    Node,
    Rust,
}

fn canvas_mode() -> Result<CanvasMode, Failure> {
    match variable("CANVAS_OWNER")?.as_deref() {
        None | Some("node") => Ok(CanvasMode::Node),
        Some("rust") => Ok(CanvasMode::Rust),
        Some(other) => Err(format!("CANVAS_OWNER is not node or rust: {other}").into()),
    }
}

fn main() -> Result<(), Failure> {
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--password-worker")) {
        return password::run();
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--next-run")) {
        return next_run();
    }
    serve_http()
}

/// The local trial settings only work in a debug build outside production.
fn check_trial_settings(
    debug: bool,
    production: bool,
    writes: Option<&str>,
    preview: Option<&str>,
    load: Option<&str>,
    edits: Option<&str>,
    owner: Option<&str>,
) -> Result<(), Failure> {
    for (name, value) in [
        ("DIAZO_TEST_SESSION_WRITES", writes),
        ("DIAZO_TEST_SESSION_PREVIEW", preview),
        ("DIAZO_TEST_CANVAS_LOAD", load),
        ("DIAZO_TEST_CANVAS_EDITS", edits),
        ("DIAZO_TEST_CANVAS_OWNER", owner),
    ] {
        if value == Some("1") && (!debug || production) {
            return Err(
                format!("{name} is only available in a debug build outside production").into(),
            );
        }
    }
    Ok(())
}

#[tokio::main]
async fn serve_http() -> Result<(), Failure> {
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--preflight")) {
        return preflight().await;
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--migrate")) {
        return migrate().await;
    }
    let production = variable("NODE_ENV")?.as_deref() == Some("production");
    let mode = canvas_mode()?;
    let owner_mode = matches!(mode, CanvasMode::Rust);
    if owner_mode && variable("NODE_SERVER_URL")?.is_none() {
        return Err(
            "CANVAS_OWNER=rust needs NODE_SERVER_URL, a database and CANVAS_VERSIONS_FILE".into(),
        );
    }
    check_trial_settings(
        cfg!(debug_assertions),
        production,
        variable("DIAZO_TEST_SESSION_WRITES")?.as_deref(),
        variable("DIAZO_TEST_SESSION_PREVIEW")?.as_deref(),
        variable("DIAZO_TEST_CANVAS_LOAD")?.as_deref(),
        variable("DIAZO_TEST_CANVAS_EDITS")?.as_deref(),
        variable("DIAZO_TEST_CANVAS_OWNER")?.as_deref(),
    )?;
    let port = match env::var("PORT") {
        Ok(value) => value
            .parse()
            .map_err(|_| format!("PORT is not a port number: {value}"))?,
        Err(env::VarError::NotPresent) => DEFAULT_PORT,
        Err(error) => return Err(error.into()),
    };
    // Said on the line that says it listens: Node then writes what Rust would.
    let mut left = "";
    let mailer_configured = variable("SMTP_HOST")?.is_some();
    let billing_enabled =
        variable("BILLING_ENABLED")?.is_some() || variable("STRIPE_SECRET_KEY")?.is_some();
    // In front it takes the place of Node, which listens on every address.
    let (listener, app) = match variable("NODE_SERVER_URL")? {
        Some(url) => {
            let versions = match variable("CANVAS_VERSIONS_FILE")? {
                Some(versions) => Some(PathBuf::from(versions)),
                None if owner_mode => {
                    return Err("CANVAS_OWNER=rust needs CANVAS_VERSIONS_FILE".into());
                }
                None => None,
            };
            let web = Web::new(
                "dist",
                variable("BETTER_AUTH_URL")?.unwrap_or_default(),
                production,
            );
            let mut connections_reseal: Option<Arc<Database>> = None;
            let mut parts = match versions {
                Some(versions) => {
                    let rooms = Rooms::new(&url, versions.clone())?;
                    let node = Arc::new(Node::new(&url, versions.clone()));
                    let mail = Mail::new(
                        versions.clone(),
                        MailConfig {
                            host: variable("SMTP_HOST")?.filter(|host| !host.is_empty()),
                            port: variable("SMTP_PORT")?
                                .and_then(|port| port.parse::<u16>().ok())
                                .unwrap_or(587),
                            user: variable("SMTP_USER")?.filter(|user| !user.is_empty()),
                            pass: variable("SMTP_PASS")?.filter(|pass| !pass.is_empty()),
                            secure: variable("SMTP_SECURE")?.is_some_and(|value| {
                                matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes")
                            }),
                            from: variable("EMAIL_FROM")?
                                .filter(|from| !from.is_empty())
                                .unwrap_or_else(|| "Diazo <no-reply@localhost>".to_owned()),
                        },
                    )?;
                    let core = match core() {
                        Ok(core) => {
                            let url = variable("DATABASE_URL")?.unwrap_or_default();
                            let ssl = variable("PGSSLMODE")?;
                            match diazo_server::migrations::apply(&url, ssl.as_deref()).await {
                                Ok(0) => Some(core),
                                Ok(applied) => {
                                    eprintln!("[db] applied {applied} migration(s)");
                                    Some(core)
                                }
                                Err(error) if error.unavailable() && !owner_mode => {
                                    eprintln!("database left to node: {error}");
                                    left = ", database left to node";
                                    None
                                }
                                Err(error) => return Err(error.into()),
                            }
                        }
                        Err(error) => {
                            eprintln!("database left to node: {error}");
                            left = ", database left to node";
                            if owner_mode {
                                return Err(error);
                            }
                            None
                        }
                    };
                    let model_accounts = core
                        .as_ref()
                        .map(|core| {
                            ModelAccounts::new(
                                Arc::clone(&core.database),
                                &variable("SECRETS_ENCRYPTION_KEYS")?.unwrap_or_default(),
                                versions.clone(),
                            )
                            .map(Arc::new)
                            .map_err(Failure::from)
                        })
                        .transpose()?;
                    let session_preview = if cfg!(debug_assertions)
                        && !production
                        && variable("DIAZO_TEST_SESSION_PREVIEW")?.as_deref() == Some("1")
                    {
                        core.as_ref().map(|core| core.sessions.clone())
                    } else {
                        None
                    };
                    let session_writes = if cfg!(debug_assertions)
                        && !production
                        && variable("DIAZO_TEST_SESSION_WRITES")?.as_deref() == Some("1")
                    {
                        core.as_ref().map(|core| {
                            SessionWrites::new(Arc::clone(&core.database), versions.clone())
                        })
                    } else {
                        None
                    };
                    let owner_trial = cfg!(debug_assertions)
                        && !production
                        && variable("DIAZO_TEST_CANVAS_OWNER")?.as_deref() == Some("1");
                    let canvas_routes = owner_mode || owner_trial;
                    let canvas_access = if canvas_routes {
                        core.as_ref().map(|core| {
                            Arc::new(CanvasAccess::new(
                                Arc::clone(&core.database),
                                core.sessions.clone(),
                                versions.clone(),
                            ))
                        })
                    } else {
                        None
                    };
                    let events = Events::new(Arc::clone(&node));
                    let canvas_owner = if canvas_routes {
                        let idle = Duration::from_millis(canvas_idle_ms()?);
                        let burst_idle = Duration::from_millis(canvas_burst_idle_ms()?);
                        let base_url = variable("BETTER_AUTH_URL")?.unwrap_or_default();
                        core.as_ref().map(|core| {
                            Arc::new(CanvasOwner::serving(
                                Arc::clone(&core.database),
                                versions.clone(),
                                idle,
                                Some(Arc::clone(&node)),
                                burst_idle,
                                base_url,
                                Some(Arc::clone(&events)),
                                owner_mode,
                            ))
                        })
                    } else {
                        None
                    };
                    let frame_routes = match (&canvas_owner, &canvas_access) {
                        (Some(owner), Some(access)) => {
                            Some(FrameRoutes::new(Arc::clone(owner), Arc::clone(access)))
                        }
                        _ => None,
                    };
                    let component_routes = match (&canvas_owner, &canvas_access, core.as_ref()) {
                        (Some(owner), Some(access), Some(core)) => Some(ComponentRoutes::new(
                            Arc::clone(owner),
                            Arc::clone(access),
                            Arc::clone(&core.database),
                        )),
                        _ => None,
                    };
                    let canvas_lifecycle = if canvas_routes {
                        core.as_ref()
                            .zip(canvas_owner.as_ref())
                            .map(|(core, owner)| {
                                Arc::new(CanvasLifecycle::new(
                                    Arc::clone(&core.database),
                                    Arc::clone(&node),
                                    Arc::clone(owner),
                                    core.sessions.clone(),
                                    versions.clone(),
                                    billing_enabled,
                                    (!owner_mode).then(|| Arc::clone(&events)),
                                ))
                            })
                    } else {
                        None
                    };
                    let design_routes = match (&canvas_owner, &canvas_access) {
                        (Some(owner), Some(access)) => {
                            Some(DesignRoutes::new(Arc::clone(owner), Arc::clone(access)))
                        }
                        _ => None,
                    };
                    let content_routes = match (&canvas_owner, &canvas_access) {
                        (Some(owner), Some(access)) => Some(ContentRoutes::new(
                            Arc::clone(owner),
                            Arc::clone(access),
                            Arc::clone(&node),
                        )),
                        _ => None,
                    };
                    let review_routes = match (&canvas_owner, &canvas_access) {
                        (Some(owner), Some(access)) => {
                            Some(ReviewRoutes::new(Arc::clone(owner), Arc::clone(access)))
                        }
                        _ => None,
                    };
                    let chat_routes = match (&canvas_owner, &canvas_access) {
                        (Some(owner), Some(access)) => Some(ChatRoutes::new(
                            Arc::clone(owner),
                            Arc::clone(access),
                            Arc::clone(&node),
                        )),
                        _ => None,
                    };
                    let card_routes = match (&canvas_owner, &canvas_access) {
                        (Some(owner), Some(access)) => Some(CardRoutes::new(
                            Arc::clone(owner),
                            Arc::clone(access),
                            Arc::clone(&node),
                        )),
                        _ => None,
                    };
                    let feedback_routes = match (&canvas_owner, &canvas_access) {
                        (Some(owner), Some(access)) => Some(FeedbackRoutes::new(
                            Arc::clone(owner),
                            Arc::clone(access),
                            Arc::clone(&node),
                        )),
                        _ => None,
                    };
                    let run_routes = match (&core, &canvas_access) {
                        (Some(core), Some(access)) => Some(RunRoutes::new(
                            Arc::clone(&core.database),
                            Arc::clone(access),
                        )),
                        _ => None,
                    };
                    let load_trial = !owner_mode
                        && cfg!(debug_assertions)
                        && !production
                        && variable("DIAZO_TEST_CANVAS_LOAD")?.as_deref() == Some("1");
                    let canvas_load = if owner_mode || load_trial {
                        core.as_ref().map(|core| {
                            CanvasLoad::new(
                                Arc::clone(&core.database),
                                access(
                                    core.sessions.clone(),
                                    Arc::clone(&node),
                                    canvas_access.clone(),
                                ),
                                versions.clone(),
                                canvas_owner.clone(),
                                owner_mode,
                            )
                        })
                    } else {
                        None
                    };
                    let canvas_edits = if !owner_mode
                        && canvas_owner.is_none()
                        && cfg!(debug_assertions)
                        && !production
                        && variable("DIAZO_TEST_CANVAS_EDITS")?.as_deref() == Some("1")
                    {
                        core.as_ref().map(|core| {
                            CanvasEdits::new(Arc::clone(&core.database), versions.clone())
                        })
                    } else {
                        None
                    };
                    let canvases = core
                        .as_ref()
                        .map(|core| canvas_route(&node, core, &canvas_access, !owner_mode));
                    let allow_private_webhooks = boolean("WEBHOOK_ALLOW_PRIVATE_URLS")?;
                    let webhooks = Some(WebhookOutbound::new(
                        versions.clone(),
                        allow_private_webhooks,
                    )?);
                    let linear_api = Some(LinearApi::new(
                        versions.clone(),
                        LinearApiConfig {
                            api_url: variable("LINEAR_API_URL")?
                                .filter(|url| !url.is_empty())
                                .unwrap_or_else(|| "https://api.linear.app/graphql".to_owned()),
                        },
                    )?);
                    let connections = core
                        .as_ref()
                        .map(|core| -> Result<Connections, Failure> {
                            let secrets_config =
                                variable("SECRETS_ENCRYPTION_KEYS")?.unwrap_or_default();
                            let connections = Connections::new(
                                Arc::clone(&core.database),
                                core.sessions.clone(),
                                Arc::clone(&node),
                                ConnectionsConfig {
                                    secret: variable("BETTER_AUTH_SECRET")?.unwrap_or_default(),
                                    origin: variable("BETTER_AUTH_URL")?
                                        .unwrap_or_default()
                                        .trim_end_matches('/')
                                        .to_owned(),
                                    meta_app_id: variable("META_APP_ID")?,
                                    meta_app_secret: variable("META_APP_SECRET")?,
                                    meta_api_url: variable("META_API_URL")?
                                        .filter(|url| !url.is_empty())
                                        .unwrap_or_else(|| {
                                            "https://graph.facebook.com/v21.0".to_owned()
                                        }),
                                    linear_api_url: variable("LINEAR_API_URL")?
                                        .filter(|url| !url.is_empty())
                                        .unwrap_or_else(|| {
                                            "https://api.linear.app/graphql".to_owned()
                                        }),
                                    linear_token_url: variable("LINEAR_TOKEN_URL")?
                                        .filter(|url| !url.is_empty())
                                        .unwrap_or_else(|| {
                                            "https://api.linear.app/oauth/token".to_owned()
                                        }),
                                    linear_client_id: variable("LINEAR_CLIENT_ID")?,
                                    linear_client_secret: variable("LINEAR_CLIENT_SECRET")?,
                                    linear_configured: configured(&[
                                        "LINEAR_CLIENT_ID",
                                        "LINEAR_CLIENT_SECRET",
                                        "LINEAR_WEBHOOK_SECRET",
                                    ])?,
                                    slack_configured: configured(&[
                                        "SLACK_CLIENT_ID",
                                        "SLACK_CLIENT_SECRET",
                                        "SLACK_SIGNING_SECRET",
                                    ])?,
                                    slack_client_id: variable("SLACK_CLIENT_ID")?,
                                    slack_client_secret: variable("SLACK_CLIENT_SECRET")?,
                                    slack_api_url: variable("SLACK_API_URL")?
                                        .filter(|url| !url.is_empty())
                                        .unwrap_or_else(|| "https://slack.com/api".to_owned()),
                                    github_app_enabled: github_configured()?,
                                    github_app_slug: variable("GITHUB_APP_SLUG")?
                                        .unwrap_or_default(),
                                    github_client_id: variable("GITHUB_APP_CLIENT_ID")?,
                                    github_client_secret: variable("GITHUB_APP_CLIENT_SECRET")?,
                                    github_api_url: variable("GITHUB_API_URL")?
                                        .filter(|url| !url.is_empty())
                                        .unwrap_or_else(|| "https://api.github.com".to_owned()),
                                    github_oauth_token_url: variable("GITHUB_OAUTH_TOKEN_URL")?
                                        .filter(|url| !url.is_empty())
                                        .unwrap_or_else(|| {
                                            "https://github.com/login/oauth/access_token".to_owned()
                                        }),
                                    secrets_config,
                                },
                            )
                            .map_err(Failure::from)?;
                            connections_reseal = Some(Arc::clone(&core.database));
                            Ok(connections)
                        })
                        .transpose()?;
                    let automations_base_url = variable("BETTER_AUTH_URL")?.unwrap_or_default();
                    let service_webhooks = if owner_mode {
                        None
                    } else {
                        Some(ServiceWebhooks::new(
                            Arc::clone(&node),
                            ServiceWebhooksConfig {
                                slack_signing_secret: variable("SLACK_SIGNING_SECRET")?,
                                linear_webhook_secret: variable("LINEAR_WEBHOOK_SECRET")?,
                                linear_client_id: variable("LINEAR_CLIENT_ID")?,
                            },
                        ))
                    };
                    let job_host = match &core {
                        Some(core) => Some(Arc::new(JobHost::new(
                            Arc::clone(&core.database),
                            Arc::clone(&node),
                            variable("DOOP_AGENT_RUNNER")?.as_deref() == Some("separate"),
                        ))),
                        None => None,
                    };
                    Parts {
                        strict_canvas: owner_mode,
                        rooms: Some(rooms),
                        mail: Some(mail),
                        linear_api,
                        webhooks,
                        connections,
                        service_webhooks,
                        session_preview,
                        session_writes,
                        web: Some(web.clone()),
                        canvas_load,
                        canvas_edits,
                        canvas_lifecycle,
                        canvas_owner: canvas_owner.clone(),
                        frame_routes,
                        component_routes,
                        design_routes,
                        content_routes,
                        review_routes,
                        chat_routes,
                        card_routes,
                        feedback_routes,
                        run_routes,
                        job_host,
                        canvas_access: canvas_access.clone(),
                        canvases,
                        preferences: core.as_ref().map(|core| {
                            Preferences::new(
                                Arc::clone(&core.database),
                                core.sessions.clone(),
                                versions.clone(),
                            )
                        }),
                        notifications: core.as_ref().map(|core| {
                            Notifications::new(
                                Arc::clone(&core.database),
                                core.sessions.clone(),
                                mailer_configured,
                            )
                        }),
                        automations: core.as_ref().map(|core| {
                            Automations::new(
                                Arc::clone(&core.database),
                                core.sessions.clone(),
                                Arc::clone(&node),
                                automations_base_url.clone(),
                            )
                        }),
                        local_agents: core.as_ref().map(|core| {
                            LocalAgents::new(
                                Arc::clone(&core.database),
                                core.sessions.clone(),
                                Arc::clone(&node),
                            )
                        }),
                        agent_default: core.as_ref().map(|core| {
                            AgentDefault::new(
                                Arc::clone(&core.database),
                                core.sessions.clone(),
                                Arc::clone(&node),
                            )
                        }),
                        agent_keys: core.as_ref().map(|core| {
                            AgentKeys::new(
                                Arc::clone(&core.database),
                                core.sessions.clone(),
                                versions.clone(),
                            )
                        }),
                        model_accounts,
                        mcp_metadata: None,
                        mcp_connections: if cfg!(debug_assertions)
                            && !production
                            && variable("DIAZO_TEST_MCP_CONNECTIONS")?.as_deref() == Some("1")
                        {
                            core.as_ref().map(|core| {
                                McpConnections::new(
                                    Arc::clone(&core.database),
                                    core.sessions.clone(),
                                )
                            })
                        } else {
                            None
                        },
                        workspaces: core.as_ref().map(|core| {
                            Workspaces::new(
                                Arc::clone(&core.database),
                                core.sessions.clone(),
                                Arc::clone(&node),
                                versions.clone(),
                                billing_enabled,
                                mailer_configured,
                                production,
                            )
                            .with_canvas_owner(canvas_owner)
                        }),
                    }
                }
                None => Parts {
                    web: Some(web),
                    ..Parts::default()
                },
            };
            if cfg!(debug_assertions)
                && !production
                && variable("DIAZO_TEST_MCP_METADATA")?.as_deref() == Some("1")
            {
                parts.mcp_metadata = variable("BETTER_AUTH_URL")?
                    .as_deref()
                    .and_then(McpMetadata::new);
            }
            if let Some(workspaces) = &parts.workspaces {
                workspaces.start();
            }
            if let Some(accounts) = parts.model_accounts.clone() {
                tokio::spawn(async move {
                    if accounts.reseal().await.is_err() {
                        eprintln!("model accounts could not be resealed");
                    }
                });
            }
            if let Some(database) = connections_reseal {
                let secrets_config = variable("SECRETS_ENCRYPTION_KEYS")?.unwrap_or_default();
                tokio::spawn(async move {
                    connections::reseal(database, &secrets_config).await;
                });
            }
            if !owner_mode && let Some(automations) = &parts.automations {
                automations.start();
            }
            let app = diazo_server::front::router(&url, parts)
                .map_err(|reason| format!("NODE_SERVER_URL: {reason}"))?;
            (bind_everywhere(port).await?, app)
        }
        None => (TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?, app()),
    };
    // Before the line below: whoever reads it may stop the server at once.
    let shutdown = shutdown_signal()?;
    println!("diazo-server http://{}{left}", listener.local_addr()?);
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

/// `diazo-server --next-run`: one schedule per line of stdin, the next run on
/// stdout, for the Node/Rust comparison of the schedule rules.
fn next_run() -> Result<(), Failure> {
    use std::io::{BufRead, Write};
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let request: serde_json::Value = serde_json::from_str(&line)?;
        let at = request
            .get("after")
            .and_then(serde_json::Value::as_i64)
            .ok_or("no after in next-run request")?;
        let schedule: diazo_server::automation_rules::Schedule =
            serde_json::from_value(request.get("schedule").cloned().unwrap_or_default())?;
        let next = diazo_server::automation_rules::next_run_at(&schedule, at);
        writeln!(stdout, "{}", serde_json::json!({ "next": next }))?;
    }
    Ok(())
}

/// `diazo-server --migrate`: applies the pending Drizzle migrations and exits.
async fn migrate() -> Result<(), Failure> {
    let url = variable("DATABASE_URL")?.ok_or("DATABASE_URL is not set")?;
    let ssl = variable("PGSSLMODE")?;
    let applied = diazo_server::migrations::apply(&url, ssl.as_deref()).await?;
    eprintln!("diazo-server: {applied} migration(s) applied");
    Ok(())
}

/// `diazo-server --preflight`: read-only load of every canvas in Postgres.
async fn preflight() -> Result<(), Failure> {
    let url = variable("DATABASE_URL")?.ok_or("DATABASE_URL is not set")?;
    let database = Arc::new(diazo_server::database::Database::new(
        &url,
        variable("PGSSLMODE")?.as_deref(),
    )?);
    let base_url = variable("BETTER_AUTH_URL")?.unwrap_or_default();
    let (total, refused) = diazo_server::canvas_owner::preflight(&database, &base_url).await?;
    let refused: Vec<_> = refused
        .iter()
        .map(|(canvas, reason)| serde_json::json!({ "canvas": canvas, "reason": reason }))
        .collect();
    println!(
        "{}",
        serde_json::json!({ "ok": refused.is_empty(), "canvases": total, "refused": refused })
    );
    if refused.is_empty() {
        Ok(())
    } else {
        Err(format!("{} canvas(es) refused by Rust", refused.len()).into())
    }
}

fn canvas_idle_ms() -> Result<u64, Failure> {
    match variable("CANVAS_IDLE_MS")? {
        Some(value) => value
            .parse()
            .map_err(|_| format!("CANVAS_IDLE_MS is not a number of milliseconds: {value}").into()),
        None => Ok(CANVAS_IDLE_MS),
    }
}

/// Test-only window for open version bursts; two minutes when unset.
fn canvas_burst_idle_ms() -> Result<u64, Failure> {
    match variable("DIAZO_TEST_BURST_IDLE_MS")? {
        Some(value) => value.parse().map_err(|_| {
            format!("DIAZO_TEST_BURST_IDLE_MS is not a number of milliseconds: {value}").into()
        }),
        None => Ok(120_000),
    }
}

/// Every variable is set and not empty, as Node's `!!(a && b)`.
fn configured(names: &[&str]) -> Result<bool, Failure> {
    for name in names {
        if variable(name)?.is_none() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// `githubApp.appEnabled()`: five settings, the private key being a PEM.
fn github_configured() -> Result<bool, Failure> {
    if !configured(&[
        "GITHUB_APP_ID",
        "GITHUB_APP_SLUG",
        "GITHUB_APP_CLIENT_ID",
        "GITHUB_APP_CLIENT_SECRET",
    ])? {
        return Ok(false);
    }
    let Some(key) = variable("GITHUB_APP_PRIVATE_KEY")? else {
        return Ok(false);
    };
    Ok(connections::private_key_present(&key))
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

/// An envalid `bool` variable in Rust: the same true/false spellings.
fn boolean(name: &str) -> Result<bool, Failure> {
    Ok(
        match variable(name)?
            .as_deref()
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            None => false,
            Some("true" | "t" | "yes" | "on" | "1") => true,
            Some("false" | "f" | "no" | "off" | "0") => false,
            Some(_) => return Err(format!("{name} is not a boolean").into()),
        },
    )
}

/// What Rust writes needs Postgres and the sessions Node signs; without them,
/// Node keeps every route and answers them as before.
struct Core {
    database: Arc<Database>,
    sessions: Sessions,
}

/// `None` when a setting is missing or wrong: the error says which.
fn core() -> Result<Core, Failure> {
    let needed = |name: &str| -> Result<String, Failure> {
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
    Ok(Core { database, sessions })
}

fn canvas_route(
    node: &Arc<Node>,
    core: &Core,
    canvas_access: &Option<Arc<CanvasAccess>>,
    proxy: bool,
) -> CanvasRoute {
    CanvasRoute {
        access: access(
            core.sessions.clone(),
            Arc::clone(node),
            canvas_access.clone(),
        ),
        canvases: proxy.then(|| Canvases::new(Arc::clone(node), CANVASES)),
        history: History(Arc::clone(&core.database)),
    }
}

/// Roles from Postgres when the trial decides them, otherwise from Node.
fn access(sessions: Sessions, node: Arc<Node>, canvas_access: Option<Arc<CanvasAccess>>) -> Access {
    match canvas_access {
        Some(canvas_access) => Access::deciding(sessions, node, canvas_access),
        None => Access::new(sessions, node),
    }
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
    let mut app = diazo_server::app();
    // With a bucket the images are not on this disk: only Node can answer.
    let bucket = env::var_os("BUCKET").is_some_and(|name| !name.is_empty());
    if !bucket {
        app = app.merge(diazo_server::backgrounds::router("data/assets"));
    }
    let production = env::var("NODE_ENV").is_ok_and(|mode| mode == "production");
    let base_url = env::var("BETTER_AUTH_URL").unwrap_or_default();
    app.merge(diazo_server::web::router(Web::new(
        "dist", base_url, production,
    )))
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

    #[test]
    fn trial_settings_need_a_debug_build_outside_production() {
        assert!(
            check_trial_settings(
                true,
                false,
                Some("1"),
                Some("1"),
                Some("1"),
                Some("1"),
                Some("1")
            )
            .is_ok()
        );
        assert!(check_trial_settings(true, false, Some(""), None, None, None, None).is_ok());
        assert!(check_trial_settings(false, false, Some("1"), None, None, None, None).is_err());
        assert!(check_trial_settings(true, true, Some("1"), None, None, None, None).is_err());
        assert!(check_trial_settings(false, false, None, Some("1"), None, None, None).is_err());
        assert!(check_trial_settings(false, false, None, None, Some("1"), None, None).is_err());
        assert!(check_trial_settings(true, true, None, None, Some("1"), None, None).is_err());
        assert!(check_trial_settings(true, false, None, None, None, Some("1"), None).is_ok());
        assert!(check_trial_settings(false, false, None, None, None, Some("1"), None).is_err());
        assert!(check_trial_settings(true, true, None, None, None, Some("1"), None).is_err());
        assert!(check_trial_settings(true, false, None, None, None, None, Some("1")).is_ok());
        assert!(check_trial_settings(false, false, None, None, None, None, Some("1")).is_err());
        assert!(check_trial_settings(true, true, None, None, None, None, Some("1")).is_err());
    }
}
