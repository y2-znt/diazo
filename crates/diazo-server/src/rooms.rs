//! The connections of everyone on a canvas (`/ws`), held here for Node. Node
//! still decides everything: who enters, who hears what, when to close. Rust
//! passes it what a browser says, and Node names the people a message is for,
//! so that it writes each one once, and it is packed once, however many they are.
//!
//! One connection to Node carries it all, `server/roomLink.ts` at the other end.
//! While it is down browsers are passed to Node like any other request, and
//! those held here are cut: they come back, as when Node stops.

use std::{
    collections::HashMap,
    error::Error,
    io,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, AtomicUsize, Ordering},
    },
    task::{Context, Poll},
    thread,
    time::Duration,
};

use axum::{
    body::{Body, Bytes, HttpBody},
    http::{
        HeaderMap, HeaderValue, Method, Request, StatusCode, Version,
        header::{CONNECTION, UPGRADE},
    },
    response::{IntoResponse, Response},
};
use hyper::{
    body::Buf,
    upgrade::{self, OnUpgrade, Upgraded},
};
use hyper_util::{
    client::legacy::{Client as Http, connect::HttpConnector},
    rt::{TokioExecutor, TokioIo},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, BufWriter, sink, split},
    runtime::{self, Handle},
    sync::{mpsc, oneshot},
    time::{Instant, sleep, timeout},
};

use crate::{
    canvases::lock,
    node::{SECRET, secret_in},
    websocket::{Ended, Goodbye, Handshake, Message, Piece, Reader, Received, send_pong},
};

type Failure = Box<dyn Error + Send + Sync>;

const PROTOCOL: HeaderValue = HeaderValue::from_static("diazo-rooms");

const RETRY: Duration = Duration::from_secs(1);

/// For the other side to say goodbye too, as in `ws`.
const GOODBYE: Duration = Duration::from_secs(30);

/// Bytes waiting for one browser. Past it a browser that took nothing for
/// `STUCK` is cut, and starts anew when it comes back. One that still reads is
/// not: a single page can be larger.
const MOST_WAITING: usize = 64 * 1024 * 1024;
const STUCK: Duration = Duration::from_secs(30);

/// Messages waiting for Node. Past it browsers wait to be read.
const FOR_NODE: usize = 256;

/// The first byte of what goes over the link, after its size. The numbers are
/// those of `server/roomLink.ts`.
mod to_node {
    pub const ENTERS: u8 = 1;
    pub const SAYS: u8 = 2;
    pub const LEFT: u8 = 3;
}
mod from_node {
    pub const TELL: u8 = 1;
    pub const KEEP: u8 = 2;
    pub const FORGET: u8 = 3;
    pub const TELL_AROUND: u8 = 4;
    pub const CLOSE: u8 = 5;
}

pub struct Rooms {
    link: Mutex<Option<Arc<Link>>>,
    thread: Handle,
}

struct Link {
    to_node: mpsc::Sender<Vec<u8>>,
    /// `None` once the link is down.
    people: Mutex<Option<HashMap<u32, Person>>>,
    last: AtomicU32,
}

/// Dropping it cuts the connection.
struct Person {
    mailbox: Mailbox,
    _cut: oneshot::Sender<()>,
}

/// What waits for one browser.
#[derive(Clone)]
struct Mailbox {
    mail: mpsc::UnboundedSender<Mail>,
    waiting: Arc<Waiting>,
}

struct Waiting {
    bytes: AtomicUsize,
    /// When the browser last took some of it, or when it began to wait.
    since: Mutex<Instant>,
}

struct TooSlow;

impl Waiting {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            bytes: AtomicUsize::new(0),
            since: Mutex::new(Instant::now()),
        })
    }

    fn restart(&self) {
        *lock(&self.since) = Instant::now();
    }
}

impl Mailbox {
    fn post(&self, mail: Mail) -> Result<(), TooSlow> {
        let before = self.waiting.bytes.fetch_add(mail.size(), Ordering::Relaxed);
        if before == 0 {
            self.waiting.restart();
        } else if before > MOST_WAITING && lock(&self.waiting.since).elapsed() > STUCK {
            return Err(TooSlow);
        }
        // Without a reader the browser is on its way out.
        let _ = self.mail.send(mail);
        Ok(())
    }
}

