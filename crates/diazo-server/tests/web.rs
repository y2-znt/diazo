use std::{error::Error, fs, path::PathBuf};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri, header},
    response::Response,
};
use diazo_server::web::Web;
use http_body_util::BodyExt;

const BYTES: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
const ASSET: &str = "0123456789abcdefghijklmnopqrstuvwxyz";

fn dist(test: &str) -> Result<PathBuf, Box<dyn Error>> {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("web-{test}"));
    let _ = fs::remove_dir_all(&root);
    let dist = root.join("dist");
    fs::create_dir_all(dist.join("assets/sub"))?;
    fs::create_dir_all(dist.join("assets/.vite"))?;
    fs::write(
        dist.join("index.html"),
        "<!doctype html><title>Diazo</title>",
    )?;
    fs::write(dist.join("favicon.ico"), b"\0\0\x01\0ico")?;
    fs::create_dir_all(dist.join("api"))?;
    fs::write(dist.join("api/shadow.js"), b"a file under a Node route")?;
    fs::write(dist.join("private.js"), b"private")?;
    fs::write(dist.join("assets/app-Ab12.js"), ASSET)?;
    fs::write(dist.join("assets/style-Cd34.css"), BYTES)?;
    fs::write(dist.join("assets/empty.js"), b"")?;
    fs::write(dist.join("assets/sub/nested.js"), b"nested")?;
    fs::write(dist.join("assets/.hidden.js"), b"hidden")?;
    fs::write(dist.join("assets/.vite/manifest.json"), b"{}")?;
    fs::write(dist.join("assets/tone.mp3"), b"mp3")?;
    fs::write(dist.join("assets/big-Ab12.js"), vec![b'x'; 1024 * 1024 + 1])?;
    fs::write(root.join("outside.js"), b"outside")?;
    Ok(dist)
}

async fn ask(
    web: &Web,
    method: &Method,
    path: &str,
    headers: &[(&str, &str)],
) -> Result<Option<Response>, Box<dyn Error>> {
    let uri: Uri = path.parse()?;
    let mut map = HeaderMap::new();
    for (name, value) in headers {
        map.append(
            header::HeaderName::from_bytes(name.as_bytes())?,
            header::HeaderValue::from_str(value)?,
        );
    }
    Ok(web.answer(method, &uri, &map).await)
}

async fn body(response: Response) -> Result<Vec<u8>, Box<dyn Error>> {
    Ok(response.into_body().collect().await?.to_bytes().to_vec())
}

#[tokio::test]
async fn the_shell_and_public_files_open_the_apps() -> Result<(), Box<dyn Error>> {
    let web = Web::new(dist("shell")?, "https://diazo.test", true);
    for path in [
        "/",
        "/index.html",
        "/c/canvas-1",
        "/c/canvas-1/proto",
        "/desktop/signin",
        "/desktop/handoff",
        "/oauth/consent",
        "/settings/account",
        "/admin",
    ] {
        let response = ask(&web, &Method::GET, path, &[])
            .await?
            .ok_or_else(|| format!("{path} should be ours"))?;
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/html; charset=UTF-8",
            "{path}"
        );
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "public, max-age=0",
            "{path}"
        );
        assert_eq!(
            body(response).await?,
            b"<!doctype html><title>Diazo</title>",
            "{path}"
        );
    }
    let icon = ask(&web, &Method::GET, "/favicon.ico", &[])
        .await?
        .expect("the desktop opens on /favicon.ico");
    assert_eq!(icon.status(), StatusCode::OK);
    assert_eq!(icon.headers()[header::CONTENT_TYPE], "image/x-icon");
    assert_eq!(icon.headers()[header::CACHE_CONTROL], "public, max-age=0");
    assert_eq!(body(icon).await?, b"\0\0\x01\0ico");
    Ok(())
}

