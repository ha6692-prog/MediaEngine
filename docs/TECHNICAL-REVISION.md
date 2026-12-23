# MediaEngine technical revision guide

This guide maps responsibilities and the main communication paths in the
current repository. It describes the implemented Node/Express, MongoDB,
Redis, BullMQ, FFmpeg, Cloudinary, and local-HLS design; it does not describe
the not-yet-implemented full Docker deployment or CI workflow.

## Request path

```mermaid
flowchart TD
    Client --> App[src/app.js]
    App --> Obs[requestObservability]
    App --> Sec[Helmet, CORS, CSRF, sanitization]
    App --> Limit[rateLimit.middleware.js]
    Limit --> Routes[src/routes]
    Routes --> Auth[auth.middleware.js]
    Routes --> Controllers[src/controllers]
    Controllers --> Models[src/models]
    Controllers --> Cache[cache.service.js]
    Controllers --> Services[src/services]
    Services --> Mongo[(MongoDB)]
    Services --> Redis[(Redis)]
    Controllers --> Response[ApiResponse or ApiError]
```

`src/app.js` mounts the route groups. `requestObservability` assigns request
and correlation identifiers before feature routes execute. Authentication
guards private operations; the error middleware emits the common error
envelope. Rate limiting is applied globally and at selected sensitive routes.

## Files and ownership

| File or directory | Responsibility |
|---|---|
| `src/app.js` | Express middleware order, root/health routes, and feature-router mounting |
| `src/index.js` | API startup, Mongo/Redis connection, HTTP listener, signal shutdown |
| `src/routes/*.routes.js` | HTTP method/path definitions and middleware/controller wiring |
| `src/controllers/*.controller.js` | Request validation, ownership checks, service calls, response shapes |
| `src/middlewares/auth.middleware.js` | Access JWT verification and user lookup |
| `src/middlewares/csrf.middleware.js` | Cookie-authenticated mutation protection |
| `src/middlewares/rateLimit.middleware.js` | Policy identity, headers, fail-open/fail-closed behavior |
| `src/middlewares/observability.middleware.js` | Pino HTTP logging, request ID, response ID headers, HTTP metrics |
| `src/middlewares/error.middleware.js` | Sanitized API error translation |
| `src/models/*.model.js` | MongoDB schema, indexes, and relations |
| `src/services/cache.service.js` | Redis cache-aside, expiry, stampede coalescing, invalidation |
| `src/services/rateLimit.service.js` | Hashed shared Redis counters and atomic Lua operation |
| `src/queues/video.queue.js` | BullMQ queue-producer lifecycle and queue connection |
| `src/services/videoJob.service.js` | Processing state transition, versioned job IDs, queue submission |
| `src/services/videoIntent.service.js` | MongoDB durable intent submission and reconciliation |
| `src/services/videoProcessing.service.js` | Lease ownership, progress, fenced completion/failure |
| `src/services/videoMediaProcessing.service.js` | Source download, variants, thumbnails, HLS and cleanup |
| `src/services/ffmpeg.service.js`, `src/services/hls.service.js` | FFmpeg/FFprobe commands and HLS packaging |
| `src/services/hlsStorage.service.js` | Local HLS path validation, persistence and cleanup |
| `src/workers/video.worker.js` | BullMQ job execution, retries, metrics, and worker resource cleanup |
| `src/workers/index.js` | Worker startup, periodic intent reconciliation, queue gauges, signal shutdown |
| `src/utils/logger.js`, `src/utils/metrics.js` | Pino configuration and Prometheus metric registry |
| `src/config/*.js` | Environment validation and runtime policy configuration |
| `scripts/test-*.js` | Targeted model, API, queue, media, security and fault-injection tests |
| `scripts/benchmark-*.js` | Reproducible HTTP, database and processing benchmark runners |

## Processing and failure recovery

```mermaid
sequenceDiagram
    participant API as Video API controller
    participant DB as Video document
    participant Queue as BullMQ
    participant Worker
    participant Media as Cloudinary/local HLS
    API->>DB: Save QUEUED video and PENDING intent
    API->>Queue: Add versioned job with correlationId
    Queue-->>Worker: Deliver job and retry metadata
    Worker->>DB: Claim owner lease
    Worker->>Media: Process source and stage outputs
    Worker->>DB: Complete only if version/owner/lease still match
    alt queue unavailable
        API->>DB: Preserve pending intent and retry time
        Worker->>DB: Reconcile due intents later
    else processing failure
        Worker->>DB: Record retry or terminal failure
        Worker->>Media: Remove uncommitted outputs where possible
    end
```

MongoDB records the desired work before queue submission. The queue is
at-least-once; processing version, job ID, and owner lease prevent stale work
from committing as the newest result. Media output and MongoDB state do not
participate in one distributed transaction, so retry, orphan cleanup, and
durability limitations remain.

## Tests and fixtures

Integration scripts select database names such as
`mediaengine_stage20_api_tests` and `mediaengine_stage20_worker_tests`; the
worker test adds a run-specific queue prefix. Media and HLS tests create
temporary directories and a `ControlledStorage` adapter so FFmpeg processing
can be exercised without Cloudinary. The asynchronous upload route itself uses
the real Cloudinary adapter; this repository does not provide a production
local-storage backend for that route.

The current benchmark run and raw evidence are under
`benchmarks/results/2026-12-23T11-26-12-382Z/`. See
[`benchmarks/STAGE26-RESULTS.md`](../benchmarks/STAGE26-RESULTS.md) for what
was measured and which workloads did not run.

## Operational boundaries

- MongoDB is essential to readiness. Redis cache is optional; the queue can be
  disabled, but asynchronous processing requires a reachable BullMQ Redis.
- Prometheus currently scrapes the API. Worker-side metrics are not exposed
  over HTTP by the standalone worker entrypoint.
- HLS storage is local. Multi-instance HLS delivery requires shared storage.
- `docker-compose.yml` currently describes the Redis dependencies only; there
  is no application/worker Dockerfile or complete compose stack.
- No GitHub Actions workflow is present yet.
