# Backend HTTP baseline

What an HTTP request costs on the current backend, measured with `bun run bench:http` ([how it works](../../benchmarks/README.md)).
Status: current, updated 2026-12-22. Read paths are stable; the `PATCH` row is not a reference.

## Conditions

- Commit `1c1bfcc` of `dev`, plus the benchmark itself.
- Apple M4, 10 cores, 16 GB, macOS (Darwin 25.6.0), Node 24.22.1.
- Production mode, embedded PGlite, load generator on the same machine.
- 10 s warmup, then 5 runs of 30 s. Values are medians; errors are the worst run.
- Desktop applications were open but mostly idle.

## Results

| Scenario                        | Conc. | req/s | p50 ms | p95 ms | p99 ms | KB/res | Errors | CPU % | Max RSS MB | Load CPU % | Spread |
| ------------------------------- | ----- | ----- | ------ | ------ | ------ | ------ | ------ | ----- | ---------- | ---------- | ------ |
| GET /healthz                    | 10    | 65311 | 0.1    | 0.2    | 0.4    | 0.1    | 0.00%  | 93    | 290        | 98         | 4.7%   |
| GET /healthz                    | 50    | 69092 | 0.7    | 1.3    | 1.8    | 0.1    | 0.00%  | 99    | 288        | 99         | 1.2%   |
| GET /healthz                    | 100   | 70235 | 1.4    | 2.2    | 2.8    | 0.1    | 0.00%  | 100   | 285        | 100        | 0.4%   |
| GET canvas, 10 frames, gzip     | 10    | 1522  | 6.2    | 9.2    | 10.7   | 15.1   | 0.00%  | 265   | 524        | 12         | 3.8%   |
| GET canvas, 10 frames, gzip     | 50    | 1518  | 31.8   | 41.9   | 46.4   | 15.1   | 0.00%  | 266   | 539        | 6          | 0.6%   |
| GET canvas, 10 frames, identity | 10    | 1543  | 6.2    | 8.2    | 9.9    | 208.9  | 0.00%  | 109   | 677        | 31         | 0.3%   |
| GET canvas, 10 frames, identity | 50    | 1552  | 32.4   | 46.7   | 54.4   | 208.9  | 0.00%  | 110   | 710        | 22         | 1.2%   |
| GET canvas, 50 frames, gzip     | 10    | 445   | 22.1   | 30.6   | 34.6   | 71.6   | 0.00%  | 395   | 499        | 12         | 2.0%   |
| GET canvas, 50 frames, gzip     | 50    | 460   | 107.2  | 136.2  | 151.5  | 71.6   | 0.00%  | 391   | 579        | 9          | 1.6%   |
| GET canvas, 50 frames, identity | 10    | 564   | 16.3   | 26.0   | 30.6   | 1041.9 | 0.00%  | 152   | 474        | 39         | 2.3%   |
| GET canvas, 50 frames, identity | 50    | 570   | 87.7   | 131.5  | 150.3  | 1041.9 | 0.00%  | 146   | 536        | 40         | 0.7%   |
| PATCH frame HTML, 20 KB         | 10    | 320   | 28.3   | 42.3   | 68.4   | 20.8   | 0.00%  | 106   | 475        | 4          | 49.1%  |

## What these numbers support

- **No request failed**, warmup included.
- **Read paths are repeatable.** Every scenario but `PATCH` has a spread under 5%, below the 10% target.
- **Compression costs CPU.** Server CPU time per canvas read is about 2.5 times higher with gzip than without for 10 frames, and 3.3 times for 50 frames. It also makes the response about 14 times smaller, which localhost does not reward: this is not a reason to turn it off.
- **Canvas size drives latency.** At concurrency 50, p50 goes from about 32 ms (10 frames) to 88-107 ms (50 frames).

## What they do not support

- **The write path.** `PATCH` went 454, 374, 297, 320, 299 req/s over the five runs. Growth of the database during the run is a possible cause, not verified.
- **The limit of `/healthz`.** The load generator used a full core, so these rows are a floor.
- **Capacity.** One machine ran both sides, with PGlite inside the server process.
