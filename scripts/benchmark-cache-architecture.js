import "dotenv/config";

import assert from "node:assert/strict";
import { createServer } from "node:http";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import mongoose from "mongoose";
import { createClient } from "redis";

const DATABASE_NAME = process.env.BENCH_DB_NAME
    || "mediaengine_bench_100k_seed_20261224_v2";
const parsePositiveIntegers = (value, fallback, name, maximum) => {
    const parsed = value === undefined
        ? fallback
        : value.split(",").map((item) => Number(item.trim()));
    if (
        !Array.isArray(parsed)
        || parsed.length === 0
        || parsed.some((item) =>
            !Number.isSafeInteger(item) || item < 1 || item > maximum
        )
    ) {
        throw new RangeError(`${name} must contain integers from 1 to ${maximum}.`);
    }
    return parsed;
};
const CONCURRENCIES = parsePositiveIntegers(
    process.env.BENCH_CACHE_CONCURRENCIES,
    [100, 500, 1_000],
    "BENCH_CACHE_CONCURRENCIES",
    1_000
);
const ROUNDS = parsePositiveIntegers(
    process.env.BENCH_CACHE_ROUNDS,
    [3],
    "BENCH_CACHE_ROUNDS",
    20
)[0];
const WARMUPS = parsePositiveIntegers(
    process.env.BENCH_CACHE_WARMUPS,
    [10],
    "BENCH_CACHE_WARMUPS",
    1_000
)[0];
const RUN_ID = process.env.BENCH_RUN_ID
    || new Date().toISOString().replace(/[:.]/g, "-");
const OUTPUT_DIRECTORY = join(process.cwd(), "benchmarks", "cache", RUN_ID);
const MAX_REQUEST_MS = 15_000;

if (!/^mediaengine_bench_[a-z0-9_]+$/i.test(DATABASE_NAME)) {
    throw new Error("BENCH_DB_NAME must identify an isolated benchmark database.");
}
if (!/^[A-Za-z0-9._-]{1,100}$/.test(RUN_ID)) {
    throw new Error("BENCH_RUN_ID contains unsupported characters.");
}

const sleep = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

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

const parseRedisInfo = (text, prefix) => {
    const line = text.split(/\r?\n/).find((entry) => entry.startsWith(prefix));
    if (!line) return null;
    const value = Number(line.slice(prefix.length));
    return Number.isFinite(value) ? value : null;
};

class RedisTcpProxy {
    constructor(upstreamUrl) {
        const upstream = new URL(upstreamUrl);
        if (upstream.protocol !== "redis:") {
            throw new Error("Cache benchmark requires a redis:// upstream.");
        }
        this.hostname = upstream.hostname;
        this.port = Number(upstream.port || 6379);
        this.pathname = upstream.pathname;
        this.search = upstream.search;
        this.username = upstream.username;
        this.password = upstream.password;
        this.available = true;
        this.connections = new Set();
        this.server = net.createServer((client) => this.connectClient(client));
    }

    async start() {
        await new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", resolve);
        });
        const proxyUrl = new URL(
            `redis://127.0.0.1:${this.server.address().port}`
        );
        proxyUrl.pathname = this.pathname;
        proxyUrl.search = this.search;
        proxyUrl.username = this.username;
        proxyUrl.password = this.password;
        this.url = proxyUrl.toString();
    }

    connectClient(client) {
        if (!this.available) {
            client.destroy();
            return;
        }
        const upstream = net.createConnection({
            host: this.hostname,
            port: this.port
        });
        const pair = { client, upstream };
        this.connections.add(pair);
        const remove = () => {
            this.connections.delete(pair);
            client.destroy();
            upstream.destroy();
        };
        client.on("error", remove);
        upstream.on("error", remove);
        client.on("close", remove);
        upstream.on("close", remove);
        upstream.once("connect", () => {
            client.pipe(upstream);
            upstream.pipe(client);
        });
    }

    setAvailable(available) {
        this.available = available;
        if (!available) {
            for (const { client, upstream } of this.connections) {
                client.destroy();
                upstream.destroy();
            }
            this.connections.clear();
        }
    }

    async close() {
        this.setAvailable(false);
        await new Promise((resolve) => this.server.close(resolve));
    }
}

