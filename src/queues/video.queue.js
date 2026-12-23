import { Queue } from "bullmq";
import { childLogger } from "../utils/logger.js";

const queueLogger = childLogger({ component: "bullmq" });

import {
    createQueueProducerConnection,
    QUEUE_ENABLED,
    QUEUE_PREFIX,
    QUEUE_STARTUP_TIMEOUT_MS,
    VIDEO_QUEUE_DEFAULT_JOB_OPTIONS,
    VIDEO_QUEUE_NAME
} from "../config/queue.config.js";

let queueInitialization;
let queueResources;
let initializationPrefix;

const withTimeout = (operation, timeoutMs, message) => {
    let timer;
    return Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        })
    ]).finally(() => clearTimeout(timer));
};

const waitForQueueReady = async (queue) => {
    let timeout;
    try {
        await Promise.race([
            queue.waitUntilReady(),
            new Promise((_, reject) => {
                timeout = setTimeout(
                    () => reject(new Error(
                        `BullMQ producer did not become ready within ${QUEUE_STARTUP_TIMEOUT_MS}ms`
                    )),
                    QUEUE_STARTUP_TIMEOUT_MS
                );
            })
        ]);
    } finally {
        clearTimeout(timeout);
    }
};

const closeQueueResources = async ({ queue, connection }, force = false) => {
    const errors = [];

    if (force && connection.status !== "end") {
        connection.disconnect();
    }

    if (queue) {
        try {
            await withTimeout(
                () => queue.close(),
                5_000,
                "BullMQ queue close timed out"
            );
        } catch (error) {
            errors.push(error);
        }
    }

    if (connection.status !== "end") {
        try {
            await withTimeout(
                () => connection.quit(),
                5_000,
                "BullMQ producer Redis shutdown timed out"
            );
        } catch (error) {
            connection.disconnect();
            errors.push(error);
        }
    }

    if (errors.length > 0) {
        throw new AggregateError(errors, "Could not close BullMQ producer resources");
    }
};

const initializeQueue = async (prefix) => {
    const connection = createQueueProducerConnection();
    let queue;

    try {
        queue = new Queue(VIDEO_QUEUE_NAME, {
            connection,
            prefix,
            defaultJobOptions: VIDEO_QUEUE_DEFAULT_JOB_OPTIONS
        });
        queue.on("error", (error) => {
            queueLogger.warn({
                event: "video_queue_error",
                errorCode: error?.code
            }, "Video queue error");
        });
        queueResources = { queue, connection };
        await waitForQueueReady(queue);
        return queue;
    } catch (error) {
        if (queueResources?.queue === queue) {
            queueResources = undefined;
        }
        try {
            await closeQueueResources({ queue, connection }, true);
        } catch (cleanupError) {
            throw new AggregateError(
                [error, cleanupError],
                "Video queue initialization and cleanup failed"
            );
        }
        throw error;
    }
};

export const getVideoQueue = (options = {}) => {
    if (!QUEUE_ENABLED) {
        throw new Error("BullMQ is disabled; set QUEUE_ENABLED=true to use it");
    }

    const prefix = options.prefix ?? QUEUE_PREFIX;
    if (typeof prefix !== "string" || prefix.trim().length === 0) {
        throw new TypeError("BullMQ queue prefix must be a non-empty string");
    }

    if (queueInitialization && initializationPrefix !== prefix) {
        throw new Error("Video queue is already initialized with another prefix");
    }

    if (!queueInitialization) {
        initializationPrefix = prefix;
        queueInitialization = initializeQueue(prefix).catch((error) => {
            queueInitialization = undefined;
            initializationPrefix = undefined;
            throw error;
        });
    }

    return queueInitialization;
};

export const closeVideoQueue = async () => {
    const initialization = queueInitialization;
    if (!initialization) {
        return;
    }

    try {
        await initialization;
    } catch (error) {
        if (!queueResources) {
            return;
        }
        throw error;
    }

    const resources = queueResources;
    queueResources = undefined;
    queueInitialization = undefined;
    initializationPrefix = undefined;

    if (resources) {
        await closeQueueResources(resources);
    }
};
