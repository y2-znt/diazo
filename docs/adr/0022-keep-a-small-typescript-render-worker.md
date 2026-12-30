# 0022. Keep a small TypeScript render worker to drive Chromium

One architecture decision for Diazo. Read by anyone, human or agent, about to change how thumbnails, screenshots, PDF and image exports or motion renders reach Chromium.

## Status

Proposed, updated 2026-12-30. Amends [0019](0019-let-rust-write-with-one-owner-per-open-canvas.md) on the Node-free server target: a TypeScript render worker keeps a Node runtime beside the Rust server after Express is gone. If Yoni accepts this ADR, the 0019 row in [docs/adr/README.md](README.md) is updated to cite 0022.

## Context

Screenshots, thumbnails, PDF and image exports and motion renders all use one shared headless Chromium. Today Node drives it through `puppeteer-core`: [server/renderBrowser.ts](../../server/renderBrowser.ts) owns the browser lifecycle, [server/screenshot.ts](../../server/screenshot.ts) loads a frame and captures it, [server/pdfExport.ts](../../server/pdfExport.ts) prints pages, [server/motionRender.ts](../../server/motionRender.ts) renders video jobs, and [server/publicUrl.ts](../../server/publicUrl.ts) guards every request a frame makes.

The backend is moving to Rust one route at a time ([ADR 0017](0017-try-rust-for-the-backend-one-route-at-a-time.md), amended by [0019](0019-let-rust-write-with-one-owner-per-open-canvas.md)) and the Express server disappears at DIA-70. ADR 0019 says the server ends "in Rust only" and that the goal is "a server without Node". DIA-64 asks whether these renders should be driven from Rust directly (CDP or a browser crate) or by keeping a small TypeScript worker that drives Chromium and is called by Rust. Keeping a TypeScript worker keeps a Node runtime in the server package, so this decision amends 0019's Node-free target; the rest of 0019 (Postgres writes, canvas ownership, the 503 gate) is unchanged.

The current driver does more than launching a browser:

- **Network isolation.** `guardPublicPageRequests` intercepts every http(s) request from frame HTML, checks the hostname and every resolved address against IPv4/IPv6 blocklists, and fulfils the request through a connection pinned to the approved addresses in Node, so a DNS rebind cannot reach a private address after the check. Redirects are checked per hop, bodies are capped (10 MB per resource, 50 MB per page), a CSP header blocks subframes, workers and objects, `ws://` and `wss://` are blocked, `/a/` assets are served locally and only the Google Fonts origins go direct. A hosted browser declared isolated (`REMOTE_BROWSER_URL` + `REMOTE_BROWSER_ISOLATED`) is the one exception: it fetches public URLs itself.
- **Same images, web fonts included.** Every frame loads at scale 1, waits for the page's web fonts (`renderFonts.ts`, 3 s cap), then switches to the output scale and waits again before capture; thumbnails may settle early once the page is painted and still.
- **Lifecycle.** `renderBrowser.ts` bounds concurrent pages (4, background 2), queues with a 30 s timeout, kills a browser that cannot open a page within 15 s, probes a browser after a browser-like failure, retries once on a fresh launch, leases a page for 120 s and recycles the browser after 500 pages or one hour. It exists because the shared browser wedged for two hours on 2026-11-05.
- **Remote browser.** The same code connects to a remote Chrome over CDP (`wss://`, Bearer token) and closes an idle billed session after 30 s.
- **Motion.** A server render opens the app's `/c/<id>/motion-render` harness under the same request guard, with a render-scoped cookie, seeks and encodes each frame in the page (WebCodecs or PNG sequence) and muxes zip or webm in Node.

That stack is about 3,130 lines across ten modules (`renderBrowser.ts` 598, `screenshot.ts` 642, `publicUrl.ts` 326, `pdfExport.ts` 203, `motionRender.ts` 498, `previews.ts` 221, `thumbs.ts` 435, `layerExport.ts` 146, `renderLimits.ts` 37, `renderFonts.ts` 28), covered by about 2,540 lines of tests in `tests/publicUrl.test.ts`, `renderBrowser.test.ts`, `browserLifetime.test.ts`, `renderFonts.test.ts`, `pdfExport.test.ts`, `motionServerRender.test.ts`, `thumbs.test.ts`, `layerExport.test.ts`, `renderLocalAssets.test.ts`, `websiteAccess.test.ts` and `previewSettle.test.ts`. The Docker image already ships Node 22 and Chromium for them.