const request = (agent, baseUrl, path) => new Promise((resolve, reject) => {
    const url = new URL(`${baseUrl}${path}`);
    const started = performance.now();
    const req = http.request(url, { agent, method: "GET" }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
            let parsed;
            try {
                parsed = body ? JSON.parse(body) : null;
            } catch {
                reject(new Error("Benchmark endpoint returned invalid JSON."));
                return;
            }
            resolve({
                status: res.statusCode,
                cache: res.headers["x-cache"] || "NONE",
                body: parsed,
                latencyMs: performance.now() - started
            });
        });
    });
    req.once("error", reject);
    req.setTimeout(MAX_REQUEST_MS, () => {
        const error = new Error("HTTP benchmark request timed out");
        error.code = "ETIMEDOUT";
        req.destroy(error);
    });
    req.end();
});

const renderReport = (report) => {
    const rows = report.results.map((result) => {
        const latency = result.latency;
        return `| ${result.scenario} | ${result.concurrency} | ${result.round} ` +
            `| ${latency?.averageMs.toFixed(2) ?? "n/a"} ` +
            `| ${latency?.p95Ms.toFixed(2) ?? "n/a"} ` +
            `| ${latency?.p99Ms.toFixed(2) ?? "n/a"} ` +
            `| ${result.throughputRequestsPerSecond.toFixed(1)} ` +
            `| ${result.errors} | ${result.timeouts} ` +
            `| ${result.cacheHitRatio === null ? "n/a" : (result.cacheHitRatio * 100).toFixed(1) + "%"} ` +
            `| ${Object.values(result.mongoQueries).reduce((sum, count) => sum + count, 0)} |`;
    });
    return [
        `# Cache architecture benchmark: ${report.runId}`,
        "",
        `- Database: \`${report.database}\` (${report.dataset.videos} videos; ` +
            `${report.dataset.publishedVideos} published).`,
        `- Workload: ${report.methodology.rounds} rounds, ` +
            `${report.methodology.warmupRequestsPerRound} warm-ups per round, ` +
            `concurrency ${report.methodology.concurrency.join(", ")}.`,
        `- Hardware: ${report.methodology.hardware.cpuModel}; ` +
            `${report.methodology.hardware.logicalCpus} logical CPUs; ` +
            `${(report.methodology.hardware.totalMemoryBytes / 1024 ** 3).toFixed(2)} GiB RAM.`,
        "",
        "| Scenario | Concurrency | Round | Avg ms | P95 ms | P99 ms | RPS | Errors | Timeouts | Cache hit ratio | Mongo queries |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        ...rows,
        "",
        `Redis memory: ${report.redis.before.usedMemoryBytes} bytes before, ` +
            `${report.redis.after.usedMemoryBytes} bytes after; ` +
            `server CPU seconds (user/system): ` +
            `${report.redis.before.cpuUserSeconds}/${report.redis.before.cpuSystemSeconds} -> ` +
            `${report.redis.after.cpuUserSeconds}/${report.redis.after.cpuSystemSeconds}.`,
        "",
        "## Limitations",
        ...report.methodology.limitations.map((limitation) => `- ${limitation}`),
        "- Driver/API CPU is measured in one Node.js process; MongoDB host CPU and disk I/O are not isolated.",
        "- Redis INFO counters are server-wide and can include unrelated clients; use an isolated Redis instance for attribution.",
        ""
    ].join("\n");
};

