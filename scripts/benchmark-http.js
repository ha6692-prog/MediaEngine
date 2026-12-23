import "dotenv/config";

import autocannon from "autocannon";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import mongoose from "mongoose";
import { performance } from "node:perf_hooks";

const DATABASE_NAME = "videotube_benchmark";
const VIDEO_COUNT = 10_000;
const USER_COUNT = 100;
const CONCURRENCIES = [10, 50, 100];
const RUN_ID = process.env.BENCH_RUN_ID
    || new Date().toISOString().replace(/[:.]/g, "-");
const STARTED_AT = new Date().toISOString();
const OUTPUT_DIRECTORY = join(
    process.cwd(),
    "benchmarks",
    "results",
    RUN_ID
);
const HTTP_DIRECTORY = join(OUTPUT_DIRECTORY, "http");
const DATABASE_DIRECTORY = join(OUTPUT_DIRECTORY, "database");
const DURATION_SECONDS = parsePositiveInteger(
    process.env.BENCH_DURATION_SECONDS,
    15,
    "BENCH_DURATION_SECONDS",
    300
);
const WARMUP_SECONDS = parsePositiveInteger(
    process.env.BENCH_WARMUP_SECONDS,
    5,
    "BENCH_WARMUP_SECONDS",
    60
);
const REPETITIONS = parsePositiveInteger(
    process.env.BENCH_REPETITIONS,
    3,
    "BENCH_REPETITIONS",
    20
);

function parsePositiveInteger(value, defaultValue, name, maximum) {
    const parsed = value?.trim() ? Number(value) : defaultValue;
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
        throw new RangeError(`${name} must be from 1 to ${maximum}`);
    }
    return parsed;
}

const sleep = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

const percentile = (values, fraction) => {
    if (values.length === 0) return null;
    const sorted = [...values].sort((left, right) => left - right);
    return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
};

const metricValue = (text, metricName, labelName) => {
    const escapedName = metricName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const labelMatch = labelName
        ? `\\{[^}]*operation="${labelName}"[^}]*\\}`
        : "(?:\\{[^}]*\\})?";
    const match = new RegExp(
        `^${escapedName}${labelMatch}\\s+([\\d.eE+-]+)$`,
        "m"
    ).exec(text);
    return match ? Number(match[1]) : null;
};

const ensureOutputDirectoryIsNew = async (directory) => {
    try {
        await access(directory);
    } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
    }
    throw new Error(
        `Benchmark output already exists: ${directory}. ` +
        "Use a new BENCH_RUN_ID to preserve existing results."
    );
};

const getMetrics = async (baseUrl) => {
    try {
        const headers = process.env.METRICS_TOKEN
            ? { authorization: `Bearer ${process.env.METRICS_TOKEN}` }
            : {};
        const response = await fetch(`${baseUrl}/health/metrics`, {
            headers,
            signal: AbortSignal.timeout(2_000)
        });
        if (!response.ok) return null;
        return await response.text();
    } catch {
        return null;
    }
};

const resourceSnapshot = (text) => {
    if (!text) return null;
    return {
        cpuUserSeconds: metricValue(
            text,
            "mediaengine_process_cpu_user_seconds_total"
        ),
        cpuSystemSeconds: metricValue(
            text,
            "mediaengine_process_cpu_system_seconds_total"
        ),
        residentBytes: metricValue(text, "mediaengine_process_resident_memory_bytes"),
        cacheHits: metricValue(
            text,
            "mediaengine_cache_operations_total",
            "hit"
        ),
        cacheMisses: metricValue(
            text,
            "mediaengine_cache_operations_total",
            "miss"
        ),
        cacheBypasses: metricValue(
            text,
            "mediaengine_cache_operations_total",
            "bypass"
        )
    };
};

const combinedResourceSnapshot = async (baseUrls) => {
    const snapshots = (await Promise.all(baseUrls.map(async (baseUrl) =>
        resourceSnapshot(await getMetrics(baseUrl))
    ))).filter(Boolean);
    if (!snapshots.length) return null;
    const sum = (field) => {
        const values = snapshots.map((snapshot) => snapshot[field]);
        return values.every(Number.isFinite)
            ? values.reduce((total, value) => total + value, 0)
            : null;
    };
    return {
        cpuUserSeconds: sum("cpuUserSeconds"),
        cpuSystemSeconds: sum("cpuSystemSeconds"),
        residentBytes: sum("residentBytes"),
        cacheHits: sum("cacheHits"),
        cacheMisses: sum("cacheMisses"),
        cacheBypasses: sum("cacheBypasses")
    };
};

