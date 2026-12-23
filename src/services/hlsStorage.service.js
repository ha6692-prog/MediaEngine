import { cp, mkdir, rm } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";

import { HLS_STORAGE_DIR } from "../config/hls.config.js";

const safeStorageId = (videoId) => {
    if (
        typeof videoId !== "string"
        || !/^[a-f\d]{24}(?:-v[1-9]\d*-[a-f\d-]{36})?$/i.test(videoId)
    ) {
        throw new TypeError("HLS storage ID is invalid");
    }
    return videoId.toLowerCase();
};

export const storeLocalHls = async (
    videoId,
    sourceDirectory,
    { processingVersion, ownerId } = {}
) => {
    let storageId = safeStorageId(videoId);
    if (processingVersion !== undefined || ownerId !== undefined) {
        if (
            !Number.isSafeInteger(processingVersion)
            || processingVersion < 1
            || typeof ownerId !== "string"
            || !/^[a-f\d-]{36}$/i.test(ownerId)
        ) {
            throw new TypeError("HLS processing ownership is invalid");
        }
        storageId = safeStorageId(
            `${storageId}-v${processingVersion}-${ownerId}`
        );
    }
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
