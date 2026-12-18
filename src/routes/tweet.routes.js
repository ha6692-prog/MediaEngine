import { Router } from "express";

import {
    createTweet,
    deleteTweet,
    getTweetById,
    getTweets,
    updateTweet
} from "../controllers/tweet.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";

const tweetRouter = Router();

tweetRouter.get("/", getTweets);
tweetRouter.post("/", verifyJWT, createTweet);
tweetRouter.get("/:tweetId", getTweetById);
tweetRouter.patch("/:tweetId", verifyJWT, updateTweet);
tweetRouter.delete("/:tweetId", verifyJWT, deleteTweet);

export default tweetRouter;