const counterDelta = (after, before) =>
    Number.isFinite(after) && Number.isFinite(before)
        ? Math.max(0, after - before)
        : null;

const readiness = async (baseUrl) => {
    const response = await fetch(`${baseUrl}/health/ready`, {
        signal: AbortSignal.timeout(2_000)
    });
    const body = await response.json();
    if (!response.ok || body.status !== "ready") {
        throw new Error(`API readiness failed: ${JSON.stringify(body)}`);
    }
    return body;
};

const getFreePort = async () => new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close((error) => error ? reject(error) : resolve(port));
    });
});

const startApi = async ({ redisMode, rateLimitEnabled = false }) => {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const env = {
        ...process.env,
        NODE_ENV: rateLimitEnabled ? "benchmark" : "development",
        PORT: String(port),
        MONGODB_DB_NAME: DATABASE_NAME,
        QUEUE_ENABLED: "false",
        REDIS_ENABLED: redisMode === "enabled" || redisMode === "outage"
            ? "true"
            : "false",
        RATE_LIMIT_ENABLED: rateLimitEnabled ? "true" : "false"
    };
    if (rateLimitEnabled) env.TRUST_PROXY_HOPS = "1";
    if (redisMode === "outage") {
        env.CACHE_REDIS_URL = "redis://127.0.0.1:6399";
    } else if (redisMode === "enabled") {
        env.CACHE_REDIS_URL = process.env.CACHE_REDIS_URL
            || process.env.REDIS_URL
            || "redis://127.0.0.1:6379";
    }

    const child = spawn(process.execPath, ["src/index.js"], {
        cwd: process.cwd(),
        env,
        stdio: "ignore",
        windowsHide: true
    });
    let startupError;
    child.once("error", (error) => {
        startupError = error;
    });

    const deadline = Date.now() + 15_000;
    let lastError;
    while (Date.now() < deadline) {
        if (startupError) throw startupError;
        if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`API process exited with status ${child.exitCode}`);
        }
        try {
            await readiness(baseUrl);
            return { child, baseUrl, port, redisMode };
        } catch (error) {
            lastError = error;
            await sleep(250);
        }
    }
    await stopApi({ child });
    throw new Error(`API failed to become ready: ${lastError?.message}`);
};

const stopApi = async ({ child }) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
        const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill("SIGKILL");
            }
            resolve();
        }, 12_000);
        child.once("exit", () => {
            clearTimeout(timer);
            resolve();
        });
        child.kill("SIGTERM");
    });
};

const runAutocannon = async ({
    url,
    connections,
    duration,
    headers = {},
    collectSamples = false
}) => {
    const latencySamplesMs = [];
    const result = await new Promise((resolve, reject) => {
        const instance = autocannon({
            url,
            connections,
            duration,
            pipelining: 1,
            timeout: 10,
            headers,
            sampleInt: 1_000,
            title: `${connections} connections ${duration}s`
        }, (error, output) => error
            ? reject(error)
            : resolve(output));
        instance.on("error", reject);
        instance.on("response", (_client, _status, _bytes, responseTime) => {
            latencySamplesMs.push(responseTime);
        });
    });

    const statusCounts = Object.fromEntries(
        Object.entries(result.statusCodeStats ?? {}).map(([status, value]) => [
            status,
            value.count
        ])
    );
    const non2xx = Object.entries(statusCounts)
        .filter(([status]) => !status.startsWith("2"))
        .reduce((sum, [, count]) => sum + count, 0);
    const measured = {
        requests: result.requests.total,
        requestsPerSecond: result.requests.average,
        averageLatencyMs: result.latency.average,
        p50LatencyMs: percentile(latencySamplesMs, 0.50),
        p95LatencyMs: percentile(latencySamplesMs, 0.95),
        p99LatencyMs: percentile(latencySamplesMs, 0.99),
        errors: result.errors,
        timeouts: result.timeouts,
        errorRatePercent: result.requests.total
            ? result.errors / result.requests.total * 100
            : null,
        timeoutRatePercent: result.requests.total
            ? result.timeouts / result.requests.total * 100
            : null,
        non2xx,
        statusCounts,
        sampleCount: latencySamplesMs.length,
        ...(collectSamples ? { latencySamplesMs } : {})
    };
    return { measured, rawAutocannon: result };
};

