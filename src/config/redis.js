import { createClient } from "redis";

const redisEnabled = process.env.REDIS_ENABLED === "true";

const redisClient = createClient({
    url: process.env.REDIS_URL,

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
    console.error("Redis error:", error.message);
});

redisClient.on("ready", () => {
    console.log("Redis connected successfully");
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
    isRedisReady
};
