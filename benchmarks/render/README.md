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
- `worker.ts` (TypeScript, 315 lines): one Chromium driven by `puppeteer-core`,
  reusing `server/renderBrowser.ts`, `server/publicUrl.ts` and
  `server/renderFonts.ts` unchanged. It serves `GET /health`, `POST /ping` and
  `POST /render` (`{"op": ...}`) on `127.0.0.1` with an ephemeral port and
  prints `READY {"port":...,"pid":...}` on stdout.
- `run.ts`: builds nothing; runs both prototypes in alternating rounds,
  samples each process tree every 100 ms (`ps` RSS and CPU time) and writes raw
  JSON.
- `fixtures/`: `card.html` 640×400 (local only), `poster.html` 1280×800 (text
  in an embedded Geist WOFF2 web font, no network), `motion.html` 640×360
  canvas animation captured as 24 PNG frames. Each render gets a fresh browser
  context and page, as in production.

Operations: `thumbnail_jpeg` (card, JPEG q90, settle early when painted and
still), `screenshot_png` (poster, PNG 1×), `image_png_2x` (poster, PNG 2×),
`pdf` (poster in the production iframe print shell, one page), `motion_pngseq`
(24 frames via `window.__capture(t)` and `canvas.toDataURL`, like the in-page
motion harness; the worker returns only frame hashes and byte count, as a
production worker would mux the output itself). For PDF the worker returns
Chrome's single-page PDF without the `pdf-lib` merge of multi-frame exports;
the Rust prototype prints the same single page, so the driver cost is compared
alone.

The Rust prototype covers only these happy paths. It has no request guard, no
gate, lease, health probe, retry, recycle or process-tree kill, no remote
browser, no layer/clip/SVG capture, no WebCodecs, muxer or zip, no PDF merge
and no Windows path discovery. The worker prototype needs no new guard: it
reuses the production modules.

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

12 cores, 24 GB, shared machine, load average 6.5 to 10.4 during the runs. Node
24.24.0, Rust 1.91.0. Two alternating rounds of 8 measured iterations per
operation, one warm-up render per operation before each measured loop. Raw
values: [results/2026-12-30-mac-m4-pro.json](results/2026-12-30-mac-m4-pro.json).

Cold start to the first 640×400 JPEG:

| Step            | Rust driving Chromium | TypeScript worker                   |
| --------------- | --------------------- | ----------------------------------- |
| Process ready   | binary starts         | 212 to 217 ms (`node --import tsx`) |
| Chromium launch | 265 to 289 ms         | inside the first render             |
| First render    | 183 to 224 ms         | 414 to 487 ms (includes launch)     |
| Total           | 448 to 513 ms         | 631 to 699 ms                       |

Warm renders, median (p90):

| Operation                              | Rust driving Chromium | TypeScript worker                             |
| -------------------------------------- | --------------------- | --------------------------------------------- |
| Thumbnail JPEG 640×400                 | 154 ms (161)          | 147 ms (152)                                  |
| Screenshot PNG 1280×800, web font      | 305 ms (310)          | 282 ms (336)                                  |
| Image PNG 2× (2560×1600)               | 458 ms (467)          | 471 ms (542)                                  |
| PDF 1280×800, one page                 | 252 ms (260)          | 257 ms (303)                                  |
| Motion PNG sequence, 24 frames 640×360 | 256 ms (285)          | 272 ms (283)                                  |
| Loopback `POST /ping`                  | —                     | 0.12 ms median, 0.22 p90, 0.97 max (60 calls) |

Memory and CPU:

| Measure                                        | Rust driver    | TypeScript worker                       |
| ---------------------------------------------- | -------------- | --------------------------------------- |
| Driver/worker process peak RSS                 | 9.0 to 9.9 MB  | 126.3 to 136.9 MB (about 107 MB idle)   |
| Whole process tree peak RSS (Chrome dominates) | 869 to 914 MB  | 767 to 851 MB                           |
| Chromium tree peak RSS                         | 862 to 906 MB  | 645 to 720 MB                           |
| CPU seconds, 46-render run                     | 45.6 to 46.1 s | 44.4 and 78.9 s (second run under load) |

Parity, from `--save-dir` artifacts of one run (`shasum -a 256`,
`magick ... -compose difference -composite -format "%[fx:maxima*255] %[fx:mean*255]"`,
`pdffonts`, `pdfinfo`):

- Thumbnail JPEG: byte-identical SHA-256, both 21,987 bytes.
- Motion: all 24 frame SHA-256 equal.
- PDF: both 133,377 bytes, one page, 960×600 pts, same Geist fonts; only the 2
  bytes of the CreationDate/ModDate differ. Rendered with `pdftoppm` the pages
  have 0 differing pixels.
- Screenshot PNG 1280×800: identical in the parity run (247,216 bytes); in
  another session the worker produced 245,783 bytes, with a maximum pixel
  difference of 1/255 (mean 0.007/255) against the Rust output. The same
  driver also changed by 1/255 between sessions, so this is raster rounding,
  not a wrong image.
- Image PNG 2×: maximum difference 1/255 on 53 of 4,096,000 pixels in the
  parity run.

Network check: copy `fixtures/` to a temporary directory, add
`<img src="http://127.0.0.1:8792/probe.png">` to `card.html` after `<body>`,
serve that port with `python3 -u -m http.server 8792 --bind 0.0.0.0`, then run
`render-bench client` and `render-bench rust` against the copy. Through the
guarded worker, 0 of 3 requests reach the server; through the Rust prototype,
3 of 3 do.

Parity-check commands:

```sh
rm -rf /tmp/dia64-art && mkdir -p /tmp/dia64-art
BIN=benchmarks/render/driver/target/release/render-bench
$BIN rust --fixtures benchmarks/render/fixtures --iterations 1 \
  --out /tmp/dia64-art/rust.json --save-dir /tmp/dia64-art
$BIN client --fixtures benchmarks/render/fixtures --iterations 1 \
  --out /tmp/dia64-art/worker.json --save-dir /tmp/dia64-art \
  --worker-workdir "$PWD" --worker-script benchmarks/render/worker.ts
for op in thumbnail_jpeg screenshot_png image_png_2x pdf; do
  shasum -a 256 /tmp/dia64-art/rust-$op.bin /tmp/dia64-art/worker-$op.bin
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
- The worker prototype runs through `tsx` (about 212 to 217 ms spawn); a
  bundled worker would reduce that part, not measured here.
- Whole-tree RSS is dominated by Chromium and varies with its own garbage
  collection; compare the driver process RSS and the relative size, not the
  tree peak.
- The Rust prototype has no network guard, so it is not a candidate as-is.
  The worker keeps the production modules; the full guard and pixel-parity
  matrix through the worker socket is proposed in ADR 0022.
