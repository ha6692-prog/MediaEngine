import pino from "pino";
import { LOG_LEVEL } from "../config/observability.config.js";

export const logger = pino({
    level: LOG_LEVEL,
    base: {
        service: "mediaengine",
        environment: process.env.NODE_ENV || "development"
    },
    redact: {
        paths: [
            "req.headers.authorization",
            "req.headers.cookie",
            "req.headers[\"x-csrf-token\"]",
            "password",
            "*.password",
            "refreshToken",
            "*.refreshToken",
            "accessToken",
            "*.accessToken",
            "email",
            "*.email",
            "authorization",
            "*.authorization",
            "secret",
            "*.secret"
        ],
        censor: "[REDACTED]"
    }
});

export const childLogger = (bindings) =>
    logger.child(bindings);
