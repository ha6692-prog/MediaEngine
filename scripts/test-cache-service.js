import "dotenv/config";

import assert from "node:assert/strict";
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
const cleanup = async () => {
    await Promise.all([
        deleteCache(cacheKey),
        deleteCache(detailKey)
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
    console.log("Cache service and video cache-key checks passed");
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