/// Notes when the browser takes something.
struct Noted<W> {
    to: W,
    waiting: Arc<Waiting>,
}

impl<W: AsyncWrite + Unpin> AsyncWrite for Noted<W> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        let written = Pin::new(&mut self.to).poll_write(context, data);
        if written.is_ready() {
            self.waiting.restart();
        }
        written
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.to).poll_flush(context)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.to).poll_shutdown(context)
    }
}

enum Mail {
    Message(Arc<Message>),
    Pong(Vec<u8>),
    Goodbye(Goodbye),
}

impl Mail {
    fn size(&self) -> usize {
        let data = match self {
            Self::Message(message) => message.size(),
            Self::Pong(data) => data.len(),
            Self::Goodbye(_) => 0,
        };
        size_of::<Self>() + data
    }
}

/// A browser that asks to come in, and can.
pub struct Entrance {
    link: Arc<Link>,
    thread: Handle,
    handshake: Handshake,
}

impl Rooms {
    /// `node` is the origin of the Node server, and `versions` the file both
    /// were given as `CANVAS_VERSIONS_FILE`, for its secret.
    pub fn new(node: &str, versions: PathBuf) -> io::Result<Arc<Self>> {
        // One thread for all of them. A message is little work for each person,
        // and less than waking another thread to do it.
        let runtime = runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let rooms = Arc::new(Self {
            link: Mutex::default(),
            thread: runtime.handle().clone(),
        });
        let node = format!("{}/internal/rooms", node.trim_end_matches('/'));
        let linked = Arc::clone(&rooms).stay_linked(node, versions);
        thread::Builder::new()
            .name("rooms".to_owned())
            .spawn(move || runtime.block_on(linked))?;
        Ok(rooms)
    }

    /// `None` when Node has to answer.
    pub fn entrance(&self, request: &Request<Body>) -> Option<Entrance> {
        let asked = (request.method(), request.version(), request.uri().path());
        if asked != (&Method::GET, Version::HTTP_11, "/ws") || !request.body().is_end_stream() {
            return None;
        }
        let handshake = Handshake::read(request.headers())?;
        let link = lock(&self.link).clone()?;
        Some(Entrance {
            link,
            thread: self.thread.clone(),
            handshake,
        })
    }

    async fn stay_linked(self: Arc<Self>, node: String, versions: PathBuf) {
        let mut told = String::new();
        loop {
            let ended = match connect(&node, &versions).await {
                Ok(connection) => {
                    told.clear();
                    self.hold(connection).await
                }
                Err(error) => Err(error),
            };
            let why = ended.map_or_else(|error| error.to_string(), |()| "closed".to_owned());
            if why != told {
                eprintln!("the rooms are left to node: {why}");
                told = why;
            }
            sleep(RETRY).await;
        }
    }

    async fn hold(&self, connection: Upgraded) -> Result<(), Failure> {
        let (read, write) = split(TokioIo::new(connection));
        let (to_node, from_browsers) = mpsc::channel(FOR_NODE);
        let link = Arc::new(Link {
            to_node,
            people: Mutex::new(Some(HashMap::new())),
            last: AtomicU32::new(0),
        });
        *lock(&self.link) = Some(Arc::clone(&link));
        let ended = tokio::select! {
            ended = link.listen(BufReader::new(read)) => ended,
            ended = forward(from_browsers, BufWriter::new(write)) => ended.map_err(Failure::from),
        };
        *lock(&self.link) = None;
        lock(&link.people).take();
        ended
    }
}

async fn connect(node: &str, versions: &Path) -> Result<Upgraded, Failure> {
    let request = Request::get(node)
        .header(CONNECTION, "upgrade")
        .header(UPGRADE, PROTOCOL)
        .header(SECRET, secret_in(versions)?)
        .body(Body::empty())?;
    let mut connector = HttpConnector::new();
    connector.set_nodelay(true);
    let client: Http<_, Body> = Http::builder(TokioExecutor::new()).build(connector);
    let mut response = client.request(request).await?;
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        return Err(format!("node answered {}", response.status()).into());
    }
    Ok(upgrade::on(&mut response).await?)
}

