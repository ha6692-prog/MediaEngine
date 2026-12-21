import "dotenv/config";

import { connectRedis } from "./config/redis.js";
import connectDB from "./db/index.js";
import { app } from "./app.js";
import mongoose from "mongoose";
import { redisClient } from "./config/redis.js";
import { childLogger } from "./utils/logger.js";

const startupLogger = childLogger({ component: "api" });
let server;
let shutdownPromise;

const shutdown = (signal) => {
    if (!shutdownPromise) {
        shutdownPromise = (async () => {
            startupLogger.info({
                event: "api_shutdown_started",
                signal
            }, "API shutdown started");
            if (server) {
                await Promise.race([
                    new Promise((resolve) => server.close(resolve)),
                    new Promise((resolve) => setTimeout(() => {
                        if (typeof server.closeAllConnections === "function") {
                            server.closeAllConnections();
                        }
                        resolve();
                    }, 10_000))
                ]);
            }
            if (mongoose.connection.readyState !== 0) {
                await Promise.race([
                    mongoose.disconnect(),
                    new Promise((resolve) => setTimeout(resolve, 5_000))
                ]);
            }
            if (redisClient.isOpen) {
                try {
                    await Promise.race([
                        redisClient.quit(),
                        new Promise((_, reject) =>
                            setTimeout(() => reject(new Error("Redis shutdown timed out")), 5_000)
                        )
                    ]);
                } catch {
                    redisClient.destroy();
                }
            }
            startupLogger.info({
                event: "api_shutdown_completed"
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

            process.exit(1);
        });

        // Redis is optional infrastructure and must not delay HTTP startup.
        void connectRedis().catch((error) => {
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

        process.exit(1);
    }
};

startServer();