const runHttpMeasurement = async ({
    baseUrl,
    scenario,
    path,
    connections,
    repetition,
    redisMode,
    verifyStatus,
    headers = {},
    warmupHeaders = {},
    metricsBaseUrls = [baseUrl]
}) => {
    const url = `${baseUrl}${path}`;
    const probe = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (verifyStatus && probe.status !== verifyStatus) {
        throw new Error(
            `${scenario} health probe expected ${verifyStatus}, got ${probe.status}`
        );
    }
    await probe.arrayBuffer();
    const warmup = await runAutocannon({
        url,
        connections,
        duration: WARMUP_SECONDS,
        headers: warmupHeaders
    });
    const before = await combinedResourceSnapshot(metricsBaseUrls);
    const samples = [];
    let sampling = true;
    const samplingPromise = (async () => {
        while (sampling) {
            await sleep(1_000);
            if (!sampling) break;
            const snapshot = await combinedResourceSnapshot(metricsBaseUrls);
            if (snapshot) samples.push(snapshot);
        }
    })();
    let run;
    try {
        run = await runAutocannon({
            url,
            connections,
            duration: DURATION_SECONDS,
            headers,
            collectSamples: true
        });
    } finally {
        sampling = false;
        await samplingPromise;
    }
    const after = await combinedResourceSnapshot(metricsBaseUrls);
    const snapshots = [before, ...samples, after].filter(Boolean);
    const first = snapshots[0];
    const last = snapshots.at(-1);
    const cacheHits = counterDelta(last?.cacheHits, first?.cacheHits);
    const cacheMisses = counterDelta(last?.cacheMisses, first?.cacheMisses);
    const cacheOperations = Number.isFinite(cacheHits)
        && Number.isFinite(cacheMisses)
        ? cacheHits + cacheMisses
        : null;
    const firstCpu = first
        && Number.isFinite(first.cpuUserSeconds)
        && Number.isFinite(first.cpuSystemSeconds)
        ? first.cpuUserSeconds + first.cpuSystemSeconds
        : null;
    const lastCpu = last
        && Number.isFinite(last.cpuUserSeconds)
        && Number.isFinite(last.cpuSystemSeconds)
        ? last.cpuUserSeconds + last.cpuSystemSeconds
        : null;
    const cpuSeconds = counterDelta(lastCpu, firstCpu);
    const residentSamples = snapshots
        .map(({ residentBytes }) => residentBytes)
        .filter(Number.isFinite);
    const resources = first && last
        ? {
            cpuSeconds,
            cpuPercentOfOneCore: Number.isFinite(cpuSeconds)
                ? cpuSeconds / run.rawAutocannon.duration * 100
                : null,
            peakResidentBytes: residentSamples.length
                ? Math.max(...residentSamples)
                : null,
            measuredApiInstances: metricsBaseUrls.length
        }
        : null;
    const record = {
        status: "measured",
        scenario,
        redisMode,
        path,
        connections,
        warmupSeconds: WARMUP_SECONDS,
        durationSeconds: DURATION_SECONDS,
        repetition,
        measured: {
            ...run.measured,
            cacheHitRatio: cacheOperations > 0
                ? cacheHits / cacheOperations
                : null,
            cacheHits,
            cacheMisses,
            resources
        },
        warmup: {
            requests: warmup.measured.requests,
            requestsPerSecond: warmup.measured.requestsPerSecond,
            errors: warmup.measured.errors,
            timeouts: warmup.measured.timeouts
        },
        startedAt: run.rawAutocannon.start,
        finishedAt: run.rawAutocannon.finish,
        host: hostDetails()
    };
    const file = `${scenario}-c${connections}-r${repetition}.json`;
    await writeFile(
        join(HTTP_DIRECTORY, file),
        `${JSON.stringify(record, null, 2)}\n`
    );
    console.log(
        `HTTP ${scenario} c${connections} r${repetition}: ` +
        `${record.measured.requestsPerSecond.toFixed(1)} req/s, ` +
        `p95 ${record.measured.p95LatencyMs?.toFixed(2) ?? "n/a"}ms`
    );
    return record;
};

