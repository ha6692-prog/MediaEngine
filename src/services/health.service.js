import mongoose from "mongoose";

import {
    isRedisReady,
    redisClient
} from "../config/redis.js";
import { QUEUE_ENABLED } from "../config/queue.config.js";

export const getLiveness = () => ({
    status: "alive",
    timestamp: new Date().toISOString()
});

export const getReadiness = async () => {
    const checks = {};

    checks.mongodb = mongoose.connection.readyState === 1
        ? "ready"
        : "not-ready";

    if (process.env.REDIS_ENABLED === "true") {
        try {
            checks.redis = isRedisReady()
                && await redisClient.ping() === "PONG"
                ? "ready"
                : "degraded";
        } catch {
            checks.redis = "degraded";
        }
    } else {
        checks.redis = "optional-disabled";
    }

    checks.queue = QUEUE_ENABLED ? "ready" : "optional-disabled";
    if (QUEUE_ENABLED) {
        try {
            const { getVideoQueue } = await import("../queues/video.queue.js");
            await getVideoQueue();
            checks.queue = "ready";
        } catch {
            checks.queue = "degraded";
        }
    }

    const essentialReady =
        checks.mongodb === "ready";
    return {
        status: essentialReady ? "ready" : "not-ready",
        timestamp: new Date().toISOString(),
        checks,
        degraded: Object.values(checks).includes("degraded")
    };
};
