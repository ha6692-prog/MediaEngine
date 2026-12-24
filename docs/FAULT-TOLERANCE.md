# Fault Tolerance and Durability

## Recovery Behavior

- Cache Redis failures degrade to cache misses and bypass behavior.
- Queue Redis failures leave embedded processing intents in MongoDB for bounded
  reconciliation. Failed BullMQ records are re-armed from a still-pending
  intent; submission retries use bounded exponential backoff.
- MongoDB connection selection, pool checkout, and socket operations have
  bounded timeouts, with driver buffering disabled. MongoDB remains essential;
  Redis cache failures bypass caching.
- BullMQ retries transient failures with exponential backoff and three attempts.
  A job is allowed three stalled recoveries before its persistent processing
  record requires an explicit retry.
- Processing leases are renewed while work is active. Expired leases can be
  reclaimed, and progress, completion, and failure writes require the current
  owner and an unexpired lease.
- Duplicate job IDs and CAS state filters make repeated execution idempotent.
- FFmpeg/FFprobe, source downloads, Cloudinary requests, and Redis/Mongo
  operations are bounded. FFmpeg and FFprobe processes receive graceful
  termination followed by forced termination during shutdown.
- Processing output directories and uncommitted Cloudinary/HLS assets are
  cleaned on failure or stale completion. HLS output is staged under a unique
  processing-owner path and becomes addressable only after its MongoDB
  completion write succeeds.
- API shutdown stops accepting HTTP requests, drains connections for a bounded
  grace period, then closes its queue producer, MongoDB, and cache Redis
  connections. Worker shutdown aborts active media work before closing BullMQ
  and its Redis and MongoDB connections. SIGINT and SIGTERM use the same path.

## Redis Deployment

Use `CACHE_REDIS_URL` for application caching and `QUEUE_REDIS_URL` for BullMQ.
`REDIS_URL` remains the compatibility fallback. `docker-compose.yml` runs cache
Redis with `allkeys-lru` and queue Redis with `noeviction`, AOF, and a persistent
data volume. Set the role-specific URLs to distinct hosts in deployment.

The cache Redis policy is `allkeys-lru`. Queue Redis uses `noeviction` and
persistence in the provided deployment example.

## Remaining Limitations

Execution is at-least-once or effectively-once for the same version; it is not
exactly-once. A crash after Cloudinary uploads but before MongoDB completion can
leave orphaned assets if the provider accepted an upload but its response was
lost, or if cleanup is unavailable. MongoDB records processing intent before
queue submission, but it does not transactionally include Redis, Cloudinary, or
local HLS files. Queue recovery depends on MongoDB availability and Redis
retention/persistence; AOF and a mounted volume reduce but do not eliminate
loss. Local HLS output must be on storage shared by every API instance serving
the video. A simultaneous MongoDB, queue, and media-storage outage can still
lose work or leave orphaned files. Retries may execute media work more than
once, and the system does not guarantee exactly-once execution or zero data
loss.

## Recovery Tests

`npm run test:video-intent` injects an unreachable queue Redis and checks that
both direct queue submission and reconciliation retain a retryable MongoDB
intent. `npm run test:video-media` injects a storage failure after video
variants have uploaded and verifies that uncommitted variants and staged HLS
files are removed. `npm run test:fault-tolerance` checks expired-lease recovery,
stale-owner fencing, deletion during processing, storage failure, and FFmpeg
timeout termination. `npm run test:video-worker:real` uses an actual FFmpeg
fixture and BullMQ worker to test durable intent reconciliation, cleanup and
retry after a partial media failure, Redis interruption during active
processing, producer reconnection, stale-version fencing, and expired-lease
recovery. It uses a unique MongoDB database and queue prefix plus temporary
media directories; point it at isolated MongoDB and Redis services. It does
not flush Redis or remove existing datasets.

The producer fails queue commands promptly while Redis is unavailable, then
reconnects in the background with capped exponential backoff. Recovery still
depends on the durable MongoDB intent and subsequent reconciliation; this does
not make queue submission transactional.

These integration tests require configured MongoDB and FFmpeg/FFprobe; tests
that exercise queue submission or workers additionally require reachable
Redis. The real worker test also requires local FFmpeg encoders used by its
synthetic fixture.
