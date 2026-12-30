# 0022. Keep a small TypeScript render worker to drive Chromium

One architecture decision for Diazo. Read by anyone, human or agent, about to change how thumbnails, screenshots, PDF and image exports or motion renders reach Chromium.

## Status

Proposed, updated 2026-12-30.

## Context

Screenshots, thumbnails, PDF and image exports and motion renders all use one shared headless Chromium. Today Node drives it through `puppeteer-core`: [server/renderBrowser.ts](../../server/renderBrowser.ts) owns the browser lifecycle, [server/screenshot.ts](../../server/screenshot.ts) loads a frame and captures it, [server/pdfExport.ts](../../server/pdfExport.ts) prints pages, [server/motionRender.ts](../../server/motionRender.ts) renders video jobs, and [server/publicUrl.ts](../../server/publicUrl.ts) guards every request a frame makes.

The backend is moving to Rust one route at a time ([ADR 0017](0017-try-rust-for-the-backend-one-route-at-a-time.md), amended by [0019](0019-let-rust-write-with-one-owner-per-open-canvas.md)) and the Express server disappears at DIA-70. DIA-64 asks whether these renders should be driven from Rust directly (CDP or a browser crate) or by keeping a small TypeScript worker that drives Chromium and is called by Rust.

The current driver does more than launching a browser:

- **Network isolation.** `guardPublicPageRequests` intercepts every http(s) request from frame HTML, checks the hostname and every resolved address against IPv4/IPv6 blocklists, and fulfils the request through a connection pinned to the approved addresses in Node, so a DNS rebind cannot reach a private address after the check. Redirects are checked per hop, bodies are capped (10 MB per resource, 50 MB per page), a CSP header blocks subframes, workers and objects, `ws://` and `wss://` are blocked, `/a/` assets are served locally and only the Google Fonts origins go direct. A hosted browser declared isolated (`REMOTE_BROWSER_URL` + `REMOTE_BROWSER_ISOLATED`) is the one exception.
- **Same images, web fonts included.** Every frame loads at scale 1, waits for the page's web fonts (`renderFonts.ts`, 3 s cap), then switches to the output scale and waits again before capture; thumbnails may settle early once the page is painted and still.
- **Lifecycle.** `renderBrowser.ts` bounds concurrent pages (4, background 2), queues with a 30 s timeout, kills a browser that cannot open a page within 15 s, probes a browser after a browser-like failure, retries once on a fresh launch, leases a page for 120 s and recycles the browser after 500 pages or one hour. It exists because the shared browser wedged for two hours on 2026-11-05.
- **Remote browser.** The same code connects to a remote Chrome over CDP (`wss://`, Bearer token) and closes an idle billed session after 30 s.
- **Motion.** A server render opens the app's `/c/<id>/motion-render` harness under the same request guard, with a render-scoped cookie, seeks and encodes each frame in the page (WebCodecs or PNG sequence) and muxes zip or webm in Node.

That stack is about 3,130 lines across ten modules (`renderBrowser.ts` 598, `screenshot.ts` 642, `publicUrl.ts` 326, `pdfExport.ts` 203, `motionRender.ts` 498, `previews.ts` 221, `thumbs.ts` 435, `layerExport.ts` 146, `renderLimits.ts` 37, `renderFonts.ts` 28), covered by about 2,540 lines of tests in `tests/publicUrl.test.ts`, `renderBrowser.test.ts`, `browserLifetime.test.ts`, `renderFonts.test.ts`, `pdfExport.test.ts`, `motionServerRender.test.ts`, `thumbs.test.ts`, `layerExport.test.ts`, `renderLocalAssets.test.ts`, `websiteAccess.test.ts` and `previewSettle.test.ts`. The Docker image already ships Node 22 and Chromium for them.

## Measurement

Two prototypes in [benchmarks/render](../../benchmarks/render/README.md) render the same fixtures on the same Mac, Chrome 159.0.8154.113, Node 24.24.0, Rust 1.91.0, macOS 26.3 (Apple M4 Pro, 12 cores, 24 GB, shared machine, load average 6.5 to 10.4 during the runs). Nothing here is production code or enabled by default.

