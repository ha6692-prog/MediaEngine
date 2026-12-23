# MediaEngine

MediaEngine is an Express and MongoDB media API with authenticated creator and
community features, cache-assisted video feeds, asynchronous video processing,
and HLS playback. The project focuses on making media work recoverable and
observable rather than keeping long-running FFmpeg jobs inside request
lifetimes.

> **Repository status:** This README describes code and test evidence currently
> present in this checkout. A full application Docker image/Compose deployment
> and a GitHub Actions workflow are not present yet. `docker-compose.yml`
> currently starts only the two Redis dependencies. Do not treat it as a
> complete or production-ready deployment.

## Engineering overview

- Express API with JWT access/refresh authentication, cookie CSRF protection,
  request IDs, response envelopes, bounded rate limits, and error handling.
- MongoDB-backed users, videos, playlists, comments, likes, subscriptions,
  tweets, and watch history.
- Redis cache-aside for selected video feed reads, with database fallback when
  Redis is unavailable.
- Redis-backed distributed rate limiting with atomic Lua counters and
  per-policy fail-open/fail-closed behavior.
- BullMQ video jobs with MongoDB processing intents, retry/reconciliation,
  versioned job IDs, lease ownership, and stale-worker fencing.
- FFmpeg/FFprobe validation, video variants, thumbnail creation, local HLS
  packaging, and authenticated HLS delivery for unpublished owner media.
- Pino JSON logging and Prometheus metrics on the API health/metrics endpoint.

## Technology

| Area | Implemented technology |
|---|---|
| Runtime/API | Node.js ES modules, Express 5 |
| Persistence | MongoDB, Mongoose |
| Cache/rate-limit | Redis (`redis` client) |
| Background processing | BullMQ, ioredis |
| Media | FFmpeg, FFprobe, local HLS files |
| Source and processed assets | Cloudinary adapter |
| Logging/metrics | Pino, pino-http, prom-client |
| Benchmarking | Autocannon, deterministic FFmpeg fixture |

Mongoose 9 declares Node.js `>=20.19.0`. This repository currently has no
`engines` declaration; the benchmark run in this checkout used Node
`v22.14.0`.

## Architecture

```mermaid
flowchart LR
    Client[Browser or API client] --> API[Express API]
    API --> Mongo[(MongoDB)]
    API --> Cache[(Cache Redis)]
    API --> Queue[(BullMQ Redis)]
    API --> Cloud[Cloudinary source and output assets]
    Queue --> Worker[Video worker]
    Worker --> Mongo
    Worker --> Cloud
    Worker --> FFmpeg[FFmpeg and FFprobe]
    Worker --> HLS[(Local HLS storage)]
    Client -->|Published HLS requests| API
    API --> HLS
    Prom[Prometheus] -->|Bearer token| API
    Grafana[Grafana] --> Prom
```

The Redis roles are configured independently with `CACHE_REDIS_URL` and
`QUEUE_REDIS_URL`; `REDIS_URL` is a compatibility fallback. MongoDB is
essential to API readiness. Cache Redis and the queue are optional or degraded
according to configuration. HLS output uses local storage under
`storage/hls` by default; separate API instances must share that directory for
HLS requests to work across instances.

## Data model overview

The Mongoose models in `src/models/` include:

- **User:** unique username and email, profile media, password hash, refresh
  token hash, token version, and referenced watch-history videos.
- **Video:** owner, title/description, publication state, view count, media
  metadata, Cloudinary identifiers, generated variants, HLS metadata, and
  private processing status/version/ownership fields.
- **Processing intent:** embedded state on a video (`PENDING`, `SUBMITTED`,
  `COMPLETED`, or `FAILED`) used to reconcile queue submissions.
- **Comment, Like, Subscription, Playlist, Tweet:** community and creator
  relationships with owner references and relevant uniqueness/index rules.
- **WatchHistory:** unique user/video playback progress with last-watched
  time.

Video processing fields, source identifiers, lease owner, lease expiry,
idempotency hashes, and the full intent are excluded from normal public
serialization. The code defines named indexes for feed ordering, creator
queries, processing-intent reconciliation, leases, and idempotency.

## HTTP request lifecycle

`src/app.js` installs request logging and correlation headers, security and
body middleware, CSRF validation, health routes, global API rate limiting, and
the feature routers. Authenticated requests accept bearer JWTs or the
HttpOnly `accessToken` cookie. Cookie-authenticated state-changing requests
also require the CSRF cookie value in `X-CSRF-Token`.

