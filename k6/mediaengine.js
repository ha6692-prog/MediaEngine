import http from "k6/http";
import exec from "k6/execution";
import { check } from "k6";
import { sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const API_ORIGIN = (__ENV.K6_BASE_URL || "http://127.0.0.1:8001").replace(/\/+$/, "");
const SCENARIO = __ENV.K6_SCENARIO || "cached-list";
const LOAD_MODE = __ENV.K6_LOAD_MODE || "vus";
const TOTAL_REQUESTS = Number(__ENV.K6_TOTAL_REQUESTS || 1_000);
const VUS = Number(__ENV.K6_VUS || 10);
const ARRIVAL_RATE = Number(__ENV.K6_ARRIVAL_RATE || 10);
const REQUEST_TIMEOUT = __ENV.K6_REQUEST_TIMEOUT || "10s";
const VIDEO_ID = __ENV.K6_VIDEO_ID || "";
const BEARER_TOKEN = __ENV.K6_BEARER_TOKEN || "";
const CACHE_TTL_SECONDS = Number(__ENV.K6_CACHE_TTL_SECONDS || 30);
const CACHE_TTL_JITTER_SECONDS = Number(
    __ENV.K6_CACHE_TTL_JITTER_SECONDS || 3
);
const WARMUP_SECONDS = Number(__ENV.K6_WARMUP_SECONDS || 5);
const SEED = Number(__ENV.K6_SEED || 20261224);
const ALLOWED_REQUEST_COUNTS = new Set([
    1_000,
    10_000,
    100_000,
    500_000,
    1_000_000
]);
const ALLOWED_VUS = new Set([10, 50, 100, 250, 500, 1_000]);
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

if (!SCENARIOS.has(SCENARIO)) {
    throw new Error(`Unsupported K6_SCENARIO "${SCENARIO}".`);
}
if (!ALLOWED_REQUEST_COUNTS.has(TOTAL_REQUESTS)) {
    throw new RangeError(
        "K6_TOTAL_REQUESTS must be one of 1000, 10000, 100000, 500000, or 1000000."
    );
}
if (!ALLOWED_VUS.has(VUS)) {
    throw new RangeError("K6_VUS must be 10, 50, 100, 250, 500, or 1000.");
}
if (!Number.isSafeInteger(CACHE_TTL_SECONDS) || CACHE_TTL_SECONDS < 1) {
    throw new RangeError("K6_CACHE_TTL_SECONDS must be a positive integer.");
}
if (
    !Number.isSafeInteger(CACHE_TTL_JITTER_SECONDS)
    || CACHE_TTL_JITTER_SECONDS < 0
) {
    throw new RangeError("K6_CACHE_TTL_JITTER_SECONDS must be non-negative.");
}
if (!Number.isFinite(WARMUP_SECONDS) || WARMUP_SECONDS < 0 || WARMUP_SECONDS > 600) {
    throw new RangeError("K6_WARMUP_SECONDS must be from 0 to 600.");
}
if (!Number.isSafeInteger(SEED) || SEED < 0 || SEED > 2_147_483_647) {
    throw new RangeError("K6_SEED must be an integer from 0 to 2147483647.");
}
if (
    [
        "cached-detail",
        "viral-video-hot-key",
        "mixed-read-write",
        "processing-active"
    ].includes(SCENARIO)
    && !/^[a-f\d]{24}$/i.test(VIDEO_ID)
) {
    throw new Error(`${SCENARIO} requires a valid K6_VIDEO_ID.`);
}
if (
["mixed-read-write", "concurrent-authenticated", "processing-active"]
        .includes(SCENARIO)
    && !BEARER_TOKEN
) {
    throw new Error(`${SCENARIO} requires K6_BEARER_TOKEN.`);
}
if (
    SCENARIO === "redis-failure-recovery"
    && LOAD_MODE !== "arrival"
) {
    throw new Error(
        "redis-failure-recovery requires K6_LOAD_MODE=arrival so outage timing is reproducible."
    );
}

const attemptedRequests = new Counter("mediaengine_k6_api_requests_attempted");
const completedRequests = new Counter("mediaengine_k6_api_requests_completed");
const successfulResponses = new Counter("mediaengine_k6_successful_responses");
const unexpectedFailures = new Counter("mediaengine_k6_unexpected_failures");
const requestTimeouts = new Counter("mediaengine_k6_request_timeouts");
const cacheHits = new Counter("mediaengine_k6_cache_hits");
const cacheMisses = new Counter("mediaengine_k6_cache_misses");
const cacheBypasses = new Counter("mediaengine_k6_cache_bypasses");
const apiDuration = new Trend("mediaengine_k6_api_duration_ms", true);
const apiSuccessRate = new Rate("mediaengine_k6_api_success_rate");

const defaultListPath = "/api/v1/videos?page=1&limit=10";
const detailPath = `/api/v1/videos/${VIDEO_ID}`;
const authHeaders = BEARER_TOKEN
    ? { authorization: `Bearer ${BEARER_TOKEN}` }
    : {};

const seconds = (value, name) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 1) {
        throw new RangeError(`${name} must be a positive number of seconds.`);
    }
    return parsed;
};

