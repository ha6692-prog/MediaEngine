import { randomUUID } from "node:crypto";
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
const CACHE_ENVELOPE_MARKER = "__mediaengineCacheEnvelope";
const localRefreshes = new Map();
const releaseLockScript = [
    'if redis.call("GET", KEYS[1]) == ARGV[1] then',
    '  return redis.call("DEL", KEYS[1])',
    "end",
    "return 0"
].join("\n");
const writeOwnedEntryScript = [
    'if redis.call("GET", KEYS[1]) == ARGV[1] then',
    '  redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])',
    "  return 1",
    "end",
    "return 0"
].join("\n");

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

const validateTtl = (ttlSeconds, name = "Cache TTL") => {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 86_400) {
        throw new RangeError(`${name} must be an integer from 1 to 86400`);
    }
};

const getJitteredTtl = (ttlSeconds, jitterRatio) => {
    if (
        typeof jitterRatio !== "number"
        || !Number.isFinite(jitterRatio)
        || jitterRatio < 0
        || jitterRatio > 0.5
    ) {
        throw new RangeError("TTL jitter ratio must be between 0 and 0.5");
    }
    const spread = Math.floor(ttlSeconds * jitterRatio);
    if (spread === 0) return ttlSeconds;
    return Math.max(
        1,
        ttlSeconds - spread + Math.floor(Math.random() * (spread * 2 + 1))
    );
};

const decodeCacheValue = (serialized) => {
    const value = JSON.parse(serialized);
    if (
        value
        && typeof value === "object"
        && value[CACHE_ENVELOPE_MARKER] === 1
        && Object.hasOwn(value, "value")
        && Number.isFinite(value.freshUntil)
        && Number.isFinite(value.staleUntil)
    ) {
        return {
            found: true,
            value: value.value,
            freshUntil: value.freshUntil,
            staleUntil: value.staleUntil,
            negative: value.negative === true,
            envelope: true
        };
    }
    return {
        found: true,
        value,
        freshUntil: Number.POSITIVE_INFINITY,
        staleUntil: Number.POSITIVE_INFINITY,
        negative: false,
        envelope: false
    };
};

const readCacheEntry = async (key, { recordOperation = true } = {}) => {
    if (!isRedisReady()) {
        if (recordOperation) recordCacheOperation("bypass");
        return { found: false, unavailable: true };
    }
    try {
        const serialized = await boundedRedisCommand(
            () => redisClient.get(key)
        );
        if (serialized === null) {
            if (recordOperation) recordCacheOperation("miss");
            return { found: false };
        }
        const entry = decodeCacheValue(serialized);
        const now = Date.now();
        if (now < entry.freshUntil) {
            if (recordOperation) {
                recordCacheOperation(entry.negative ? "negative_hit" : "hit");
            }
            return { ...entry, fresh: true, stale: false };
        }
        if (now < entry.staleUntil) {
            if (recordOperation) recordCacheOperation("stale_hit");
            return { ...entry, fresh: false, stale: true };
        }
        if (recordOperation) recordCacheOperation("miss");
        return { found: false };
    } catch (error) {
        if (recordOperation) recordCacheOperation("bypass");
        cacheLogger.warn({
            errorCode: error?.code,
            event: "cache_read_failed"
        }, "Cache read failed");
        return { found: false, unavailable: true };
    }
};

const getCache = async (key) => {
    const entry = await readCacheEntry(key);
    return entry.found ? entry.value : null;
};

