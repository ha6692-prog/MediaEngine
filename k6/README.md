# MediaEngine k6 workloads

This harness exercises the existing API; it does not change application
security or disable production rate limits. Run it only against an isolated
benchmark database, isolated cache/queue Redis instances, and disposable
benchmark credentials. Never aim it at production.

## Install and smoke

Install the k6 CLI using the official k6 installation instructions for your
OS, then verify `k6 version`. The repository does not bundle the k6 binary.

Start the API against a completed benchmark database and isolated services.
Use a least-privilege bearer token and a published video ID from that dataset
for scenarios that need authentication or a detail key.

```powershell
$env:MONGODB_DB_NAME = "mediaengine_bench_100k_seed_20261224_v2"
$env:MONGODB_COMMAND_METRICS = "true"
$env:METRICS_TOKEN = "use-a-local-random-metrics-token"
$env:K6_METRICS_TOKEN = $env:METRICS_TOKEN
$env:K6_BASE_URL = "http://127.0.0.1:8001"
$env:K6_SCENARIO = "cached-list"
$env:K6_LOAD_MODE = "vus"
$env:K6_TOTAL_REQUESTS = "1000"
$env:K6_SEED = "20261224"
$env:K6_VUS = "10"
$env:K6_WARMUP_SECONDS = "5"
npm run benchmark:k6
```

`MONGODB_COMMAND_METRICS=true` enables MongoDB command monitoring at API
startup; restart the API after changing it. The bounded
`mediaengine_mongodb_commands_total{command=...}` metric is collected only
when this option is enabled. Command labels are fixed, not query values or
document identifiers.

The runner checks for at least 1 GiB free RAM and 5 GiB free disk before
starting. It refuses to lower the RAM floor. It also requires an explicit
`K6_ALLOW_HIGH_LOAD=true` for runs with at least 100K requests or more than
100 VUs. Start with smoke and baseline runs; only increase load after reviewing
their pass status, resource snapshots, and MongoDB/Redis health.

## Workloads

Set `K6_SCENARIO` to one of:

| Scenario | Requests |
|---|---|
| `cached-list` | First-page public listing |
| `cached-detail` | Published video detail; requires `K6_VIDEO_ID` |
| `uncached-read` | Search request that bypasses response caching |
| `mixed-read-write` | Seeded probabilistic mix targeting 60% listing, 20% detail, 10% authenticated-user reads, and 10% playback-progress writes; requires `K6_VIDEO_ID` and `K6_BEARER_TOKEN` |
| `viral-video-hot-key` | Repeated detail requests for one published video |
| `cache-expiration-spike` | Warms the listing in setup, then starts the burst after the configured TTL plus jitter |
| `concurrent-authenticated` | Authenticated current-user reads |
| `processing-active` | Authenticated processing-status requests; the runner first verifies the selected video is `PROCESSING` |
| `redis-failure-recovery` | Listing requests while the isolated cache Redis proxy is turned off and restored; arrival-rate mode only |

For authenticated scenarios, inject a disposable test token through
`K6_BEARER_TOKEN`. No test account credentials or secrets are stored in the
repository or benchmark output. The mixed write uses the existing
`POST /api/v1/watch-history/videos/:videoId/progress` API with a bounded
progress value. Production auth, CSRF rules, and rate limits remain in force.

For `processing-active`, use an owner token and a long-running job on an
isolated worker. The runner refuses to start unless
`GET /api/v1/videos/:videoId/processing` reports `PROCESSING` immediately
before the run. This preflight does not guarantee the job remains active for
the whole workload; choose a fixture/job long enough for the planned duration.

## Request budgets and load modes

`K6_TOTAL_REQUESTS` accepts `1000`, `10000`, `100000`, `500000`, or `1000000`.
In fixed-VU mode, one iteration makes exactly one API request; the requested
iteration count is exact if k6 completes the run. The report distinguishes
attempted from completed requests.

```powershell
# Fixed VU count: VUs are virtual users, not guaranteed TCP connections.
$env:K6_LOAD_MODE = "vus"
$env:K6_VUS = "50"
$env:K6_TOTAL_REQUESTS = "10000"
npm run benchmark:k6

# Controlled arrival rate; request budget must divide evenly by the rate.
$env:K6_LOAD_MODE = "arrival"
$env:K6_ARRIVAL_RATE = "100"
$env:K6_TOTAL_REQUESTS = "10000"
$env:K6_PREALLOCATED_VUS = "100"
$env:K6_MAX_VUS = "250"
npm run benchmark:k6
```

In arrival-rate mode, the configured budget is the scheduled iteration count;
dropped iterations and actual API requests are separately reported. k6 virtual
users, active HTTP requests, and TCP connections are different quantities.
k6 reuses HTTP connections by default, so `K6_VUS` is not described as an
exact socket count.
The mixed scenario uses `K6_SEED` (default `20261224`) with deterministic
per-VU/per-iteration selection. Keep the same seed and workload config for
repeat comparisons.

