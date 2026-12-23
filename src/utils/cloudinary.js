import { v2 as cloudinary } from "cloudinary";
import { unlink } from "node:fs/promises";

import { ApiError } from "./ApiError.js";

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

const storageTimeoutValue = process.env.MEDIA_STORAGE_TIMEOUT_MS?.trim();
const MEDIA_STORAGE_TIMEOUT_MS = storageTimeoutValue
    ? Number(storageTimeoutValue)
    : 60_000;
if (
    !Number.isSafeInteger(MEDIA_STORAGE_TIMEOUT_MS)
    || MEDIA_STORAGE_TIMEOUT_MS < 1_000
    || MEDIA_STORAGE_TIMEOUT_MS > 300_000
) {
    throw new RangeError(
        "MEDIA_STORAGE_TIMEOUT_MS must be an integer from 1000 to 300000"
    );
}

export const uploadOnCloudinary = async (
    localFilePath,
    { accessMode = "upload" } = {}
) => {
    if (typeof localFilePath !== "string" || !localFilePath.trim()) {
        throw new ApiError(400, "A temporary file path is required");
    }
    if (!["upload", "authenticated"].includes(accessMode)) {
        throw new TypeError("Cloudinary access mode is unsupported");
    }

    try {
        // Auto-detect the resource type so images and videos are supported.
        return await cloudinary.uploader.upload(localFilePath, {
            resource_type: "auto",
            type: accessMode,
            timeout: MEDIA_STORAGE_TIMEOUT_MS
        });
    } catch (error) {
        // Log only the error category so credentials or request details aren't exposed.
        console.error("Cloudinary upload failed:", error?.name || "UnknownError");
        throw new ApiError(502, "Cloudinary upload failed");
    } finally {
        try {
            await unlink(localFilePath);
        } catch (error) {
            // Temporary-file cleanup must not replace the upload result or error.
            console.warn(
                "Cloudinary temporary-file cleanup failed:",
                error?.code || error?.name || "UnknownError"
            );
        }
    }
};

export const createAuthenticatedCloudinaryUrl = (
    publicId,
    resourceType,
    format
) => {
    if (
        typeof publicId !== "string"
        || !publicId.trim()
        || !["image", "video"].includes(resourceType)
        || typeof format !== "string"
        || !/^[a-z\d]{2,8}$/i.test(format)
    ) {
        throw new ApiError(400, "A valid stored media identifier is required");
    }

    return cloudinary.url(publicId, {
        resource_type: resourceType,
        type: "authenticated",
        format,
        secure: true,
        sign_url: true
    });
};

export const deleteFromCloudinary = async (
    publicId,
    resourceType,
    { accessMode = "upload" } = {}
) => {
    if (
        typeof publicId !== "string" ||
        !publicId.trim() ||
        typeof resourceType !== "string" ||
        !resourceType.trim() ||
        !["upload", "authenticated"].includes(accessMode)
    ) {
        throw new ApiError(400, "A Cloudinary public ID and resource type are required");
    }

    try {
        return await cloudinary.uploader.destroy(publicId, {
            resource_type: resourceType,
            type: accessMode,
            timeout: MEDIA_STORAGE_TIMEOUT_MS
        });
    } catch (error) {
        console.error(
            "Cloudinary deletion failed:",
            error?.name || "UnknownError"
        );
        throw new ApiError(502, "Cloudinary deletion failed");
    }
};

export default uploadOnCloudinary;
