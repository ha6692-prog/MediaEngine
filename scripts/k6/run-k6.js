import "dotenv/config";

import { spawn, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import os from "node:os";
import { mkdir, readFile, writeFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const REQUEST_COUNTS = new Set([1_000, 10_000, 100_000, 500_000, 1_000_000]);
const VU_LEVELS = new Set([10, 50, 100, 250, 500, 1_000]);
const SCENARIOS = new Set([
    "cached-list",
    "cached-detail",
    "uncached-read",
    "mixed-read-write",
    "viral-video-hot-key",
    "cache-expiration-spike",
    "concurrent-authenticated",
    "processing-active",
    "redis-failure-recovery"
]);
const SCRIPT_ENV = [
    "K6_BASE_URL",
    "K6_SCENARIO",
    "K6_LOAD_MODE",
    "K6_TOTAL_REQUESTS",
    "K6_SEED",
    "K6_VUS",
    "K6_ARRIVAL_RATE",
    "K6_PREALLOCATED_VUS",
    "K6_MAX_VUS",
    "K6_GRACEFUL_STOP",
    "K6_MAX_DURATION",
    "K6_REQUEST_TIMEOUT",
    "K6_VIDEO_ID",
    "K6_BEARER_TOKEN",
    "K6_UNCACHED_QUERY",
    "K6_PLAYBACK_PROGRESS_SECONDS",
    "K6_CACHE_TTL_SECONDS",
    "K6_CACHE_TTL_JITTER_SECONDS",
    "K6_WARMUP_SECONDS",
    "K6_OUTAGE_AFTER_SECONDS",
    "K6_OUTAGE_DURATION_SECONDS"
];
const RUN_ID = process.env.K6_RUN_ID
    || new Date().toISOString().replace(/[:.]/g, "-");
const OUTPUT_DIRECTORY = join(process.cwd(), "benchmarks", "k6", RUN_ID);
const MIN_FREE_DISK_BYTES = 5 * 1024 ** 3;
const DEFAULT_MIN_FREE_MEMORY_BYTES = 1 * 1024 ** 3;

const requireInteger = (value, name, allowed) => {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || !allowed.has(parsed)) {
        throw new RangeError(`${name} must be one of ${[...allowed].join(", ")}.`);
    }
    return parsed;
};

const systemCpuUsage = (before, after) => {
    if (!before?.cpuCounters || !after?.cpuCounters) return null;
    let totalDelta = 0;
    let idleDelta = 0;
    const cpuCount = Math.min(
        before.cpuCounters.length,
        after.cpuCounters.length
    );
    for (let index = 0; index < cpuCount; index += 1) {
        const oldTimes = before.cpuCounters[index];
        const newTimes = after.cpuCounters[index];
        const total = Object.keys(newTimes).reduce(
            (sum, key) => sum + Math.max(0, newTimes[key] - oldTimes[key]),
            0
        );
        totalDelta += total;
        idleDelta += Math.max(0, newTimes.idle - oldTimes.idle);
    }
    return totalDelta > 0
        ? ((totalDelta - idleDelta) / totalDelta) * 100
        : null;
};

const sanitizeConfig = (environment) => Object.fromEntries(
    Object.entries(environment)
        .filter(([name]) => name.startsWith("K6_"))
        .map(([name, value]) => {
            if (/TOKEN|SECRET|PASSWORD/i.test(name)) {
                return [name, "<redacted>"];
            }
            if (/URL$/i.test(name)) {
                try {
                    const url = new URL(value);
                    return [name, `${url.origin}${url.pathname}`];
                } catch {
                    return [name, "<redacted>"];
                }
            }
            return [name, value];
        })
);

const parsePrometheus = (text) => {
    const metrics = new Map();
    for (const line of text.split(/\r?\n/)) {
        if (!line || line.startsWith("#")) continue;
        const match = line.match(
            /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|NaN|\+Inf|-Inf)$/
        );
        if (!match) continue;
        metrics.set(`${match[1]}${match[2] || ""}`, {
            name: match[1],
            value: Number(match[3])
        });
    }
    return metrics;
};

