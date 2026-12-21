import {
    redisClient,
    isRedisReady,
    commandTimeout
} from "../config/redis.js";
import {
    VIDEO_LIST_CACHE_VERSION_KEY,
    videoDetailCacheKey
} from "../utils/cacheKeys.js";
import { childLogger } from "../utils/logger.js";
import { recordCacheOperation } from "../utils/metrics.js";

const cacheLogger = childLogger({ component: "cache" });

const boundedRedisCommand = async (operation) => {
    let timeout;
    try {
        return await Promise.race([
            operation(),
            new Promise((_, reject) => {
                timeout = setTimeout(
                    () => reject(new Error("Redis command timed out")),
                    commandTimeout
                );
            })
        ]);
    } finally {
        clearTimeout(timeout);
    }
};

const getCache = async (key) => {
    if (!isRedisReady()) {
        recordCacheOperation("bypass");
        return null;
    }

    try {
        const data = await boundedRedisCommand(() => redisClient.get(key));

        if (data === null) {
            recordCacheOperation("miss");
            return null;
        }
        recordCacheOperation("hit");
        return JSON.parse(data);
    } catch (error) {
        recordCacheOperation("bypass");
        cacheLogger.warn({
            errorCode: error?.code,
            event: "cache_read_failed"
        }, "Cache read failed");
        return null;
    }
};

const setCache = async (key, value, ttlSeconds = 30) => {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
        throw new RangeError("Cache TTL must be a positive integer");
    }
    if (!isRedisReady()) return false;

    try {
        const data = JSON.stringify(value);
        if (data === undefined) {
            throw new TypeError("Cache value must be JSON serializable");
        }

        await boundedRedisCommand(
            () => redisClient.set(key, data, { EX: ttlSeconds })
        );
        return true;
    } catch (error) {
        cacheLogger.warn({
            errorCode: error?.code,
            event: "cache_write_failed"
        }, "Cache write failed");
        return false;
    }
};

const deleteCache = async (key) => {
    if (!isRedisReady()) return false;

    try {
        await boundedRedisCommand(() => redisClient.del(key));
        return true;
    } catch (error) {
        cacheLogger.warn({
            errorCode: error?.code,
            event: "cache_invalidation_failed"
        }, "Cache invalidation failed");
        return false;
    }
};

const getCacheVersion = async (key) => {
    if (!isRedisReady()) return null;

    try {
        const data = await boundedRedisCommand(() => redisClient.get(key));
        if (data === null) return 0;

        const version = JSON.parse(data);
        if (!Number.isSafeInteger(version) || version < 0) {
            console.warn("Invalid cache version; bypassing cache");
            return null;
        }

        return version;
    } catch (error) {
        cacheLogger.warn({
            errorCode: error?.code,
            event: "cache_version_read_failed"
        }, "Cache version read failed");
        return null;
    }
};

const incrementCacheVersion = async (key) => {
    if (!isRedisReady()) return null;

    try {
        return await boundedRedisCommand(() => redisClient.incr(key));
    } catch (error) {
        cacheLogger.warn({
            errorCode: error?.code,
            event: "cache_version_invalidation_failed"
        }, "Cache version invalidation failed");
        return null;
    }
};

const invalidateVideoCaches = async (videoId) => {
    await Promise.all([
        deleteCache(videoDetailCacheKey(videoId)),
        incrementCacheVersion(VIDEO_LIST_CACHE_VERSION_KEY)
    ]);
};

const localStampedeLocks = new Map();

const getOrSetCache = async (
    key,
    loader,
    ttlSeconds = 30,
    { lockTtlSeconds = 5 } = {}
) => {
    const cached = await getCache(key);
    if (cached !== null) {
        return { value: cached, cacheStatus: "HIT" };
    }
    if (typeof loader !== "function") {
        throw new TypeError("Cache loader must be a function");
    }

    const existingLocalLoad = localStampedeLocks.get(key);
    if (existingLocalLoad) {
        return {
            value: await existingLocalLoad,
            cacheStatus: "COALESCED"
        };
    }

    let resolveLocalLoad;
    let rejectLocalLoad;
    const localLoadPromise = new Promise((resolve, reject) => {
        resolveLocalLoad = resolve;
        rejectLocalLoad = reject;
    });
    localStampedeLocks.set(key, localLoadPromise);

    let redisLockAcquired = false;
    if (isRedisReady()) {
        try {
            redisLockAcquired = await boundedRedisCommand(
                () => redisClient.set(
                    `${key}:lock`,
                    "1",
                    { EX: lockTtlSeconds, NX: true }
                )
            ) === "OK";
        } catch (error) {
            console.error("Cache stampede lock failed:", error.message);
        }
    }

    if (!redisLockAcquired && isRedisReady()) {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            const repeatedCache = await getCache(key);
            if (repeatedCache !== null) {
                resolveLocalLoad(repeatedCache);
                localStampedeLocks.delete(key);
                return {
                    value: repeatedCache,
                    cacheStatus: "HIT_AFTER_WAIT"
                };
            }
        }
    }

    let loadPromise;
    try {
        loadPromise = (async () => {
            const value = await loader();
            await setCache(key, value, ttlSeconds);
            resolveLocalLoad(value);
            return value;
        })();
        return {
            value: await loadPromise,
            cacheStatus: "MISS"
        };
    } catch (error) {
        rejectLocalLoad(error);
        throw error;
    } finally {
        localStampedeLocks.delete(key);
        if (redisLockAcquired) {
            await deleteCache(`${key}:lock`);
        }
    }
};

export {
    getCache,
    setCache,
    deleteCache,
    getCacheVersion,
    incrementCacheVersion,
    invalidateVideoCaches,
    getOrSetCache
};