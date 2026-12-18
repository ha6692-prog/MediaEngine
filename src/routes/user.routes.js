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

const userRouter = Router();

userRouter.post(
    "/register",
    upload.fields([
        { name: "avatar", maxCount: 1 },
        { name: "coverImage", maxCount: 1 }
    ]),
    registerUser
);

userRouter.get("/current-user", verifyJWT, getCurrentUser);
userRouter.post("/login", loginUser);
userRouter.post("/logout", verifyJWT, logoutUser);
userRouter.post("/refresh-token", refreshAccessToken);
userRouter.post("/change-password", verifyJWT, changeCurrentPassword);
userRouter.patch("/update-account", verifyJWT, updateAccountDetails);
userRouter.patch(
    "/avatar",
    verifyJWT,
    upload.single("avatar"),
    updateUserAvatar
);
userRouter.patch(
    "/cover-image",
    verifyJWT,
    upload.single("coverImage"),
    updateUserCoverImage
);
userRouter.get("/channel/:username", getUserChannelProfile);

export default userRouter;
