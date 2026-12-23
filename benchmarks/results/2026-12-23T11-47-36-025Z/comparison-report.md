# Stage 26 performance benchmark report

Generated: 2026-12-23T12:26:20.823Z

## Historical 10,000-video feed comparison

These preserved Autocannon captures are legacy single runs from `benchmarks/redis-10k/`. They are not Stage 26 repeated runs. Their original host details and P95 were not captured; no values are inferred.

| Connections | Cache | Avg latency (ms) | P50 (ms) | P99 (ms) | Avg req/s | Errors | Error rate | Timeouts | Timeout rate |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | off | 17.73 | 17.00 | 27.00 | 548.74 | 0 | 0.00% | 0 | 0.00% |
| 10 | on | 2.08 | 2.00 | 4.00 | 3976.27 | 0 | 0.00% | 0 | 0.00% |
| 50 | off | 77.91 | 77.00 | 96.00 | 637.67 | 0 | 0.00% | 0 | 0.00% |
| 50 | on | 9.51 | 9.00 | 15.00 | 4998.80 | 0 | 0.00% | 0 | 0.00% |
| 100 | off | 156.55 | 160.00 | 198.00 | 635.87 | 0 | 0.00% | 0 | 0.00% |
| 100 | on | 17.07 | 17.00 | 23.00 | 5695.74 | 0 | 0.00% | 0 | 0.00% |

### Historical calculated comparison

| Connections | Throughput ratio (on/off) | Throughput change | Avg-latency reduction |
|---:|---:|---:|---:|
| 10 | 7.246x | 624.62% | 88.27% |
| 50 | 7.839x | 683.92% | 87.79% |
| 100 | 8.957x | 795.74% | 89.10% |

## Reproducible run: `2026-12-23T11-47-36-025Z`

Raw measurements: [run directory](./).

- Dataset: 100 users / 10000 videos in `videotube_benchmark`.
- HTTP workload: 10, 50, 100 connections; 2s warm-up; 3s measured; 2 repetitions.
- Host: win32 10.0.26300; AMD Ryzen 7 7840HS w/ Radeon 780M Graphics     ; 16 logical CPUs; 16415322112 bytes RAM; Node v22.14.0.

### Measured HTTP scenarios

| Scenario | Conn. | Runs | Avg latency ms | P50 ms | P95 ms | P99 ms | Avg req/s | Errors | Error rate % | Timeouts | Timeout rate % | CPU % one core | Peak RSS MiB | Cache hit ratio |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| distributed-rate-limit (skipped) | 10 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| distributed-rate-limit (skipped) | 50 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| distributed-rate-limit (skipped) | 100 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-disabled-detail | 10 | 2 | 13.30 | 13.74 | 16.97 | 18.56 | 721.84 | 0 | 0.00 | 0 | 0.00 | 113.30 | 282.90 | not recorded |
| redis-disabled-detail | 50 | 2 | 68.67 | 69.35 | 75.44 | 85.44 | 717.50 | 0 | 0.00 | 0 | 0.00 | 113.49 | 279.54 | not recorded |
| redis-disabled-detail | 100 | 2 | 138.50 | 137.97 | 151.47 | 159.03 | 701.17 | 0 | 0.00 | 0 | 0.00 | 116.29 | 280.30 | not recorded |
| redis-disabled-listing | 10 | 2 | 17.74 | 17.63 | 24.64 | 27.58 | 546.67 | 0 | 0.00 | 0 | 0.00 | 123.82 | 224.14 | not recorded |
| redis-disabled-listing | 50 | 2 | 83.22 | 82.34 | 96.41 | 109.55 | 589.84 | 0 | 0.00 | 0 | 0.00 | 115.05 | 284.25 | not recorded |
| redis-disabled-listing | 100 | 2 | 191.06 | 200.46 | 234.22 | 248.09 | 507.17 | 0 | 0.00 | 0 | 0.00 | 120.37 | 277.46 | not recorded |
| redis-enabled-detail (skipped) | 10 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-detail (skipped) | 50 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-detail (skipped) | 100 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-listing (skipped) | 10 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-listing (skipped) | 50 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-listing (skipped) | 100 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-outage-detail (skipped) | 10 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-outage-detail (skipped) | 50 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-outage-detail (skipped) | 100 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-outage-listing | 10 | 2 | 16.09 | 16.36 | 19.91 | 22.64 | 606.00 | 0 | 0.00 | 0 | 0.00 | 120.96 | 252.56 | not recorded |
| redis-outage-listing | 50 | 2 | 80.97 | 80.78 | 90.79 | 103.09 | 610.84 | 0 | 0.00 | 0 | 0.00 | 121.48 | 268.57 | not recorded |
| redis-outage-listing | 100 | 2 | 191.09 | 196.87 | 234.94 | 274.14 | 507.34 | 0 | 0.00 | 0 | 0.00 | 125.18 | 279.17 | not recorded |

