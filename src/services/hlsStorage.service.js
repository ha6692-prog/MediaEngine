import { cp, mkdir, rm } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";

import { HLS_STORAGE_DIR } from "../config/hls.config.js";

const safeStorageId = (videoId) => {
    if (
        typeof videoId !== "string"
        || !/^[a-f\d]{24}$/i.test(videoId)
    ) {
        throw new TypeError("HLS storage ID must be a MongoDB ObjectId");
    }
    return videoId.toLowerCase();
};

export const storeLocalHls = async (videoId, sourceDirectory) => {
    const storageId = safeStorageId(videoId);
    const destination = join(HLS_STORAGE_DIR, storageId);
    await mkdir(HLS_STORAGE_DIR, { recursive: true });
    await rm(destination, { recursive: true, force: true });
    await mkdir(destination, { recursive: true });

    await cp(sourceDirectory, destination, {
        recursive: true,
        force: true,
        errorOnExist: false
    });
    return {
        provider: "local",
        storageId,
        directory: destination
    };
};

export const getLocalHlsFile = (storageId, relativePath) => {
    const safeId = safeStorageId(storageId);
    if (
        typeof relativePath !== "string"
        || relativePath.includes("\0")
        || relativePath.includes("\\")
        || relativePath.startsWith("/")
    ) {
        throw new TypeError("HLS file path is invalid");
    }

    const root = resolve(HLS_STORAGE_DIR, safeId);
    const filePath = resolve(root, relativePath);
    if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
        throw new TypeError("HLS file path escapes its storage directory");
    }
    return filePath;
};

export const deleteLocalHls = async (storageId) => {
    const safeId = safeStorageId(storageId);
    await rm(join(HLS_STORAGE_DIR, safeId), {
        recursive: true,
        force: true
    });
};
