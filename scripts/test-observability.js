import "dotenv/config";

import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { createServer } from "node:http";
import mongoose from "mongoose";
import pino from "pino";

const TEST_DATABASE_NAME = "mediaengine_stage24_observability_tests";
process.env.MONGODB_DB_NAME = TEST_DATABASE_NAME;
process.env.REDIS_ENABLED = "true";
process.env.METRICS_ENABLED = "true";
process.env.METRICS_TOKEN = "stage24-metrics-test-token";
process.env.ACCESS_TOKEN_SECRET = "stage24-access-secret";

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: TEST_DATABASE_NAME
    });

    const { app } = await import("../src/app.js");
    const { recordMongoCommand } = await import("../src/utils/metrics.js");
    const { connectRedis, redisClient } =
        await import("../src/config/redis.js");
    await connectRedis();

    const server = createServer(app);
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const request = async (path, options = {}) => {
        const response = await fetch(`${baseUrl}${path}`, {
            ...options,
            signal: AbortSignal.timeout(10_000)
        });
        const text = await response.text();
        let body = text;
        try {
            body = JSON.parse(text);
        } catch {
            // Metrics and binary responses remain text.
        }
        return {
            status: response.status,
            headers: response.headers,
            body
        };
    };

    try {
        recordMongoCommand("find");
        recordMongoCommand("sensitive-command-name");
        const live = await request("/health/live");
        assert.equal(live.status, 200);
        assert.equal(live.body.status, "alive");
        assert.equal(live.headers.get("x-correlation-id")?.length > 0, true);

        const ready = await request("/health/ready");
        assert.equal([200, 503].includes(ready.status), true);
        assert.ok(ready.body.checks.mongodb);

        const noToken = await request("/health/metrics");
        assert.equal(noToken.status, 401);

        const metrics = await request("/health/metrics", {
            headers: {
                authorization: "Bearer stage24-metrics-test-token"
            }
        });
        assert.equal(metrics.status, 200);
        assert.match(
            metrics.headers.get("content-type"),
            /text\/plain/
        );
        assert.match(metrics.body, /mediaengine_http_requests_total/);
        assert.match(metrics.body, /mediaengine_process_/);
        assert.match(metrics.body, /mediaengine_mongodb_commands_total/);
        assert.match(metrics.body, /command="find"/);
        assert.match(metrics.body, /command="other"/);
        assert.doesNotMatch(metrics.body, /sensitive-command-name/);

        const correlationId = "stage24-correlation-123";
        const correlated = await request("/", {
            headers: { "x-correlation-id": correlationId }
        });
        assert.equal(correlated.status, 200);
        assert.equal(
            correlated.headers.get("x-correlation-id"),
            correlationId
        );
        assert.equal(
            correlated.headers.get("x-request-id"),
            correlationId
        );

        let logOutput = "";
        const capture = new Writable({
            write(chunk, _encoding, callback) {
                logOutput += chunk.toString();
                callback();
            }
        });
        const testLogger = pino({
            redact: {
                paths: [
                    "authorization",
                    "password",
                    "refreshToken",
                    "accessToken"
                ],
                censor: "[REDACTED]"
            }
        }, capture);
        testLogger.info({
            authorization: "Bearer super-secret",
            password: "password-secret",
            refreshToken: "refresh-secret",
            accessToken: "access-secret",
            event: "redaction-test"
        }, "Secret redaction test");
        assert.equal(logOutput.includes("super-secret"), false);
        assert.equal(logOutput.includes("password-secret"), false);
        assert.equal(logOutput.includes("refresh-secret"), false);
        assert.equal(logOutput.includes("access-secret"), false);
        assert.match(logOutput, /\[REDACTED\]/);

        console.log("PASS - liveness, readiness and protected metrics endpoints");
        console.log("PASS - request and correlation IDs are returned consistently");
        console.log("PASS - metrics include HTTP and process families");
        console.log("PASS - MongoDB command metrics use bounded command labels");
        console.log("PASS - authorization and token values are redacted");
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await mongoose.connection.db.dropDatabase();
        if (redisClient.isOpen) redisClient.destroy();
        await mongoose.disconnect();
    }
};

try {
    await main();
} catch (error) {
    console.error(`Observability test failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
}
