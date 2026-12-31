//! DIA-64 render driver benchmark prototype (not production code).
//!
//! `render-bench rust` drives a local Chromium over raw CDP (WebSocket) to
//! measure the lower bound of "driving Chromium from Rust".
//! `render-bench client` spawns the TypeScript worker prototype and calls it
//! over loopback HTTP to measure the sidecar option.
//!
//! Both modes render the same fixtures with a fresh browser context per
//! render and print per-operation JSON timings and hashes.

use std::collections::HashMap;
use std::error::Error;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tungstenite::Message;
use tungstenite::stream::MaybeTlsStream;

type Res<T> = Result<T, Box<dyn Error>>;

const OPS: [&str; 5] = [
    "thumbnail_jpeg",
    "screenshot_png",
    "image_png_2x",
    "pdf",
    "motion_pngseq",
];

const FONTS_EXPR: &str = r#"(async () => {
  for (let round = 0; round < 3; round++) {
    document.documentElement.getBoundingClientRect()
    if (document.fonts.status === 'loaded') return
    await document.fonts.ready
  }
})()"#;

const PAINTED_EXPR: &str = r#"(async () => {
  await Promise.all([...document.images].map((img) => img.decode().catch(() => {})))
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  return (
    document.fonts.status === 'loaded' &&
    !document.getAnimations().length &&
    [...document.images].every((img) => img.complete)
  )
})()"#;

const FRAME_FONTS_EXPR: &str = r#"(async () => {
  const frame = document.querySelector('iframe')
  const doc = frame && frame.contentDocument
  if (!doc) return
  const deadline = performance.now() + 3000
  for (let round = 0; round < 30; round++) {
    doc.documentElement.getBoundingClientRect()
    if (
      doc.readyState === 'complete' &&
      doc.fonts.status === 'loaded' &&
      doc.fonts.check('700 20px Geist') &&
      doc.fonts.check('400 20px Geist') &&
      doc.fonts.check('600 20px Geist')
    )
      return
    if (doc.fonts.status !== 'loaded') await doc.fonts.ready
    if (performance.now() > deadline) return
    await new Promise((r) => setTimeout(r, 25))
  }
})()"#;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn now_ms_since(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

/* ------------------------------------------------------------------ CDP */

struct Chrome {
    child: Child,
    ws: tungstenite::WebSocket<MaybeTlsStream<TcpStream>>,
    next_id: u64,
    user_dir: PathBuf,
}

