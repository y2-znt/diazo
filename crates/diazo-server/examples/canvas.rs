//! Sends one canvas held in memory, for `benchmarks/canvas.ts`: `canvas <file>`.
//! It does what Express does with `res.json` behind `compression()`.

use std::{env, error::Error, fs, io::Write, sync::Arc};

use axum::{
    Router,
    extract::State,
    http::{
        HeaderMap,
        header::{ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_TYPE, ETAG, VARY},
    },
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use flate2::{Compression, write::GzEncoder};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

#[derive(Deserialize, Serialize)]
struct Canvas {
    id: String,
    name: String,
    frames: Vec<Frame>,
}

#[derive(Deserialize, Serialize)]
struct Frame {
    id: String,
    name: String,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    html: String,
}

async fn canvas(State(canvas): State<Arc<Canvas>>, request: HeaderMap) -> Response {
    match answer(&canvas, &request) {
        Ok(response) => response,
        Err(error) => {
            eprintln!("{error}");
            axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

fn answer(canvas: &Canvas, request: &HeaderMap) -> Result<Response, Box<dyn Error>> {
    let json = serde_json::to_vec(canvas)?;
    let hash = STANDARD_NO_PAD.encode(Sha1::digest(&json));
    let headers = [
        (CONTENT_TYPE, "application/json; charset=utf-8".to_owned()),
        (ETAG, format!(r#"W/"{:x}-{hash}""#, json.len())),
        (VARY, "Accept-Encoding".to_owned()),
    ];
    let gzip = request
        .get(ACCEPT_ENCODING)
        .is_some_and(|value| value == "gzip");
    if !gzip {
        return Ok((headers, json).into_response());
    }
    let mut encoder = GzEncoder::new(Vec::new(), Compression::new(6));
    encoder.write_all(&json)?;
    Ok((headers, [(CONTENT_ENCODING, "gzip")], encoder.finish()?).into_response())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let file = env::args().nth(1).ok_or("usage: canvas <file>")?;
    let state: Arc<Canvas> = Arc::new(serde_json::from_slice(&fs::read(file)?)?);
    let app = Router::new().route("/", get(canvas)).with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    println!("http://{}", listener.local_addr()?);
    axum::serve(listener, app).await?;
    Ok(())
}
