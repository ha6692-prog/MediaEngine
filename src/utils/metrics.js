import client from "prom-client";
import { monitorEventLoopDelay } from "node:perf_hooks";

const registry = client.register;

client.collectDefaultMetrics({
    register: registry,
    prefix: "mediaengine_"
});

const httpRequestsTotal = new client.Counter({
    name: "mediaengine_http_requests_total",
    help: "Total HTTP requests",
    labelNames: ["method", "route", "status_class"],
    registers: [registry]
});

const httpRequestDuration = new client.Histogram({
    name: "mediaengine_http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route", "status_class"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
    registers: [registry]
});

const httpErrorsTotal = new client.Counter({
    name: "mediaengine_http_errors_total",
    help: "HTTP error responses",
    labelNames: ["method", "route", "status_class"],
    registers: [registry]
});

const cacheOperationsTotal = new client.Counter({
    name: "mediaengine_cache_operations_total",
    help: "Redis cache operations",
    labelNames: ["operation"],
    registers: [registry]
});

const rateLimitedRequestsTotal = new client.Counter({
    name: "mediaengine_rate_limited_requests_total",
    help: "Requests rejected or temporarily unavailable due to rate limiting",
    labelNames: ["policy"],
    registers: [registry]
});

const mongoCommandsTotal = new client.Counter({
    name: "mediaengine_mongodb_commands_total",
    help: "MongoDB commands observed by command monitoring",
    labelNames: ["command"],
    registers: [registry]
});
const mongoCommandLabels = new Set([
    "aggregate",
    "count",
    "delete",
    "distinct",
    "find",
    "findAndModify",
    "getMore",
    "insert",
    "update"
]);

const queueJobsTotal = new client.Counter({
    name: "mediaengine_queue_jobs_total",
    help: "BullMQ job lifecycle events",
    labelNames: ["event"],
    registers: [registry]
});

const queueJobsGauge = new client.Gauge({
    name: "mediaengine_queue_jobs",
    help: "Current BullMQ jobs by state",
    labelNames: ["state"],
    registers: [registry]
});

const videoProcessingDuration = new client.Histogram({
    name: "mediaengine_video_processing_duration_seconds",
    help: "Video processing duration",
    labelNames: ["outcome"],
    buckets: [1, 5, 10, 30, 60, 120, 300, 600, 1800, 3600],
    registers: [registry]
});

const eventLoopLag = new client.Gauge({
    name: "mediaengine_event_loop_lag_seconds",
    help: "Node.js event-loop lag",
    registers: [registry]
});

const eventLoopMonitor = monitorEventLoopDelay({ resolution: 10 });
eventLoopMonitor.enable();
setInterval(() => {
    eventLoopLag.set(eventLoopMonitor.mean / 1e9);
}, 10_000).unref();

export const boundedRoute = (req) => {
    const route = req.route?.path;
    if (typeof route === "string" && route.length > 0) return route;
    const path = req.originalUrl?.split("?")[0]
        || req.path
        || "/";
    if (path.startsWith("/health/live")) return "/health/live";
    if (path.startsWith("/health/ready")) return "/health/ready";
    if (path.startsWith("/health/metrics")) return "/health/metrics";
    if (path.startsWith("/api/v1/videos/")) return "/api/v1/videos/:id";
    if (path.startsWith("/api/v1/users/")) return "/api/v1/users/:action";
    return path.length > 80 ? "/other" : path;
};

export const recordHttpRequest = ({
    method,
    route,
    statusCode,
    durationSeconds
}) => {
    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    const labels = {
        method: String(method).toUpperCase().slice(0, 16),
        route: String(route).slice(0, 128),
        status_class: statusClass
    };
    httpRequestsTotal.inc(labels);
    httpRequestDuration.observe(labels, durationSeconds);
    if (statusCode >= 400) httpErrorsTotal.inc(labels);
};

export const recordCacheOperation = (operation) => {
    if (![
        "hit",
        "miss",
        "bypass",
        "refresh",
        "refresh_failure",
        "contention",
        "db_fallback",
        "stale_hit",
        "negative_hit",
        "prewarm"
    ].includes(operation)) return;
    cacheOperationsTotal.inc({ operation });
};

export const recordRateLimitedRequest = (policy) => {
    const boundedPolicy = String(policy).slice(0, 64);
    rateLimitedRequestsTotal.inc({ policy: boundedPolicy });
};

export const recordMongoCommand = (commandName) => {
    mongoCommandsTotal.inc({
        command: mongoCommandLabels.has(commandName) ? commandName : "other"
    });
};

export const recordQueueJobEvent = (event) => {
    if (!["waiting", "active", "completed", "failed", "retry"].includes(event)) return;
    queueJobsTotal.inc({ event });
};

export const setQueueJobGauge = (state, value) => {
    if (!["waiting", "active", "delayed", "failed"].includes(state)) return;
    queueJobsGauge.set({ state }, value);
};

export const recordVideoProcessing = (durationSeconds, outcome) => {
    const boundedOutcome = ["success", "failure", "retry", "stale"].includes(outcome)
        ? outcome
        : "failure";
    videoProcessingDuration.observe({ outcome: boundedOutcome }, durationSeconds);
};

export const metricsText = () => registry.metrics();

export { registry };
