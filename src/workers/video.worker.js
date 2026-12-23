import { randomUUID } from "node:crypto";
import { UnrecoverableError, Worker } from "bullmq";

import {
    createQueueWorkerConnection,
    QUEUE_ENABLED,
    QUEUE_PREFIX,
    VIDEO_QUEUE_NAME,
    VIDEO_WORKER_CONCURRENCY
} from "../config/queue.config.js";
import { MAX_CONCURRENT_VIDEO_JOBS } from "../config/videoProcessing.config.js";
import { VIDEO_PROCESSING_STATUS } from "../models/video.model.js";
import {
    claimVideoProcessing,
    completeVideoProcessing,
    markVideoProcessingFailedFromQueue,
    PROCESSING_LEASE_MS,
    ProcessingOwnershipLostError,
    recordVideoProcessingFailure,
    simulateVideoProcessing,
    updateVideoProcessingProgress
} from "../services/videoProcessing.service.js";
import {
    discardProcessedVideoMedia,
    processVideoMedia
} from "../services/videoMediaProcessing.service.js";
import { validateVideoJobData } from "../services/videoJob.service.js";
import { childLogger } from "../utils/logger.js";
import { abortActiveProcesses } from "../utils/processRunner.js";
import {
    recordQueueJobEvent,
    recordVideoProcessing,
    setQueueJobGauge
} from "../utils/metrics.js";

const workerConnections = new WeakMap();
const activeProcessingControllers = new Set();

const withTimeout = (operation, timeoutMs, message) => {
    let timer;
    return Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        })
    ]).finally(() => clearTimeout(timer));
};

export const processVideoJob = async (
    job,
    { simulate, processor, signal } = {}
) => {
    const startedAt = process.hrtime.bigint();
    const correlationId = job.data?.correlationId;
    const jobLogger = childLogger({
        component: "video-worker",
        correlationId
    });
    recordQueueJobEvent("active");
    const useSimulation = typeof simulate === "function" || processor === undefined;
    const selectedProcessor = processor ?? processVideoMedia;
    const selectedSimulation = simulate ?? simulateVideoProcessing;
    let jobData;
    try {
        jobData = validateVideoJobData(job.data, job.id);
    } catch (error) {
        throw new UnrecoverableError(error.message);
    }

    const ownerId = randomUUID();
    const claim = await claimVideoProcessing(jobData, ownerId, { signal });
    if (claim.kind === "stale") {
        return { status: "stale", simulated: false };
    }
    if (claim.kind === "simulated") {
        return { status: "simulated", simulated: true, idempotent: true };
    }
    if (claim.kind === "ready") {
        return {
            status: VIDEO_PROCESSING_STATUS.READY,
            simulated: false,
            idempotent: true
        };
    }
    if (claim.kind === "failed") {
        return { status: "failed", simulated: false, idempotent: true };
    }

    const attemptNumber = job.attemptsMade + 1;
    const maximumAttempts = Number.isSafeInteger(job.opts?.attempts)
        ? job.opts.attempts
        : 1;
    let mediaResult;
    let completionAttempted = false;

    try {
        const processingController = new AbortController();
        activeProcessingControllers.add(processingController);
        const abortForExternalSignal = () => processingController.abort();
        if (signal?.aborted) {
            processingController.abort();
        } else {
            signal?.addEventListener("abort", abortForExternalSignal, {
                once: true
            });
        }

        let lastProgress = 0;
        let heartbeatError;
        let heartbeatPromise;
        const writeProgress = async (progress) => {
            lastProgress = Math.max(lastProgress, progress);
            jobLogger.info({
                event: "video_processing_progress",
                progress
            }, "Video processing progress");
            await updateVideoProcessingProgress(jobData, ownerId, lastProgress);
            await job.updateProgress(lastProgress);
        };
        const heartbeat = setInterval(() => {
            if (heartbeatPromise) return;
            heartbeatPromise = writeProgress(lastProgress)
                .catch((error) => {
                    heartbeatError = error;
                    processingController.abort();
                })
                .finally(() => {
                    heartbeatPromise = null;
                });
        }, Math.max(1_000, Math.floor(PROCESSING_LEASE_MS / 3)));
        heartbeat.unref();

        const processingOptions = {
            onProgress: writeProgress,
            signal: processingController.signal,
            processingVersion: jobData.processingVersion,
            ownerId
        };
        try {
            mediaResult = useSimulation
                ? undefined
                : await selectedProcessor(claim.video, processingOptions);
            if (useSimulation) {
                await selectedSimulation(claim.video, processingOptions);
            } else if (mediaResult === undefined) {
                throw new Error("Video processor returned no stored media");
            }
        } finally {
            clearInterval(heartbeat);
            activeProcessingControllers.delete(processingController);
            signal?.removeEventListener("abort", abortForExternalSignal);
            if (heartbeatPromise) await heartbeatPromise;
        }
        if (heartbeatError) throw heartbeatError;

        await writeProgress(100);

        completionAttempted = true;
        const completed = await completeVideoProcessing(
            jobData,
            ownerId,
            mediaResult
        );
        if (!completed) {
            if (mediaResult) {
                await discardProcessedVideoMedia(mediaResult);
            }
            return { status: "stale", simulated: false };
        }
        const durationSeconds =
            Number(process.hrtime.bigint() - startedAt) / 1e9;
        recordVideoProcessing(
            durationSeconds,
            useSimulation ? "success" : "success"
        );
        recordQueueJobEvent("completed");
        jobLogger.info({
            event: "video_processing_completed",
            durationSeconds,
            simulated: useSimulation
        }, "Video processing completed");

        return {
            status: useSimulation
                ? VIDEO_PROCESSING_STATUS.SIMULATED
                : VIDEO_PROCESSING_STATUS.READY,
            simulated: useSimulation,
            processingVersion: jobData.processingVersion
        };
    } catch (error) {
        if (mediaResult && !completionAttempted) {
            try {
                await discardProcessedVideoMedia(mediaResult);
            } catch (cleanupError) {
                jobLogger.error({
                    event: "uncommitted_media_cleanup_failed",
                    errorCode: cleanupError?.code
                }, "Could not remove uncommitted processed media");
            }
        }
        if (error instanceof ProcessingOwnershipLostError) {
            return { status: "stale", simulated: false };
        }

        const terminal = attemptNumber >= maximumAttempts;
        recordQueueJobEvent(terminal ? "failed" : "retry");
        recordVideoProcessing(
            Number(process.hrtime.bigint() - startedAt) / 1e9,
            terminal ? "failure" : "retry"
        );
        jobLogger.warn({
            event: terminal
                ? "video_processing_terminal_failure"
                : "video_processing_retry",
            attemptNumber,
            terminal,
            errorCode: error?.code
        }, "Video processing attempt failed");
        const recorded = await recordVideoProcessingFailure(
            jobData,
            ownerId,
            error,
            terminal
        );
        if (!recorded) {
            return { status: "stale", simulated: false };
        }

        throw error;
    }
};

