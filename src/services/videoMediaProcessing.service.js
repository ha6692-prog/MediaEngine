import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, join } from "node:path";

import {
    MAX_VIDEO_DURATION_SECONDS,
    MAX_VIDEO_SOURCE_BYTES,
    VIDEO_PROCESSING_TEMP_DIR,
    VIDEO_VARIANT_RESOLUTIONS
} from "../config/videoProcessing.config.js";
import { FFMPEG_RESOLUTIONS } from "../config/ffmpeg.config.js";
import { getVideoMetadata, generateThumbnail, transcodeVideo } from "./ffmpeg.service.js";
import { generateHls } from "./hls.service.js";
import {
    deleteLocalHls,
    storeLocalHls
} from "./hlsStorage.service.js";
import {
    createAuthenticatedCloudinaryUrl,
    deleteFromCloudinary,
    uploadOnCloudinary
} from "../utils/cloudinary.js";

const trustedCloudinarySource = (sourceUrl) => {
    let url;
    try {
        url = new URL(sourceUrl);
    } catch {
        throw new TypeError("Video source is not a trusted Cloudinary asset");
    }

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
    const cloudPath = `/${cloudName}/video/`;
    const deliveryType = url.pathname.startsWith(cloudPath)
        ? url.pathname.slice(cloudPath.length).split("/")[0]
        : "";
    if (
        !cloudName
        || url.protocol !== "https:"
        || url.hostname !== "res.cloudinary.com"
        || url.port
        || url.username
        || url.password
        || url.search
        || url.hash
        || !["upload", "authenticated"].includes(deliveryType)
    ) {
        throw new TypeError("Video source is not a trusted Cloudinary asset");
    }

    return url.href;
};

