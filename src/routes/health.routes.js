import { Router } from "express";

import { METRICS_ENABLED, METRICS_TOKEN } from "../config/observability.config.js";
import { getLiveness, getReadiness } from "../services/health.service.js";
import { metricsText } from "../utils/metrics.js";
import { ApiError } from "../utils/ApiError.js";

const router = Router();

router.get("/live", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(getLiveness());
});

router.get("/ready", async (req, res, next) => {
    try {
        const readiness = await getReadiness();
        res.setHeader("Cache-Control", "no-store");
        res.status(readiness.status === "ready" ? 200 : 503).json(readiness);
    } catch (error) {
        next(error);
    }
});

router.get("/metrics", async (req, res, next) => {
    if (!METRICS_ENABLED) {
        return res.status(404).send("Metrics endpoint disabled");
    }
    if (process.env.NODE_ENV === "production" && !METRICS_TOKEN) {
        return next(new ApiError(503, "Metrics endpoint is not configured"));
    }

    const authorization = req.headers.authorization;
    if (
        METRICS_TOKEN
        && (
            typeof authorization !== "string"
            || authorization !== `Bearer ${METRICS_TOKEN}`
        )
    ) {
        return next(new ApiError(401, "Metrics authentication required"));
    }
    if (!METRICS_TOKEN && process.env.NODE_ENV === "production") {
        return next(new ApiError(503, "Metrics authentication is required"));
    }

    res.setHeader("Content-Type", "text/plain; version=0.0.4");
    res.setHeader("Cache-Control", "no-store");
    res.status(200).send(await metricsText());
});

export default router;
