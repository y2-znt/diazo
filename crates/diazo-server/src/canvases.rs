//! Canvases read from Node and kept, so that Node writes and packs each one
//! once per change instead of once per visit. Node moves a number on in a
//! shared file at every change (`server/canvasVersions.ts`); a kept canvas is
//! only sent while its number is still the one in the file.
//!
//! What a person may do on a canvas comes from Node too, and is kept the same
//! way: their rights move that number on like any other change.

use std::{
    collections::HashMap,
    error::Error,
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    mem,
    ops::Deref,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    body::{Body, Bytes, to_bytes},
    http::{
        HeaderMap, HeaderName, HeaderValue, Request, StatusCode,
        header::{ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_TYPE, ETAG, VARY},
    },
    response::{IntoResponse, Response},
};
use flate2::{Compression, write::GzEncoder};
use hyper::body::Incoming;
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioTimer},
};
use percent_encoding::{NON_ALPHANUMERIC, PercentEncode, utf8_percent_encode};
use tokio::sync::{Mutex as Turn, OnceCell};

use crate::fresh::is_fresh;

type Failure = Box<dyn Error + Send + Sync>;

pub(crate) const SECRET: HeaderName = HeaderName::from_static("x-diazo-secret");
const VERSION: HeaderName = HeaderName::from_static("x-canvas-version");
const ROLE: HeaderName = HeaderName::from_static("x-canvas-role");

/// The file, as `server/canvasVersions.ts` writes it.
const MAGIC: &[u8] = b"DIAZOCV1";
const SECRET_LENGTH: usize = 64;
const NUMBERS_AT: u64 = 128;
const NUMBERS: u32 = 65_536;

/// Waiting for another request's copy included. Past it the caller asks Node.
const TIMEOUT: Duration = Duration::from_secs(10);

/// Node closes a connection unused for 5 s, so it is given up first.
const IDLE_TIMEOUT: Duration = Duration::from_secs(3);

const LARGEST_CANVAS: usize = 256 * 1024 * 1024;

/// Like the `compression` package on Node.
const SMALLEST_PACKED: usize = 1024;

/// About 2 MB. Past it they are all asked again.
const MOST_RIGHTS: usize = 10_000;

/// `shared/canvasRole.ts`
const ROLES: [&str; 3] = ["view", "comment", "edit"];

#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    canvas: String,
    role: &'static str,
    page: Option<String>,
}

/// What someone may do on a canvas, since that version of it at the latest.
#[derive(Clone)]
struct Right {
    role: &'static str,
    version: u64,
}

/// A canvas as Node sent it.
struct Copy {
    json: Bytes,
    etag: HeaderValue,
    version: u64,
    /// Before Node was asked: the copy holds every change made until then.
    asked: Instant,
    packed: OnceCell<Bytes>,
}

#[derive(Default)]
struct Place {
    copy: Mutex<Option<Arc<Copy>>>,
    /// Held while asking Node, so that many visitors cost it one answer.
    turn: Turn<()>,
    last_used: AtomicU64,
}

pub struct Canvases {
    node: String,
    versions: PathBuf,
    client: Client<HttpConnector, Body>,
    places: Mutex<HashMap<Key, Arc<Place>>>,
    /// By canvas and user. Only of those who may open it.
    rights: Mutex<HashMap<(String, String), Right>>,
    /// Bytes to keep. A canvas larger than a quarter of it would push out too
    /// many others: it stays only for those already waiting for it.
    budget: usize,
    clock: AtomicU64,
}

impl Canvases {
    /// `node` is the origin of the Node server, and `versions` the file both
    /// were given as `CANVAS_VERSIONS_FILE`.
    pub fn new(node: &str, versions: PathBuf, budget: usize) -> Self {
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        Self {
            node: node.trim_end_matches('/').to_owned(),
            versions,
            client: Client::builder(TokioExecutor::new())
                .pool_timer(TokioTimer::new())
                .pool_idle_timeout(IDLE_TIMEOUT)
                .build(connector),
            places: Mutex::default(),
            rights: Mutex::default(),
            budget,
            clock: AtomicU64::new(0),
        }
    }