- **Rust driving Chromium.** `benchmarks/render/driver/` launches Chrome itself, connects over CDP WebSocket and sends `Target.createBrowserContext`, `Page.setDocumentContent`, `Runtime.evaluate`, `Page.captureScreenshot`, `Page.printToPDF` directly. 877 lines, 44 crates in `Cargo.lock` (`tungstenite`, `serde_json`, `base64`, `sha2` and their dependencies).
- **TypeScript worker.** `benchmarks/render/worker.ts` (315 lines) keeps one Chromium through `puppeteer-core`, reuses `server/renderBrowser.ts`, `server/publicUrl.ts` and `server/renderFonts.ts` unchanged and answers loopback HTTP. A small Rust client (`render-bench client`) spawns it, calls it and measures the round trip.

Each render gets a fresh browser context and page, as in production. Fixtures: a 640×400 card (local only), a 1280×800 poster whose text uses an embedded Geist WOFF2 web font, and a 640×360 canvas animation captured as 24 PNG frames. Protocol and commands: [benchmarks/render/README.md](../../benchmarks/render/README.md). Raw results: [2026-12-30-mac-m4-pro.json](../../benchmarks/render/results/2026-12-30-mac-m4-pro.json). Two alternating rounds of 8 measured iterations per operation.

**Cold start to first 640×400 JPEG**

| Step            | Rust driving Chromium | TypeScript worker                   |
| --------------- | --------------------- | ----------------------------------- |
| Process ready   | binary starts         | 212 to 217 ms (`node --import tsx`) |
| Chromium launch | 265 to 289 ms         | inside the first render             |
| First render    | 183 to 224 ms         | 414 to 487 ms (includes launch)     |
| Total           | 448 to 513 ms         | 631 to 699 ms                       |

**Warm renders (median, p90 in parentheses)**

| Operation (fresh context per render)       | Rust driving Chromium | TypeScript worker                             |
| ------------------------------------------ | --------------------- | --------------------------------------------- |
| Thumbnail JPEG 640×400                     | 154 ms (161)          | 147 ms (152)                                  |
| Screenshot PNG 1280×800, web font embedded | 305 ms (310)          | 282 ms (336)                                  |
| Image PNG 2× (2560×1600)                   | 458 ms (467)          | 471 ms (542)                                  |
| PDF 1280×800, one page                     | 252 ms (260)          | 257 ms (303)                                  |
| Motion PNG sequence, 24 frames 640×360     | 256 ms (285)          | 272 ms (283)                                  |
| Loopback `POST /ping` through the worker   | —                     | 0.12 ms median, 0.22 p90, 0.97 max (60 calls) |

**Memory, CPU, code**

- Peak process RSS: Rust driver 9.0 to 9.9 MB; TypeScript worker 126.3 to 136.9 MB (Node 24 with `tsx`; about 107 MB idle). Whole process tree peaks at 869 to 914 MB (Rust) and 767 to 851 MB (worker); Chromium alone takes 645 to 905 MB and moves the total more than the driver does. The worker adds about 130 MB steady per server.
- CPU for the same 46-render run: 44 to 46 CPU-seconds on both (one worker run reached 78.9 under machine load); the work is in Chromium.
- The Rust prototype covers only the happy paths of the five operations. It has no request guard, no gate, lease, health probe, retry, recycle or process-tree kill, no remote browser, no layer/clip/SVG capture, no motion WebCodecs, muxer or zip, no multi-page PDF merge and no Windows path or browser discovery. The worker prototype keeps all of those in the existing TypeScript modules.

**Same frames, same pixels (criterion 2)**

| Output                                    | Rust prototype against worker prototype                                                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Thumbnail JPEG 640×400                    | byte-identical (same SHA-256 in every run)                                                                                                                         |
| Motion PNG sequence, 24 frames            | byte-identical for all 24 frames                                                                                                                                   |
| PDF 1280×800                              | same page, size and fonts; bytes differ only in the 2 timestamp digits                                                                                             |
| Screenshot PNG 1280×800 with the web font | byte-identical in the parity run; across separate sessions the same driver can flip pixels by at most 1/255 (mean 0.007/255), observed between worker sessions too |
| Image PNG 2× (2560×1600)                  | at most 1/255 different on 53 pixels of 4,096,000 in the parity run                                                                                                |

