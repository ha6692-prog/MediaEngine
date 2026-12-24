import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { createClient } from "redis";
import { RedisTcpProxy } from "./helpers/redis-tcp-proxy.js";

const TEST_DATABASE_NAME = "mediaengine_stage20_cache_tests";
const EXPECTED_USER_COUNT = 100;
const EXPECTED_VIDEO_COUNT = 10_000;
const DEFAULT_FEED_FILTERS = {
    page: 1,
    limit: 10,
    sortBy: "createdAt",
    sortDirection: -1
};
const TESTS = [
    "Default listing returns MISS then HIT",
    "Cursor pages use the versioned Redis cache",
    "Non-cacheable pagination and search return BYPASS",
    "Cache keys use the isolated test database namespace",
    "Cache entries expire at their TTL",
    "Video mutation increments the cache version",
    "API remains available while Redis is unavailable",
    "Cache recovers after Redis connectivity returns",
    "Cached and uncached response data match"
];
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const results = [];

process.env.MONGODB_DB_NAME = TEST_DATABASE_NAME;

const sleep = (milliseconds) =>
    new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));

const listenOnRandomPort = async (server) => {
    await new Promise((resolvePromise, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolvePromise);
    });

    const address = server.address();
    const port = address.port;
    await new Promise((resolvePromise, reject) => {
        server.close((error) => error ? reject(error) : resolvePromise());
    });

    return port;
};

const requestJson = async (baseUrl, path, options = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
        ...options,
        signal: AbortSignal.timeout(10_000),
        headers: {
            ...(options.body ? { "content-type": "application/json" } : {}),
            ...options.headers
        }
    });
    const text = await response.text();
    let body;

    try {
        body = JSON.parse(text);
    } catch {
        body = text;
    }

    return {
        status: response.status,
        cache: response.headers.get("x-cache")?.toUpperCase() ?? null,
        body
    };
};

const startApiProcess = async (redisUrl) => {
    const portServer = net.createServer();
    const port = await listenOnRandomPort(portServer);
    const child = spawn(process.execPath, ["src/index.js"], {
        cwd: projectRoot,
        env: {
            ...process.env,
            MONGODB_DB_NAME: TEST_DATABASE_NAME,
            PORT: String(port),
            REDIS_ENABLED: "true",
            CACHE_REDIS_URL: redisUrl,
            QUEUE_REDIS_URL: redisUrl,
            REDIS_URL: redisUrl
        },
        stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    const capture = (chunk) => {
        output = `${output}${chunk.toString()}`.slice(-8_000);
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);

    const baseUrl = `http://127.0.0.1:${port}/api/v1`;
    const rootUrl = `http://127.0.0.1:${port}/`;
    const deadline = Date.now() + 20_000;

    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`Test API exited early: ${output}`);
        }

        try {
            const response = await fetch(rootUrl, {
                signal: AbortSignal.timeout(1_000)
            });
            if (response.ok) {
                return { child, baseUrl, output: () => output };
            }
        } catch {
            await sleep(200);
        }
    }

    child.kill();
    throw new Error(`Test API did not become ready: ${output}`);
};

const stopApiProcess = async (child) => {
    if (!child || child.exitCode !== null) return;

    const exited = once(child, "exit");
    child.kill();
    await Promise.race([exited, sleep(5_000)]);
};

const recordTest = async (name, test) => {
    try {
        await test();
        results.push({ name, passed: true });
    } catch (error) {
        results.push({ name, passed: false, error: error.message });
    }
};

const requireReady = (condition, message) => {
    if (!condition) {
        throw new Error(message);
    }
};

