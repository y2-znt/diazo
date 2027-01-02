//! The server side of WebSocket (RFC 6455) with its compression (RFC 7692), as
//! the `ws` package speaks it on Node. No library is used, because none lets
//! one packed message go to many people: they pack it again for each.

use std::{
    io::{self, Write},
    mem,
    sync::Arc,
};

use axum::{
    body::Bytes,
    http::{
        HeaderMap, HeaderName, HeaderValue,
        header::{
            SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_KEY,
            SEC_WEBSOCKET_PROTOCOL, SEC_WEBSOCKET_VERSION, UPGRADE,
        },
    },
};
use base64::{Engine, prelude::BASE64_STANDARD};
use flate2::{Compression, Decompress, FlushDecompress, Status, write::DeflateEncoder};
use sha1::{Digest, Sha1};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::OnceCell,
};

/// RFC 6455, section 1.3.
const ACCEPTS: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/// What `ws` answers with the settings of `server/index.ts`.
const PACKED: HeaderValue = HeaderValue::from_static(
    "permessage-deflate; server_no_context_takeover; client_no_context_takeover",
);

/// As `perMessageDeflate` in `server/index.ts`.
const SMALLEST_PACKED: usize = 1024;
const LEVEL: Compression = Compression::new(3);

/// Every flush ends with it, and the last one of a message is not sent.
const FLUSHED: [u8; 4] = [0, 0, 0xff, 0xff];

/// Past it packing takes long enough to hold back the others on this thread.
const PACKED_ASIDE: usize = 32 * 1024;

/// Of a message from a browser: the app sends some hundred bytes, or the ids
/// of a few hundred frames.
pub const LARGEST_RECEIVED: usize = 1024 * 1024;

const CONTINUED: u8 = 0;
const TEXT: u8 = 1;
const BINARY: u8 = 2;
const CLOSE: u8 = 8;
const PING: u8 = 9;
const PONG: u8 = 10;

const FIN: u8 = 0x80;
const IS_PACKED: u8 = 0x40;
const RESERVED: u8 = 0x30;
const MASKED: u8 = 0x80;

const PROTOCOL_ERROR: u16 = 1002;
const NOT_TEXT: u16 = 1007;
const TOO_BIG: u16 = 1009;

pub struct Handshake {
    accept: HeaderValue,
    /// The browser takes packed messages, and may send some.
    pub packs: bool,
}

impl Handshake {
    /// `None` for all that is not what browsers send: Node knows what to say.
    pub fn read(headers: &HeaderMap) -> Option<Self> {
        let only = |name: HeaderName| {
            let mut values = headers.get_all(name).iter();
            values.next().filter(|_| values.next().is_none())
        };
        let upgrade = only(UPGRADE)?.as_bytes();
        let key = only(SEC_WEBSOCKET_KEY)?.as_bytes();
        let is_key = BASE64_STANDARD
            .decode(key)
            .is_ok_and(|bytes| bytes.len() == 16);
        if !upgrade.eq_ignore_ascii_case(b"websocket")
            || !is_key
            || only(SEC_WEBSOCKET_VERSION)? != "13"
            || headers.contains_key(SEC_WEBSOCKET_PROTOCOL)
        {
            return None;
        }
        let digest = Sha1::new()
            .chain_update(key)
            .chain_update(ACCEPTS)
            .finalize();
        Some(Self {
            accept: BASE64_STANDARD.encode(digest).parse().ok()?,
            packs: may_pack(headers)?,
        })
    }

    pub fn write(self, headers: &mut HeaderMap) {
        headers.insert(SEC_WEBSOCKET_ACCEPT, self.accept);
        if self.packs {
            headers.insert(SEC_WEBSOCKET_EXTENSIONS, PACKED);
        }
    }
}

/// `None` when an extension is offered in a way we do not know.
fn may_pack(headers: &HeaderMap) -> Option<bool> {
    let mut packs = false;
    for value in headers.get_all(SEC_WEBSOCKET_EXTENSIONS) {
        for offer in value.to_str().ok()?.split(',') {
            let mut parts = offer.split(';').map(str::trim);
            if parts.next() != Some("permessage-deflate") {
                return None;
            }
            let mut seen = Vec::new();
            for parameter in parts {
                let known = matches!(
                    parameter,
                    "client_max_window_bits"
                        | "client_no_context_takeover"
                        | "server_no_context_takeover"
                );
                if !known || seen.contains(&parameter) {
                    return None;
                }
                seen.push(parameter);
            }
            packs = true;
        }
    }
    Some(packs)
}

