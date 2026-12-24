import "dotenv/config";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
    connectRedis,
    isRedisReady,
    redisClient
} from "../src/config/redis.js";
import {
    deleteCache,
    getCache,
    getCacheVersion,
    getOrSetCache,
    invalidateVideoCaches,
    setCache
} from "../src/services/cache.service.js";
import {
    VIDEO_LIST_CACHE_VERSION_KEY,
    videoDetailCacheKey,
    videoListCacheKey
} from "../src/utils/cacheKeys.js";

const DIAGNOSTIC_TIMEOUT_MS = 10_000;
const suffix = randomUUID();
const cacheKey = `test:cache:${suffix}`;
const videoId = suffix.replace(/-/g, "").slice(0, 24);
const detailKey = videoDetailCacheKey(videoId);
const testKeys = [];
const sleep = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

const spawnCacheWorker = (key, {
    delayMs = 0,
    value = "shared-value",
    lockTtlSeconds = 3
} = {}) => new Promise((resolve, reject) => {
    const workerScript = `
        import { connectRedis, isRedisReady, redisClient } from "./src/config/redis.js";
        import { getOrSetCache } from "./src/services/cache.service.js";
        await connectRedis();
        const deadline = Date.now() + 5000;
        while (!isRedisReady() && Date.now() < deadline) {
            await new Promise((done) => setTimeout(done, 10));
        }
        if (!isRedisReady()) throw new Error("Redis did not become ready");
        let loaded = false;
        const result = await getOrSetCache(
            process.env.CACHE_TEST_KEY,
            async () => {
                loaded = true;
                await new Promise((done) =>
                    setTimeout(done, Number(process.env.CACHE_TEST_DELAY))
                );
                return process.env.CACHE_TEST_VALUE;
            },
            10,
            {
                lockTtlSeconds: Number(process.env.CACHE_TEST_LOCK_TTL),
                lockWaitMs: 2500,
                jitterRatio: 0
            }
        );
        console.log(JSON.stringify({
            loaded,
            status: result.cacheStatus,
            value: result.value
        }));
        redisClient.destroy();
    `;
    const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", workerScript],
        {
            cwd: process.cwd(),
            env: {
                ...process.env,
                CACHE_TEST_KEY: key,
                CACHE_TEST_DELAY: String(delayMs),
                CACHE_TEST_VALUE: value,
                CACHE_TEST_LOCK_TTL: String(lockTtlSeconds)
            },
            stdio: ["ignore", "pipe", "pipe"]
        }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
        if (code !== 0) {
            reject(new Error(`Cache worker exited ${code}: ${stderr}`));
            return;
        }
        const outputLine = stdout.trim().split(/\r?\n/).at(-1);
        try {
            resolve(JSON.parse(outputLine));
        } catch (error) {
            reject(new Error(`Invalid cache worker output: ${error.message}`));
        }
    });
});

const cleanup = async () => {
    await Promise.all([
        deleteCache(cacheKey),
        deleteCache(detailKey),
        ...testKeys.map((key) => deleteCache(key))
    ]);
};

const timeout = setTimeout(() => {
    console.error(`Cache diagnostic exceeded ${DIAGNOSTIC_TIMEOUT_MS}ms`);
    if (redisClient.isOpen) {
        redisClient.destroy();
    }

    process.exit(1);
}, DIAGNOSTIC_TIMEOUT_MS);