Successful JSON responses use:

```json
{
  "statusCode": 200,
  "success": true,
  "message": "Success",
  "data": {}
}
```

Errors use `statusCode`, `success: false`, `message`, `data: null`, and an
`errors` array. The middleware maps validation and client errors to sanitized
messages and does not return internal exception details.

The API assigns or accepts a validated `X-Correlation-ID`, then returns it as
both `X-Correlation-ID` and `X-Request-ID`. Processing upload and retry
requests pass the correlation ID into BullMQ job data so worker logs can be
correlated.

## Redis cache-aside

The selected default video feed uses Redis cache-aside with a short TTL and a
versioned list key. A cache miss loads MongoDB and populates Redis. Cache
invalidation deletes detail entries and increments the feed version. Concurrent
loads are coalesced locally and may use a short Redis lock. Reads bypass cache
when Redis is disabled, unready, or errors; MongoDB remains the source of truth.
The response `X-Cache` header identifies `HIT`, `MISS`, or `BYPASS` where
implemented.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant R as Cache Redis
    participant M as MongoDB
    C->>A: Request default video feed
    A->>R: Read versioned cache key
    alt cache hit
        R-->>A: Cached page
    else miss or Redis unavailable
        A->>M: Query videos and count
        M-->>A: Page and count
        opt Redis available
            A->>R: Store page with TTL
        end
    end
    A-->>C: Response and X-Cache status
```

## Distributed rate limiting

Rate-limit keys are hashed before they are stored. Redis runs an atomic Lua
increment-and-TTL operation, so multiple API instances share counters without
a read/modify/write race. Policies distinguish IP and authenticated-user
identity. Current policies cover the global API, login, registration, token
refresh, feed listing, uploads, and processing retry. Login/registration and
other security-sensitive policies fail closed on Redis failure; selected
general-read policies fail open. Responses include standard `RateLimit-*`
headers and legacy `X-RateLimit-*` headers.

## BullMQ processing workflow

1. The authenticated client uploads multipart video data with an
   `Idempotency-Key`.
2. The API validates the source, persists an unpublished video and embedded
   processing intent in MongoDB, then submits a versioned BullMQ job.
3. If queue submission fails, the MongoDB intent remains pending and is
   retried by bounded reconciliation in the worker.
4. The worker claims a version/owner lease, reports progress, and renews the
   lease while processing.
5. FFmpeg outputs are staged; completion is persisted only by the current
   owner/version. A stale worker cannot publish newer output.
6. Failures are retried with bounded attempts/backoff; incomplete media is
   cleaned up where possible. Failed unpublished videos can be retried through
   the API.

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant DB as MongoDB intent
    participant Q as BullMQ / Redis
    participant W as Worker
    participant Media as Cloudinary and local HLS
    Client->>API: Multipart upload + Idempotency-Key
    API->>DB: Store video + PENDING intent
    API->>Q: Submit versioned job
    alt queue unavailable
        API-->>Client: 202 accepted, queuePending=true
        Note over DB,W: Reconciler retries the durable intent later
    else queued
        API-->>Client: 202 accepted
        Q->>W: Process job with correlation ID
    end
    W->>DB: Claim/renew owner lease
    W->>Media: Download, transcode, thumbnail, HLS
    W->>DB: Fenced completion update
    Client->>API: Poll processing status
    API-->>Client: Status and progress
```

## FFmpeg and HLS

FFmpeg/FFprobe validate sources, transcode supported variants, create
thumbnails, and generate HLS playlists and segments. The current HLS storage
provider is local-only. Published playlists/segments are served with short
cache lifetimes; unpublished output is private and served only to its owner.
The HLS storage directory must be persistent and shared by every API process
that serves those assets.

## Reliability and security

- MongoDB uses bounded connection/operation timeouts and is an essential
  dependency.
- Redis cache failures bypass cache; queue submissions use persisted MongoDB
  intents and reconciliation.
- Processing ownership leases are renewed and enforced for progress,
  completion, and failure writes.
- Idempotency keys and versioned job identifiers prevent duplicate requests
  from creating a second logical processing version.
- FFmpeg and media operations have bounded timeouts; partial output cleanup is
  attempted on failure.
- Access and refresh cookies are HttpOnly; refresh tokens are stored as hashes
  and rotated. Token versions support revocation.