const scrapeMetrics = async (url, token) => {
    if (!url) return { available: false, reason: "metrics URL not configured" };
    try {
        const response = await fetch(url, {
            headers: token ? { authorization: `Bearer ${token}` } : {},
            signal: AbortSignal.timeout(5_000)
        });
        if (!response.ok) {
            return {
                available: false,
                reason: `metrics endpoint returned HTTP ${response.status}`
            };
        }
        return {
            available: true,
            metrics: parsePrometheus(await response.text())
        };
    } catch (error) {
        return {
            available: false,
            reason: `metrics scrape failed: ${error.message}`
        };
    }
};

const metricSum = (metrics, name) => {
    if (!metrics) return null;
    let found = false;
    let total = 0;
    for (const metric of metrics.values()) {
        if (metric.name === name && Number.isFinite(metric.value)) {
            total += metric.value;
            found = true;
        }
    }
    return found ? total : null;
};

const counterDeltas = (before, after, name) => {
    if (!before || !after) return null;
    const deltas = {};
    for (const [key, finalMetric] of after.entries()) {
        if (finalMetric.name !== name) continue;
        const initial = before.get(key)?.value || 0;
        deltas[key] = Math.max(0, finalMetric.value - initial);
    }
    return deltas;
};

const metricDeltasByName = (before, after, name) => {
    if (!before || !after) return null;
    const deltas = {};
    for (const [key, finalMetric] of after.entries()) {
        if (finalMetric.name !== name) continue;
        const initial = before.get(key)?.value || 0;
        deltas[key] = Math.max(0, finalMetric.value - initial);
    }
    return deltas;
};

const sumDeltas = (deltas) => {
    if (!deltas) return null;
    return Object.values(deltas).reduce((total, value) => total + value, 0);
};

const redisFaultState = async (controlUrl, token, available) => {
    const response = await fetch(controlUrl, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json"
        },
        body: JSON.stringify({ available }),
        signal: AbortSignal.timeout(5_000)
    });
    if (!response.ok) {
        throw new Error(
            `Redis fault control returned HTTP ${response.status}.`
        );
    }
    return response.json();
};