const writeSkippedHttpMeasurement = async ({
    scenario,
    redisMode,
    path,
    connections,
    repetition,
    reason
}) => {
    const file = `${scenario}-c${connections}-r${repetition}.json`;
    const outputPath = join(HTTP_DIRECTORY, file);
    try {
        await access(outputPath);
        return;
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    await writeFile(
        outputPath,
        `${JSON.stringify({
            status: "skipped",
            scenario,
            redisMode,
            path,
            connections,
            repetition,
            reason
        }, null, 2)}\n`
    );
};

const hostDetails = () => ({
    platform: process.platform,
    architecture: process.arch,
    osRelease: os.release(),
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    logicalCpus: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    nodeVersion: process.version
});

const runReadBenchmarks = async ({ videoId, modes }) => {
    for (const mode of modes) {
        if (mode.redisMode === "enabled") {
            let app;
            try {
                app = await startApi({ redisMode: "enabled" });
                const state = await readiness(app.baseUrl);
                if (state.checks.redis !== "ready") {
                    throw new Error("Cache Redis is not ready");
                }
                for (const [scenario, path] of [
                    ["listing", "/api/v1/videos?page=1&limit=10"],
                    ["detail", `/api/v1/videos/${videoId}`]
                ]) {
                    for (const connections of CONCURRENCIES) {
                        for (let repetition = 1; repetition <= REPETITIONS; repetition += 1) {
                            await runHttpMeasurement({
                                baseUrl: app.baseUrl,
                                scenario: `${mode.name}-${scenario}`,
                                path,
                                connections,
                                repetition,
                                redisMode: mode.redisMode,
                                verifyStatus: 200
                            });
                        }
                    }
                }
            } catch (error) {
                console.warn(`SKIP ${mode.name}: ${error.message}`);
                for (const [scenario, path] of [
                    ["listing", "/api/v1/videos?page=1&limit=10"],
                    ["detail", `/api/v1/videos/${videoId}`]
                ]) {
                    for (const connections of CONCURRENCIES) {
                        for (
                            let repetition = 1;
                            repetition <= REPETITIONS;
                            repetition += 1
                        ) {
                            await writeSkippedHttpMeasurement({
                                scenario: `${mode.name}-${scenario}`,
                                redisMode: mode.redisMode,
                                path,
                                connections,
                                repetition,
                                reason: error.message
                            });
                        }
                    }
                }
            } finally {
                await stopApi(app);
            }
            continue;
        }

        const app = await startApi({ redisMode: mode.redisMode });
        try {
            for (const [scenario, path] of [
                ["listing", "/api/v1/videos?page=1&limit=10"],
                ["detail", `/api/v1/videos/${videoId}`]
            ]) {
                if (mode.redisMode === "outage" && scenario === "detail") {
                    for (const connections of CONCURRENCIES) {
                        for (
                            let repetition = 1;
                            repetition <= REPETITIONS;
                            repetition += 1
                        ) {
                            await writeSkippedHttpMeasurement({
                                scenario: `${mode.name}-${scenario}`,
                                redisMode: mode.redisMode,
                                path,
                                connections,
                                repetition,
                                reason: "Video detail is omitted in Redis outage mode."
                            });
                        }
                    }
                    continue;
                }
                for (const connections of CONCURRENCIES) {
                    for (let repetition = 1; repetition <= REPETITIONS; repetition += 1) {
                        await runHttpMeasurement({
                            baseUrl: app.baseUrl,
                            scenario: `${mode.name}-${scenario}`,
                            path,
                            connections,
                            repetition,
                            redisMode: mode.redisMode,
                            verifyStatus: 200
                        });
                    }
                }
            }
        } finally {
            await stopApi(app);
        }
    }
};

const measureDatabaseIndexes = async (videos) => {
    const collection = mongoose.connection.db.collection(videos.collection.name);
    const indexName = "published_createdAt_id";
    const availableIndexes = await collection.listIndexes().toArray();
    const hasOptimizedIndex = availableIndexes.some(
        ({ name }) => name === indexName
    );
    const query = { isPublished: true };
    const sort = { createdAt: -1, _id: -1 };
    const runQuery = async (hint) => {
        const startedAt = performance.now();
        const records = await collection.find(query, { projection: { _id: 1 } })
            .sort(sort)
            .hint(hint)
            .limit(10)
            .toArray();
        return {
            durationMs: performance.now() - startedAt,
            ids: records.map(({ _id }) => String(_id))
        };
    };
    const beforeRuns = [];
    const afterRuns = [];
    let beforePlan;
    let afterPlan;
    try {
        beforePlan = await collection.find(query)
            .sort(sort)
            .hint({ $natural: 1 })
            .limit(10)
            .explain("executionStats");
        afterPlan = hasOptimizedIndex
            ? await collection.find(query)
                .sort(sort)
                .hint(indexName)
                .limit(10)
                .explain("executionStats")
            : null;

        for (let index = 0; index < 3; index += 1) {
            await runQuery({ $natural: 1 });
            if (hasOptimizedIndex) await runQuery(indexName);
        }
        for (let index = 0; index < 30; index += 1) {
            beforeRuns.push(await runQuery({ $natural: 1 }));
            if (hasOptimizedIndex) afterRuns.push(await runQuery(indexName));
        }
        if (hasOptimizedIndex) {
            for (const index of beforeRuns.keys()) {
                if (JSON.stringify(beforeRuns[index].ids) !==
                    JSON.stringify(afterRuns[index].ids)) {
                    throw new Error("Index comparison returned different video IDs");
                }
            }
        }
    } catch (error) {
        await writeFile(
            join(DATABASE_DIRECTORY, "index-optimization.json"),
            `${JSON.stringify({
                status: "skipped",
                reason: error.message,
                dataset: { database: DATABASE_NAME, videoCount: VIDEO_COUNT }
            }, null, 2)}\n`
        );
        return;
    }
    const summarize = (runs) => ({
        repetitions: runs.length,
        averageMs: runs.reduce((sum, item) => sum + item.durationMs, 0)
            / runs.length,
        p50Ms: percentile(runs.map(({ durationMs }) => durationMs), 0.50),
        p95Ms: percentile(runs.map(({ durationMs }) => durationMs), 0.95),
        p99Ms: percentile(runs.map(({ durationMs }) => durationMs), 0.99)
    });
    const report = {
        status: hasOptimizedIndex ? "measured" : "optimized-index-missing",
        database: DATABASE_NAME,
        videoCount: VIDEO_COUNT,
        workload: {
            filter: query,
            sort,
            limit: 10,
            warmupIterations: 3,
            repetitions: 30,
            beforeHint: { $natural: 1 },
            afterHint: hasOptimizedIndex ? indexName : null
        },
        before: {
            ...summarize(beforeRuns),
            docsExamined:
                beforePlan?.executionStats?.totalDocsExamined ?? null,
            keysExamined:
                beforePlan?.executionStats?.totalKeysExamined ?? null,
            executionTimeMillis:
                beforePlan?.executionStats?.executionTimeMillis ?? null
        },
        after: hasOptimizedIndex
            ? {
                ...summarize(afterRuns),
                docsExamined:
                    afterPlan?.executionStats?.totalDocsExamined ?? null,
                keysExamined:
                    afterPlan?.executionStats?.totalKeysExamined ?? null,
                executionTimeMillis:
                    afterPlan?.executionStats?.executionTimeMillis ?? null
            }
            : null,
        host: hostDetails()
    };
    await writeFile(
        join(DATABASE_DIRECTORY, "index-optimization.json"),
        `${JSON.stringify(report, null, 2)}\n`
    );
    console.log(
        `DB index benchmark: natural scan p95 ${report.before.p95Ms.toFixed(2)}ms, ` +
        `indexed p95 ${report.after?.p95Ms?.toFixed(2) ?? "n/a"}ms`
    );
};

const createRateLimitProxy = async (targets) => {
    let next = 0;
    const server = createServer((incoming, outgoing) => {
        const target = targets[next++ % targets.length];
        const upstream = httpRequest({
            hostname: "127.0.0.1",
            port: target.port,
            path: incoming.url,
            method: incoming.method,
            headers: { ...incoming.headers, host: `127.0.0.1:${target.port}` }
        }, (response) => {
            outgoing.writeHead(response.statusCode, response.headers);
            response.pipe(outgoing);
        });
        upstream.on("error", () => {
            outgoing.statusCode = 502;
            outgoing.end();
        });
        incoming.pipe(upstream);
    });
    const port = await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () =>
            resolve(server.address().port)
        );
    });
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((resolve) => server.close(resolve))
    };
};

