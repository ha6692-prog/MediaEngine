# Fault Tolerance and Durability

## Recovery Behavior

- Cache Redis failures degrade to cache misses and bypass behavior.
- Queue Redis failures leave embedded processing intents in MongoDB for bounded
  reconciliation.
- MongoDB operations use server-selection and socket timeouts. MongoDB remains
  essential; Redis and cache data are recoverable or optional.
- BullMQ retries transient failures with exponential backoff and three attempts.
- Processing leases prevent stale workers from claiming a newer processing
  version. Expired leases can be reclaimed by reconciliation.
- Duplicate job IDs and CAS state filters make repeated execution idempotent.
- FFmpeg and FFprobe processes are bounded and aborted during worker shutdown.
- Processing output directories and uncommitted Cloudinary/HLS assets are
  cleaned on failure or stale completion.

## Redis Deployment

Use `CACHE_REDIS_URL` for application caching and `QUEUE_REDIS_URL` for BullMQ.
`REDIS_URL` remains the compatibility fallback.

The cache Redis policy is `allkeys-lru`. Queue Redis uses `noeviction` and
persistence in the provided deployment example.

## Remaining Limitations

Execution is at-least-once or effectively-once for the same version; it is not
exactly-once. A crash after Cloudinary uploads but before MongoDB completion can
leave orphaned assets or require reconciliation/cleanup. Queue retention depends
on Redis durability and retention settings. MongoDB and storage cannot guarantee
zero loss during simultaneous infrastructure failures. Partial failure recovery
is best-effort rather than a transaction across MongoDB, Redis and object/local
storage.
