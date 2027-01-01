//! Outbound email over SMTP with rustls (DIA-65): the SMTP connection leaves
//! Node when Rust is in front. `POST /internal/mail` takes the same
//! `{ to, subject, text }` as `server/mailer.ts`; Node keeps nodemailer when it
//! runs without Rust in front. Implicit TLS (port 465 or `SMTP_SECURE`),
//! STARTTLS when advertised, AUTH PLAIN or LOGIN.

use std::{error::Error, net::IpAddr, path::PathBuf, sync::Arc, time::Duration};

use axum::{
    Json,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use jiff::Zoned;
use rustls::pki_types::ServerName;
use serde::Deserialize;
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{TlsConnector, client::TlsStream};

use crate::{outbound::webpki_config, preferences::secret_matches, workspaces::random_id};

type Failure = Box<dyn Error + Send + Sync>;

const MAIL_TIMEOUT: Duration = Duration::from_secs(60);
const QUIT_TIMEOUT: Duration = Duration::from_secs(1);
const SMTP_LINE_LIMIT: usize = 4096;
const SMTP_BUFFER_LIMIT: usize = 64 * 1024;

pub struct Config {
    pub host: Option<String>,
    pub port: u16,
    pub user: Option<String>,
    pub pass: Option<String>,
    pub secure: bool,
    pub from: String,
}

pub struct Mail {
    versions: PathBuf,
    config: Config,
    tls: Arc<rustls::ClientConfig>,
}

#[derive(Deserialize)]
struct MailOptions {
    to: String,
    subject: String,
    text: String,
}

impl Mail {
    pub fn new(versions: PathBuf, config: Config) -> Result<Self, Failure> {
        Ok(Self {
            versions,
            config,
            tls: webpki_config()?,
        })
    }

    pub async fn send(&self, headers: &HeaderMap, body: &[u8]) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let Ok(options) = serde_json::from_slice::<MailOptions>(body) else {
            return said(StatusCode::BAD_REQUEST, "invalid mail");
        };
        if self.config.host.is_none() {
            return said(StatusCode::SERVICE_UNAVAILABLE, "SMTP is not configured");
        }
        match timeout(MAIL_TIMEOUT, send_smtp(&self.config, &options, &self.tls)).await {
            Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
            Ok(Err(error)) => {
                eprintln!("[mail] could not send: {error}");
                said(StatusCode::BAD_GATEWAY, "the mail could not be sent")
            }
            Err(_) => {
                eprintln!("[mail] SMTP timed out");
                said(StatusCode::BAD_GATEWAY, "the mail could not be sent")
            }
        }
    }
}

