//! The part of the backend that answers from Rust (ADR 0017).

pub mod access;
pub mod agent_default;
pub mod agent_keys;
pub mod automation_engine;
pub mod automation_rules;
pub mod automations;
pub mod backgrounds;
pub mod canvas_access;
pub mod canvas_activity;
pub mod canvas_cards;
pub mod canvas_chat;
pub mod canvas_components;
pub mod canvas_content;
pub mod canvas_content_edits;
pub mod canvas_design;
pub mod canvas_design_edits;
pub mod canvas_edits;
pub mod canvas_feedback;
pub mod canvas_feedback_routes;
pub mod canvas_fonts;
pub mod canvas_frames;
pub mod canvas_lifecycle;
pub mod canvas_load;
pub mod canvas_owner;
mod canvas_review_edits;
pub mod canvas_reviews;
pub mod canvas_route;
pub mod canvas_run_frames;
pub mod canvas_runs;
pub mod canvas_runs_routes;
mod canvas_state;
pub mod canvas_tasks;
pub mod canvas_tokens;
pub mod canvases;
pub mod connections;
pub mod database;
mod element_ids;
mod express_route;
pub mod fresh;
pub mod front;
mod github_app;
pub mod history;
pub mod job_host;
mod jsjson;
pub mod json;
mod linear_oauth;
pub mod local_agents;
pub mod mail;
pub mod mcp_connections;
pub mod mcp_metadata;
pub mod migrations;
pub mod model_accounts;
pub mod node;
pub mod notifications;
mod outbound;
pub mod preferences;
pub mod rooms;
mod secret_box;
pub mod serve;
pub mod service_webhooks;
pub mod session;
pub mod session_writes;
mod slack_oauth;
pub mod web;
pub mod webhook_outbound;
mod websocket;
pub mod workspaces;

use axum::{
    Json, Router,
    http::header::{self, HeaderName},
    routing::get,
};
use serde::Serialize;

#[derive(Serialize)]
struct Health {
    ok: bool,
}

/// Every route this server answers. Express keeps all the others.
pub fn app() -> Router {
    // Express matches with and without the trailing slash.
    Router::new()
        .route("/healthz", get(healthz))
        .route("/healthz/", get(healthz))
}

/// Liveness only: the `runner` counters the Node server adds belong to the
/// process that runs the agent.
async fn healthz() -> ([(HeaderName, &'static str); 1], Json<Health>) {
    // The exact value Express sends.
    let json = (header::CONTENT_TYPE, "application/json; charset=utf-8");
    ([json], Json(Health { ok: true }))
}