The code is not split for a sidecar yet. `screenshot.ts` imports `assets.ts`, which pulls the database and storage; `pdfExport.ts` imports `screenshot.ts`; `motionRender.ts` writes job rows through `motionJobs.ts` and stores assets; `thumbs.ts` and `previews.ts` read the store. A worker extraction must first cut the pure render functions out of those modules (sub-issue 1), not merely point a new process at them.

## Measurement

Two prototypes in [benchmarks/render](../../benchmarks/render/README.md) render the same fixtures on the same Mac, Chrome 159.0.8154.113, Node 24.24.0, Rust 1.91.0, macOS 26.3 (Apple M4 Pro, 12 cores, 24 GB, shared machine, load average 6 to 10 during the runs). Nothing here is production code or enabled by default.

- **Rust driving Chromium.** `benchmarks/render/driver/` launches Chrome itself, connects over CDP WebSocket and sends `Target.createBrowserContext`, `Page.setDocumentContent`, `Runtime.evaluate`, `Page.captureScreenshot`, `Page.printToPDF` directly. 877 lines, 44 crates in `Cargo.lock` (`tungstenite`, `serde_json`, `base64`, `sha2` and their dependencies).
- **TypeScript worker.** `benchmarks/render/worker.ts` (315 lines) keeps one Chromium through `puppeteer-core` and reuses `server/renderBrowser.ts`, `server/publicUrl.ts` and `server/renderFonts.ts` unchanged. Its frame load, screenshot, PDF shell and motion loop are recopied into the prototype from `screenshot.ts`, `pdfExport.ts` and `motionRender.ts`, with differences listed under **Code** below. A small Rust client (`render-bench client`) spawns it, calls it over loopback HTTP and measures the round trip.
- A third script, `benchmarks/render/production.ts`, renders the same fixtures through the production Node renderer (`renderFrame`, `renderFramePdfPage`) for comparison.

Each render gets a fresh browser context and page, as in production. Fixtures: a 640×400 card (local only), a 1280×800 poster whose text uses an embedded Geist WOFF2 web font, and a 640×360 canvas animation captured as 24 PNG frames. Protocol and commands: [benchmarks/render/README.md](../../benchmarks/render/README.md). Raw results: [2026-12-30-mac-m4-pro.json](../../benchmarks/render/results/2026-12-30-mac-m4-pro.json). Two alternating rounds of 8 measured iterations per operation (16 values per operation).

**Cold start to first 640×400 JPEG**

| Step            | Rust driving Chromium | TypeScript worker                   |
| --------------- | --------------------- | ----------------------------------- |
| Process ready   | binary starts         | 228 to 287 ms (`node --import tsx`) |
| Chromium launch | 265 to 327 ms         | inside the first render             |
| First render    | 167 to 174 ms         | 493 to 512 ms (includes launch)     |
| Total           | 432 to 501 ms         | 740 to 780 ms                       |

**Warm renders (median, p90 in parentheses)**

| Operation (fresh context per render)       | Rust driving Chromium | TypeScript worker                             |
| ------------------------------------------ | --------------------- | --------------------------------------------- |
| Thumbnail JPEG 640×400                     | 158 ms (183)          | 158 ms (168)                                  |
| Screenshot PNG 1280×800, web font embedded | 298 ms (312)          | 280 ms (302)                                  |
| Image PNG 2× (2560×1600)                   | 457 ms (491)          | 450 ms (462)                                  |
| PDF 1280×800, one page                     | 249 ms (259)          | 249 ms (257)                                  |
| Motion PNG sequence, 24 frames 640×360     | 279 ms (284)          | 275 ms (283)                                  |
| Loopback `POST /ping` through the worker   | —                     | 0.11 ms median, 0.19 p90, 1.34 max (60 calls) |

Median is the mean of the 8th and 9th of 16 sorted values. p90 is the 15th of 16 (nearest-rank, ceil(0.9 × 16)); for 60 pings it is the 54th. Warm medians differ by at most 18 ms and with mixed signs, so neither side is faster; the cold start is measured on a different axis below.

**Memory and code**

