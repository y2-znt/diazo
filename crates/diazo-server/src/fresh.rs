//! The tag of an answer, and whether the browser's copy is still good. Both like
//! Express (its `fresh` package), so a copy cached from one server revalidates
//! on the other.

use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{
    HeaderMap, HeaderName,
    header::{CACHE_CONTROL, IF_MODIFIED_SINCE, IF_NONE_MATCH},
};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use sha1::{Digest, Sha1};

/// The tag Express gives a body.
pub(crate) fn express_etag(body: &[u8]) -> String {
    let hash = STANDARD_NO_PAD.encode(Sha1::digest(body));
    format!(r#"W/"{:x}-{hash}""#, body.len())
}

/// True when a GET or HEAD may be answered 304.
pub fn is_fresh(request: &HeaderMap, etag: &str, modified: Option<SystemTime>) -> bool {
    let none_match = joined(request, &IF_NONE_MATCH);
    let since = joined(request, &IF_MODIFIED_SINCE);
    if none_match.is_empty() && since.is_empty() {
        return false;
    }
    // A forced reload.
    if joined(request, &CACHE_CONTROL)
        .split(',')
        .any(|directive| directive.trim() == "no-cache")
    {
        return false;
    }
    let same_tag = none_match.is_empty()
        || none_match == "*"
        || none_match
            .split(',')
            .any(|tag| opaque(tag.trim()) == opaque(etag));
    let unmodified = since.is_empty()
        || modified
            .zip(httpdate::parse_http_date(&since).ok())
            .is_some_and(|(modified, since)| seconds(modified) <= seconds(since));
    same_tag && unmodified
}

/// Node joins a repeated `If-None-Match` the same way. Bytes that are not text
/// stay, as characters no tag or date contains.
fn joined(headers: &HeaderMap, name: &HeaderName) -> String {
    headers
        .get_all(name)
        .iter()
        .map(|value| String::from_utf8_lossy(value.as_bytes()))
        .collect::<Vec<_>>()
        .join(", ")
}

/// The tag without its weak mark: a 304 only needs a weak match.
fn opaque(tag: &str) -> &str {
    tag.strip_prefix("W/").unwrap_or(tag)
}

/// HTTP dates have no fraction, file times do.
fn seconds(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    const TAG: &str = r#"W/"5-abc""#;
    /// `DATE`, and a fraction of a second later.
    const MODIFIED: Duration = Duration::from_millis(784_111_777_900);
    const DATE: &str = "Sun, 06 Nov 1994 08:49:37 GMT";
    const EARLIER: &str = "Sun, 06 Nov 1994 08:49:36 GMT";

    fn fresh(headers: &[(HeaderName, &'static str)]) -> bool {
        let mut request = HeaderMap::new();
        for (name, value) in headers {
            request.append(name, axum::http::HeaderValue::from_static(value));
        }
        is_fresh(&request, TAG, Some(UNIX_EPOCH + MODIFIED))
    }

    #[test]
    fn a_plain_request_gets_the_whole_answer() {
        assert!(!fresh(&[]));
        assert!(!fresh(&[(IF_NONE_MATCH, "")]));
    }

    #[test]
    fn a_matching_tag_is_enough() {
        for tags in [TAG, r#""5-abc""#, "*", r#""other", W/"5-abc""#] {
            assert!(fresh(&[(IF_NONE_MATCH, tags)]), "{tags}");
        }
        assert!(fresh(&[
            (IF_NONE_MATCH, r#""other""#),
            (IF_NONE_MATCH, TAG)
        ]));
        for tags in [r#""other""#, "5-abc", r#""5-ab""#] {
            assert!(!fresh(&[(IF_NONE_MATCH, tags)]), "{tags}");
        }
    }

    #[test]
    fn a_date_counts_to_the_second() {
        assert!(fresh(&[(IF_MODIFIED_SINCE, DATE)]));
        assert!(!fresh(&[(IF_MODIFIED_SINCE, EARLIER)]));
        assert!(!fresh(&[(IF_MODIFIED_SINCE, "yesterday")]));
    }

    #[test]
    fn both_conditions_must_hold() {
        assert!(!fresh(&[
            (IF_NONE_MATCH, TAG),
            (IF_MODIFIED_SINCE, EARLIER)
        ]));
        assert!(!fresh(&[
            (IF_NONE_MATCH, r#""other""#),
            (IF_MODIFIED_SINCE, DATE)
        ]));
    }

    #[test]
    fn a_date_proves_nothing_without_one_to_compare() {
        let mut request = HeaderMap::new();
        request.insert(
            IF_MODIFIED_SINCE,
            axum::http::HeaderValue::from_static(DATE),
        );
        assert!(!is_fresh(&request, TAG, None));
    }

    #[test]
    fn an_unreadable_tag_matches_nothing() {
        let mut request = HeaderMap::new();
        let tag = axum::http::HeaderValue::from_bytes(b"\"\xe9\"").expect("a valid header");
        request.insert(IF_NONE_MATCH, tag);
        request.insert(
            IF_MODIFIED_SINCE,
            axum::http::HeaderValue::from_static(DATE),
        );
        assert!(!is_fresh(&request, TAG, Some(UNIX_EPOCH + MODIFIED)));
    }

    #[test]
    fn a_forced_reload_gets_the_whole_answer() {
        assert!(!fresh(&[(IF_NONE_MATCH, TAG), (CACHE_CONTROL, "no-cache")]));
        assert!(!fresh(&[
            (IF_NONE_MATCH, TAG),
            (CACHE_CONTROL, "max-age=0, no-cache")
        ]));
        assert!(fresh(&[(IF_NONE_MATCH, TAG), (CACHE_CONTROL, "max-age=0")]));
    }
}