const createReport = ({
    k6Summary,
    exitCode,
    config,
    metricsBefore,
    metricsAfter,
    workerBefore,
    workerAfter,
    resourcesBefore,
    resourcesAfter,
    faultTransitions,
    logPath
}) => {
    const k6Metrics = k6Summary?.metrics || {};
    const values = (name) => k6Metrics[name]?.values || null;
    const cacheDeltas = metricsBefore.available && metricsAfter.available
        ? counterDeltas(
            metricsBefore.metrics,
            metricsAfter.metrics,
            "mediaengine_cache_operations_total"
        )
        : null;
    const mongoDeltas = metricsBefore.available && metricsAfter.available
        ? counterDeltas(
            metricsBefore.metrics,
            metricsAfter.metrics,
            "mediaengine_mongodb_commands_total"
        )
        : null;
    const cacheOperations = {};
    for (const [series, count] of Object.entries(cacheDeltas || {})) {
        const operation = series.match(/operation="([^"]+)"/)?.[1];
        if (operation) cacheOperations[operation] = count;
    }
    const mongoCommands = {};
    for (const [series, count] of Object.entries(mongoDeltas || {})) {
        const command = series.match(/command="([^"]+)"/)?.[1];
        if (command) mongoCommands[command] = count;
    }
    const queueEvents = {};
    for (const [series, count] of Object.entries(
        metricsBefore.available && metricsAfter.available
            ? metricDeltasByName(
                metricsBefore.metrics,
                metricsAfter.metrics,
                "mediaengine_queue_jobs_total"
            ) || {}
            : {}
    )) {
        const event = series.match(/event="([^"]+)"/)?.[1];
        if (event) queueEvents[event] = count;
    }
    const processingHistogram = {
        countBefore: metricsBefore.available
            ? metricSum(
                metricsBefore.metrics,
                "mediaengine_video_processing_duration_seconds_count"
            )
            : null,
        countAfter: metricsAfter.available
            ? metricSum(
                metricsAfter.metrics,
                "mediaengine_video_processing_duration_seconds_count"
            )
            : null,
        sumBefore: metricsBefore.available
            ? metricSum(
                metricsBefore.metrics,
                "mediaengine_video_processing_duration_seconds_sum"
            )
            : null,
        sumAfter: metricsAfter.available
            ? metricSum(
                metricsAfter.metrics,
                "mediaengine_video_processing_duration_seconds_sum"
            )
            : null
    };
    const processingCountDelta =
        processingHistogram.countBefore !== null
        && processingHistogram.countAfter !== null
            ? Math.max(
                0,
                processingHistogram.countAfter - processingHistogram.countBefore
            )
            : null;
    const processingTimeDelta =
        processingHistogram.sumBefore !== null
        && processingHistogram.sumAfter !== null
            ? Math.max(
                0,
                processingHistogram.sumAfter - processingHistogram.sumBefore
            )
            : null;
    const cacheHits = (cacheOperations.hit || 0)
        + (cacheOperations.stale_hit || 0)
        + (cacheOperations.negative_hit || 0);
    const cacheObserved = cacheHits
        + (cacheOperations.miss || 0)
        + (cacheOperations.bypass || 0);
    const k6CacheHits = values("mediaengine_k6_cache_hits")?.count || 0;
    const k6CacheMisses = values("mediaengine_k6_cache_misses")?.count || 0;
    const k6CacheBypasses = values("mediaengine_k6_cache_bypasses")?.count || 0;
    const k6CacheObserved = k6CacheHits + k6CacheMisses + k6CacheBypasses;
    const completed = values("mediaengine_k6_api_requests_completed")?.count ?? 0;
    const attempted = values("mediaengine_k6_api_requests_attempted")?.count ?? 0;
    const successful =
        values("mediaengine_k6_successful_responses")?.count ?? 0;
    const testDurationMs = k6Summary?.state?.testRunDurationMs;
    const measuredApiLatency = values("mediaengine_k6_api_duration_ms");
    const unexpectedFailures =
        values("mediaengine_k6_unexpected_failures")?.count ?? 0;
    const requestTimeoutCount =
        values("mediaengine_k6_request_timeouts")?.count ?? 0;
    const processCpuBefore = metricsBefore.available
        ? metricSum(
            metricsBefore.metrics,
            "mediaengine_process_cpu_user_seconds_total"
        )
        : null;
    const processCpuSystemBefore = metricsBefore.available
        ? metricSum(
            metricsBefore.metrics,
            "mediaengine_process_cpu_system_seconds_total"
        )
        : null;
    const processCpuSystemAfter = metricsAfter.available
        ? metricSum(
            metricsAfter.metrics,
            "mediaengine_process_cpu_system_seconds_total"
        )
        : null;
    const processResidentMemoryBefore = metricsBefore.available
        ? metricSum(
            metricsBefore.metrics,
            "mediaengine_process_resident_memory_bytes"
        )
        : null;
    const processCpuAfter = metricsAfter.available
        ? metricSum(
            metricsAfter.metrics,
            "mediaengine_process_cpu_user_seconds_total"
        )
        : null;
    const report = {
        generatedAt: new Date().toISOString(),
        configuration: config,
        exitCode,
        passed: exitCode === 0,
        k6: {
            attempted,
            completed,
            successful,
            successRate: attempted > 0 ? successful / attempted : null,
            unexpectedFailures,
            unexpectedFailureRate: attempted > 0
                ? unexpectedFailures / attempted
                : null,
            requestTimeouts: requestTimeoutCount,
            timeoutRate: attempted > 0
                ? requestTimeoutCount / attempted
                : null,
            droppedIterations: values("dropped_iterations")?.count ?? 0,
            httpRequestsPerSecond: testDurationMs > 0
                ? completed / (testDurationMs / 1_000)
                : values("http_reqs")?.rate ?? null,
            httpRequestFailures: values("http_req_failed")?.rate ?? null,
            latencyMs: measuredApiLatency,
            allHttpLatencyMs: values("http_req_duration"),
            customApiLatencyMs: measuredApiLatency,
            measuredDurationMs: testDurationMs ?? null,
            cacheHitRatio: k6CacheObserved > 0
                ? k6CacheHits / k6CacheObserved
                : cacheObserved > 0
                    ? cacheHits / cacheObserved
                    : null,
            cacheHitRatioSource: k6CacheObserved > 0
                ? "HTTP X-Cache headers"
                : cacheObserved > 0
                    ? "API Prometheus counters"
                    : "unavailable",
            requestsByCacheOperation: cacheOperations
        },
        applicationMetrics: {
            available: metricsBefore.available && metricsAfter.available,
            beforeError: metricsBefore.reason || null,
            afterError: metricsAfter.reason || null,
            mongoCommands: mongoCommands,
            mongoCommandCount: sumDeltas(mongoDeltas),
            queueJobEvents: queueEvents,
            videoProcessing: {
                completedObservations: processingCountDelta,
                totalProcessingSeconds: processingTimeDelta,
                averageProcessingSeconds:
                    processingCountDelta > 0 && processingTimeDelta !== null
                        ? processingTimeDelta / processingCountDelta
                        : null
            },
            systemCpuUtilizationPercent: systemCpuUsage(
                resourcesBefore,
                resourcesAfter
            ),
            processCpuUserSeconds: processCpuBefore !== null
                && processCpuAfter !== null
                ? Math.max(0, processCpuAfter - processCpuBefore)
                : null,
            processCpuSystemSeconds: processCpuSystemBefore !== null
                && processCpuSystemAfter !== null
                ? Math.max(0, processCpuSystemAfter - processCpuSystemBefore)
                : null,
            processResidentMemoryBeforeBytes: processResidentMemoryBefore,
            processResidentMemoryBytes: metricsAfter.available
                ? metricSum(metricsAfter.metrics, "mediaengine_process_resident_memory_bytes")
                : null,
            eventLoopLagSeconds: metricsAfter.available
                ? metricSum(metricsAfter.metrics, "mediaengine_event_loop_lag_seconds")
                : null,
            queueJobs: metricsAfter.available
                ? Object.fromEntries(
                    [...metricsAfter.metrics.entries()]
                        .filter(([key, metric]) =>
                            metric.name === "mediaengine_queue_jobs"
                        )
                        .map(([key, metric]) => [key, metric.value])
                )
                : null
        },
        workerMetrics: {
            configured: Boolean(config.workerMetricsUrl),
            available: Boolean(workerBefore?.available && workerAfter?.available),
            beforeError: workerBefore?.reason || null,
            afterError: workerAfter?.reason || null,
            metricsAfter: workerAfter?.available
                ? Object.fromEntries(workerAfter.metrics)
                : null
        },
        resources: {
            before: resourcesBefore,
            after: resourcesAfter
        },
        redisFaultTransitions: faultTransitions,
        k6Log: logPath
    };
    return report;
};

