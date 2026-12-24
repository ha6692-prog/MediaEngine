import "dotenv/config";

import assert from "node:assert/strict";
import { createServer } from "node:http";
import os from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import mongoose from "mongoose";
import { performance } from "node:perf_hooks";

const DATABASE_NAME = process.env.BENCH_DB_NAME
    || "mediaengine_bench_100k_seed_20261224_v2";
const WARMUPS = Number(process.env.BENCH_QUERY_WARMUP || 10);
const REPETITIONS = Number(process.env.BENCH_QUERY_REPETITIONS || 50);
const ROUNDS = Number(process.env.BENCH_QUERY_ROUNDS || 3);
const PAGES = [1, 100, 1_000, 5_000];
const PAGE_SIZE = 20;
const RUN_ID = process.env.BENCH_RUN_ID
    || new Date().toISOString().replace(/[:.]/g, "-");
const OUTPUT_DIRECTORY = join(
    process.cwd(),
    "benchmarks",
    "pagination",
    RUN_ID
);

for (const [name, value, maximum] of [
    ["BENCH_QUERY_WARMUP", WARMUPS, 1_000],
    ["BENCH_QUERY_REPETITIONS", REPETITIONS, 10_000],
    ["BENCH_QUERY_ROUNDS", ROUNDS, 20]
]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
        throw new RangeError(`${name} must be an integer from 1 to ${maximum}`);
    }
}
if (
    DATABASE_NAME !== "videotube_benchmark"
    && !/^mediaengine_bench_[a-z0-9_]+$/i.test(DATABASE_NAME)
) {
    throw new Error("BENCH_DB_NAME must identify an isolated benchmark database.");
}
if (!/^[A-Za-z0-9._-]{1,100}$/.test(RUN_ID)) {
    throw new Error("BENCH_RUN_ID contains unsupported characters.");
}

const percentile = (values, fraction) => {
    const sorted = [...values].sort((left, right) => left - right);
    return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
};

const summarize = (values) => ({
    samples: values.length,
    averageMs: values.reduce((total, value) => total + value, 0) / values.length,
    p50Ms: percentile(values, 0.50),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    minMs: Math.min(...values),
    maxMs: Math.max(...values)
});

const systemSnapshot = () => ({
    processRssBytes: process.memoryUsage().rss,
    processHeapUsedBytes: process.memoryUsage().heapUsed,
    systemFreeMemoryBytes: os.freemem(),
    systemTotalMemoryBytes: os.totalmem()
});

