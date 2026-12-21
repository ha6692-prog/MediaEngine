import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const runId = randomUUID();
const TEST_DATABASE_NAME = "mediaengine_stage20_worker_tests";
const results = [];
const sleep = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

const recordTest = async (name, test) => {
    try {
        await test();
        results.push({ name, passed: true });
    } catch (error) {
        results.push({ name, passed: false, error: error.message });
    }
};

const waitForJobState = async (queue, jobId, targetState, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const job = await queue.getJob(jobId);
        if (job && await job.getState() === targetState) {
            return job;
        }
        await sleep(100);
    }

    throw new Error(
        `Job ${jobId} did not reach ${targetState} within ${timeoutMs}ms`
    );
};

const fakeJob = (data) => ({
    id: data.processingJobId,
    data,
    attemptsMade: 0,
    opts: { attempts: 3 },
    updateProgress: async () => {}
});

const closeConnection = async (connection, label) => {
    if (!connection || connection.status === "end") {
        return;
    }

    try {
        await connection.quit();
    } catch (error) {
        connection.disconnect();
        throw new Error(`${label} cleanup failed: ${error.message}`);
    }
};

const main = async () => {
    const previousQueueEnabled = process.env.QUEUE_ENABLED;
    const previousConcurrency = process.env.VIDEO_WORKER_CONCURRENCY;
    const previousDatabaseName = process.env.MONGODB_DB_NAME;
    process.env.QUEUE_ENABLED = "true";
    process.env.VIDEO_WORKER_CONCURRENCY = "2";
    process.env.MONGODB_DB_NAME = TEST_DATABASE_NAME;

    let mongoose;
    let Video;
    let VIDEO_PROCESSING_STATUS;
    let connectDB;
    let queueConfig;
    let queueModule;
    let jobService;
    let processingService;
    let workerModule;
    let QueueEvents;
    let queue;
    let worker;
    let queueEvents;
    let queueEventsConnection;
    let queuePrefix;
    let setupError;
    let originalVideoCount;
    let databaseConnected = false;
    let queueCleaned = false;
    const testVideoIds = [];
    const progressByJob = new Map();
    const retryFailureStatusPromises = [];
    const terminalFailureStatusPromises = [];
    const simulationAttempts = new Map();
    let retryVideoId;
    let terminalVideoId;
    let successVideo;
    let retryVideo;
    let terminalVideo;
    let staleVideo;
    let recoveryVideo;
    let firstSubmission;
    let secondSubmission;

    try {
        const [
            mongooseModule,
            modelModule,
            databaseModule,
            loadedQueueConfig,
            loadedQueueModule,
            loadedJobService,
            loadedProcessingService,
            loadedWorkerModule,
            bullmqModule
        ] = await Promise.all([
            import("mongoose"),
            import("../src/models/video.model.js"),
            import("../src/db/index.js"),
            import("../src/config/queue.config.js"),
            import("../src/queues/video.queue.js"),
            import("../src/services/videoJob.service.js"),
            import("../src/services/videoProcessing.service.js"),
            import("../src/workers/video.worker.js"),
            import("bullmq")
        ]);
        mongoose = mongooseModule.default;
        ({ Video, VIDEO_PROCESSING_STATUS } = modelModule);
        connectDB = databaseModule.default;
        queueConfig = loadedQueueConfig;
        queueModule = loadedQueueModule;
        jobService = loadedJobService;
        processingService = loadedProcessingService;
        workerModule = loadedWorkerModule;
        QueueEvents = bullmqModule.QueueEvents;

        assert.equal(queueConfig.QUEUE_ENABLED, true);
        assert.match(
            queueConfig.QUEUE_PREFIX,
            new RegExp(`^mediaengine:${TEST_DATABASE_NAME}:bullmq$`)
        );

        await connectDB();
        databaseConnected = true;
        originalVideoCount = await Video.countDocuments({}).exec();

        const createTestVideo = async (label) => {
            const sourceVideoUrl =
                `https://media.example.test/${runId}/${label}.mp4`;
            const video = await jobService.createUnprocessedVideo({
                videoFile: sourceVideoUrl,
                thumbnail: `https://media.example.test/${runId}/${label}.jpg`,
                title: `Worker test ${runId} ${label}`,
                description: "Isolated worker integration test record",
                duration: 12,
                owner: new mongoose.Types.ObjectId(),
                sourceVideoUrl
            });
            testVideoIds.push(video._id);
            return video;
        };

        successVideo = await createTestVideo("success");
        retryVideo = await createTestVideo("retry");
        terminalVideo = await createTestVideo("terminal");
        staleVideo = await createTestVideo("stale");
        recoveryVideo = await createTestVideo("recovery");
        retryVideoId = String(retryVideo._id);
        terminalVideoId = String(terminalVideo._id);

        queuePrefix =
            `${queueConfig.QUEUE_PREFIX}:video-worker-test:${runId}`;
        queue = await queueModule.getVideoQueue({ prefix: queuePrefix });

        queueEventsConnection = queueConfig.createQueueWorkerConnection();
        queueEvents = new QueueEvents(queueConfig.VIDEO_QUEUE_NAME, {
            connection: queueEventsConnection,
            prefix: queuePrefix
        });
        queueEvents.on("error", (error) => {
            console.error("Video worker test QueueEvents error:", error.message);
        });
        queueEvents.on("progress", ({ jobId, data }) => {
            const values = progressByJob.get(jobId) ?? [];
            values.push(data);
            progressByJob.set(jobId, values);
        });
        await queueEvents.waitUntilReady();

        const simulate = async (video, options) => {
            const videoId = String(video._id);
            const attempts = (simulationAttempts.get(videoId) ?? 0) + 1;
            simulationAttempts.set(videoId, attempts);

            if (videoId === retryVideoId && attempts === 1) {
                await options.onProgress(15);
                throw new Error("Temporary simulated processing failure");
            }
            if (videoId === terminalVideoId) {
                throw new Error("Intentional terminal processing failure");
            }

            return processingService.simulateVideoProcessing(video, options);
        };

        worker = workerModule.createVideoWorker({
            prefix: queuePrefix,
            concurrency: 2,
            simulate
        });
        worker.on("failed", (job) => {
            if (job?.data?.videoId === retryVideoId) {
                retryFailureStatusPromises.push(
                    processingService.readVideoProcessingState(retryVideoId)
                        .then((video) => video?.processingStatus)
                );
            }
            if (job?.data?.videoId === terminalVideoId) {
                terminalFailureStatusPromises.push(
                    processingService.readVideoProcessingState(terminalVideoId)
                        .then((video) => video?.processingStatus)
                );
            }
        });
        worker.on("error", (error) => {
            console.error("Video worker test worker error:", error.message);
        });
        await worker.waitUntilReady();
    } catch (error) {
        setupError = error;
    }

    try {
        await recordTest("Creates asynchronous videos unpublished and unprocessed", async () => {
            if (setupError) throw setupError;
            const video = await processingService.readVideoProcessingState(
                String(successVideo._id)
            );
            assert.equal(video.isPublished, false);
            assert.equal(
                video.processingStatus,
                VIDEO_PROCESSING_STATUS.UNPROCESSED
            );
            assert.equal(video.processingProgress, 0);
            assert.equal(video.processingVersion, 0);
            assert.equal(video.processingJobId, null);
            assert.equal(video.sourceVideoUrl, successVideo.sourceVideoUrl);
        });

        await recordTest("Deduplicates submissions with stable versioned job IDs", async () => {
            if (setupError) throw setupError;
            const input = {
                videoId: String(successVideo._id),
                sourceVideoUrl: successVideo.sourceVideoUrl
            };
            const submissions = await Promise.all([
                jobService.enqueueVideoProcessing(input, { prefix: queuePrefix }),
                jobService.enqueueVideoProcessing(input, { prefix: queuePrefix })
            ]);
            firstSubmission = submissions.find(({ duplicate }) => !duplicate);
            secondSubmission = submissions.find(({ duplicate }) => duplicate);

            assert.ok(firstSubmission);
            assert.ok(secondSubmission);
            assert.equal(firstSubmission.duplicate, false);
            assert.equal(secondSubmission.duplicate, true);
            assert.equal(firstSubmission.processingVersion, 1);
            assert.equal(secondSubmission.processingVersion, 1);
            assert.equal(firstSubmission.jobId, secondSubmission.jobId);
            assert.equal(
                firstSubmission.jobId,
                `video-${String(successVideo._id).toLowerCase()}-v1`
            );
        });

        await recordTest("Rejects malformed or mismatched video job data", async () => {
            if (setupError) throw setupError;
            const videoId = String(successVideo._id);
            assert.throws(
                () => jobService.createVideoJobId(videoId, 0),
                TypeError
            );
            assert.throws(
                () => jobService.validateVideoJobData({
                    videoId,
                    processingVersion: 1,
                    processingJobId: "wrong-job-id",
                    sourceVideoUrl: successVideo.sourceVideoUrl
                }),
                TypeError
            );
            assert.throws(
                () => jobService.validateVideoJobData({
                    videoId,
                    processingVersion: 1,
                    processingJobId: jobService.createVideoJobId(videoId, 1),
                    sourceVideoUrl: "http://insecure.example.test/video.mp4"
                }),
                TypeError
            );
        });

        await recordTest("Processes safely and persists MongoDB and BullMQ progress", async () => {
            if (setupError) throw setupError;
            const completedJob = await waitForJobState(
                queue,
                firstSubmission.jobId,
                "completed"
            );
            const processedVideo = await processingService.readVideoProcessingState(
                String(successVideo._id)
            );

            assert.equal(
                processedVideo.processingStatus,
                VIDEO_PROCESSING_STATUS.SIMULATED
            );
            assert.equal(processedVideo.processingProgress, 100);
            assert.equal(processedVideo.isPublished, false);
            assert.equal(processedVideo.videoFile, successVideo.videoFile);
            assert.equal(processedVideo.duration, successVideo.duration);
            assert.deepEqual(progressByJob.get(firstSubmission.jobId), [
                15,
                40,
                70,
                95,
                100
            ]);
            assert.equal(completedJob.progress, 100);
            assert.equal(completedJob.returnvalue.simulated, true);

            const apiShapedVideo = await Video.findById(successVideo._id)
                .lean()
                .exec();
            assert.equal(
                Object.hasOwn(apiShapedVideo, "processingStatus"),
                false
            );
            assert.equal(
                Object.hasOwn(apiShapedVideo, "sourceVideoUrl"),
                false
            );
        });

        await recordTest("Treats repeated execution of a completed version as idempotent", async () => {
            if (setupError) throw setupError;
            const completedJob = await queue.getJob(firstSubmission.jobId);
            const before = await processingService.readVideoProcessingState(
                String(successVideo._id)
            );
            const attemptsBefore = simulationAttempts.get(
                String(successVideo._id)
            );

            const result = await workerModule.processVideoJob(completedJob);
            const after = await processingService.readVideoProcessingState(
                String(successVideo._id)
            );

            assert.equal(result.idempotent, true);
            assert.equal(after.processingVersion, before.processingVersion);
            assert.equal(
                after.processingCompletedAt.getTime(),
                before.processingCompletedAt.getTime()
            );
            assert.equal(
                simulationAttempts.get(String(successVideo._id)),
                attemptsBefore
            );
        });

        await recordTest("Recovers a transient failure on a later BullMQ attempt", async () => {
            if (setupError) throw setupError;
            const submission = await jobService.enqueueVideoProcessing(
                {
                    videoId: String(retryVideo._id),
                    sourceVideoUrl: retryVideo.sourceVideoUrl
                },
                { prefix: queuePrefix }
            );
            const completedJob = await waitForJobState(
                queue,
                submission.jobId,
                "completed"
            );
            await Promise.all(retryFailureStatusPromises);
            const video = await processingService.readVideoProcessingState(
                retryVideoId
            );

            assert.equal(completedJob.attemptsMade, 2);
            assert.equal(
                video.processingStatus,
                VIDEO_PROCESSING_STATUS.SIMULATED
            );
            assert.equal(simulationAttempts.get(retryVideoId), 2);
            assert.ok(
                retryFailureStatusPromises.length >= 1,
                "Expected a transient failed-attempt event"
            );
            const statuses = await Promise.all(retryFailureStatusPromises);
            assert.ok(statuses.includes(VIDEO_PROCESSING_STATUS.QUEUED));
            assert.equal(video.processingError, null);
        });

        await recordTest("Marks terminal failure only after retries are exhausted", async () => {
            if (setupError) throw setupError;
            const submission = await jobService.enqueueVideoProcessing(
                {
                    videoId: String(terminalVideo._id),
                    sourceVideoUrl: terminalVideo.sourceVideoUrl
                },
                { prefix: queuePrefix }
            );
            const failedJob = await waitForJobState(
                queue,
                submission.jobId,
                "failed"
            );
            await Promise.all(terminalFailureStatusPromises);
            const video = await processingService.readVideoProcessingState(
                terminalVideoId
            );

            assert.equal(failedJob.opts.attempts, 3);
            assert.equal(simulationAttempts.get(terminalVideoId), 3);
            assert.equal(video.processingStatus, VIDEO_PROCESSING_STATUS.FAILED);
            assert.match(video.processingError, /Intentional terminal/);
            assert.ok(
                terminalFailureStatusPromises.length >= 3,
                "Expected a failure event for each attempt"
            );
            const statuses = await Promise.all(terminalFailureStatusPromises);
            assert.ok(statuses.slice(0, -1).includes(VIDEO_PROCESSING_STATUS.QUEUED));
            assert.equal(statuses.at(-1), VIDEO_PROCESSING_STATUS.FAILED);
        });

        await recordTest("Rejects stale versions and reclaims expired processing ownership", async () => {
            if (setupError) throw setupError;

            const staleId = String(staleVideo._id);
            const staleJobData = {
                videoId: staleId,
                processingVersion: 1,
                processingJobId: jobService.createVideoJobId(staleId, 1),
                sourceVideoUrl: staleVideo.sourceVideoUrl
            };
            await Video.updateOne(
                { _id: staleVideo._id },
                {
                    $set: {
                        isPublished: false,
                        processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
                        processingVersion: 2,
                        processingJobId: jobService.createVideoJobId(staleId, 2),
                        sourceVideoUrl: staleVideo.sourceVideoUrl
                    }
                }
            ).exec();
            const staleResult = await workerModule.processVideoJob(
                fakeJob(staleJobData)
            );
            const staleState = await processingService.readVideoProcessingState(
                staleId
            );
            assert.equal(staleResult.status, "stale");
            assert.equal(staleState.processingVersion, 2);
            assert.equal(
                staleState.processingStatus,
                VIDEO_PROCESSING_STATUS.QUEUED
            );

            const recoveryId = String(recoveryVideo._id);
            const recoveryData = {
                videoId: recoveryId,
                processingVersion: 1,
                processingJobId: jobService.createVideoJobId(recoveryId, 1),
                sourceVideoUrl: recoveryVideo.sourceVideoUrl
            };
            await Video.updateOne(
                { _id: recoveryVideo._id },
                {
                    $set: {
                        isPublished: false,
                        processingStatus: VIDEO_PROCESSING_STATUS.PROCESSING,
                        processingVersion: 1,
                        processingJobId: recoveryData.processingJobId,
                        sourceVideoUrl: recoveryVideo.sourceVideoUrl,
                        processingOwner: "interrupted-worker",
                        processingLeaseExpiresAt: new Date(Date.now() - 1_000),
                        processingProgress: 40
                    }
                }
            ).exec();
            const recoveredResult = await workerModule.processVideoJob(
                fakeJob(recoveryData)
            );
            const recoveredState =
                await processingService.readVideoProcessingState(recoveryId);

            assert.equal(
                recoveredResult.status,
                VIDEO_PROCESSING_STATUS.SIMULATED
            );
            assert.equal(
                recoveredState.processingStatus,
                VIDEO_PROCESSING_STATUS.SIMULATED
            );
            assert.equal(recoveredState.processingOwner, null);
            assert.equal(recoveredState.processingProgress, 100);
        });

        await recordTest("Shuts down worker and producer resources gracefully", async () => {
            if (setupError) throw setupError;
            const workerToClose = worker;
            const queueToClose = queue;

            await workerModule.closeVideoWorker(workerToClose);
            worker = undefined;
            assert.equal(workerToClose.closed, true);

            await queueEvents.close();
            queueEvents = undefined;
            await closeConnection(queueEventsConnection, "QueueEvents Redis");
            queueEventsConnection = undefined;

            await queueToClose.obliterate({ force: true });
            queueCleaned = true;
            await queueModule.closeVideoQueue();
            assert.equal(queueToClose.closed, true);
            queue = undefined;
        });
    } catch (error) {
        results.push({
            name: "Video worker integration test setup",
            passed: false,
            error: error.message
        });
    } finally {
        const cleanup = async (label, action) => {
            try {
                await action();
            } catch (error) {
                console.error(`${label}:`, error.message);
                process.exitCode = 1;
            }
        };

        if (worker) {
            await cleanup("Could not close test video worker", () =>
                workerModule.closeVideoWorker(worker)
            );
        }
        if (queueEvents) {
            await cleanup("Could not close test QueueEvents", () =>
                queueEvents.close()
            );
        }
        await cleanup("Could not close test QueueEvents Redis connection", () =>
            closeConnection(queueEventsConnection, "QueueEvents Redis")
        );

        if (queue && !queueCleaned) {
            await cleanup("Could not remove test video queue", () =>
                queue.obliterate({ force: true })
            );
            queueCleaned = true;
        }
        if (queueModule) {
            await cleanup("Could not close video queue producer", () =>
                queueModule.closeVideoQueue()
            );
        }

        if (databaseConnected && testVideoIds.length > 0) {
            try {
                await Video.deleteMany({
                    _id: { $in: testVideoIds }
                }).exec();
                const finalVideoCount = await Video.countDocuments({}).exec();
                const unchanged = finalVideoCount === originalVideoCount;
                results.push({
                    name: "Cleans only test records and preserves isolated database count",
                    passed: unchanged,
                    error: unchanged
                        ? undefined
                        : `Video count changed from ${originalVideoCount} to ${finalVideoCount}`
                });
            } catch (error) {
                results.push({
                    name: "Cleans only test records and preserves isolated database count",
                    passed: false,
                    error: error.message
                });
            }
        }
        if (mongoose) {
            await cleanup("Could not disconnect test MongoDB connection", () =>
                mongoose.disconnect()
            );
        }

        if (previousQueueEnabled === undefined) {
            delete process.env.QUEUE_ENABLED;
        } else {
            process.env.QUEUE_ENABLED = previousQueueEnabled;
        }
        if (previousConcurrency === undefined) {
            delete process.env.VIDEO_WORKER_CONCURRENCY;
        } else {
            process.env.VIDEO_WORKER_CONCURRENCY = previousConcurrency;
        }
        if (previousDatabaseName === undefined) {
            delete process.env.MONGODB_DB_NAME;
        } else {
            process.env.MONGODB_DB_NAME = previousDatabaseName;
        }
    }

    for (const result of results) {
        console.log(
            `${result.passed ? "PASS" : "FAIL"} - ${result.name}` +
            (result.error ? `: ${result.error}` : "")
        );
    }
    const passedCount = results.filter(({ passed }) => passed).length;
    console.log(`Video worker integration tests: ${passedCount}/${results.length} passed`);
    if (passedCount !== results.length) {
        process.exitCode = 1;
    }
};

await main();
