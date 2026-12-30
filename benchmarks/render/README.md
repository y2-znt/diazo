# Chromium render drivers (DIA-64)

Measures driving the server's headless Chromium from Rust directly against
keeping a small TypeScript worker called over a local socket, for the decision
in [ADR 0022](../../docs/adr/0022-keep-a-small-typescript-render-worker.md).
Nothing here is production code or enabled by default.

## Prototypes

- `driver/` (Rust, 877 lines, 44 crates in `Cargo.lock`): `render-bench rust`
  launches Google Chrome, connects over CDP WebSocket and drives browser
  contexts, `Page.setDocumentContent`, `Page.captureScreenshot`,
  `Page.printToPDF` and `Runtime.evaluate` itself, with the same viewport,
  load, font-wait and settle steps as `server/screenshot.ts` and
  `server/pdfExport.ts`. `render-bench client` spawns the worker below and
  sends it HTTP requests.
- `worker.ts` (TypeScript, 315 lines): one Chromium driven by `puppeteer-core`.
  It reuses `server/renderBrowser.ts`, `server/publicUrl.ts` and
  `server/renderFonts.ts` unchanged; its frame load, screenshot, PDF shell and
  motion loop are recopied from `screenshot.ts`, `pdfExport.ts` and
  `motionRender.ts` with differences: no `<base>` tag or `/a/` asset responses,
  an extra explicit Geist font wait, one-page PDF without the `pdf-lib` merge,
  and a synthetic canvas motion loop returning PNG data URLs (not the app
  harness or WebCodecs). A production worker must first extract and decouple
  the render core from `assets.ts`/database/storage and job rows (sub-issue 1 of
  ADR 0022). The worker serves `GET /health`, `POST /ping` and `POST /render`
  (`{"op": ...}`) on `127.0.0.1` with an ephemeral port and prints
  `READY {"port":...,"pid":...}` on stdout.
- `production.ts`: renders the same fixtures through the production Node
  renderer (`renderFrame`, `renderFramePdfPage`) into a directory, for the
  production parity check. It imports the server modules as they ship.
- `run.ts`: runs both prototypes in alternating rounds, samples each process
  tree every 100 ms (`ps` RSS; tree-only CPU is kept in the raw JSON but not
  reported, see Limits) and writes raw JSON.
- `fixtures/`: `card.html` 640×400 (local only), `poster.html` 1280×800 (text
  in an embedded Geist WOFF2 web font, no network), `motion.html` 640×360
  canvas animation captured as 24 PNG frames. Each render gets a fresh browser
  context and page, as in production.

Operations: `thumbnail_jpeg` (card, JPEG q90, settle early when painted and
still), `screenshot_png` (poster, PNG 1×), `image_png_2x` (poster, PNG 2×),
`pdf` (poster in the production iframe print shell, one page), `motion_pngseq`
(24 frames via `window.__capture(t)` and `canvas.toDataURL`; the worker returns
only frame hashes and byte count, as a production worker would mux the output
itself).

The Rust prototype covers only these happy paths. It has no request guard, no
gate, lease, health probe, retry, recycle or process-tree kill, no remote
browser, no layer/clip/SVG capture, no WebCodecs, muxer or zip, no PDF merge
and no Windows path discovery.

## Run

Needs `bun install`, Node 24 (`tsx` is in devDependencies), Rust and a local
Google Chrome or Chromium. On macOS: `/Applications/Google Chrome.app`.
`CHROME_PATH` is honoured by the Rust driver only; the worker lists the same
paths as `server/screenshot.ts` without the env read.

```sh
cargo build --release --manifest-path benchmarks/render/driver/Cargo.toml
bunx tsx benchmarks/render/run.ts --iterations 8 --rounds 2 \
  --out benchmarks/render/results/2026-12-30-mac-m4-pro.json
```

`--only rust` or `--only worker` runs one side; `--save-dir DIR` keeps the
first artifact of each binary operation for a parity diff. `run.ts` takes about
30 s per run (both sides, 8 iterations) on the machine below.

## Results: 2026-12-30, Apple M4 Pro, macOS 26.3, Chrome 159.0.8154.113

12 cores, 24 GB, shared machine, load average 6 to 10 during the runs. Node
24.24.0, Rust 1.91.0. Two alternating rounds of 8 measured iterations per
operation (16 values), one warm-up render per operation before each measured
loop. Raw values: [results/2026-12-30-mac-m4-pro.json](results/2026-12-30-mac-m4-pro.json).

Cold start to the first 640×400 JPEG:

| Step            | Rust driving Chromium | TypeScript worker                   |
| --------------- | --------------------- | ----------------------------------- |
| Process ready   | binary starts         | 228 to 287 ms (`node --import tsx`) |
| Chromium launch | 265 to 327 ms         | inside the first render             |
| First render    | 167 to 174 ms         | 493 to 512 ms (includes launch)     |
| Total           | 432 to 501 ms         | 740 to 780 ms                       |

Warm renders, median (p90 in parentheses):