fn find_chrome() -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(path) = std::env::var("CHROME_PATH") {
        candidates.push(path);
    }
    candidates.extend(
        [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    candidates.into_iter().find(|p| Path::new(p).exists())
}

impl Chrome {
    fn launch(chrome_path: &str) -> Res<Chrome> {
        let user_dir =
            std::env::temp_dir().join(format!("dia64-render-bench-{}", std::process::id()));
        let _ = fs::remove_dir_all(&user_dir);
        fs::create_dir_all(&user_dir)?;
        let mut child = Command::new(chrome_path)
            .args([
                "--headless=new",
                "--remote-debugging-port=0",
                "--remote-allow-origins=*",
                &format!("--user-data-dir={}", user_dir.display()),
                "--allow-pre-commit-input",
                "--disable-background-networking",
                "--disable-background-timer-throttling",
                "--disable-backgrounding-occluded-windows",
                "--disable-breakpad",
                "--disable-client-side-phishing-detection",
                "--disable-component-extensions-with-background-pages",
                "--disable-crash-reporter",
                "--disable-default-apps",
                "--disable-dev-shm-usage",
                "--disable-hang-monitor",
                "--disable-infobars",
                "--disable-ipc-flooding-protection",
                "--disable-popup-blocking",
                "--disable-prompt-on-repost",
                "--disable-renderer-backgrounding",
                "--disable-search-engine-choice-screen",
                "--disable-sync",
                "--enable-automation",
                "--export-tagged-pdf",
                "--force-color-profile=srgb",
                "--generate-pdf-document-outline",
                "--metrics-recording-only",
                "--no-first-run",
                "--password-store=basic",
                "--use-mock-keychain",
                "--disable-extensions",
                "--disable-quic",
                "--disable-webrtc-multiple-routes",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--hide-scrollbars",
                "--mute-audio",
                "about:blank",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()?;
        let stderr = child.stderr.take().ok_or("chrome stderr not captured")?;
        let (tx, rx) = mpsc::channel::<String>();
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            let mut sent = false;
            for line in reader.lines().map_while(Result::ok) {
                if !sent && let Some(rest) = line.strip_prefix("DevTools listening on ") {
                    let _ = tx.send(rest.trim().to_string());
                    sent = true;
                }
            }
        });
        let endpoint = rx.recv_timeout(Duration::from_secs(30))?;
        let (ws, _) = tungstenite::connect(endpoint.as_str())?;
        if let MaybeTlsStream::Plain(stream) = ws.get_ref() {
            stream.set_read_timeout(Some(Duration::from_secs(15)))?;
        }
        Ok(Chrome {
            child,
            ws,
            next_id: 0,
            user_dir,
        })
    }

    fn send(&mut self, method: &str, params: Value, session: Option<&str>) -> Res<Value> {
        self.next_id += 1;
        let id = self.next_id;
        let mut message = json!({"id": id, "method": method, "params": params});
        if let Some(session) = session {
            message["sessionId"] = Value::String(session.to_string());
        }
        self.ws.send(Message::text(message.to_string()))?;
        loop {
            match self.ws.read()? {
                Message::Text(text) => {
                    let value: Value = serde_json::from_str(text.as_ref())?;
                    if value.get("id").and_then(Value::as_u64) == Some(id) {
                        if let Some(error) = value.get("error") {
                            return Err(format!("CDP {method} failed: {error}").into());
                        }
                        return Ok(value.get("result").cloned().unwrap_or(Value::Null));
                    }
                }
                Message::Close(_) => return Err(format!("CDP {method}: connection closed").into()),
                _ => {}
            }
        }
    }

    /// Fresh incognito browser context and page, like the server renderer.
    fn new_session(&mut self) -> Res<(String, String)> {
        let ctx = self.send("Target.createBrowserContext", json!({}), None)?;
        let ctx_id = ctx["browserContextId"]
            .as_str()
            .ok_or("no browserContextId")?
            .to_string();
        let target = self.send(
            "Target.createTarget",
            json!({"url": "about:blank", "browserContextId": ctx_id}),
            None,
        )?;
        let target_id = target["targetId"].as_str().ok_or("no targetId")?;
        let attach = self.send(
            "Target.attachToTarget",
            json!({"targetId": target_id, "flatten": true}),
            None,
        )?;
        let session = attach["sessionId"]
            .as_str()
            .ok_or("no sessionId")?
            .to_string();
        self.send("Page.enable", json!({}), Some(&session))?;
        Ok((ctx_id, session))
    }

    fn dispose(&mut self, ctx_id: &str) {
        let _ = self.send(
            "Target.disposeBrowserContext",
            json!({"browserContextId": ctx_id}),
            None,
        );
    }

    fn set_viewport(&mut self, session: &str, width: u32, height: u32, dsf: f64) -> Res<()> {
        self.send(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": width,
                "height": height,
                "deviceScaleFactor": dsf,
                "mobile": false,
                "screenOrientation": {"angle": 0, "type": "portraitPrimary"}
            }),
            Some(session),
        )?;
        self.send(
            "Emulation.setTouchEmulationEnabled",
            json!({"enabled": false}),
            Some(session),
        )?;
        Ok(())
    }

    fn settle_fonts(&mut self, session: &str) {
        let _ = self.send(
            "Runtime.evaluate",
            json!({"expression": FONTS_EXPR, "awaitPromise": true, "returnByValue": true}),
            Some(session),
        );
    }

    fn load_html(
        &mut self,
        session: &str,
        html: &str,
        width: u32,
        height: u32,
        dsf: f64,
        early: bool,
    ) -> Res<()> {
        self.set_viewport(session, width, height, dsf)?;
        let tree = self.send("Page.getFrameTree", json!({}), Some(session))?;
        let frame_id = tree["frameTree"]["frame"]["id"]
            .as_str()
            .ok_or("no frameId")?;
        self.send(
            "Page.setDocumentContent",
            json!({"frameId": frame_id, "html": html}),
            Some(session),
        )?;
        /* same wait as puppeteer's setContent({ waitUntil: 'load' }) */
        self.evaluate(
            session,
            "new Promise((resolve) => { if (document.readyState === 'complete') resolve(true); else window.addEventListener('load', () => resolve(true), { once: true }) })",
        )?;
        self.settle_fonts(session);
        if early {
            let painted = self
                .evaluate(session, PAINTED_EXPR)
                .ok()
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if !painted {
                thread::sleep(Duration::from_millis(120));
            }
        } else {
            thread::sleep(Duration::from_millis(120));
        }
        Ok(())
    }

    fn screenshot(&mut self, session: &str, format: &str, quality: Option<u8>) -> Res<Vec<u8>> {
        let mut params =
            json!({"format": format, "fromSurface": true, "captureBeyondViewport": false});
        if let Some(q) = quality {
            params["quality"] = json!(q);
        }
        let result = self.send("Page.captureScreenshot", params, Some(session))?;
        let data = result["data"].as_str().ok_or("no screenshot data")?;
        Ok(BASE64.decode(data)?)
    }

    fn print_pdf(&mut self, session: &str, width: u32, height: u32) -> Res<Vec<u8>> {
        self.set_viewport(session, width, height, 1.0)?;
        self.send(
            "Emulation.setEmulatedMedia",
            json!({"media": "screen"}),
            Some(session),
        )?;
        let result = self.send(
            "Page.printToPDF",
            json!({
                "paperWidth": f64::from(width) / 96.0,
                "paperHeight": f64::from(height) / 96.0,
                "marginTop": 0,
                "marginBottom": 0,
                "marginLeft": 0,
                "marginRight": 0,
                "printBackground": true,
                "preferCSSPageSize": false,
                "scale": 1,
                "pageRanges": "1"
            }),
            Some(session),
        )?;
        let data = result["data"].as_str().ok_or("no pdf data")?;
        Ok(BASE64.decode(data)?)
    }

    fn evaluate(&mut self, session: &str, expression: &str) -> Res<Value> {
        let result = self.send(
            "Runtime.evaluate",
            json!({"expression": expression, "awaitPromise": true, "returnByValue": true}),
            Some(session),
        )?;
        if let Some(details) = result.get("exceptionDetails") {
            return Err(format!("page exception: {details}").into());
        }
        Ok(result["result"]["value"].clone())
    }

    fn close(mut self) {
        let _ = self.send("Browser.close", json!({}), None);
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.user_dir);
    }
}