    /// The answer to `GET /api/canvases/<canvas>?pageId=<page>` for this user,
    /// or `None` when Node has to give it, every refusal included.
    pub async fn open(
        &self,
        request: &HeaderMap,
        canvas: &str,
        user: &str,
        page: Option<&str>,
    ) -> Option<Response> {
        match tokio::time::timeout(TIMEOUT, self.copy_for(canvas, user, page)).await {
            Ok(Ok(copy)) => Some(answer(request, &*copy?).await),
            Ok(Err(error)) => {
                eprintln!("canvas left to node: {error}");
                None
            }
            Err(_) => {
                eprintln!("canvas left to node: no copy in time");
                None
            }
        }
    }

    async fn copy_for(
        &self,
        canvas: &str,
        user: &str,
        page: Option<&str>,
    ) -> Result<Option<Arc<Copy>>, Failure> {
        let Some(role) = self.role(canvas, user).await? else {
            return Ok(None);
        };
        let key = Key {
            canvas: canvas.to_owned(),
            role,
            page: page.map(str::to_owned),
        };
        self.latest(&key).await
    }

    /// What this user may do on the canvas now, or `None` when they may not
    /// open it or it does not exist.
    async fn role(&self, canvas: &str, user: &str) -> Result<Option<&'static str>, Failure> {
        let name = (canvas.to_owned(), user.to_owned());
        let kept = lock(&self.rights).get(&name).cloned();
        if let Some(Right { role, version }) = kept
            && version == version_in(&self.versions, canvas)?
        {
            return Ok(Some(role));
        }
        let path = format!("{}/role?user={}", encoded(canvas), encoded(user));
        let (response, version) = self.ask_node(&path).await?;
        let given = response.headers().get(ROLE);
        let role = given.and_then(|given| ROLES.into_iter().find(|role| given == role));
        let mut rights = lock(&self.rights);
        if rights.len() >= MOST_RIGHTS {
            rights.clear();
        }
        match role {
            Some(role) => rights.insert(name, Right { role, version }),
            None => rights.remove(&name),
        };
        Ok(role)
    }

    /// A copy that holds every change made before this call, or `None` when Node
    /// refuses it: no such page, or no such canvas any more.
    async fn latest(&self, key: &Key) -> Result<Option<Arc<Copy>>, Failure> {
        let arrived = Instant::now();
        let place = self.visit(key);
        if let Some(copy) = place.kept()
            && copy.version == version_in(&self.versions, &key.canvas)?
        {
            return Ok(Some(copy));
        }
        let _turn = place.turn.lock().await;
        // On a canvas that never stops changing no copy stays the latest, but
        // one asked for since we arrived is as good as our own.
        if let Some(copy) = place.kept()
            && (copy.asked >= arrived || copy.version == version_in(&self.versions, &key.canvas)?)
        {
            return Ok(Some(copy));
        }
        let copy = self.read(key).await?.map(Arc::new);
        lock(&place.copy).clone_from(&copy);
        self.make_room();
        Ok(copy)
    }

    fn stays(&self, copy: &Copy) -> bool {
        copy.json.len() <= self.budget / 4
    }

    fn visit<'a>(&'a self, key: &'a Key) -> Visit<'a> {
        let place = Arc::clone(lock(&self.places).entry(key.clone()).or_default());
        let now = self.clock.fetch_add(1, Ordering::Relaxed);
        place.last_used.store(now, Ordering::Relaxed);
        Visit {
            canvases: self,
            key,
            place,
        }
    }

    async fn read(&self, key: &Key) -> Result<Option<Copy>, Failure> {
        let asked = Instant::now();
        let mut path = format!("{}?role={}", encoded(&key.canvas), key.role);
        if let Some(page) = &key.page {
            path.push_str("&pageId=");
            path.extend(encoded(page));
        }
        let (response, version) = self.ask_node(&path).await?;
        if response.status() != StatusCode::OK {
            return Ok(None);
        }
        let etag = response.headers().get(ETAG).ok_or("no etag")?.clone();
        let json = to_bytes(Body::new(response.into_body()), LARGEST_CANVAS).await?;
        Ok(Some(Copy {
            json,
            etag,
            version,
            asked,
            packed: OnceCell::new(),
        }))
    }

    /// What Node says under `/internal/canvases/`, and the version it says it at.
    async fn ask_node(&self, path: &str) -> Result<(Response<Incoming>, u64), Failure> {
        let request = Request::get(format!("{}/internal/canvases/{path}", self.node))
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

    /// Over budget, the copies unused for longest go, down to three quarters:
    /// not at every new one.
    fn make_room(&self) {
        let mut places = lock(&self.places);
        let mut total: usize = places
            .iter()
            .map(|(key, place)| self.size(key, place))
            .sum();
        if total <= self.budget {
            return;
        }
        let mut oldest: Vec<(u64, Key)> = places
            .iter()
            .map(|(key, place)| (place.last_used.load(Ordering::Relaxed), key.clone()))
            .collect();
        oldest.sort_unstable_by_key(|(last_used, _)| *last_used);
        for (_, key) in oldest {
            if total <= self.budget / 4 * 3 {
                break;
            }
            total -= places
                .remove(&key)
                .map_or(0, |place| self.size(&key, &place));
        }
    }

    /// The memory a place takes for long, its name included.
    fn size(&self, key: &Key, place: &Place) -> usize {
        let name = key.canvas.len() + key.page.as_ref().map_or(0, String::len);
        let copy = place.kept().filter(|copy| self.stays(copy));
        let copy = copy.map_or(0, |copy| {
            size_of::<Copy>() + copy.json.len() + copy.packed.get().map_or(0, Bytes::len)
        });
        size_of::<Key>() + size_of::<Place>() + name + copy
    }
}

