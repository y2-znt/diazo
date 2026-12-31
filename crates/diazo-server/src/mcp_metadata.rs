use axum::{
    body::Body,
    http::{
        HeaderMap, HeaderValue, Method, StatusCode, Uri,
        header::{
            ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
            ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_MAX_AGE, CONTENT_LENGTH, CONTENT_TYPE,
            ETAG, HOST,
        },
        uri::Authority,
    },
    response::{IntoResponse, Response},
};
use serde::Serialize;

use crate::fresh::{express_etag, is_fresh};

const SCOPES: [&str; 4] = ["openid", "profile", "email", "offline_access"];

pub struct McpMetadata {
    issuer: String,
}

#[derive(Serialize)]
struct ProtectedResource<'a> {
    resource: String,
    authorization_servers: [&'a str; 1],
    jwks_uri: String,
    scopes_supported: [&'static str; 4],
    bearer_methods_supported: [&'static str; 1],
    resource_signing_alg_values_supported: [&'static str; 1],
}

#[derive(Serialize)]
struct AuthorizationServer<'a> {
    issuer: &'a str,
    authorization_endpoint: String,
    token_endpoint: String,
    userinfo_endpoint: String,
    jwks_uri: String,
    registration_endpoint: String,
    scopes_supported: [&'static str; 4],
    response_types_supported: [&'static str; 1],
    response_modes_supported: [&'static str; 1],
    grant_types_supported: [&'static str; 2],
    acr_values_supported: [&'static str; 2],
    subject_types_supported: [&'static str; 1],
    id_token_signing_alg_values_supported: [&'static str; 1],
    token_endpoint_auth_methods_supported: [&'static str; 3],
    code_challenge_methods_supported: [&'static str; 1],
    claims_supported: [&'static str; 10],
}

impl McpMetadata {
    pub fn new(issuer: &str) -> Option<Self> {
        let uri: Uri = issuer.parse().ok()?;
        if !matches!(uri.scheme_str(), Some("http" | "https"))
            || !matches!(uri.path(), "/" | "")
            || uri.query().is_some()
            || uri.authority()?.as_str().contains('@')
        {
            return None;
        }
        Some(Self {
            issuer: issuer.trim_end_matches('/').to_owned(),
        })
    }

    pub(crate) fn answer(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Option<Response> {
        if !matches!(*method, Method::GET | Method::HEAD) {
            return None;
        }
        let (body, issuer_document) = match uri.path() {
            "/.well-known/oauth-protected-resource"
            | "/.well-known/oauth-protected-resource/mcp" => {
                (self.protected_resource(headers)?, false)
            }
            "/.well-known/oauth-authorization-server" | "/.well-known/openid-configuration" => {
                (self.authorization_server()?, true)
            }
            _ => return None,
        };
        let mut response = document(method, headers, body);
        if issuer_document {
            response.headers_mut().extend([
                (ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*")),
                (
                    ACCESS_CONTROL_ALLOW_METHODS,
                    HeaderValue::from_static("POST, OPTIONS"),
                ),
                (
                    ACCESS_CONTROL_ALLOW_HEADERS,
                    HeaderValue::from_static("Content-Type, Authorization"),
                ),
                (ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400")),
            ]);
        }
        Some(response)
    }

    fn protected_resource(&self, headers: &HeaderMap) -> Option<String> {
        let host = headers.get(HOST)?.to_str().ok()?;
        if host.contains('@') || host.parse::<Authority>().is_err() {
            return None;
        }
        let scheme = match headers.get("x-forwarded-proto") {
            Some(value) => value.to_str().ok()?.split(',').next()?.trim(),
            None => "http",
        };
        if !matches!(scheme, "http" | "https") {
            return None;
        }
        serde_json::to_string(&ProtectedResource {
            resource: format!("{scheme}://{host}/mcp"),
            authorization_servers: [&self.issuer],
            jwks_uri: format!("{}/api/auth/mcp/jwks", self.issuer),
            scopes_supported: SCOPES,
            bearer_methods_supported: ["header"],
            resource_signing_alg_values_supported: ["RS256"],
        })
        .ok()
    }

    fn authorization_server(&self) -> Option<String> {
        let endpoint = |path| format!("{}/api/auth/mcp/{path}", self.issuer);
        serde_json::to_string(&AuthorizationServer {
            issuer: &self.issuer,
            authorization_endpoint: endpoint("authorize"),
            token_endpoint: endpoint("token"),
            userinfo_endpoint: endpoint("userinfo"),
            jwks_uri: endpoint("jwks"),
            registration_endpoint: endpoint("register"),
            scopes_supported: SCOPES,
            response_types_supported: ["code"],
            response_modes_supported: ["query"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            acr_values_supported: [
                "urn:mace:incommon:iap:silver",
                "urn:mace:incommon:iap:bronze",
            ],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            token_endpoint_auth_methods_supported: [
                "client_secret_basic",
                "client_secret_post",
                "none",
            ],
            code_challenge_methods_supported: ["S256"],
            claims_supported: [
                "sub",
                "iss",
                "aud",
                "exp",
                "nbf",
                "iat",
                "jti",
                "email",
                "email_verified",
                "name",
            ],
        })
        .ok()
    }
}

fn document(method: &Method, headers: &HeaderMap, body: String) -> Response {
    let tag = express_etag(body.as_bytes());
    if is_fresh(headers, &tag, None) {
        return (StatusCode::NOT_MODIFIED, [(ETAG, tag)]).into_response();
    }
    let length = body.len().to_string();
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(body)
    };
    (
        [
            (ETAG, tag),
            (CONTENT_LENGTH, length),
            (CONTENT_TYPE, "application/json; charset=utf-8".into()),
        ],
        body,
    )
        .into_response()
}