- Peak process RSS: Rust driver 9.0 to 9.6 MB; TypeScript worker 162 to 177 MB (Node 24 with `tsx`). Whole process tree peaks at 902 to 917 MB (Rust) and 812 to 888 MB (worker); Chromium alone takes 680 to 907 MB and moves the total more than the driver does. The worker adds about 160 to 180 MB at peak per server.
- CPU was removed from the comparison: sampling `ps` every 100 ms misses short-lived Chromium renderer processes, and the raw JSON's sampled CPU values are not used.
- The Rust prototype covers only the happy paths of the five operations. It has no request guard, no gate, lease, health probe, retry, recycle or process-tree kill, no remote browser, no layer/clip/SVG capture, no motion WebCodecs, muxer or zip, no multi-page PDF merge and no Windows path or browser discovery.
- The worker prototype reuses only `renderBrowser.ts`, `publicUrl.ts` and `renderFonts.ts` unchanged. Its capture and PDF code is recopied from production without the `<base>` tag and `/a/` asset responses, with an extra explicit Geist font wait; its motion loop is a synthetic canvas returning PNG data URLs, not the app harness or WebCodecs; its PDF is one page without the `pdf-lib` merge. A production worker needs the extraction and decoupling described under Context and in sub-issue 1.

**Same frames, same pixels (criterion 2)**

Prototype against prototype, and against the production renderer on the same fixtures:

| Output                                    | Result                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Thumbnail JPEG 640×400                    | Rust, worker and production byte-identical (21,987 bytes, same SHA-256 in every run)                                                                                                                                                                                                                                                                                                 |
| Motion PNG sequence, 24 frames            | Rust and worker byte-identical for all 24 frames; production motion harness not measured (synthetic fixture)                                                                                                                                                                                                                                                                         |
| PDF 1280×800, one page                    | Rust, worker and production: same 133,377 bytes, one page, 960×600 pts, same Geist fonts; pairwise bytes differ only in the 2 timestamp bytes; rendered at 96 dpi, 0 differing pixels pairwise                                                                                                                                                                                       |
| Screenshot PNG 1280×800 with the web font | In the parity run production and Rust are byte-identical (247,216 bytes); worker was 245,783 bytes there, at most 1/255 different (mean 0.007/255). In the 16 benchmark renders, Rust always produced 247,216 bytes and the worker produced 247,216 bytes 5 times and 245,783 bytes 11 times. The 1/255 rounding appears within one driver, so bytes are not a stable equality test. |
| Image PNG 2× (2560×1600)                  | Rust, worker and production within max 1/255 (mean 2.6 to 4.9 × 10⁻⁶ out of 255); sizes vary by a few bytes from run to run on all three                                                                                                                                                                                                                                             |

The web-font wait ran in both prototypes on the embedded WOFF2; the existing late linked-stylesheet test (`tests/renderFonts.test.ts`) passes (see below).

**Private network (criterion 3)**

A fixture page embeds `<img src="http://127.0.0.1:8792/probe.png">` and a local HTTP server counts hits. Through the guarded worker, 0 of 3 requests reach the server. Through the Rust prototype, which has no guard, 3 of 3 do. The worker option reuses `publicUrl.ts` unchanged for this criterion; the Rust option would have to port `publicUrl.ts` (326 lines) and its tests (212 lines in `publicUrl.test.ts` alone), plus the isolated remote-provider case.

## Decision

**Screenshots, thumbnails, PDF and image exports and motion renders move off Express by keeping one render worker written in TypeScript that exclusively owns headless Chromium through `puppeteer-core`. The Rust server calls that worker over a local transport; it never launches or drives Chromium itself.**

