# Stage 26 benchmark results

This report contains only values present in measured raw benchmark files. It
does not convert skipped scenarios into estimates or claim exactly-once
execution, guaranteed zero data loss, or a controlled speedup where inputs
were not comparable.

## Current run

Raw run directory:
[`benchmarks/results/2026-12-23T11-47-36-025Z/`](results/2026-12-23T11-47-36-025Z/)

The preserved benchmark database was verified at 100 users and 10,000 videos.
The host was Windows 10.0.26300, AMD Ryzen 7 7840HS, 16 logical CPUs, about
16.4 GB RAM, and Node v22.14.0.

This repeated smoke run used a two-second warm-up, three-second measured HTTP
duration, and two repetitions at each applicable concurrency level. Database
queries used three warm-up iterations and 30 measured repetitions. It is still
too short to represent production capacity. The earlier one-second
single-repetition smoke run remains preserved at
[`2026-12-23T11-26-12-382Z`](results/2026-12-23T11-26-12-382Z/).

### HTTP results

Values are means of the two runs' recorded statistics. Every measured HTTP
case recorded zero errors and zero timeouts. Cache hit ratio was not recorded
because Redis was unavailable.

| Scenario | Conn. | Avg / P50 / P95 / P99 ms | Req/s | Errors / timeouts | API CPU (% one core) | Peak RSS MiB |
|---|---:|---:|---:|---:|---:|---:|
| Redis disabled, listing | 10 | 17.74 / 17.63 / 24.64 / 27.58 | 546.67 | 0 / 0 | 123.82 | 224.14 |
| Redis disabled, listing | 50 | 83.22 / 82.34 / 96.41 / 109.55 | 589.84 | 0 / 0 | 115.05 | 284.25 |
| Redis disabled, listing | 100 | 191.06 / 200.46 / 234.22 / 248.09 | 507.17 | 0 / 0 | 120.37 | 277.46 |
| Redis disabled, detail | 10 | 13.30 / 13.74 / 16.97 / 18.56 | 721.84 | 0 / 0 | 113.30 | 282.90 |
| Redis disabled, detail | 50 | 68.67 / 69.35 / 75.44 / 85.44 | 717.50 | 0 / 0 | 113.49 | 279.54 |
| Redis disabled, detail | 100 | 138.50 / 137.97 / 151.47 / 159.03 | 701.17 | 0 / 0 | 116.29 | 280.30 |
| Redis outage, listing | 10 | 16.09 / 16.36 / 19.91 / 22.64 | 606.00 | 0 / 0 | 120.96 | 252.56 |
| Redis outage, listing | 50 | 80.97 / 80.78 / 90.79 / 103.09 | 610.84 | 0 / 0 | 121.48 | 268.57 |
| Redis outage, listing | 100 | 191.09 / 196.87 / 234.94 / 274.14 | 507.34 | 0 / 0 | 125.18 | 279.17 |

The Redis-outage rows are separate runs and should not be read as a
Redis-versus-no-Redis improvement. Cache-enabled listing/detail and
distributed-rate-limit scenarios were skipped because Redis was unavailable.

### Database index comparison

The same published-video query, sort, and limit were run with a natural
collection scan and with the existing `published_createdAt_id` index. Each
side had three warm-up iterations and 30 measured repetitions; IDs returned
by each paired query were checked for equality.

| Query plan | Avg ms | P50 ms | P95 ms | P99 ms | Documents examined | Keys examined |
|---|---:|---:|---:|---:|---:|---:|
| Natural scan | 9.09 | 8.67 | 12.21 | 12.62 | 10,000 | 0 |
| Named index | 1.10 | 1.03 | 1.63 | 2.05 | 10 | 10 |

The measured P95 difference is 86.67% lower for the named-index query in this
run. This documents the existing index's query behavior; it is not evidence
that a new index was deployed in Stage 26.

### Deterministic direct-processing fixture

Fixture: 640×360, 30 fps, two seconds, 440 Hz sine audio. Settings: libx264,
ultrafast, CRF 23, one FFmpeg thread, AAC 128 kb/s. The fixture SHA-256 and
per-run timings are in `processing/processing-manifest.json` and
`processing/synchronous-processing.json`.

| Repetitions | Avg ms | P50 ms | P95 ms | P99 ms |
|---:|---:|---:|---:|---:|
| 3 | 1005.19 | 866.02 | 1297.07 | 1297.07 |

This is direct media processing time with a local controlled storage adapter,
not HTTP upload-acceptance latency or end-to-end queue completion time.

## Scenarios not measured in this run

The following did not produce benchmark values:

- Redis-enabled listing/detail and distributed rate limiting: cache/shared
  Redis was unavailable.
- Queue concurrency, API responsiveness during active FFmpeg work, and
  worker retry/recovery: queue Redis was unavailable (`Connection is closed`).
- HTTP asynchronous upload acceptance and completion: the worker queue could
  not start; provider-backed uploads were not measured.
- Redis-outage detail: intentionally omitted by the runner; only listing was
  measured during that mode.

No values or improvement percentages are assigned to these scenarios.
Worker CPU/memory, queue waiting time, jobs per minute, API-under-worker
responsiveness, async acceptance latency, and end-to-end queue completion were
therefore not measured in this run.

## Preserved historical captures

The original files under `benchmarks/redis-10k/` are retained. The source
captures are one run per concurrency level and do not record hardware or P95.
The calculations below compare only their recorded feed values and are not
reproducible Stage 26 measurements.

| Connections | Cache | Avg latency ms | P50 ms | P99 ms | Req/s |
|---:|---|---:|---:|---:|---:|
| 10 | Off | 17.73 | 17 | 27 | 548.74 |
| 10 | On | 2.08 | 2 | 4 | 3976.27 |
| 50 | Off | 77.91 | 77 | 96 | 637.67 |
| 50 | On | 9.51 | 9 | 15 | 4998.80 |
| 100 | Off | 156.55 | 160 | 198 | 635.87 |
| 100 | On | 17.07 | 17 | 23 | 5695.74 |

| Connections | Historical throughput ratio | Historical average-latency reduction |
|---:|---:|---:|
| 10 | 7.246× | 88.27% |
| 50 | 7.839× | 87.79% |
| 100 | 8.957× | 89.10% |

These are retained legacy observations, not a claim about a new change or a
controlled benchmark comparison.

## Evidence sources

- [`manifest.json`](results/2026-12-23T11-47-36-025Z/manifest.json) and
  [`processing-manifest.json`](results/2026-12-23T11-47-36-025Z/processing/processing-manifest.json):
  repeated-run configuration, host, and fixture details.
- [`index-optimization.json`](results/2026-12-23T11-47-36-025Z/database/index-optimization.json):
  query timings and explain statistics.
- [`synchronous-processing.json`](results/2026-12-23T11-47-36-025Z/processing/synchronous-processing.json):
  fixture processing timings.
- Per-request Autocannon samples and metrics are in the `http/` JSON files.
- The generated
  [`comparison-report.md`](results/2026-12-23T11-47-36-025Z/comparison-report.md)
  contains the complete run report and skipped-scenario details.
