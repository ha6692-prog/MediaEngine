# Release verification checklist

Use this checklist before tagging or releasing. Mark each item only after
running it against the release candidate; this repository's current results
do not establish all items as complete.

## Recommended commit groups

Keep the existing worktree uncommitted and review each group independently:

1. **Reliability and recovery:** `.env.example`, `docker-compose.yml`,
   `docs/FAULT-TOLERANCE.md`, the `scripts/test-*-fault*`,
   `scripts/test-video-intent.js`, and `scripts/test-video-media.js` tests,
   plus queue, database, startup/shutdown, media, intent, and worker changes
   under `src/`.
2. **Reproducible benchmarks:** the four `scripts/benchmark-*.js` /
   `scripts/report-benchmarks.js` tools, benchmark package scripts,
   `benchmarks/README.md`, `benchmarks/STAGE26-RESULTS.md`, and the intentional
   raw run/fixture under `benchmarks/results/`.
3. **Final documentation:** `README.md`, `docs/openapi.yaml`,
   `docs/TECHNICAL-REVISION.md`, `docs/RESUME-BULLETS.md`, and this release
   checklist.

Do not include Docker/CI completion claims in these groups: a full application
container stack and a GitHub Actions workflow are not present in the checkout.
Do not commit `.env` or other local credentials.

## Source and configuration

- [ ] Review `git status --short` and stage only intended files.
- [ ] Confirm `.env`, provider credentials, signing keys, and real tokens are
  not tracked or included in artifacts.
- [ ] Confirm generated benchmark fixture/raw results are intentional and no
  temporary test directories or user media were staged.
- [ ] Review dependency additions/removals and run `npm ci` from the lockfile.
- [ ] Check that all production secrets are distinct, strong, and supplied
  outside the repository.

## Automated verification

- [ ] Run security, user/model, controller, cache, rate-limit, queue, worker,
  fault-tolerance, FFmpeg, and HLS tests with isolated databases and queue
  prefixes.
- [ ] Verify each integration test fails when its prerequisite service is
  unavailable; do not convert required tests into silent skips.
- [ ] Verify real Cloudinary operations separately with a dedicated test
  account and explicitly scoped credentials.
- [ ] Validate `docs/openapi.yaml` with an OpenAPI 3.1 parser and compare every
  route/response against `src/routes` and `src/controllers`.
- [ ] Re-run the default benchmark workload before publishing performance
  claims; keep smoke results and legacy captures labeled separately.

## Deployment gates

- [ ] Build and run separate non-root API and worker containers; this
  repository does not currently contain those application images.
- [ ] Verify MongoDB, cache Redis, and queue Redis use private service
  networking and persistent data where required.
- [ ] Verify queue Redis uses `noeviction`, and cache Redis uses an eviction
  policy appropriate to the cache.
- [ ] Verify FFmpeg and FFprobe in the worker image, worker concurrency limits,
  and configured CPU/memory limits.
- [ ] Verify HLS output is on persistent storage shared by every serving API
  instance.
- [ ] Exercise authenticated asynchronous upload, worker processing, status
  polling, retry, and HLS playback against the candidate deployment.
- [ ] Confirm SIGTERM/SIGINT drain API and worker resources within the
  orchestrator grace period.
- [ ] Add and verify a GitHub Actions workflow before claiming CI coverage.
- [ ] Verify Prometheus API scrape authentication and explicitly account for
  the currently unexposed worker metrics.

## Release evidence and rollback

- [ ] Attach actual test/build logs, benchmark report, commit IDs, and
  environment description.
- [ ] Record known limitations, including at-least-once work and the absence
  of a cross-system transaction.
- [ ] Confirm MongoDB and queue Redis backups/recovery steps.
- [ ] Document a rollback procedure and validate it without deleting
  persistent volumes or existing local databases.
