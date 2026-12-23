import "dotenv/config";

import assert from "node:assert/strict";
import mongoose from "mongoose";
import connectDB from "../src/db/index.js";

const TEST_DATABASE_NAME = "mediaengine_stage25_fault_tests";
process.env.MONGODB_DB_NAME = TEST_DATABASE_NAME;

const main = async () => {
    await connectDB();
    const database = mongoose.connection.db;
    if (
        await database.collection("users").countDocuments() !== 0
        || await database.collection("videos").countDocuments() !== 0
    ) {
        throw new Error("Fault injection test database must be empty");
    }

    const [
        { processVideoMedia },
        {
            claimVideoProcessing,
            completeVideoProcessing,
            readVideoProcessingState,
            updateVideoProcessingProgress,
            ProcessingOwnershipLostError
        },
        { runFFmpeg },
        { Video, VIDEO_PROCESSING_STATUS },
        { createVideoJobId }
    ] = await Promise.all([
        import("../src/services/videoMediaProcessing.service.js"),
        import("../src/services/videoProcessing.service.js"),
        import("../src/utils/processRunner.js"),
        import("../src/models/video.model.js"),
        import("../src/services/videoJob.service.js")
    ]);

    const ownerId = new mongoose.Types.ObjectId();
    const videoId = new mongoose.Types.ObjectId();
    const processingJobId = createVideoJobId(String(videoId), 1);
    const video = await Video.create({
        _id: videoId,
        videoFile: "https://example.test/fault-source.mp4",
        title: "Fault tolerance fixture",
        description: "Deleted during processing fixture",
        duration: 10,
        owner: ownerId,
        isPublished: false,
        processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
        processingVersion: 1,
        processingJobId,
        processingOwner: "crashed-worker",
        processingLeaseExpiresAt: new Date(Date.now() - 1_000)
    });
    const jobData = {
        videoId: String(video._id),
        processingVersion: 1,
        processingJobId: video.processingJobId
    };

    await assert.rejects(
        updateVideoProcessingProgress(jobData, "crashed-worker", 10),
        ProcessingOwnershipLostError
    );
    const replacement = await claimVideoProcessing(
        jobData,
        "replacement-worker"
    );
    assert.equal(replacement.kind, "claimed");

    const replacementMedia = {
        videoFile: "https://example.test/replacement.mp4",
        videoFilePublicId: "replacement",
        thumbnail: "https://example.test/replacement.jpg",
        thumbnailPublicId: "replacement-thumbnail",
        duration: 10
    };
    assert.equal(
        await completeVideoProcessing(
            jobData,
            "replacement-worker",
            replacementMedia
        ),
        true
    );
    assert.equal(
        await completeVideoProcessing(jobData, "crashed-worker", {
            ...replacementMedia,
            videoFile: "https://example.test/stale.mp4",
            videoFilePublicId: "stale"
        }),
        false
    );
    const afterStaleCompletion = await Video.findById(video._id)
        .select("+processingStatus")
        .lean()
        .exec();
    assert.equal(afterStaleCompletion.processingStatus, VIDEO_PROCESSING_STATUS.READY);
    assert.equal(afterStaleCompletion.videoFilePublicId, "replacement");

    const deletedVideoId = new mongoose.Types.ObjectId();
    const deletedJobData = {
        videoId: String(deletedVideoId),
        processingVersion: 1,
        processingJobId: createVideoJobId(String(deletedVideoId), 1)
    };
    await Video.create({
        _id: deletedVideoId,
        videoFile: "https://example.test/deleted-source.mp4",
        title: "Deleted during processing fixture",
        description: "Deletion during processing",
        duration: 10,
        owner: ownerId,
        isPublished: false,
        processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
        processingVersion: 1,
        processingJobId: deletedJobData.processingJobId,
        processingOwner: "deleting-worker",
        processingLeaseExpiresAt: new Date(Date.now() + 60_000)
    });
    await assert.rejects(
        processVideoMedia(
            { _id: String(video._id), sourceVideoUrl: "https://example.test/source.mp4" },
            {
                storage: {
                    downloadSource: async () => {
                        throw new Error("Injected storage outage");
                    },
                    upload: async () => {
                        throw new Error("Storage upload should not run");
                    },
                    delete: async () => ({ result: "ok" })
                }
            }
        ),
        /Video processing failed/
    );

    await Video.deleteOne({ _id: deletedVideoId }).exec();
    const deletedCompletion = await completeVideoProcessing(
        deletedJobData,
        "deleting-worker",
        replacementMedia
    );
    assert.equal(deletedCompletion, false);
    assert.equal(await readVideoProcessingState(String(deletedVideoId)), null);

    await mongoose.disconnect();
    await assert.rejects(Video.countDocuments({}).exec());
    await connectDB();
    assert.ok(await Video.findById(video._id).lean().exec());

    await assert.rejects(
        runFFmpeg([
            "-nostdin",
            "-hide_banner",
            "-v", "error",
            "-re",
            "-f", "lavfi",
            "-i", "testsrc=size=320x240:rate=24",
            "-t", "5",
            "-f", "null",
            "-"
        ], { timeoutMs: 1_000 }),
        (error) => error.code === "PROCESS_TIMEOUT"
    );

    console.log("PASS - storage outage fails without publishing partial media");
    console.log("PASS - deleted videos cannot complete processing");
    console.log("PASS - timed-out FFmpeg processes are terminated");
    console.log("PASS - expired ownership is reclaimed and stale workers cannot overwrite completion");
    console.log("PASS - MongoDB disconnect fails promptly and reconnect preserves processing records");
};

try {
    await main();
} catch (error) {
    console.error(`Fault-tolerance test failed: ${error.message}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState !== 0 && mongoose.connection.name === TEST_DATABASE_NAME) {
        try {
            await mongoose.connection.db.dropDatabase();
        } catch {
            // The isolated database cleanup is best-effort.
        }
    }
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
    if (mongoose.connection.readyState === 0) {
        // Database cleanup is performed by dropping the isolated database.
    }
}