fn said(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

async fn send_smtp(
    config: &Config,
    options: &MailOptions,
    tls: &Arc<rustls::ClientConfig>,
) -> Result<(), Failure> {
    let host = config.host.as_deref().ok_or("SMTP is not configured")?;
    let message = compose_message(&config.from, &options.to, options)?;
    let from_address = address_of(&config.from)?;
    let to_address = address_of(&options.to)?;
    let secure = config.secure || config.port == 465;
    let tcp = TcpStream::connect((host, config.port)).await?;
    let _ = tcp.set_nodelay(true);
    let stream = if secure {
        tls_stream(tcp, host, tls).await?
    } else {
        Stream::Plain(tcp)
    };
    let mut conn = Connection::new(stream);
    ensure(conn.read_reply().await?, &[220])?;
    let mut capabilities = ehlo(&mut conn).await?;
    if !secure && has_starttls(&capabilities) {
        ensure(conn.send_command("STARTTLS").await?, &[220])?;
        conn = conn.upgrade(host, tls).await?;
        capabilities = ehlo(&mut conn).await?;
    }
    if let Some(user) = config.user.as_deref() {
        authenticate(
            &mut conn,
            user,
            config.pass.as_deref().unwrap_or(""),
            &capabilities,
        )
        .await?;
    }
    ensure(
        conn.send_command(&format!("MAIL FROM:<{from_address}>"))
            .await?,
        &[250],
    )?;
    ensure(
        conn.send_command(&format!("RCPT TO:<{to_address}>"))
            .await?,
        &[250, 251, 252],
    )?;
    ensure(conn.send_command("DATA").await?, &[354])?;
    let stuffed = dot_stuff(message.as_bytes());
    conn.write_bytes(&stuffed).await?;
    if !stuffed.ends_with(b"\r\n") {
        conn.write_bytes(b"\r\n").await?;
    }
    conn.write_bytes(b".\r\n").await?;
    conn.flush().await?;
    ensure(conn.read_reply().await?, &[250])?;
    // The server has the message: nothing after this may turn it into a failure.
    let _ = timeout(QUIT_TIMEOUT, conn.say_goodbye()).await;
    Ok(())
}

async fn ehlo(conn: &mut Connection) -> Result<Vec<String>, Failure> {
    let reply = conn.send_command("EHLO [127.0.0.1]").await?;
    if reply.code == 250 {
        return Ok(reply.lines);
    }
    if reply.code != 421 {
        let fallback = conn.send_command("HELO [127.0.0.1]").await?;
        ensure(fallback, &[250])?;
        return Ok(Vec::new());
    }
    Err(format!("SMTP answered {}: {}", reply.code, reply.lines.join(" ")).into())
}

fn has_starttls(capabilities: &[String]) -> bool {
    capabilities
        .iter()
        .any(|line| line.eq_ignore_ascii_case("STARTTLS"))
}

fn auth_mechanisms(capabilities: &[String]) -> Vec<String> {
    let mut mechanisms = Vec::new();
    for line in capabilities {
        let mut words = line.split_whitespace();
        let Some(first) = words.next() else {
            continue;
        };
        if first.eq_ignore_ascii_case("AUTH") {
            mechanisms.extend(words.map(|word| word.to_ascii_uppercase()));
        } else if let Some((name, mechanism)) = first.split_once('=')
            && name.eq_ignore_ascii_case("AUTH")
        {
            mechanisms.push(mechanism.to_ascii_uppercase());
            mechanisms.extend(words.map(|word| word.to_ascii_uppercase()));
        }
    }
    mechanisms
}

async fn authenticate(
    conn: &mut Connection,
    user: &str,
    pass: &str,
    capabilities: &[String],
) -> Result<(), Failure> {
    let mechanisms = auth_mechanisms(capabilities);
    // Like nodemailer: a relay that offers no AUTH gets the mail without it.
    if mechanisms.is_empty() {
        return Ok(());
    }
    if mechanisms.iter().any(|mechanism| mechanism == "PLAIN") {
        let mut payload = Vec::new();
        payload.push(0);
        payload.extend_from_slice(user.as_bytes());
        payload.push(0);
        payload.extend_from_slice(pass.as_bytes());
        let reply = conn
            .send_command(&format!("AUTH PLAIN {}", STANDARD.encode(payload)))
            .await?;
        ensure(reply, &[235])?;
        return Ok(());
    }
    if mechanisms.iter().any(|mechanism| mechanism == "LOGIN") {
        ensure(conn.send_command("AUTH LOGIN").await?, &[334])?;
        ensure(
            conn.send_command(&STANDARD.encode(user.as_bytes())).await?,
            &[334],
        )?;
        ensure(
            conn.send_command(&STANDARD.encode(pass.as_bytes())).await?,
            &[235],
        )?;
        return Ok(());
    }
    Err("SMTP server does not offer AUTH PLAIN or LOGIN".into())
}

struct Reply {
    code: u16,
    lines: Vec<String>,
}

fn ensure(reply: Reply, codes: &[u16]) -> Result<Reply, Failure> {
    if codes.contains(&reply.code) {
        Ok(reply)
    } else {
        Err(format!("SMTP answered {}: {}", reply.code, reply.lines.join(" ")).into())
    }
}

struct Connection {
    stream: Stream,
    buffer: Vec<u8>,
}

enum Stream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl Stream {
    async fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(stream) => stream.read(buffer).await,
            Self::Tls(stream) => stream.read(buffer).await,
        }
    }

    async fn write_all(&mut self, bytes: &[u8]) -> std::io::Result<()> {
        match self {
            Self::Plain(stream) => stream.write_all(bytes).await,
            Self::Tls(stream) => stream.write_all(bytes).await,
        }
    }

    async fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(stream) => stream.flush().await,
            Self::Tls(stream) => stream.flush().await,
        }
    }
}

impl Connection {
    fn new(stream: Stream) -> Self {
        Self {
            stream,
            buffer: Vec::new(),
        }
    }

    async fn write_bytes(&mut self, bytes: &[u8]) -> Result<(), Failure> {
        self.stream.write_all(bytes).await?;
        Ok(())
    }

    async fn flush(&mut self) -> Result<(), Failure> {
        self.stream.flush().await?;
        Ok(())
    }

    async fn send_command(&mut self, command: &str) -> Result<Reply, Failure> {
        self.write_bytes(command.as_bytes()).await?;
        self.write_bytes(b"\r\n").await?;
        self.flush().await?;
        self.read_reply().await
    }

    async fn say_goodbye(&mut self) -> Result<(), Failure> {
        self.write_bytes(b"QUIT\r\n").await?;
        self.flush().await
    }