impl Drop for Chrome {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.user_dir);
    }
}

/* --------------------------------------------------------------- fixtures */

struct Fixtures {
    card: String,
    poster: String,
    poster_pdf: String,
    motion: String,
}

fn print_shell(html: &str, width: u32, height: u32) -> String {
    let escaped = html.replace('&', "&amp;").replace('"', "&quot;");
    format!(
        "<!doctype html><html><head><style>html,body{{margin:0;overflow:hidden}}iframe{{display:block;border:0;width:{width}px;height:{height}px}}</style></head><body><iframe srcdoc=\"{escaped}\"></iframe></body></html>"
    )
}

impl Fixtures {
    fn load(dir: &Path) -> Res<Fixtures> {
        let card = fs::read_to_string(dir.join("card.html"))?;
        let poster = fs::read_to_string(dir.join("poster.html"))?;
        let poster_pdf = print_shell(&poster, 1280, 800);
        let motion = fs::read_to_string(dir.join("motion.html"))?;
        Ok(Fixtures {
            card,
            poster,
            poster_pdf,
            motion,
        })
    }
}

/* ------------------------------------------------------ rust CDP driver */

fn rust_op(chrome: &mut Chrome, fixtures: &Fixtures, op: &str) -> Res<(Vec<u8>, Value)> {
    let started = Instant::now();
    match op {
        "thumbnail_jpeg" => {
            let (ctx, session) = chrome.new_session()?;
            let out = (|| -> Res<Vec<u8>> {
                chrome.load_html(&session, &fixtures.card, 640, 400, 1.0, true)?;
                chrome.set_viewport(&session, 640, 400, 1.0)?;
                chrome.settle_fonts(&session);
                chrome.screenshot(&session, "jpeg", Some(90))
            })();
            chrome.dispose(&ctx);
            let bytes = out?;
            Ok((
                bytes.clone(),
                json!({"ms": now_ms_since(started), "bytes": bytes.len()}),
            ))
        }
        "screenshot_png" => {
            let (ctx, session) = chrome.new_session()?;
            let out = (|| -> Res<Vec<u8>> {
                chrome.load_html(&session, &fixtures.poster, 1280, 800, 1.0, false)?;
                chrome.set_viewport(&session, 1280, 800, 1.0)?;
                chrome.settle_fonts(&session);
                chrome.screenshot(&session, "png", None)
            })();
            chrome.dispose(&ctx);
            let bytes = out?;
            Ok((
                bytes.clone(),
                json!({"ms": now_ms_since(started), "bytes": bytes.len()}),
            ))
        }
        "image_png_2x" => {
            let (ctx, session) = chrome.new_session()?;
            let out = (|| -> Res<Vec<u8>> {
                chrome.load_html(&session, &fixtures.poster, 1280, 800, 1.0, false)?;
                chrome.set_viewport(&session, 1280, 800, 2.0)?;
                chrome.settle_fonts(&session);
                chrome.screenshot(&session, "png", None)
            })();
            chrome.dispose(&ctx);
            let bytes = out?;
            Ok((
                bytes.clone(),
                json!({"ms": now_ms_since(started), "bytes": bytes.len()}),
            ))
        }
        "pdf" => {
            let (ctx, session) = chrome.new_session()?;
            let out = (|| -> Res<Vec<u8>> {
                chrome.load_html(&session, &fixtures.poster_pdf, 1280, 800, 1.0, false)?;
                chrome.send(
                    "Emulation.setEmulatedMedia",
                    json!({"media": "screen"}),
                    Some(&session),
                )?;
                if let Err(error) = chrome.evaluate(&session, FRAME_FONTS_EXPR) {
                    eprintln!("frame fonts wait failed: {error}");
                }
                chrome.print_pdf(&session, 1280, 800)
            })();
            chrome.dispose(&ctx);
            let bytes = out?;
            Ok((
                bytes.clone(),
                json!({"ms": now_ms_since(started), "bytes": bytes.len()}),
            ))
        }
        "motion_pngseq" => {
            let (ctx, session) = chrome.new_session()?;
            let out = (|| -> Res<Vec<u8>> {
                chrome.set_viewport(&session, 640, 360, 1.0)?;
                let tree = chrome.send("Page.getFrameTree", json!({}), Some(&session))?;
                let frame_id = tree["frameTree"]["frame"]["id"]
                    .as_str()
                    .ok_or("no frameId")?;
                chrome.send(
                    "Page.setDocumentContent",
                    json!({"frameId": frame_id, "html": fixtures.motion}),
                    Some(&session),
                )?;
                let frames = 24usize;
                let mut hashes: Vec<String> = Vec::with_capacity(frames);
                let mut bytes = 0usize;
                for i in 0..frames {
                    let t = i as f64 / 24.0;
                    let data_url = chrome
                        .evaluate(&session, &format!("window.__capture({t})"))?
                        .as_str()
                        .ok_or("motion capture returned no string")?
                        .to_string();
                    let encoded = data_url.split_once(',').map(|(_, b)| b).unwrap_or("");
                    let png = BASE64.decode(encoded)?;
                    bytes += png.len();
                    hashes.push(sha256_hex(&png));
                }
                let digest_input = hashes.join("\n");
                Ok(serde_json::to_vec(&json!({
                    "frames": frames,
                    "bytes": bytes,
                    "digest": sha256_hex(digest_input.as_bytes()),
                    "frame_hashes": hashes
                }))?)
            })();
            chrome.dispose(&ctx);
            let body = out?;
            let value: Value = serde_json::from_slice(&body)?;
            Ok((
                body,
                json!({"ms": now_ms_since(started), "bytes": value["bytes"]}),
            ))
        }
        other => Err(format!("unknown op {other}").into()),
    }
}

