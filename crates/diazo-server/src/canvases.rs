//! Canvases read from Node and kept, so that Node writes and packs each one
//! once per change instead of once per visit. Node moves a number on in a
//! shared file at every change (`server/canvasVersions.ts`); a kept canvas is
//! only sent while its number is still the one in the file.

use std::{
    collections::HashMap,
    error::Error,
    mem,
    ops::Deref,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

use axum::{
    body::{Body, to_bytes},
    http::{StatusCode, header::ETAG},
};
use tokio::sync::Mutex as Turn;

use crate::{
    json::Json,
    node::{Node, encoded},
};

type Failure = Box<dyn Error + Send + Sync>;

const LARGEST_CANVAS: usize = 256 * 1024 * 1024;

#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    canvas: String,
    role: &'static str,
    page: Option<String>,
}

/// A canvas as Node sent it.
struct Copy {
    json: Arc<Json>,
    version: u64,
    /// Before Node was asked: the copy holds every change made until then.
    asked: Instant,
}

#[derive(Default)]
struct Place {
    copy: Mutex<Option<Arc<Copy>>>,
    /// Held while asking Node, so that many visitors cost it one answer.
    turn: Turn<()>,
    last_used: AtomicU64,
}

pub struct Canvases {
    node: Arc<Node>,
    places: Mutex<HashMap<Key, Arc<Place>>>,
    /// Bytes to keep. A canvas larger than a quarter of it would push out too
    /// many others: it stays only for those already waiting for it.
    budget: usize,
    clock: AtomicU64,
}

impl Canvases {
    pub fn new(node: Arc<Node>, budget: usize) -> Self {
        Self {
            node,
            places: Mutex::default(),
            budget,
            clock: AtomicU64::new(0),
        }
    }

    /// What answers `GET /api/canvases/<canvas>?pageId=<page>` for someone who
    /// has this role on it, or `None` when Node has to give it.
    pub async fn open(
        &self,
        canvas: &str,
        role: &'static str,
        page: Option<&str>,
    ) -> Option<Arc<Json>> {
        let key = Key {
            canvas: canvas.to_owned(),
            role,
            page: page.map(str::to_owned),
        };
        let copy = self
            .latest(&key)
            .await
            .inspect_err(|error| eprintln!("canvas left to node: {error}"));
        Some(Arc::clone(&copy.ok()??.json))
    }

    /// A copy that holds every change made before this call, or `None` when Node
    /// refuses it: no such page, or no such canvas any more.
    async fn latest(&self, key: &Key) -> Result<Option<Arc<Copy>>, Failure> {
        let arrived = Instant::now();
        let place = self.visit(key);
        if let Some(copy) = place.kept()
            && copy.version == self.node.version_of(&key.canvas)?
        {
            return Ok(Some(copy));
        }
        let _turn = place.turn.lock().await;
        // On a canvas that never stops changing no copy stays the latest, but
        // one asked for since we arrived is as good as our own.
        if let Some(copy) = place.kept()
            && (copy.asked >= arrived || copy.version == self.node.version_of(&key.canvas)?)
        {
            return Ok(Some(copy));
        }
        let copy = self.read(key).await?.map(Arc::new);
        lock(&place.copy).clone_from(&copy);
        self.make_room();
        Ok(copy)
    }

    fn stays(&self, copy: &Copy) -> bool {
        copy.json.unpacked() <= self.budget / 4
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
        let mut path = format!("canvases/{}?role={}", encoded(&key.canvas), key.role);
        if let Some(page) = &key.page {
            path.push_str("&pageId=");
            path.extend(encoded(page));
        }
        let (response, version) = self.node.ask(&path).await?;
        if response.status() != StatusCode::OK {
            return Ok(None);
        }
        let etag = response.headers().get(ETAG).ok_or("no etag")?.clone();
        let json = to_bytes(Body::new(response.into_body()), LARGEST_CANVAS).await?;
        Ok(Some(Copy {
            json: Arc::new(Json::new(json, etag)),
            version,
            asked,
        }))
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
            size_of::<Copy>() + size_of::<Json>() + copy.json.size()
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

/// Every change under these locks is a single step, so a panic elsewhere
/// leaves nothing half done.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        future::pending,
        io,
        path::{Path, PathBuf},
        time::Duration,
    };