const makeWorkloadScenario = () => {
    const gracefulStop = __ENV.K6_GRACEFUL_STOP || "30s";
    if (LOAD_MODE === "vus") {
        return {
            executor: "shared-iterations",
            vus: VUS,
            iterations: TOTAL_REQUESTS,
            maxDuration: __ENV.K6_MAX_DURATION || "24h",
            gracefulStop,
            tags: { load_mode: "fixed-vus" }
        };
    }
    if (LOAD_MODE === "arrival") {
        if (!Number.isSafeInteger(ARRIVAL_RATE) || ARRIVAL_RATE < 1) {
            throw new RangeError("K6_ARRIVAL_RATE must be a positive integer.");
        }
        if (TOTAL_REQUESTS % ARRIVAL_RATE !== 0) {
            throw new RangeError(
                "For arrival-rate runs, K6_TOTAL_REQUESTS must divide evenly by K6_ARRIVAL_RATE."
            );
        }
        const durationSeconds = TOTAL_REQUESTS / ARRIVAL_RATE;
        const preAllocatedVUs = Number(
            __ENV.K6_PREALLOCATED_VUS || Math.max(VUS, 10)
        );
        const maxVUs = Number(__ENV.K6_MAX_VUS || Math.max(VUS, 100));
        if (
            !Number.isSafeInteger(preAllocatedVUs)
            || !Number.isSafeInteger(maxVUs)
            || preAllocatedVUs < 1
            || maxVUs < preAllocatedVUs
        ) {
            throw new RangeError("K6_PREALLOCATED_VUS/K6_MAX_VUS are invalid.");
        }
        if (SCENARIO === "redis-failure-recovery") {
            const outageStart = seconds(
                __ENV.K6_OUTAGE_AFTER_SECONDS || 5,
                "K6_OUTAGE_AFTER_SECONDS"
            );
            const outageDuration = seconds(
                __ENV.K6_OUTAGE_DURATION_SECONDS || 5,
                "K6_OUTAGE_DURATION_SECONDS"
            );
            if (outageStart + outageDuration + 2 >= durationSeconds) {
                throw new Error(
                    "Arrival run must last at least two seconds longer than the configured Redis outage window."
                );
            }
        }
        return {
            executor: "constant-arrival-rate",
            rate: ARRIVAL_RATE,
            timeUnit: "1s",
            duration: `${durationSeconds}s`,
            preAllocatedVUs,
            maxVUs,
            gracefulStop,
            tags: { load_mode: "constant-arrival-rate" }
        };
    }
    throw new Error('K6_LOAD_MODE must be "vus" or "arrival".');
};

const workloadOptions = makeWorkloadScenario();
if (SCENARIO === "cache-expiration-spike") {
    workloadOptions.startTime =
        `${CACHE_TTL_SECONDS + CACHE_TTL_JITTER_SECONDS + 2}s`;
}

export const options = {
    scenarios: {
        mediaengine_api: {
            ...workloadOptions,
            exec: "runApiRequest"
        }
    },
    discardResponseBodies: true,
    thresholds: {
        mediaengine_k6_unexpected_failures: ["count==0"],
        mediaengine_k6_request_timeouts: ["count==0"],
        dropped_iterations: ["count==0"]
    },
    tags: {
        application: "mediaengine",
        workload: SCENARIO
    }
};

export function setup() {
    const warmupEndsAt = Date.now() + WARMUP_SECONDS * 1_000;
    let warmupIteration = 0;
    while (Date.now() < warmupEndsAt) {
        const workload = requestForScenario(warmupIteration, 0);
        warmupIteration += 1;
        const response = http.request(
            workload.method,
            `${API_ORIGIN}${workload.path}`,
            workload.body || null,
            {
                headers: workload.headers || {},
                timeout: REQUEST_TIMEOUT,
                tags: { phase: "warmup", operation: workload.operation }
            }
        );
        if (response.status < 200 || response.status >= 300) {
            throw new Error(
                `Warm-up request returned HTTP ${response.status} for ${workload.operation}.`
            );
        }
    }
    if (SCENARIO === "cache-expiration-spike") {
        const warmResponse = http.get(`${API_ORIGIN}${defaultListPath}`, {
            timeout: REQUEST_TIMEOUT,
            tags: { phase: "setup", operation: "cache_warmup" }
        });
        if (warmResponse.status < 200 || warmResponse.status >= 300) {
            throw new Error(
                `Cache-expiration warm-up returned HTTP ${warmResponse.status}.`
            );
        }
    }
    return { warmupCompletedAt: new Date().toISOString() };
}