| Operation                              | Rust driving Chromium | TypeScript worker                             |
| -------------------------------------- | --------------------- | --------------------------------------------- |
| Thumbnail JPEG 640×400                 | 158 ms (183)          | 158 ms (168)                                  |
| Screenshot PNG 1280×800, web font      | 298 ms (312)          | 280 ms (302)                                  |
| Image PNG 2× (2560×1600)               | 457 ms (491)          | 450 ms (462)                                  |
| PDF 1280×800, one page                 | 249 ms (259)          | 249 ms (257)                                  |
| Motion PNG sequence, 24 frames 640×360 | 279 ms (284)          | 275 ms (283)                                  |
| Loopback `POST /ping`                  | —                     | 0.11 ms median, 0.19 p90, 1.34 max (60 calls) |

Median is the mean of the 8th and 9th of 16 sorted values. p90 is the 15th of
16 (nearest-rank, ceil(0.9 × 16)); for 60 pings it is the 54th.

Memory:

| Measure                                        | Rust driver   | TypeScript worker                 |
| ---------------------------------------------- | ------------- | --------------------------------- |
| Driver/worker process peak RSS                 | 9.0 to 9.6 MB | 162 to 177 MB (about 105 MB idle) |
| Whole process tree peak RSS (Chrome dominates) | 902 to 917 MB | 812 to 888 MB                     |
| Chromium tree peak RSS                         | 893 to 907 MB | 680 to 723 MB                     |

Parity against production (`production.ts`) and between prototypes, from
`--save-dir` artifacts of one run (`shasum -a 256`,
`magick ... -compose difference -composite -format "%[fx:maxima*255] %[fx:mean*255]"`,
`pdftoppm -png -r 96 -singlefile`, `magick compare -metric AE`):

- Thumbnail JPEG: Rust, worker and production have the same SHA-256 (21,987
  bytes).
- Motion: all 24 frame SHA-256 equal between Rust and worker; production
  motion (the app harness) is not measured here.
- PDF: Rust, worker and production are 133,377 bytes, one page, 960×600 pts,
  same Geist fonts; each pair differs in only the 2 timestamp bytes, and the
  pages rendered at 96 dpi have 0 differing pixels in every pair.
- Screenshot PNG 1280×800: production and Rust are byte-identical in the
  parity run (247,216 bytes); worker was 245,783 bytes there, at most 1/255
  different (mean 0.007/255). Over the 16 benchmark renders, Rust always
  produced 247,216 bytes; the worker produced 247,216 bytes 5 times and
  245,783 bytes 11 times. The 1/255 rounding appears within one driver, so
  bytes are not a stable equality test.
- Image PNG 2×: Rust, worker and production differ by at most 1/255 (mean 2.6
  to 4.9 × 10⁻⁶ of full scale); sizes vary by a few bytes from run to run on
  all three.

Network check: copy `fixtures/` to a temporary directory, add
`<img src="http://127.0.0.1:8792/probe.png">` to `card.html` after `<body>`,
serve that port with `python3 -u -m http.server 8792 --bind 0.0.0.0`, then run
`render-bench client` and `render-bench rust` against the copy. Through the
guarded worker, 0 of 3 requests reach the server; through the Rust prototype,
3 of 3 do. The worker keeps the production guard, including its only exception:
a remote browser explicitly declared isolated (`REMOTE_BROWSER_URL` +
`REMOTE_BROWSER_ISOLATED`) fetches public URLs itself.

Parity-check commands:

```sh
rm -rf /tmp/dia64-art && mkdir -p /tmp/dia64-art
BIN=benchmarks/render/driver/target/release/render-bench
$BIN rust --fixtures benchmarks/render/fixtures --iterations 1 \
  --out /tmp/dia64-art/rust.json --save-dir /tmp/dia64-art
$BIN client --fixtures benchmarks/render/fixtures --iterations 1 \
  --out /tmp/dia64-art/worker.json --save-dir /tmp/dia64-art \
  --worker-workdir "$PWD" --worker-script benchmarks/render/worker.ts
bunx tsx benchmarks/render/production.ts /tmp/dia64-art
for op in thumbnail_jpeg screenshot_png image_png_2x pdf; do
  shasum -a 256 /tmp/dia64-art/{rust,worker,production}-$op.bin
done
magick /tmp/dia64-art/rust-image_png_2x.bin /tmp/dia64-art/worker-image_png_2x.bin \
  -compose difference -composite -format "%[fx:maxima*255] %[fx:mean*255]\n" info:
```

## Limits

- Shared Mac under load, one machine, 8 iterations per operation over two
  rounds: medians are comparative, not capacity numbers. Network fetches were
  removed from the fixtures (embedded WOFF2) to keep the numbers repeatable;
  the existing `tests/renderFonts.test.ts` covers a late linked stylesheet
  with a mocked fetch.
- The worker prototype runs through `tsx` (228 to 287 ms spawn); a bundled
  worker would reduce that part, not measured here.
- Whole-tree RSS is dominated by Chromium and varies with its own garbage
  collection; compare the driver process RSS and the relative size, not the
  tree peak. Tree-only CPU is sampled every 100 ms in the raw JSON; it misses
  short-lived Chromium renderers and is not used as a result.
- The worker prototype does not import the production capture or motion code:
  it recopies those parts with the differences listed above, so its pixel
  results are evidence for the drivers, not a proof that the final worker will
  be identical to production. That extraction is sub-issue 1 of ADR 0022 and
  the parity suite is sub-issue 2.
- The Rust prototype has no network guard, so it is not a candidate as-is.
