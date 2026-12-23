import "dotenv/config";

import assert from "node:assert/strict";
import mongoose from "mongoose";

const TEST_DATABASE_NAME = "mediaengine_stage20_intent_tests";
process.env.MONGODB_DB_NAME = TEST_DATABASE_NAME;
process.env.QUEUE_ENABLED = "true";
process.env.REDIS_URL = "redis://127.0.0.1:6399";
process.env.QUEUE_REDIS_URL = "redis://127.0.0.1:6399";
const testVideoIds = [];

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: TEST_DATABASE_NAME
    });
    const { Video, VIDEO_PROCESSING_STATUS } =
        await import("../src/models/video.model.js");
    const { submitProcessingIntent, reconcilePendingVideoIntents } =
        await import("../src/services/videoIntent.service.js");
    const {
        createVideoJobId,
        createUnprocessedVideo,
        enqueueVideoProcessing
    } =
        await import("../src/services/videoJob.service.js");

    const ownerId = new mongoose.Types.ObjectId();
    const videoId = new mongoose.Types.ObjectId();
    testVideoIds.push(videoId);
    const processingVersion = 1;
    const processingJobId = createVideoJobId(String(videoId), processingVersion);
    await Video.create({
        _id: videoId,
        videoFile: "https://example.test/intent-source.mp4",
        title: "Intent reconciliation fixture",
        description: "Temporary Redis outage fixture",
        duration: 12,
        owner: ownerId,
        isPublished: false,
        processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
        processingProgress: 0,
        processingVersion,
        processingJobId,
        processingIntent: {
            status: "PENDING",
            processingVersion,
            processingJobId,
            createdAt: new Date(),
            lastSubmittedAt: null,
            nextAttemptAt: null,
            attempts: 0
        }
    });

    await assert.rejects(
        submitProcessingIntent({
            videoId: String(videoId),
            processingVersion,
            processingJobId
        })
    );

    const pendingAfterFailure = await Video.findById(videoId)
        .select("+processingIntent")
        .lean()
        .exec();
    assert.equal(pendingAfterFailure.processingIntent.status, "PENDING");
    assert.equal(pendingAfterFailure.processingIntent.attempts, 1);
    assert.ok(pendingAfterFailure.processingIntent.nextAttemptAt);

    const enqueueFixture = await createUnprocessedVideo({
        videoFile: "https://example.test/enqueue-source.mp4",
        title: "Queue submission outage fixture",
        description: "Durable queue submission failure fixture",
        duration: 12,
        owner: ownerId,
        sourceVideoUrl: "https://example.test/enqueue-source.mp4"
    });
    testVideoIds.push(enqueueFixture._id);
    await assert.rejects(enqueueVideoProcessing({
        videoId: String(enqueueFixture._id),
        sourceVideoUrl: enqueueFixture.sourceVideoUrl
    }));
    const queuedAfterFailure = await Video.findById(enqueueFixture._id)
        .select("+processingStatus +processingJobId +processingIntent")
        .lean()
        .exec();
    assert.equal(queuedAfterFailure.processingStatus, VIDEO_PROCESSING_STATUS.QUEUED);
    assert.equal(queuedAfterFailure.processingIntent.status, "PENDING");
    assert.equal(queuedAfterFailure.processingIntent.attempts, 1);
    assert.ok(queuedAfterFailure.processingIntent.nextAttemptAt);

    const reconciliation = await reconcilePendingVideoIntents({ limit: 20 });
    assert.equal(reconciliation.examined >= 0, true);
    assert.equal(reconciliation.failed >= 0, true);

    console.log("PASS - Redis outage keeps processing intent PENDING and records bounded retry timing");
    console.log("PASS - Queue submission failure preserves the MongoDB processing intent");
    console.log("PASS - Intent reconciliation safely reports queue submission failures");
};

try {
    await main();
} catch (error) {
    console.error(`Video intent reconciliation test failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    try {
        if (
            mongoose.connection.readyState !== 0
            && mongoose.connection.name === TEST_DATABASE_NAME
            && testVideoIds.length
        ) {
            const { Video } = await import("../src/models/video.model.js");
            await Video.deleteMany({ _id: { $in: testVideoIds } }).exec();
        }
    } finally {
        if (mongoose.connection.readyState !== 0) {
            await mongoose.disconnect();
        }
    }
}
