import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
    connectRedis,
    isRedisReady,
    redisClient
} from "../src/config/redis.js";
import {
    checkRateLimit,
    createRateLimitKey
} from "../src/services/rateLimit.service.js";
import {
    CACHE_NAMESPACE,
    VIDEO_LIST_CACHE_VERSION_KEY,
    videoListCacheKey
} from "../src/utils/cacheKeys.js";

const testId = randomUUID();
const identifiers = {
    allowed: `integration:${testId}:allowed`,
    expiration: `integration:${testId}:expiration`,
    fixedWindow: `integration:${testId}:fixed-window`,
    repair: `integration:${testId}:repair`,
    concurrent: `integration:${testId}:concurrent`,
    unavailable: `integration:${testId}:unavailable`
};
const testKeys = Object.values(identifiers).map(createRateLimitKey);
const results = [];
const sleep = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

const runTest = async (name, test) => {
    try {
        await test();
        results.push({ name, passed: true });
    } catch (error) {
        results.push({ name, passed: false, error: error.message });
    }
};

const requireRedis = () => {
    assert.equal(
        isRedisReady(),
        true,
        "Redis must be enabled and reachable for this test"
    );
};

const main = async () => {
    let redisConnectionError;

    try {
        await connectRedis();
    } catch (error) {
        redisConnectionError = error.message;
    }

    await runTest("Allows requests up to the configured limit", async () => {
        requireRedis();
        const first = await checkRateLimit(identifiers.allowed, 2, 10);
        const second = await checkRateLimit(identifiers.allowed, 2, 10);

        assert.deepEqual(
            [first.available, first.allowed, first.count, first.remaining],
            [true, true, 1, 1]
        );
        assert.deepEqual(
            [second.available, second.allowed, second.count, second.remaining],
            [true, true, 2, 0]
        );
        assert.ok(first.retryAfter > 0);
    });

    await runTest("Rejects requests over the configured limit", async () => {
        requireRedis();
        const third = await checkRateLimit(identifiers.allowed, 2, 10);

        assert.deepEqual(
            [third.available, third.allowed, third.count, third.remaining],
            [true, false, 3, 0]
        );
        assert.ok(third.retryAfter > 0);
    });

    await runTest("Expires counters and starts a fresh fixed window", async () => {
        requireRedis();
        const first = await checkRateLimit(identifiers.expiration, 5, 1);
        assert.equal(first.count, 1);
        await sleep(1_200);
        const afterExpiration = await checkRateLimit(
            identifiers.expiration,
            5,
            1
        );
        assert.equal(afterExpiration.count, 1);
    });

    await runTest("Does not extend the window on each request", async () => {
        requireRedis();
        const first = await checkRateLimit(identifiers.fixedWindow, 5, 4);
        const ttlBefore = await redisClient.pTTL(
            createRateLimitKey(identifiers.fixedWindow)
        );
        await sleep(1_000);
        const second = await checkRateLimit(identifiers.fixedWindow, 5, 4);
        const ttlAfter = await redisClient.pTTL(
            createRateLimitKey(identifiers.fixedWindow)
        );

        assert.equal(first.count, 1);
        assert.equal(second.count, 2);
        assert.ok(ttlBefore > 0);
        assert.ok(
            ttlAfter < ttlBefore - 500,
            `Expected TTL to decrease; before=${ttlBefore}, after=${ttlAfter}`
        );
    });

    await runTest("Repairs counters that have no expiration", async () => {
        requireRedis();
        const key = createRateLimitKey(identifiers.repair);
        await redisClient.set(key, "5");

        const result = await checkRateLimit(identifiers.repair, 10, 5);
        const ttl = await redisClient.pTTL(key);

        assert.equal(result.count, 6);
        assert.ok(ttl > 0 && ttl <= 5_000);
    });

    await runTest("Atomically counts concurrent requests", async () => {
        requireRedis();
        const requestCount = 40;
        const maximum = 15;
        const results = await Promise.all(
            Array.from(
                { length: requestCount },
                () => checkRateLimit(identifiers.concurrent, maximum, 10)
            )
        );
        const counts = results.map(({ count }) => count).sort((a, b) => a - b);

        assert.deepEqual(
            counts,
            Array.from({ length: requestCount }, (_, index) => index + 1)
        );
        assert.equal(results.filter(({ allowed }) => allowed).length, maximum);
        assert.equal(results.filter(({ allowed }) => !allowed).length, requestCount - maximum);
    });

    await runTest("Validates maximum requests and window duration", async () => {
        await assert.rejects(
            checkRateLimit(identifiers.unavailable, 0, 10),
            RangeError
        );
        await assert.rejects(
            checkRateLimit(identifiers.unavailable, 1, 0),
            RangeError
        );
        await assert.rejects(
            checkRateLimit(identifiers.unavailable, 1, Number.MAX_SAFE_INTEGER),
            RangeError
        );
    });

    await runTest("Uses a rate-limit namespace separate from video caches", async () => {
        const rateLimitKey = createRateLimitKey(identifiers.unavailable);
        const videoKey = videoListCacheKey({ test: testId }, 1);

        assert.ok(rateLimitKey.startsWith(`${CACHE_NAMESPACE}:rate-limit:`));
        assert.ok(videoKey.startsWith(`${CACHE_NAMESPACE}:videos:list:`));
        assert.ok(!rateLimitKey.includes(":videos:"));
        assert.ok(!VIDEO_LIST_CACHE_VERSION_KEY.includes(":rate-limit:"));
    });

    await runTest("Returns an unavailable result when Redis is disconnected", async () => {
        requireRedis();
        await redisClient.disconnect();
        try {
            assert.equal(isRedisReady(), false);

            const result = await checkRateLimit(identifiers.unavailable, 3, 10);
            assert.deepEqual(result, {
                available: false,
                allowed: null,
                count: null,
                remaining: null,
                retryAfter: null
            });
        } finally {
            await connectRedis();
        }
        assert.equal(isRedisReady(), true);
    });

    if (redisClient.isReady) {
        try {
            await redisClient.del(testKeys);
        } catch (error) {
            console.error("Rate-limit test-key cleanup failed:", error.message);
            process.exitCode = 1;
        }
    }

    if (redisClient.isOpen) {
        try {
            await redisClient.close();
        } catch (error) {
            console.error("Could not close Redis client:", error.message);
            redisClient.destroy();
            process.exitCode = 1;
        }
    }

    for (const result of results) {
        console.log(
            `${result.passed ? "PASS" : "FAIL"} - ${result.name}` +
            (result.error ? `: ${result.error}` : "")
        );
    }
    if (redisConnectionError) {
        console.error(`Initial Redis connection failed: ${redisConnectionError}`);
    }

    const passedCount = results.filter(({ passed }) => passed).length;
    console.log(`Rate-limit service tests: ${passedCount}/${results.length} passed`);
    if (passedCount !== results.length) {
        process.exitCode = 1;
    }
};

await main();
