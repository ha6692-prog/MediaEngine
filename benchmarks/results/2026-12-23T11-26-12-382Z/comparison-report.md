# Stage 26 performance benchmark report

Generated: 2026-12-23T12:26:20.258Z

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

## Reproducible run: `2026-12-23T11-26-12-382Z`

Raw measurements: [run directory](./).

- Dataset: 100 users / 10000 videos in `videotube_benchmark`.
- HTTP workload: 10, 50, 100 connections; 1s warm-up; 1s measured; 1 repetitions.
- Host: win32 10.0.26300; AMD Ryzen 7 7840HS w/ Radeon 780M Graphics     ; 16 logical CPUs; 16415322112 bytes RAM; Node v22.14.0.

### Measured HTTP scenarios

| Scenario | Conn. | Runs | Avg latency ms | P50 ms | P95 ms | P99 ms | Avg req/s | Errors | Error rate % | Timeouts | Timeout rate % | CPU % one core | Peak RSS MiB | Cache hit ratio |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| distributed-rate-limit (skipped) | 10 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| distributed-rate-limit (skipped) | 50 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| distributed-rate-limit (skipped) | 100 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-disabled-detail | 10 | 1 | 29.37 | 29.71 | 35.01 | 39.64 | 331.00 | 0 | 0.00 | 0 | 0.00 | 104.60 | 222.67 | not recorded |
| redis-disabled-detail | 50 | 1 | 135.70 | 132.73 | 188.73 | 196.23 | 345.00 | 0 | 0.00 | 0 | 0.00 | 106.73 | 257.17 | not recorded |
| redis-disabled-detail | 100 | 1 | 274.52 | 270.05 | 408.11 | 495.35 | 328.00 | 0 | 0.00 | 0 | 0.00 | 119.41 | 264.95 | not recorded |
| redis-disabled-listing | 10 | 1 | 51.41 | 50.89 | 65.89 | 89.07 | 188.00 | 0 | 0.00 | 0 | 0.00 | 119.01 | 137.04 | not recorded |
| redis-disabled-listing | 50 | 1 | 195.86 | 187.82 | 302.70 | 459.67 | 228.00 | 0 | 0.00 | 0 | 0.00 | 112.97 | 160.33 | not recorded |
| redis-disabled-listing | 100 | 1 | 485.78 | 437.86 | 706.15 | 814.25 | 164.00 | 0 | 0.00 | 0 | 0.00 | 111.76 | 188.58 | not recorded |
| redis-enabled-detail (skipped) | 10 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-detail (skipped) | 50 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-detail (skipped) | 100 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-listing (skipped) | 10 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-listing (skipped) | 50 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-enabled-listing (skipped) | 100 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-outage-detail (skipped) | 10 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-outage-detail (skipped) | 50 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-outage-detail (skipped) | 100 | 0 | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured | not measured |
| redis-outage-listing | 10 | 1 | 17.64 | 17.78 | 22.86 | 25.80 | 549.00 | 0 | 0.00 | 0 | 0.00 | 118.80 | 188.77 | not recorded |
| redis-outage-listing | 50 | 1 | 72.96 | 72.58 | 91.50 | 114.83 | 654.00 | 0 | 0.00 | 0 | 0.00 | 129.90 | 225.28 | not recorded |
| redis-outage-listing | 100 | 1 | 361.95 | 361.23 | 570.64 | 610.98 | 237.00 | 0 | 0.00 | 0 | 0.00 | 125.59 | 260.45 | not recorded |

### Fresh Redis comparisons

Percentage changes use matched connection levels and the mean of repeated runs. A missing side is reported as unavailable, not estimated.

| Endpoint | Conn. | Redis off avg req/s | Redis on avg req/s | Throughput ratio | Avg-latency change |
|---|---:|---:|---:|---:|---:|
| listing | 10 | 188.00 | not recorded | not measured | not measured |
| listing | 50 | 228.00 | not recorded | not measured | not measured |
| listing | 100 | 164.00 | not recorded | not measured | not measured |
| detail | 10 | 331.00 | not recorded | not measured | not measured |
| detail | 50 | 345.00 | not recorded | not measured | not measured |
| detail | 100 | 328.00 | not recorded | not measured | not measured |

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
Natural scan avg/P50/P95/P99: 11.72/10.38/18.06/19.23ms; indexed avg/P50/P95/P99: 0.97/0.89/1.40/1.73ms; P95 reduction: 92.23%; documents examined: 10000 → 10.

### processing/synchronous-processing.json

Status: **measured**.
Direct processing avg/P50/P95/P99: 732.54/617.11/963.83/963.83ms.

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
- Measured MongoDB natural-scan vs named-index queries over 30 repeated reads of the 10k-video dataset: P95 18.06ms → 1.40ms (92.23% lower), with examined documents 10000 → 10.
- Measured direct FFmpeg processing of the deterministic 640x360 two-second fixture at 732.54ms average across 3 runs.

## Limitations

- Legacy captures are one run per connection level, lack hardware metadata, and do not contain P95 values; use them as historical evidence, not a controlled statistical comparison.
- A skipped scenario has no measured value. Cloudinary, Redis, worker, and host availability determine which new tests can execute.
- HTTP latency P95/P99 in new runs are computed from individual Autocannon response events; multi-run summaries are means of the per-run values.
- Processing timings depend on the synthetic fixture, FFmpeg version/settings, worker concurrency, and media storage adapter documented in each raw file.
