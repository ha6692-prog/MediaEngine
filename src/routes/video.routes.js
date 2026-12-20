import { Router } from "express";

import {
    deleteVideo,
    getAllVideos,
    getVideoById,
    togglePublishStatus,
    updateVideo
} from "../controllers/video.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";
import { RATE_LIMIT_POLICIES } from "../config/rateLimit.config.js";
import { createRateLimiter } from "../middlewares/rateLimit.middleware.js";

const videoRouter = Router();

videoRouter.get(
    "/",
    createRateLimiter(RATE_LIMIT_POLICIES.videoListing),
    getAllVideos
);
videoRouter.get("/:videoId", getVideoById);
videoRouter.patch("/:videoId/publish", verifyJWT, togglePublishStatus);
videoRouter.patch("/:videoId", verifyJWT, updateVideo);
videoRouter.delete("/:videoId", verifyJWT, deleteVideo);

export default videoRouter;