### Fresh Redis comparisons

Percentage changes use matched connection levels and the mean of repeated runs. A missing side is reported as unavailable, not estimated.

| Endpoint | Conn. | Redis off avg req/s | Redis on avg req/s | Throughput ratio | Avg-latency change |
|---|---:|---:|---:|---:|---:|
| listing | 10 | 546.67 | not recorded | not measured | not measured |
| listing | 50 | 589.84 | not recorded | not measured | not measured |
| listing | 100 | 507.17 | not recorded | not measured | not measured |
| detail | 10 | 721.84 | not recorded | not measured | not measured |
| detail | 50 | 717.50 | not recorded | not measured | not measured |
| detail | 100 | 701.17 | not recorded | not measured | not measured |

### Skipped HTTP measurements

- distributed-rate-limit at 10 connections: Rate-limit comparison requires reachable shared Redis
- distributed-rate-limit at 100 connections: Rate-limit comparison requires reachable shared Redis
- distributed-rate-limit at 50 connections: Rate-limit comparison requires reachable shared Redis
- redis-enabled-detail at 10 connections: Cache Redis is not ready
- redis-enabled-detail at 100 connections: Cache Redis is not ready
- redis-enabled-detail at 50 connections: Cache Redis is not ready
- redis-enabled-listing at 10 connections: Cache Redis is not ready
- redis-enabled-listing at 100 connections: Cache Redis is not ready
- redis-enabled-listing at 50 connections: Cache Redis is not ready
- redis-outage-detail at 10 connections: Video detail is omitted in Redis outage mode.
- redis-outage-detail at 100 connections: Video detail is omitted in Redis outage mode.
- redis-outage-detail at 50 connections: Video detail is omitted in Redis outage mode.

### database/index-optimization.json

Status: **measured**.
Natural scan avg/P50/P95/P99: 9.09/8.67/12.21/12.62ms; indexed avg/P50/P95/P99: 1.10/1.03/1.63/2.05ms; P95 reduction: 86.67%; documents examined: 10000 → 10.

### processing/synchronous-processing.json

Status: **measured**.
Direct processing avg/P50/P95/P99: 1005.19/866.02/1297.07/1297.07ms.

### processing/concurrent-processing.json

Status: **skipped**.
Reason: Queue Redis unavailable: Connection is closed.

### processing/api-during-ffmpeg.json

Status: **skipped**.
Reason: Queue Redis unavailable: Connection is closed.

### processing/async-upload-acceptance.json

Status: **skipped**.
Reason: Queue Redis unavailable: Connection is closed.

### processing/async-completion.json

Status: **skipped**.
Reason: Queue Redis unavailable: Connection is closed.

### processing/worker-recovery.json

Status: **skipped**.
Reason: Queue Redis unavailable: Connection is closed.

## Resume-ready, evidence-backed statements

- Measured the existing 10k-video listing benchmark at 3976.27 req/s with Redis caching at 10 connections (7.25x the preserved uncached run); legacy single-run result, not a new Stage 26 measurement.
- Measured the existing 10k-video listing benchmark at 4998.80 req/s with Redis caching at 50 connections (7.84x the preserved uncached run); legacy single-run result, not a new Stage 26 measurement.
- Measured the existing 10k-video listing benchmark at 5695.74 req/s with Redis caching at 100 connections (8.96x the preserved uncached run); legacy single-run result, not a new Stage 26 measurement.
- Measured MongoDB natural-scan vs named-index queries over 30 repeated reads of the 10k-video dataset: P95 12.21ms → 1.63ms (86.67% lower), with examined documents 10000 → 10.
- Measured direct FFmpeg processing of the deterministic 640x360 two-second fixture at 1005.19ms average across 3 runs.

## Limitations

- Legacy captures are one run per connection level, lack hardware metadata, and do not contain P95 values; use them as historical evidence, not a controlled statistical comparison.
- A skipped scenario has no measured value. Cloudinary, Redis, worker, and host availability determine which new tests can execute.
- HTTP latency P95/P99 in new runs are computed from individual Autocannon response events; multi-run summaries are means of the per-run values.
- Processing timings depend on the synthetic fixture, FFmpeg version/settings, worker concurrency, and media storage adapter documented in each raw file.
