import express from "express";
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

export const app = express();

app.use(express.json());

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