async fn forward(
    mut messages: mpsc::Receiver<Vec<u8>>,
    mut to: impl AsyncWrite + Unpin,
) -> io::Result<()> {
    while let Some(message) = messages.recv().await {
        to.write_all(&message).await?;
        if messages.is_empty() {
            to.flush().await?;
        }
    }
    Ok(())
}

impl Link {
    async fn listen(&self, mut from: impl AsyncRead + Unpin) -> Result<(), Failure> {
        let mut kept = HashMap::new();
        loop {
            let size = match from.read_u32().await {
                Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
                size => size?,
            };
            let mut message = vec![0; size as usize];
            from.read_exact(&mut message).await?;
            self.hear(message.into(), &mut kept)?;
        }
    }

    fn hear(&self, mut told: Bytes, kept: &mut HashMap<u32, Arc<Piece>>) -> Result<(), Failure> {
        let piece = |text| Arc::new(Piece::new(text));
        match told.try_get_u8()? {
            from_node::TELL => {
                let count = told.try_get_u32()?;
                let people = (0..count)
                    .map(|_| told.try_get_u32())
                    .collect::<Result<Vec<_>, _>>()?;
                self.tell(&people, Message::new(vec![piece(told)]));
            }
            from_node::KEEP => {
                kept.insert(told.try_get_u32()?, piece(told));
            }
            from_node::FORGET => {
                kept.remove(&told.try_get_u32()?);
            }
            from_node::TELL_AROUND => {
                let person = told.try_get_u32()?;
                let middle = kept.get(&told.try_get_u32()?).ok_or("nothing kept")?;
                let before = told.try_get_u32()? as usize;
                if before > told.len() {
                    return Err("a message cut short".into());
                }
                let before = piece(told.split_to(before));
                let message = Message::new(vec![before, Arc::clone(middle), piece(told)]);
                self.tell(&[person], message);
            }
            from_node::CLOSE => {
                let person = told.try_get_u32()?;
                let goodbye = Goodbye::new(told.try_get_u16()?, &told);
                self.dismiss(person, goodbye);
            }
            kind => return Err(format!("node sent {kind}, which is not known").into()),
        }
        Ok(())
    }

    fn tell(&self, to: &[u32], message: Message) {
        let message = Arc::new(message);
        self.post(to, || Mail::Message(Arc::clone(&message)));
    }

    fn post(&self, to: &[u32], mail: impl Fn() -> Mail) {
        let mut people = lock(&self.people);
        let Some(people) = people.as_mut() else {
            return;
        };
        for id in to {
            let posted = people.get(id).map(|person| person.mailbox.post(mail()));
            if let Some(Err(TooSlow)) = posted {
                eprintln!("a browser is cut: it reads too slowly");
                people.remove(id);
            }
        }
    }

    /// Nothing more is said to that person, who is cut if they do not leave.
    fn dismiss(&self, person: u32, goodbye: Goodbye) {
        let leaving = lock(&self.people)
            .as_mut()
            .and_then(|people| people.remove(&person));
        let Some(person) = leaving else {
            return;
        };
        if person.mailbox.post(Mail::Goodbye(goodbye)).is_ok() {
            tokio::spawn(async move {
                sleep(GOODBYE).await;
                drop(person);
            });
        }
    }

    /// Fails once the link is down.
    async fn say(&self, kind: u8, person: u32, text: &[u8]) -> Result<(), Ended> {
        let size = 1 + size_of::<u32>() + text.len();
        let mut message = Vec::with_capacity(size_of::<u32>() + size);
        message.extend((size as u32).to_be_bytes());
        message.push(kind);
        message.extend(person.to_be_bytes());
        message.extend(text);
        self.to_node.send(message).await.map_err(|_| Ended::Gone)
    }
}

