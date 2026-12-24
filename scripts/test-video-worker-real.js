import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mongoose from "mongoose";
import { RedisTcpProxy } from "./helpers/redis-tcp-proxy.js";

const upstreamRedisUrl = process.env.QUEUE_REDIS_URL?.trim()
    || process.env.REDIS_URL?.trim();
if (!upstreamRedisUrl) {
    throw new Error("QUEUE_REDIS_URL or REDIS_URL must point to a test Redis");
}
if (!process.env.MONGODB_URI?.trim()) {
    throw new Error("MONGODB_URI must be configured");
}

const runId = randomUUID().replace(/-/g, "");
const testDatabase = `mediaengine_worker_real_${runId}`;
const testDirectory = await mkdtemp(
    join(tmpdir(), "mediaengine-video-worker-real-")
);
const outputDirectory = join(testDirectory, "ffmpeg");
const hlsDirectory = join(testDirectory, "hls");
const processingDirectory = join(testDirectory, "processing");
const storedAssetsDirectory = join(testDirectory, "stored-assets");
const sourceFixture = join(testDirectory, "source.mp4");
const testVideoIds = [];
const storageAssets = new Map();
const processingAttempts = new Map();
const progressByJob = new Map();
const sleep = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

process.env.MONGODB_DB_NAME = testDatabase;
process.env.QUEUE_ENABLED = "true";
process.env.REDIS_ENABLED = "true";
process.env.REDIS_URL = upstreamRedisUrl;
process.env.CACHE_REDIS_URL = upstreamRedisUrl;
process.env.QUEUE_REDIS_URL = upstreamRedisUrl;
process.env.REDIS_COMMAND_TIMEOUT_MS = "5000";
process.env.QUEUE_REDIS_COMMAND_TIMEOUT_MS = "5000";
process.env.FFMPEG_OUTPUT_DIR = outputDirectory;
process.env.HLS_STORAGE_DIR = hlsDirectory;
process.env.VIDEO_PROCESSING_TEMP_DIR = processingDirectory;
process.env.VIDEO_VARIANT_RESOLUTIONS = "360p";
process.env.FFMPEG_VIDEO_PRESET = "ultrafast";
process.env.FFMPEG_THREADS = "1";
process.env.HLS_SEGMENT_DURATION_SECONDS = "2";

const proxy = new RedisTcpProxy(upstreamRedisUrl);
let worker;
let queueEvents;
let queueEventsConnection;
let queue;
let queueModule;
let databaseConnected = false;
let Video;
let storage;
let releasePausedUpload;
const pausedUploadGate = new Promise((resolve) => {
    releasePausedUpload = resolve;
});
let signalPausedUpload;
const pausedUpload = new Promise((resolve) => {
    signalPausedUpload = resolve;
});
let signalFirstAttemptFailure;
const firstAttemptFailure = new Promise((resolve) => {
    signalFirstAttemptFailure = resolve;
});
let targetVideoId;
let targetJobId;
let firstAttemptCleanup;

const waitFor = async (promise, timeoutMs, label) => {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
                    timeoutMs
                );
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
};

const readStoredVideo = (videoId) =>
    Video.findById(videoId)
        .select(
            "+processingStatus +processingProgress +processingVersion " +
            "+processingJobId +processingError +processingOwner " +
            "+processingLeaseExpiresAt +processingIntent +sourceVideoUrl " +
            "+videoVariants +hlsStorageId"
        )
        .lean()
        .exec();

