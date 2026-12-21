import { Router } from "express";

import {
    deleteVideo,
    getAllVideos,
    getVideoById,
    togglePublishStatus,
    updateVideo
} from "../controllers/video.controller.js";
import {
    getAvailableVideoVariants,
    getVideoProcessingStatus,
    retryVideoProcessing,
    uploadVideo,
    deliverHlsMaster,
    deliverHlsAsset
} from "../controllers/videoProcessing.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";
import { uploadVideoFile } from "../middlewares/videoUpload.middleware.js";
import { RATE_LIMIT_POLICIES } from "../config/rateLimit.config.js";
import { createRateLimiter } from "../middlewares/rateLimit.middleware.js";

const videoRouter = Router();

videoRouter.post(
    "/",
    verifyJWT,
    createRateLimiter(RATE_LIMIT_POLICIES.videoUpload),
    uploadVideoFile,
    uploadVideo
);
videoRouter.get(
    "/",
    createRateLimiter(RATE_LIMIT_POLICIES.videoListing),
    getAllVideos
);
videoRouter.get(
    "/:videoId/processing",
    verifyJWT,
    getVideoProcessingStatus
);
videoRouter.post(
    "/:videoId/retry",
    verifyJWT,
    createRateLimiter(RATE_LIMIT_POLICIES.processingRetry),
    retryVideoProcessing
);
videoRouter.get(
    "/:videoId/variants",
    verifyJWT,
    getAvailableVideoVariants
);
videoRouter.get(
    "/:videoId/hls/master.m3u8",
    deliverHlsMaster
);
videoRouter.get(
    "/:videoId/hls/:variant/:asset",
    deliverHlsAsset
);
videoRouter.get("/:videoId", getVideoById);
videoRouter.patch("/:videoId/publish", verifyJWT, togglePublishStatus);
videoRouter.patch("/:videoId", verifyJWT, updateVideo);
videoRouter.delete("/:videoId", verifyJWT, deleteVideo);

export default videoRouter;
