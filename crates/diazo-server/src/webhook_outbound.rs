//! Outgoing webhook network calls (DIA-65): URL screening against private
//! addresses and the signed-body POST itself, called by Node through
//! `/internal/webhooks/screen` and `/internal/webhooks/post`. Node keeps the
//! registry, deliveries, retries and health; `/screen` refuses private targets
//! unless the operator allows them, and Node screens each URL before asking
//! `/post` to send it. Neither call follows a redirect.

use std::{
    error::Error,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    path::PathBuf,
    str::FromStr,
    time::Duration,
};

use axum::{
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::Value;
use tokio::net::lookup_host;

use crate::{
    json::Json,
    outbound::Outbound,
    preferences::{fail, parsed_body, secret_matches},
};

type Failure = Box<dyn Error + Send + Sync>;

const PRIVATE_MSG: &str = "that address is private to the server’s own network — the operator can allow it with WEBHOOK_ALLOW_PRIVATE_URLS=true";
const TOO_LONG: &str = "that URL is too long";
const INVALID_URL: &str = "that is not a valid URL";
const WRONG_SCHEME: &str = "the URL must start with https:// or http://";
const CREDENTIALS: &str = "credentials in the URL are not supported — use a secret path or header";
const NOT_RESOLVED: &str = "that host name does not resolve";
const TIMEOUT: &str = "no answer in time";
const DEFAULT_TIMEOUT_MS: u64 = 10_000;

pub struct WebhookOutbound {
    versions: PathBuf,
    allow_private: bool,
    client: Outbound,
}

enum Host {
    Domain(String),
    V4(Ipv4Addr),
    V6(Ipv6Addr),
}

struct ParsedUrl {
    host: Host,
    port: Option<u16>,
    scheme: String,
    path: String,
}

#[derive(Serialize)]
struct ScreenSaid {
    problem: Option<String>,
}

#[derive(Serialize)]
struct ResultSaid {
    ok: bool,
    status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl WebhookOutbound {
    pub fn new(versions: PathBuf, allow_private: bool) -> Result<Self, Failure> {
        Ok(Self {
            versions,
            allow_private,
            // Longer than the 10 s request timeout, so a silent host is the
            // request timeout Node reports, not an earlier connect refusal.
            client: Outbound::with_connect_timeout(Duration::from_secs(12))?,
        })
    }

    pub async fn screen(&self, headers: &HeaderMap, body: &[u8]) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let Ok(Value::Object(root)) = parsed_body(headers, body) else {
            return fail(headers, StatusCode::BAD_REQUEST, "invalid webhook request").await;
        };
        let Some(url) = root.get("url").and_then(Value::as_str) else {
            return fail(headers, StatusCode::BAD_REQUEST, "invalid webhook request").await;
        };
        let problem = target_problem(url, self.allow_private).await;
        match Json::of(&ScreenSaid { problem }).await {
            Ok(json) => json.changed_status(headers, StatusCode::OK).await,
            Err(_) => {
                fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not answer",
                )
                .await
            }
        }
    }

    pub async fn post(&self, headers: &HeaderMap, body: &[u8]) -> Response {
        if !secret_matches(&self.versions, headers) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let Ok(Value::Object(root)) = parsed_body(headers, body) else {
            return fail(headers, StatusCode::BAD_REQUEST, "invalid webhook request").await;
        };
        let Some(url) = root.get("url").and_then(Value::as_str) else {
            return fail(headers, StatusCode::BAD_REQUEST, "invalid webhook request").await;
        };
        let Some(payload) = root.get("body").and_then(Value::as_str) else {
            return fail(headers, StatusCode::BAD_REQUEST, "invalid webhook request").await;
        };
        let timeout_ms = root
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .max(1);
        let mut request_headers: Vec<(String, String)> = Vec::new();
        if let Some(Value::Object(map)) = root.get("headers") {
            for (name, value) in map {
                let Some(value) = value.as_str() else {
                    return fail(headers, StatusCode::BAD_REQUEST, "invalid webhook request").await;
                };
                request_headers.push((name.clone(), value.to_owned()));
            }
        }
        let result = self
            .send(url, &request_headers, payload.as_bytes(), timeout_ms)
            .await;
        match Json::of(&result).await {
            Ok(json) => json.changed_status(headers, StatusCode::OK).await,
            Err(_) => {
                fail(
                    headers,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not answer",
                )
                .await
            }
        }
    }

    async fn send(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: &[u8],
        timeout_ms: u64,
    ) -> ResultSaid {
        let parsed = match parse_url(url) {
            Ok(parsed) => parsed,
            Err(problem) => {
                return ResultSaid {
                    ok: false,
                    status: None,
                    error: Some(problem.to_owned()),
                };
            }
        };
        let send_url = parsed.send_url();
        let refs: Vec<(&str, &str)> = headers
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        match self
            .client
            .status(
                Method::POST,
                &send_url,
                &refs,
                Some(body),
                Duration::from_millis(timeout_ms),
            )
            .await
        {
            Ok(status) => {
                if status.is_success() {
                    ResultSaid {
                        ok: true,
                        status: Some(status.as_u16()),
                        error: None,
                    }
                } else {
                    let code = status.as_u16();
                    let redirected = (300..400).contains(&code);
                    ResultSaid {
                        ok: false,
                        status: Some(code),
                        error: Some(if redirected {
                            "redirects are not followed".to_owned()
                        } else {
                            format!("HTTP {code}")
                        }),
                    }
                }
            }
            Err(error) => ResultSaid {
                ok: false,
                status: None,
                error: Some(if error.to_string() == TIMEOUT {
                    format!("no response within {}s", timeout_ms / 1000)
                } else {
                    "fetch failed".to_owned()
                }),
            },
        }
    }
}

