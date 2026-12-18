import { Router } from "express";

import {
    getChannelSubscribers,
    getSubscribedChannels,
    updateSubscriptionState
} from "../controllers/subscription.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";

const subscriptionRouter = Router();

subscriptionRouter.patch(
    "/channels/:channelId",
    verifyJWT,
    updateSubscriptionState
);
subscriptionRouter.get(
    "/channels/:channelId/subscribers",
    getChannelSubscribers
);
subscriptionRouter.get("/me/channels", verifyJWT, getSubscribedChannels);

export default subscriptionRouter;