const requestForScenario = (iteration = 0, virtualUser = 0) => {
    if (SCENARIO === "cached-list" || SCENARIO === "cache-expiration-spike") {
        return { method: "GET", path: defaultListPath, operation: "list" };
    }
    if (
        SCENARIO === "cached-detail"
        || SCENARIO === "viral-video-hot-key"
    ) {
        return { method: "GET", path: detailPath, operation: "detail" };
    }
    if (SCENARIO === "uncached-read") {
        const searchTerm = encodeURIComponent(
            __ENV.K6_UNCACHED_QUERY || "k6-baseline-unmatched"
        );
        return {
            method: "GET",
            path: `/api/v1/videos?query=${searchTerm}&limit=10`,
            operation: "uncached_search"
        };
    }
    if (SCENARIO === "concurrent-authenticated") {
        return {
            method: "GET",
            path: "/api/v1/users/current-user",
            operation: "authenticated_user"
        };
    }
    if (SCENARIO === "processing-active") {
        return {
            method: "GET",
            path: `/api/v1/videos/${VIDEO_ID}/processing`,
            operation: "processing_status",
            headers: authHeaders
        };
    }
    if (SCENARIO === "redis-failure-recovery") {
        return { method: "GET", path: defaultListPath, operation: "redis_degraded" };
    }

    let choiceSeed = (
        SEED
        + Number(virtualUser) * 2_654_435_761
        + Number(iteration) * 1_013_904_223
    ) >>> 0;
    choiceSeed = Math.imul(choiceSeed ^ (choiceSeed >>> 16), 0x45d9f3b);
    choiceSeed = Math.imul(choiceSeed ^ (choiceSeed >>> 16), 0x45d9f3b);
    choiceSeed = (choiceSeed ^ (choiceSeed >>> 16)) >>> 0;
    const choice = choiceSeed / 4_294_967_296;
    if (choice < 0.60) {
        return { method: "GET", path: defaultListPath, operation: "mixed_list" };
    }
    if (choice < 0.80) {
        return { method: "GET", path: detailPath, operation: "mixed_detail" };
    }
    if (choice < 0.90) {
        return {
            method: "GET",
            path: "/api/v1/users/current-user",
            operation: "mixed_authenticated_read",
            headers: authHeaders
        };
    }
    return {
        method: "POST",
        path: `/api/v1/watch-history/videos/${VIDEO_ID}/progress`,
        body: JSON.stringify({
            progress: Number(__ENV.K6_PLAYBACK_PROGRESS_SECONDS || 12)
        }),
        operation: "mixed_playback_write",
        headers: {
            ...authHeaders,
            "content-type": "application/json"
        }
    };
};

export function runApiRequest() {
    const workload = requestForScenario(
        exec.vu.iterationInScenario,
        exec.vu.idInTest
    );
    attemptedRequests.add(1, { operation: workload.operation });
    const params = {
        headers: workload.headers || {},
        timeout: REQUEST_TIMEOUT,
        tags: {
            operation: workload.operation,
            workload: SCENARIO
        }
    };
    let response;
    try {
        response = http.request(
            workload.method,
            `${API_ORIGIN}${workload.path}`,
            workload.body || null,
            params
        );
    } catch (error) {
        unexpectedFailures.add(1, { operation: workload.operation });
        apiSuccessRate.add(false, { operation: workload.operation });
        if (String(error).toLowerCase().includes("timeout")) {
            requestTimeouts.add(1, { operation: workload.operation });
        }
        return;
    }

    completedRequests.add(1, { operation: workload.operation });
    apiDuration.add(response.timings.duration, { operation: workload.operation });
    const successful = response.status >= 200 && response.status < 300;
    if (
        response.status === 0
        && String(response.error || "").toLowerCase().includes("timeout")
    ) {
        requestTimeouts.add(1, { operation: workload.operation });
    }
    apiSuccessRate.add(successful, { operation: workload.operation });
    if (successful) {
        successfulResponses.add(1, { operation: workload.operation });
    } else {
        unexpectedFailures.add(1, { operation: workload.operation });
    }

    const cacheHeader = response.headers["X-Cache"] || response.headers["x-cache"];
    if (cacheHeader) {
        if (["HIT", "STALE"].includes(cacheHeader)) {
            cacheHits.add(1, { operation: workload.operation });
        } else if (cacheHeader === "MISS") {
            cacheMisses.add(1, { operation: workload.operation });
        } else if (cacheHeader === "BYPASS") {
            cacheBypasses.add(1, { operation: workload.operation });
        }
    }
    check(response, {
        "API response is successful": (res) =>
            res.status >= 200 && res.status < 300
    }, { operation: workload.operation });
    if (SCENARIO === "redis-failure-recovery") sleep(0.001);
}
