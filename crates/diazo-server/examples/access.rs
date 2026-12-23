//! Says who may open a canvas, for `tests/rustParityAccess.test.ts`:
//! `GET /api/canvases/<id>` answers the role, or the refusal Node sends.
//! 503 stands for "ask Node".

use std::{env, error::Error, net::Ipv4Addr, sync::Arc};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
};
use diazo_server::access::{Access, Decision, Settings};
use serde_json::json;
use tokio::net::TcpListener;

async fn open(
    State(access): State<Arc<Access>>,
    method: Method,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    match access.open(&method, &headers, &id).await {
        Decision::Allowed(role) => Json(json!({ "role": role.name() })).into_response(),
        Decision::Refused(refusal) => {
            let (status, error) = refusal.answer();
            (status, Json(json!({ "error": error }))).into_response()
        }
        Decision::AskNode => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
    let access = Access::new(&Settings {
        database: &env::var("DATABASE_URL")?,
        secret: &env::var("BETTER_AUTH_SECRET")?,
        origin: &env::var("BETTER_AUTH_URL")?,
    })?;
    let app = Router::new()
        .route("/api/canvases/{id}", any(open))
        .with_state(Arc::new(access));
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    println!("access http://{}", listener.local_addr()?);
    axum::serve(listener, app).await?;
    Ok(())
}