fn run_rust_mode(args: &[String]) -> Res<()> {
    let fixtures_dir = arg(args, "--fixtures").ok_or("--fixtures is required")?;
    let iterations: usize = arg(args, "--iterations")
        .and_then(|v| v.parse().ok())
        .unwrap_or(8);
    let out_path = arg(args, "--out").ok_or("--out is required")?;
    let save_dir = arg(args, "--save-dir");
    let save_dir = save_dir.as_deref();
    let fixtures = Fixtures::load(Path::new(&fixtures_dir))?;
    let chrome_path = find_chrome().ok_or("no Chrome found")?;

    let started = Instant::now();
    let mut chrome = Chrome::launch(&chrome_path)?;
    let chrome_launch_ms = now_ms_since(started);
    let chrome_pid = chrome.child.id();
    println!("CHROME_PID {chrome_pid}");

    let first_started = Instant::now();
    let (thumb, _) = rust_op(&mut chrome, &fixtures, "thumbnail_jpeg")?;
    let first_render_ms = now_ms_since(first_started);
    let thumb_hash = sha256_hex(&thumb);

    let mut ops = serde_json::Map::new();
    for op in OPS {
        if op == "motion_pngseq" {
            /* warmup */
            rust_op(&mut chrome, &fixtures, op)?;
        } else {
            let _ = rust_op(&mut chrome, &fixtures, op)?;
        }
        let mut times: Vec<f64> = Vec::with_capacity(iterations);
        let mut sizes: Vec<usize> = Vec::with_capacity(iterations);
        let mut hash: Option<String> = None;
        let mut frame_hashes: Option<Value> = None;
        for index in 0..iterations {
            let (body, info) = rust_op(&mut chrome, &fixtures, op)?;
            times.push(info["ms"].as_f64().unwrap_or(0.0));
            sizes.push(info["bytes"].as_u64().unwrap_or(0) as usize);
            if op == "motion_pngseq" {
                let value: Value = serde_json::from_slice(&body)?;
                hash = value["digest"].as_str().map(str::to_string);
                frame_hashes = Some(value["frame_hashes"].clone());
            } else {
                hash = Some(sha256_hex(&body));
                if index == 0
                    && let Some(dir) = save_dir
                {
                    let _ = fs::write(Path::new(dir).join(format!("rust-{op}.bin")), &body);
                }
            }
        }
        let mut entry = json!({
            "ms": times,
            "bytes": sizes,
            "sha256": hash,
        });
        if let Some(frames) = frame_hashes {
            entry["frame_hashes"] = frames;
        }
        ops.insert(op.to_string(), entry);
    }

    let result = json!({
        "mode": "rust-cdp",
        "worker_spawn_ms": null,
        "chrome_launch_ms": chrome_launch_ms,
        "first_render_op": "thumbnail_jpeg",
        "first_render_ms": first_render_ms,
        "cold_total_ms": chrome_launch_ms + first_render_ms,
        "first_render_sha256": thumb_hash,
        "chrome_pid": chrome_pid,
        "ops": Value::Object(ops),
    });
    fs::write(&out_path, serde_json::to_string_pretty(&result)?)?;
    chrome.close();
    Ok(())
}

