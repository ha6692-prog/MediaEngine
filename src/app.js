import express from "express";
import helmet from "helmet";
import cors from "cors";
import hpp from "hpp";
import mongoSanitize from "express-mongo-sanitize";
import cookieParser from "cookie-parser";
import { RATE_LIMIT_POLICIES } from "./config/rateLimit.config.js";
import { errorMiddleware } from "./middlewares/error.middleware.js";
import { createRateLimiter } from "./middlewares/rateLimit.middleware.js";
import userRouter from "./routes/user.routes.js";
import videoRouter from "./routes/video.routes.js";
import subscriptionRouter from "./routes/subscription.routes.js";
import likeRouter from "./routes/like.routes.js";
import commentRouter from "./routes/comment.routes.js";
import tweetRouter from "./routes/tweet.routes.js";
import playlistRouter from "./routes/playlist.routes.js";
import watchHistoryRouter from "./routes/watch-history.routes.js";
import dashboardRouter from "./routes/dashboard.routes.js";
import {
    CORS_ORIGINS,
    TRUST_PROXY_HOPS
} from "./config/security.config.js";
import {
    csrfProtection,
    issueCsrfToken
} from "./middlewares/csrf.middleware.js";
import {
    attachCorrelationHeader,
    requestObservability
} from "./middlewares/observability.middleware.js";
import healthRouter from "./routes/health.routes.js";

export const app = express();

app.disable("x-powered-by");
app.set("trust proxy", TRUST_PROXY_HOPS);
app.use(requestObservability);
app.use(attachCorrelationHeader);
app.use(helmet({
    crossOriginResourcePolicy: { policy: "same-origin" },
    crossOriginOpenerPolicy: { policy: "same-origin" }
}));

app.use(cors({
    origin(origin, callback) {
        if (!origin || CORS_ORIGINS.length === 0) {
            callback(null, CORS_ORIGINS.length === 0);
            return;
        }
        callback(null, CORS_ORIGINS.includes(origin));
    },
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key", "X-CSRF-Token"],
    maxAge: 600
}));

app.use(cookieParser());
app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.use(hpp());
app.use((req, res, next) => {
    mongoSanitize.sanitize(req.body);
    mongoSanitize.sanitize(req.query);
    mongoSanitize.sanitize(req.params);
    next();
});
app.use(csrfProtection);

app.get("/api/v1/csrf-token", issueCsrfToken);
app.use("/health", healthRouter);

app.get("/", (req, res) => {
    res.json({
        message: "Backend is running"
    });
});

app.use(
    "/api/v1",
    createRateLimiter(RATE_LIMIT_POLICIES.api)
);

app.use("/api/v1/users", userRouter);
app.use("/api/v1/videos", videoRouter);
app.use("/api/v1/subscriptions", subscriptionRouter);
app.use("/api/v1/likes", likeRouter);
app.use("/api/v1/comments", commentRouter);
app.use("/api/v1/tweets", tweetRouter);
app.use("/api/v1/playlists", playlistRouter);
app.use("/api/v1/watch-history", watchHistoryRouter);
app.use("/api/v1/dashboard", dashboardRouter);

app.use(errorMiddleware);

export default app;