Progressive concurrency runs are separate fixed-request-budget runs at
10/50/100/250/500/1,000 VUs. They stop at the first failed k6 run or if free
RAM falls under the configured minimum:

```powershell
$env:K6_PROGRESSIVE_CONFIRMED = "true" # only after smoke/baseline review
$env:K6_TOTAL_REQUESTS = "1000"
$env:K6_SCENARIO = "cached-list"
.\scripts\k6\run-progressive.ps1

# Optionally select a smaller progression:
.\scripts\k6\run-progressive.ps1 -Levels "10,50,100"
```

High-load progression also requires `K6_ALLOW_HIGH_LOAD=true`; the default
runner gate is intentional.

## Redis outage/recovery scenario

Use an isolated cache Redis upstream. Keep BullMQ on a separate queue Redis so
the fault injection does not interrupt shared queue state. Start the local
fault proxy and configure the API's `CACHE_REDIS_URL` to its proxy endpoint.
The control endpoint and data proxy bind to loopback by default.

```powershell
$env:K6_REDIS_UPSTREAM_URL = "redis://127.0.0.1:6382"
$env:K6_FAULT_TOKEN = [guid]::NewGuid().ToString() + [guid]::NewGuid().ToString()
$env:CACHE_REDIS_URL = "redis://127.0.0.1:6383"
# Keep QUEUE_REDIS_URL pointed at the isolated queue Redis, not this proxy.
node scripts\k6\redis-fault-proxy.js
```

In another terminal, with the API already using that cache proxy:

```powershell
$env:K6_SCENARIO = "redis-failure-recovery"
$env:K6_LOAD_MODE = "arrival"
$env:K6_TOTAL_REQUESTS = "1000"
$env:K6_ARRIVAL_RATE = "10"
$env:K6_OUTAGE_AFTER_SECONDS = "5"
$env:K6_OUTAGE_DURATION_SECONDS = "5"
$env:K6_FAULT_CONTROL_URL = "http://127.0.0.1:8399/state"
npm run benchmark:k6
```

The runner restores Redis availability in cleanup if a run exits during the
outage. Keep the proxy process local and stop it with Ctrl+C after the run.
The outage timer starts after the configured k6 warm-up period. This helper
must not be pointed at production or shared Redis.

## Collected output and interpretation

Each run gets a new directory at `benchmarks/k6/<run-id>/` containing:

- `config.json` (secrets redacted)
- `raw-metrics.jsonl` and `k6-summary.json`
- before/after API and optional worker Prometheus snapshots
- `report.json`, `report.md`, and `k6.log`

The report includes attempted/completed/successful requests, unexpected
failures, timeouts, dropped iterations, request rate and latency percentiles,
cache-hit ratio, MongoDB command counts, API process CPU/RSS and event-loop
lag when exposed by Prometheus. Queue/worker metrics are included only if an
independently scrapeable `K6_WORKER_METRICS_URL` is configured. The current
worker runs a separate in-memory Prometheus registry and does not expose a
scrape endpoint by default, so worker metrics will otherwise be marked
unavailable. The API's queue gauges are process-local and are not represented
as worker metrics. Queue waiting-time histograms are not currently exposed.
Host CPU utilization is sampled across logical processors, and API-process
CPU time/RSS are reported separately. Prometheus Mongo/cache deltas include
the setup warm-up activity; the k6 custom API counters and latency trend
exclude it.

No k6 throughput or capacity measurements are checked in for this harness
until a real k6 run completes. A missing CLI, API, metrics endpoint, or
benchmark service is reported as unavailable/failure rather than replaced by
estimated values.

Prometheus values are before/after snapshots; MongoDB command counters require
the opt-in above. Cache hit ratio uses observed `X-Cache` responses when
available. Reports do not infer server capacity from a short run or extrapolate
to a million requests. A million-request target is recorded as completed only
if k6 actually finishes the configured request budget with no dropped work
and the report shows the measured result.

Each run performs a five-second sequential API warm-up by default; change
`K6_WARMUP_SECONDS` (0-600) to control it. Warm-up requests are present in
the raw k6 stream but excluded from the harness's measured API request
counters and API latency trend. Cache-expiration workload separately warms
the listing and starts the measured burst after TTL plus configured jitter.
Run repeated samples into separate folders:

```powershell
npm run benchmark:k6:repeat -- -Repeats 3
```

The repeat runner stops on the first failed run. Check each report before
starting a later high-load progression. The Redis fault proxy has a local
smoke test:

```powershell
npm run test:k6:fault-proxy
```