const downloadSourceVideo = async (sourceUrl, signal) => {
    const url = trustedCloudinarySource(sourceUrl);
    const response = await fetch(url, {
        redirect: "error",
        signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
            : AbortSignal.timeout(120_000)
    });
    if (!response.ok || !response.body) {
        throw new Error("Could not retrieve the stored source video");
    }

    const declaredLength = Number(response.headers.get("content-length"));
    if (
        Number.isFinite(declaredLength)
        && declaredLength > MAX_VIDEO_SOURCE_BYTES
    ) {
        throw new RangeError("Stored source video exceeds the configured size limit");
    }

    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (
        !contentType.startsWith("video/")
        && contentType !== "application/octet-stream"
    ) {
        throw new TypeError("Stored source asset is not a video");
    }

    await mkdir(VIDEO_PROCESSING_TEMP_DIR, { recursive: true });
    const directory = await mkdtemp(
        join(VIDEO_PROCESSING_TEMP_DIR, "source-")
    );
    const filePath = join(directory, "source-media");
    let receivedBytes = 0;
    const enforceSizeLimit = new Transform({
        transform(chunk, _encoding, callback) {
            receivedBytes += chunk.length;
            if (receivedBytes > MAX_VIDEO_SOURCE_BYTES) {
                callback(new RangeError(
                    "Stored source video exceeds the configured size limit"
                ));
                return;
            }
            callback(null, chunk);
        }
    });

    try {
        await pipeline(
            Readable.fromWeb(response.body),
            enforceSizeLimit,
            createWriteStream(filePath, { flags: "wx" }),
            { signal }
        );
        if (receivedBytes === 0) {
            throw new Error("Stored source video is empty");
        }
        return { directory, path: filePath };
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
};

const validateUploadedAsset = (asset, resourceType) => {
    if (
        asset?.resource_type !== resourceType
        || typeof asset.secure_url !== "string"
        || !asset.secure_url.startsWith("https://")
        || typeof asset.public_id !== "string"
        || !asset.public_id
    ) {
        throw new Error(`Could not persist processed ${resourceType} media`);
    }
};

const deleteUploadedAsset = async (publicId, resourceType) => {
    const result = await deleteFromCloudinary(
        publicId,
        resourceType,
        { accessMode: "authenticated" }
    );
    if (result?.result !== "ok") {
        throw new Error(`Could not remove incomplete ${resourceType} media`);
    }
};

const cloudinaryStorage = Object.freeze({
    downloadSource: async (video, signal) => {
        const sourceUrl = video.sourceVideoPublicId
            ? createAuthenticatedCloudinaryUrl(
                video.sourceVideoPublicId,
                "video",
                video.sourceVideoFormat || "mp4"
            )
            : video.sourceVideoUrl;
        return downloadSourceVideo(sourceUrl, signal);
    },
    upload: (filePath) => uploadOnCloudinary(filePath, {
        accessMode: "authenticated"
    }),
    delete: deleteUploadedAsset
});

const validateStorageAdapter = (storage) => {
    if (
        !storage
        || typeof storage.downloadSource !== "function"
        || typeof storage.upload !== "function"
        || typeof storage.delete !== "function"
    ) {
        throw new TypeError("Video storage adapter is invalid");
    }
};

export const discardProcessedVideoMedia = async (
    media,
    { storage = cloudinaryStorage } = {}
) => {
    validateStorageAdapter(storage);
    const cleanupResults = await Promise.allSettled([
        media?.videoFilePublicId
            ? storage.delete(media.videoFilePublicId, "video")
            : Promise.resolve(),
        media?.thumbnailPublicId
            ? storage.delete(media.thumbnailPublicId, "image")
            : Promise.resolve(),
        media?.hlsStorageId
            ? deleteLocalHls(media.hlsStorageId)
            : Promise.resolve()
    ]);
    if (cleanupResults.some((result) => result.status === "rejected")) {
        throw new Error("Could not remove uncommitted processed media");
    }
};

export const processVideoMedia = async (
    video,
    {
        onProgress,
        signal,
        storage = cloudinaryStorage,
        processingVersion,
        ownerId,
        encoderMode,
        allowCpuFallback
    } = {}
) => {
    validateStorageAdapter(storage);
    let source;
    let thumbnailPath;
    let uploadedThumbnail;
    let result;
    let processingError;
    const uploadedAssets = [];
    const variants = [];
    const outputDirectories = new Set();
    let hlsResult;
    let hlsStorageId;

    try {
        await onProgress?.(5);
        source = await storage.downloadSource(video, signal);
        const sourceMetadata = await getVideoMetadata(source.path);
        if (sourceMetadata.duration > MAX_VIDEO_DURATION_SECONDS) {
            throw new RangeError(
                "Source video exceeds the configured duration limit"
            );
        }

        await onProgress?.(9);
        const sortedResolutions = [...VIDEO_VARIANT_RESOLUTIONS].sort(
            (left, right) =>
                FFMPEG_RESOLUTIONS[left].height
                - FFMPEG_RESOLUTIONS[right].height
        );
        const applicableResolutions = sortedResolutions.filter(
            (resolution) =>
                FFMPEG_RESOLUTIONS[resolution].height <= sourceMetadata.height
        );
        const targetResolutions = applicableResolutions.length > 0
            ? applicableResolutions
            : [sortedResolutions[0]];

        for (const [index, targetResolution] of targetResolutions.entries()) {
            const progressStart = 10 + index * 75 / targetResolutions.length;
            const progressWidth = 75 / targetResolutions.length;
            const transcodedPath = await transcodeVideo(source.path, {
                resolution: targetResolution,
                signal,
                encoderMode,
                allowCpuFallback,
                onProgress: (progress) => onProgress?.(
                    Math.floor(
                        progressStart
                        + (progress - 10) / 84 * progressWidth
                    )
                )
            });
            outputDirectories.add(dirname(transcodedPath));
            const outputMetadata = await getVideoMetadata(transcodedPath);
            const uploadedVariant = await storage.upload(
                transcodedPath,
                "video"
            );
            uploadedAssets.push({
                asset: uploadedVariant,
                resourceType: "video"
            });
            validateUploadedAsset(uploadedVariant, "video");
            variants.push({
                resolution: `${outputMetadata.height}p`,
                targetResolution,
                format: uploadedVariant.format || "mp4",
                width: outputMetadata.width,
                height: outputMetadata.height,
                duration: outputMetadata.duration,
                codec: outputMetadata.codec,
                container: outputMetadata.container,
                audioCodec: outputMetadata.audioCodec,
                bitrate: outputMetadata.bitrate,
                fileSize: outputMetadata.fileSize,
                hasAudio: outputMetadata.hasAudio,
                storageId: uploadedVariant.public_id,
                storageUrl: uploadedVariant.secure_url
            });
            await rm(dirname(transcodedPath), { recursive: true, force: true });
            outputDirectories.delete(dirname(transcodedPath));
        }

        const bestVariant = variants.reduce(
            (best, variant) =>
                !best || variant.height > best.height ? variant : best,
            null
        );
        await onProgress?.(95);
        hlsResult = await generateHls(source.path, {
            resolutions: targetResolutions,
            signal,
            encoderMode,
            allowCpuFallback
        });
        const storedHls = await storeLocalHls(
            String(video._id),
            hlsResult.directory,
            processingVersion === undefined && ownerId === undefined
                ? undefined
                : { processingVersion, ownerId }
        );
        hlsStorageId = storedHls.storageId;
        thumbnailPath = await generateThumbnail(source.path, { signal });
        uploadedThumbnail = await storage.upload(thumbnailPath, "image");
        uploadedAssets.push({ asset: uploadedThumbnail, resourceType: "image" });
        validateUploadedAsset(uploadedThumbnail, "image");
        await onProgress?.(98);

        result = {
            videoFile: bestVariant.storageUrl,
            videoFilePublicId: bestVariant.storageId,
            videoFileFormat: bestVariant.format,
            thumbnail: uploadedThumbnail.secure_url,
            thumbnailPublicId: uploadedThumbnail.public_id,
            thumbnailFormat: uploadedThumbnail.format || "jpg",
            duration: sourceMetadata.duration,
            videoVariants: variants,
            hlsPlaybackUrl:
                `/api/v1/videos/${String(video._id)}/hls/master.m3u8`,
            hlsStorageId: storedHls.storageId,
            hlsVariants: hlsResult.variants,
            mediaMetadata: {
                width: bestVariant.width,
                height: bestVariant.height,
                codec: bestVariant.codec,
                container: bestVariant.container,
                fileSize: bestVariant.fileSize,
                hasAudio: bestVariant.hasAudio,
                audioCodec: bestVariant.audioCodec
            }
        };
    } catch (error) {
        processingError = error;
    }

    const cleanupErrors = [];
    const directories = new Set([
        source?.directory,
        thumbnailPath ? dirname(thumbnailPath) : null,
        hlsResult?.directory ?? null,
        ...outputDirectories
    ].filter(Boolean));
    for (const directory of directories) {
        try {
            await rm(directory, { recursive: true, force: true });
        } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
        }
    }

    if (processingError || cleanupErrors.length > 0) {
        if (hlsStorageId) {
            try {
                await deleteLocalHls(hlsStorageId);
            } catch (cleanupError) {
                cleanupErrors.push(cleanupError);
            }
        }
        for (const { asset, resourceType } of uploadedAssets) {
            if (!asset?.public_id) continue;
            try {
                await storage.delete(asset.public_id, resourceType);
            } catch (cleanupError) {
                cleanupErrors.push(cleanupError);
            }
        }

        const cause = processingError
            ? new AggregateError(
                [processingError, ...cleanupErrors],
                "Video processing or cleanup failed"
            )
            : new AggregateError(cleanupErrors, "Temporary media cleanup failed");
        const safeError = new Error(
            processingError?.code === "PROCESS_TIMEOUT"
                ? "Video processing timed out"
                : "Video processing failed",
            { cause }
        );
        if (processingError?.code) safeError.code = processingError.code;
        throw safeError;
    }

    return result;
};
