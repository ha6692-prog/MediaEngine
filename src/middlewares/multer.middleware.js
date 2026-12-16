import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import multer from "multer";

import { ApiError } from "../utils/ApiError.js";

const tempDirectory = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../public/temp"
);

const allowedTypes = new Map([
    ["image/jpeg", new Set([".jpg", ".jpeg"])],
    ["image/png", new Set([".png"])],
    ["image/webp", new Set([".webp"])]
]);

const storage = multer.diskStorage({
    destination: (_req, _file, callback) => {
        mkdir(tempDirectory, { recursive: true })
            .then(() => callback(null, tempDirectory), callback);
    },
    filename: (_req, file, callback) => {
        callback(null, `${randomUUID()}${extname(file.originalname)}`);
    }
});

export const upload = multer({
    storage,
    limits: {
        fileSize: 5 * 1024 * 1024,
        files: 2
    },
    fileFilter: (_req, file, callback) => {
        const extensions = allowedTypes.get(file.mimetype);
        const extension = extname(file.originalname).toLowerCase();

        if (!extensions || !extensions.has(extension)) {
            return callback(new ApiError(400, "Unsupported file type"));
        }

        return callback(null, true);
    }
});

export default upload;
