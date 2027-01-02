//! Outbound HTTP(S) calls to other services, with rustls for TLS (DIA-65).
//! One request with its own timeout: no redirect is followed, and the answer
//! is kept up to a limit. The roots are Mozilla's, embedded in webpki-roots,
//! like the Postgres connection's.

use std::{error::Error, sync::Arc, time::Duration};

use axum::body::Body;
use hyper::{
    Method, Request, StatusCode,
    header::{HeaderName, HeaderValue, LOCATION},
};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioTimer},
};
use tokio::time::timeout;

type Failure = Box<dyn Error + Send + Sync>;

#[allow(deprecated)]
pub(crate) fn ring_provider() -> rustls::crypto::CryptoProvider {
    rustls::crypto::ring::default_provider()
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const IDLE_TIMEOUT: Duration = Duration::from_secs(3);
const LARGEST_ANSWER: usize = 8 * 1024 * 1024;

#[derive(Clone)]
pub(crate) struct Outbound {
    client: Client<HttpsConnector<HttpConnector>, Body>,
}

pub(crate) struct Answer {
    pub(crate) status: StatusCode,
    pub(crate) body: Vec<u8>,
    /// The `Location` header, when the service asks to go elsewhere.
    pub(crate) location: Option<String>,
}

/// The Mozilla roots, embedded in webpki-roots, with ring for TLS.
pub(crate) fn webpki_config() -> Result<Arc<rustls::ClientConfig>, Failure> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    client_config(roots)
}

pub(crate) fn client_config(
    roots: rustls::RootCertStore,
) -> Result<Arc<rustls::ClientConfig>, Failure> {
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(ring_provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(config))
}

impl Outbound {
    pub(crate) fn new() -> Result<Self, Failure> {
        Self::with_connect_timeout(CONNECT_TIMEOUT)
    }

    pub(crate) fn with_connect_timeout(connect_timeout: Duration) -> Result<Self, Failure> {
        let mut connector = HttpConnector::new();
        connector.enforce_http(false);
        connector.set_nodelay(true);
        connector.set_connect_timeout(Some(connect_timeout));
        let https = HttpsConnectorBuilder::new()
            .with_tls_config((*webpki_config()?).clone())
            .https_or_http()
            .enable_http1()
            .wrap_connector(connector);
        Ok(Self {
            client: Client::builder(TokioExecutor::new())
                .pool_timer(TokioTimer::new())
                .pool_idle_timeout(IDLE_TIMEOUT)
                .build(https),
        })
    }

    #[cfg(test)]
    fn with_roots(roots: rustls::RootCertStore) -> Result<Self, Failure> {
        let config = (*client_config(roots)?).clone();
        let mut connector = HttpConnector::new();
        connector.enforce_http(false);
        connector.set_nodelay(true);
        connector.set_connect_timeout(Some(CONNECT_TIMEOUT));
        let https = HttpsConnectorBuilder::new()
            .with_tls_config(config)
            .https_or_http()
            .enable_http1()
            .wrap_connector(connector);
        Ok(Self {
            client: Client::builder(TokioExecutor::new())
                .pool_timer(TokioTimer::new())
                .pool_idle_timeout(IDLE_TIMEOUT)
                .build(https),
        })
    }

    /// The response status without reading its body, for a caller that
    /// cancels it like `fetch` does with a manual redirect.
    pub(crate) async fn status(
        &self,
        method: Method,
        url: &str,
        headers: &[(&str, &str)],
        body: Option<&[u8]>,
        limit: Duration,
    ) -> Result<StatusCode, Failure> {
        let run = async {
            let mut builder = Request::builder().method(method).uri(url);
            for (name, value) in headers {
                builder = builder.header(
                    HeaderName::from_bytes(name.as_bytes())?,
                    HeaderValue::from_str(value)?,
                );
            }
            let payload = match body {
                Some(bytes) => Body::from(bytes.to_vec()),
                None => Body::empty(),
            };
            let response = self.client.request(builder.body(payload)?).await?;
            Ok::<_, Failure>(response.status())
        };
        match timeout(limit, run).await {
            Ok(result) => result,
            Err(_) => Err("no answer in time".into()),
        }
    }