/* ------------------------------------------------------- HTTP client */

struct HttpConn {
    reader: BufReader<TcpStream>,
    port: u16,
}

impl HttpConn {
    fn connect(port: u16) -> Res<HttpConn> {
        let stream = TcpStream::connect(("127.0.0.1", port))?;
        stream.set_nodelay(true)?;
        stream.set_read_timeout(Some(Duration::from_secs(180)))?;
        Ok(HttpConn {
            reader: BufReader::new(stream),
            port,
        })
    }

    fn request(
        &mut self,
        method: &str,
        path: &str,
        body: &[u8],
    ) -> Res<(u16, HashMap<String, String>, Vec<u8>)> {
        let head = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
            self.port,
            body.len()
        );
        let stream = self.reader.get_mut();
        stream.write_all(head.as_bytes())?;
        stream.write_all(body)?;
        stream.flush()?;

        let mut line = String::new();
        self.reader.read_line(&mut line)?;
        let status: u16 = line
            .split_whitespace()
            .nth(1)
            .ok_or_else(|| format!("bad status line: {line:?}"))?
            .parse()?;
        let mut headers = HashMap::new();
        loop {
            line.clear();
            self.reader.read_line(&mut line)?;
            let trimmed = line.trim_end();
            if trimmed.is_empty() {
                break;
            }
            if let Some((name, value)) = trimmed.split_once(':') {
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
            }
        }
        let length: usize = headers
            .get("content-length")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        let mut payload = vec![0u8; length];
        self.reader.read_exact(&mut payload)?;
        Ok((status, headers, payload))
    }
}