const main = async () => {
    await proxy.start();
    process.env.REDIS_URL = proxy.url;
    process.env.CACHE_REDIS_URL = proxy.url;
    process.env.QUEUE_REDIS_URL = proxy.url;

    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: testDatabase,
        serverSelectionTimeoutMS: 5_000,
        socketTimeoutMS: 30_000,
        waitQueueTimeoutMS: 5_000
    });
    if (mongoose.connection.name !== testDatabase) {
        throw new Error("Connected to an unexpected worker test database");
    }
    databaseConnected = true;

    const [
        { runFFmpeg },
        { Video: VideoModel, VIDEO_PROCESSING_STATUS },
        { createUnprocessedVideo, createVideoJobId, enqueueVideoProcessing },
        { reconcilePendingVideoIntents },
        { processVideoMedia },
        { getLocalHlsFile },
        { QueueEvents },
        queueConfig,
        loadedQueueModule,
        { createVideoWorker, closeVideoWorker }
    ] = await Promise.all([
        import("../src/utils/processRunner.js"),
        import("../src/models/video.model.js"),
        import("../src/services/videoJob.service.js"),
        import("../src/services/videoIntent.service.js"),
        import("../src/services/videoMediaProcessing.service.js"),
        import("../src/services/hlsStorage.service.js"),
        import("bullmq"),
        import("../src/config/queue.config.js"),
        import("../src/queues/video.queue.js"),
        import("../src/workers/video.worker.js")
    ]);
    Video = VideoModel;
    queueModule = loadedQueueModule;

    assert.ok(queueConfig.QUEUE_PREFIX.startsWith(
        `mediaengine:${testDatabase}:`
    ));
    assert.equal(
        await mongoose.connection.db.collection(Video.collection.name)
            .countDocuments(),
        0,
        "The unique worker test database must start empty"
    );

    await mkdir(storedAssetsDirectory, { recursive: true });
    await runFFmpeg([
        "-nostdin", "-hide_banner", "-v", "error",
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=24",
        "-t", "8",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "35",
        "-threads", "1", "-pix_fmt", "yuv420p", "-an",
        "-movflags", "+faststart",
        sourceFixture
    ]);

    let failFirstThumbnail = true;
    const uploadCounts = new Map();
    storage = {
        async downloadSource() {
            return { path: sourceFixture };
        },
        async upload(filePath, resourceType) {
            const attempt = processingAttempts.get(targetVideoId) ?? 0;
            if (
                resourceType === "image"
                && targetVideoId
                && attempt === 1
                && failFirstThumbnail
            ) {
                failFirstThumbnail = false;
                throw new Error("Injected first-attempt thumbnail storage failure");
            }
            if (
                resourceType === "video"
                && targetVideoId
                && attempt === 2
                && !uploadCounts.get("active-outage")
            ) {
                uploadCounts.set("active-outage", true);
                signalPausedUpload();
                await pausedUploadGate;
            }

            const publicId = randomUUID();
            const format = resourceType === "image" ? "jpg" : "mp4";
            const assetPath = join(
                storedAssetsDirectory,
                `${publicId}.${format}`
            );
            await copyFile(filePath, assetPath);
            storageAssets.set(publicId, assetPath);
            return {
                public_id: publicId,
                resource_type: resourceType,
                format,
                secure_url: `https://media.test/${publicId}.${format}`
            };
        },
        async delete(publicId) {
            const assetPath = storageAssets.get(publicId);
            if (assetPath) {
                await rm(assetPath, { force: true });
                storageAssets.delete(publicId);
            }
            return { result: "ok" };
        }
    };

    const ownerId = new mongoose.Types.ObjectId();
    const targetVideo = await createUnprocessedVideo({
        videoFile: "https://example.test/real-worker-source.mp4",
        thumbnail: "https://example.test/real-worker-thumbnail.jpg",
        title: `Real BullMQ worker fixture ${runId}`,
        description: "FFmpeg-backed Redis recovery integration test",
        duration: 8,
        owner: ownerId,
        sourceVideoUrl: "https://example.test/real-worker-source.mp4"
    });
    targetVideoId = String(targetVideo._id);
    testVideoIds.push(targetVideo._id);

    proxy.setAvailable(false);
    await assert.rejects(enqueueVideoProcessing({
            videoId: targetVideoId,
            sourceVideoUrl: targetVideo.sourceVideoUrl
        }));
    const pendingIntent = await readStoredVideo(targetVideoId);
    assert.equal(pendingIntent.processingStatus, VIDEO_PROCESSING_STATUS.QUEUED);
    assert.equal(pendingIntent.processingIntent.status, "PENDING");
    assert.equal(pendingIntent.processingIntent.attempts, 1);
    assert.ok(pendingIntent.processingIntent.nextAttemptAt);
    console.log("PASS - Redis outage preserves the MongoDB processing intent");

    proxy.setAvailable(true);
    await Video.updateOne(
        { _id: targetVideo._id },
        { $set: { "processingIntent.nextAttemptAt": new Date(Date.now() - 1_000) } }
    ).exec();

    const processor = async (video, options) => {
        const videoId = String(video._id);
        const attempt = (processingAttempts.get(videoId) ?? 0) + 1;
        processingAttempts.set(videoId, attempt);
        return processVideoMedia(video, {
            ...options,
            storage
        });
    };
    const { getVideoQueue } = queueModule;
    queue = await getVideoQueue();
    queueEventsConnection = queueConfig.createQueueWorkerConnection();
    queueEvents = new QueueEvents(queueConfig.VIDEO_QUEUE_NAME, {
        connection: queueEventsConnection,
        prefix: queueConfig.QUEUE_PREFIX
    });
    queueEvents.on("error", (error) => {
        console.error("Real integration QueueEvents error:", error.message);
    });
    queueEvents.on("progress", ({ jobId, data }) => {
        const values = progressByJob.get(jobId) ?? [];
        values.push(data);
        progressByJob.set(jobId, values);
    });
    await queueEvents.waitUntilReady();

    worker = createVideoWorker({ concurrency: 1, processor });
    worker.on("error", (error) => {
        console.error("Real integration worker error:", error.message);
    });
    worker.on("failed", async (job) => {
        if (
            job?.id === targetJobId
            && job.attemptsMade === 1
        ) {
            const hlsEntries = await readdir(hlsDirectory).catch(() => []);
            firstAttemptCleanup = {
                remainingAssets: storageAssets.size,
                remainingHlsDirectories: hlsEntries.length
            };
            signalFirstAttemptFailure(firstAttemptCleanup);
        }
    });
    await worker.waitUntilReady();

    const reconcileResult = await reconcilePendingVideoIntents({ limit: 20 });
    assert.equal(reconcileResult.submitted, 1);
    assert.equal(reconcileResult.failed, 0);
    targetJobId = reconcileResult.results[0].jobId;
    assert.equal(
        targetJobId,
        `video-${targetVideoId.toLowerCase()}-v1`
    );

    const job = await queue.getJob(targetJobId);
    assert.ok(job, "Reconciliation did not create the BullMQ job");
    const failedAttemptPromise = waitFor(
        firstAttemptFailure,
        90_000,
        "First real FFmpeg attempt"
    );
    const pausedUploadPromise = waitFor(
        pausedUpload,
        90_000,
        "Active FFmpeg-backed worker attempt"
    );

    await pausedUploadPromise;
    const activeState = await readStoredVideo(targetVideoId);
    assert.equal(activeState.processingStatus, VIDEO_PROCESSING_STATUS.PROCESSING);
    assert.ok(activeState.processingOwner);
    assert.ok(activeState.processingLeaseExpiresAt > new Date());
    assert.ok(
        (progressByJob.get(targetJobId) ?? []).some((progress) =>
            Number(progress) >= 10
        ),
        "Expected real FFmpeg transcoding progress in BullMQ"
    );

    proxy.setAvailable(false);
    await sleep(1_500);
    proxy.setAvailable(true);
    const reconnectDeadline = Date.now() + 15_000;
    let producerRecovered = false;
    while (Date.now() < reconnectDeadline) {
        try {
            producerRecovered = Boolean(await queue.getJob(targetJobId));
        } catch {
            producerRecovered = false;
        }
        if (producerRecovered) break;
        await sleep(200);
    }
    assert.equal(
        producerRecovered,
        true,
        "BullMQ producer could not read the job after Redis returned"
    );
    releasePausedUpload();
    console.log("PASS - queue producer recovered while active processing retained its lease");

    const cleanupSnapshot = await failedAttemptPromise;
    assert.deepEqual(cleanupSnapshot, {
        remainingAssets: 0,
        remainingHlsDirectories: 0
    });

    const completionDeadline = Date.now() + 120_000;
    let completedJob;
    while (Date.now() < completionDeadline) {
        const currentJob = await queue.getJob(targetJobId);
        if (currentJob && await currentJob.getState() === "completed") {
            completedJob = currentJob;
            break;
        }
        if (currentJob && await currentJob.getState() === "failed") {
            throw new Error("Real FFmpeg BullMQ job ended in a terminal failure");
        }
        await sleep(200);
    }
    assert.ok(completedJob, "Real FFmpeg BullMQ job did not complete after Redis recovery");
    const completedVideo = await readStoredVideo(targetVideoId);
    assert.equal(completedJob.attemptsMade, 2);
    assert.equal(
        completedVideo.processingStatus,
        VIDEO_PROCESSING_STATUS.READY
    );
    assert.equal(completedVideo.processingIntent.status, "COMPLETED");
    assert.equal(completedVideo.processingOwner, null);
    assert.equal(completedVideo.processingLeaseExpiresAt, null);
    assert.ok(completedVideo.videoVariants.length > 0);
    assert.ok(completedVideo.hlsStorageId);
    const masterPlaylist = await readFile(
        getLocalHlsFile(completedVideo.hlsStorageId, "master.m3u8"),
        "utf8"
    );
    assert.ok(masterPlaylist.startsWith("#EXTM3U"));
    assert.equal(completedJob.progress, 100);
    console.log("PASS - BullMQ retried real FFmpeg after partial-output cleanup and completed HLS");

    const staleVideo = await createUnprocessedVideo({
        videoFile: "https://example.test/stale-worker-source.mp4",
        thumbnail: "https://example.test/stale-worker-thumbnail.jpg",
        title: `Stale real worker fixture ${runId}`,
        description: "Stale processing version must not run",
        duration: 8,
        owner: ownerId,
        sourceVideoUrl: "https://example.test/stale-worker-source.mp4"
    });
    testVideoIds.push(staleVideo._id);
    const staleVideoId = String(staleVideo._id);
    const staleJobId = `video-${staleVideoId.toLowerCase()}-v1`;
    const currentJobId = `video-${staleVideoId.toLowerCase()}-v2`;
    await Video.updateOne(
        { _id: staleVideo._id },
        {
            $set: {
                processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
                processingVersion: 2,
                processingJobId: currentJobId,
                processingIntent: {
                    status: "PENDING",
                    processingVersion: 2,
                    processingJobId: currentJobId,
                    createdAt: new Date(),
                    lastSubmittedAt: null,
                    nextAttemptAt: null,
                    attempts: 0
                }
            }
        }
    ).exec();
    const staleJob = await queue.add(
        "process-video",
        {
            videoId: staleVideoId,
            processingVersion: 1,
            processingJobId: staleJobId
        },
        { jobId: staleJobId }
    );
    const staleResult = await staleJob.waitUntilFinished(queueEvents, 30_000);
    const staleState = await readStoredVideo(staleVideoId);
    assert.equal(staleResult.status, "stale");
    assert.equal(staleState.processingVersion, 2);
    assert.equal(staleState.processingJobId, currentJobId);
    assert.equal(staleState.processingStatus, VIDEO_PROCESSING_STATUS.QUEUED);
    assert.equal(processingAttempts.has(staleVideoId), false);
    console.log("PASS - stale BullMQ jobs cannot overwrite newer processing versions");

    const expiredVideo = await createUnprocessedVideo({
        videoFile: "https://example.test/expired-lease-source.mp4",
        thumbnail: "https://example.test/expired-lease-thumbnail.jpg",
        title: `Expired lease fixture ${runId}`,
        description: "Recover expired worker ownership with real FFmpeg",
        duration: 8,
        owner: ownerId,
        sourceVideoUrl: "https://example.test/expired-lease-source.mp4"
    });
    testVideoIds.push(expiredVideo._id);
    const expiredVideoId = String(expiredVideo._id);
    const expiredJobId = `video-${expiredVideoId.toLowerCase()}-v1`;
    await Video.updateOne(
        { _id: expiredVideo._id },
        {
            $set: {
                processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
                processingVersion: 1,
                processingJobId: expiredJobId,
                processingOwner: "interrupted-worker",
                processingLeaseExpiresAt: new Date(Date.now() - 1_000),
                processingProgress: 30,
                processingIntent: {
                    status: "PENDING",
                    processingVersion: 1,
                    processingJobId: expiredJobId,
                    createdAt: new Date(),
                    lastSubmittedAt: null,
                    nextAttemptAt: null,
                    attempts: 0
                }
            }
        }
    ).exec();
    const expiredJob = await queue.add(
        "process-video",
        {
            videoId: expiredVideoId,
            processingVersion: 1,
            processingJobId: expiredJobId
        },
        { jobId: expiredJobId }
    );
    await expiredJob.waitUntilFinished(queueEvents, 120_000);
    const recoveredVideo = await readStoredVideo(expiredVideoId);
    assert.equal(recoveredVideo.processingStatus, VIDEO_PROCESSING_STATUS.READY);
    assert.equal(recoveredVideo.processingOwner, null);
    assert.equal(recoveredVideo.processingLeaseExpiresAt, null);
    console.log("PASS - expired processing ownership was reclaimed and FFmpeg completed");

    await closeVideoWorker(worker);
    worker = undefined;
    await queueEvents.close();
    queueEvents = undefined;
    await queueEventsConnection.quit();
    queueEventsConnection = undefined;
    await queue.obliterate({ force: true });
    await queueModule.closeVideoQueue();
    queue = undefined;

    const outputEntries = await readdir(outputDirectory).catch(() => []);
    assert.deepEqual(outputEntries, [], "FFmpeg left staged output after completion");
    console.log("PASS - all FFmpeg staged output was cleaned after completion");
};

