import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import express from "express";

import {
    connectRedis,
    isRedisReady,
    redisClient
} from "../src/config/redis.js";
import {
    createRateLimiter,
    createRateLimitIdentifier,
    normalizeRateLimitIp
} from "../src/middlewares/rateLimit.middleware.js";
import { errorMiddleware } from "../src/middlewares/error.middleware.js";
import {
    createRateLimitKey
} from "../src/services/rateLimit.service.js";

const runId = randomUUID();
const defaultIp = "198.51.100.40";
const policies = {
    limited: {
        name: `http-${runId}-limited`,
        maxRequests: 2,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "closed"
    },
    expires: {
        name: `http-${runId}-expires`,
        maxRequests: 1,
        windowSeconds: 1,
        keyBy: "ip",
        failMode: "closed"
    },
    policyA: {
        name: `http-${runId}-policy-a`,
        maxRequests: 1,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "closed"
    },
    policyB: {
        name: `http-${runId}-policy-b`,
        maxRequests: 1,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "closed"
    },
    ipIsolation: {
        name: `http-${runId}-ip-isolation`,
        maxRequests: 1,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "closed"
    },
    userIsolation: {
        name: `http-${runId}-user-isolation`,
        maxRequests: 1,
        windowSeconds: 10,
        keyBy: "user",
        failMode: "closed"
    },
    ipv6: {
        name: `http-${runId}-ipv6`,
        maxRequests: 1,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "closed"
    },
    concurrent: {
        name: `http-${runId}-concurrent`,
        maxRequests: 6,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "closed"
    },
    failOpen: {
        name: `http-${runId}-fail-open`,
        maxRequests: 1,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "open"
    },
    failClosed: {
        name: `http-${runId}-fail-closed`,
        maxRequests: 1,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "closed"
    },
    bypass: {
        name: `http-${runId}-bypass`,
        maxRequests: 1,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "closed"
    },
    production: {
        name: `http-${runId}-production`,
        maxRequests: 1,
        windowSeconds: 10,
        keyBy: "ip",
        failMode: "closed"
    }
};
const testKeys = new Set();
const results = [];
const sleep = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

const app = express();
app.use((req, _res, next) => {
    const simulatedIp = req.get("x-test-client-ip");
    if (simulatedIp) {
        Object.defineProperty(req, "ip", {
            configurable: true,
            value: simulatedIp
        });
    }

    const simulatedUser = req.get("x-test-user");
    if (simulatedUser) {
        req.user = { _id: simulatedUser };
    }
    next();
});

for (const [path, policy] of Object.entries({
    "/limited": policies.limited,
    "/expires": policies.expires,
    "/policy-a": policies.policyA,
    "/policy-b": policies.policyB,
    "/ip-isolation": policies.ipIsolation,
    "/user-isolation": policies.userIsolation,
    "/ipv6": policies.ipv6,
    "/concurrent": policies.concurrent,
    "/fail-open": policies.failOpen,
    "/fail-closed": policies.failClosed,
    "/bypass": policies.bypass,
    "/production": policies.production
})) {
    app.get(path, createRateLimiter(policy), (_req, res) => {
        res.status(200).json({ success: true });
    });
}
app.use(errorMiddleware);

