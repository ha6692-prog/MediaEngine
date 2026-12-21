import { createClient } from "redis";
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

redisClient.on("error", (error) => {
    redisLogger.warn({
        event: "redis_connection_error",
        errorCode: error?.code
    }, "Redis connection error");
});

redisClient.on("ready", () => {
    redisLogger.info({
        event: "redis_ready"
    }, "Redis connected successfully");
});

const connectRedis = async () => {
    if (!redisEnabled || redisClient.isOpen) {
        return;
    }

    await redisClient.connect();
};

const isRedisReady = () => {
    return redisEnabled && redisClient.isReady;
};

export {
    redisClient,
    connectRedis,
    isRedisReady,
    commandTimeout,
    cacheRedisUrl
};