const setCache = async (
    key,
    value,
    ttlSeconds = 30,
    { jitterRatio = 0.1 } = {}
) => {
    validateTtl(ttlSeconds);
    const ttl = getJitteredTtl(ttlSeconds, jitterRatio);
    if (!isRedisReady()) {
        recordCacheOperation("bypass");
        return false;
    }

    try {
        const data = JSON.stringify(value);
        if (data === undefined) {
            throw new TypeError("Cache value must be JSON serializable");
        }
        await boundedRedisCommand(
            () => redisClient.set(key, data, { EX: ttl })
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
    if (!isRedisReady()) {
        recordCacheOperation("bypass");
        return false;
    }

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
    if (!isRedisReady()) {
        recordCacheOperation("bypass");
        return null;
    }

    try {
        const data = await boundedRedisCommand(() => redisClient.get(key));
        if (data === null) return 0;

        const version = JSON.parse(data);
        if (!Number.isSafeInteger(version) || version < 0) {
            cacheLogger.warn({
                event: "cache_version_invalid"
            }, "Invalid cache version; bypassing cache");
            return null;
        }
        return version;
    } catch (error) {
        recordCacheOperation("bypass");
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
    const [detailInvalidated, version] = await Promise.all([
        deleteCache(videoDetailCacheKey(videoId)),
        incrementCacheVersion(VIDEO_LIST_CACHE_VERSION_KEY)
    ]);
    return detailInvalidated && version !== null;
};

const writeOwnedEntry = async ({
    key,
    lockKey,
    lockToken,
    value,
    ttlSeconds,
    staleWhileRevalidateSeconds,
    jitterRatio,
    negative
}) => {
    if (!isRedisReady()) return false;
    const freshTtl = getJitteredTtl(ttlSeconds, jitterRatio);
    const staleTtl = negative
        ? 0
        : staleWhileRevalidateSeconds;
    const envelope = {
        [CACHE_ENVELOPE_MARKER]: 1,
        value,
        freshUntil: Date.now() + freshTtl * 1_000,
        staleUntil: Date.now() + (freshTtl + staleTtl) * 1_000,
        negative
    };
    const serialized = JSON.stringify(envelope);
    const redisTtl = freshTtl + staleTtl;
    const stored = await boundedRedisCommand(() =>
        redisClient.eval(writeOwnedEntryScript, {
            keys: [lockKey, key],
            arguments: [lockToken, serialized, String(redisTtl)]
        })
    );
    return Number(stored) === 1;
};

const releaseOwnedLock = async (lockKey, lockToken) => {
    if (!isRedisReady()) return;
    try {
        await boundedRedisCommand(() =>
            redisClient.eval(releaseLockScript, {
                keys: [lockKey],
                arguments: [lockToken]
            })
        );
    } catch (error) {
        cacheLogger.warn({
            errorCode: error?.code,
            event: "cache_refresh_lock_release_failed"
        }, "Cache refresh lock release failed");
    }
};

const validateRefreshOptions = ({
    lockTtlSeconds,
    lockWaitMs,
    staleWhileRevalidateSeconds,
    cacheNullSeconds
}) => {
    if (
        !Number.isSafeInteger(lockTtlSeconds)
        || lockTtlSeconds < 1
        || lockTtlSeconds > 60
    ) {
        throw new RangeError("Cache lock TTL must be an integer from 1 to 60");
    }
    if (
        !Number.isSafeInteger(lockWaitMs)
        || lockWaitMs < 0
        || lockWaitMs > 30_000
    ) {
        throw new RangeError("Cache lock wait must be from 0 to 30000 ms");
    }
    if (
        !Number.isSafeInteger(staleWhileRevalidateSeconds)
        || staleWhileRevalidateSeconds < 0
        || staleWhileRevalidateSeconds > 86_400
    ) {
        throw new RangeError(
            "Stale cache lifetime must be an integer from 0 to 86400"
        );
    }
    if (
        cacheNullSeconds !== undefined
        && (!Number.isSafeInteger(cacheNullSeconds)
            || cacheNullSeconds < 1
            || cacheNullSeconds > 300)
    ) {
        throw new RangeError(
            "Negative cache TTL must be an integer from 1 to 300"
        );
    }
};

const getOrSetCache = async (
    key,
    loader,
    ttlSeconds = 30,
    {
        lockTtlSeconds = 5,
        lockWaitMs = 1_000,
        staleWhileRevalidateSeconds = 0,
        cacheNullSeconds,
        jitterRatio = 0.1
    } = {}
) => {
    validateTtl(ttlSeconds);
    validateRefreshOptions({
        lockTtlSeconds,
        lockWaitMs,
        staleWhileRevalidateSeconds,
        cacheNullSeconds
    });
    getJitteredTtl(ttlSeconds, jitterRatio);
    if (typeof loader !== "function") {
        throw new TypeError("Cache loader must be a function");
    }

    const initial = await readCacheEntry(key);
    if (initial.found && initial.fresh) {
        return {
            value: initial.value,
            cacheStatus: initial.negative ? "NEGATIVE_HIT" : "HIT"
        };
    }
    if (
        initial.found
        && initial.stale
        && initial.value !== null
        && staleWhileRevalidateSeconds > 0
    ) {
        startBackgroundRefresh(key, loader, ttlSeconds, {
            lockTtlSeconds,
            lockWaitMs,
            staleWhileRevalidateSeconds,
            cacheNullSeconds,
            jitterRatio
        });
        return { value: initial.value, cacheStatus: "STALE" };
    }

    const existing = localRefreshes.get(key);
    if (existing) {
        recordCacheOperation("contention");
        return { value: await existing, cacheStatus: "COALESCED" };
    }

    return runRefresh(key, loader, ttlSeconds, {
        lockTtlSeconds,
        lockWaitMs,
        staleWhileRevalidateSeconds,
        cacheNullSeconds,
        jitterRatio
    });
};

const startBackgroundRefresh = (
    key,
    loader,
    ttlSeconds,
    options
) => {
    if (localRefreshes.has(key)) {
        recordCacheOperation("contention");
        return;
    }
    const refresh = runRefresh(key, loader, ttlSeconds, options, true);
    const promise = refresh.then(({ value }) => value);
    localRefreshes.set(key, promise);
    promise.catch((error) => {
        cacheLogger.warn({
            event: "cache_background_refresh_failed",
            errorCode: error?.code
        }, "Background cache refresh failed");
    }).finally(() => {
        if (localRefreshes.get(key) === promise) {
            localRefreshes.delete(key);
        }
    });
};

const runRefresh = async (
    key,
    loader,
    ttlSeconds,
    options,
    background = false
) => {
    const existing = localRefreshes.get(key);
    if (existing) {
        recordCacheOperation("contention");
        const value = await existing;
        return { value, cacheStatus: "COALESCED" };
    }

    const localPromise = (async () => {
        const lockKey = `${key}:refresh-lock`;
        let lockToken = null;
        if (isRedisReady()) {
            const token = randomUUID();
            try {
                const acquired = await boundedRedisCommand(() =>
                    redisClient.set(lockKey, token, {
                        EX: options.lockTtlSeconds,
                        NX: true
                    })
                );
                if (acquired === "OK") lockToken = token;
            } catch (error) {
                cacheLogger.warn({
                    errorCode: error?.code,
                    event: "cache_refresh_lock_failed"
                }, "Distributed cache refresh coordination failed");
            }

            if (!lockToken) {
                recordCacheOperation("contention");
                const deadline = Date.now() + options.lockWaitMs;
                while (Date.now() < deadline && isRedisReady()) {
                    await new Promise((resolve) =>
                        setTimeout(resolve, 20 + Math.floor(Math.random() * 31))
                    );
                    const repeated = await readCacheEntry(key, {
                        recordOperation: false
                    });
                    if (repeated.found && repeated.fresh) {
                        return {
                            value: repeated.value,
                            cacheStatus: repeated.negative
                                ? "NEGATIVE_HIT"
                                : "HIT_AFTER_WAIT"
                        };
                    }
                    if (
                        repeated.found
                        && repeated.stale
                        && repeated.value !== null
                        && options.staleWhileRevalidateSeconds > 0
                    ) {
                        return {
                            value: repeated.value,
                            cacheStatus: "STALE"
                        };
                    }

                    try {
                        const acquired = await boundedRedisCommand(() =>
                            redisClient.set(lockKey, token, {
                                EX: options.lockTtlSeconds,
                                NX: true
                            })
                        );
                        if (acquired === "OK") lockToken = token;
                    } catch (error) {
                        cacheLogger.warn({
                            errorCode: error?.code,
                            event: "cache_refresh_lock_failed"
                        }, "Distributed cache refresh coordination failed");
                        break;
                    }
                    if (lockToken) break;
                }
            }
        }

        if (!lockToken) {
            recordCacheOperation("db_fallback");
            return {
                value: await loader(),
                cacheStatus: "BYPASS"
            };
        }

        if (background) recordCacheOperation("refresh");
        try {
            const value = await loader();
            const negative = value === null && options.cacheNullSeconds !== undefined;
            const entryTtl = negative ? options.cacheNullSeconds : ttlSeconds;
            if (value !== null || negative) {
                try {
                    const stored = await writeOwnedEntry({
                        key,
                        lockKey,
                        lockToken,
                        value,
                        ttlSeconds: entryTtl,
                        staleWhileRevalidateSeconds:
                            options.staleWhileRevalidateSeconds,
                        jitterRatio: options.jitterRatio,
                        negative
                    });
                    if (!stored) {
                        recordCacheOperation("refresh_failure");
                    }
                } catch (error) {
                    recordCacheOperation("bypass");
                    cacheLogger.warn({
                        errorCode: error?.code,
                        event: "cache_refresh_write_failed"
                    }, "Cache refresh could not be stored");
                }
            }
            return { value, cacheStatus: "MISS" };
        } catch (error) {
            recordCacheOperation("refresh_failure");
            throw error;
        } finally {
            await releaseOwnedLock(lockKey, lockToken);
        }
    })();

    localRefreshes.set(key, localPromise.then(({ value }) => value));
    const sharedPromise = localRefreshes.get(key);
    sharedPromise.catch(() => {});
    try {
        return await localPromise;
    } finally {
        if (localRefreshes.get(key) === sharedPromise) {
            localRefreshes.delete(key);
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
