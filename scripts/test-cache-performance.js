import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.REDIS_ENABLED = "true";
process.env.MONGODB_DB_NAME =
    process.env.MONGODB_DB_NAME || "mediaengine_stage22_cache_test";

const main = async () => {
    const { connectRedis, redisClient } =
        await import("../src/config/redis.js");
    const {
        deleteCache,
        getOrSetCache,
        setCache,
        getCache
    } = await import("../src/services/cache.service.js");

    await connectRedis();
    const key = `mediaengine:stage22:test:${randomUUID()}`;
    let loaderCalls = 0;

    const results = await Promise.all(
        Array.from({ length: 25 }, () =>
            getOrSetCache(
                key,
                async () => {
                    loaderCalls += 1;
                    await new Promise((resolve) => setTimeout(resolve, 100));
                    return { value: "cached result", loadedBy: loaderCalls };
                },
                30,
                { lockTtlSeconds: 5 }
            )
        )
    );

    assert.equal(loaderCalls, 1);
    assert.ok(results.every(({ cacheStatus }) =>
        ["MISS", "COALESCED", "HIT_AFTER_WAIT"].includes(cacheStatus)
    ));
    const cached = await getCache(key);
    assert.deepEqual(cached, { value: "cached result", loadedBy: 1 });

    assert.equal(await setCache(`${key}:bounded`, { ok: true }, 5), true);
    assert.deepEqual(await getCache(`${key}:bounded`), { ok: true });
    assert.equal(await deleteCache(`${key}:bounded`), true);
    assert.equal(await getCache(`${key}:bounded`), null);

    await deleteCache(key);
    redisClient.destroy();

    console.log("PASS - 25 concurrent cache misses coalesce to one loader call");
    console.log("PASS - bounded cache get/set/delete operations are reversible");
};

try {
    await main();
} catch (error) {
    console.error(`Cache performance test failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    try {
        const { redisClient } = await import("../src/config/redis.js");
        if (redisClient.isOpen) redisClient.destroy();
    } catch {
        // The redis module may not have loaded because setup failed.
    }
}