const main = async () => {
    process.env.MONGODB_DB_NAME = DATABASE_NAME;
    await Promise.all([
        ensureOutputDirectoryIsNew(HTTP_DIRECTORY),
        ensureOutputDirectoryIsNew(DATABASE_DIRECTORY)
    ]);
    await mkdir(HTTP_DIRECTORY, { recursive: true });
    await mkdir(DATABASE_DIRECTORY, { recursive: true });
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: DATABASE_NAME,
        serverSelectionTimeoutMS: 5_000,
        socketTimeoutMS: 30_000
    });
    const [{ Video }, { User }] = await Promise.all([
        import("../src/models/video.model.js"),
        import("../src/models/user.model.js")
    ]);
    const [videoCount, userCount] = await Promise.all([
        Video.countDocuments(),
        User.countDocuments()
    ]);
    if (videoCount !== VIDEO_COUNT || userCount !== USER_COUNT) {
        throw new Error(
            `Expected preserved ${USER_COUNT}-user/${VIDEO_COUNT}-video dataset; ` +
            `found ${userCount}/${videoCount}. Refusing to seed or alter it.`
        );
    }
    const detailVideo = await Video.findOne({ isPublished: true })
        .sort({ createdAt: -1, _id: -1 })
        .select("_id")
        .lean()
        .exec();
    if (!detailVideo) throw new Error("No published benchmark video was found");

    await measureDatabaseIndexes(Video);
    await runReadBenchmarks({
        videoId: String(detailVideo._id),
        modes: [
            { name: "redis-disabled", redisMode: "disabled" },
            { name: "redis-outage", redisMode: "outage" },
            { name: "redis-enabled", redisMode: "enabled" }
        ]
    });

    let first;
    let second;
    let proxy;
    try {
        first = await startApi({ redisMode: "enabled", rateLimitEnabled: true });
        second = await startApi({ redisMode: "enabled", rateLimitEnabled: true });
        const [firstState, secondState] = await Promise.all([
            readiness(first.baseUrl),
            readiness(second.baseUrl)
        ]);
        if (
            firstState.checks.redis !== "ready"
            || secondState.checks.redis !== "ready"
        ) {
            throw new Error("Rate-limit comparison requires reachable shared Redis");
        }
        proxy = await createRateLimitProxy([first, second]);
        for (const connections of CONCURRENCIES) {
            for (let repetition = 1; repetition <= REPETITIONS; repetition += 1) {
                const clientIp =
                    `198.51.100.${((connections + repetition) % 254) + 1}`;
                const warmupIp =
                    `203.0.113.${((connections + repetition) % 254) + 1}`;
                await runHttpMeasurement({
                    baseUrl: proxy.baseUrl,
                    scenario: "distributed-rate-limit",
                    path: "/api/v1/videos?page=1&limit=10",
                    connections,
                    repetition,
                    redisMode: "shared-two-api-instances",
                    headers: { "x-forwarded-for": clientIp },
                    warmupHeaders: { "x-forwarded-for": warmupIp },
                    metricsBaseUrls: [first.baseUrl, second.baseUrl]
                });
            }
        }
    } catch (error) {
        console.warn(`SKIP distributed rate-limit benchmark: ${error.message}`);
        for (const connections of CONCURRENCIES) {
            for (
                let repetition = 1;
                repetition <= REPETITIONS;
                repetition += 1
            ) {
                await writeSkippedHttpMeasurement({
                    scenario: "distributed-rate-limit",
                    redisMode: "shared-two-api-instances",
                    path: "/api/v1/videos?page=1&limit=10",
                    connections,
                    repetition,
                    reason: error.message
                });
            }
        }
    } finally {
        if (proxy) await proxy.close();
        await stopApi(first);
        await stopApi(second);
    }

    const manifest = {
        runId: RUN_ID,
        startedAt: STARTED_AT,
        workload: {
            dataset: { database: DATABASE_NAME, users: userCount, videos: videoCount },
            connections: CONCURRENCIES,
            warmupSeconds: WARMUP_SECONDS,
            durationSeconds: DURATION_SECONDS,
            repetitions: REPETITIONS,
            pipelining: 1
        },
        host: hostDetails(),
        outputDirectory: ["benchmarks", "results", RUN_ID].join("/"),
        note: "Raw runs are immutable. Re-running creates a new timestamped directory."
    };
    await writeFile(
        join(OUTPUT_DIRECTORY, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`
    );
    await mongoose.disconnect();
    console.log(`Raw HTTP/database results saved under ${OUTPUT_DIRECTORY}`);
};

try {
    await main();
} catch (error) {
    console.error(`HTTP benchmark failed: ${error.message}`);
    process.exitCode = 1;
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
}