    async fn read_line(&mut self) -> Result<String, Failure> {
        loop {
            if let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=position).collect();
                let mut bytes = &line[..];
                if bytes.ends_with(b"\n") {
                    bytes = &bytes[..bytes.len() - 1];
                }
                if bytes.ends_with(b"\r") {
                    bytes = &bytes[..bytes.len() - 1];
                }
                if bytes.len() > SMTP_LINE_LIMIT {
                    return Err("SMTP reply line is too long".into());
                }
                return Ok(String::from_utf8_lossy(bytes).into_owned());
            }
            let mut chunk = [0_u8; 1024];
            let read = self.stream.read(&mut chunk).await?;
            if read == 0 {
                return Err("SMTP connection closed".into());
            }
            self.buffer.extend_from_slice(&chunk[..read]);
            if self.buffer.len() > SMTP_BUFFER_LIMIT {
                return Err("SMTP reply is too long".into());
            }
        }
    }

    async fn read_reply(&mut self) -> Result<Reply, Failure> {
        let mut lines = Vec::new();
        loop {
            let line = self.read_line().await?;
            if line.len() < 3 {
                return Err("invalid SMTP reply".into());
            }
            let code: u16 = line
                .get(..3)
                .and_then(|code| code.parse().ok())
                .ok_or("invalid SMTP reply code")?;
            let bytes = line.as_bytes();
            let more = bytes.len() > 3 && bytes[3] == b'-';
            let text = if bytes.len() > 4 {
                String::from_utf8_lossy(&bytes[4..]).trim_end().to_owned()
            } else {
                String::new()
            };
            lines.push(text);
            if !more {
                return Ok(Reply { code, lines });
            }
        }
    }

    async fn upgrade(self, host: &str, tls: &Arc<rustls::ClientConfig>) -> Result<Self, Failure> {
        let Self { stream, buffer } = self;
        if !buffer.is_empty() {
            return Err("SMTP sent data before STARTTLS".into());
        }
        match stream {
            Stream::Plain(tcp) => Ok(Self::new(tls_stream(tcp, host, tls).await?)),
            Stream::Tls(_) => Err("SMTP already uses TLS".into()),
        }
    }
}

async fn tls_stream(
    tcp: TcpStream,
    host: &str,
    tls: &Arc<rustls::ClientConfig>,
) -> Result<Stream, Failure> {
    let server_name: ServerName<'static> = match host.parse::<IpAddr>() {
        Ok(address) => ServerName::IpAddress(address.into()),
        Err(_) => ServerName::try_from(host.to_owned()).map_err(|_| "invalid SMTP host name")?,
    };
    let connector = TlsConnector::from(Arc::clone(tls));
    let stream = connector.connect(server_name, tcp).await?;
    Ok(Stream::Tls(Box::new(stream)))
}

fn parse_address(raw: &str) -> Result<(Option<String>, String), Failure> {
    if raw.contains(['\r', '\n', '\0']) {
        return Err("invalid address".into());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("missing address".into());
    }
    if let Some(start) = trimmed.rfind('<') {
        let rest = &trimmed[start + 1..];
        let end = rest.find('>').ok_or("invalid address")?;
        let address = rest[..end].trim();
        let display = trimmed[..start].trim();
        validate_address(address)?;
        let display = unquoted(display);
        let display = (!display.is_empty()).then_some(display);
        return Ok((display, address.to_owned()));
    }
    validate_address(trimmed)?;
    Ok((None, trimmed.to_owned()))
}

/// `"Acme, Inc."` names Acme, Inc.: the quotes are not part of the name.
fn unquoted(display: &str) -> String {
    let Some(inner) = display
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    else {
        return display.to_owned();
    };
    let mut name = String::new();
    let mut characters = inner.chars();
    while let Some(character) = characters.next() {
        if character == '\\' {
            name.extend(characters.next());
        } else {
            name.push(character);
        }
    }
    name
}

fn validate_address(address: &str) -> Result<(), Failure> {
    let valid = !address.is_empty()
        && address.is_ascii()
        && address.contains('@')
        && !address
            .bytes()
            .any(|byte| byte <= b' ' || matches!(byte, b'<' | b'>' | b',' | b';' | b':'));
    if valid {
        Ok(())
    } else {
        Err("invalid address".into())
    }
}

fn address_of(raw: &str) -> Result<String, Failure> {
    parse_address(raw).map(|(_, address)| address)
}

fn format_address(raw: &str) -> Result<String, Failure> {
    let (display, address) = parse_address(raw)?;
    match display {
        Some(name) => Ok(format!("{} <{address}>", encode_display(&name)?)),
        None => Ok(address),
    }
}

fn encode_display(name: &str) -> Result<String, Failure> {
    if name.contains(['\r', '\n']) {
        return Err("invalid display name".into());
    }
    if !name.is_ascii() {
        return Ok(encoded_words(name));
    }
    let needs_quotes = name.bytes().any(|byte| {
        matches!(
            byte,
            b'(' | b')'
                | b'<'
                | b'>'
                | b'['
                | b']'
                | b':'
                | b';'
                | b'@'
                | b'\\'
                | b','
                | b'.'
                | b'"'
        )
    }) || name.starts_with(' ')
        || name.ends_with(' ');
    if needs_quotes {
        Ok(format!(
            "\"{}\"",
            name.replace('\\', "\\\\").replace('"', "\\\"")
        ))
    } else {
        Ok(name.to_owned())
    }
}

