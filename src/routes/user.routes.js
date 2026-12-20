import { Router } from "express";

import {
    changeCurrentPassword,
    getCurrentUser,
    getUserChannelProfile,
    loginUser,
    logoutUser,
    refreshAccessToken,
    registerUser,
    updateAccountDetails,
    updateUserAvatar,
    updateUserCoverImage
} from "../controllers/user.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";
import { upload } from "../middlewares/multer.middleware.js";
import { RATE_LIMIT_POLICIES } from "../config/rateLimit.config.js";
import { createRateLimiter } from "../middlewares/rateLimit.middleware.js";

const userRouter = Router();

const registrationRateLimiter = createRateLimiter(
    RATE_LIMIT_POLICIES.registration
);
const loginRateLimiter = createRateLimiter(RATE_LIMIT_POLICIES.login);
const refreshTokenRateLimiter = createRateLimiter(
    RATE_LIMIT_POLICIES.refreshToken
);
const authenticatedUploadRateLimiter = createRateLimiter(
    RATE_LIMIT_POLICIES.authenticatedUpload
);

userRouter.post(
    "/register",
    registrationRateLimiter,
    upload.fields([
        { name: "avatar", maxCount: 1 },
        { name: "coverImage", maxCount: 1 }
    ]),
    registerUser
);

userRouter.get("/current-user", verifyJWT, getCurrentUser);
userRouter.post("/login", loginRateLimiter, loginUser);
userRouter.post("/logout", verifyJWT, logoutUser);
userRouter.post("/refresh-token", refreshTokenRateLimiter, refreshAccessToken);
userRouter.post("/change-password", verifyJWT, changeCurrentPassword);
userRouter.patch("/update-account", verifyJWT, updateAccountDetails);
userRouter.patch(
    "/avatar",
    verifyJWT,
    authenticatedUploadRateLimiter,
    upload.single("avatar"),
    updateUserAvatar
);
userRouter.patch(
    "/cover-image",
    verifyJWT,
    authenticatedUploadRateLimiter,
    upload.single("coverImage"),
    updateUserCoverImage
);
userRouter.get("/channel/:username", getUserChannelProfile);

export default userRouter;
