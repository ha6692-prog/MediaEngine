import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import multer from "multer";

import { MAX_VIDEO_SOURCE_BYTES, VIDEO_PROCESSING_TEMP_DIR } from "../config/videoProcessing.config.js";
import { ApiError } from "../utils/ApiError.js";

const videoExtensions = new Map([
    ["video/mp4", ".mp4"],
    ["video/quicktime", ".mov"],
    ["video/webm", ".webm"],
    ["video/x-matroska", ".mkv"],
    ["video/mpeg", ".mpeg"],
    ["video/x-msvideo", ".avi"]
]);

const storage = multer.diskStorage({
    destination: (_req, _file, callback) => {
        mkdir(VIDEO_PROCESSING_TEMP_DIR, { recursive: true })
            .then(() => callback(null, VIDEO_PROCESSING_TEMP_DIR), callback);
    },
    filename: (_req, file, callback) => {
        const extension = videoExtensions.get(file.mimetype);
        callback(null, `${randomUUID()}${extension}`);
    }
});

export const uploadVideoFile = multer({
    storage,
    limits: {
        fileSize: MAX_VIDEO_SOURCE_BYTES,
        files: 1,
        fields: 4,
        parts: 5
    },
    fileFilter: (_req, file, callback) => {
        if (!videoExtensions.has(file.mimetype)) {
            callback(new ApiError(400, "Unsupported video media type"));
            return;
        }
        callback(null, true);
    }
}).single("video");

