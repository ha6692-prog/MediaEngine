import { Router } from "express";

import {
    getLikedVideos,
    setLikeState
} from "../controllers/like.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";

const likeRouter = Router();

likeRouter.get("/videos", verifyJWT, getLikedVideos);
likeRouter.put("/:targetType/:targetId", verifyJWT, setLikeState);

export default likeRouter;