- **The worker is a sidecar process, not a web server.** It exposes a narrow render protocol over a local Unix socket (or loopback with a per-start secret): render frame or library HTML to PNG, JPEG or layer SVG and clip; render frames to one PDF; run a motion job (harness URL, render-scoped grant, asset result); health and version. It has no Express routes, no sessions and no database. The Rust server decides who may render, reads the rows, stores assets and answers HTTP.
- **The worker owns the browser and every rule around it.** It keeps `renderBrowser.ts`, `publicUrl.ts` and `renderFonts.ts` as they are, and takes the capture, PDF shell, layer and motion driving code split out of `screenshot.ts`, `pdfExport.ts`, `motionRender.ts`, `previews.ts`, `thumbs.ts` and `layerExport.ts` (sub-issue 1). Browser gate, queue, lease, health probe, recycle, remote browser, font wait and limits stay identical. The request guard stays on for every page; the only exception remains the explicitly declared isolated remote browser (`REMOTE_BROWSER_URL` + `REMOTE_BROWSER_ISOLATED`), where Chromium fetches public URLs itself as today. No render option can disable the guard or raise its limits. The worker is never exposed publicly.
- **The worker does not leak its implementation.** Its protocol is language-neutral (JSON metadata and binary bodies), so a later Rust implementation of the same protocol can replace it without touching the server (last sub-issue).
- **Nothing changes in this decision's pull request.** The server keeps rendering through Node as today; each sub-issue below moves one part behind the worker, off by default until a route flips.
- **Out of scope:** browser-side exports drawn by the web app (`src/lib/frameRaster.ts`), the editor runtime, and the routes that have their own tickets (website import and resident frame checks reuse the worker when they move).

## Alternatives rejected

- **Drive Chromium directly from Rust over CDP or a browser crate.** Rejected: the Rust prototype was about 170 to 350 ms faster to the first JPEG cold across four paired starts and used about 150 to 170 MB less driver RSS, but warm medians showed no speed gain (within 18 ms, mixed signs), and those gains do not outweigh giving up the 326-line pinned-DNS request guard and its tests (the unguarded prototype let 3 of 3 private requests through), the 598-line browser lifecycle and watchdog, remote browser support, font settling and the motion harness, and adding a second driver to keep in pixel parity. The prototype reaches the happy paths only, in 877 lines and 44 crates before any of that work.
- **Keep Express and its render endpoints.** Rejected: DIA-70 removes Express; the worker is a local sidecar with no HTTP app surface, sessions or routes, and the Rust server owns the HTTP API.
- **Port the driver to Rust behind a flag while keeping the worker.** Rejected for now: two browser stacks to maintain and prove pixel-identical with no user-visible gain. The worker protocol leaves this possible later as one isolated change.
- **Use only a hosted remote browser.** Rejected: self-hosted and offline instances need local Chromium, the app origin and its cookies stay private, and `REMOTE_BROWSER_URL` already remains an option inside the worker.

## Consequences

- Good: the security model (pinned-DNS guard, private ranges, body caps, CSP, blocked WebSockets), pixel behavior, font waiting and the browser watchdog carry over once extracted. `tests/publicUrl.test.ts`, `tests/renderBrowser.test.ts`, `tests/renderFonts.test.ts` and `tests/websiteAccess.test.ts` pass on the current code (63 tests, run on 2026-12-30).
- Good: the Rust side stays thin (a local RPC client, supervision and timeouts) and Express is not needed for any render.
- Good: measured overhead is acceptable: 0.11 ms per call, 162 to 177 MB worker RSS at peak, and about 170 to 350 ms more on a cold start across four paired starts with the `tsx` prototype (a bundled worker or a pre-spawned process reduces the spawn part).
- Bad: **a Node runtime stays in the server package after Express is gone.** The Docker image already ships Node 22 (`node:22-slim`) and Chromium; other targets would ship a bundled worker executable per platform (macOS, Linux, Windows) or keep Node alongside Chromium. The server is therefore not 100 % Rust until the worker is replaced, which amends the end target of [0019](0019-let-rust-write-with-one-owner-per-open-canvas.md) and conflicts with the Node elimination of DIA-72 until then.
- Bad: the worker is not a turn-key move of the current modules: `screenshot.ts` pulls `assets.ts` (database, storage), `motionRender.ts` writes job rows and assets, and `thumbs.ts`/`previews.ts` read the store; sub-issue 1 must cut those dependencies before the worker can run without them.
- Bad: two processes to supervise, version and update; a worker crash drops in-flight renders (the Rust side answers 503 and retries); the worker protocol needs its own version handshake and tests.
- Bad: the worker becomes a second deployable with its own pixel-parity and network-guard test matrix in CI.
- Bad: exact byte parity across two different Chromium drivers was not observed on every output (1/255 rounding on some pixels, also within one driver); keeping one driver avoids maintaining two rasterization paths.