impl Entrance {
    /// `headers` are those Node reads who it is from.
    pub fn open(self, browser: OnUpgrade, headers: &HeaderMap) -> Response {
        let Self {
            link,
            thread,
            handshake,
        } = self;
        let packs = handshake.packs;
        let mut seen = Vec::new();
        for (name, value) in headers {
            seen.extend([name.as_str().as_bytes(), b":", value.as_bytes(), b"\n"].concat());
        }
        let mut response = StatusCode::SWITCHING_PROTOCOLS.into_response();
        let answer = response.headers_mut();
        answer.insert(CONNECTION, HeaderValue::from_static("upgrade"));
        answer.insert(UPGRADE, HeaderValue::from_static("websocket"));
        handshake.write(answer);
        thread.spawn(async move {
            if let Ok(browser) = browser.await {
                attend(&link, browser, packs, &seen).await;
            }
        });
        response
    }
}

/// One browser, from its first word to its last.
async fn attend(link: &Link, browser: Upgraded, packs: bool, headers: &[u8]) {
    let id = link.last.fetch_add(1, Ordering::Relaxed);
    let (mail, letters) = mpsc::unbounded_channel();
    let (cut, is_cut) = oneshot::channel();
    let mailbox = Mailbox {
        mail,
        waiting: Waiting::new(),
    };
    let person = Person {
        mailbox: mailbox.clone(),
        _cut: cut,
    };
    match lock(&link.people).as_mut() {
        Some(people) => people.insert(id, person),
        None => return,
    };
    let (read, write) = split(TokioIo::new(browser));
    let mut reader = Reader::new(BufReader::new(read), packs);
    let mut writer = BufWriter::new(Noted {
        to: write,
        waiting: Arc::clone(&mailbox.waiting),
    });
    let said_goodbye = tokio::select! {
        said = async {
            link.say(to_node::ENTERS, id, headers).await.ok()?;
            converse(
                listen(link, id, &mut reader, &mailbox),
                speak(letters, &mailbox.waiting.bytes, packs, &mut writer),
                &mailbox,
            )
            .await
        } => said.is_some(),
        _ = is_cut => false,
    };
    if let Some(people) = lock(&link.people).as_mut() {
        people.remove(&id);
    }
    let _ = link.say(to_node::LEFT, id, &[]).await;
    if said_goodbye {
        // Closing with something left to read would take the goodbye back.
        let _ = writer.shutdown().await;
        let mut read = reader.into_inner();
        let _ = timeout(GOODBYE, tokio::io::copy(&mut read, &mut sink())).await;
    }
}

/// `None` when one side left without a goodbye.
async fn converse(
    listen: impl Future<Output = Result<Goodbye, Ended>>,
    speak: impl Future<Output = io::Result<()>>,
    mailbox: &Mailbox,
) -> Option<()> {
    let (mut listen, mut speak) = (Box::pin(listen), Box::pin(speak));
    tokio::select! {
        ended = &mut listen => {
            let (Ok(goodbye) | Err(Ended::Broken(goodbye))) = ended else {
                return None;
            };
            mailbox.post(Mail::Goodbye(goodbye)).ok()?;
            timeout(GOODBYE, speak).await.ok()?.ok()
        }
        spoken = &mut speak => {
            spoken.ok()?;
            let _ = timeout(GOODBYE, listen).await;
            Some(())
        }
    }
}

async fn listen(
    link: &Link,
    id: u32,
    reader: &mut Reader<impl AsyncRead + Unpin>,
    mailbox: &Mailbox,
) -> Result<Goodbye, Ended> {
    loop {
        match reader.next().await? {
            Received::Message(text) => link.say(to_node::SAYS, id, &text).await?,
            Received::Ping(data) => {
                mailbox
                    .post(Mail::Pong(data))
                    .map_err(|TooSlow| Ended::Gone)?;
            }
            Received::Goodbye(goodbye) => return Ok(goodbye),
        }
    }
}