#[tokio::test]
async fn built_assets_are_immutable_and_byte_for_byte() -> Result<(), Box<dyn Error>> {
    let web = Web::new(dist("assets")?, "https://diazo.test", true);
    let response = ask(&web, &Method::GET, "/assets/app-Ab12.js", &[])
        .await?
        .expect("an asset");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/javascript; charset=UTF-8"
    );
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
    assert_eq!(response.headers()[header::ACCEPT_RANGES], "bytes");
    assert_eq!(
        response.headers()[header::CONTENT_LENGTH],
        ASSET.len().to_string()
    );
    let tag = response.headers()[header::ETAG].to_str()?.to_owned();
    let modified = response.headers()[header::LAST_MODIFIED]
        .to_str()?
        .to_owned();
    assert_eq!(body(response).await?, ASSET.as_bytes());

    let head = ask(&web, &Method::HEAD, "/assets/app-Ab12.js", &[])
        .await?
        .expect("a head");
    assert_eq!(head.status(), StatusCode::OK);
    assert_eq!(
        head.headers()[header::CONTENT_LENGTH],
        ASSET.len().to_string()
    );
    assert!(body(head).await?.is_empty());

    let not_modified = ask(
        &web,
        &Method::GET,
        "/assets/app-Ab12.js",
        &[("if-none-match", &tag)],
    )
    .await?
    .expect("a 304");
    assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(not_modified.headers()[header::ETAG], tag);
    assert_eq!(not_modified.headers()[header::LAST_MODIFIED], modified);
    assert_eq!(
        not_modified.headers()[header::CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
    assert!(not_modified.headers().get(header::CONTENT_TYPE).is_none());
    assert!(body(not_modified).await?.is_empty());

    let by_date = ask(
        &web,
        &Method::GET,
        "/assets/app-Ab12.js",
        &[("if-modified-since", &modified)],
    )
    .await?
    .expect("a 304 by date");
    assert_eq!(by_date.status(), StatusCode::NOT_MODIFIED);

    let head_not_modified = ask(
        &web,
        &Method::HEAD,
        "/assets/app-Ab12.js",
        &[("if-none-match", &tag)],
    )
    .await?
    .expect("a HEAD 304");
    assert_eq!(head_not_modified.status(), StatusCode::NOT_MODIFIED);
    assert!(
        head_not_modified
            .headers()
            .get(header::CONTENT_LENGTH)
            .is_none()
    );

    let range = ask(
        &web,
        &Method::GET,
        "/assets/app-Ab12.js",
        &[("range", "bytes=2-5")],
    )
    .await?
    .expect("a range");
    assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(range.headers()[header::CONTENT_RANGE], "bytes 2-5/36");
    assert_eq!(range.headers()[header::CONTENT_LENGTH], "4");
    assert_eq!(body(range).await?, b"2345");

    let packed = ask(
        &web,
        &Method::GET,
        "/assets/app-Ab12.js",
        &[("accept-encoding", "br, gzip")],
    )
    .await?
    .expect("an asset");
    assert!(packed.headers().get(header::CONTENT_ENCODING).is_none());
    assert_eq!(body(packed).await?, ASSET.as_bytes());

    let nested = ask(&web, &Method::GET, "/assets/sub/nested.js", &[])
        .await?
        .expect("a nested asset");
    assert_eq!(body(nested).await?, b"nested");
    let encoded = ask(&web, &Method::GET, "/assets/%61pp-Ab12.js", &[])
        .await?
        .expect("an encoded asset");
    assert_eq!(body(encoded).await?, ASSET.as_bytes());
    Ok(())
}

#[tokio::test]
async fn missing_and_hidden_assets_are_not_found() -> Result<(), Box<dyn Error>> {
    let web = Web::new(dist("missing")?, "https://diazo.test", true);
    for path in [
        "/assets/missing.js",
        "/assets/.hidden.js",
        "/assets/app-Ab12.js.gz",
    ] {
        let response = ask(&web, &Method::GET, path, &[])
            .await?
            .ok_or_else(|| format!("{path} should be a 404 from us"))?;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/plain; charset=utf-8",
            "{path}"
        );
        assert_eq!(body(response).await?, b"Not Found", "{path}");
    }
    let empty = ask(&web, &Method::GET, "/assets/empty.js", &[])
        .await?
        .expect("an empty asset exists");
    assert_eq!(empty.status(), StatusCode::OK);
    assert_eq!(empty.headers()[header::CONTENT_LENGTH], "0");
    assert_eq!(body(empty).await?, b"");
    let head = ask(&web, &Method::HEAD, "/assets/missing.js", &[])
        .await?
        .expect("a 404 head");
    assert_eq!(head.status(), StatusCode::NOT_FOUND);
    assert_eq!(head.headers()[header::CONTENT_LENGTH], "9");
    assert!(body(head).await?.is_empty());

    for path in [
        "/assets/..%2Foutside.js",
        "/assets/sub/..%2F..%2Fprivate.js",
        "/assets/%zz",
        "/assets/%",
        "/assets/sub",
        "/ASSETS/app-Ab12.js",
        "/%61ssets/app-Ab12.js",
        "/c/../private.js",
        "/assets/tone.mp3",
    ] {
        assert!(
            ask(&web, &Method::GET, path, &[]).await?.is_none(),
            "{path} goes to Node"
        );
    }
    let range_cases: &[&[(&str, &str)]] = &[
        &[("range", "bytes=0-1,4-5")],
        &[("range", "bytes=99-")],
        &[("range", "bytes=-999")],
        &[("range", "bytes=0-3"), ("if-range", "\"tag\"")],
        &[("if-match", "\"other\"")],
        &[("if-unmodified-since", "Sun, 20 Dec 2026 10:11:11 GMT")],
    ];
    for headers in range_cases {
        assert!(
            ask(&web, &Method::GET, "/assets/app-Ab12.js", headers)
                .await?
                .is_none(),
            "{headers:?} go to Node"
        );
    }

    let manifest = ask(&web, &Method::GET, "/assets/.vite/manifest.json", &[])
        .await?
        .expect("a dot directory asset");
    assert_eq!(manifest.status(), StatusCode::OK);
    assert_eq!(
        manifest.headers()[header::CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
    assert_eq!(body(manifest).await?, b"{}");

    let large = ask(&web, &Method::GET, "/assets/big-Ab12.js", &[]).await?;
    assert!(large.is_none(), "a GET above one MiB streams through Node");
    let head = ask(&web, &Method::HEAD, "/assets/big-Ab12.js", &[])
        .await?
        .expect("HEAD needs no body");
    assert_eq!(head.status(), StatusCode::OK);
    assert_eq!(
        head.headers()[header::CONTENT_LENGTH],
        (1024 * 1024 + 1).to_string()
    );
    let part = ask(
        &web,
        &Method::GET,
        "/assets/big-Ab12.js",
        &[("range", "bytes=0-3")],
    )
    .await?
    .expect("a small range needs little memory");
    assert_eq!(part.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(body(part).await?, b"xxxx");
    Ok(())
}

#[tokio::test]
async fn crawler_files_are_served_in_every_environment() -> Result<(), Box<dyn Error>> {
    let web = Web::new(dist("crawlers")?, "https://diazo.test/", false);
    let robots = ask(&web, &Method::GET, "/robots.txt", &[])
        .await?
        .expect("robots");
    assert_eq!(robots.status(), StatusCode::OK);
    assert_eq!(
        robots.headers()[header::CONTENT_TYPE],
        "text/plain; charset=utf-8"
    );
    assert_eq!(
        body(robots).await?,
        b"User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /c/\n\nSitemap: https://diazo.test/sitemap.xml\n"
    );
    let sitemap = ask(&web, &Method::GET, "/sitemap.xml", &[])
        .await?
        .expect("sitemap");
    assert_eq!(
        sitemap.headers()[header::CONTENT_TYPE],
        "application/xml; charset=utf-8"
    );
    let tag = sitemap.headers()[header::ETAG].to_str()?.to_owned();
    assert_eq!(
        body(sitemap).await?,
        b"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n  <url><loc>https://diazo.test/</loc></url>\n</urlset>\n"
    );
    let fresh = ask(
        &web,
        &Method::GET,
        "/sitemap.xml",
        &[("if-none-match", &tag)],
    )
    .await?
    .expect("a 304");
    assert_eq!(fresh.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(fresh.headers()[header::ETAG], tag);
    assert!(body(fresh).await?.is_empty());

    // Development has no built client to serve, as on Node.
    for path in ["/", "/c/x", "/assets/app-Ab12.js", "/favicon.ico"] {
        assert!(
            ask(&web, &Method::GET, path, &[]).await?.is_none(),
            "{path} is Node's in development"
        );
    }
    Ok(())
}

#[tokio::test]
async fn only_the_apps_paths_get_the_shell() -> Result<(), Box<dyn Error>> {
    let web = Web::new(dist("routes")?, "https://diazo.test", true);
    for path in [
        "/unknown",
        "/api/me",
        "/mcp",
        "/healthz",
        "/healthz/store",
        "/INTERNAL/x",
        "/favicon.ico",
        "/robots.txt/",
    ] {
        let answer = ask(&web, &Method::GET, path, &[]).await?;
        if path == "/favicon.ico" {
            assert!(answer.is_some(), "the public file");
        } else {
            assert!(answer.is_none(), "{path} stays with Node");
        }
    }
    assert!(
        ask(&web, &Method::POST, "/assets/app-Ab12.js", &[])
            .await?
            .is_none()
    );
    let shadow = ask(&web, &Method::GET, "/api/shadow.js", &[]).await?;
    assert!(shadow.is_none(), "a dist file must not shadow Node");
    Ok(())
}
