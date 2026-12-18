import { Router } from "express";

import {
    addVideoToPlaylist,
    createPlaylist,
    deletePlaylist,
    getPlaylistById,
    getUserPlaylists,
    removeVideoFromPlaylist,
    updatePlaylist
} from "../controllers/playlist.controller.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";

const playlistRouter = Router();

playlistRouter.get("/", verifyJWT, getUserPlaylists);
playlistRouter.post("/", verifyJWT, createPlaylist);
playlistRouter.put(
    "/:playlistId/videos/:videoId",
    verifyJWT,
    addVideoToPlaylist
);
playlistRouter.delete(
    "/:playlistId/videos/:videoId",
    verifyJWT,
    removeVideoFromPlaylist
);
playlistRouter.get("/:playlistId", verifyJWT, getPlaylistById);
playlistRouter.patch("/:playlistId", verifyJWT, updatePlaylist);
playlistRouter.delete("/:playlistId", verifyJWT, deletePlaylist);

export default playlistRouter;
