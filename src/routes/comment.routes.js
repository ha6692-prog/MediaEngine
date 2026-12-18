import { Router } from "express";

import {
    addComment,
    deleteComment,
    getVideoComments,
    updateComment
} from "../controllers/comment.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";

const commentRouter = Router();

commentRouter.get("/video/:videoId", getVideoComments);
commentRouter.post("/video/:videoId", verifyJWT, addComment);
commentRouter.patch("/:commentId", verifyJWT, updateComment);
commentRouter.delete("/:commentId", verifyJWT, deleteComment);

export default commentRouter;
