import {
    redisClient,
    isRedisReady
} from "../config/redis.js";
import {
    VIDEO_LIST_CACHE_VERSION_KEY,
    videoDetailCacheKey
} from "../utils/cacheKeys.js";

const getCache = async (key) => {
    if (!isRedisReady()) return null;

    try {
        const data = await redisClient.get(key);

        return data === null
            ? null
            : JSON.parse(data);
    } catch (error) {
        console.error("Cache read failed:", error.message);
        return null;
    }
};

const setCache = async (key, value, ttlSeconds) => {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
        throw new RangeError("Cache TTL must be a positive integer");
    }
    if (!isRedisReady()) return false;

    try {
        const data = JSON.stringify(value);
        if (data === undefined) {
            throw new TypeError("Cache value must be JSON serializable");
        }

        await redisClient.set(key, data, { EX: ttlSeconds });
        return true;
    } catch (error) {
        console.error("Cache write failed:", error.message);
        return false;
    }
};

const deleteCache = async (key) => {
    if (!isRedisReady()) return false;

    try {
        await redisClient.del(key);
        return true;
    } catch (error) {
        console.error("Cache invalidation failed:", error.message);
        return false;
    }
};

const getCacheVersion = async (key) => {
    const version = await getCache(key);
    if (version === null) return 0;

    if (!Number.isSafeInteger(version) || version < 0) {
        console.warn("Invalid cache version; using version zero");
        return 0;
    }

    return version;
};

const incrementCacheVersion = async (key) => {
    if (!isRedisReady()) return null;

    try {
        return await redisClient.incr(key);
    } catch (error) {
        console.error("Cache version invalidation failed:", error.message);
        return null;
    }
};

const invalidateVideoCaches = async (videoId) => {
    await Promise.all([
        deleteCache(videoDetailCacheKey(videoId)),
        incrementCacheVersion(VIDEO_LIST_CACHE_VERSION_KEY)
    ]);
};

export {
    getCache,
    setCache,
    deleteCache,
    getCacheVersion,
    incrementCacheVersion,
    invalidateVideoCaches
};