const renderMarkdown = (report) => {
    const latency = report.k6.latencyMs || {};
    const cacheRatio = report.k6.cacheHitRatio;
    const resourceBefore = report.resources.before;
    const resourceAfter = report.resources.after;
    return [
        `# MediaEngine k6 benchmark: ${report.configuration.runId}`,
        "",
        `- Scenario/load: \`${report.configuration.scenario}\` / \`${report.configuration.loadMode}\`.`,
        `- Request budget: ${report.configuration.totalRequests}; VUs: ${report.configuration.vus}; arrival rate: ${report.configuration.arrivalRate || "n/a"} req/s.`,
        `- Result: ${report.passed ? "PASS" : "FAIL"} (k6 exit ${report.exitCode}).`,
        "",
        "| Attempted | Completed | Successful | Unexpected failures | Timeouts | Dropped iterations | RPS | Avg ms | P50 ms | P95 ms | P99 ms |",
        "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        `| ${report.k6.attempted} | ${report.k6.completed} | ${report.k6.successful} | ${report.k6.unexpectedFailures} | ${report.k6.requestTimeouts} | ${report.k6.droppedIterations} | ${report.k6.httpRequestsPerSecond ?? "n/a"} | ${latency.avg ?? "n/a"} | ${latency.med ?? "n/a"} | ${latency["p(95)"] ?? "n/a"} | ${latency["p(99)"] ?? "n/a"} |`,
        "",
        `- Unexpected failure rate: ${report.k6.unexpectedFailureRate === null ? "n/a" : `${(report.k6.unexpectedFailureRate * 100).toFixed(3)}%`}; timeout rate: ${report.k6.timeoutRate === null ? "n/a" : `${(report.k6.timeoutRate * 100).toFixed(3)}%`}; successful-response rate: ${report.k6.successRate === null ? "n/a" : `${(report.k6.successRate * 100).toFixed(2)}%`}.`,
        `- Cache hit ratio: ${cacheRatio === null ? "unavailable" : `${(cacheRatio * 100).toFixed(2)}%`} (${report.k6.cacheHitRatioSource}).`,
        `- MongoDB commands observed: ${report.applicationMetrics.mongoCommandCount ?? "unavailable"} (${JSON.stringify(report.applicationMetrics.mongoCommands)}).`,
        `- Queue lifecycle deltas: ${JSON.stringify(report.applicationMetrics.queueJobEvents)}; processing observations: ${report.applicationMetrics.videoProcessing.completedObservations ?? "unavailable"}.`,
        `- API process CPU user time: ${report.applicationMetrics.processCpuUserSeconds ?? "unavailable"} s; resident memory: ${report.applicationMetrics.processResidentMemoryBytes ?? "unavailable"} bytes; event-loop lag: ${report.applicationMetrics.eventLoopLagSeconds ?? "unavailable"} s.`,
        `- Host CPU utilization across logical processors: ${report.applicationMetrics.systemCpuUtilizationPercent === null ? "unavailable" : `${report.applicationMetrics.systemCpuUtilizationPercent.toFixed(2)}%`}.`,
        `- System free RAM: ${(resourceBefore.freeMemoryBytes / 1024 ** 3).toFixed(2)} GiB before, ${(resourceAfter.freeMemoryBytes / 1024 ** 3).toFixed(2)} GiB after.`,
        `- Worker metrics endpoint: ${report.workerMetrics.available ? "captured" : "not available/configured"}.`,
        "",
        "## Redis fault transitions",
        ...(report.redisFaultTransitions.length
            ? report.redisFaultTransitions.map((item) =>
                `- ${item.timestamp}: cache Redis available=${item.available}.`
            )
            : ["- No automated Redis fault transition in this scenario."]),
        "",
        "## Limitations",
        "- VUs are virtual users, not guaranteed TCP connections; k6 reuses connections by default.",
        "- Prometheus counters are process-local. MongoDB command counts require `MONGODB_COMMAND_METRICS=true` on the API process.",
        "- Worker metrics are unavailable unless `K6_WORKER_METRICS_URL` points to a separate protected worker scrape endpoint.",
        "- `processing-active` verifies a PROCESSING status before launch but does not guarantee the job remains active for the entire run.",
        "- This report contains only measurements from the recorded run; no extrapolated capacity claims are made.",
        ""
    ].join("\n");
};