    pub(crate) async fn send(
        &self,
        method: Method,
        url: &str,
        headers: &[(&str, &str)],
        body: Option<&[u8]>,
        limit: Duration,
    ) -> Result<Answer, Failure> {
        let run = async {
            let mut builder = Request::builder().method(method).uri(url);
            for (name, value) in headers {
                builder = builder.header(
                    HeaderName::from_bytes(name.as_bytes())?,
                    HeaderValue::from_str(value)?,
                );
            }
            let payload = match body {
                Some(bytes) => Body::from(bytes.to_vec()),
                None => Body::empty(),
            };
            let response = self.client.request(builder.body(payload)?).await?;
            let status = response.status();
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let bytes =
                axum::body::to_bytes(Body::new(response.into_body()), LARGEST_ANSWER).await?;
            Ok::<_, Failure>(Answer {
                status,
                body: bytes.to_vec(),
                location,
            })
        };
        match timeout(limit, run).await {
            Ok(result) => result,
            Err(_) => Err("no answer in time".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    use tokio_rustls::TlsAcceptor;

    use super::*;

    const CA: &[u8] = include_bytes!("../tests/fixtures/ca-cert.der");
    const CERT: &[u8] = include_bytes!("../tests/fixtures/localhost-cert.der");
    const KEY: &[u8] = include_bytes!("../tests/fixtures/localhost-key.der");

    async fn tls_server() -> Result<(u16, tokio::task::JoinHandle<()>), Failure> {
        let cert = CertificateDer::from(CERT.to_vec());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(KEY.to_vec()));
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(ring_provider()))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)?;
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let handle = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(mut tls) = acceptor.accept(stream).await else {
                        return;
                    };
                    let mut seen = Vec::new();
                    let mut chunk = [0_u8; 1024];
                    while let Ok(read) = tls.read(&mut chunk).await {
                        if read == 0 {
                            break;
                        }
                        seen.extend_from_slice(&chunk[..read]);
                        if seen.windows(4).any(|window| window == b"\r\n\r\n") {
                            break;
                        }
                    }
                    let body = b"{\"ok\":true,\"seen\":true}";
                    let head = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = tls.write_all(head.as_bytes()).await;
                    let _ = tls.write_all(body).await;
                    let _ = tls.shutdown().await;
                });
            }
        });
        Ok((port, handle))
    }

    #[tokio::test]
    async fn trusts_a_certificate_from_its_root_store_over_rustls() -> Result<(), Failure> {
        let (port, server) = tls_server().await?;
        let mut roots = rustls::RootCertStore::empty();
        roots.add(CertificateDer::from(CA.to_vec()))?;
        let outbound = Outbound::with_roots(roots)?;
        let url = format!("https://127.0.0.1:{port}/ping");
        let answer = outbound
            .send(
                Method::GET,
                &url,
                &[("accept", "application/json")],
                None,
                Duration::from_secs(5),
            )
            .await?;
        assert_eq!(answer.status, StatusCode::OK);
        assert_eq!(answer.body, b"{\"ok\":true,\"seen\":true}");
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn refuses_a_certificate_the_trusted_roots_do_not_know() -> Result<(), Failure> {
        let (port, server) = tls_server().await?;
        let outbound = Outbound::new()?;
        let url = format!("https://127.0.0.1:{port}/ping");
        let answer = outbound
            .send(Method::GET, &url, &[], None, Duration::from_secs(5))
            .await;
        assert!(
            answer.is_err(),
            "the self-signed certificate must not be trusted"
        );
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn times_out_a_server_that_never_answers() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let hold = tokio::spawn(async move {
            let mut sockets = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                sockets.push(stream);
            }
        });
        let outbound = Outbound::new()?;
        let url = format!("http://127.0.0.1:{port}/never");
        let answer = outbound
            .send(Method::GET, &url, &[], None, Duration::from_millis(150))
            .await;
        assert!(answer.is_err());
        hold.abort();
        Ok(())
    }
}
