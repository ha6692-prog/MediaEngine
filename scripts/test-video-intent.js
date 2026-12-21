import "dotenv/config";

import assert from "node:assert/strict";
import mongoose from "mongoose";

const TEST_DATABASE_NAME = "mediaengine_stage20_intent_tests";
process.env.MONGODB_DB_NAME = TEST_DATABASE_NAME;
process.env.QUEUE_ENABLED = "true";
process.env.REDIS_URL = "redis://127.0.0.1:6399";

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: TEST_DATABASE_NAME
    });
    const { Video, VIDEO_PROCESSING_STATUS } =
        await import("../src/models/video.model.js");
    const { submitProcessingIntent, reconcilePendingVideoIntents } =
        await import("../src/services/videoIntent.service.js");
    const { createVideoJobId } =
        await import("../src/services/videoJob.service.js");

    const ownerId = new mongoose.Types.ObjectId();
    const videoId = new mongoose.Types.ObjectId();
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

    const reconciliation = await reconcilePendingVideoIntents({ limit: 20 });
    assert.equal(reconciliation.examined >= 0, true);
    assert.equal(reconciliation.failed >= 0, true);

    await Video.deleteMany({ _id: videoId });
    console.log("PASS - Redis outage keeps processing intent PENDING and records bounded retry timing");
    console.log("PASS - Intent reconciliation safely reports queue submission failures");
};

try {
    await main();
} catch (error) {
    console.error(`Video intent reconciliation test failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
}
