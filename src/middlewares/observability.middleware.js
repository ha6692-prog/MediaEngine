import { randomUUID } from "node:crypto";
import pinoHttp from "pino-http";

import { logger } from "../utils/logger.js";
import {
    boundedRoute,
    recordHttpRequest
} from "../utils/metrics.js";

const getCorrelationId = (req) => {
    const supplied = req.headers["x-correlation-id"];
    if (
        typeof supplied === "string"
        && supplied.length > 0
        && supplied.length <= 128
        && /^[A-Za-z0-9._:-]+$/.test(supplied)
    ) {
        return supplied;
    }
    return randomUUID();
};

export const requestObservability = pinoHttp({
    logger,
    genReqId: (req) => getCorrelationId(req),
    customSuccessMessage: (req, res) =>
        `HTTP ${res.statusCode} ${req.method} ${boundedRoute(req)}`,
    customErrorMessage: (req, res) =>
        `HTTP ${res.statusCode} ${req.method} ${boundedRoute(req)}`,
    serializers: {
        req(request) {
            return {
                method: request.method,
                url: boundedRoute(request),
                requestId: request.id
            };
        },
        res(response) {
            return {
                statusCode: response.statusCode
            };
        }
    },
    customLogLevel: (_req, res, error) => {
        if (error || res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        return "info";
    }
});

export const attachCorrelationHeader = (req, res, next) => {
    const correlationId = req.id
        || getCorrelationId(req);
    req.correlationId = String(correlationId);
    res.setHeader("X-Correlation-ID", req.correlationId);
    res.setHeader("X-Request-ID", req.correlationId);
    const startedAt = process.hrtime.bigint();
    res.once("finish", () => {
        const durationSeconds =
            Number(process.hrtime.bigint() - startedAt) / 1e9;
        recordHttpRequest({
            method: req.method,
            route: boundedRoute(req),
            statusCode: res.statusCode,
            durationSeconds
        });
    });
    next();
};