impl ParsedUrl {
    fn send_url(&self) -> String {
        let host = match &self.host {
            Host::Domain(host) => host.clone(),
            Host::V4(ip) => ip.to_string(),
            Host::V6(ip) => format!("[{ip}]"),
        };
        let port = self.port.map(|port| format!(":{port}")).unwrap_or_default();
        format!("{}://{host}{port}{}", self.scheme, self.path)
    }
}

async fn target_problem(raw: &str, allow_private: bool) -> Option<String> {
    if raw.len() > 20_000 {
        return Some(TOO_LONG.to_owned());
    }
    let parsed = match parse_url(raw) {
        Ok(parsed) => parsed,
        Err(problem) => return Some(problem.to_owned()),
    };
    if allow_private {
        return None;
    }
    if let Some(problem) = host_problem(&parsed.host) {
        return Some(problem.to_owned());
    }
    match &parsed.host {
        Host::V4(_) | Host::V6(_) => None,
        Host::Domain(host) => {
            let port = parsed.port.unwrap_or(match parsed.scheme.as_str() {
                "https" => 443,
                _ => 80,
            });
            let addresses = match lookup_host((host.as_str(), port)).await {
                Ok(addresses) => addresses.collect::<Vec<_>>(),
                Err(_) => return Some(NOT_RESOLVED.to_owned()),
            };
            if addresses.is_empty() {
                return Some(NOT_RESOLVED.to_owned());
            }
            if addresses.iter().any(|address| ip_private(address.ip())) {
                return Some(PRIVATE_MSG.to_owned());
            }
            None
        }
    }
}

fn host_problem(host: &Host) -> Option<&'static str> {
    match host {
        Host::Domain(host) => {
            if host == "localhost" || host.ends_with(".localhost") {
                Some(PRIVATE_MSG)
            } else {
                None
            }
        }
        Host::V4(ip) => private_v4(*ip).then_some(PRIVATE_MSG),
        Host::V6(ip) => private_v6(*ip).then_some(PRIVATE_MSG),
    }
}

fn ip_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => private_v4(ip),
        IpAddr::V6(ip) => private_v6(ip),
    }
}

fn private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 0
        || a == 10
        || a == 127
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 169 && b == 254)
        || (a == 100 && (64..=127).contains(&b))
}

fn private_v6(ip: Ipv6Addr) -> bool {
    let segments = ip.segments();
    if segments == [0, 0, 0, 0, 0, 0, 0, 0] || segments == [0, 0, 0, 0, 0, 0, 0, 1] {
        return true;
    }
    if segments[..5] == [0, 0, 0, 0, 0] && segments[5] == 0xffff {
        let hi = segments[6];
        let lo = segments[7];
        return private_v4(Ipv4Addr::new(
            (hi >> 8) as u8,
            hi as u8,
            (lo >> 8) as u8,
            lo as u8,
        ));
    }
    (segments[0] & 0xfe00) == 0xfc00 || (segments[0] & 0xffc0) == 0xfe80
}