- Cookie-based state changes require CSRF validation. Input, file signature,
  source size/duration/dimensions, and media storage results are validated.
- Helmet, CORS configuration, Mongo sanitization, and bounded rate limits are
  installed in the HTTP middleware stack.

These controls provide recoverability and fencing, not exactly-once execution
or guaranteed zero data loss. Queue Redis, MongoDB, Cloudinary, and local HLS
files are not one transaction. See [Fault tolerance](docs/FAULT-TOLERANCE.md)
for remaining durability limitations.

## Observability

Pino and pino-http emit structured JSON logs. Prometheus metrics are exposed at
`GET /health/metrics`; in production configure `METRICS_TOKEN` and scrape with
`Authorization: Bearer <token>`. Readiness is available at
`GET /health/ready`, and liveness at `GET /health/live`.

The committed `prometheus.yml` scrapes the API target; the committed Grafana
dashboard uses the API-exported metrics. The separate worker process updates
queue gauges and job metrics in its own in-memory registry, but it does not
currently expose a scrape endpoint. Therefore those worker-process samples are
not available to the supplied Prometheus target. See
[Observability notes](docs/OBSERVABILITY.md).

## Local installation

Prerequisites: Node.js `>=20.19.0`, npm, MongoDB, and FFmpeg/FFprobe on `PATH`.
Redis is needed for cache, rate-limit, and BullMQ functionality. Cloudinary
credentials are required for real uploads and provider-backed processing.

```powershell
npm ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Edit `.env` before starting:

1. Set strong, different values for access, refresh, CSRF, and metrics secrets.
2. Point `MONGODB_URI` at MongoDB.
3. Set `FFMPEG_PATH` and `FFPROBE_PATH` if the executables are not on `PATH`.
4. Add Cloudinary credentials for real media uploads.
5. To enable Redis cache, set `REDIS_ENABLED=true` and `CACHE_REDIS_URL`.
6. To enable asynchronous processing, set `QUEUE_ENABLED=true`, configure
   `QUEUE_REDIS_URL`, and run a worker in addition to the API.

Start the API:

```powershell
npm start
```

Start a worker in another terminal after enabling the queue and starting Redis:

```powershell
npm run worker:video
```

HLS output defaults to `storage/hls`; set `HLS_STORAGE_DIR` to an absolute,
persistent path if required. `QUEUE_ENABLED` is false and `REDIS_ENABLED` is
false in the example configuration until explicitly enabled.

## Docker instructions and current status

There is **no application Dockerfile or full application Compose deployment in
this checkout**. The existing Compose file only starts independent cache and
queue Redis services, configured with `allkeys-lru` and `noeviction`
respectively. It maps Redis to host ports 6379 and 6380. Docker commands have
not been verified in this environment.

If Docker Compose is installed, the existing Redis-only development
dependencies can be started and inspected with:

```powershell
docker compose config
docker compose up -d redis-cache redis-queue
docker compose ps
docker compose logs -f redis-cache redis-queue
docker compose down
```

This does not start MongoDB, the Express API, or the video worker. The Compose
ports should not be exposed in a production network. `docker compose down`
does not remove named volumes; do not use `down -v` if Redis queue data must be
retained. Full container installation steps remain blocked on implementing and
verifying the application/worker images and their shared durable HLS storage.

## Environment variable reference

Use `.env.example` as the current variable list. Set secrets locally; never
copy its placeholder values into production.

| Group | Variables |
|---|---|
| HTTP/security | `PORT`, `ACCESS_TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `CSRF_SECRET`, `ACCESS_TOKEN_EXPIRY`, `REFRESH_TOKEN_EXPIRY`, `JWT_ISSUER`, `JWT_AUDIENCE`, `COOKIE_DOMAIN`, `CORS_ORIGINS`, `TRUST_PROXY_HOPS` |
| MongoDB | `MONGODB_URI`, optional `MONGODB_DB_NAME`, `MONGODB_SERVER_SELECTION_TIMEOUT_MS`, `MONGODB_WAIT_QUEUE_TIMEOUT_MS`, `MONGODB_SOCKET_TIMEOUT_MS` |
| Redis/cache | `REDIS_ENABLED`, `REDIS_URL`, `CACHE_REDIS_URL`, `REDIS_COMMAND_TIMEOUT_MS` |
| Queue/worker | `QUEUE_ENABLED`, `QUEUE_REDIS_URL`, `QUEUE_REDIS_COMMAND_TIMEOUT_MS`, `VIDEO_WORKER_CONCURRENCY`, `VIDEO_INTENT_RECONCILE_INTERVAL_MS` |
| Media | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `MEDIA_STORAGE_TIMEOUT_MS`, `FFMPEG_PATH`, `FFPROBE_PATH`, `FFMPEG_TIMEOUT_MS`, `FFMPEG_THREADS`, `FFMPEG_VIDEO_CRF`, `FFMPEG_VIDEO_PRESET`, `FFMPEG_AUDIO_BITRATE`, `FFMPEG_MAX_CONCURRENT_JOBS`, `VIDEO_VARIANT_RESOLUTIONS`, `MAX_VIDEO_SOURCE_BYTES`, `MAX_VIDEO_DURATION_SECONDS`, `MAX_VIDEO_WIDTH`, `MAX_VIDEO_HEIGHT`, `VIDEO_PROCESSING_TEMP_DIR` |
| HLS | `HLS_STORAGE_PROVIDER` (currently `local`), `HLS_STORAGE_DIR`, `HLS_SEGMENT_DURATION_SECONDS` |
| Observability | `LOG_LEVEL`, `METRICS_ENABLED`, `METRICS_TOKEN`, `METRICS_SAMPLE_INTERVAL_MS` |