/// A part of a message, packed once for all the messages it is in.
pub struct Piece {
    text: Bytes,
    packed: OnceCell<Bytes>,
}

impl Piece {
    pub fn new(text: Bytes) -> Self {
        Self {
            text,
            packed: OnceCell::new(),
        }
    }

    async fn packed(&self) -> io::Result<&Bytes> {
        self.packed
            .get_or_try_init(async || {
                if self.text.len() < PACKED_ASIDE {
                    return pack(&self.text);
                }
                let text = self.text.clone();
                tokio::task::spawn_blocking(move || pack(&text)).await?
            })
            .await
    }
}

/// Up to a flush, so that another piece can follow. It never looks back at the
/// one before, which would tie the two together.
fn pack(text: &[u8]) -> io::Result<Bytes> {
    let mut encoder = DeflateEncoder::new(Vec::new(), LEVEL);
    encoder.write_all(text)?;
    encoder.flush()?;
    Ok(mem::take(encoder.get_mut()).into())
}

/// A text for one person or for many.
pub struct Message(Vec<Arc<Piece>>);

impl Message {
    pub fn new(pieces: Vec<Arc<Piece>>) -> Self {
        Self(pieces)
    }

    pub fn size(&self) -> usize {
        self.0.iter().map(|piece| piece.text.len()).sum()
    }

    pub async fn send(&self, to: &mut (impl AsyncWrite + Unpin), packs: bool) -> io::Result<()> {
        if !packs || self.size() < SMALLEST_PACKED {
            write_head(to, TEXT, self.size()).await?;
            for piece in &self.0 {
                to.write_all(&piece.text).await?;
            }
            return Ok(());
        }
        let mut parts = Vec::with_capacity(self.0.len());
        for piece in &self.0 {
            parts.push(&piece.packed().await?[..]);
        }
        if let Some(last) = parts.last_mut() {
            *last = last.strip_suffix(&FLUSHED).unwrap_or(last);
        }
        let size = parts.iter().map(|part| part.len()).sum();
        write_head(to, TEXT | IS_PACKED, size).await?;
        for part in parts {
            to.write_all(part).await?;
        }
        Ok(())
    }
}

async fn write_head(to: &mut (impl AsyncWrite + Unpin), kind: u8, size: usize) -> io::Result<()> {
    to.write_u8(FIN | kind).await?;
    match size {
        0..126 => to.write_u8(size as u8).await,
        126..0x1_0000 => {
            to.write_u8(126).await?;
            to.write_u16(size as u16).await
        }
        _ => {
            to.write_u8(127).await?;
            to.write_u64(size as u64).await
        }
    }
}

pub async fn send_pong(to: &mut (impl AsyncWrite + Unpin), data: &[u8]) -> io::Result<()> {
    write_head(to, PONG, data.len()).await?;
    to.write_all(data).await
}

/// Why a connection ends, for the other side. Empty when nobody says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Goodbye(Bytes);

impl Goodbye {
    pub fn new(code: u16, reason: &[u8]) -> Self {
        Self([&code.to_be_bytes(), reason].concat().into())
    }

    /// As a browser may send it.
    fn read(data: Vec<u8>) -> Result<Self, Ended> {
        if let Some((code, reason)) = data.split_first_chunk() {
            let known =
                matches!(u16::from_be_bytes(*code), 1000..=1003 | 1007..=1014 | 3000..=4999);
            if !known {
                return Err(broken(PROTOCOL_ERROR));
            }
            str::from_utf8(reason).map_err(|_| broken(NOT_TEXT))?;
        }
        Ok(Self(data.into()))
    }

    pub async fn send(&self, to: &mut (impl AsyncWrite + Unpin)) -> io::Result<()> {
        write_head(to, CLOSE, self.0.len()).await?;
        to.write_all(&self.0).await
    }
}

#[derive(Debug)]
pub enum Received {
    Message(Vec<u8>),
    Ping(Vec<u8>),
    Goodbye(Goodbye),
}

#[derive(Debug)]
pub enum Ended {
    /// Without a goodbye.
    Gone,
    /// The browser broke the protocol, and is told so.
    Broken(Goodbye),
}