fn parse_ready(line: &str) -> Option<(u16, u32)> {
    let json_text = line.strip_prefix("READY ")?;
    let value: Value = serde_json::from_str(json_text).ok()?;
    let port = value["port"].as_u64()? as u16;
    let pid = value["pid"].as_u64()? as u32;
    Some((port, pid))
}

fn spawn_worker(
    workdir: &str,
    script: &str,
    fixtures: &str,
    extra: &[String],
    started: Instant,
) -> Res<(Child, u16, u32, f64)> {
    let mut child = Command::new("node")
        .args(["--import", "tsx", script, "--fixtures", fixtures])
        .args(extra)
        .current_dir(workdir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let stdout = child.stdout.take().ok_or("worker stdout not captured")?;
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err("worker exited before READY".into());
        }
        if let Some((port, pid)) = parse_ready(line.trim()) {
            let ready_ms = now_ms_since(started);
            /* keep draining stdout in the background so the pipe never fills */
            thread::spawn(move || {
                let mut sink = String::new();
                while reader.read_line(&mut sink).unwrap_or(0) > 0 {
                    sink.clear();
                }
            });
            return Ok((child, port, pid, ready_ms));
        }
    }
}

fn run_client_mode(args: &[String]) -> Res<()> {
    let fixtures_dir = arg(args, "--fixtures").ok_or("--fixtures is required")?;
    let iterations: usize = arg(args, "--iterations")
        .and_then(|v| v.parse().ok())
        .unwrap_or(8);
    let out_path = arg(args, "--out").ok_or("--out is required")?;
    let save_dir = arg(args, "--save-dir");
    let save_dir = save_dir.as_deref();
    let workdir = arg(args, "--worker-workdir").ok_or("--worker-workdir is required")?;
    let script = arg(args, "--worker-script").ok_or("--worker-script is required")?;

    let extra: Vec<String> = args
        .windows(2)
        .filter(|pair| pair[0] == "--worker-arg")
        .map(|pair| pair[1].clone())
        .collect();
    let spawn_started = Instant::now();
    let (mut worker, port, worker_pid, worker_spawn_ms) =
        spawn_worker(&workdir, &script, &fixtures_dir, &extra, spawn_started)?;
    println!("WORKER_PID {worker_pid}");
    let mut conn = HttpConn::connect(port)?;

    /* health check (not counted as a render) */
    let (_, _, health) = conn.request("GET", "/health", b"")?;
    let health_json: Value = serde_json::from_slice(&health)?;
    if health_json["ok"].as_bool() != Some(true) {
        return Err("worker health check failed".into());
    }

    /* loopback RPC round trips with no render behind them */
    let mut ping_ms: Vec<f64> = Vec::with_capacity(30);
    for _ in 0..30 {
        let started = Instant::now();
        let (status, _, _) = conn.request("POST", "/ping", b"{}")?;
        if status != 200 {
            return Err(format!("ping answered {status}").into());
        }
        ping_ms.push(now_ms_since(started));
    }

    /* cold first render: worker spawn is separate, Chrome launch happens here */
    let cold_started = Instant::now();
    let (status, cold_headers, cold_body) =
        conn.request("POST", "/render", br#"{"op":"thumbnail_jpeg"}"#)?;
    if status != 200 {
        return Err(format!(
            "cold render answered {status}: {}",
            String::from_utf8_lossy(&cold_body)
        )
        .into());
    }
    let first_render_ms = now_ms_since(cold_started);
    let chrome_pid = cold_headers
        .get("x-browser-pid")
        .and_then(|v| v.parse::<u32>().ok());
    let first_hash = sha256_hex(&cold_body);

    let mut ops = serde_json::Map::new();
    for op in OPS {
        let payload = serde_json::to_vec(&json!({"op": op}))?;
        /* warmup, not recorded */
        let (status, _, body) = conn.request("POST", "/render", &payload)?;
        if status != 200 {
            return Err(format!(
                "warmup {op} answered {status}: {}",
                String::from_utf8_lossy(&body)
            )
            .into());
        }
        let mut times: Vec<f64> = Vec::with_capacity(iterations);
        let mut sizes: Vec<usize> = Vec::with_capacity(iterations);
        let mut hash: Option<String> = None;
        let mut frame_hashes: Option<Value> = None;
        for index in 0..iterations {
            let started = Instant::now();
            let (status, _, body) = conn.request("POST", "/render", &payload)?;
            let elapsed = now_ms_since(started);
            if status != 200 {
                return Err(
                    format!("{op} answered {status}: {}", String::from_utf8_lossy(&body)).into(),
                );
            }
            times.push(elapsed);
            if op == "motion_pngseq" {
                let value: Value = serde_json::from_slice(&body)?;
                sizes.push(value["bytes"].as_u64().unwrap_or(0) as usize);
                hash = value["digest"].as_str().map(str::to_string);
                frame_hashes = Some(value["frame_hashes"].clone());
            } else {
                sizes.push(body.len());
                hash = Some(sha256_hex(&body));
                if index == 0
                    && let Some(dir) = save_dir
                {
                    let _ = fs::write(Path::new(dir).join(format!("worker-{op}.bin")), &body);
                }
            }
        }
        let mut entry = json!({
            "ms": times,
            "bytes": sizes,
            "sha256": hash,
        });
        if let Some(frames) = frame_hashes {
            entry["frame_hashes"] = frames;
        }
        ops.insert(op.to_string(), entry);
    }

    let result = json!({
        "mode": "ts-worker",
        "worker_pid": worker_pid,
        "chrome_pid": chrome_pid,
        "worker_spawn_ms": worker_spawn_ms,
        "chrome_launch_ms": null,
        "first_render_op": "thumbnail_jpeg",
        "first_render_ms": first_render_ms,
        "cold_total_ms": worker_spawn_ms + first_render_ms,
        "first_render_sha256": first_hash,
        "ping_ms": ping_ms,
        "ops": Value::Object(ops),
    });
    fs::write(&out_path, serde_json::to_string_pretty(&result)?)?;

    /* stop the worker gracefully (it closes Chromium) */
    let _ = Command::new("kill")
        .args(["-TERM", &worker_pid.to_string()])
        .status();
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Ok(Some(_)) = worker.try_wait() {
            break;
        }
        if Instant::now() > deadline {
            let _ = worker.kill();
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    let _ = worker.wait();
    Ok(())
}

fn main() -> Res<()> {
    let args: Vec<String> = std::env::args().collect();
    let mode = args.get(1).map(String::as_str).unwrap_or("");
    match mode {
        "rust" => run_rust_mode(&args),
        "client" => run_client_mode(&args),
        other => Err(format!("usage: render-bench <rust|client> ... (got {other:?})").into()),
    }
}
