import "dotenv/config";

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

const TEST_DATABASE_NAME = "mediaengine_stage23_security_tests";
process.env.MONGODB_DB_NAME = TEST_DATABASE_NAME;
process.env.REDIS_ENABLED = "true";
process.env.NODE_ENV = "test";
process.env.ACCESS_TOKEN_SECRET = "stage23-access-secret-at-least-32-characters";
process.env.REFRESH_TOKEN_SECRET = "stage23-refresh-secret-at-least-32-characters";
process.env.JWT_ISSUER = "mediaengine";
process.env.JWT_AUDIENCE = "mediaengine-api";
process.env.CORS_ORIGINS = "https://allowed.example.test";

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: TEST_DATABASE_NAME
    });
    const database = mongoose.connection.db;
    if (
        await database.collection("users").countDocuments() !== 0
        || await database.collection("videos").countDocuments() !== 0
    ) {
        throw new Error("Security test database must be empty");
    }

    const { app } = await import("../src/app.js");
    const { User } = await import("../src/models/user.model.js");
    const { Video } = await import("../src/models/video.model.js");
    const { connectRedis, redisClient } =
        await import("../src/config/redis.js");
    await connectRedis();

    const owner = await User.create({
        username: `security_${randomUUID().slice(0, 8)}`,
        email: `security_${randomUUID().slice(0, 8)}@example.test`,
        fullName: "Security Test",
        password: "secure-password-123",
        avatar: "https://example.test/avatar.png"
    });
    const other = await User.create({
        username: `security_${randomUUID().slice(0, 8)}`,
        email: `security_${randomUUID().slice(0, 8)}@example.test`,
        fullName: "Other Security User",
        password: "secure-password-123",
        avatar: "https://example.test/avatar.png"
    });
    const privateVideo = await Video.create({
        videoFile: "https://example.test/private.mp4",
        title: "Private security fixture",
        description: "Unpublished fixture",
        duration: 10,
        owner: owner._id,
        isPublished: false
    });

    const ownerAccess = owner.generateAccessToken();
    const otherAccess = other.generateAccessToken();
    const expiredAccess = jwt.sign(
        { _id: String(owner._id), tokenVersion: owner.tokenVersion ?? 0 },
        process.env.ACCESS_TOKEN_SECRET,
        {
            algorithm: "HS256",
            issuer: process.env.JWT_ISSUER,
            audience: process.env.JWT_AUDIENCE,
            expiresIn: -1
        }
    );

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
            // Preserve non-JSON error bodies for assertions.
        }
        return {
            status: response.status,
            headers: response.headers,
            body
        };
    };

    try {
        let response = await request("/api/v1/videos/not-an-id/processing", {
            headers: { authorization: `Bearer ${ownerAccess}` }
        });
        assert.equal(response.status, 400);

        response = await request("/api/v1/videos/507f1f77bcf86cd799439011/processing", {
            headers: { authorization: "Bearer invalid-token" }
        });
        assert.equal(response.status, 401);

        response = await request("/api/v1/videos/507f1f77bcf86cd799439011/processing", {
            headers: { authorization: `Bearer ${expiredAccess}` }
        });
        assert.equal(response.status, 401);

        response = await request(`/api/v1/videos/${privateVideo._id}/processing`, {
            headers: { authorization: `Bearer ${otherAccess}` }
        });
        assert.equal(response.status, 404);

        response = await request(`/api/v1/videos/${privateVideo._id}/hls/master.m3u8`);
        assert.equal(response.status, 404);

        response = await request("/api/v1/users/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                email: { $ne: null },
                password: "anything"
            })
        });
        if (response.status >= 500) {
            throw new Error(
                `NoSQL injection input returned HTTP ${response.status}: ${JSON.stringify(response.body)}`
            );
        }

        response = await request("/api/v1/users/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{" + "x".repeat(33_000)
        });
        assert.equal(response.status, 413);

        response = await request("/api/v1/users/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{malformed"
        });
        assert.equal(response.status, 400);

        response = await request("/api/v1/csrf-token");
        assert.equal(response.status, 200);
        const csrfCookie = response.headers.get("set-cookie");
        assert.ok(csrfCookie);
        assert.equal(/HttpOnly/i.test(csrfCookie), false,
            `CSRF cookie unexpectedly HttpOnly: ${csrfCookie}`);
        const csrfToken = response.body.data.csrfToken;

        response = await request("/api/v1/users/logout", {
            method: "POST",
            headers: {
                cookie: `accessToken=${ownerAccess}; ${csrfCookie?.split(";")[0]}`
            }
        });
        assert.equal(response.status, 403);

        response = await request("/api/v1/users/logout", {
            method: "POST",
            headers: {
                authorization: `Bearer ${ownerAccess}`
            }
        });
        assert.equal(response.status, 200);

        response = await request("/api/v1/users/avatar", {
            method: "PATCH",
            headers: {
                authorization: `Bearer ${otherAccess}`,
                "content-type": "application/octet-stream"
            },
            body: Buffer.alloc(6 * 1024 * 1024)
        });
        assert.equal([400, 413].includes(response.status), true,
            `Oversized upload returned ${response.status}: ${JSON.stringify(response.body)}`);

        response = await request("/api/v1/users/current-user", {
            headers: {
                origin: "https://evil.example.test"
            }
        });
        assert.equal(response.headers.get("access-control-allow-origin"), null);

        const helmet = await request("/", {
            headers: { origin: "https://evil.example.test" }
        });
        assert.ok(helmet.headers.get("x-content-type-options"));
        assert.ok(helmet.headers.get("x-frame-options"));

        const loginResponse = await request("/api/v1/users/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                email: owner.email,
                password: "secure-password-123"
            })
        });
        assert.equal(loginResponse.status, 200);
        const loginCookies = loginResponse.headers.get("set-cookie");
        const refreshCookie = loginCookies
            ?.split(/,(?=[^;]+=)/)
            .find((cookie) => cookie.trim().startsWith("refreshToken="))
            ?.split(";")[0];
        assert.ok(refreshCookie);

        const storedOwner = await User.findById(owner._id)
            .select("+refreshTokenHash +refreshToken")
            .lean()
            .exec();
        assert.equal(typeof storedOwner.refreshTokenHash, "string");
        assert.equal(storedOwner.refreshToken, undefined);

        const firstRefresh = await request("/api/v1/users/refresh-token", {
            method: "POST",
            headers: { cookie: refreshCookie }
        });
        assert.equal(firstRefresh.status, 200);

        const replayResponse = await request("/api/v1/users/refresh-token", {
            method: "POST",
            headers: { cookie: refreshCookie }
        });
        assert.equal(replayResponse.status, 401);

        console.log("PASS - invalid and expired JWTs are rejected");
        console.log("PASS - ObjectId and malformed input are validated");
        console.log("PASS - NoSQL and oversized requests fail safely");
        console.log("PASS - cookie CSRF and bearer compatibility are enforced");
        console.log("PASS - ownership and unpublished HLS access are protected");
        console.log("PASS - CORS origin and Helmet headers are active");
        console.log("PASS - refresh replay is detected and raw refresh-token storage is absent");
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
    console.error(`Security integration test failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
}