const main = async () => {
    let cacheKeys;
    let Video;
    let redisControl;
    let redisReady = false;
    let redisFailure = "Redis control connection was not initialized";
    let proxy;
    let api;
    let apiStartupError;
    let cacheVersionAtStart;
    let expectedDefaultListKey;
    let expectedCursorListKey;
    let cachedBaseline;
    let uncachedDuringOutage;
    let cachedAfterRecovery;
    let ttlTestKey;
    let mutationSnapshot;
    let startupCacheGeneration = 0;
    let benchmarkDatabaseConnected = false;
    let fixtureUserIds = [];
    let fixtureVideoIds = [];

    try {
        if (!process.env.MONGODB_URI?.trim()) {
            throw new Error("MONGODB_URI must be configured");
        }

        const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";
        const parsedRedisUrl = new URL(redisUrl);
        if (!["redis:", "rediss:"].includes(parsedRedisUrl.protocol)) {
            throw new Error("REDIS_URL must use redis:// or rediss://");
        }

        cacheKeys = await import("../src/utils/cacheKeys.js");
        ({ Video } = await import("../src/models/video.model.js"));

        await mongoose.connect(process.env.MONGODB_URI, {
            dbName: TEST_DATABASE_NAME
        });
        if (mongoose.connection.name !== TEST_DATABASE_NAME) {
            throw new Error(
                `Refusing to test unexpected database "${mongoose.connection.name}"`
            );
        }
        benchmarkDatabaseConnected = true;

        const database = mongoose.connection.db;
        const usersCollection = database.collection("users");
        const videosCollection = database.collection("videos");
        const [userCount, videoCount] = await Promise.all([
            usersCollection.countDocuments(),
            videosCollection.countDocuments()
        ]);
        if (userCount !== 0 || videoCount !== 0) {
            throw new Error(
                `Refusing to reuse non-empty test database ` +
                `(users: ${userCount}, videos: ${videoCount})`
            );
        }

        const now = new Date();
        const users = Array.from({ length: EXPECTED_USER_COUNT }, (_, index) => ({
            _id: new mongoose.Types.ObjectId(),
            username: `cache_test_user_${index}`,
            fullName: `Cache Test User ${index}`,
            avatar: `https://example.test/cache-test/avatar-${index}.jpg`,
            createdAt: now,
            updatedAt: now
        }));
        fixtureUserIds = users.map(({ _id }) => _id);
        await usersCollection.insertMany(users, { ordered: true });

        const owners = fixtureUserIds;
        const batchSize = 1_000;
        for (let offset = 0; offset < EXPECTED_VIDEO_COUNT; offset += batchSize) {
            const batch = Array.from(
                {
                    length: Math.min(
                        batchSize,
                        EXPECTED_VIDEO_COUNT - offset
                    )
                },
                (_, index) => {
                    const number = offset + index;
                    const _id = new mongoose.Types.ObjectId();
                    fixtureVideoIds.push(_id);
                    return {
                        _id,
                        videoFile: `https://example.test/cache-test/video-${number}.mp4`,
                        thumbnail: `https://example.test/cache-test/thumb-${number}.jpg`,
                        title: `Benchmark cache fixture ${number}`,
                        description: "Isolated cache integration fixture",
                        duration: 30,
                        views: number,
                        isPublished: true,
                        owner: owners[number % owners.length],
                        createdAt: new Date(now.getTime() - number),
                        updatedAt: now
                    };
                }
            );
            await videosCollection.insertMany(batch, { ordered: true });
        }

        const [createdUserCount, createdVideoCount] = await Promise.all([
            usersCollection.countDocuments(),
            videosCollection.countDocuments()
        ]);
        if (
            createdUserCount !== EXPECTED_USER_COUNT
            || createdVideoCount !== EXPECTED_VIDEO_COUNT
        ) {
            throw new Error("Could not provision isolated cache fixtures");
        }

        proxy = new RedisTcpProxy(redisUrl);
        await proxy.start();

        redisControl = createClient({
            url: redisUrl,
            disableOfflineQueue: true,
            socket: {
                connectTimeout: 2_000,
                reconnectStrategy: () => false
            }
        });
        redisControl.on("error", (error) => {
            redisFailure = error.message;
        });

        try {
            await redisControl.connect();
            assert.equal(await redisControl.ping(), "PONG");
            redisReady = true;
        } catch (error) {
            redisFailure = error.message;
            if (redisControl.isOpen) {
                redisControl.destroy();
            }
        }

        if (redisReady) {
            startupCacheGeneration = await redisControl.incr(
                cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY
            );
        }

        try {
            api = await startApiProcess(proxy.url);
            if (redisReady && api) {
                const deadline = Date.now() + 10_000;
                let currentGeneration = startupCacheGeneration;
                while (
                    currentGeneration <= startupCacheGeneration
                    && Date.now() < deadline
                ) {
                    await new Promise((resolve) => setTimeout(resolve, 25));
                    currentGeneration = Number(
                        await redisControl.get(
                            cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY
                        )
                    );
                }
                if (currentGeneration <= startupCacheGeneration) {
                    throw new Error(
                        "API cache Redis connection did not complete startup"
                    );
                }
                cacheVersionAtStart = Number(
                    await redisControl.get(
                        cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY
                    )
                );
                expectedDefaultListKey = cacheKeys.videoListCacheKey(
                    DEFAULT_FEED_FILTERS,
                    cacheVersionAtStart
                );
            }
        } catch (error) {
            apiStartupError = error.message;
        }
    } catch (error) {
        apiStartupError = error.message;
    }

    const hasApi = Boolean(api?.baseUrl);
    const requireApi = () =>
        requireReady(hasApi, apiStartupError || "Test API is unavailable");
    const requireRedis = () =>
        requireReady(
            redisReady,
            `Redis is unavailable: ${redisFailure}`
        );

    await recordTest(TESTS[0], async () => {
        requireApi();
        requireRedis();
        const first = await requestJson(api.baseUrl, "/videos?page=1&limit=10");
        assert.equal(first.status, 200);
        assert.equal(first.cache, "MISS");
        const second = await requestJson(api.baseUrl, "/videos?page=1&limit=10");
        assert.equal(second.status, 200);
        assert.equal(second.cache, "HIT");
        assert.deepEqual(first.body.data, second.body.data);
        cachedBaseline = second;
    });

    await recordTest(TESTS[1], async () => {
        requireApi();
        requireRedis();
        const { createCursorScope } =
            await import("../src/utils/cursorPagination.js");
        const scope = createCursorScope({
            resource: "public-videos",
            filter: {
                isPublished: true,
                query: null,
                owner: null
            },
            sort: { createdAt: -1, _id: -1 }
        });
        const path = "/videos?pagination=cursor&limit=10";
        const first = await requestJson(api.baseUrl, path);
        assert.equal(first.status, 200);
        assert.equal(first.cache, "MISS");
        assert.ok(first.body.data.pagination.nextCursor);
        const second = await requestJson(api.baseUrl, path);
        assert.equal(second.status, 200);
        assert.equal(second.cache, "HIT");
        assert.deepEqual(first.body.data, second.body.data);

        const version = Number(
            await redisControl.get(cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY)
        );
        expectedCursorListKey = cacheKeys.videoListCacheKey({
            mode: "cursor",
            limit: 10,
            cursor: null,
            scope
        }, version);
        const serialized = await redisControl.get(expectedCursorListKey);
        assert.ok(serialized, "Cursor page was not stored under its versioned key");
        const parsed = JSON.parse(serialized);
        assert.deepEqual(parsed.value, first.body.data);
    });

    await recordTest(TESTS[2], async () => {
        requireApi();
        const pageTwo = await requestJson(api.baseUrl, "/videos?page=2&limit=10");
        const search = await requestJson(
            api.baseUrl,
            `/videos?page=1&limit=10&query=${encodeURIComponent("benchmark")}`
        );
        assert.equal(pageTwo.status, 200);
        assert.equal(pageTwo.cache, "BYPASS");
        assert.equal(search.status, 200);
        assert.equal(search.cache, "BYPASS");
    });

    await recordTest(TESTS[3], async () => {
        requireRedis();
        const expectedNamespace = `mediaengine:${TEST_DATABASE_NAME}`;
        assert.equal(
            cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY,
            `${expectedNamespace}:videos:list:version`
        );
        assert.ok(
            expectedDefaultListKey.startsWith(
                `${expectedNamespace}:videos:list:v${cacheVersionAtStart}:`
            )
        );
        assert.equal(
            cacheKeys.videoDetailCacheKey("ABCDEF"),
            `${expectedNamespace}:videos:detail:abcdef`
        );
        assert.ok(cachedBaseline, "The default listing was not cached");
        const stored = await redisControl.get(expectedDefaultListKey);
        assert.ok(stored, "Default listing was not stored under its namespaced key");
        const parsed = JSON.parse(stored);
        const storedValue = parsed.__mediaengineCacheEnvelope === 1
            ? parsed.value
            : parsed;
        assert.deepEqual(storedValue, cachedBaseline.body.data);
    });

    await recordTest(TESTS[4], async () => {
        requireRedis();
        ttlTestKey = cacheKeys.videoListCacheKey(
            { integrationTtlTest: randomUUID() },
            cacheVersionAtStart
        );
        await redisControl.set(ttlTestKey, JSON.stringify({ ttl: "test" }), {
            EX: 1
        });
        await sleep(1_200);
        assert.equal(await redisControl.get(ttlTestKey), null);
    });

    await recordTest(TESTS[5], async () => {
        requireApi();
        requireRedis();
        assert.ok(cachedBaseline?.body?.data?.videos?.length);
        const videoFromList = cachedBaseline.body.data.videos[0];
        const original = await Video.findById(videoFromList._id)
            .select("title updatedAt owner")
            .lean();
        assert.ok(original, "Benchmark video was not found");
        assert.ok(process.env.ACCESS_TOKEN_SECRET, "ACCESS_TOKEN_SECRET is required");

        const token = jwt.sign(
            { _id: original.owner.toString() },
            process.env.ACCESS_TOKEN_SECRET,
            { expiresIn: "5m" }
        );
        const beforeVersion = Number(
            await redisControl.get(cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY)
        );
        const marker = ` [cache-test-${randomUUID().slice(0, 8)}]`;
        mutationSnapshot = {
            id: original._id,
            title: original.title,
            updatedAt: original.updatedAt,
            token
        };

        try {
            const update = await requestJson(
                api.baseUrl,
                `/videos/${original._id}`,
                {
                    method: "PATCH",
                    headers: { authorization: `Bearer ${token}` },
                    body: JSON.stringify({ title: `${original.title}${marker}` })
                }
            );
            assert.equal(update.status, 200, JSON.stringify(update.body));

            const afterVersion = Number(
                await redisControl.get(cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY)
            );
            assert.equal(afterVersion, beforeVersion + 1);

            const refreshed = await requestJson(
                api.baseUrl,
                "/videos?page=1&limit=10"
            );
            assert.equal(refreshed.status, 200);
            assert.equal(refreshed.cache, "MISS");
            assert.ok(
                refreshed.body.data.videos.some(
                    (video) => video._id === String(original._id)
                        && video.title === `${original.title}${marker}`
                )
            );
        } finally {
            await restoreMutation();
        }
    });

    await recordTest(TESTS[6], async () => {
        requireApi();
        requireReady(proxy, "Redis outage proxy is unavailable");
        proxy.setAvailable(false);
        await sleep(500);

        let response;
        for (let attempt = 0; attempt < 5; attempt += 1) {
            response = await requestJson(api.baseUrl, "/videos?page=1&limit=10");
            if (response.status === 200 && response.cache === "BYPASS") break;
            await sleep(250);
        }

        assert.equal(response.status, 200);
        assert.equal(response.cache, "BYPASS");
        uncachedDuringOutage = response;
    });

    await recordTest(TESTS[7], async () => {
        requireApi();
        requireRedis();
        requireReady(proxy, "Redis recovery proxy is unavailable");
        proxy.setAvailable(true);
        await redisControl.incr(cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY);

        const deadline = Date.now() + 20_000;
        let firstRecoveredRequest;
        while (Date.now() < deadline) {
            const response = await requestJson(
                api.baseUrl,
                "/videos?page=1&limit=10"
            );
            if (response.status === 200 && response.cache === "MISS") {
                firstRecoveredRequest = response;
                break;
            }
            await sleep(250);
        }

        assert.ok(
            firstRecoveredRequest,
            "API did not resume writing cache entries after Redis returned"
        );
        const hit = await requestJson(api.baseUrl, "/videos?page=1&limit=10");
        assert.equal(hit.status, 200);
        assert.equal(hit.cache, "HIT");
        cachedAfterRecovery = hit;
    });

    await recordTest(TESTS[8], async () => {
        assert.ok(uncachedDuringOutage, "No uncached response was captured");
        assert.ok(cachedAfterRecovery, "No recovered cached response was captured");
        assert.deepEqual(
            uncachedDuringOutage.body.data,
            cachedAfterRecovery.body.data
        );
    });

    async function restoreMutation() {
        if (!mutationSnapshot || !benchmarkDatabaseConnected) return;

        const snapshot = mutationSnapshot;
        let apiRestoreError;

        if (api?.baseUrl) {
            try {
                const response = await requestJson(
                    api.baseUrl,
                    `/videos/${snapshot.id}`,
                    {
                        method: "PATCH",
                        headers: { authorization: `Bearer ${snapshot.token}` },
                        body: JSON.stringify({ title: snapshot.title })
                    }
                );
                if (response.status !== 200) {
                    apiRestoreError = `API restore returned HTTP ${response.status}`;
                }
            } catch (error) {
                apiRestoreError = error.message;
            }
        }

        const restored = await Video.collection.updateOne(
            { _id: snapshot.id },
            {
                $set: {
                    title: snapshot.title,
                    updatedAt: snapshot.updatedAt
                }
            }
        );
        if (restored.matchedCount !== 1) {
            throw new Error("Could not restore the benchmark video after mutation test");
        }
        mutationSnapshot = null;

        if (redisReady && redisControl.isReady) {
            await redisControl.incr(cacheKeys.VIDEO_LIST_CACHE_VERSION_KEY);
        }

        if (apiRestoreError) {
            console.warn(`Test video was restored directly: ${apiRestoreError}`);
        }
    }

    for (const result of results) {
        console.log(
            `${result.passed ? "PASS" : "FAIL"} - ${result.name}` +
            (result.error ? `: ${result.error}` : "")
        );
    }
    const passedCount = results.filter(({ passed }) => passed).length;
    console.log(`Cache integration tests: ${passedCount}/${results.length} passed`);
    if (passedCount !== TESTS.length) {
        process.exitCode = 1;
    }

    if (ttlTestKey && redisControl?.isReady) {
        await redisControl.del(ttlTestKey);
    }
    if (mutationSnapshot) {
        try {
            await restoreMutation();
        } catch (error) {
            console.error("Benchmark data restoration failed:", error.message);
            process.exitCode = 1;
        }
    }
    await stopApiProcess(api?.child);
    if (proxy) await proxy.close();
    if (redisControl?.isOpen) redisControl.destroy();
    if (mongoose.connection.readyState !== 0) {
        if (benchmarkDatabaseConnected) {
            try {
                await Promise.all([
                    mongoose.connection.db.collection("videos").deleteMany({
                        _id: { $in: fixtureVideoIds }
                    }),
                    mongoose.connection.db.collection("users").deleteMany({
                        _id: { $in: fixtureUserIds }
                    })
                ]);
            } catch (error) {
                console.error("Could not clean isolated cache fixtures:", error.message);
                process.exitCode = 1;
            }
        }
        await mongoose.disconnect();
    }
};

await main();
