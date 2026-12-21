import "dotenv/config";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const runId = randomUUID();
const TEST_DATABASE_NAME = "mediaengine_stage20_queue_tests";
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

    let Queue;
    let QueueEvents;
    let Worker;
    let queueConfig;
    let videoQueueModule;
    let queue;
    let isolatedQueue;
    let worker;
    let queueEvents;
    let workerConnection;
    let queueEventsConnection;
    let isolatedProducerConnection;
    let setupError;
    let testPrefix;
    let isolatedPrefix;

    try {
        [{ Queue, QueueEvents, Worker }, queueConfig, videoQueueModule] =
            await Promise.all([
                import("bullmq"),
                import("../src/config/queue.config.js"),
                import("../src/queues/video.queue.js")
            ]);

        assert.equal(queueConfig.QUEUE_ENABLED, true);
        assert.match(
            queueConfig.QUEUE_PREFIX,
            new RegExp(`^mediaengine:${TEST_DATABASE_NAME}:bullmq$`)
        );

        testPrefix = `${queueConfig.QUEUE_PREFIX}:test-${runId}`;
        isolatedPrefix = `${queueConfig.QUEUE_PREFIX}:test-isolation-${runId}`;
        const [firstQueue, secondQueue] = await Promise.all([
            videoQueueModule.getVideoQueue({ prefix: testPrefix }),
            videoQueueModule.getVideoQueue({ prefix: testPrefix })
        ]);
        queue = firstQueue;
        assert.strictEqual(firstQueue, secondQueue);

        workerConnection = queueConfig.createQueueWorkerConnection();
        queueEventsConnection = queueConfig.createQueueWorkerConnection();
        queueEvents = new QueueEvents(queueConfig.VIDEO_QUEUE_NAME, {
            connection: queueEventsConnection,
            prefix: testPrefix
        });
        queueEvents.on("error", (error) => {
            console.error("Test QueueEvents error:", error.message);
        });
        await queueEvents.waitUntilReady();

        const retryAttempts = new Map();
        worker = new Worker(
            queueConfig.VIDEO_QUEUE_NAME,
            async (job) => {
                if (job.name === "progress-check") {
                    for (const progress of [20, 60, 100]) {
                        await job.updateProgress(progress);
                        await sleep(20);
                    }
                    return { processed: true };
                }

                if (job.name === "retry-check") {
                    const attempts = (retryAttempts.get(job.id) ?? 0) + 1;
                    retryAttempts.set(job.id, attempts);
                    if (job.attemptsMade < 2) {
                        throw new Error(`Retry attempt ${attempts}`);
                    }
                    return { attempts };
                }

                if (job.name === "fail-check") {
                    throw new Error("Intentional final failure");
                }

                return { name: job.name };
            },
            {
                connection: workerConnection,
                prefix: testPrefix,
                concurrency: queueConfig.VIDEO_WORKER_CONCURRENCY
            }
        );
        worker.on("error", (error) => {
            console.error("Temporary test worker error:", error.message);
        });
        await worker.waitUntilReady();

        isolatedProducerConnection =
            queueConfig.createQueueProducerConnection();
        isolatedQueue = new Queue(queueConfig.VIDEO_QUEUE_NAME, {
            connection: isolatedProducerConnection,
            prefix: isolatedPrefix,
            defaultJobOptions: queueConfig.VIDEO_QUEUE_DEFAULT_JOB_OPTIONS
        });
        isolatedQueue.on("error", (error) => {
            console.error("Isolated test queue error:", error.message);
        });
        await isolatedQueue.waitUntilReady();
    } catch (error) {
        setupError = error;
    }

    try {
        await recordTest("Lazily reuses a database-namespaced producer queue", async () => {
            if (setupError) throw setupError;
            assert.equal(queueConfig.QUEUE_ENABLED, true);
            assert.ok(queuePrefix(queue).startsWith(queueConfig.QUEUE_PREFIX));
            assert.equal(queue.defaultJobOptions.attempts, 3);
            assert.deepEqual(queue.defaultJobOptions.backoff, {
                type: "exponential",
                delay: 1_000
            });
            assert.deepEqual(queue.defaultJobOptions.removeOnComplete, {
                count: 1_000
            });
            assert.deepEqual(queue.defaultJobOptions.removeOnFail, {
                count: 5_000
            });
            assert.equal(
                queueConfig.VIDEO_WORKER_CONCURRENCY,
                2
            );
        });

        await recordTest("Submits, processes, completes and reports job progress", async () => {
            if (setupError) throw setupError;
            const progressValues = [];
            queueEvents.on("progress", ({ jobId, data }) => {
                if (jobId === `progress-${runId}`) {
                    progressValues.push(data);
                }
            });

            const job = await queue.add(
                "progress-check",
                { test: true },
                { jobId: `progress-${runId}` }
            );
            const result = await job.waitUntilFinished(queueEvents, 10_000);
            const completedJob = await queue.getJob(job.id);

            assert.deepEqual(result, { processed: true });
            assert.deepEqual(progressValues, [20, 60, 100]);
            assert.ok(completedJob);
            assert.equal(await completedJob.getState(), "completed");
            assert.equal(completedJob.progress, 100);
        });

        await recordTest("Retries failed attempts with configured exponential backoff", async () => {
            if (setupError) throw setupError;
            const job = await queue.add(
                "retry-check",
                { test: true },
                { jobId: `retry-${runId}` }
            );
            const result = await job.waitUntilFinished(queueEvents, 20_000);
            const completedJob = await queue.getJob(job.id);

            assert.deepEqual(result, { attempts: 3 });
            assert.equal(completedJob.attemptsMade, 3);
            assert.equal(await completedJob.getState(), "completed");
        });

        await recordTest("Retains a failed job after all three attempts", async () => {
            if (setupError) throw setupError;
            const job = await queue.add(
                "fail-check",
                { test: true },
                { jobId: `failed-${runId}` }
            );
            await assert.rejects(
                job.waitUntilFinished(queueEvents, 20_000),
                /Intentional final failure/
            );

            const failedJob = await queue.getJob(job.id);
            assert.ok(failedJob);
            assert.equal(await failedJob.getState(), "failed");
            assert.equal(failedJob.attemptsMade, 3);
        });

        await recordTest("Isolates jobs under a separate test queue prefix", async () => {
            if (setupError) throw setupError;
            const jobId = `isolated-${runId}`;
            const primaryJob = await queue.add(
                "progress-check",
                {},
                { jobId }
            );
            await primaryJob.waitUntilFinished(queueEvents, 10_000);

            const isolatedJob = await isolatedQueue.add(
                "isolated-pending",
                {},
                { jobId }
            );
            assert.ok(await queue.getJob(jobId));
            assert.ok(await isolatedQueue.getJob(jobId));
            assert.notEqual(
                queuePrefix(queue),
                queuePrefix(isolatedQueue)
            );
            assert.equal(await isolatedJob.getState(), "waiting");
        });
    } catch (error) {
        results.push({
            name: "Queue integration test setup",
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
            await cleanup("Could not close temporary worker", () => worker.close());
        }
        if (queueEvents) {
            await cleanup("Could not close temporary QueueEvents", () =>
                queueEvents.close()
            );
        }
        if (isolatedQueue) {
            await cleanup("Could not remove isolated test queue", () =>
                isolatedQueue.obliterate({ force: true })
            );
            await cleanup("Could not close isolated test queue", () =>
                isolatedQueue.close()
            );
        }
        await cleanup("Could not close isolated producer Redis connection", () =>
            closeConnection(isolatedProducerConnection, "Isolated producer Redis")
        );
        if (queue) {
            await cleanup("Could not remove temporary test queue", () =>
                queue.obliterate({ force: true })
            );
            await cleanup("Could not close temporary test queue", () =>
                videoQueueModule.closeVideoQueue()
            );
        } else if (videoQueueModule) {
            await cleanup("Could not close video queue resources", () =>
                videoQueueModule.closeVideoQueue()
            );
        }
        await cleanup("Could not close test worker Redis connection", () =>
            closeConnection(workerConnection, "Worker Redis")
        );
        await cleanup("Could not close test QueueEvents Redis connection", () =>
            closeConnection(queueEventsConnection, "QueueEvents Redis")
        );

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
    console.log(`BullMQ integration tests: ${passedCount}/${results.length} passed`);
    if (passedCount !== results.length) {
        process.exitCode = 1;
    }
};

const queuePrefix = (queue) => {
    if (!queue) {
        throw new Error("Test queue was not initialized");
    }
    return queue.qualifiedName.split(":").slice(0, -1).join(":");
};

await main();