**Confidence: medium.** Revisit if (a) shipping the worker on each target proves costly or blocked, (b) a maintained Rust stack covers pinned-DNS interception, browser lifecycle and remote CDP with tests, or (c) worker cold start or memory hurts local installs. The last sub-issue below is the decision gate.

## Verification of the other two criteria

- **Same images, web fonts included.** `renderFonts.ts` and the lifecycle/guard are reused unchanged; the capture and PDF code has to be extracted from `screenshot.ts` and `pdfExport.ts` (sub-issue 1) and the prototype only recopies it without `<base>` and `/a/` assets, so pixel identity of the final worker is not established by this PR alone. What is shown here: `tests/renderFonts.test.ts` passes (late linked stylesheet, tall page, layer SVG, PDF); JPEG matches production byte-for-byte, PDF renders with 0 differing pixels, and PNG 1×/2× differ by at most 1/255, with the 1/255 rounding also appearing within one driver. An exhaustive pixel-parity suite against production across fonts, layers, SVG, PDF merge and motion webm is sub-issue 2 and is not yet run. It is not claimed for the Rust-driver option.
- **A frame cannot reach the private network.** The existing guard and its tests pass unchanged (63/63 across guard, lifecycle, fonts and website access). The prototype check shows 0 of 3 private requests reaching a local server through the guarded worker against 3 of 3 for the unguarded Rust prototype. A full guard matrix through the worker process (private and link-local IPs, DNS rebinding, redirects, WebSockets, body caps, `/a/` assets, Google Fonts allowance, isolated remote browser) is sub-issue 2 and is not yet automated through the worker socket; it is not claimed for the Rust-driver option.

## Sub-issues proposed for DIA-64 (for Linear, not created by this change)

1. **Extract the Chromium render worker and its local protocol.** Cut the pure render core out of `screenshot.ts`, `pdfExport.ts`, `motionRender.ts`, `previews.ts`, `thumbs.ts` and `layerExport.ts` so it no longer imports `assets.ts`/database/storage or writes job rows (inject asset responses for `/a/`, the `<base>` origin, PDF merge and job callbacks); move it into a worker entrypoint with `renderBrowser.ts`, `publicUrl.ts` and `renderFonts.ts`; define the socket/stdio protocol (image, layer SVG, PDF, motion job, health, version), per-start authentication, structured errors and render limits; no server route changed yet.
2. **Add the worker pixel-parity and network-guard test suite.** Compare the worker with the production renderer (`benchmarks/render/production.ts` pattern) across static and late web fonts, tall pages, layers, PDF merge, motion pngseq and webm on Linux and macOS; state the ≤ 1/255 rounding tolerance; move the guard tests (private IPs, DNS rebinding, redirects, WebSockets, body caps, isolated remote browser) through the worker socket.
3. **Serve images and thumbnails through the worker from Rust.** Rust client and supervision (spawn, health, restart, timeouts, 503), move `/i/` image renders and thumbnail refreshes off Node behind the guard, with parity tests against the Node route.
4. **Serve screenshots and PDF exports through the worker from Rust.** Move MCP screenshots, layer exports and `/api/canvases/:id/export.pdf` (multi-frame PDF merge, rate limits, download names) with route parity tests.
5. **Run motion renders through the worker from Rust.** Move job claiming, render-scoped grants, harness URL, asset storage and failure reporting; compare pngseq and webm outputs with production.
6. **Package and supervise the render worker on every target.** Bundle the worker (or declare the Node runtime requirement), add the Docker image step, macOS/Linux/Windows launch, version handshake, health check and update path; update `docs/RELEASE.md` and `docs/TECHSTACK.md`.
7. **Decision gate: replace the TypeScript worker with a Rust driver.** Measure the operating cost of sub-issues 1 to 6 (cold start, memory, packaging, flaky renders). Reopen only if it outweighs porting the guard and lifecycle; otherwise close and keep the worker.

## Links

- [ADR 0017: try Rust for the backend, one route at a time](0017-try-rust-for-the-backend-one-route-at-a-time.md)
- [ADR 0019: let Rust write to Postgres, with one owner per open canvas](0019-let-rust-write-with-one-owner-per-open-canvas.md)
- [Render driver benchmark: protocol, fixtures, commands and raw results](../../benchmarks/render/README.md)
