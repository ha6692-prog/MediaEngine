import "dotenv/config";

import IORedis from "ioredis";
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
const redisUrl = process.env.REDIS_URL?.trim()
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
        console.error(`BullMQ ${role} Redis error:`, error.message);
    });

    return connection;
};

export const createQueueProducerConnection = () =>
    attachConnectionErrorHandler(
        new IORedis(redisUrl, {
            lazyConnect: true,
            connectTimeout: 1_000,
            maxRetriesPerRequest: 0,
            enableOfflineQueue: false,
            retryStrategy: (attempt) =>
                attempt <= 2 ? Math.min(attempt * 100, 300) : null
        }),
        "producer"
    );

export const createQueueWorkerConnection = () =>
    attachConnectionErrorHandler(
        new IORedis(redisUrl, {
            lazyConnect: true,
            connectTimeout: 5_000,
            maxRetriesPerRequest: null,
            retryStrategy: (attempt) =>
                Math.min(100 * 2 ** Math.min(attempt, 6), 5_000)
        }),
        "worker"
    );