const markQueueFailureWhenExhausted = async (job, error) => {
    if (!job) {
        return;
    }

    const maxAttempts = Number.isSafeInteger(job.opts?.attempts)
        ? job.opts.attempts
        : 1;
    const stalledOut = /stalled/i.test(error?.message ?? "");
    const unrecoverable = error instanceof UnrecoverableError;
    if (
        !stalledOut
        && !unrecoverable
        && job.attemptsMade < maxAttempts
    ) {
        return;
    }

    try {
        const jobData = validateVideoJobData(job.data, job.id);
        await markVideoProcessingFailedFromQueue(jobData, error);
    } catch (markError) {
        console.error(
            "Could not persist terminal video job failure:",
            markError.message
        );
    }
};

export const createVideoWorker = (options = {}) => {
    if (!QUEUE_ENABLED) {
        throw new Error("BullMQ is disabled; set QUEUE_ENABLED=true to start a worker");
    }

    const prefix = options.prefix ?? QUEUE_PREFIX;
    const concurrency = options.concurrency ?? VIDEO_WORKER_CONCURRENCY;
    const simulate = options.simulate;
    const processor = options.processor ?? processVideoMedia;
    if (typeof prefix !== "string" || prefix.trim().length === 0) {
        throw new TypeError("BullMQ worker prefix must be a non-empty string");
    }
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
        throw new RangeError("Worker concurrency must be a positive safe integer");
    }
    if (!simulate && concurrency > MAX_CONCURRENT_VIDEO_JOBS) {
        throw new RangeError(
            `Worker concurrency cannot exceed FFMPEG_MAX_CONCURRENT_JOBS (${MAX_CONCURRENT_VIDEO_JOBS})`
        );
    }
    if (simulate !== undefined && typeof simulate !== "function") {
        throw new TypeError("Simulated video processor must be a function");
    }
    if (typeof processor !== "function") {
        throw new TypeError("Video processor must be a function");
    }

    const connection = createQueueWorkerConnection();
    let worker;
    try {
        worker = new Worker(
            VIDEO_QUEUE_NAME,
            (job, _token, signal) =>
                processVideoJob(job, { simulate, processor, signal }),
            { connection, prefix, concurrency, maxStalledCount: 3 }
        );
        workerConnections.set(worker, connection);
        const workerLogger = childLogger({
            component: "video-worker",
            event: "worker_lifecycle"
        });
        worker.on("error", (error) => {
            workerLogger.warn({
                event: "worker_error",
                errorCode: error?.code
            }, "Video worker error");
        });
        worker.on("active", () => {
            recordQueueJobEvent("active");
        });
        worker.on("completed", () => {
            recordQueueJobEvent("completed");
        });
        worker.on("failed", (job, error) => {
            recordQueueJobEvent("failed");
            void markQueueFailureWhenExhausted(job, error);
        });
        return worker;
    } catch (error) {
        connection.disconnect();
        throw error;
    }
};

export const closeVideoWorker = async (worker) => {
    if (!worker) {
        return;
    }

    const connection = workerConnections.get(worker);
    const errors = [];
    for (const controller of activeProcessingControllers) {
        controller.abort();
    }
    abortActiveProcesses();
    try {
        await Promise.race([
            worker.close(),
            new Promise((_, reject) =>
                setTimeout(
                    () => reject(new Error("BullMQ worker shutdown timed out")),
                    15_000
                )
            )
        ]);
    } catch (error) {
        errors.push(error);
    }

    if (connection && connection.status !== "end") {
        try {
            await withTimeout(
                () => connection.quit(),
                5_000,
                "BullMQ worker Redis shutdown timed out"
            );
        } catch (error) {
            connection.disconnect();
            errors.push(error);
        }
    }
    workerConnections.delete(worker);

    if (errors.length > 0) {
        throw new AggregateError(errors, "Could not close video worker resources");
    }
};
