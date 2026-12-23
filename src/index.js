import "dotenv/config";

import { connectRedis } from "./config/redis.js";
import connectDB from "./db/index.js";
import { app } from "./app.js";
import mongoose from "mongoose";
import { redisClient } from "./config/redis.js";
import { closeVideoQueue } from "./queues/video.queue.js";
import { abortActiveProcesses } from "./utils/processRunner.js";
import { childLogger } from "./utils/logger.js";

const startupLogger = childLogger({ component: "api" });
let server;
let shutdownPromise;
let redisConnectionPromise;
let shutdownRequested = false;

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
    shutdownRequested = true;
    if (!shutdownPromise) {
        shutdownPromise = (async () => {
            const errors = [];
            startupLogger.info({
                event: "api_shutdown_started",
                signal
            }, "API shutdown started");
            if (server) {
                const serverClosed = new Promise((resolve) =>
                    server.close(resolve)
                );
                try {
                    await withTimeout(
                        () => serverClosed,
                        10_000,
                        "HTTP server shutdown timed out"
                    );
                } catch (error) {
                    abortActiveProcesses();
                    if (typeof server.closeAllConnections === "function") {
                        server.closeAllConnections();
                    }
                    try {
                        await withTimeout(
                            () => serverClosed,
                            1_000,
                            "HTTP server connections did not close"
                        );
                    } catch (closeError) {
                        errors.push(closeError);
                    }
                    errors.push(error);
                }
            }
            try {
                await closeVideoQueue();
            } catch (error) {
                errors.push(error);
            }
            if (mongoose.connection.readyState !== 0) {
                try {
                    await withTimeout(
                        () => mongoose.disconnect(),
                        5_000,
                        "MongoDB shutdown timed out"
                    );
                } catch (error) {
                    errors.push(error);
                    try {
                        await mongoose.connection.getClient().close(true);
                    } catch (closeError) {
                        errors.push(closeError);
                    }
                }
            }
            if (redisConnectionPromise) {
                try {
                    await withTimeout(
                        () => redisConnectionPromise,
                        4_000,
                        "Redis connection startup timed out during shutdown"
                    );
                } catch (error) {
                    errors.push(error);
                }
            }
            if (redisClient.isOpen) {
                try {
                    await withTimeout(
                        () => redisClient.quit(),
                        5_000,
                        "Redis shutdown timed out"
                    );
                } catch (error) {
                    errors.push(error);
                    redisClient.destroy();
                }
            }
            for (const error of errors) {
                startupLogger.error({
                    event: "api_shutdown_step_failed",
                    errorCode: error?.code
                }, "API shutdown step failed");
            }
            if (errors.length > 0) process.exitCode = 1;
            startupLogger.info({
                event: "api_shutdown_completed",
                failedSteps: errors.length
            }, "API shutdown completed");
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

const startServer = async () => {
    try {

        // Read and validate the server port
        const port = Number(process.env.PORT || 8001);

        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error("Invalid server port");
        }

        // Connect to MongoDB before accepting requests
        await connectDB();
        if (shutdownRequested) return;

        // Start the HTTP server
        server = app.listen(port, () => {
            startupLogger.info({ event: "api_started", port }, "Server running");
        });

        // Handle HTTP server errors
        server.on("error", (error) => {
            startupLogger.error({
                event: "http_server_error",
                errorCode: error?.code
            }, "HTTP server error");
            process.exitCode = 1;
            void shutdown("HTTP_SERVER_ERROR");
        });

        // Redis is optional infrastructure and must not delay HTTP startup.
        redisConnectionPromise = connectRedis().catch((error) => {
            startupLogger.warn({
                event: "redis_startup_failed",
                errorCode: error?.code
            }, "Redis connection failed");
        });

    } catch (error) {

        // Handle application startup failures
        startupLogger.error({
            event: "api_startup_failed",
            errorCode: error?.code
        }, "Application startup failed");

        process.exitCode = 1;
        await shutdown("STARTUP_FAILURE");
    }
};

startServer();