fn encode_subject(subject: &str) -> Result<String, Failure> {
    if subject.contains(['\r', '\n']) {
        return Err("invalid subject".into());
    }
    if !subject.is_ascii() {
        return Ok(encoded_words(subject));
    }
    if subject.len() <= 78 && !subject.bytes().any(|byte| !(0x20..=0x7e).contains(&byte)) {
        return Ok(subject.to_owned());
    }
    let mut lines: Vec<String> = Vec::new();
    let mut current = String::new();
    for word in subject.split(' ') {
        if !current.is_empty() && current.len() + 1 + word.len() > 76 {
            lines.push(std::mem::take(&mut current));
        }
        if !current.is_empty() {
            current.push(' ');
        }
        current.push_str(word);
    }
    if !current.is_empty() || lines.is_empty() {
        lines.push(current);
    }
    Ok(lines.join("\r\n "))
}

fn encoded_words(text: &str) -> String {
    let mut words = Vec::new();
    let mut chunk = String::new();
    let mut bytes = 0;
    for character in text.chars() {
        if bytes + character.len_utf8() > 45 && !chunk.is_empty() {
            words.push(format!("=?UTF-8?B?{}?=", STANDARD.encode(chunk.as_bytes())));
            chunk.clear();
            bytes = 0;
        }
        chunk.push(character);
        bytes += character.len_utf8();
    }
    if !chunk.is_empty() || words.is_empty() {
        words.push(format!("=?UTF-8?B?{}?=", STANDARD.encode(chunk.as_bytes())));
    }
    words.join("\r\n ")
}

fn wrap_base64(encoded: &str) -> String {
    let mut lines = Vec::new();
    let mut start = 0;
    while start < encoded.len() {
        let end = (start + 76).min(encoded.len());
        lines.push(&encoded[start..end]);
        start = end;
    }
    lines.join("\r\n")
}

fn compose_message(from_raw: &str, to_raw: &str, options: &MailOptions) -> Result<String, Failure> {
    let from = format_address(from_raw)?;
    let to = format_address(to_raw)?;
    let subject = encode_subject(&options.subject.replace(['\r', '\n'], " "))?;
    let (_, from_address) = parse_address(from_raw)?;
    let domain = from_address
        .split_once('@')
        .map_or_else(|| "localhost".to_owned(), |(_, domain)| domain.to_owned());
    let date = Zoned::now()
        .strftime("%a, %d %b %Y %H:%M:%S %z")
        .to_string();
    let id = random_id::<20>().map_err(|_| "could not generate a message id")?;
    let body = wrap_base64(&STANDARD.encode(options.text.as_bytes()));
    let mut message = String::new();
    message.push_str(&format!("From: {from}\r\n"));
    message.push_str(&format!("To: {to}\r\n"));
    message.push_str(&format!("Subject: {subject}\r\n"));
    message.push_str(&format!("Date: {date}\r\n"));
    message.push_str(&format!("Message-ID: <{id}@{domain}>\r\n"));
    message.push_str("MIME-Version: 1.0\r\n");
    message.push_str("Content-Type: text/plain; charset=utf-8\r\n");
    message.push_str("Content-Transfer-Encoding: base64\r\n");
    message.push_str("\r\n");
    if !body.is_empty() {
        message.push_str(&body);
        message.push_str("\r\n");
    }
    Ok(message)
}

