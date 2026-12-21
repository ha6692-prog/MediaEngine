# Observability

## Endpoints

- `GET /health/live`: process liveness, always lightweight.
- `GET /health/ready`: MongoDB readiness plus Redis and queue degradation.
- `GET /health/metrics`: Prometheus metrics. Set `METRICS_TOKEN` and send
  `Authorization: Bearer <token>` in production.

## Local Prometheus

Replace the sample bearer token and run:

```powershell
prometheus --config.file=prometheus.yml
```

Import `grafana/dashboards/mediaengine-observability.json` into Grafana.

## Interpreting Metrics

- `mediaengine_http_request_duration_seconds`: use p50/p95/p99 histograms.
- `mediaengine_http_errors_total`: divide by request total to obtain error rate.
- `mediaengine_cache_operations_total{operation="hit|miss|bypass"}`: inspect
  cache effectiveness and Redis outage behavior.
- `mediaengine_queue_jobs{state="waiting|active|delayed|failed"}`: queue backlog
  and worker saturation.
- `mediaengine_video_processing_duration_seconds`: inspect success/failure/retry
  duration separately.
- `mediaengine_event_loop_lag_seconds`: sustained increases indicate blocking
  or CPU pressure.
- `mediaengine_process_*`: process CPU and memory health.

## Logging

Pino emits JSON logs. Request and job logs carry `correlationId` where available.
Authorization headers, cookies, passwords, refresh/access tokens and secret-like
fields are redacted. Metric labels are bounded and never contain user or video IDs.