## API documentation

The static OpenAPI 3.1 specification is
[docs/openapi.yaml](docs/openapi.yaml). It is not currently served by a
Swagger UI route. It covers the implemented Express routes, auth modes,
schemas, processing state, HLS assets, pagination, rate-limit headers, and
error envelopes.

## Tests and verification

These are the repository's targeted scripts; `npm test` is still the default
placeholder and is not a test suite. Most integration tests use isolated
MongoDB database names. Queue tests require reachable Redis. FFmpeg/HLS tests
require the native tools. The media-service test uses a local controlled
storage adapter; real Cloudinary verification is a separate external
integration.

```powershell
npm run test:security
npm run test:observability
npm run test:video-api
npm run test:video-intent
npm run test:video-media
npm run test:queue
npm run test:video-worker
npm run test:fault-tolerance
npm run test:ffmpeg
npm run test:hls
npm run test:rate-limit
npm run test:rate-limit-http
npm run test:cache
npm run test:cache-integration
```

Other scripts can be run directly, for example
`node scripts/test-user-model.js` and `node scripts/test-content-models.js`.
Tests that use Cloudinary, such as `node scripts/test-cloudinary.js`, require
valid external credentials and should not be run as ordinary offline tests.

## Measured benchmark results

The detailed, raw-backed report is
[benchmarks/STAGE26-RESULTS.md](benchmarks/STAGE26-RESULTS.md); raw benchmark
captures and the deterministic fixture are under
`benchmarks/results/2026-12-23T11-47-36-025Z/`.

The latest repeated smoke run measured an indexed-query P95 of 1.63 ms versus
12.21 ms for a forced natural scan (30 reads each; 86.67% lower), examining
10 instead of 10,000 documents. Direct processing of the deterministic
640×360 two-second fixture averaged 1005.19 ms over three runs. The HTTP run
used two-second warm-up, three-second measured intervals, two repetitions, and
10/50/100 connections. Redis-enabled comparisons, distributed rate limiting,
queue recovery, API-under-worker load, and Cloudinary upload completion were
not measured because Redis was unavailable. The report preserves skipped
cases rather than estimating them.

## Engineering trade-offs and known limitations

- MongoDB stores durable processing intent, but MongoDB, Redis, Cloudinary, and
  local HLS output are not one atomic transaction. Recovery may repeat
  processing; orphaned provider files remain possible if cleanup itself fails.
- Local HLS is not shared automatically across hosts. A multi-instance
  deployment must supply shared durable media storage or implement another
  supported provider.
- Cloudinary remains the external source/processed-asset provider in the
  production processing adapter. A local controlled adapter is available in
  media tests, not as a configured production storage backend.
- Worker metrics are maintained in the worker process but are not exposed to
  Prometheus by the current configuration.
- Full Docker application packaging and GitHub Actions CI have not been
  implemented or verified in this checkout.
- The Stage 26 current run is a short repeated smoke run, not a capacity test.
  Historical Redis captures are single runs without complete host metadata.
  They are not a controlled statistical comparison.
- Exactly-once execution and guaranteed zero data loss are not claimed.
