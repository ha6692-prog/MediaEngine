import "dotenv/config";

import IORedis from "ioredis";
import { childLogger } from "../utils/logger.js";

const queueConfigLogger = childLogger({ component: "bullmq" });
import { DB_NAME } from "../constants.js";

const queueEnabledValue = process.env.QUEUE_ENABLED?.trim().toLowerCase();
if (
    queueEnabledValue
    && queueEnabledValue !== "true"
    && queueEnabledValue !== "false"
) {
    throw new TypeError("QUEUE_ENABLED must be true or false");
}

const workerConcurrencyValue = process.env.VIDEO_WORKER_CONCURRENCY?.trim();
const VIDEO_WORKER_CONCURRENCY = workerConcurrencyValue
    ? Number(workerConcurrencyValue)
    : 2;
if (
    !Number.isSafeInteger(VIDEO_WORKER_CONCURRENCY)
    || VIDEO_WORKER_CONCURRENCY < 1
) {
    throw new RangeError(
        "VIDEO_WORKER_CONCURRENCY must be a positive safe integer"
    );
}

const databaseName = process.env.MONGODB_DB_NAME?.trim() || DB_NAME;
const queueCommandTimeoutValue =
    process.env.QUEUE_REDIS_COMMAND_TIMEOUT_MS?.trim();
export const QUEUE_REDIS_COMMAND_TIMEOUT_MS = queueCommandTimeoutValue
    ? Number(queueCommandTimeoutValue)
    : 30_000;
if (
    !Number.isSafeInteger(QUEUE_REDIS_COMMAND_TIMEOUT_MS)
    || QUEUE_REDIS_COMMAND_TIMEOUT_MS < 1_000
    || QUEUE_REDIS_COMMAND_TIMEOUT_MS > 120_000
) {
    throw new RangeError(
        "QUEUE_REDIS_COMMAND_TIMEOUT_MS must be an integer from 1000 to 120000"
    );
}
export const QUEUE_REDIS_URL = process.env.QUEUE_REDIS_URL?.trim()
    || process.env.REDIS_URL?.trim()
    || "redis://127.0.0.1:6379";

export const QUEUE_ENABLED = queueEnabledValue === "true";
export { VIDEO_WORKER_CONCURRENCY };
export const QUEUE_PREFIX = `mediaengine:${databaseName}:bullmq`;
export const VIDEO_QUEUE_NAME = "video";
export const QUEUE_STARTUP_TIMEOUT_MS = 5_000;
export const VIDEO_QUEUE_DEFAULT_JOB_OPTIONS = Object.freeze({
    attempts: 3,
    backoff: Object.freeze({
        type: "exponential",
        delay: 1_000
    }),
    removeOnComplete: Object.freeze({ count: 1_000 }),
    removeOnFail: Object.freeze({ count: 5_000 })
});

const attachConnectionErrorHandler = (connection, role) => {
    connection.on("error", (error) => {
        queueConfigLogger.warn({
            event: "bullmq_redis_error",
            role,
            errorCode: error?.code
        }, "BullMQ Redis error");
    });

    return connection;
};

export const createQueueProducerConnection = () =>
    attachConnectionErrorHandler(
        new IORedis(QUEUE_REDIS_URL, {
            lazyConnect: true,
            connectTimeout: 1_000,
            commandTimeout: QUEUE_REDIS_COMMAND_TIMEOUT_MS,
            maxRetriesPerRequest: 0,
            enableOfflineQueue: false,
            retryStrategy: (attempt) =>
                attempt <= 2 ? Math.min(attempt * 100, 300) : null
        }),
        "producer"
    );

export const createQueueWorkerConnection = () =>
    attachConnectionErrorHandler(
        new IORedis(QUEUE_REDIS_URL, {
            lazyConnect: true,
            connectTimeout: 5_000,
            commandTimeout: QUEUE_REDIS_COMMAND_TIMEOUT_MS,
            maxRetriesPerRequest: null,
            retryStrategy: (attempt) =>
                Math.min(100 * 2 ** Math.min(attempt, 6), 5_000)
        }),
        "worker"
    );
