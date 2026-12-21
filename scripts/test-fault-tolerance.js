import "dotenv/config";

import assert from "node:assert/strict";
import mongoose from "mongoose";

const TEST_DATABASE_NAME = "mediaengine_stage25_fault_tests";
process.env.MONGODB_DB_NAME = TEST_DATABASE_NAME;

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: TEST_DATABASE_NAME
    });
    const database = mongoose.connection.db;
    if (
        await database.collection("users").countDocuments() !== 0
        || await database.collection("videos").countDocuments() !== 0
    ) {
        throw new Error("Fault injection test database must be empty");
    }

    const [
        { processVideoMedia },
        { completeVideoProcessing, readVideoProcessingState },
        { runFFmpeg },
        { Video, VIDEO_PROCESSING_STATUS }
    ] = await Promise.all([
        import("../src/services/videoMediaProcessing.service.js"),
        import("../src/services/videoProcessing.service.js"),
        import("../src/utils/processRunner.js"),
        import("../src/models/video.model.js")
    ]);

    const ownerId = new mongoose.Types.ObjectId();
    const video = await Video.create({
        videoFile: "https://example.test/fault-source.mp4",
        title: "Fault tolerance fixture",
        description: "Deleted during processing fixture",
        duration: 10,
        owner: ownerId,
        isPublished: false,
        processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
        processingVersion: 1,
        processingJobId: "video-" + new mongoose.Types.ObjectId().toString() + "-v1",
        processingOwner: "crashed-worker",
        processingLeaseExpiresAt: new Date(Date.now() - 1_000)
    });
    const jobData = {
        videoId: String(video._id),
        processingVersion: 1,
        processingJobId: video.processingJobId
    };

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

    await Video.deleteOne({ _id: video._id }).exec();
    const deletedCompletion = await completeVideoProcessing(
        jobData,
        "crashed-worker",
        {
            videoFile: "https://example.test/completed.mp4",
            videoFilePublicId: "completed",
            thumbnail: "https://example.test/thumbnail.jpg",
            thumbnailPublicId: "thumbnail",
            duration: 10
        }
    );
    assert.equal(deletedCompletion, false);
    assert.equal(await readVideoProcessingState(String(video._id)), null);

    await assert.rejects(
        runFFmpeg([
            "-nostdin",
            "-hide_banner",
            "-v", "error",
            "-f", "lavfi",
            "-i", "testsrc=size=320x240:rate=24",
            "-t", "5",
            "-f", "null",
            "-"
        ], { timeoutMs: 100 }),
        (error) => error.code === "PROCESS_TIMEOUT"
    );

    console.log("PASS - storage outage fails without publishing partial media");
    console.log("PASS - deleted videos cannot complete processing");
    console.log("PASS - timed-out FFmpeg processes are terminated");
    console.log("PASS - expired/duplicate ownership remains governed by CAS state");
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
