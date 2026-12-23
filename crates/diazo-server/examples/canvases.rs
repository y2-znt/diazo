//! Sends the canvases of a Node server, for `tests/rustParityCanvases.test.ts`
//! and `benchmarks/canvases.ts`: `GET /api/canvases/<id>?as=<role>&pageId=<page>`.
//! Whoever asks is believed. 503 stands for "ask Node".

use std::{env, error::Error, net::Ipv4Addr, sync::Arc};

use axum::{
    Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use diazo_server::canvases::Canvases;
use serde::Deserialize;
use tokio::net::TcpListener;

const BUDGET: usize = 256 * 1024 * 1024;

#[derive(Deserialize)]
struct Asked {
    #[serde(rename = "as")]
    role: String,
    #[serde(rename = "pageId")]
    page: Option<String>,
}

async fn open(
    State(canvases): State<Arc<Canvases>>,
    Path(id): Path<String>,
    Query(asked): Query<Asked>,
    headers: HeaderMap,
) -> Response {
    let role = match asked.role.as_str() {
        "edit" => "edit",
        "comment" => "comment",
        _ => "view",
    };
    canvases
        .open(&headers, &id, role, asked.page.as_deref())
        .await
        .unwrap_or_else(|| StatusCode::SERVICE_UNAVAILABLE.into_response())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let node = env::var("NODE_SERVER_URL")?;
    let versions = env::var("CANVAS_VERSIONS_FILE")?.into();
    let app = Router::new()
        .route("/api/canvases/{id}", get(open))
        .with_state(Arc::new(Canvases::new(&node, versions, BUDGET)));
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    println!("http://{}", listener.local_addr()?);
    axum::serve(listener, app).await?;
    Ok(())
}