const main = async () => {
    const scenario = process.env.K6_SCENARIO || "cached-list";
    const loadMode = process.env.K6_LOAD_MODE || "vus";
    const totalRequests = requireInteger(
        process.env.K6_TOTAL_REQUESTS || "1000",
        "K6_TOTAL_REQUESTS",
        REQUEST_COUNTS
    );
    const vus = requireInteger(
        process.env.K6_VUS || "10",
        "K6_VUS",
        VU_LEVELS
    );
    const warmupSeconds = Number(process.env.K6_WARMUP_SECONDS || 5);
    if (
        !Number.isFinite(warmupSeconds)
        || warmupSeconds < 0
        || warmupSeconds > 600
    ) {
        throw new RangeError("K6_WARMUP_SECONDS must be from 0 to 600.");
    }
    if (!SCENARIOS.has(scenario)) {
        throw new Error(`Unsupported K6_SCENARIO "${scenario}".`);
    }
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(RUN_ID)) {
        throw new Error("K6_RUN_ID contains unsupported characters.");
    }
    const parsedRate = Number(process.env.K6_ARRIVAL_RATE || 10);
    const maxVus = Number(process.env.K6_MAX_VUS || Math.max(vus, 100));
    if (loadMode === "arrival" && (!Number.isSafeInteger(parsedRate) || parsedRate < 1)) {
        throw new RangeError("K6_ARRIVAL_RATE must be a positive integer.");
    }
    if (loadMode === "arrival" && totalRequests % parsedRate !== 0) {
        throw new RangeError(
            "K6_TOTAL_REQUESTS must divide evenly by K6_ARRIVAL_RATE."
        );
    }
    if (loadMode === "arrival" && (
        !Number.isSafeInteger(maxVus)
        || maxVus < 1
        || maxVus > 1_000
    )) {
        throw new RangeError("K6_MAX_VUS must be an integer from 1 to 1000.");
    }
    if (
        totalRequests >= 100_000
        || vus > 100
        || parsedRate > 100
        || maxVus > 100
    ) {
        if (process.env.K6_ALLOW_HIGH_LOAD !== "true") {
            throw new Error(
                "High-load runs require K6_ALLOW_HIGH_LOAD=true after smoke/baseline results and resource review."
            );
        }
    }
    const minimumFreeMemoryBytes = Number(
        process.env.K6_MIN_FREE_MEMORY_MB || 1_024
    ) * 1024 ** 2;
    if (
        !Number.isSafeInteger(minimumFreeMemoryBytes)
        || minimumFreeMemoryBytes < DEFAULT_MIN_FREE_MEMORY_BYTES
    ) {
        throw new RangeError(
            "K6_MIN_FREE_MEMORY_MB cannot lower the 1024 MiB safety floor."
        );
    }
    const disk = await statfs(process.cwd());
    const resourcesBefore = {
        sampledAtEpochMs: Date.now(),
        freeMemoryBytes: os.freemem(),
        totalMemoryBytes: os.totalmem(),
        freeDiskBytes: disk.bavail * disk.bsize,
        cpuModel: os.cpus()[0]?.model || "unknown",
        logicalCpus: os.cpus().length,
        cpuCounters: os.cpus().map(({ times }) => ({ ...times }))
    };
    if (resourcesBefore.freeMemoryBytes < minimumFreeMemoryBytes) {
        throw new Error(
            `Insufficient free RAM for k6: ${resourcesBefore.freeMemoryBytes} bytes available; ` +
            `${minimumFreeMemoryBytes} bytes required.`
        );
    }
    if (resourcesBefore.freeDiskBytes < MIN_FREE_DISK_BYTES) {
        throw new Error("At least 5 GiB free disk space is required for raw k6 output.");
    }

    const version = spawnSync("k6", ["version"], { encoding: "utf8" });
    if (version.error || version.status !== 0) {
        throw new Error(
            "k6 CLI is required but was not executable; install k6 and retry."
        );
    }
    if (!["vus", "arrival"].includes(loadMode)) {
        throw new Error('K6_LOAD_MODE must be "vus" or "arrival".');
    }
    if (scenario === "redis-failure-recovery" && loadMode !== "arrival") {
        throw new Error("Redis outage testing requires arrival-rate mode.");
    }
    const baseUrl = process.env.K6_BASE_URL || "http://127.0.0.1:8001";
    const base = new URL(baseUrl);
    if (!["http:", "https:"].includes(base.protocol)) {
        throw new Error("K6_BASE_URL must use HTTP or HTTPS.");
    }
    if (
        base.pathname !== "/"
        || base.username
        || base.password
        || base.search
        || base.hash
    ) {
        throw new Error(
            "K6_BASE_URL must be a plain origin without credentials, path, query, or fragment."
        );
    }
    const readinessResponse = await fetch(
        `${base.origin}/health/ready`,
        { signal: AbortSignal.timeout(5_000) }
    );
    if (!readinessResponse.ok) {
        throw new Error(
            `API readiness check returned HTTP ${readinessResponse.status}.`
        );
    }
    const readinessBody = await readinessResponse.json();
    if (scenario === "redis-failure-recovery") {
        if (readinessBody.checks?.redis !== "ready") {
            throw new Error(
                "Redis fault benchmark requires API readiness to report cache Redis as ready."
            );
        }
    }
    let processingStatusVerifiedAtStart = null;
    if (scenario === "processing-active") {
        const videoId = process.env.K6_VIDEO_ID || "";
        const bearerToken = process.env.K6_BEARER_TOKEN || "";
        if (!/^[a-f\d]{24}$/i.test(videoId) || !bearerToken) {
            throw new Error(
                "processing-active requires a video ID and bearer token."
            );
        }
        const statusResponse = await fetch(
            `${base.origin}/api/v1/videos/${videoId}/processing`,
            {
                headers: { authorization: `Bearer ${bearerToken}` },
                signal: AbortSignal.timeout(5_000)
            }
        );
        if (!statusResponse.ok) {
            throw new Error(
                `Processing status preflight returned HTTP ${statusResponse.status}.`
            );
        }
        const statusBody = await statusResponse.json();
        if (statusBody.data?.status !== "PROCESSING") {
            throw new Error(
                "processing-active requires the selected video to be PROCESSING at test start."
            );
        }
        processingStatusVerifiedAtStart = new Date().toISOString();
    }
    const metricsUrl = process.env.K6_METRICS_URL
        || `${base.origin}/health/metrics`;
    const workerMetricsUrl = process.env.K6_WORKER_METRICS_URL || "";
    const token = process.env.K6_METRICS_TOKEN
        || process.env.METRICS_TOKEN
        || "";
    const workerToken = process.env.K6_WORKER_METRICS_TOKEN || token;
    let faultControlUrl;
    let faultToken;
    if (scenario === "redis-failure-recovery") {
        faultControlUrl = process.env.K6_FAULT_CONTROL_URL;
        faultToken = process.env.K6_FAULT_TOKEN;
        if (!faultControlUrl || !faultToken) {
            throw new Error(
                "Redis fault scenario requires K6_FAULT_CONTROL_URL and K6_FAULT_TOKEN."
            );
        }
        const controlUrl = new URL(faultControlUrl);
        if (
            controlUrl.protocol !== "http:"
            || !["127.0.0.1", "::1", "localhost"].includes(controlUrl.hostname)
            || controlUrl.username
            || controlUrl.password
            || controlUrl.search
            || controlUrl.hash
        ) {
            throw new Error(
                "Redis fault control must use an HTTP loopback URL."
            );
        }
        const outageAfterSeconds = Number(
            process.env.K6_OUTAGE_AFTER_SECONDS || 5
        );
        const outageDurationSeconds = Number(
            process.env.K6_OUTAGE_DURATION_SECONDS || 5
        );
        if (
            !Number.isFinite(outageAfterSeconds)
            || outageAfterSeconds < 1
            || !Number.isFinite(outageDurationSeconds)
            || outageDurationSeconds < 1
            || outageAfterSeconds + outageDurationSeconds + 2
                >= totalRequests / parsedRate
        ) {
            throw new RangeError(
                "Redis outage timing must fit within the arrival-rate test duration."
            );
        }
        const healthUrl = new URL("/health", controlUrl.origin);
        const healthResponse = await fetch(healthUrl, {
            signal: AbortSignal.timeout(2_000)
        });
        if (!healthResponse.ok) {
            throw new Error("Redis fault proxy health check failed.");
        }
    }
    const sanitizedEnvironment = sanitizeConfig(process.env);
    const config = {
        runId: RUN_ID,
        scenario,
        loadMode,
        totalRequests,
        vus,
        arrivalRate: loadMode === "arrival" ? parsedRate : null,
        baseUrl: base.origin,
        database: process.env.MONGODB_DB_NAME || null,
        metricsUrl: (() => {
            const url = new URL(metricsUrl);
            return `${url.origin}${url.pathname}`;
        })(),
        workerMetricsUrl: workerMetricsUrl
            ? (() => {
                const url = new URL(workerMetricsUrl);
                return `${url.origin}${url.pathname}`;
            })()
            : null,
        workerMetricsUrlConfigured: Boolean(workerMetricsUrl),
        processingStatusVerifiedAtStart,
        environment: sanitizedEnvironment,
        hardware: resourcesBefore,
        k6Version: version.stdout.trim() || version.stderr.trim()
    };
    await mkdir(join(process.cwd(), "benchmarks", "k6"), { recursive: true });
    await mkdir(OUTPUT_DIRECTORY, { recursive: false });
    const configPath = join(OUTPUT_DIRECTORY, "config.json");
    const rawPath = join(OUTPUT_DIRECTORY, "raw-metrics.jsonl");
    const summaryPath = join(OUTPUT_DIRECTORY, "k6-summary.json");
    const metricsPath = join(OUTPUT_DIRECTORY, "prometheus-snapshots.json");
    const logPath = join(OUTPUT_DIRECTORY, "k6.log");
    const reportJsonPath = join(OUTPUT_DIRECTORY, "report.json");
    const reportMarkdownPath = join(OUTPUT_DIRECTORY, "report.md");
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
        flag: "wx"
    });

    const apiMetricsUrl = metricsUrl;
    const metricsBefore = await scrapeMetrics(apiMetricsUrl, token);
    const workerBefore = workerMetricsUrl
        ? await scrapeMetrics(workerMetricsUrl, workerToken)
        : { available: false, reason: "worker metrics URL not configured" };
    const logStream = createWriteStream(logPath, { flags: "wx" });
    let logStreamError = null;
    logStream.on("error", (error) => { logStreamError = error; });
    const args = [
        "run",
        "--summary-export",
        summaryPath,
        "--out",
        `json=${rawPath}`
    ];
    for (const name of SCRIPT_ENV) {
        if (process.env[name] !== undefined) {
            args.push("--env", `${name}=${process.env[name]}`);
        }
    }
    args.push(join(process.cwd(), "k6", "mediaengine.js"));
    const child = spawn("k6", args, {
        cwd: process.cwd(),
        windowsHide: true,
        stdio: ["ignore", logStream, logStream]
    });
    let childClosed = false;
    let exitCode = null;
    let signal = null;
    const childDone = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, childSignal) => {
            childClosed = true;
            exitCode = code;
            signal = childSignal;
            resolve();
        });
    });
    const faultTransitions = [];
    let redisMarkedUnavailable = false;

    try {
        if (scenario === "redis-failure-recovery") {
            const outageAfterSeconds = Number(
                process.env.K6_OUTAGE_AFTER_SECONDS || 5
            );
            const outageDurationSeconds = Number(
                process.env.K6_OUTAGE_DURATION_SECONDS || 5
            );
            await Promise.race([
                delay((warmupSeconds + outageAfterSeconds) * 1_000),
                childDone
            ]);
            if (!childClosed) {
                redisMarkedUnavailable = true;
                await redisFaultState(faultControlUrl, faultToken, false);
                faultTransitions.push({
                    timestamp: new Date().toISOString(),
                    available: false
                });
                await Promise.race([
                    delay(outageDurationSeconds * 1_000),
                    childDone
                ]);
                if (!childClosed) {
                    await redisFaultState(faultControlUrl, faultToken, true);
                    redisMarkedUnavailable = false;
                    faultTransitions.push({
                        timestamp: new Date().toISOString(),
                        available: true
                    });
                }
            }
        }
        await childDone;
    } catch (error) {
        if (!childClosed) child.kill("SIGINT");
        await childDone.catch(() => {});
        throw error;
    } finally {
        try {
            if (redisMarkedUnavailable) {
                await redisFaultState(faultControlUrl, faultToken, true);
                faultTransitions.push({
                    timestamp: new Date().toISOString(),
                    available: true,
                    restoredDuringCleanup: true
                });
            }
        } finally {
            await new Promise((resolve) => logStream.end(resolve));
            if (logStreamError) throw logStreamError;
        }
    }

    const metricsAfter = await scrapeMetrics(apiMetricsUrl, token);
    const workerAfter = workerMetricsUrl
        ? await scrapeMetrics(workerMetricsUrl, workerToken)
        : { available: false, reason: "worker metrics URL not configured" };
    const diskAfter = await statfs(process.cwd());
    const resourcesAfter = {
        sampledAtEpochMs: Date.now(),
        freeMemoryBytes: os.freemem(),
        totalMemoryBytes: os.totalmem(),
        freeDiskBytes: diskAfter.bavail * diskAfter.bsize,
        cpuModel: os.cpus()[0]?.model || "unknown",
        logicalCpus: os.cpus().length,
        cpuCounters: os.cpus().map(({ times }) => ({ ...times }))
    };
    let k6Summary = null;
    try {
        k6Summary = JSON.parse(await readFile(summaryPath, "utf8"));
    } catch (error) {
        if (exitCode === 0) throw error;
    }
    await writeFile(metricsPath, `${JSON.stringify({
        api: {
            before: metricsBefore.available
                ? Object.fromEntries(metricsBefore.metrics)
                : metricsBefore,
            after: metricsAfter.available
                ? Object.fromEntries(metricsAfter.metrics)
                : metricsAfter
        },
        worker: {
            before: workerBefore.available
                ? Object.fromEntries(workerBefore.metrics)
                : workerBefore,
            after: workerAfter.available
                ? Object.fromEntries(workerAfter.metrics)
                : workerAfter
        }
    }, null, 2)}\n`, { flag: "wx" });

    const report = createReport({
        k6Summary,
        exitCode: exitCode ?? 1,
        config,
        metricsBefore,
        metricsAfter,
        workerBefore,
        workerAfter,
        resourcesBefore,
        resourcesAfter,
        faultTransitions,
        logPath
    });
    report.signal = signal;
    await writeFile(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, {
        flag: "wx"
    });
    await writeFile(reportMarkdownPath, renderMarkdown(report), { flag: "wx" });
    console.log(JSON.stringify({
        status: report.passed ? "complete" : "failed",
        report: reportMarkdownPath,
        raw: rawPath,
        exitCode: report.exitCode
    }, null, 2));
    if (!report.passed) process.exitCode = 1;
};

main().catch((error) => {
    console.error(`k6 benchmark runner failed: ${error.message}`);
    process.exitCode = 1;
});