try {
    if (process.env.REDIS_ENABLED !== "true") {
        throw new Error("Set REDIS_ENABLED=true to run the cache diagnostic");
    }

    await connectRedis();
    assert.equal(isRedisReady(), true, "Redis client did not become ready");

    const value = { title: "Cache test video", views: 3 };
    assert.equal(await setCache(cacheKey, value), true);
    assert.deepEqual(await getCache(cacheKey), value);

    const filters = { page: 1, limit: 10 };
    assert.equal(
        videoListCacheKey(filters, 1),
        videoListCacheKey(filters, 1)
    );
    assert.notEqual(
        videoListCacheKey(filters, 1),
        videoListCacheKey({ ...filters, page: 2 }, 1)
    );
    assert.notEqual(
        videoListCacheKey(filters, 1),
        videoListCacheKey(filters, 2)
    );

    const initialVersion = await getCacheVersion(VIDEO_LIST_CACHE_VERSION_KEY);
    assert.equal(await setCache(detailKey, value, 30), true);
    await invalidateVideoCaches(videoId);
    assert.equal(await getCache(detailKey), null);
    assert.equal(
        await getCacheVersion(VIDEO_LIST_CACHE_VERSION_KEY),
        initialVersion + 1
    );

    assert.equal(await deleteCache(cacheKey), true);
    assert.equal(await getCache(cacheKey), null);

    const jitterKey = `test:cache:jitter:${suffix}`;
    testKeys.push(jitterKey);
    assert.equal(await setCache(jitterKey, value, 10), true);
    const jitterTtl = await redisClient.ttl(jitterKey);
    assert.ok(jitterTtl >= 9 && jitterTtl <= 11, `Unexpected jitter TTL: ${jitterTtl}`);

    const negativeKey = `test:cache:negative:${suffix}`;
    testKeys.push(negativeKey);
    let negativeLoads = 0;
    const negativeLoader = async () => {
        negativeLoads += 1;
        return null;
    };
    const negativeMiss = await getOrSetCache(negativeKey, negativeLoader, 5, {
        cacheNullSeconds: 1,
        jitterRatio: 0
    });
    const negativeHit = await getOrSetCache(negativeKey, negativeLoader, 5, {
        cacheNullSeconds: 1,
        jitterRatio: 0
    });
    assert.equal(negativeMiss.cacheStatus, "MISS");
    assert.equal(negativeHit.cacheStatus, "NEGATIVE_HIT");
    assert.equal(negativeLoads, 1);
    await sleep(1_050);
    const afterNegativeExpiry = await getOrSetCache(
        negativeKey,
        async () => "now-present",
        5,
        { cacheNullSeconds: 1, jitterRatio: 0 }
    );
    assert.equal(afterNegativeExpiry.value, "now-present");

    const staleKey = `test:cache:stale:${suffix}`;
    testKeys.push(staleKey);
    const firstValue = await getOrSetCache(
        staleKey,
        async () => "version-one",
        1,
        { staleWhileRevalidateSeconds: 2, jitterRatio: 0 }
    );
    assert.equal(firstValue.value, "version-one");
    await sleep(1_050);
    const staleValue = await getOrSetCache(
        staleKey,
        async () => "version-two",
        1,
        { staleWhileRevalidateSeconds: 2, jitterRatio: 0 }
    );
    assert.equal(staleValue.cacheStatus, "STALE");
    assert.equal(staleValue.value, "version-one");
    const refreshDeadline = Date.now() + 2_000;
    let refreshedValue;
    while (Date.now() < refreshDeadline) {
        refreshedValue = await getCache(staleKey);
        if (refreshedValue === "version-two") break;
        await sleep(25);
    }
    assert.equal(refreshedValue, "version-two");

    const distributedKey = `test:cache:distributed:${suffix}`;
    const fencedKey = `test:cache:fenced:${suffix}`;
    testKeys.push(distributedKey, fencedKey);
    const distributed = await Promise.all(
        Array.from({ length: 4 }, () =>
            spawnCacheWorker(distributedKey, { delayMs: 300 })
        )
    );
    assert.equal(
        distributed.filter((result) => result.loaded).length,
        1,
        "Distributed cache refresh should run the loader once"
    );
    assert.ok(distributed.every((result) => result.value === "shared-value"));

    const staleOwner = spawnCacheWorker(fencedKey, {
        delayMs: 1_600,
        value: "stale-owner",
        lockTtlSeconds: 1
    });
    await sleep(1_100);
    const newOwner = await spawnCacheWorker(fencedKey, {
        value: "new-owner",
        lockTtlSeconds: 1
    });
    const staleOwnerResult = await staleOwner;
    assert.equal(newOwner.value, "new-owner");
    assert.equal(staleOwnerResult.value, "stale-owner");
    assert.equal(await getCache(fencedKey), "new-owner");

    console.log(
        "Cache service checks passed: TTL jitter, bounded negative caching, " +
        "stale refresh, cross-process coalescing, and expired-lock fencing"
    );
} catch (error) {
    console.error("Cache diagnostic failed:", error?.message || error);
    process.exitCode = 1;
} finally {
    clearTimeout(timeout);
    await cleanup();
    if (redisClient.isOpen) {
        redisClient.destroy();
    }
}
