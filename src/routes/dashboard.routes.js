import { Router } from "express";

import {
    getCreatorStats,
    getCreatorVideos,
    getTopVideos
} from "../controllers/dashboard.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";

const dashboardRouter = Router();

dashboardRouter.get("/stats", verifyJWT, getCreatorStats);
dashboardRouter.get("/videos", verifyJWT, getCreatorVideos);
dashboardRouter.get("/top-videos", verifyJWT, getTopVideos);

export default dashboardRouter;