/// A request at a place. The last one to leave takes it away when it holds
/// nothing that stays: after a refusal, a failure, a very large canvas, or
/// because the browser left.
struct Visit<'a> {
    canvases: &'a Canvases,
    key: &'a Key,
    place: Arc<Place>,
}

impl Deref for Visit<'_> {
    type Target = Place;

    fn deref(&self) -> &Place {
        &self.place
    }
}

impl Drop for Visit<'_> {
    fn drop(&mut self) {
        // Every visit begins and ends under this lock, so the count holds: the
        // map and this one.
        let mut places = lock(&self.canvases.places);
        let place = mem::take(&mut self.place);
        if !place.kept().is_some_and(|copy| self.canvases.stays(&copy))
            && Arc::strong_count(&place) == 2
            && places
                .get(self.key)
                .is_some_and(|it| Arc::ptr_eq(it, &place))
        {
            places.remove(self.key);
        }
    }
}

impl Place {
    fn kept(&self) -> Option<Arc<Copy>> {
        lock(&self.copy).clone()
    }
}

impl Copy {
    async fn gzip(&self) -> Option<Bytes> {
        let pack = async || {
            let json = self.json.clone();
            tokio::task::spawn_blocking(move || gzip(&json)).await?
        };
        match self.packed.get_or_try_init(pack).await {
            Ok(packed) => Some(packed.clone()),
            Err(error) => {
                eprintln!("canvas sent as it is, gzip failed: {error}");
                None
            }
        }
    }
}

fn gzip(json: &[u8]) -> io::Result<Bytes> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(json)?;
    encoder.finish().map(Bytes::from)
}