const main = async () => {
    if (!process.env.MONGODB_URI?.trim()) {
        throw new Error("MONGODB_URI must be configured.");
    }
    const upstreamRedisUrl = process.env.BENCH_REDIS_URL
        || process.env.CACHE_REDIS_URL
        || process.env.REDIS_URL;
    if (!upstreamRedisUrl) {
        throw new Error("BENCH_REDIS_URL or REDIS_URL must identify isolated Redis.");
    }

    process.env.MONGODB_DB_NAME = DATABASE_NAME;
    process.env.REDIS_ENABLED = "true";
    process.env.NODE_ENV = "development";
    process.env.RATE_LIMIT_ENABLED = "false";
    process.env.LOG_LEVEL = "fatal";
    const proxy = new RedisTcpProxy(upstreamRedisUrl);
    await proxy.start();
    process.env.CACHE_REDIS_URL = proxy.url;
    process.env.REDIS_URL = proxy.url;
    process.env.QUEUE_REDIS_URL = proxy.url;

    await mkdir(OUTPUT_DIRECTORY, { recursive: true });
    let server;
    let httpAgent;
    let redisControl;
    let redisRuntime;
    let redisControlConnected = false;
    const queryCounts = { find: 0, count: 0, aggregate: 0 };
    const onCommand = (event) => {
        if (event.databaseName !== DATABASE_NAME) return;
        if (Object.hasOwn(queryCounts, event.commandName)) {
            queryCounts[event.commandName] += 1;
        }
    };

    try {
        await mongoose.connect(process.env.MONGODB_URI, {
            dbName: DATABASE_NAME,
            monitorCommands: true,
            autoIndex: false,
            autoCreate: false,
            serverSelectionTimeoutMS: 5_000,
            socketTimeoutMS: 30_000,
            waitQueueTimeoutMS: 5_000
        });
        if (mongoose.connection.name !== DATABASE_NAME) {
            throw new Error("Connected to an unexpected benchmark database.");
        }
        const mongoClient = mongoose.connection.getClient();
        mongoClient.on("commandStarted", onCommand);
        const [{ Video }, { app }, cacheKeys, cacheService, redisConfig] =
            await Promise.all([
                import("../src/models/video.model.js"),
                import("../src/app.js"),
                import("../src/utils/cacheKeys.js"),
                import("../src/services/cache.service.js"),
                import("../src/config/redis.js")
            ]);
        redisRuntime = redisConfig.redisClient;
        const [videoCount, publishedCount, detailVideos] = await Promise.all([
            Video.countDocuments(),
            Video.countDocuments({ isPublished: true }),
            Video.find({ isPublished: true })
                .sort({ createdAt: -1, _id: -1 })
                .limit(10)
                .select("_id")
                .lean()
                .exec()
        ]);
        if (videoCount < 1 || publishedCount < 1 || detailVideos.length < 1) {
            throw new Error(`Benchmark database "${DATABASE_NAME}" is empty.`);
        }

        redisControl = createClient({
            url: upstreamRedisUrl,
            disableOfflineQueue: true,
            socket: {
                connectTimeout: 2_000,
                reconnectStrategy: () => false
            }
        });
        redisControl.on("error", () => {});
        await redisControl.connect();
        redisControlConnected = true;
        assert.equal(await redisControl.ping(), "PONG");
        await redisConfig.connectRedis();
        const redisReadyDeadline = Date.now() + 10_000;
        while (!redisConfig.isRedisReady() && Date.now() < redisReadyDeadline) {
            await sleep(20);
        }
        if (!redisConfig.isRedisReady()) {
            throw new Error("API cache Redis connection did not become ready.");
        }

        server = createServer(app);
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/videos`;
        httpAgent = new http.Agent({
            keepAlive: true,
            maxSockets: 1_100
        });
        const agent = httpAgent;
        const listPath = "?page=1&limit=10";
        const searchPath = "?query=cache-benchmark-unmatched&limit=10";
        const detailPaths = detailVideos.map(({ _id }) => `/${_id}`);
        const listFilters = {
            page: 1,
            limit: 10,
            sortBy: "createdAt",
            sortDirection: -1
        };
        const results = [];
        const baselineRedisInfo = {
            memory: await redisControl.info("memory"),
            stats: await redisControl.info("stats"),
            cpu: await redisControl.info("cpu")
        };

        const runBurst = async (scenario, concurrency, round, pathForIndex) => {
            const beforeQueries = { ...queryCounts };
            const beforeCpu = process.cpuUsage();
            const startedAt = performance.now();
            const latencies = [];
            const statuses = {};
            let errors = 0;
            let timeouts = 0;
            let nextIndex = 0;
            const worker = async () => {
                while (true) {
                    const index = nextIndex++;
                    if (index >= concurrency) return;
                    try {
                        const response = await request(
                            agent,
                            baseUrl,
                            pathForIndex(index)
                        );
                        latencies.push(response.latencyMs);
                        statuses[response.cache] = (statuses[response.cache] || 0) + 1;
                        if (
                            response.status < 200
                            || response.status >= 300
                            || !response.body?.success
                        ) {
                            errors += 1;
                        }
                    } catch (error) {
                        errors += 1;
                        if (error?.code === "ETIMEDOUT") timeouts += 1;
                    }
                }
            };
            await Promise.all(
                Array.from({ length: concurrency }, () => worker())
            );
            const elapsedMs = performance.now() - startedAt;
            const cpu = process.cpuUsage(beforeCpu);
            const completed = latencies.length;
            const hits = (statuses.HIT || 0) + (statuses.STALE || 0);
            const queries = Object.fromEntries(
                Object.keys(queryCounts).map((name) => [
                    name,
                    queryCounts[name] - beforeQueries[name]
                ])
            );
            const record = {
                scenario,
                concurrency,
                round,
                requests: concurrency,
                completed,
                errors,
                errorRate: errors / concurrency,
                timeouts,
                timeoutRate: timeouts / concurrency,
                elapsedMs,
                throughputRequestsPerSecond: completed / (elapsedMs / 1_000),
                latency: latencies.length ? summarize(latencies) : null,
                cacheStatuses: statuses,
                cacheHitRatio: completed ? hits / completed : null,
                mongoQueries: queries,
                cpuUserMicros: cpu.user,
                cpuSystemMicros: cpu.system,
                processRssBytes: process.memoryUsage().rss,
                processHeapUsedBytes: process.memoryUsage().heapUsed
            };
            results.push(record);
            return record;
        };

        const warmup = async (path) => {
            for (let index = 0; index < WARMUPS; index += 1) {
                const response = await request(agent, baseUrl, path);
                if (response.status < 200 || response.status >= 300) {
                    throw new Error(`Warm-up failed with HTTP ${response.status}.`);
                }
            }
        };

        for (const concurrency of CONCURRENCIES) {
            for (let round = 1; round <= ROUNDS; round += 1) {
                await warmup(listPath);
                await runBurst("hot-list", concurrency, round, () => listPath);

                await warmup(searchPath);
                await redisRuntime.incr(cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY);
                await runBurst("cold-list", concurrency, round, () => listPath);

                await warmup(listPath);
                const version = await cacheService.getCacheVersion(
                    cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY
                );
                const expiryKey = cacheKeys.videoListCacheKey(listFilters, version);
                const cachedList = await request(agent, baseUrl, listPath);
                await cacheService.setCache(
                    expiryKey,
                    cachedList.body.data,
                    1,
                    { jitterRatio: 0 }
                );
                await sleep(1_100);
                await runBurst("expiration-spike", concurrency, round, () => listPath);

                for (const path of detailPaths) {
                    await request(agent, baseUrl, path);
                }
                await warmup(listPath);
                await runBurst("mixed-traffic", concurrency, round, (index) => {
                    if (index % 10 === 9) return searchPath;
                    if (index % 10 >= 7) {
                        return detailPaths[index % detailPaths.length];
                    }
                    return listPath;
                });
            }

            proxy.setAvailable(false);
            await sleep(150);
            await runBurst("redis-outage", concurrency, 1, (index) =>
                index % 2 === 0 ? listPath : detailPaths[index % detailPaths.length]
            );
            proxy.setAvailable(true);
            const recoveryDeadline = Date.now() + 15_000;
            while (
                !redisConfig.isRedisReady()
                && Date.now() < recoveryDeadline
            ) {
                await sleep(50);
            }
            if (!redisConfig.isRedisReady()) {
                throw new Error("Cache Redis did not recover after the outage benchmark.");
            }
        }

        const finalRedisInfo = {
            memory: await redisControl.info("memory"),
            stats: await redisControl.info("stats"),
            cpu: await redisControl.info("cpu")
        };
        const report = {
            generatedAt: new Date().toISOString(),
            runId: RUN_ID,
            database: DATABASE_NAME,
            dataset: { videos: videoCount, publishedVideos: publishedCount },
            methodology: {
                scenarios: [
                    "hot-list",
                    "cold-list",
                    "expiration-spike",
                    "mixed-traffic",
                    "redis-outage"
                ],
                concurrency: CONCURRENCIES,
                rounds: ROUNDS,
                warmupRequestsPerRound: WARMUPS,
                requestsPerBurst: "equal to concurrency",
                mixedTraffic: "70% list, 20% published detail, 10% uncached search",
                redis: `${new URL(upstreamRedisUrl).protocol}//` +
                    `${new URL(upstreamRedisUrl).hostname}:` +
                    `${new URL(upstreamRedisUrl).port || 6379}`,
                databaseWrites: false,
                hardware: {
                    platform: process.platform,
                    architecture: process.arch,
                    cpuModel: os.cpus()[0]?.model || "unknown",
                    logicalCpus: os.cpus().length,
                    totalMemoryBytes: os.totalmem(),
                    freeMemoryBytesAtEnd: os.freemem()
                },
                limitations: [
                    "HTTP measurements use one API process; cross-process refresh was verified separately.",
                    "Redis outage rounds are single bursts, not a long-duration soak test.",
                    "MongoDB command counts include measured requests and exclude setup and warm-up periods."
                ]
            },
            redis: {
                before: {
                    usedMemoryBytes: parseRedisInfo(
                        baselineRedisInfo.memory,
                        "used_memory:"
                    ),
                    keyspaceHits: parseRedisInfo(
                        baselineRedisInfo.stats,
                        "keyspace_hits:"
                    ),
                    keyspaceMisses: parseRedisInfo(
                        baselineRedisInfo.stats,
                        "keyspace_misses:"
                    ),
                    cpuUserSeconds: parseRedisInfo(
                        baselineRedisInfo.cpu,
                        "used_cpu_user:"
                    ),
                    cpuSystemSeconds: parseRedisInfo(
                        baselineRedisInfo.cpu,
                        "used_cpu_sys:"
                    )
                },
                after: {
                    usedMemoryBytes: parseRedisInfo(
                        finalRedisInfo.memory,
                        "used_memory:"
                    ),
                    keyspaceHits: parseRedisInfo(
                        finalRedisInfo.stats,
                        "keyspace_hits:"
                    ),
                    keyspaceMisses: parseRedisInfo(
                        finalRedisInfo.stats,
                        "keyspace_misses:"
                    ),
                    cpuUserSeconds: parseRedisInfo(
                        finalRedisInfo.cpu,
                        "used_cpu_user:"
                    ),
                    cpuSystemSeconds: parseRedisInfo(
                        finalRedisInfo.cpu,
                        "used_cpu_sys:"
                    )
                }
            },
            results
        };
        await writeFile(
            join(OUTPUT_DIRECTORY, "cache-architecture.json"),
            `${JSON.stringify(report, null, 2)}\n`,
            { flag: "wx" }
        );
        await writeFile(
            join(OUTPUT_DIRECTORY, "report.md"),
            renderReport(report),
            { flag: "wx" }
        );
        console.log(JSON.stringify({
            status: "complete",
            output: join(OUTPUT_DIRECTORY, "cache-architecture.json"),
            measurements: results.length
        }, null, 2));
    } finally {
        httpAgent?.destroy();
        if (server?.listening) {
            await new Promise((resolve) => server.close(resolve));
        }
        if (redisRuntime?.isOpen) redisRuntime.destroy();
        if (redisControlConnected) await redisControl.quit();
        if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
        await proxy.close();
    }
};

main().catch((error) => {
    console.error("Cache architecture benchmark failed:", error?.message || error);
    process.exitCode = 1;
});
