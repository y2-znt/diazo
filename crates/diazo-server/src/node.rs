//! What Rust asks Node for itself, under `/internal/canvases/`, and the file
//! that says whether it still holds: Node moves the number of a canvas on
//! there at every change (`server/canvasVersions.ts`).

use std::{
    error::Error,
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::Duration,
};

use axum::{
    body::Body,
    http::{HeaderName, HeaderValue, Request},
    response::Response,
};
use hyper::body::Incoming;
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioTimer},
};
use percent_encoding::{NON_ALPHANUMERIC, PercentEncode, utf8_percent_encode};

type Failure = Box<dyn Error + Send + Sync>;

pub(crate) const SECRET: HeaderName = HeaderName::from_static("x-diazo-secret");
pub(crate) const VERSION: HeaderName = HeaderName::from_static("x-canvas-version");

/// The file, as `server/canvasVersions.ts` writes it.
const MAGIC: &[u8] = b"DIAZOCV1";
const SECRET_LENGTH: usize = 64;
const NUMBERS_AT: u64 = 128;
const NUMBERS: u32 = 65_536;

/// Node closes a connection unused for 5 s, so it is given up first.
const IDLE_TIMEOUT: Duration = Duration::from_secs(3);

pub struct Node {
    origin: String,
    versions: PathBuf,
    client: Client<HttpConnector, Body>,
}

impl Node {
    /// `versions` is the file both servers were given as `CANVAS_VERSIONS_FILE`.
    pub fn new(origin: &str, versions: PathBuf) -> Self {
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            versions,
            client: Client::builder(TokioExecutor::new())
                .pool_timer(TokioTimer::new())
                .pool_idle_timeout(IDLE_TIMEOUT)
                .build(connector),
        }
    }

    /// What Node says at `path`, and the version of the canvas it says it at.
    pub(crate) async fn ask(&self, path: &str) -> Result<(Response<Incoming>, u64), Failure> {
        let request = Request::get(format!("{}/internal/canvases/{path}", self.origin))
            .header(SECRET, secret_in(&self.versions)?)
            .body(Body::empty())?;
        let response = self.client.request(request).await?;
        let status = response.status();
        // Without a version it is not the route that answered.
        let version = response.headers().get(VERSION);
        let Some(version) = version.filter(|_| status.as_u16() < 500) else {
            return Err(format!("node answered {status}").into());
        };
        let version = version.to_str()?.parse()?;
        Ok((response, version))
    }

    /// The number the canvas has now. The file is opened each time: one deleted
    /// and made anew would otherwise be read in its old state for ever.
    pub(crate) fn version_of(&self, canvas: &str) -> io::Result<u64> {
        let mut number = [0; 8];
        let at = NUMBERS_AT + 8 * u64::from(number_of(canvas));
        read_at(&self.versions, at, &mut number)?;
        Ok(u64::from_le_bytes(number))
    }
}

pub(crate) fn encoded(name: &str) -> PercentEncode<'_> {
    utf8_percent_encode(name, NON_ALPHANUMERIC)
}

fn read_at(file: &Path, at: u64, bytes: &mut [u8]) -> io::Result<()> {
    let mut file = File::open(file)?;
    file.seek(SeekFrom::Start(at))?;
    file.read_exact(bytes)
}

/// Node takes a new secret each time it starts.
pub(crate) fn secret_in(file: &Path) -> Result<HeaderValue, Failure> {
    let mut head = [0; MAGIC.len() + SECRET_LENGTH];
    read_at(file, 0, &mut head)?;
    let secret = head
        .strip_prefix(MAGIC)
        .ok_or("not a file of canvas versions")?;
    let mut secret = HeaderValue::from_bytes(secret)?;
    secret.set_sensitive(true);
    Ok(secret)
}

/// FNV-1a, folded to the count of numbers, as `numberOf` does on Node.
fn number_of(canvas: &str) -> u32 {
    let hash = canvas.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    });
    ((hash >> 16) ^ hash) & (NUMBERS - 1)
}

#[cfg(test)]
pub(crate) mod tests {
    use std::{env, fs, process};

    use super::*;

    #[test]
    fn numbers_match_those_of_node() {
        // From `numberOf`, which tests/canvasVersions.test.ts holds to these.
        for (canvas, number) in [("", 7_385), ("9QOq59bIOD", 51_932), ("été-✓", 948)] {
            assert_eq!(number_of(canvas), number, "{canvas}");
        }
    }

    /// A file Node could have written, with every number at 0.
    pub(crate) fn versions(name: &str) -> io::Result<PathBuf> {
        let file = env::temp_dir().join(format!("diazo-canvases-{name}-{}", process::id()));
        let head = [MAGIC, &[b'a'; SECRET_LENGTH]].concat();
        let mut whole = vec![0; NUMBERS_AT as usize + 8 * NUMBERS as usize];
        whole[..head.len()].copy_from_slice(&head);
        fs::write(&file, whole)?;
        Ok(file)
    }
}
