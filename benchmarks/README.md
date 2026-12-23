# MediaEngine benchmarks

The Stage 26 harness extends the existing Autocannon measurements with
repeatable HTTP, database, and video-processing workloads. Run it only against
a non-production environment.

## Prerequisites

- MongoDB must have the existing `videotube_benchmark` dataset with exactly
  100 users and 10,000 videos. The runners verify counts and never seed, alter,
  or delete that dataset.
- FFmpeg must be installed and available to the backend.
- Redis and Cloudinary are optional for the overall run. Their dependent
  scenarios are recorded as skipped when unavailable or unconfigured.
- Set `MONGODB_URI`; set `CACHE_REDIS_URL` for cache tests and
  `QUEUE_REDIS_URL` for queue/worker tests. They may point to separate Redis
  instances. Set the Cloudinary and token credentials to measure HTTP upload
  acceptance and completion.

## Reproducible Stage 26 run

From the repository root in PowerShell:

```powershell
$env:BENCH_DURATION_SECONDS = "15"
$env:BENCH_WARMUP_SECONDS = "5"
$env:BENCH_REPETITIONS = "3"
npm run benchmark
```

The HTTP runner measures listing and detail routes with Redis disabled,
enabled, and unavailable at 10, 50, and 100 connections. It also compares
natural-scan and indexed database queries, and attempts a two-API-instance
distributed rate-limit test using shared queue/cache Redis configuration. The
processing runner uses a deterministic 640x360, two-second synthetic video
fixture and fixed FFmpeg settings for direct processing, asynchronous uploads
(when Cloudinary credentials are configured), queue concurrency, API load
during active processing, and controlled retry recovery.

The orchestrator uses one run ID across stages. Raw results and generated
fixture assets are saved under `benchmarks/results/<run-id>/`; the comparison
report is `comparison-report.md` in that run directory. `npm run benchmark:http`,
`npm run benchmark:processing`, and `npm run benchmark:report` run individual
stages. To make a short smoke run, lower `BENCH_DURATION_SECONDS`,
`BENCH_WARMUP_SECONDS`, and `BENCH_REPETITIONS` (minimum is one). Processing
workload controls include `BENCH_WORKER_CONCURRENCY`,
`BENCH_BACKGROUND_JOBS`, `BENCH_ASYNC_UPLOAD_JOBS`, and
`BENCH_BACKGROUND_HTTP_DURATION_SECONDS`.
The runners refuse to overwrite existing raw-output directories. If resuming
or isolating an individual stage, choose a new unique `BENCH_RUN_ID`; the
report generator may be rerun to regenerate only the derived comparison
report.

HTTP outputs retain individual Autocannon response-latency samples for exact
per-run P50/P95/P99 calculation, alongside request rate, average latency,
errors, timeouts, cache hit ratio, API CPU and peak RSS. The database output
records query percentiles and explain-plan documents/keys examined. Processing
outputs separately record asynchronous acceptance latency, queue wait,
processing duration, end-to-end completion, jobs/minute, and worker-process
CPU/RSS. Host, Node, workload, fixture hash, and FFmpeg settings are recorded
with results. HTTP measurements report CPU/RSS for the API process;
processing worker CPU/RSS exclude FFmpeg child-process resource use.

Historical captures under `benchmarks/redis-10k/` and
`benchmarks/video-feed-before-redis.json` are preserved. The report parses the
10k before/after captures without rewriting them. Those legacy captures are
single runs and lack host metadata and P95, so they are not statistically
controlled against new runs. A comparison is only computed when both relevant
measurements exist; unavailable measurements remain explicitly unavailable.
No result implies exactly-once processing or guaranteed zero data loss.
