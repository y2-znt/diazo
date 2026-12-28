//! Reads cookies the way better-call does, so that both servers see the same
//! session in the same header.

use std::borrow::Cow;

use axum::http::{HeaderValue, header::GetAll};
use base64::{
    Engine,
    alphabet::STANDARD,
    engine::{GeneralPurpose, GeneralPurposeConfig},
};
use hmac::{Hmac, KeyInit, Mac};
use percent_encoding::percent_decode_str;
use sha2::Sha256;

const RENDER_TOKENS: [&str; 2] = ["__Secure-doop_render_token", "doop_render_token"];

/// 32 bytes in base64.
const SIGNATURE_LENGTH: usize = 44;

/// `atob` ignores the bits left over in the last character.
const LENIENT: GeneralPurpose = GeneralPurpose::new(
    &STANDARD,
    GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
);

#[derive(Clone)]
pub struct Secret(Hmac<Sha256>);

impl Secret {
    pub fn new(secret: &str) -> Self {
        // HMAC takes a key of any length, so the error cannot happen.
        #[expect(clippy::expect_used)]
        Self(Hmac::new_from_slice(secret.as_bytes()).expect("any length is a key"))
    }

    fn signed(&self, value: &str, signature: &str) -> bool {
        LENIENT.decode(signature).is_ok_and(|signature| {
            self.0
                .clone()
                .chain_update(value)
                .verify_slice(&signature)
                .is_ok()
        })
    }
}

pub struct Cookies<'a>(Vec<(&'a str, &'a str)>);

impl<'a> Cookies<'a> {
    /// `None` when a header is not plain ASCII, which no cookie of ours is.
    pub fn read(headers: GetAll<'a, HeaderValue>) -> Option<Self> {
        let mut cookies = Vec::new();
        for header in headers {
            let pairs = header.to_str().ok()?.split(';');
            cookies.extend(
                pairs
                    .filter_map(|pair| pair.split_once('='))
                    .map(|(name, value)| (name.trim(), value.trim())),
            );
        }
        Some(Self(cookies))
    }

    pub fn names_render_token(&self) -> bool {
        self.0.iter().any(|(name, _)| RENDER_TOKENS.contains(name))
    }

    pub fn names_cookie_or_chunks(&self, cookie: &str) -> bool {
        self.0.iter().any(|(name, _)| {
            *name == cookie
                || name
                    .strip_prefix(cookie)
                    .is_some_and(|suffix| suffix.starts_with('.'))
        })
    }

    /// The value of a signed cookie, if this secret signed it.
    pub fn signed(&self, name: &str, secret: &Secret) -> Option<String> {
        let raw = self.0.iter().find(|(found, _)| *found == name)?.1;
        let cookie = decode(unquote(raw));
        let (value, signature) = cookie.rsplit_once('.')?;
        let whole = !value.is_empty() && signature.len() == SIGNATURE_LENGTH;
        (whole && secret.signed(value, signature)).then(|| value.to_owned())
    }
}

/// Drops the last character too, whatever it is, like `slice(1, -1)`.
fn unquote(value: &str) -> &str {
    let Some(rest) = value.strip_prefix('"') else {
        return value;
    };
    rest.get(..rest.len().saturating_sub(1)).unwrap_or_default()
}

/// `decodeURIComponent`, or the value as it is when that would throw.
fn decode(value: &str) -> Cow<'_, str> {
    let well_formed = value.split('%').skip(1).all(|after| {
        after
            .as_bytes()
            .get(..2)
            .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
    });
    if !well_formed {
        return value.into();
    }
    percent_decode_str(value)
        .decode_utf8()
        .unwrap_or_else(|_| value.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Signed by better-call 1's `signCookieValue('token', 'secret')`.
    const SIGNED: &str = "token.6UERDj0r%2FoJiHw4%2BFDRzDXMF0QbF9oyHFl0LJ6RhGko%3D";

    fn read(header: &str, name: &str) -> Option<String> {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("cookie", HeaderValue::from_str(header).ok()?);
        Cookies::read(headers.get_all("cookie"))?.signed(name, &Secret::new("secret"))
    }

    #[test]
    fn a_signed_value_is_read_back() {
        for header in [
            format!("s={SIGNED}"),
            format!("a=1; s={SIGNED}; b=2"),
            format!("alone;s = {SIGNED} "),
            format!("s=\"{SIGNED}\""),
            format!("s={SIGNED}; s=other"),
            format!("s={}", decode(SIGNED)),
        ] {
            assert_eq!(read(&header, "s").as_deref(), Some("token"), "{header}");
        }
    }

    #[test]
    fn anything_else_is_no_session() {
        let signature = SIGNED.trim_start_matches("token");
        for header in [
            String::new(),
            "s=".into(),
            "s".into(),
            "s=\"".into(),
            "s=token".into(),
            "s=token.".into(),
            format!("s={signature}"),
            format!("s=other{signature}"),
            format!("s={SIGNED}x"),
            format!("s=%zz{SIGNED}"),
            format!("s=other; s={SIGNED}"),
            format!("S={SIGNED}"),
        ] {
            assert_eq!(read(&header, "s"), None, "{header}");
        }
    }

    #[test]
    fn a_malformed_escape_leaves_the_value_as_it_is() {
        for (value, decoded) in [
            ("a%20b", "a b"),
            ("a%2", "a%2"),
            ("a%zz%20", "a%zz%20"),
            ("%ff", "%ff"),
            ("%C3%A9", "é"),
        ] {
            assert_eq!(decode(value), decoded);
        }
    }
}
