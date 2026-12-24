import "dotenv/config";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

const TEST_DATABASE_NAME = "mediaengine_stage20_api_tests";
const testDirectory = await mkdtemp(
    join(tmpdir(), "mediaengine-video-api-test-")
);
const uploadTempDirectory = join(testDirectory, "uploads");
const cursorFixtureTitle = "CursorPaginationFixture";
const cursorVideoIds = [];

process.env.MONGODB_DB_NAME = TEST_DATABASE_NAME;
process.env.VIDEO_PROCESSING_TEMP_DIR = uploadTempDirectory;
process.env.QUEUE_ENABLED = "true";
process.env.REDIS_ENABLED = "true";
process.env.HLS_STORAGE_DIR = join(testDirectory, "hls-storage");
process.env.ACCESS_TOKEN_SECRET = "stage20-api-integration-test-secret";
process.env.CLOUDINARY_CLOUD_NAME = "stage20-test-cloud";
process.env.CLOUDINARY_API_KEY = "stage20-test-key";
process.env.CLOUDINARY_API_SECRET = "stage20-test-secret";

const results = [];
const recordTest = async (name, test) => {
    try {
        await test();
        results.push({ name, passed: true });
    } catch (error) {
        results.push({ name, passed: false, error: error.message });
    }
};

const main = async () => {
    if (!process.env.MONGODB_URI?.trim() || !process.env.REDIS_URL?.trim()) {
        throw new Error("MongoDB and Redis configuration is required");
    }

    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: TEST_DATABASE_NAME
    });
    const { connectRedis, redisClient } =
        await import("../src/config/redis.js");
    await connectRedis();
    const database = mongoose.connection.db;
    const existingVideos = await database.collection("videos").countDocuments();
    const existingUsers = await database.collection("users").countDocuments();
    if (existingVideos !== 0 || existingUsers !== 0) {
        throw new Error("Refusing to reuse a non-empty isolated API test database");
    }

    const [{ app }, { Video }, { User }] = await Promise.all([
        import("../src/app.js"),
        import("../src/models/video.model.js"),
        import("../src/models/user.model.js")
    ]);

    const ownerId = new mongoose.Types.ObjectId();
    const otherOwnerId = new mongoose.Types.ObjectId();
    const userRecords = [ownerId, otherOwnerId].map((id, index) => ({
        _id: id,
        username: `video_api_test_${index}_${randomUUID().slice(0, 8)}`,
        email: `video_api_test_${index}_${randomUUID().slice(0, 8)}@example.test`,
        fullName: `Video API Test ${index}`,
        avatar: "https://example.test/avatar.jpg",
        password: "not-used-by-token-auth-tests",
        createdAt: new Date(),
        updatedAt: new Date()
    }));
    await database.collection("users").insertMany(userRecords);

    const ownerToken = jwt.sign(
        { _id: String(ownerId) },
        process.env.ACCESS_TOKEN_SECRET,
        { expiresIn: "5m" }
    );
    const otherToken = jwt.sign(
        { _id: String(otherOwnerId) },
        process.env.ACCESS_TOKEN_SECRET,
        { expiresIn: "5m" }
    );

    const commonVideo = {
        videoFile: "https://example.test/stored-source.mp4",
        title: "Stage 20 API test video",
        description: "Isolated processing endpoint test",
        duration: 12,
        owner: ownerId,
        isPublished: false
    };
    const queuedVideo = await Video.create({
        ...commonVideo,
        processingStatus: "QUEUED",
        processingVersion: 1,
        processingProgress: 42,
        processingJobId: `video-${new mongoose.Types.ObjectId()}-v1`,
        processingIntent: {
            status: "PENDING",
            processingVersion: 1,
            processingJobId: `video-${new mongoose.Types.ObjectId()}-v1`,
            createdAt: new Date(),
            attempts: 0
        }
    });
    await mkdir(
        join(process.env.HLS_STORAGE_DIR, String(queuedVideo._id), "360p"),
        { recursive: true }
    );
    await writeFile(
        join(process.env.HLS_STORAGE_DIR, String(queuedVideo._id), "master.m3u8"),
        "#EXTM3U\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360\n360p/index.m3u8\n",
        "utf8"
    );
    await writeFile(
        join(process.env.HLS_STORAGE_DIR, String(queuedVideo._id), "360p", "index.m3u8"),
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-ENDLIST\n",
        "utf8"
    );
    await Video.updateOne(
        { _id: queuedVideo._id },
        {
            $set: {
                hlsStorageId: String(queuedVideo._id),
                hlsPlaybackUrl:
                    `/api/v1/videos/${queuedVideo._id}/hls/master.m3u8`
            }
        }
    );
    const readyJobId = `video-${new mongoose.Types.ObjectId()}-v1`;
    const readyVideo = await Video.create({
        ...commonVideo,
        videoFile: "https://res.cloudinary.com/stage20-test-cloud/video/authenticated/test/master.mp4",
        videoFilePublicId: "test/master",
        videoFileFormat: "mp4",
        thumbnail: "https://res.cloudinary.com/stage20-test-cloud/image/authenticated/test/poster.jpg",
        thumbnailPublicId: "test/poster",
        thumbnailFormat: "jpg",
        processingStatus: "READY",
        processingVersion: 1,
        processingProgress: 100,
        processingJobId: readyJobId,
        videoVariants: [{
            resolution: "360p",
            targetResolution: "360p",
            format: "mp4",
            width: 640,
            height: 360,
            duration: 12,
            codec: "h264",
            container: "mp4",
            audioCodec: "aac",
            bitrate: 300_000,
            fileSize: 500_000,
            hasAudio: true,
            storageId: "test/variant-360",
            storageUrl: "https://res.cloudinary.com/stage20-test-cloud/video/authenticated/test/variant-360.mp4"
        }]
    });
    const hlsOwnerVideo = await Video.create({
        ...commonVideo,
        videoFile: "https://example.test/hls-owner-source.mp4",
        title: "HLS owner access test",
        processingStatus: "READY",
        processingVersion: 1,
        processingProgress: 100,
        processingJobId: `video-${new mongoose.Types.ObjectId()}-v1`
    });
    await mkdir(
        join(process.env.HLS_STORAGE_DIR, String(hlsOwnerVideo._id), "360p"),
        { recursive: true }
    );
    await writeFile(
        join(process.env.HLS_STORAGE_DIR, String(hlsOwnerVideo._id), "master.m3u8"),
        "#EXTM3U\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360\n360p/index.m3u8\n",
        "utf8"
    );
    await writeFile(
        join(process.env.HLS_STORAGE_DIR, String(hlsOwnerVideo._id), "360p", "index.m3u8"),
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-ENDLIST\n",
        "utf8"
    );
    await Video.updateOne(
        { _id: hlsOwnerVideo._id },
        {
            $set: {
                hlsStorageId: String(hlsOwnerVideo._id),
                hlsPlaybackUrl:
                    `/api/v1/videos/${hlsOwnerVideo._id}/hls/master.m3u8`
            }
        }
    );
    await mkdir(
        join(process.env.HLS_STORAGE_DIR, String(readyVideo._id), "360p"),
        { recursive: true }
    );
    await writeFile(
        join(process.env.HLS_STORAGE_DIR, String(readyVideo._id), "master.m3u8"),
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360,CODECS=\"avc1.64001f,mp4a.40.2\"\n360p/index.m3u8\n",
        "utf8"
    );
    await writeFile(
        join(process.env.HLS_STORAGE_DIR, String(readyVideo._id), "360p", "index.m3u8"),
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-ENDLIST\n#EXTINF:6.0,\nsegment-00001.ts\n",
        "utf8"
    );
    await writeFile(
        join(process.env.HLS_STORAGE_DIR, String(readyVideo._id), "360p", "segment-00001.ts"),
        Buffer.alloc(188, 0),
        "binary"
    );
    await Video.updateOne(
        { _id: readyVideo._id },
        {
            $set: {
                hlsStorageId: String(readyVideo._id),
                hlsPlaybackUrl:
                    `/api/v1/videos/${readyVideo._id}/hls/master.m3u8`
            }
        }
    );
    const failedVideo = await Video.create({
        ...commonVideo,
        processingStatus: "FAILED",
        processingVersion: 1,
        processingJobId: `video-${new mongoose.Types.ObjectId()}-v1`,
        sourceVideoUrl: "https://res.cloudinary.com/stage20-test-cloud/video/upload/test/source.mp4"
    });
    const cursorFixtureVideos = await Video.insertMany(
        Array.from({ length: 25 }, (_, index) => ({
            ...commonVideo,
            title: `${cursorFixtureTitle} ${index}`,
            description: "Published cursor pagination API fixture",
            isPublished: true,
            createdAt: new Date(
                Date.UTC(2026, 11, 20, 12, 0, Math.floor(index / 5))
            )
        }))
    );
    cursorVideoIds.push(...cursorFixtureVideos.map(({ _id }) => _id));
    const unpublishedCursorVideo = await Video.create({
        ...commonVideo,
        title: `${cursorFixtureTitle} unpublished`,
        description: "Must not appear in the public cursor feed",
        isPublished: false,
        createdAt: new Date("2030-01-01T00:00:00.000Z")
    });
    cursorVideoIds.push(unpublishedCursorVideo._id);

    const duplicateKey = `stage20-${randomUUID()}`;
    const duplicateContent = Buffer.from("duplicate upload request fixture");
    const title = "Idempotent upload";
    const description = "Same key and identical bytes";
    const keyHash = createHash("sha256").update(duplicateKey).digest("hex");
    const contentHash = createHash("sha256").update(duplicateContent).digest("hex");
    const requestHash = createHash("sha256")
        .update(JSON.stringify([title, description, contentHash]))
        .digest("hex");
    const duplicateJobId = `video-${new mongoose.Types.ObjectId()}-v1`;
    const duplicateVideo = await Video.create({
        ...commonVideo,
        title,
        description,
        idempotencyKeyHash: keyHash,
        idempotencyRequestHash: requestHash,
        processingStatus: "QUEUED",
        processingVersion: 1,
        processingJobId: duplicateJobId,
        processingIntent: {
            status: "PENDING",
            processingVersion: 1,
            processingJobId: duplicateJobId,
            createdAt: new Date(),
            attempts: 0
        }
    });

    const server = createServer(app);
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1/videos`;
    const request = async (path, { token, ...options } = {}) => {
        const headers = new Headers(options.headers);
        if (token) headers.set("authorization", `Bearer ${token}`);
        const response = await fetch(`${baseUrl}${path}`, {
            ...options,
            headers,
            signal: AbortSignal.timeout(10_000)
        });
        const text = await response.text();
        let body;
        try {
            body = JSON.parse(text);
        } catch {
            body = text;
        }
        return {
            status: response.status,
            cache: response.headers.get("x-cache"),
            body
        };
    };

    try {
        await recordTest("Requires authentication on processing status", async () => {
            const response = await request(`/${queuedVideo.id}/processing`);
            assert.equal(response.status, 401);
        });

        await recordTest("Returns owner-only status and progress", async () => {
            const response = await request(`/${queuedVideo.id}/processing`, {
                token: ownerToken
            });
            assert.equal(response.status, 200);
            assert.equal(response.body.data.status, "QUEUED");
            assert.equal(response.body.data.progress, 42);
            const other = await request(`/${queuedVideo.id}/processing`, {
                token: otherToken
            });
            assert.equal(other.status, 404);
        });

        await recordTest("Restricts processing variants to the owner", async () => {
            const response = await request(`/${readyVideo.id}/variants`, {
                token: ownerToken
            });
            assert.equal(response.status, 200);
            assert.equal(response.body.data.variants.length, 1);
            assert.match(
                response.body.data.variants[0].url,
                /^https:\/\/res\.cloudinary\.com\/stage20-test-cloud\/video\/authenticated\//
            );
            const other = await request(`/${readyVideo.id}/variants`, {
                token: otherToken
            });
            assert.equal(other.status, 404);
        });

        await recordTest("Prevents publication before successful processing", async () => {
            const response = await request(`/${queuedVideo.id}/publish`, {
                token: ownerToken,
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ isPublished: true })
            });
            assert.equal(response.status, 409);

            const publishReady = await request(`/${readyVideo.id}/publish`, {
                token: ownerToken,
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ isPublished: true })
            });
            assert.equal(publishReady.status, 200);

            const publicVideo = await request(`/${readyVideo.id}`);
            assert.equal(publicVideo.status, 200);
            assert.match(
                publicVideo.body.data.videoFile,
                /^https:\/\/res\.cloudinary\.com\/stage20-test-cloud\/video\/authenticated\//
            );
        });

        await recordTest("Protects HLS delivery until publication and permits owners", async () => {
            const unpublishedDetail = await request(`/${hlsOwnerVideo.id}`);
            assert.equal(unpublishedDetail.status, 404);
            assert.equal(unpublishedDetail.cache, "MISS");
            const cachedUnpublishedDetail = await request(`/${hlsOwnerVideo.id}`);
            assert.equal(cachedUnpublishedDetail.status, 404);
            assert.equal(cachedUnpublishedDetail.cache, "HIT");

            const unpublishedMaster = await request(
                `/${hlsOwnerVideo.id}/hls/master.m3u8`
            );
            assert.equal(unpublishedMaster.status, 404);

            const ownerMaster = await request(
                `/${hlsOwnerVideo.id}/hls/master.m3u8`,
                { token: ownerToken }
            );
            assert.equal(ownerMaster.status, 200);
            assert.match(ownerMaster.body, /#EXTM3U/);

            const otherMaster = await request(
                `/${hlsOwnerVideo.id}/hls/master.m3u8`,
                { token: otherToken }
            );
            assert.equal(otherMaster.status, 404);

            const publishReady = await request(`/${hlsOwnerVideo.id}/publish`, {
                token: ownerToken,
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ isPublished: true })
            });
            assert.equal(publishReady.status, 200);

            const publishedDetail = await request(`/${hlsOwnerVideo.id}`);
            assert.equal(publishedDetail.status, 200);
            assert.equal(publishedDetail.cache, "MISS");
            const cachedDetail = await request(`/${hlsOwnerVideo.id}`);
            assert.equal(cachedDetail.status, 200);
            assert.equal(cachedDetail.cache, "HIT");

            const publicMaster = await request(
                `/${hlsOwnerVideo.id}/hls/master.m3u8`
            );
            assert.equal(publicMaster.status, 200);

            const publicMedia = await request(
                `/${hlsOwnerVideo.id}/hls/360p/index.m3u8`
            );
            assert.equal(publicMedia.status, 200);
        });

        await recordTest("Pages published videos by stable cursor without count metadata", async () => {
            const query = encodeURIComponent(cursorFixtureTitle);
            const expected = await Video.find({
                isPublished: true,
                title: { $regex: cursorFixtureTitle, $options: "i" }
            })
                .sort({ createdAt: -1, _id: -1 })
                .select("_id createdAt")
                .lean()
                .exec();
            const first = await request(
                `/?pagination=cursor&limit=10&query=${query}`
            );
            assert.equal(first.status, 200);
            assert.equal(first.body.data.videos.length, 10);
            assert.equal(first.body.data.pagination.mode, "cursor");
            assert.equal(first.body.data.pagination.hasNextPage, true);
            assert.equal(first.body.data.pagination.totalItems, undefined);
            assert.ok(first.body.data.pagination.nextCursor);
            assert.ok(
                new Set(expected.map(({ createdAt }) =>
                    new Date(createdAt).toISOString()
                )).size < expected.length,
                "Fixture must include duplicate createdAt timestamps"
            );

            const offset = await request(
                `/?page=1&limit=10&query=${query}`
            );
            assert.equal(offset.status, 200);
            assert.deepEqual(
                offset.body.data.videos.map(({ _id }) => _id),
                first.body.data.videos.map(({ _id }) => _id)
            );

            const concurrentInsert = await Video.create({
                ...commonVideo,
                title: `${cursorFixtureTitle} concurrent insert`,
                description: "Inserted after the first cursor page",
                isPublished: true,
                createdAt: new Date("2030-01-01T00:00:00.000Z")
            });
            cursorVideoIds.push(concurrentInsert._id);

            const pageIds = first.body.data.videos.map(({ _id }) => _id);
            let nextCursor = first.body.data.pagination.nextCursor;
            while (nextCursor) {
                const page = await request(
                    `/?pagination=cursor&limit=10&query=${query}` +
                    `&cursor=${encodeURIComponent(nextCursor)}`
                );
                assert.equal(page.status, 200);
                pageIds.push(...page.body.data.videos.map(({ _id }) => _id));
                nextCursor = page.body.data.pagination.nextCursor;
            }

            assert.deepEqual(
                pageIds,
                expected.map(({ _id }) => String(_id))
            );
            assert.ok(!pageIds.includes(String(concurrentInsert._id)));
        });

        await recordTest("Rejects malformed, mismatched, and incompatible cursors", async () => {
            const query = encodeURIComponent(cursorFixtureTitle);
            const first = await request(
                `/?pagination=cursor&limit=10&query=${query}`
            );
            const cursor = first.body.data.pagination.nextCursor;
            assert.ok(cursor);

            const malformed = await request(
                `/?pagination=cursor&query=${query}&cursor=not-valid!`
            );
            assert.equal(malformed.status, 400);

            const mismatchedFilter = await request(
                `/?pagination=cursor&query=DifferentFilter` +
                `&cursor=${encodeURIComponent(cursor)}`
            );
            assert.equal(mismatchedFilter.status, 400);

            const mismatchedSort = await request(
                `/?pagination=cursor&sortBy=views&query=${query}` +
                `&cursor=${encodeURIComponent(cursor)}`
            );
            assert.equal(mismatchedSort.status, 400);

            const mixedOffset = await request(
                `/?pagination=cursor&page=2&query=${query}`
            );
            assert.equal(mixedOffset.status, 400);
        });

        await recordTest("Returns empty cursor pages and excludes unpublished videos", async () => {
            const empty = await request(
                "/?pagination=cursor&limit=10&query=NoMatchingCursorFixture"
            );
            assert.equal(empty.status, 200);
            assert.deepEqual(empty.body.data.videos, []);
            assert.equal(empty.body.data.pagination.hasNextPage, false);
            assert.equal(empty.body.data.pagination.nextCursor, null);

            const published = await request(
                `/?pagination=cursor&limit=100&query=${encodeURIComponent(cursorFixtureTitle)}`
            );
            assert.equal(published.status, 200);
            assert.ok(
                published.body.data.videos.every((video) => video.isPublished)
            );
            assert.ok(
                published.body.data.videos.every(
                    ({ _id }) => String(_id) !== String(unpublishedCursorVideo._id)
                )
            );
        });

        await recordTest("Retries failed processing once and protects retry ownership", async () => {
            const unauthorized = await request(`/${failedVideo.id}/retry`, {
                method: "POST"
            });
            if (unauthorized.status !== 401) {
                throw new Error(
                    `Unexpected unauthorized retry response ${unauthorized.status}: ${JSON.stringify(unauthorized.body)}`
                );
            }
            assert.equal(unauthorized.status, 401);

            const response = await request(`/${failedVideo.id}/retry`, {
                token: ownerToken,
                method: "POST"
            });
            if (response.status !== 202) {
                throw new Error(
                    `Retry failed with HTTP ${response.status}: ${JSON.stringify(response.body)}`
                );
            }
            assert.equal(response.status, 202);
            assert.equal(response.body.data.processingVersion, 2);

            const duplicate = await request(`/${failedVideo.id}/retry`, {
                token: ownerToken,
                method: "POST"
            });
            assert.equal(duplicate.status, 409);
        });

        await recordTest("Returns HTTP 202 for a matching idempotent upload retry", async () => {
            const form = new FormData();
            form.append("title", title);
            form.append("description", description);
            form.append(
                "video",
                new Blob([duplicateContent], { type: "video/mp4" }),
                "fixture.mp4"
            );
            const response = await request("/", {
                token: ownerToken,
                method: "POST",
                headers: { "Idempotency-Key": duplicateKey },
                body: form
            });
            if (response.status !== 202) {
                throw new Error(
                    `Idempotent upload failed with HTTP ${response.status}: ${JSON.stringify(response.body)}`
                );
            }
            assert.equal(response.status, 202);
            assert.equal(response.body.data.duplicate, true);

            const changedForm = new FormData();
            changedForm.append("title", title);
            changedForm.append("description", "Different request body");
            changedForm.append(
                "video",
                new Blob([duplicateContent], { type: "video/mp4" }),
                "fixture.mp4"
            );
            const conflict = await request("/", {
                token: ownerToken,
                method: "POST",
                headers: { "Idempotency-Key": duplicateKey },
                body: changedForm
            });
            assert.equal(conflict.status, 409);
            assert.deepEqual(await readdir(uploadTempDirectory), []);
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
        const { getVideoQueue, closeVideoQueue } =
            await import("../src/queues/video.queue.js");
        const queue = await getVideoQueue();
        try {
            await queue.obliterate({ force: true });
        } finally {
            await closeVideoQueue();
        }
        await Video.deleteMany({
            _id: {
                $in: [
                    queuedVideo._id,
                    readyVideo._id,
                    hlsOwnerVideo._id,
                    failedVideo._id,
                    duplicateVideo._id,
                    ...cursorVideoIds
                ]
            }
        });
        await database.collection("users").deleteMany({
            _id: { $in: [ownerId, otherOwnerId] }
        });
        await mongoose.disconnect();
        const { redisClient } = await import("../src/config/redis.js");
        if (redisClient.isOpen) {
            redisClient.destroy();
        }
    }

    for (const result of results) {
        console.log(
            `${result.passed ? "PASS" : "FAIL"} - ${result.name}` +
            (result.error ? `: ${result.error}` : "")
        );
    }
    const passed = results.filter(({ passed }) => passed).length;
    console.log(`Video API integration tests: ${passed}/${results.length} passed`);
    if (passed !== results.length) process.exitCode = 1;
};

try {
    await main();
} catch (error) {
    console.error(`Video API integration test setup failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
    await rm(testDirectory, { recursive: true, force: true });
}
