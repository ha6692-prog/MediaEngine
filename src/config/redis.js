import { createClient } from "redis";
import { VIDEO_LIST_CACHE_VERSION_KEY } from "../utils/cacheKeys.js";
import { childLogger } from "../utils/logger.js";

const redisLogger = childLogger({ component: "redis" });

const redisEnabled = process.env.REDIS_ENABLED === "true";
const cacheRedisUrl = process.env.CACHE_REDIS_URL?.trim()
    || process.env.REDIS_URL?.trim()
    || "redis://127.0.0.1:6379";
const commandTimeout = process.env.REDIS_COMMAND_TIMEOUT_MS?.trim()
    ? Number(process.env.REDIS_COMMAND_TIMEOUT_MS)
    : 1_500;
if (
    !Number.isSafeInteger(commandTimeout)
    || commandTimeout < 50
    || commandTimeout > 30_000
) {
    throw new RangeError(
        "REDIS_COMMAND_TIMEOUT_MS must be an integer from 50 to 30000"
    );
}

const redisClient = createClient({
    url: cacheRedisUrl,

    // Prevent commands from accumulating while Redis is disconnected.
    disableOfflineQueue: true,

    socket: {
        connectTimeout: 3_000,

        // Gradually increase reconnection delays, capped at three seconds.
        reconnectStrategy: (retries) => {
            return Math.min(
                100 * 2 ** Math.min(retries, 5),
                3_000
            );
        }
    }
});

let cacheGenerationReady = false;
let cacheGenerationPromise = Promise.resolve();
let reconnectPending = true;
let generationRetryTimer;

redisClient.on("error", (error) => {
    redisLogger.warn({
        event: "redis_connection_error",
        errorCode: error?.code
    }, "Redis connection error");
});

const bumpCacheGeneration = async () => {
    if (!redisClient.isReady || !reconnectPending) return;

    let timeout;
    try {
        await Promise.race([
            redisClient.incr(VIDEO_LIST_CACHE_VERSION_KEY),
            new Promise((_, reject) => {
                timeout = setTimeout(
                    () => reject(new Error("Redis cache generation bump timed out")),
                    commandTimeout
                );
            })
        ]);
        reconnectPending = false;
        cacheGenerationReady = true;
        redisLogger.info({
            event: "redis_cache_generation_advanced"
        }, "Redis cache generation advanced after connection recovery");
    } catch (error) {
        cacheGenerationReady = false;
        redisLogger.warn({
            event: "redis_cache_generation_bump_failed",
            errorCode: error?.code
        }, "Redis cache remains bypassed until generation recovery succeeds");
        if (redisClient.isReady && !generationRetryTimer) {
            generationRetryTimer = setTimeout(() => {
                generationRetryTimer = undefined;
                cacheGenerationPromise = bumpCacheGeneration();
            }, 1_000);
            generationRetryTimer.unref();
        }
    } finally {
        clearTimeout(timeout);
    }
};

redisClient.on("ready", () => {
    redisLogger.info({
        event: "redis_ready"
    }, "Redis connected successfully");
    if (reconnectPending) {
        cacheGenerationReady = false;
        cacheGenerationPromise = bumpCacheGeneration();
    } else {
        cacheGenerationReady = true;
    }
});

redisClient.on("end", () => {
    reconnectPending = true;
    cacheGenerationReady = false;
});

const connectRedis = async () => {
    if (!redisEnabled) return;
    if (!redisClient.isOpen) await redisClient.connect();
    if (reconnectPending) await cacheGenerationPromise;
};

const isRedisReady = () => {
    return redisEnabled && redisClient.isReady && cacheGenerationReady;
};

export {
    redisClient,
    connectRedis,
    isRedisReady,
    commandTimeout,
    cacheRedisUrl
};