/// Until the goodbye, that included.
async fn speak(
    mut letters: mpsc::UnboundedReceiver<Mail>,
    waiting: &AtomicUsize,
    packs: bool,
    to: &mut (impl AsyncWrite + Unpin),
) -> io::Result<()> {
    while let Some(mail) = letters.recv().await {
        let size = mail.size();
        match mail {
            Mail::Message(message) => message.send(to, packs).await?,
            Mail::Pong(data) => send_pong(to, &data).await?,
            Mail::Goodbye(goodbye) => {
                goodbye.send(to).await?;
                return to.flush().await;
            }
        }
        waiting.fetch_sub(size, Ordering::Relaxed);
        if letters.is_empty() {
            to.flush().await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use tokio::io::duplex;

    use super::*;

    type Letters = mpsc::UnboundedReceiver<Mail>;

    fn link() -> Link {
        Link {
            to_node: mpsc::channel(1).0,
            people: Mutex::new(Some(HashMap::new())),
            last: AtomicU32::new(0),
        }
    }

    fn enter(link: &Link, id: u32) -> (Letters, Arc<Waiting>, oneshot::Receiver<()>) {
        let (mail, letters) = mpsc::unbounded_channel();
        let (cut, is_cut) = oneshot::channel();
        let waiting = Waiting::new();
        let mailbox = Mailbox {
            mail,
            waiting: Arc::clone(&waiting),
        };
        let person = Person { mailbox, _cut: cut };
        lock(&link.people).as_mut().map(|it| it.insert(id, person));
        (letters, waiting, is_cut)
    }

    fn is_cut(cut: &mut oneshot::Receiver<()>) -> bool {
        cut.try_recv() == Err(oneshot::error::TryRecvError::Closed)
    }

    fn tell(people: &[u32], text: &[u8]) -> Bytes {
        let mut message = vec![from_node::TELL];
        for number in [&[people.len() as u32], people].concat() {
            message.extend(number.to_be_bytes());
        }
        message.extend(text);
        message.into()
    }

    #[tokio::test(start_paused = true)]
    async fn only_who_stopped_reading_is_cut() -> Result<(), Failure> {
        let link = link();
        let (_letters, _, mut stuck) = enter(&link, 1);
        let (letters, waiting, mut slow) = enter(&link, 2);
        let (to, mut browser) = duplex(1024);
        let mut to = Noted {
            to,
            waiting: Arc::clone(&waiting),
        };
        tokio::spawn(async move { speak(letters, &waiting.bytes, false, &mut to).await });
        let page = vec![b' '; MOST_WAITING * 2];
        let tell_both = || link.hear(tell(&[1, 2], &page), &mut HashMap::new());

        sleep(STUCK * 2).await;
        for _ in 0..3 {
            tell_both()?;
        }
        assert!(!is_cut(&mut stuck), "it had no time to read");
        for _ in 0..3 {
            sleep(STUCK / 2).await;
            browser.read_exact(&mut [0; 2048]).await?;
        }
        tell_both()?;
        assert!(is_cut(&mut stuck));
        assert!(!is_cut(&mut slow));
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn who_does_not_leave_when_told_is_cut() -> Result<(), Failure> {
        let link = link();
        let (mut letters, _, mut cut) = enter(&link, 1);
        let kept = &mut HashMap::new();
        link.hear(tell(&[1], b"last"), kept)?;
        let close = [&[from_node::CLOSE, 0, 0, 0, 1][..], &4403_u16.to_be_bytes()].concat();
        link.hear(close.into(), kept)?;
        link.hear(tell(&[1], b"too late"), kept)?;
        assert!(matches!(letters.try_recv(), Ok(Mail::Message(_))));
        assert!(matches!(letters.try_recv(), Ok(Mail::Goodbye(_))));
        assert!(letters.try_recv().is_err());
        sleep(GOODBYE - Duration::from_secs(1)).await;
        assert!(!is_cut(&mut cut));
        sleep(Duration::from_secs(2)).await;
        assert!(is_cut(&mut cut));
        Ok(())
    }

    #[test]
    fn what_node_never_sends_ends_the_link() {
        let kept = &mut HashMap::new();
        for told in [
            vec![],
            vec![9],
            vec![from_node::TELL, 0, 0, 0, 1],
            [&[from_node::TELL_AROUND][..], &[0; 12]].concat(),
        ] {
            assert!(link().hear(told.into(), kept).is_err());
        }
    }
}

pub(crate) mod native;
