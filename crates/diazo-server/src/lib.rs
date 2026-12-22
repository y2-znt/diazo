//! The part of the backend that answers from Rust (ADR 0017).

use axum::{Json, Router, routing::get};
use serde::Serialize;

#[derive(Serialize)]
struct Health {
    ok: bool,
}

/// Every route this server answers. Express keeps all the others.
pub fn app() -> Router {
    Router::new().route("/healthz", get(healthz))
}

/// Liveness only: the `runner` counters the Node server adds belong to the
/// process that runs the agent.
async fn healthz() -> Json<Health> {
    Json(Health { ok: true })
}
