//! JSON as Express sends it with `res.json` behind `compression()`: the same
//! bytes, the same tag, packed for those who take it.

use std::{
    error::Error,
    io::{self, Write},
};

use axum::{
    body::{Body, Bytes, to_bytes},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_TYPE, ETAG, VARY},
    },
    response::{IntoResponse, Response},
};
use flate2::{Compression, write::GzEncoder};
use serde::Serialize;
use tokio::sync::OnceCell;

use crate::fresh::{express_etag, is_fresh};

type Failure = Box<dyn Error + Send + Sync>;

/// Like the `compression` package on Node.
const SMALLEST_PACKED: usize = 1024;

pub struct Json {
    text: Bytes,
    etag: HeaderValue,
    /// Made for the first who takes it, then sent to the others.
    packed: OnceCell<Bytes>,
}

impl Json {
    pub async fn of(value: &impl Serialize) -> Result<Self, Failure> {
        let written = axum::Json(value).into_response();
        if written.status() != StatusCode::OK {
            return Err("cannot be written as JSON".into());
        }
        let text = to_bytes(written.into_body(), usize::MAX).await?;
        let etag = express_etag(&text).try_into()?;
        Ok(Self::new(text, etag))
    }

    pub fn new(text: Bytes, etag: HeaderValue) -> Self {
        Self {
            text,
            etag,
            packed: OnceCell::new(),
        }
    }

    /// Bytes already written as `JSON.stringify` writes them.
    pub fn from_text(text: String) -> Result<Self, Failure> {
        let bytes = Bytes::from(text);
        let etag = express_etag(&bytes).try_into()?;
        Ok(Self::new(bytes, etag))
    }

    /// Bytes of text, before it is packed.
    pub fn unpacked(&self) -> usize {
        self.text.len()
    }

    /// The memory it takes.
    pub fn size(&self) -> usize {
        self.text.len() + self.packed.get().map_or(0, Bytes::len)
    }

    pub async fn answer(&self, request: &HeaderMap) -> Response {
        self.answer_status(request, StatusCode::OK).await
    }

    /// `res.status(status).json(value)` for a GET or HEAD: a 2xx answer the
    /// caller already has is 304, as Express sends it.
    pub async fn answer_status(&self, request: &HeaderMap, status: StatusCode) -> Response {
        let etag = (ETAG, self.etag.clone());
        if status.is_success()
            && self
                .etag
                .to_str()
                .is_ok_and(|tag| is_fresh(request, tag, None))
        {
            return (StatusCode::NOT_MODIFIED, [etag]).into_response();
        }
        self.whole(request, status).await
    }

    /// The same for a request that changes something: Express answers those
    /// 304 to none, whatever tag the caller sends.
    pub async fn changed_status(&self, request: &HeaderMap, status: StatusCode) -> Response {
        self.whole(request, status).await
    }

    async fn whole(&self, request: &HeaderMap, status: StatusCode) -> Response {
        let mut response = ([(ETAG, self.etag.clone())], Body::empty()).into_response();
        *response.status_mut() = status;
        let headers = response.headers_mut();
        let json = HeaderValue::from_static("application/json; charset=utf-8");
        headers.insert(CONTENT_TYPE, json);
        headers.insert(VARY, HeaderValue::from_static("Accept-Encoding"));
        let packed = if self.text.len() >= SMALLEST_PACKED && takes_gzip(request) {
            self.gzip().await
        } else {
            None
        };
        if packed.is_some() {
            headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        *response.body_mut() = packed.unwrap_or_else(|| self.text.clone()).into();
        response
    }

    async fn gzip(&self) -> Option<Bytes> {
        let pack = async || {
            let text = self.text.clone();
            tokio::task::spawn_blocking(move || gzip(&text)).await?
        };
        match self.packed.get_or_try_init(pack).await {
            Ok(packed) => Some(packed.clone()),
            Err(error) => {
                eprintln!("sent as it is, gzip failed: {error}");
                None
            }
        }
    }
}

pub(crate) fn gzip(text: &[u8]) -> io::Result<Bytes> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(text)?;
    encoder.finish().map(Bytes::from)
}

/// Whether the caller takes gzip, and does not like it less than plain.
pub(crate) fn takes_gzip(request: &HeaderMap) -> bool {
    let (mut gzip, mut any, mut plain) = (None, None, 0.0);
    let values = request.get_all(ACCEPT_ENCODING).iter();
    for part in values
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
    {
        let (name, parameters) = part.split_once(';').unwrap_or((part, ""));
        let weight = parameters
            .split(';')
            .find_map(|parameter| parameter.trim().strip_prefix("q="))
            .map_or(1.0, |weight| weight.trim().parse().unwrap_or(0.0));
        match name.trim().to_ascii_lowercase().as_str() {
            "gzip" => gzip = Some(weight),
            "*" => any = Some(weight),
            "identity" => plain = weight,
            _ => {}
        }
    }
    let gzip: f32 = gzip.or(any).unwrap_or(0.0);
    gzip > 0.0 && gzip >= plain
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asks(values: &[&'static str]) -> bool {
        let mut request = HeaderMap::new();
        for value in values {
            request.append(ACCEPT_ENCODING, HeaderValue::from_static(value));
        }
        takes_gzip(&request)
    }

    #[test]
    fn gzip_goes_to_those_who_take_it() {
        assert!(asks(&["gzip"]));
        assert!(asks(&["gzip, deflate, br"]));
        assert!(asks(&["br", "GZIP ; q=0.5"]));
        assert!(asks(&["*"]));
        assert!(asks(&["identity;q=0.5, gzip"]));
    }

    #[test]
    fn the_others_get_it_plain() {
        assert!(!asks(&[]));
        assert!(!asks(&["identity"]));
        assert!(!asks(&["gzip;q=0"]));
        assert!(!asks(&["*, gzip;q=0"]));
        assert!(!asks(&["identity, gzip;q=0.5"]));
        assert!(!asks(&["gzip;q=nonsense"]));
    }
}