fn broken(code: u16) -> Ended {
    Ended::Broken(Goodbye::new(code, b""))
}

impl From<io::Error> for Ended {
    fn from(_: io::Error) -> Self {
        Self::Gone
    }
}

/// A message of which not every frame came yet.
struct Started {
    is_text: bool,
    is_packed: bool,
    data: Vec<u8>,
}

pub struct Reader<R> {
    from: R,
    packs: bool,
    started: Option<Started>,
}

impl<R: AsyncRead + Unpin> Reader<R> {
    pub fn new(from: R, packs: bool) -> Self {
        Self {
            from,
            packs,
            started: None,
        }
    }

    pub fn into_inner(self) -> R {
        self.from
    }

    pub async fn next(&mut self) -> Result<Received, Ended> {
        loop {
            let [first, second] = self.array().await?;
            let kind = first & 0x0f;
            let is_last = first & FIN != 0;
            let is_packed = first & IS_PACKED != 0;
            let short = second & !MASKED;
            let in_order = match kind {
                CONTINUED => self.started.is_some() && !is_packed,
                TEXT | BINARY => self.started.is_none() && (self.packs || !is_packed),
                CLOSE => is_last && !is_packed && short <= 125 && short != 1,
                PING | PONG => is_last && !is_packed && short <= 125,
                _ => false,
            };
            if !in_order || first & RESERVED != 0 || second & MASKED == 0 {
                return Err(broken(PROTOCOL_ERROR));
            }
            let size = match short {
                126 => u16::from_be_bytes(self.array().await?).into(),
                127 => u64::from_be_bytes(self.array().await?),
                _ => short.into(),
            };
            let before = self.started.as_ref().map_or(0, |it| it.data.len());
            let size = usize::try_from(size)
                .ok()
                .filter(|size| *size <= LARGEST_RECEIVED - before)
                .ok_or_else(|| broken(TOO_BIG))?;
            let mut data = self.unmasked(size).await?;
            match kind {
                CLOSE => return Goodbye::read(data).map(Received::Goodbye),
                PING => return Ok(Received::Ping(data)),
                PONG => continue,
                _ => {}
            }
            let mut message = match self.started.take() {
                Some(mut started) => {
                    started.data.append(&mut data);
                    started
                }
                None => Started {
                    is_text: kind == TEXT,
                    is_packed,
                    data,
                },
            };
            if !is_last {
                self.started = Some(message);
                continue;
            }
            if message.is_packed {
                message.data = unpack(message.data)?;
            }
            if message.is_text && str::from_utf8(&message.data).is_err() {
                return Err(broken(NOT_TEXT));
            }
            return Ok(Received::Message(message.data));
        }
    }

    async fn unmasked(&mut self, size: usize) -> io::Result<Vec<u8>> {
        let mask: [u8; 4] = self.array().await?;
        let mut data = vec![0; size];
        self.from.read_exact(&mut data).await?;
        for (byte, mask) in data.iter_mut().zip(mask.iter().cycle()) {
            *byte ^= mask;
        }
        Ok(data)
    }

    async fn array<const N: usize>(&mut self) -> io::Result<[u8; N]> {
        let mut bytes = [0; N];
        self.from.read_exact(&mut bytes).await?;
        Ok(bytes)
    }
}

