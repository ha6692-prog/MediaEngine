import "dotenv/config";

import mongoose from "mongoose";

import connectDB from "../db/index.js";
import {
    closeVideoWorker,
    createVideoWorker
} from "./video.worker.js";
import {
    VIDEO_INTENT_RECONCILE_INTERVAL_MS
} from "../config/videoProcessing.config.js";
import { reconcilePendingVideoIntents } from "../services/videoIntent.service.js";
import {
    closeVideoQueue
} from "../queues/video.queue.js";
import { getVideoQueue } from "../queues/video.queue.js";
import { QUEUE_STARTUP_TIMEOUT_MS } from "../config/queue.config.js";
import { childLogger } from "../utils/logger.js";
import { setQueueJobGauge } from "../utils/metrics.js";
import { METRICS_SAMPLE_INTERVAL_MS } from "../config/observability.config.js";

const workerLogger = childLogger({ component: "video-worker" });

let worker;
let reconciliationTimer;
let reconciliationPromise;
let shuttingDown = false;
let shutdownPromise;
let metricsTimer;

const withTimeout = (operation, timeoutMs, message) => {
    let timer;
    return Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        })
    ]).finally(() => clearTimeout(timer));
};

const shutdown = (signal) => {
    shuttingDown = true;
    if (!shutdownPromise) {
        shutdownPromise = (async () => {
            clearInterval(metricsTimer);
            workerLogger.info({
                event: "worker_shutdown_started",
                signal
            }, "Stopping video worker");
            const errors = [];
            clearInterval(reconciliationTimer);
            const workerClosePromise = closeVideoWorker(worker).catch((error) => {
                errors.push(error);
            });
            if (reconciliationPromise) {
                try {
                    await withTimeout(
                        () => reconciliationPromise,
                        10_000,
                        "Intent reconciliation did not stop in time"
                    );
                } catch (error) {
                    errors.push(error);
                }
            }
            await workerClosePromise;
            try {
                await closeVideoQueue();
            } catch (error) {
                errors.push(error);
            }
            try {
                await withTimeout(
                    () => mongoose.disconnect(),
                    5_000,
                    "MongoDB shutdown timed out"
                );
            } catch (error) {
                errors.push(error);
            }
            for (const error of errors) {
                workerLogger.error({
                    event: "worker_shutdown_failed",
                    errorCode: error?.code
                }, "Video worker shutdown failed");
            }
            if (errors.length > 0) {
                process.exitCode = 1;
            }
        })();
    }

    return shutdownPromise;
};

process.once("SIGINT", () => {
    void shutdown("SIGINT");
});
process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
});

try {
    await connectDB();
    if (!shuttingDown) {
        worker = createVideoWorker();
        await withTimeout(
            () => worker.waitUntilReady(),
            QUEUE_STARTUP_TIMEOUT_MS,
            `BullMQ worker did not become ready within ${QUEUE_STARTUP_TIMEOUT_MS}ms`
        );
        const reconcile = () => {
            if (reconciliationPromise) return;
            reconciliationPromise = reconcilePendingVideoIntents()
                .catch((error) => {
                    workerLogger.warn({
                        event: "intent_reconciliation_failed",
                        errorCode: error?.code
                    }, "Video intent reconciliation failed");
                })
                .finally(() => {
                    reconciliationPromise = undefined;
                });
        };
        reconcile();
        reconciliationTimer = setInterval(
            reconcile,
            VIDEO_INTENT_RECONCILE_INTERVAL_MS
        );
        reconciliationTimer.unref();
        workerLogger.info({
            event: "worker_ready"
        }, "Video worker is ready");
        const updateQueueMetrics = async () => {
            try {
                const queue = await getVideoQueue();
                const counts = await queue.getJobCounts(
                    "waiting",
                    "active",
                    "delayed",
                    "failed"
                );
                setQueueJobGauge("waiting", counts.waiting ?? 0);
                setQueueJobGauge("active", counts.active ?? 0);
                setQueueJobGauge("delayed", counts.delayed ?? 0);
                setQueueJobGauge("failed", counts.failed ?? 0);
            } catch (error) {
                workerLogger.warn({
                    event: "queue_metrics_failed",
                    errorCode: error?.code
                }, "Could not collect queue metrics");
            }
        };
        await updateQueueMetrics();
        metricsTimer = setInterval(
            updateQueueMetrics,
            METRICS_SAMPLE_INTERVAL_MS
        );
        metricsTimer.unref();
    }
} catch (error) {
    workerLogger.error({
        event: "worker_startup_failed",
        errorCode: error?.code
    }, "Video worker startup failed");
    process.exitCode = 1;
    try {
        await closeVideoWorker(worker);
    } catch (cleanupError) {
        workerLogger.error({
            event: "worker_startup_cleanup_failed",
            errorCode: cleanupError?.code
        }, "Video worker startup cleanup failed");
        process.exitCode = 1;
    }
    try {
        await mongoose.disconnect();
    } catch (cleanupError) {
        workerLogger.error({
            event: "mongodb_startup_cleanup_failed",
            errorCode: cleanupError?.code
        }, "MongoDB startup cleanup failed");
        process.exitCode = 1;
    }
}
