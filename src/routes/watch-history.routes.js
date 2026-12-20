import { Router } from "express";

import {
    getWatchHistory,
    recordPlaybackProgress
} from "../controllers/watch-history.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";

const watchHistoryRouter = Router();

watchHistoryRouter.get("/", verifyJWT, getWatchHistory);
watchHistoryRouter.post(
    "/videos/:videoId/progress",
    verifyJWT,
    recordPlaybackProgress
);

export default watchHistoryRouter;