fn parse_url(raw: &str) -> Result<ParsedUrl, &'static str> {
    let trimmed = raw.trim_matches(|ch: char| (ch as u32) <= 0x20);
    let no_tabs: String = trimmed
        .chars()
        .filter(|ch| !matches!(ch, '\t' | '\n' | '\r'))
        .collect();
    let Some(colon) = no_tabs.find(':') else {
        return Err(INVALID_URL);
    };
    let (scheme, after) = no_tabs.split_at(colon);
    if scheme.is_empty() {
        return Err(INVALID_URL);
    }
    let mut chars = scheme.chars();
    let Some(first) = chars.next() else {
        return Err(INVALID_URL);
    };
    if !first.is_ascii_alphabetic()
        || !chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
    {
        return Err(INVALID_URL);
    }
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(WRONG_SCHEME);
    }
    let after = &after[1..];
    let (before_query, query) = after.split_at(after.find(['?', '#']).unwrap_or(after.len()));
    let rest = format!("{}{query}", before_query.replace('\\', "/"));
    let rest = rest.trim_start_matches('/');
    if rest.is_empty() {
        return Err(INVALID_URL);
    }
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(authority_end);
    if authority.is_empty() {
        return Err(INVALID_URL);
    }
    let authority = match authority.rfind('@') {
        Some(at) => {
            let userinfo = &authority[..at];
            if !userinfo.is_empty() {
                let (user, password) = userinfo.split_once(':').unwrap_or((userinfo, ""));
                if !user.is_empty() || !password.is_empty() {
                    return Err(CREDENTIALS);
                }
            }
            &authority[at + 1..]
        }
        None => authority,
    };
    let (host_text, port) = if let Some(rest) = authority.strip_prefix('[') {
        let Some(end) = rest.find(']') else {
            return Err(INVALID_URL);
        };
        let inside = &rest[..end];
        let ip = Ipv6Addr::from_str(inside).map_err(|_| INVALID_URL)?;
        let after = &rest[end + 1..];
        let port = if after.is_empty() {
            None
        } else {
            let Some(value) = after.strip_prefix(':') else {
                return Err(INVALID_URL);
            };
            parse_port(value)?
        };
        (Host::V6(ip), port)
    } else {
        let (host_part, port) = match authority.rfind(':') {
            Some(at) => (&authority[..at], parse_port(&authority[at + 1..])?),
            None => (authority, None),
        };
        if host_part.is_empty() {
            return Err(INVALID_URL);
        }
        let host = match parse_ipv4(host_part)? {
            Some(ip) => Host::V4(ip),
            None => Host::Domain(host_part.to_ascii_lowercase()),
        };
        (host, port)
    };
    let tail = tail.split('#').next().unwrap_or("");
    let path = if tail.is_empty() {
        "/".to_owned()
    } else if tail.starts_with('?') {
        format!("/{}", tail.replace(' ', "%20"))
    } else {
        tail.replace(' ', "%20")
    };
    Ok(ParsedUrl {
        host: host_text,
        port,
        scheme,
        path,
    })
}

fn parse_port(value: &str) -> Result<Option<u16>, &'static str> {
    if value.is_empty() {
        return Ok(None);
    }
    if !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(INVALID_URL);
    }
    value.parse::<u16>().map(Some).map_err(|_| INVALID_URL)
}