    use axum::{Router, extract::Path as Named, http::HeaderValue, routing::get};
    use tokio::{net::TcpListener, time::timeout};

    use super::*;
    use crate::node::{VERSION, tests::versions};

    fn kept(size: usize) -> Arc<Copy> {
        Arc::new(Copy {
            json: Arc::new(Json::new(
                vec![0; size].into(),
                HeaderValue::from_static("tag"),
            )),
            version: 1,
            asked: Instant::now(),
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

    fn nowhere() -> Arc<Node> {
        Arc::new(Node::new("http://127.0.0.1:9", PathBuf::new()))
    }

    #[test]
    fn the_least_recently_used_leave_first() {
        let canvases = Canvases::new(nowhere(), 100_000);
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
        let canvases = Canvases::new(nowhere(), 100_000);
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
        let canvases = Canvases::new(nowhere(), 100);
        let name = key("a");
        let (first, second) = (canvases.visit(&name), canvases.visit(&name));
        drop(first);
        assert_eq!(left(&canvases), ["a"]);
        drop(second);
        assert!(left(&canvases).is_empty());
    }

    #[test]
    fn a_very_large_canvas_pushes_nobody_out() {
        let canvases = Canvases::new(nowhere(), 100_000);
        *lock(&canvases.visit(&key("a")).copy) = Some(kept(20_000));
        let name = key("big");
        let visit = canvases.visit(&name);
        *lock(&visit.copy) = Some(kept(200_000));
        canvases.make_room();
        assert_eq!(left(&canvases), ["a", "big"]);
        drop(visit);
        assert_eq!(left(&canvases), ["a"]);
    }

    /// Stands in for Node: "big" is a large canvas, "slow" never comes, "gone"
    /// is refused, "broken" fails, and the others are small. Counts the
    /// canvases asked for.
    async fn node(file: &Path, asked: Arc<AtomicU64>) -> io::Result<Arc<Node>> {
        let route = async move |Named(canvas): Named<String>| {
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
        let app = Router::new().route("/internal/canvases/{canvas}", get(route));
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let origin = format!("http://{}", listener.local_addr()?);
        tokio::spawn(async { axum::serve(listener, app).await });
        Ok(Arc::new(Node::new(&origin, file.to_owned())))
    }

    #[tokio::test]
    async fn only_canvases_worth_it_stay() -> io::Result<()> {
        let file = versions("stay")?;
        let canvases = Canvases::new(node(&file, Arc::default()).await?, 100_000);
        let opens = async |canvas| canvases.open(canvas, "view", None).await.is_some();
        for (canvas, opened) in [
            ("a", true),
            ("big", true),
            ("gone", false),
            ("broken", false),
        ] {
            assert_eq!(opens(canvas).await, opened, "{canvas}");
        }
        assert!(
            timeout(Duration::from_millis(100), opens("slow"))
                .await
                .is_err()
        );
        assert_eq!(left(&canvases), ["a"]);
        fs::remove_file(file)
    }

    #[tokio::test]
    async fn those_waiting_for_a_very_large_canvas_share_it() -> io::Result<()> {
        let file = versions("share")?;
        let asked = Arc::<AtomicU64>::default();
        let canvases = Canvases::new(node(&file, Arc::clone(&asked)).await?, 100_000);
        let open = || canvases.open("big", "view", None);
        let (a, b, c) = tokio::join!(open(), open(), open());
        assert!([a, b, c].iter().all(Option::is_some));
        assert_eq!(asked.load(Ordering::Relaxed), 1);
        assert!(left(&canvases).is_empty());
        fs::remove_file(file)
    }
}