async fn answer(request: &HeaderMap, copy: &Copy) -> Response {
    let etag = (ETAG, copy.etag.clone());
    if copy
        .etag
        .to_str()
        .is_ok_and(|etag| is_fresh(request, etag, None))
    {
        return (StatusCode::NOT_MODIFIED, [etag]).into_response();
    }
    let mut response = ([etag], Body::empty()).into_response();
    let headers = response.headers_mut();
    let json = HeaderValue::from_static("application/json; charset=utf-8");
    headers.insert(CONTENT_TYPE, json);
    headers.insert(VARY, HeaderValue::from_static("Accept-Encoding"));
    let packed = if copy.json.len() >= SMALLEST_PACKED && takes_gzip(request) {
        copy.gzip().await
    } else {
        None
    };
    if packed.is_some() {
        headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    *response.body_mut() = packed.unwrap_or_else(|| copy.json.clone()).into();
    response
}

/// Whether the caller takes gzip, and does not like it less than plain.
fn takes_gzip(request: &HeaderMap) -> bool {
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

fn encoded(name: &str) -> PercentEncode<'_> {
    utf8_percent_encode(name, NON_ALPHANUMERIC)
}

/// The number the canvas has now. The file is opened each time: one deleted
/// and made anew would otherwise be read in its old state for ever.
fn version_in(file: &Path, canvas: &str) -> io::Result<u64> {
    let mut number = [0; 8];
    let at = NUMBERS_AT + 8 * u64::from(number_of(canvas));
    read_at(file, at, &mut number)?;
    Ok(u64::from_le_bytes(number))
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

/// Every change under these locks is a single step, so a panic elsewhere
/// leaves nothing half done.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use std::{env, fs, future::pending, process};

    use axum::{Router, extract::Path, routing::get};
    use tokio::{net::TcpListener, time::timeout};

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

    #[test]
    fn numbers_match_those_of_node() {
        // From `numberOf`, which tests/canvasVersions.test.ts holds to these.
        for (canvas, number) in [("", 7_385), ("9QOq59bIOD", 51_932), ("été-✓", 948)] {
            assert_eq!(number_of(canvas), number, "{canvas}");
        }
    }

    fn kept(size: usize) -> Arc<Copy> {
        Arc::new(Copy {
            json: vec![0; size].into(),
            etag: HeaderValue::from_static("tag"),
            version: 1,
            asked: Instant::now(),
            packed: OnceCell::new(),
        })
    }

    fn key(canvas: &str) -> Key {
        Key {
            canvas: canvas.to_owned(),
            role: "view",
            page: None,
        }
    }

    fn left(canvases: &Canvases) -> Vec<String> {
        let places = lock(&canvases.places);
        let mut left: Vec<_> = places.keys().map(|key| key.canvas.clone()).collect();
        left.sort_unstable();
        left
    }

    #[test]
    fn the_least_recently_used_leave_first() {
        let canvases = Canvases::new("http://127.0.0.1:9", PathBuf::new(), 100_000);
        for canvas in ["a", "b", "c", "d"] {
            *lock(&canvases.visit(&key(canvas)).copy) = Some(kept(24_000));
            canvases.make_room();
        }
        drop(canvases.visit(&key("a")));
        *lock(&canvases.visit(&key("e")).copy) = Some(kept(24_000));
        canvases.make_room();
        assert_eq!(left(&canvases), ["a", "d", "e"]);
    }

    #[test]
    fn long_names_count_too() {
        let canvases = Canvases::new("http://127.0.0.1:9", PathBuf::new(), 100_000);
        for canvas in ["a", "b", "c", "d"] {
            let long = Key {
                page: Some("p".repeat(30_000)),
                ..key(canvas)
            };
            *lock(&canvases.visit(&long).copy) = Some(kept(0));
            canvases.make_room();
        }
        assert_eq!(left(&canvases), ["c", "d"]);
    }

    #[test]
    fn the_last_to_leave_an_empty_place_takes_it_away() {
        let canvases = Canvases::new("http://127.0.0.1:9", PathBuf::new(), 100);
        let name = key("a");
        let (first, second) = (canvases.visit(&name), canvases.visit(&name));
        drop(first);
        assert_eq!(left(&canvases), ["a"]);
        drop(second);
        assert!(left(&canvases).is_empty());
    }

    #[test]
    fn a_very_large_canvas_pushes_nobody_out() {
        let canvases = Canvases::new("http://127.0.0.1:9", PathBuf::new(), 100_000);
        *lock(&canvases.visit(&key("a")).copy) = Some(kept(20_000));
        let name = key("big");
        let visit = canvases.visit(&name);
        *lock(&visit.copy) = Some(kept(200_000));
        canvases.make_room();
        assert_eq!(left(&canvases), ["a", "big"]);
        drop(visit);
        assert_eq!(left(&canvases), ["a"]);
    }

    /// A file Node could have written, with every number at 0.
    fn versions(name: &str) -> io::Result<PathBuf> {
        let file = env::temp_dir().join(format!("diazo-canvases-{name}-{}", process::id()));
        let head = [MAGIC, &[b'a'; SECRET_LENGTH]].concat();
        let mut whole = vec![0; NUMBERS_AT as usize + 8 * NUMBERS as usize];
        whole[..head.len()].copy_from_slice(&head);
        fs::write(&file, whole)?;
        Ok(file)
    }

    /// Stands in for Node, where nobody may open "closed": "big" is a large
    /// canvas, "slow" never comes, "gone" is refused, "broken" fails, and the
    /// others are small. Counts the canvases asked for.
    async fn node(asked: Arc<AtomicU64>) -> io::Result<String> {
        let route = async move |Path(canvas): Path<String>| {
            asked.fetch_add(1, Ordering::Relaxed);
            let (status, size) = match canvas.as_str() {
                "slow" => pending().await,
                "big" => (StatusCode::OK, 30_000),
                "gone" => (StatusCode::NOT_FOUND, 10),
                "broken" => (StatusCode::BAD_GATEWAY, 10),
                _ => (StatusCode::OK, 10),
            };
            let headers = [(ETAG, "tag"), (VERSION, "0")];
            (status, headers, " ".repeat(size))
        };
        let role = async |Path(canvas): Path<String>| {
            let role = (canvas != "closed").then_some([(ROLE, "view")]);
            (StatusCode::NO_CONTENT, [(VERSION, "0")], role, ())
        };
        let app = Router::new()
            .route("/internal/canvases/{canvas}", get(route))
            .route("/internal/canvases/{canvas}/role", get(role));
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let node = format!("http://{}", listener.local_addr()?);
        tokio::spawn(async { axum::serve(listener, app).await });
        Ok(node)
    }

    #[tokio::test]
    async fn only_canvases_worth_it_stay() -> io::Result<()> {
        let file = versions("stay")?;
        let canvases = Canvases::new(&node(Arc::default()).await?, file.clone(), 100_000);
        let none = HeaderMap::new();
        let status = async |canvas| {
            let answer = canvases.open(&none, canvas, "user", None).await;
            answer.map(|answer| answer.status().as_u16())
        };
        for (canvas, answer) in [
            ("a", Some(200)),
            ("big", Some(200)),
            ("closed", None),
            ("gone", None),
            ("broken", None),
        ] {
            assert_eq!(status(canvas).await, answer, "{canvas}");
        }
        assert!(
            timeout(Duration::from_millis(100), status("slow"))
                .await
                .is_err()
        );
        assert_eq!(left(&canvases), ["a"]);
        fs::remove_file(file)
    }

    #[tokio::test]
    async fn rights_take_a_bounded_room() -> Result<(), Failure> {
        let file = versions("rights")?;
        let canvases = Canvases::new(&node(Arc::default()).await?, file.clone(), 0);
        let right = || Right {
            role: "edit",
            version: 0,
        };
        let users = (0..MOST_RIGHTS).map(|user| (("a".to_owned(), user.to_string()), right()));
        lock(&canvases.rights).extend(users);
        assert_eq!(canvases.role("a", "7").await?, Some("edit"));
        assert_eq!(canvases.role("a", "new").await?, Some("view"));
        assert_eq!(lock(&canvases.rights).len(), 1);
        Ok(fs::remove_file(file)?)
    }

    #[tokio::test]
    async fn those_waiting_for_a_very_large_canvas_share_it() -> io::Result<()> {
        let file = versions("share")?;
        let asked = Arc::<AtomicU64>::default();
        let node = node(Arc::clone(&asked)).await?;
        let canvases = Canvases::new(&node, file.clone(), 100_000);
        let none = HeaderMap::new();
        let open = || canvases.open(&none, "big", "user", None);
        let (a, b, c) = tokio::join!(open(), open(), open());
        assert!([a, b, c].iter().all(Option::is_some));
        assert_eq!(asked.load(Ordering::Relaxed), 1);
        assert!(left(&canvases).is_empty());
        fs::remove_file(file)
    }
}
