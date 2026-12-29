//! Path matching as Express 4 does it by default: literal parts ignore case,
//! one trailing slash is allowed, and a `:param` is decoded as
//! `decodeURIComponent` decodes it. A malformed escape is left to Node, which
//! answers 400 without writing anything.

use axum::http::Uri;

/// The path's segments without the optional single trailing slash. Empty
/// segments refuse the path, since no Express route with `:param` matches one.
pub(crate) fn segments(uri: &Uri) -> Option<Vec<&str>> {
    let path = uri.path().strip_prefix('/')?;
    let path = path.strip_suffix('/').unwrap_or(path);
    if path.is_empty() {
        return None;
    }
    let parts: Vec<&str> = path.split('/').collect();
    (!parts.iter().any(|part| part.is_empty())).then_some(parts)
}

/// A literal part of a route, matched whatever its case.
pub(crate) fn literal(part: &str, wanted: &str) -> bool {
    part.eq_ignore_ascii_case(wanted)
}

/// A `:param` as Express hands it to the route: decoded once, valid UTF-8.
/// A NUL byte is left to Node as well; Postgres refuses it in a text value
/// while Node simply finds no row.
pub(crate) fn param(part: &str) -> Option<String> {
    let bytes = part.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let high = hex(*bytes.get(at + 1)?)?;
            let low = hex(*bytes.get(at + 2)?)?;
            out.push((high << 4) | low);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    let decoded = String::from_utf8(out).ok()?;
    (!decoded.contains('\0')).then_some(decoded)
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uri(path: &'static str) -> Uri {
        Uri::from_static(path)
    }

    #[test]
    fn matches_the_ways_express_does() {
        for (path, wanted) in [
            ("/api/frames/a", vec!["api", "frames", "a"]),
            ("/api/frames/a/", vec!["api", "frames", "a"]),
            ("/API/Frames/a?x=1", vec!["API", "Frames", "a"]),
            ("/api/", vec!["api"]),
            ("/api/frames/", vec!["api", "frames"]),
        ] {
            assert_eq!(segments(&uri(path)), Some(wanted), "{path}");
        }
        for path in ["/", "/api/frames/a//", "/api//frames/a"] {
            assert_eq!(segments(&uri(path)), None, "{path}");
        }
    }

    #[test]
    fn decodes_a_param_like_decode_uri_component() {
        assert_eq!(param("r-21").as_deref(), Some("r-21"));
        assert_eq!(param("%72-21").as_deref(), Some("r-21"));
        assert_eq!(param("a%2Fb").as_deref(), Some("a/b"));
        assert_eq!(param("caf%C3%A9").as_deref(), Some("café"));
        assert_eq!(param("a+b").as_deref(), Some("a+b"));
        assert_eq!(param("%"), None);
        assert_eq!(param("%ZZ"), None);
        assert_eq!(param("%C3"), None);
        assert_eq!(param("a%00b"), None);
    }
}