fn unpack(mut packed: Vec<u8>) -> Result<Vec<u8>, Ended> {
    packed.extend(FLUSHED);
    let mut inflate = Decompress::new(false);
    let mut data = Vec::with_capacity(1024);
    loop {
        let rest = packed.get(inflate.total_in() as usize..).unwrap_or(&[]);
        let status = inflate
            .decompress_vec(rest, &mut data, FlushDecompress::Sync)
            .map_err(|_| broken(NOT_TEXT))?;
        if data.len() > LARGEST_RECEIVED {
            return Err(broken(TOO_BIG));
        }
        // Room left means that nothing more was there to write.
        if status == Status::StreamEnd || data.len() < data.capacity() {
            return Ok(data);
        }
        data.reserve(data.len());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";

    fn asked(changes: &[(HeaderName, &str)]) -> Result<HeaderMap, Box<dyn std::error::Error>> {
        let mut headers = HeaderMap::new();
        headers.insert(UPGRADE, "WebSocket".parse()?);
        headers.insert(SEC_WEBSOCKET_KEY, KEY.parse()?);
        headers.insert(SEC_WEBSOCKET_VERSION, "13".parse()?);
        for (name, value) in changes {
            headers.insert(name, value.parse()?);
        }
        Ok(headers)
    }

    #[test]
    fn browsers_are_answered() -> Result<(), Box<dyn std::error::Error>> {
        let chrome = "permessage-deflate; client_max_window_bits";
        for (offer, packs) in [
            (None, false),
            (Some(chrome), true),
            (Some("permessage-deflate"), true),
        ] {
            let offer: Vec<_> = offer
                .map(|it| (SEC_WEBSOCKET_EXTENSIONS, it))
                .into_iter()
                .collect();
            let mut answer = HeaderMap::new();
            Handshake::read(&asked(&offer)?)
                .ok_or("not taken")?
                .write(&mut answer);
            // The example of RFC 6455.
            assert_eq!(answer[SEC_WEBSOCKET_ACCEPT], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
            assert_eq!(answer.contains_key(SEC_WEBSOCKET_EXTENSIONS), packs);
        }
        Ok(())
    }

    #[test]
    fn the_rest_is_for_node() -> Result<(), Box<dyn std::error::Error>> {
        for change in [
            (UPGRADE, "h2c"),
            (SEC_WEBSOCKET_KEY, "short"),
            (SEC_WEBSOCKET_VERSION, "8"),
            (SEC_WEBSOCKET_PROTOCOL, "chat"),
            (SEC_WEBSOCKET_EXTENSIONS, "bbf-usp-protocol"),
            (
                SEC_WEBSOCKET_EXTENSIONS,
                "permessage-deflate; server_max_window_bits=10",
            ),
            (
                SEC_WEBSOCKET_EXTENSIONS,
                "permessage-deflate; client_max_window_bits=10",
            ),
            (
                SEC_WEBSOCKET_EXTENSIONS,
                "permessage-deflate; client_max_window_bits; client_max_window_bits",
            ),
        ] {
            assert!(Handshake::read(&asked(&[change])?).is_none());
        }
        assert!(Handshake::read(&HeaderMap::new()).is_none());
        Ok(())
    }

    #[tokio::test]
    async fn pieces_make_one_message() -> Result<(), Box<dyn std::error::Error>> {
        let texts = [
            r#"{"a":"#.to_owned(),
            "é✓ diazo ".repeat(20_000),
            "}".to_owned(),
        ];
        let pieces: Vec<_> = texts
            .iter()
            .map(|text| Arc::new(Piece::new(text.clone().into())))
            .collect();
        let shared = Arc::clone(&pieces[1]);
        for pieces in [pieces, vec![shared]] {
            let message = Message::new(pieces);
            let mut sent = Vec::new();
            message.send(&mut sent, true).await?;
            // Past 65535 bytes the size is on 64 bits, here it fits in 16.
            assert_eq!(sent[..2], [FIN | IS_PACKED | TEXT, 126]);
            let text = unpack(sent[4..].to_vec()).map_err(|_| "not unpacked")?;
            let expected: Vec<u8> = message.0.iter().flat_map(|it| it.text.to_vec()).collect();
            assert!(text == expected);
        }
        Ok(())
    }

    #[tokio::test]
    async fn sizes_are_written_the_shortest_way() -> io::Result<()> {
        for (size, head) in [
            (125, vec![0x81, 125]),
            (126, vec![0x81, 126, 0, 126]),
            (65_535, vec![0x81, 126, 0xff, 0xff]),
            (65_536, vec![0x81, 127, 0, 0, 0, 0, 0, 1, 0, 0]),
        ] {
            let message = Message::new(vec![Arc::new(Piece::new(vec![b' '; size].into()))]);
            let mut sent = Vec::new();
            message.send(&mut sent, false).await?;
            assert_eq!(sent[..head.len()], head);
            assert_eq!(sent.len(), head.len() + size);
        }
        Ok(())
    }

    #[test]
    fn a_small_message_cannot_become_a_huge_one() -> io::Result<()> {
        let bomb = pack(&vec![0; LARGEST_RECEIVED + 1])?;
        assert!(bomb.len() < 10_000);
        let Err(Ended::Broken(goodbye)) = unpack(bomb.to_vec()) else {
            panic!("accepted");
        };
        assert_eq!(goodbye, Goodbye::new(TOO_BIG, b""));
        Ok(())
    }
}