const main = async () => {
    if (!process.env.MONGODB_URI?.trim()) {
        throw new Error("MONGODB_URI must be configured.");
    }
    process.env.MONGODB_DB_NAME = DATABASE_NAME;
    process.env.REDIS_ENABLED = "false";
    process.env.RATE_LIMIT_ENABLED = "false";

    await mkdir(join(process.cwd(), "benchmarks", "pagination"), {
        recursive: true
    });
    await mkdir(OUTPUT_DIRECTORY);
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: DATABASE_NAME,
        autoIndex: false,
        autoCreate: false,
        serverSelectionTimeoutMS: 5_000,
        socketTimeoutMS: 30_000,
        waitQueueTimeoutMS: 5_000
    });
    if (mongoose.connection.name !== DATABASE_NAME) {
        throw new Error("Connected to an unexpected benchmark database.");
    }

    const [{ Video }, { app }, { createCursorScope, encodeCursor }] =
        await Promise.all([
            import("../src/models/video.model.js"),
            import("../src/app.js"),
            import("../src/utils/cursorPagination.js")
        ]);
    const videoCount = await Video.countDocuments();
    const publishedCount = await Video.countDocuments({ isPublished: true });
    if (videoCount < 1 || publishedCount < 1) {
        throw new Error(`Benchmark database ${DATABASE_NAME} has no videos.`);
    }

    const scope = createCursorScope({
        resource: "public-videos",
        filter: { isPublished: true, query: null, owner: null },
        sort: { createdAt: -1, _id: -1 }
    });
    const pageWorkloads = [];
    for (const page of PAGES) {
        const limit = page === 5_000 ? 10 : PAGE_SIZE;
        const offset = (page - 1) * limit;
        const availableRecords = publishedCount - offset;
        const workload = {
            page,
            limit,
            offset,
            availableRecords,
            status: availableRecords >= limit ? "measured" : "insufficient-records",
            cursor: null
        };
        if (workload.status === "measured" && offset > 0) {
            const [anchor] = await Video.find({ isPublished: true })
                .sort({ createdAt: -1, _id: -1 })
                .skip(offset - 1)
                .limit(1)
                .select("_id createdAt")
                .lean()
                .exec();
            if (!anchor) {
                throw new Error(`Could not resolve HTTP cursor anchor for page ${page}.`);
            }
            workload.cursor = encodeCursor(anchor, scope);
        }
        pageWorkloads.push(workload);
    }
    const measurablePages = pageWorkloads.filter(
        ({ status }) => status === "measured"
    );
    if (!measurablePages.length) {
        throw new Error("No requested pagination page has sufficient records.");
    }

    const server = createServer(app);
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}/api/v1/videos`;
    const request = async (path) => {
        const response = await fetch(`${baseUrl}${path}`, {
            signal: AbortSignal.timeout(10_000)
        });
        const body = await response.json();
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${JSON.stringify(body)}`);
        }
        if (response.headers.get("x-cache") !== "BYPASS") {
            throw new Error("Pagination benchmark requires cache-bypassed responses.");
        }
        return body.data;
    };

    const scenarios = [];
    try {
        for (const workload of measurablePages) {
            const { page, limit, cursor } = workload;
            const query = cursor
                ? `?pagination=cursor&limit=${limit}&cursor=${encodeURIComponent(cursor)}`
                : `?pagination=cursor&limit=${limit}`;
            const offsetPath = `?page=${page}&limit=${limit}`;
            const [offsetPayload, cursorPayload] = await Promise.all([
                request(offsetPath),
                request(query)
            ]);
            assert.deepEqual(
                cursorPayload.videos,
                offsetPayload.videos,
                `HTTP offset and cursor payloads differ at page ${page}.`
            );

            const endpoints = [
                { mode: "offset", path: offsetPath },
                { mode: "cursor", path: query }
            ];
            for (const endpoint of endpoints) {
                const latenciesMs = [];
                const roundResults = [];
                let cpuUserMicros = 0;
                let cpuSystemMicros = 0;
                let peakRssBytes = process.memoryUsage().rss;
                let minimumFreeMemoryBytes = os.freemem();

                for (let round = 1; round <= ROUNDS; round += 1) {
                    for (let index = 0; index < WARMUPS; index += 1) {
                        await request(endpoint.path);
                    }
                    const cpuStart = process.cpuUsage();
                    const start = performance.now();
                    for (let index = 0; index < REPETITIONS; index += 1) {
                        const requestStart = performance.now();
                        await request(endpoint.path);
                        latenciesMs.push(performance.now() - requestStart);
                        const snapshot = systemSnapshot();
                        peakRssBytes = Math.max(
                            peakRssBytes,
                            snapshot.processRssBytes
                        );
                        minimumFreeMemoryBytes = Math.min(
                            minimumFreeMemoryBytes,
                            snapshot.systemFreeMemoryBytes
                        );
                    }
                    const elapsedMs = performance.now() - start;
                    const cpu = process.cpuUsage(cpuStart);
                    cpuUserMicros += cpu.user;
                    cpuSystemMicros += cpu.system;
                    const roundLatency = summarize(
                        latenciesMs.slice((round - 1) * REPETITIONS)
                    );
                    roundResults.push({
                        round,
                        elapsedMs,
                        throughputRequestsPerSecond:
                            REPETITIONS / (elapsedMs / 1_000),
                        latency: roundLatency
                    });
                    console.log(
                        `${endpoint.mode} page ${page} round ${round}/${ROUNDS}: ` +
                        `avg=${roundLatency.averageMs.toFixed(2)}ms, ` +
                        `p95=${roundLatency.p95Ms.toFixed(2)}ms`
                    );
                }

                const elapsedMs = roundResults.reduce(
                    (total, result) => total + result.elapsedMs,
                    0
                );
                const latency = summarize(latenciesMs);
                const cpuSeconds =
                    (cpuUserMicros + cpuSystemMicros) / 1_000_000;
                scenarios.push({
                    name: `video-${endpoint.mode}-pagination-page-${page}`,
                    page,
                    limit,
                    cacheMode: "disabled",
                    payloadVideos: endpoint.mode === "cursor"
                        ? cursorPayload.videos.length
                        : offsetPayload.videos.length,
                    workload: {
                        warmupsPerRound: WARMUPS,
                        measuredRequestsPerRound: REPETITIONS,
                        rounds: ROUNDS
                    },
                    latency,
                    throughputRequestsPerSecond:
                        latenciesMs.length / (elapsedMs / 1_000),
                    cpu: {
                        userSeconds: cpuUserMicros / 1_000_000,
                        systemSeconds: cpuSystemMicros / 1_000_000,
                        percentOfOneCore:
                            cpuSeconds / (elapsedMs / 1_000) * 100
                    },
                    memory: {
                        observedPeakProcessRssBytes: peakRssBytes,
                        observedMinimumFreeSystemMemoryBytes:
                            minimumFreeMemoryBytes
                    },
                    rounds: roundResults
                });
            }
        }
    } finally {
        await new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
        });
    }

    const result = {
        status: "measured",
        runId: RUN_ID,
        database: DATABASE_NAME,
        datasetCounts: { videos: videoCount, publishedVideos: publishedCount },
        host: {
            platform: process.platform,
            architecture: process.arch,
            cpuModel: os.cpus()[0]?.model ?? "unknown",
            logicalCpus: os.cpus().length,
            totalMemoryBytes: os.totalmem(),
            nodeVersion: process.version,
            mongoServerVersion:
                (await mongoose.connection.db.admin().command({ buildInfo: 1 })).version
        },
        methodology: {
            warmupsPerRound: WARMUPS,
            measuredRequestsPerRound: REPETITIONS,
            rounds: ROUNDS,
            cacheMode: "disabled for both endpoints",
            responseEquivalence: "videos arrays compared before each workload",
            pageWorkloads
        },
        initialResources: systemSnapshot(),
        scenarios,
        finalResources: systemSnapshot(),
        completedAt: new Date().toISOString()
    };
    const rawPath = join(OUTPUT_DIRECTORY, "api-pagination.json");
    const reportPath = join(OUTPUT_DIRECTORY, "report.md");
    await writeFile(rawPath, `${JSON.stringify(result, null, 2)}\n`, {
        flag: "wx"
    });
    const markdown = [
        "# Cursor pagination HTTP benchmark",
        "",
        `Run: ${RUN_ID}`,
        `Database: \`${DATABASE_NAME}\` (${publishedCount} published of ${videoCount} videos)`,
        `Host: ${result.host.cpuModel}; ${result.host.logicalCpus} CPUs; ` +
            `${(result.host.totalMemoryBytes / 1024 ** 3).toFixed(1)} GiB RAM; ` +
            `Node ${result.host.nodeVersion}; MongoDB ${result.host.mongoServerVersion}`,
        "",
        `Method: ${WARMUPS} warmups, ${REPETITIONS} sequential measured HTTP requests, ` +
            `${ROUNDS} rounds per endpoint/page. Redis cache and rate limiting disabled. ` +
            "The videos response arrays were checked for equality before measurement.",
        "",
        "## Results",
        "",
        "| Mode | Page | Limit | Avg ms | P50 ms | P95 ms | P99 ms | Requests/s | CPU % one core | Peak RSS MiB |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        ...scenarios.map((scenario) =>
            `| ${scenario.name.split("-")[1]} | ${scenario.page} | ${scenario.limit} | ` +
            `${scenario.latency.averageMs.toFixed(2)} | ${scenario.latency.p50Ms.toFixed(2)} | ` +
            `${scenario.latency.p95Ms.toFixed(2)} | ${scenario.latency.p99Ms.toFixed(2)} | ` +
            `${scenario.throughputRequestsPerSecond.toFixed(2)} | ` +
            `${scenario.cpu.percentOfOneCore.toFixed(2)} | ` +
            `${(scenario.memory.observedPeakProcessRssBytes / 1024 ** 2).toFixed(2)} |`
        ),
        "",
        "## Limitations",
        "",
        "- This is a local sequential HTTP benchmark; it is not a production network or concurrent-load result.",
        "- CPU and RSS are for the combined API/benchmark Node.js process, not the MongoDB server.",
        "- MongoDB execution statistics are recorded separately by `benchmark:query-baseline`.",
        "- Page 5,000 uses limit 10 to fit within datasets with at least 50,000 published videos."
    ].join("\n");
    await writeFile(reportPath, `${markdown}\n`, { flag: "wx" });
    console.log(`Raw result: ${rawPath}`);
    console.log(`Report: ${reportPath}`);
};

try {
    await main();
} catch (error) {
    console.error(`HTTP pagination benchmark failed: ${error.stack || error.message}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
}