const recordTest = async (name, test) => {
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

let baseUrl;
const request = async (
    path,
    policy,
    { ip = defaultIp, user } = {}
) => {
    const identity = policy.keyBy === "user" ? user : ip;
    if (identity) {
        const identifier = createRateLimitIdentifier(
            policy.name,
            policy.keyBy,
            identity
        );
        testKeys.add(createRateLimitKey(identifier));
    }

    const headers = {};
    if (ip) {
        headers["x-test-client-ip"] = ip;
    }
    if (user) {
        headers["x-test-user"] = user;
    }

    const response = await fetch(`${baseUrl}${path}`, {
        headers,
        signal: AbortSignal.timeout(5_000)
    });
    return {
        status: response.status,
        headers: response.headers,
        body: await response.json()
    };
};

const main = async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousRateLimitEnabled = process.env.RATE_LIMIT_ENABLED;
    let server;
    let redisConnectionError;

    process.env.NODE_ENV = "test";
    process.env.RATE_LIMIT_ENABLED = "true";

    try {
        try {
            await connectRedis();
        } catch (error) {
            redisConnectionError = error.message;
        }

        server = createServer(app);
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        baseUrl = `http://127.0.0.1:${server.address().port}`;

        await recordTest("Returns HTTP 429 with rate-limit and retry headers", async () => {
            requireRedis();
            assert.equal((await request("/limited", policies.limited)).status, 200);
            assert.equal((await request("/limited", policies.limited)).status, 200);

            const rejected = await request("/limited", policies.limited);
            assert.equal(rejected.status, 429);
            assert.equal(rejected.body.statusCode, 429);
            assert.equal(rejected.headers.get("ratelimit-limit"), "2");
            assert.equal(rejected.headers.get("ratelimit-remaining"), "0");
            assert.ok(Number(rejected.headers.get("ratelimit-reset")) > 0);
            assert.ok(Number(rejected.headers.get("retry-after")) > 0);
        });

        await recordTest("Resets a policy after its window expires", async () => {
            requireRedis();
            assert.equal((await request("/expires", policies.expires)).status, 200);
            assert.equal((await request("/expires", policies.expires)).status, 429);
            await sleep(1_200);
            assert.equal((await request("/expires", policies.expires)).status, 200);
        });

        await recordTest("Keeps independent policies in separate counters", async () => {
            requireRedis();
            assert.equal((await request("/policy-a", policies.policyA)).status, 200);
            assert.equal((await request("/policy-b", policies.policyB)).status, 200);
            assert.equal((await request("/policy-a", policies.policyA)).status, 429);
            assert.equal((await request("/policy-b", policies.policyB)).status, 429);
        });

        await recordTest("Isolates IP and authenticated-user clients", async () => {
            requireRedis();
            assert.equal(
                (await request("/ip-isolation", policies.ipIsolation, {
                    ip: "198.51.100.41"
                })).status,
                200
            );
            assert.equal(
                (await request("/ip-isolation", policies.ipIsolation, {
                    ip: "198.51.100.42"
                })).status,
                200
            );
            assert.equal(
                (await request("/user-isolation", policies.userIsolation, {
                    user: "user-a"
                })).status,
                200
            );
            assert.equal(
                (await request("/user-isolation", policies.userIsolation, {
                    user: "user-b"
                })).status,
                200
            );
            assert.equal(
                (await request("/user-isolation", policies.userIsolation, {
                    user: "user-a"
                })).status,
                429
            );
        });

        await recordTest("Normalizes IPv6 clients by /64 and hashes identifiers", async () => {
            const first = createRateLimitIdentifier(
                policies.ipv6.name,
                "ip",
                "2001:db8:abcd:12::1"
            );
            const sameSubnet = createRateLimitIdentifier(
                policies.ipv6.name,
                "ip",
                "2001:0db8:abcd:0012::beef"
            );
            const otherSubnet = createRateLimitIdentifier(
                policies.ipv6.name,
                "ip",
                "2001:db8:abcd:13::1"
            );
            const mappedIpv4 = createRateLimitIdentifier(
                policies.ipv6.name,
                "ip",
                "::ffff:192.0.2.7"
            );
            const plainIpv4 = createRateLimitIdentifier(
                policies.ipv6.name,
                "ip",
                "192.0.2.7"
            );

            assert.equal(first, sameSubnet);
            assert.notEqual(first, otherSubnet);
            assert.equal(mappedIpv4, plainIpv4);
            assert.match(first, /^[^:]+:[a-f\d]{64}$/i);
            assert.equal(
                normalizeRateLimitIp("2001:db8:abcd:12::1"),
                normalizeRateLimitIp("2001:0db8:abcd:0012::beef")
            );

            requireRedis();
            assert.equal(
                (await request("/ipv6", policies.ipv6, {
                    ip: "2001:db8:abcd:12::1"
                })).status,
                200
            );
            assert.equal(
                (await request("/ipv6", policies.ipv6, {
                    ip: "2001:0db8:abcd:0012::beef"
                })).status,
                429
            );
            assert.equal(
                (await request("/ipv6", policies.ipv6, {
                    ip: "2001:db8:abcd:13::1"
                })).status,
                200
            );
        });

        await recordTest("Enforces limits atomically under concurrent HTTP requests", async () => {
            requireRedis();
            const requestCount = 24;
            const responses = await Promise.all(
                Array.from(
                    { length: requestCount },
                    () => request("/concurrent", policies.concurrent)
                )
            );
            assert.equal(
                responses.filter(({ status }) => status === 200).length,
                policies.concurrent.maxRequests
            );
            assert.equal(
                responses.filter(({ status }) => status === 429).length,
                requestCount - policies.concurrent.maxRequests
            );
        });

        await recordTest("Applies configured Redis failure policies", async () => {
            requireRedis();
            await redisClient.disconnect();
            try {
                assert.equal(isRedisReady(), false);
                const openResponse = await request("/fail-open", policies.failOpen);
                const closedResponse = await request(
                    "/fail-closed",
                    policies.failClosed
                );
                assert.equal(openResponse.status, 200);
                assert.equal(closedResponse.status, 503);
                assert.equal(closedResponse.body.statusCode, 503);
                assert.equal(closedResponse.headers.get("retry-after"), "1");
            } finally {
                await connectRedis();
            }
            assert.equal(isRedisReady(), true);
        });

        await recordTest("Allows an explicit development-only benchmark bypass", async () => {
            requireRedis();
            process.env.NODE_ENV = "development";
            process.env.RATE_LIMIT_ENABLED = "false";
            for (let index = 0; index < 3; index += 1) {
                const response = await request("/bypass", policies.bypass);
                assert.equal(response.status, 200);
                assert.equal(response.headers.get("ratelimit-bypass"), "true");
            }

            process.env.NODE_ENV = "production";
            const first = await request("/production", policies.production);
            const second = await request("/production", policies.production);
            assert.equal(first.status, 200);
            assert.equal(second.status, 429);
        });
    } catch (error) {
        results.push({
            name: "HTTP rate-limit test setup",
            passed: false,
            error: error.message
        });
    } finally {
        if (previousNodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = previousNodeEnv;
        }
        if (previousRateLimitEnabled === undefined) {
            delete process.env.RATE_LIMIT_ENABLED;
        } else {
            process.env.RATE_LIMIT_ENABLED = previousRateLimitEnabled;
        }

        if (server?.listening) {
            await new Promise((resolve, reject) => {
                server.close((error) => error ? reject(error) : resolve());
            }).catch((error) => {
                console.error("Could not close test HTTP server:", error.message);
                process.exitCode = 1;
            });
        }

        if (redisClient.isReady && testKeys.size > 0) {
            try {
                await redisClient.del([...testKeys]);
            } catch (error) {
                console.error("HTTP rate-limit test-key cleanup failed:", error.message);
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
    console.log(`HTTP rate-limit tests: ${passedCount}/${results.length} passed`);
    if (passedCount !== results.length) {
        process.exitCode = 1;
    }
};

await main();