fn dot_stuff(message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(message.len() + 16);
    let mut line_start = true;
    for &byte in message {
        if line_start && byte == b'.' {
            out.push(b'.');
        }
        out.push(byte);
        line_start = byte == b'\n';
    }
    out
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::http::StatusCode;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
    use tokio::{
        io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        sync::oneshot,
    };
    use tokio_rustls::TlsAcceptor;

    use super::*;
    use crate::outbound::{client_config, ring_provider};

    const CA: &[u8] = include_bytes!("../tests/fixtures/ca-cert.der");
    const CERT: &[u8] = include_bytes!("../tests/fixtures/localhost-cert.der");
    const KEY: &[u8] = include_bytes!("../tests/fixtures/localhost-key.der");

    fn config(port: u16, secure: bool, user: Option<&str>, pass: Option<&str>) -> Config {
        Config {
            host: Some("127.0.0.1".to_owned()),
            port,
            user: user.map(str::to_owned),
            pass: pass.map(str::to_owned),
            secure,
            from: "Diazo <no-reply@test.dev>".to_owned(),
        }
    }

    fn options(to: &str, subject: &str, text: &str) -> MailOptions {
        MailOptions {
            to: to.to_owned(),
            subject: subject.to_owned(),
            text: text.to_owned(),
        }
    }

    fn trusted_tls() -> Result<Arc<rustls::ClientConfig>, Failure> {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(CertificateDer::from(CA.to_vec()))?;
        client_config(roots)
    }

    fn server_tls() -> Result<Arc<rustls::ServerConfig>, Failure> {
        let cert = CertificateDer::from(CERT.to_vec());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(KEY.to_vec()));
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(ring_provider()))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)?;
        Ok(Arc::new(config))
    }

    async fn read_text_line<S: AsyncRead + Unpin>(
        stream: &mut S,
        buffer: &mut Vec<u8>,
    ) -> Option<String> {
        loop {
            if let Some(position) = buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = buffer.drain(..=position).collect();
                let mut bytes = &line[..];
                if bytes.ends_with(b"\n") {
                    bytes = &bytes[..bytes.len() - 1];
                }
                if bytes.ends_with(b"\r") {
                    bytes = &bytes[..bytes.len() - 1];
                }
                return Some(String::from_utf8_lossy(bytes).into_owned());
            }
            let mut chunk = [0_u8; 512];
            let read = stream.read(&mut chunk).await.ok()?;
            if read == 0 {
                return None;
            }
            buffer.extend_from_slice(&chunk[..read]);
        }
    }

    #[derive(Default)]
    struct Captured {
        auth: Vec<String>,
        data: Vec<u8>,
    }

    fn decode_encoded_words(value: &str) -> String {
        let unfolded = value.replace("\r\n ", " ");
        let mut out = String::new();
        for word in unfolded.split_whitespace() {
            if let Some(rest) = word
                .strip_prefix("=?UTF-8?B?")
                .and_then(|word| word.strip_suffix("?="))
            {
                if let Ok(bytes) = STANDARD.decode(rest) {
                    out.push_str(&String::from_utf8_lossy(&bytes));
                }
            } else {
                out.push_str(word);
            }
        }
        out
    }

    fn header(message: &str, name: &str) -> String {
        let head = message.split("\r\n\r\n").next().unwrap_or_default();
        let mut lines: Vec<&str> = Vec::new();
        let mut collecting = false;
        for line in head.split("\r\n") {
            if line.starts_with(' ') || line.starts_with('\t') {
                if collecting {
                    lines.push(line);
                }
            } else {
                collecting = line
                    .split_once(':')
                    .is_some_and(|(key, _)| key.eq_ignore_ascii_case(name));
                if collecting {
                    lines.push(line.split_once(':').map_or(line, |(_, value)| value).trim());
                }
            }
        }
        lines.join("\r\n ")
    }

    #[test]
    fn composes_a_utf8_message_with_crlf_headers_and_base64_body() -> Result<(), Failure> {
        let body = "Ligne 1\n.Ligne 2\nÉté";
        let message = compose_message(
            "Diazo <no-reply@test.dev>",
            "User <user@example.test>",
            &options("User <user@example.test>", "Bonjour l’été", body),
        )?;
        assert!(message.starts_with("From: Diazo <no-reply@test.dev>\r\n"));
        assert!(message.contains("\r\nTo: User <user@example.test>\r\n"));
        let subject = decode_encoded_words(&header(&message, "Subject"));
        assert_eq!(subject, "Bonjour l’été");
        assert!(message.contains("\r\nContent-Type: text/plain; charset=utf-8\r\n"));
        assert!(message.contains("\r\nContent-Transfer-Encoding: base64\r\n"));
        let quoted = compose_message(
            "\"Acme, Inc.\" <no-reply@test.dev>",
            "user@example.test",
            &options("user@example.test", "Hello", "Hi"),
        )?;
        assert!(quoted.starts_with("From: \"Acme, Inc.\" <no-reply@test.dev>\r\n"));
        let encoded: String = message
            .split("\r\n\r\n")
            .nth(1)
            .unwrap_or_default()
            .chars()
            .filter(|character| !character.is_whitespace())
            .collect();
        let decoded = STANDARD.decode(encoded)?;
        assert_eq!(String::from_utf8(decoded)?, body);
        assert_eq!(
            dot_stuff(b".first\r\n.second\r\nthird\r\n"),
            b"..first\r\n..second\r\nthird\r\n".to_vec()
        );
        Ok(())
    }

    #[test]
    fn refuses_header_injection_and_bad_addresses() -> Result<(), Failure> {
        let message = compose_message(
            "Diazo <no-reply@test.dev>",
            "user@example.test",
            &options("user@example.test", "bad\r\nBcc: x@y.z", "x"),
        )?;
        assert!(!message.contains("\r\nBcc:"));
        assert!(
            compose_message(
                "Diazo <no-reply@test.dev>",
                "user@example.test\nBcc: x@y.z",
                &options("user@example.test\nBcc: x@y.z", "ok", "x"),
            )
            .is_err()
        );
        assert!(address_of("not-an-address").is_err());
        Ok(())
    }

    #[tokio::test]
    async fn refuses_an_internal_mail_without_the_shared_secret() -> Result<(), Failure> {
        let mail = Mail::new(PathBuf::from("/dev/null"), config(2525, false, None, None))?;
        let response = mail.send(&HeaderMap::new(), b"{}").await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        Ok(())
    }

    #[tokio::test]
    async fn sends_with_auth_plain_and_reads_the_envelope() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let (sender, receiver) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap_or_else(|_| unreachable!());
            let _ = stream.write_all(b"220 test ESMTP\r\n").await;
            let mut buffer = Vec::new();
            let mut captured = Captured::default();
            while let Some(line) = read_text_line(&mut stream, &mut buffer).await {
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = stream
                        .write_all(b"250-test\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 10485760\r\n")
                        .await;
                } else if upper.starts_with("AUTH PLAIN ") {
                    captured.auth.push(line["AUTH PLAIN ".len()..].to_owned());
                    let _ = stream.write_all(b"235 2.7.0 OK\r\n").await;
                } else if upper.starts_with("MAIL FROM:") || upper.starts_with("RCPT TO:") {
                    let _ = stream.write_all(b"250 OK\r\n").await;
                } else if upper == "DATA" {
                    let _ = stream.write_all(b"354 next\r\n").await;
                    let mut data = Vec::new();
                    while let Some(body_line) = read_text_line(&mut stream, &mut buffer).await {
                        if body_line == "." {
                            break;
                        }
                        let unstuffed = body_line
                            .strip_prefix("..")
                            .map_or_else(|| body_line.clone(), |rest| format!(".{rest}"));
                        data.extend_from_slice(unstuffed.as_bytes());
                        data.extend_from_slice(b"\r\n");
                    }
                    captured.data = data;
                    let _ = stream.write_all(b"250 queued\r\n").await;
                } else if upper == "QUIT" {
                    let _ = stream.write_all(b"221 bye\r\n").await;
                    break;
                }
            }
            let _ = sender.send(captured);
            Ok::<(), Failure>(())
        });
        let tls = trusted_tls()?;
        send_smtp(
            &config(port, false, Some("mailer"), Some("secret")),
            &options("user@example.test", "Hello", "Hi\nThere"),
            &tls,
        )
        .await?;
        let captured = receiver.await?;
        let payload = STANDARD.decode(&captured.auth[0])?;
        assert_eq!(payload, b"\0mailer\0secret");
        let data = String::from_utf8(captured.data)?;
        assert!(data.contains("\r\nTo: user@example.test\r\n"));
        assert!(data.contains("\r\nSubject: Hello\r\n"));
        server.await??;
        Ok(())
    }

    #[tokio::test]
    async fn falls_back_to_auth_login() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let (sender, receiver) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap_or_else(|_| unreachable!());
            let _ = stream.write_all(b"220 test ESMTP\r\n").await;
            let mut buffer = Vec::new();
            let mut auth = Vec::new();
            while let Some(line) = read_text_line(&mut stream, &mut buffer).await {
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = stream.write_all(b"250-test\r\n250 AUTH LOGIN\r\n").await;
                } else if upper == "AUTH LOGIN" {
                    auth.push(line.clone());
                    let _ = stream.write_all(b"334 VXNlcm5hbWU6\r\n").await;
                    let Some(user) = read_text_line(&mut stream, &mut buffer).await else {
                        break;
                    };
                    auth.push(user);
                    let _ = stream.write_all(b"334 UGFzc3dvcmQ6\r\n").await;
                    let Some(pass) = read_text_line(&mut stream, &mut buffer).await else {
                        break;
                    };
                    auth.push(pass);
                    let _ = stream.write_all(b"235 OK\r\n").await;
                } else if upper.starts_with("MAIL FROM:") {
                    let _ = stream.write_all(b"250 OK\r\n").await;
                } else if upper.starts_with("RCPT TO:") {
                    let _ = stream.write_all(b"252 will forward\r\n").await;
                } else if upper == "DATA" {
                    let _ = stream.write_all(b"354 next\r\n").await;
                    while let Some(body_line) = read_text_line(&mut stream, &mut buffer).await {
                        if body_line == "." {
                            break;
                        }
                    }
                    let _ = stream.write_all(b"250 queued\r\n").await;
                } else if upper == "QUIT" {
                    let _ = stream.write_all(b"221 bye\r\n").await;
                    break;
                }
            }
            let _ = sender.send(auth);
            Ok::<(), Failure>(())
        });
        let tls = trusted_tls()?;
        send_smtp(
            &config(port, false, Some("mailer"), Some("secret")),
            &options("user@example.test", "Hello", "Hi"),
            &tls,
        )
        .await?;
        let auth = receiver.await?;
        assert_eq!(auth[0], "AUTH LOGIN");
        assert_eq!(STANDARD.decode(&auth[1])?, b"mailer");
        assert_eq!(STANDARD.decode(&auth[2])?, b"secret");
        server.await??;
        Ok(())
    }

    #[tokio::test]
    async fn sends_without_auth_when_the_server_offers_none() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let (sender, receiver) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap_or_else(|_| unreachable!());
            let _ = stream.write_all(b"220 test ESMTP\r\n").await;
            let mut buffer = Vec::new();
            let mut commands = Vec::new();
            while let Some(line) = read_text_line(&mut stream, &mut buffer).await {
                let upper = line.to_ascii_uppercase();
                commands.push(upper.clone());
                if upper.starts_with("EHLO") {
                    let _ = stream.write_all(b"250-test\r\n250 SIZE 10485760\r\n").await;
                } else if upper.starts_with("MAIL FROM:") || upper.starts_with("RCPT TO:") {
                    let _ = stream.write_all(b"250 OK\r\n").await;
                } else if upper == "DATA" {
                    let _ = stream.write_all(b"354 next\r\n").await;
                    while let Some(body_line) = read_text_line(&mut stream, &mut buffer).await {
                        if body_line == "." {
                            break;
                        }
                    }
                    let _ = stream.write_all(b"250 queued\r\n").await;
                } else if upper == "QUIT" {
                    let _ = stream.write_all(b"221 bye\r\n").await;
                    break;
                }
            }
            let _ = sender.send(commands);
            Ok::<(), Failure>(())
        });
        let tls = trusted_tls()?;
        send_smtp(
            &config(port, false, Some("mailer"), Some("secret")),
            &options("user@example.test", "No auth", "Hi"),
            &tls,
        )
        .await?;
        let commands = receiver.await?;
        assert!(!commands.iter().any(|command| command.starts_with("AUTH")));
        server.await??;
        Ok(())
    }

    #[tokio::test]
    async fn reports_a_refused_recipient() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let server = tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let _ = stream.write_all(b"220 test ESMTP\r\n").await;
            let mut buffer = Vec::new();
            while let Some(line) = read_text_line(&mut stream, &mut buffer).await {
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = stream.write_all(b"250-test\r\n250 SIZE 1000\r\n").await;
                } else if upper.starts_with("MAIL FROM:") {
                    let _ = stream.write_all(b"250 OK\r\n").await;
                } else if upper.starts_with("RCPT TO:") {
                    let _ = stream.write_all(b"550 no such user\r\n").await;
                } else if upper == "QUIT" {
                    let _ = stream.write_all(b"221 bye\r\n").await;
                    break;
                }
            }
        });
        let tls = trusted_tls()?;
        let result = send_smtp(
            &config(port, false, None, None),
            &options("user@example.test", "Hello", "Hi"),
            &tls,
        )
        .await;
        assert!(result.is_err());
        server.await?;
        Ok(())
    }

    #[tokio::test]
    async fn sends_over_implicit_tls_with_a_trusted_ca() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let acceptor = TlsAcceptor::from(server_tls()?);
        let (sender, receiver) = oneshot::channel();
        let server = tokio::spawn(async move {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            let Ok(mut stream) = acceptor.accept(tcp).await else {
                return;
            };
            let _ = stream.write_all(b"220 test ESMTP\r\n").await;
            let mut buffer = Vec::new();
            let mut data = Vec::new();
            while let Some(line) = read_text_line(&mut stream, &mut buffer).await {
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = stream.write_all(b"250-test\r\n250 SIZE 10485760\r\n").await;
                } else if upper.starts_with("MAIL FROM:") || upper.starts_with("RCPT TO:") {
                    let _ = stream.write_all(b"250 OK\r\n").await;
                } else if upper == "DATA" {
                    let _ = stream.write_all(b"354 next\r\n").await;
                    while let Some(body_line) = read_text_line(&mut stream, &mut buffer).await {
                        if body_line == "." {
                            break;
                        }
                        data.extend_from_slice(body_line.as_bytes());
                        data.extend_from_slice(b"\r\n");
                    }
                    let _ = stream.write_all(b"250 queued\r\n").await;
                } else if upper == "QUIT" {
                    let _ = stream.write_all(b"221 bye\r\n").await;
                    break;
                }
            }
            let _ = sender.send(data);
        });
        let tls = trusted_tls()?;
        send_smtp(
            &config(port, true, None, None),
            &options("user@example.test", "TLS", "Secret"),
            &tls,
        )
        .await?;
        let data = String::from_utf8(receiver.await?)?;
        assert!(data.contains("\r\nSubject: TLS\r\n"));
        server.await?;
        Ok(())
    }

    #[tokio::test]
    async fn upgrades_with_starttls_then_authenticates() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let acceptor = TlsAcceptor::from(server_tls()?);
        let (sender, receiver) = oneshot::channel();
        let server = tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let _ = stream.write_all(b"220 test ESMTP\r\n").await;
            let mut buffer = Vec::new();
            while let Some(line) = read_text_line(&mut stream, &mut buffer).await {
                if line.to_ascii_uppercase().starts_with("EHLO") {
                    let _ = stream
                        .write_all(b"250-test\r\n250-STARTTLS\r\n250 SIZE 10485760\r\n")
                        .await;
                } else if line.eq_ignore_ascii_case("STARTTLS") {
                    let _ = stream.write_all(b"220 ready to start TLS\r\n").await;
                    break;
                }
            }
            let Ok(mut tls) = acceptor.accept(stream).await else {
                return;
            };
            let mut buffer = Vec::new();
            let mut auth_ok = false;
            let mut data_ok = false;
            while let Some(line) = read_text_line(&mut tls, &mut buffer).await {
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = tls
                        .write_all(b"250-test\r\n250-AUTH PLAIN\r\n250 SIZE 10485760\r\n")
                        .await;
                } else if upper.starts_with("AUTH PLAIN ") {
                    auth_ok = line["AUTH PLAIN ".len()..] == STANDARD.encode("\0mailer\0secret");
                    let _ = tls.write_all(b"235 OK\r\n").await;
                } else if upper.starts_with("MAIL FROM:") || upper.starts_with("RCPT TO:") {
                    let _ = tls.write_all(b"250 OK\r\n").await;
                } else if upper == "DATA" {
                    let _ = tls.write_all(b"354 next\r\n").await;
                    while let Some(body_line) = read_text_line(&mut tls, &mut buffer).await {
                        if body_line == "." {
                            break;
                        }
                    }
                    data_ok = true;
                    let _ = tls.write_all(b"250 queued\r\n").await;
                } else if upper == "QUIT" {
                    let _ = tls.write_all(b"221 bye\r\n").await;
                    break;
                }
            }
            let _ = sender.send((auth_ok, data_ok));
        });
        let tls = trusted_tls()?;
        send_smtp(
            &config(port, false, Some("mailer"), Some("secret")),
            &options("user@example.test", "StartTLS", "Hi"),
            &tls,
        )
        .await?;
        assert_eq!(receiver.await?, (true, true));
        server.await?;
        Ok(())
    }

    #[tokio::test]
    async fn refuses_a_trusted_certificate_for_another_host() -> Result<(), Failure> {
        let listener = TcpListener::bind("[::1]:0").await?;
        let port = listener.local_addr()?.port();
        let acceptor = TlsAcceptor::from(server_tls()?);
        tokio::spawn(async move {
            if let Ok((tcp, _)) = listener.accept().await {
                let _ = acceptor.accept(tcp).await;
            }
        });
        let mut config = config(port, true, None, None);
        config.host = Some("::1".to_owned());
        let result = send_smtp(&config, &options("u@e.test", "x", "x"), &trusted_tls()?).await;
        assert!(result.is_err_and(|error| error.to_string().contains("not valid for name")));
        Ok(())
    }

    #[tokio::test]
    async fn does_not_wait_for_a_silent_quit() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let server = tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let _ = stream.write_all(b"220 test ESMTP\r\n").await;
            let mut buffer = Vec::new();
            while let Some(line) = read_text_line(&mut stream, &mut buffer).await {
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = stream.write_all(b"250-test\r\n250 SIZE 10485760\r\n").await;
                } else if upper.starts_with("MAIL FROM:") || upper.starts_with("RCPT TO:") {
                    let _ = stream.write_all(b"250 OK\r\n").await;
                } else if upper == "DATA" {
                    let _ = stream.write_all(b"354 next\r\n").await;
                    while let Some(body_line) = read_text_line(&mut stream, &mut buffer).await {
                        if body_line == "." {
                            break;
                        }
                    }
                    let _ = stream.write_all(b"250 queued\r\n").await;
                } else if upper == "QUIT" {
                    // Keep the socket open and never answer QUIT: the send is already delivered.
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    break;
                }
            }
        });
        let tls = trusted_tls()?;
        let sent = timeout(
            Duration::from_secs(2),
            send_smtp(
                &config(port, false, None, None),
                &options("user@example.test", "Silent QUIT", "Hi"),
                &tls,
            ),
        )
        .await;
        server.abort();
        sent.map_err(|_| "send_smtp waited for QUIT")??;
        Ok(())
    }
}