/// WHATWG IPv4 parsing: decimal, octal (`0…`) and hex (`0x…`) parts, with a
/// single trailing number filling the remaining bytes (`2130706433` is
/// `127.0.0.1`). `Ok(None)` means the host is an ordinary name.
fn parse_ipv4(host: &str) -> Result<Option<Ipv4Addr>, &'static str> {
    let parts: Vec<&str> = host.split('.').collect();
    let last = *parts.last().unwrap_or(&"");
    let ends_in_number = !last.is_empty()
        && (last.bytes().all(|byte| byte.is_ascii_digit())
            || (last.len() > 2
                && (last.starts_with("0x") || last.starts_with("0X"))
                && last[2..].bytes().all(|byte| byte.is_ascii_hexdigit())));
    if !ends_in_number {
        return Ok(None);
    }
    let mut parsed: Vec<u64> = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        let is_last = index + 1 == parts.len();
        if part.is_empty() {
            if is_last {
                continue;
            }
            return Err(INVALID_URL);
        }
        let number = parse_ipv4_number(part).ok_or(INVALID_URL)?;
        if !is_last && number > 255 {
            return Err(INVALID_URL);
        }
        parsed.push(number);
    }
    if parsed.is_empty() || parsed.len() > 4 {
        return Err(INVALID_URL);
    }
    let last = *parsed.last().unwrap_or(&0);
    let limit = 256_u64.pow(5 - parsed.len() as u32);
    if last >= limit {
        return Err(INVALID_URL);
    }
    let mut value = last;
    for (index, number) in parsed[..parsed.len() - 1].iter().enumerate() {
        value += number << (8 * (3 - index));
    }
    Ok(Some(Ipv4Addr::from(value as u32)))
}

fn parse_ipv4_number(part: &str) -> Option<u64> {
    if let Some(hex) = part.strip_prefix("0x").or_else(|| part.strip_prefix("0X")) {
        if hex.is_empty() || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        return u64::from_str_radix(hex, 16).ok();
    }
    if part.len() > 1 && part.starts_with('0') {
        if !part.bytes().all(|byte| (b'0'..=b'7').contains(&byte)) {
            return None;
        }
        return u64::from_str_radix(&part[1..], 8).ok();
    }
    if !part.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    part.parse::<u64>().ok()
}

#[cfg(test)]
fn is_private_address(ip: &str) -> bool {
    match IpAddr::from_str(ip) {
        Ok(IpAddr::V4(ip)) => private_v4(ip),
        Ok(IpAddr::V6(ip)) => private_v6(ip),
        Err(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_addresses_match_node() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fd12::1",
            "fe80::1",
            "::ffff:10.0.0.1",
            "::ffff:7f00:1",
            "::ffff:a00:1",
            "not-an-ip",
        ] {
            assert!(is_private_address(ip), "{ip}");
        }
        for ip in [
            "172.32.0.1",
            "::ffff:5db8:d822",
            "2606:4700::1",
            "93.184.216.34",
        ] {
            assert!(!is_private_address(ip), "{ip}");
        }
    }

    #[test]
    fn refuses_schemes_credentials_and_local_names() {
        let problem = |raw: &str| url_problem(raw);
        assert!(problem("ftp://x.example.com/").is_some());
        assert!(problem("https://user:pw@x.example.com/").is_some());
        assert_eq!(
            problem("http://localhost:5678/hook"),
            Some(PRIVATE_MSG.to_owned())
        );
        assert_eq!(
            problem("http://n8n.localhost/hook"),
            Some(PRIVATE_MSG.to_owned())
        );
        assert_eq!(problem("http://127.0.0.1/"), Some(PRIVATE_MSG.to_owned()));
        assert_eq!(problem("http://[::1]/"), Some(PRIVATE_MSG.to_owned()));
        assert_eq!(
            problem("http://[::ffff:127.0.0.1]/"),
            Some(PRIVATE_MSG.to_owned())
        );
        assert_eq!(
            problem("http://[::ffff:7f00:1]/"),
            Some(PRIVATE_MSG.to_owned())
        );
        assert_eq!(problem("http://2130706433/"), Some(PRIVATE_MSG.to_owned()));
        assert_eq!(problem("nope"), Some(INVALID_URL.to_owned()));
        assert_eq!(problem("https://hooks.example.com/doop"), None);
        assert_eq!(url_problem_allowing("http://n8n:5678/webhook/doop"), None);
    }

    fn url_problem(raw: &str) -> Option<String> {
        url_problem_with(raw, false)
    }

    fn url_problem_allowing(raw: &str) -> Option<String> {
        url_problem_with(raw, true)
    }

    fn url_problem_with(raw: &str, allow_private: bool) -> Option<String> {
        if raw.len() > 2_000 {
            return Some(TOO_LONG.to_owned());
        }
        let parsed = match parse_url(raw) {
            Ok(parsed) => parsed,
            Err(problem) => return Some(problem.to_owned()),
        };
        if allow_private {
            return None;
        }
        host_problem(&parsed.host).map(str::to_owned)
    }
}