The web-font wait ran in both prototypes on the embedded WOFF2; the existing late linked-stylesheet test (`tests/renderFonts.test.ts`) passes (see below).

**Private network (criterion 3)**

A fixture page embeds `<img src="http://127.0.0.1:8792/probe.png">` and a local HTTP server counts hits. Through the guarded worker, 0 of 3 requests reach the server. Through the Rust prototype, which has no guard, 3 of 3 do. The worker needs no new protection for this criterion; the Rust option would have to port `publicUrl.ts` (326 lines) and its tests (212 lines in `publicUrl.test.ts` alone), plus the isolated remote-provider case.

## Decision

**Screenshots, thumbnails, PDF and image exports and motion renders move off Express by keeping one render worker written in TypeScript that exclusively owns headless Chromium through `puppeteer-core`. The Rust server calls that worker over a local transport; it never launches or drives Chromium itself.**

- **The worker is a sidecar process, not a web server.** It exposes a narrow render protocol over a local Unix socket (or loopback with a per-start secret): render frame or library HTML to PNG, JPEG or layer SVG and clip; render frames to one PDF; run a motion job (harness URL, render-scoped grant, asset result); health and version. It has no Express routes, no sessions and no database. The Rust server decides who may render, reads the rows, stores assets and answers HTTP.
- **The worker owns the browser and every rule around it.** It keeps `renderBrowser.ts`, `publicUrl.ts`, `renderFonts.ts`, `renderLimits.ts`, `screenshot.ts`, `pdfExport.ts`, `motionRender.ts` and the thumbnail/preview helpers as they are today: browser gate, queue, lease, health probe, recycle, remote browser, mandatory request guard, font wait and settle, motion harness capture and muxing. The guard is always on; no render option can disable it or raise its limits. The worker is never exposed publicly.
- **The worker does not leak its implementation.** Its protocol is language-neutral (JSON metadata and binary bodies), so a later Rust implementation of the same protocol can replace it without touching the server (last sub-issue).
- **Nothing changes in this decision's pull request.** The server keeps rendering through Node as today; each sub-issue below moves one part behind the worker, off by default until a route flips.
- **Out of scope:** browser-side exports drawn by the web app (`src/lib/frameRaster.ts`), the editor runtime, and the routes that have their own tickets (website import and resident frame checks reuse the worker when they move).

## Alternatives rejected

- **Drive Chromium directly from Rust over CDP or a browser crate.** Rejected: measured no speed gain (warm medians within noise, 0.12 ms per call, cold start equal or worse) while giving up the 326-line pinned-DNS request guard and its tests (the unguarded prototype let 3 of 3 private requests through), the 598-line browser lifecycle and watchdog, remote browser support, font settling and the motion harness, and adding a second driver to keep in pixel parity. The prototype reaches the happy paths only, in 877 lines and 44 crates before any of that work.
- **Keep Express and its render endpoints.** Rejected: DIA-71 removes Express; the worker is a local sidecar with no HTTP app surface, sessions or routes, and the Rust server owns the HTTP API.
- **Port the driver to Rust behind a flag while keeping the worker.** Rejected for now: two browser stacks to maintain and prove pixel-identical with no user-visible gain. The worker protocol leaves this possible later as one isolated change.
- **Use only a hosted remote browser.** Rejected: self-hosted and offline instances need local Chromium, the app origin and its cookies stay private, and `REMOTE_BROWSER_URL` already remains an option inside the worker.

## Consequences

- Good: the security model (pinned-DNS guard, private ranges, body caps, CSP, blocked WebSockets), pixel behavior, font waiting and the browser watchdog carry over unchanged. `tests/publicUrl.test.ts`, `tests/renderBrowser.test.ts`, `tests/renderFonts.test.ts` and `tests/websiteAccess.test.ts` pass as they are (63 tests, run on 2026-12-30).
- Good: the Rust side stays thin (a local RPC client, supervision and timeouts) and Express is not needed for any render.
- Good: measured overhead is acceptable: 0.12 ms per call, about 130 MB RSS for the worker process, and 180 to 220 ms more on a cold start with the `tsx` prototype (a bundled worker or a pre-spawned process reduces the spawn part).
- Bad: **a Node runtime stays in the server package after Express is gone.** The Docker image already ships Node 22 (`node:22-slim`) and Chromium; other targets would ship a bundled worker executable per platform (macOS, Linux, Windows) or keep Node alongside Chromium. The server is therefore not 100 % Rust until the worker is replaced, which conflicts with the end target of DIA-72.
- Bad: two processes to supervise, version and update; a worker crash drops in-flight renders (the Rust side answers 503 and retries); the worker protocol needs its own version handshake and tests.
- Bad: the worker becomes a second deployable with its own pixel-parity and network-guard test matrix in CI.
- Bad: exact byte parity across two different Chromium drivers was not observed on every output (1/255 rounding on some pixels); keeping one driver avoids maintaining two rasterization paths.

