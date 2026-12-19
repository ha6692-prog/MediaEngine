import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
    connectRedis,
    isRedisReady,
    redisClient
} from "../src/config/redis.js";

const DIAGNOSTIC_TIMEOUT_MS = 10_000;
let timeout;

const runDiagnostic = async () => {
    if (process.env.REDIS_ENABLED !== "true") {
        throw new Error("Set REDIS_ENABLED=true to run the Redis diagnostic");
    }

    await connectRedis();
    assert.equal(isRedisReady(), true, "Redis client did not become ready");

    const key = `mediaengine:redis-diagnostic:${randomUUID()}`;
    const value = "redis-diagnostic-ok";

    assert.equal(await redisClient.ping(), "PONG", "PING did not return PONG");
    assert.equal(
        await redisClient.set(key, value, { EX: 30 }),
        "OK",
        "SET did not return OK"
    );
    assert.equal(await redisClient.get(key), value, "GET returned an unexpected value");

    const ttl = await redisClient.ttl(key);
    assert.ok(ttl > 0 && ttl <= 30, `TTL was outside its expected range: ${ttl}`);
    assert.equal(await redisClient.del(key), 1, "DEL did not remove the diagnostic key");

    console.log("Redis PING, SET, GET, TTL, and DEL checks passed");
};

timeout = setTimeout(() => {
    console.error(`Redis diagnostic exceeded ${DIAGNOSTIC_TIMEOUT_MS}ms`);
    if (redisClient.isOpen) {
        redisClient.destroy();
    }

    process.exit(1);
}, DIAGNOSTIC_TIMEOUT_MS);

try {
    await runDiagnostic();
} catch (error) {
    console.error("Redis diagnostic failed:", error?.message || error);
    process.exitCode = 1;
} finally {
    clearTimeout(timeout);
    if (redisClient.isOpen) {
        redisClient.destroy();
    }
}