try {
    await main();
} catch (error) {
    console.error(`Real BullMQ/FFmpeg integration failed: ${error.stack || error.message}`);
    process.exitCode = 1;
} finally {
    releasePausedUpload();
    proxy.setAvailable(true);
    if (worker) {
        try {
            const { closeVideoWorker } = await import("../src/workers/video.worker.js");
            await closeVideoWorker(worker);
        } catch (error) {
            console.error("Could not close real integration worker:", error.message);
            process.exitCode = 1;
        }
    }
    if (queueEvents) {
        try {
            await queueEvents.close();
        } catch (error) {
            console.error("Could not close real integration QueueEvents:", error.message);
            process.exitCode = 1;
        }
    }
    if (queueEventsConnection && queueEventsConnection.status !== "end") {
        try {
            await queueEventsConnection.quit();
        } catch {
            queueEventsConnection.disconnect();
        }
    }
    if (queue) {
        try {
            await queue.obliterate({ force: true });
            await queue.close();
        } catch (error) {
            console.error("Could not clean isolated real integration queue:", error.message);
            process.exitCode = 1;
        }
    }
    if (queueModule) {
        try {
            await queueModule.closeVideoQueue();
        } catch (error) {
            console.error("Could not close isolated producer queue:", error.message);
            process.exitCode = 1;
        }
    }
    if (mongoose.connection.readyState !== 0) {
        try {
            if (databaseConnected && testVideoIds.length) {
                await Video.deleteMany({
                    _id: { $in: testVideoIds }
                }).exec();
            }
            await mongoose.disconnect();
        } catch (error) {
            console.error("Could not clean isolated real worker test records:", error.message);
            process.exitCode = 1;
        }
    }
    await proxy.close().catch((error) => {
        console.error("Could not close isolated Redis proxy:", error.message);
        process.exitCode = 1;
    });
    await rm(testDirectory, { recursive: true, force: true }).catch((error) => {
        console.error("Could not remove isolated media test directory:", error.message);
        process.exitCode = 1;
    });
}