**Confidence: medium.** Revisit if (a) shipping the worker on each target proves costly or blocked, (b) a maintained Rust stack covers pinned-DNS interception, browser lifecycle and remote CDP with tests, or (c) worker cold start or memory hurts local installs. The last sub-issue below is the decision gate.

## Verification of the other two criteria

- **Same images, web fonts included.** Reused unchanged in the worker (`renderFonts.ts`, the load/settle/viewport sequence in `screenshot.ts`, `pdfExport.ts`), with `tests/renderFonts.test.ts` passing (late linked stylesheet, tall page, layer SVG, PDF) and the parity run above: JPEG and motion byte-identical, PDF identical except timestamp, PNG at most 1/255 apart. This slice proves representative fixtures and code reuse; an exhaustive pixel-parity suite across fonts, layers, SVG, PDF merge and motion webm is sub-issue 2 and is not yet run. It is not claimed for the Rust-driver option.
- **A frame cannot reach the private network.** The existing guard and its tests pass unchanged (63/63 across guard, lifecycle, fonts and website access). The prototype check shows 0 of 3 private requests reaching a local server through the guarded worker against 3 of 3 for the unguarded Rust prototype. A full guard matrix through the worker process (private and link-local IPs, DNS rebinding, redirects, WebSockets, body caps, `/a/` assets, Google Fonts allowance, isolated remote browser) is sub-issue 2 and is not yet automated through the worker socket; it is not claimed for the Rust-driver option.

## Sub-issues proposed for DIA-64 (for Linear, not created by this change)

1. **Extract the Chromium render worker and its local protocol.** Move the browser modules into a worker entrypoint; define the socket/stdio protocol (image, layer SVG, PDF, motion job, health, version), per-start authentication, structured errors and render limits; no server route changed yet.
2. **Add the worker pixel-parity and network-guard test suite.** Run the fixture matrix (static and late web fonts, tall pages, layers, PDF, motion pngseq and webm) through the worker on Linux and macOS; document the <= 1/255 rounding tolerance; move the guard tests (private IPs, DNS rebinding, redirects, WebSockets, body caps) through the worker socket.
3. **Serve images and thumbnails through the worker from Rust.** Rust client and supervision (spawn, health, restart, timeouts, 503), move `/i/` image renders and thumbnail refreshes off Node behind the guard, with parity tests against the Node route.
4. **Serve screenshots and PDF exports through the worker from Rust.** Move MCP screenshots, layer exports and `/api/canvases/:id/export.pdf` (multi-frame PDF merge, rate limits, download names) with route parity tests.
5. **Run motion renders through the worker from Rust.** Move job claiming, render-scoped grants, harness URL, asset storage and failure reporting; compare pngseq and webm outputs.
6. **Package and supervise the render worker on every target.** Bundle the worker (or declare the Node runtime requirement), add the Docker image step, macOS/Linux/Windows launch, version handshake, health check and update path; update `docs/RELEASE.md` and `docs/TECHSTACK.md`.
7. **Decision gate: replace the TypeScript worker with a Rust driver.** Measure the operating cost of sub-issues 1 to 6 (cold start, memory, packaging, flaky renders). Reopen only if it outweighs porting the guard and lifecycle; otherwise close and keep the worker.

## Links

- [ADR 0017: try Rust for the backend, one route at a time](0017-try-rust-for-the-backend-one-route-at-a-time.md)
- [ADR 0019: let Rust write to Postgres, with one owner per open canvas](0019-let-rust-write-with-one-owner-per-open-canvas.md)
- [Render driver benchmark: protocol, fixtures, commands and raw results](../../benchmarks/render/README.md)
