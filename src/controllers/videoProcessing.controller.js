import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { extname } from "node:path";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

import {
    MAX_VIDEO_DURATION_SECONDS,
    MAX_VIDEO_SOURCE_BYTES,
    MAX_VIDEO_WIDTH,
    MAX_VIDEO_HEIGHT
} from "../config/videoProcessing.config.js";
import {
    VIDEO_PROCESSING_STATUS,
    Video
} from "../models/video.model.js";
import {
    getVideoMetadata
} from "../services/ffmpeg.service.js";
import {
    createVideoJobId
} from "../services/videoJob.service.js";
import {
    submitProcessingIntent
} from "../services/videoIntent.service.js";
import {
    createAuthenticatedCloudinaryUrl,
    deleteFromCloudinary,
    uploadOnCloudinary
} from "../utils/cloudinary.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { User } from "../models/user.model.js";
import {
    getLocalHlsFile
} from "../services/hlsStorage.service.js";
import {
    JWT_AUDIENCE,
    JWT_ISSUER
} from "../config/security.config.js";

const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 5_000;

const isObjectId = (value) =>
    typeof value === "string"
    && /^[a-f\d]{24}$/i.test(value)
    && mongoose.Types.ObjectId.isValid(value);

const digestIdempotencyKey = (value) =>
    createHash("sha256").update(value).digest("hex");

const digestUploadFile = (filePath) => new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(hash.digest("hex")));
});

const findVideoByIdempotencyKey = (ownerId, keyHash) =>
    Video.findOne({ owner: ownerId, idempotencyKeyHash: keyHash })
        .select(
            "+processingStatus +processingProgress +processingVersion " +
            "+idempotencyRequestHash"
        )
        .lean()
        .exec();

const acceptedUploadResponse = (video, duplicate, queuePending = false) =>
    new ApiResponse(
        202,
        {
            videoId: String(video._id),
            status: video.processingStatus,
            progress: video.processingProgress ?? 0,
            processingVersion: video.processingVersion,
            duplicate,
            queuePending
        },
        "Video accepted for asynchronous processing"
    );

const removeUploadedSource = async (asset) => {
    if (!asset?.public_id) return;
    const result = await deleteFromCloudinary(
        asset.public_id,
        "video",
        { accessMode: "authenticated" }
    );
    if (result?.result !== "ok") {
        throw new Error("Could not remove an unreferenced source video");
    }
};

const removeTemporaryUpload = async (filePath) => {
    if (!filePath) return;
    try {
        await unlink(filePath);
    } catch (error) {
        if (error?.code !== "ENOENT") {
            console.error(
                "Video upload temporary cleanup failed:",
                error?.code || error?.name || "UnknownError"
            );
        }
    }
};

export const uploadVideo = asyncHandler(async (req, res) => {
    const filePath = req.file?.path;
    let uploadedSource;
    let videoCreated = false;

    try {
        const idempotencyKey = req.get("Idempotency-Key");
        if (
            typeof idempotencyKey !== "string"
            || idempotencyKey.length < 8
            || idempotencyKey.length > 128
            || !/^[\x21-\x7e]+$/.test(idempotencyKey)
        ) {
            throw new ApiError(
                400,
                "Idempotency-Key must contain 8 to 128 visible ASCII characters"
            );
        }
        if (!filePath || !req.file) {
            throw new ApiError(400, "A video file is required");
        }
        const { title, description } = req.body ?? {};
        if (
            typeof title !== "string"
            || !title.trim()
            || title.trim().length > MAX_TITLE_LENGTH
            || typeof description !== "string"
            || !description.trim()
            || description.trim().length > MAX_DESCRIPTION_LENGTH
        ) {
            throw new ApiError(
                400,
                "Title and description are required and must be within length limits"
            );
        }
        if (
            !Number.isSafeInteger(req.file.size)
            || req.file.size < 1
            || req.file.size > MAX_VIDEO_SOURCE_BYTES
        ) {
            throw new ApiError(413, "Video file exceeds the configured size limit");
        }

        const keyHash = digestIdempotencyKey(idempotencyKey);
        const contentHash = await digestUploadFile(filePath);
        const requestHash = createHash("sha256")
            .update(JSON.stringify([
                title.trim(),
                description.trim(),
                contentHash
            ]))
            .digest("hex");
        const existing = await findVideoByIdempotencyKey(
            req.user._id,
            keyHash
        );
        if (existing) {
            if (existing.idempotencyRequestHash !== requestHash) {
                throw new ApiError(
                    409,
                    "Idempotency-Key was already used for a different upload"
                );
            }
            return res.status(202).json(
                acceptedUploadResponse(existing, true)
            );
        }

        const metadata = await getVideoMetadata(filePath);
        if (
            !Number.isFinite(metadata.duration)
            || metadata.duration <= 0
            || metadata.duration > MAX_VIDEO_DURATION_SECONDS
        ) {
            throw new ApiError(
                400,
                "Video duration is outside the configured processing limits"
            );
        }
        if (
            metadata.width > MAX_VIDEO_WIDTH
            || metadata.height > MAX_VIDEO_HEIGHT
        ) {
            throw new ApiError(
                400,
                "Video resolution is outside the configured processing limits"
            );
        }

        uploadedSource = await uploadOnCloudinary(filePath, {
            accessMode: "authenticated"
        });
        if (
            uploadedSource?.resource_type !== "video"
            || typeof uploadedSource.secure_url !== "string"
            || !uploadedSource.secure_url.startsWith("https://")
            || typeof uploadedSource.public_id !== "string"
            || !uploadedSource.public_id
            || typeof uploadedSource.format !== "string"
        ) {
            throw new ApiError(502, "Stored video source could not be verified");
        }

        const videoId = new mongoose.Types.ObjectId();
        const processingVersion = 1;
        const processingJobId = createVideoJobId(
            String(videoId),
            processingVersion
        );
        let video;
        try {
            video = await Video.create({
                _id: videoId,
                videoFile: uploadedSource.secure_url,
                videoFilePublicId: null,
                videoFileFormat: null,
                thumbnail: null,
                title: title.trim(),
                description: description.trim(),
                duration: metadata.duration,
                isPublished: false,
                processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
                processingProgress: 0,
                processingVersion,
                processingJobId,
                processingError: null,
                processingStartedAt: null,
                processingCompletedAt: null,
                sourceVideoUrl: uploadedSource.secure_url,
                sourceVideoPublicId: uploadedSource.public_id,
                sourceVideoFormat: uploadedSource.format,
                idempotencyKeyHash: keyHash,
                idempotencyRequestHash: requestHash,
                processingIntent: {
                    status: "PENDING",
                    processingVersion,
                    processingJobId,
                    createdAt: new Date(),
                    lastSubmittedAt: null,
                    nextAttemptAt: null,
                    attempts: 0
                },
                owner: req.user._id
            });
            videoCreated = true;
        } catch (error) {
            if (error?.code === 11000) {
                const racedRequest = await findVideoByIdempotencyKey(
                    req.user._id,
                    keyHash
                );
                if (racedRequest) {
                    if (racedRequest.idempotencyRequestHash !== requestHash) {
                        throw new ApiError(
                            409,
                            "Idempotency-Key was already used for a different upload"
                        );
                    }
                    await removeUploadedSource(uploadedSource);
                    uploadedSource = undefined;
                    return res.status(202).json(
                        acceptedUploadResponse(racedRequest, true)
                    );
                }
            }
            throw error;
        }

        let queuePending = false;
        try {
            const submission = await submitProcessingIntent({
                videoId: String(video._id),
                processingVersion,
                processingJobId,
                correlationId: req.correlationId
            });
            queuePending = !submission.submitted;
        } catch (error) {
            queuePending = true;
            console.error(
                "Video processing intent remains pending:",
                error?.code || error?.name || "QueueError"
            );
        }

        return res.status(202).json(
            acceptedUploadResponse(video, false, queuePending)
        );
    } catch (error) {
        if (uploadedSource && !videoCreated) {
            try {
                await removeUploadedSource(uploadedSource);
            } catch (cleanupError) {
                throw new AggregateError(
                    [error, cleanupError],
                    "Video upload failed and its stored source could not be removed"
                );
            }
        }
        throw error;
    } finally {
        await removeTemporaryUpload(filePath);
    }
});

export const getVideoProcessingStatus = asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const video = await Video.findOne({
        _id: req.params.videoId,
        owner: req.user._id
    })
        .select(
            "owner +processingStatus +processingProgress +processingVersion " +
            "+processingJobId +processingError +processingStartedAt " +
            "+processingCompletedAt +processingIntent"
        )
        .lean()
        .exec();
    if (!video) {
        throw new ApiError(404, "Video not found");
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                videoId: String(video._id),
                status: video.processingStatus,
                progress: video.processingProgress,
                processingVersion: video.processingVersion,
                startedAt: video.processingStartedAt,
                completedAt: video.processingCompletedAt,
                error: video.processingError,
                queueIntent: video.processingIntent?.status ?? null
            },
            "Video processing status retrieved"
        )
    );
});

export const retryVideoProcessing = asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const video = await Video.findOne({
        _id: req.params.videoId,
        owner: req.user._id,
        isPublished: false,
        processingStatus: VIDEO_PROCESSING_STATUS.FAILED
    })
        .select("+processingVersion +processingStatus +sourceVideoUrl")
        .lean()
        .exec();
    if (!video) {
        throw new ApiError(409, "Only failed unpublished videos can be retried");
    }

    const currentVersion = Number.isSafeInteger(video.processingVersion)
        ? video.processingVersion
        : 0;
    const processingVersion = currentVersion + 1;
    if (!Number.isSafeInteger(processingVersion)) {
        throw new ApiError(409, "Video processing version is exhausted");
    }
    const processingJobId = createVideoJobId(
        String(video._id),
        processingVersion
    );
    const now = new Date();
    const versionFilter = video.processingVersion === undefined
        ? { processingVersion: { $exists: false } }
        : { processingVersion: video.processingVersion };
    const update = await Video.updateOne(
        {
            _id: video._id,
            owner: req.user._id,
            isPublished: false,
            processingStatus: VIDEO_PROCESSING_STATUS.FAILED,
            ...versionFilter
        },
        {
            $set: {
                processingStatus: VIDEO_PROCESSING_STATUS.QUEUED,
                processingProgress: 0,
                processingVersion,
                processingJobId,
                processingError: null,
                processingStartedAt: null,
                processingCompletedAt: null,
                processingOwner: null,
                processingLeaseExpiresAt: null,
                processingIntent: {
                    status: "PENDING",
                    processingVersion,
                    processingJobId,
                    createdAt: now,
                    lastSubmittedAt: null,
                    nextAttemptAt: null,
                    attempts: 0
                }
            }
        },
        { runValidators: true }
    ).exec();
    if (update.modifiedCount !== 1) {
        throw new ApiError(409, "Video processing state changed; retry again");
    }

    let queuePending = false;
    try {
        const submission = await submitProcessingIntent({
            videoId: String(video._id),
            processingVersion,
            processingJobId,
            correlationId: req.correlationId
        });
        queuePending = !submission.submitted;
    } catch (error) {
        queuePending = true;
        console.error(
            "Video retry intent remains pending:",
            error?.code || error?.name || "QueueError"
        );
    }

    return res.status(202).json(
        new ApiResponse(
            202,
            {
                videoId: String(video._id),
                status: VIDEO_PROCESSING_STATUS.QUEUED,
                progress: 0,
                processingVersion,
                queuePending
            },
            "Video retry accepted"
        )
    );
});

export const getAvailableVideoVariants = asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const video = await Video.findById(req.params.videoId)
        .select(
            "owner isPublished videoFile thumbnail thumbnailPublicId " +
            "thumbnailFormat hlsPlaybackUrl +processingStatus " +
            "+videoVariants +hlsVariants"
        )
        .lean()
        .exec();
    if (
        !video
        || (!video.isPublished && String(video.owner) !== String(req.user._id))
    ) {
        throw new ApiError(404, "Video not found");
    }
    if (
        video.processingStatus !== VIDEO_PROCESSING_STATUS.READY
        && video.processingStatus !== VIDEO_PROCESSING_STATUS.SIMULATED
        && video.processingStatus !== undefined
    ) {
        throw new ApiError(409, "Video is not ready for playback");
    }

    const variants = (video.videoVariants ?? []).map((variant) => ({
        resolution: variant.resolution,
        width: variant.width,
        height: variant.height,
        duration: variant.duration,
        codec: variant.codec,
        bitrate: variant.bitrate,
        fileSize: variant.fileSize,
        hasAudio: variant.hasAudio,
        url: createAuthenticatedCloudinaryUrl(
            variant.storageId,
            "video",
            variant.format
        )
    }));
    const thumbnailUrl = video.thumbnailPublicId
        ? createAuthenticatedCloudinaryUrl(
            video.thumbnailPublicId,
            "image",
            video.thumbnailFormat || "jpg"
        )
        : video.thumbnail;

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                videoId: String(video._id),
                thumbnail: thumbnailUrl,
                hlsPlaybackUrl: video.hlsPlaybackUrl,
                hlsVariants: video.hlsVariants ?? [],
                variants
            },
            "Available video variants retrieved"
        )
    );
});

const getOptionalRequestUser = async (req) => {
    const cookieToken = req.cookies?.accessToken
        ?? (() => {
            const cookies = req.headers?.cookie;
            if (typeof cookies !== "string") return undefined;
            const match = cookies.split(";")
                .map((entry) => entry.trim())
                .find((entry) => entry.startsWith("accessToken="));
            if (!match) return undefined;
            try {
                return decodeURIComponent(match.slice(match.indexOf("=") + 1));
            } catch {
                return match.slice(match.indexOf("=") + 1);
            }
        })();
    const authorization = req.headers?.authorization;
    const bearerToken = typeof authorization === "string"
        && /^Bearer\s+/i.test(authorization)
        ? authorization.replace(/^Bearer\s+/i, "").trim()
        : undefined;
    const token = cookieToken || bearerToken;
    if (!token || !process.env.ACCESS_TOKEN_SECRET) return null;

    try {
        const decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, {
            algorithms: ["HS256"],
            ...(JWT_ISSUER ? { issuer: JWT_ISSUER } : {}),
            ...(JWT_AUDIENCE ? { audience: JWT_AUDIENCE } : {})
        });
        if (
            typeof decoded !== "object"
            || typeof decoded._id !== "string"
            || !mongoose.Types.ObjectId.isValid(decoded._id)
        ) {
            return null;
        }
        return await User.findById(decoded._id).select("_id").lean().exec();
    } catch {
        return null;
    }
};

const deliverHlsFile = async (req, res, relativePath) => {
    if (!isObjectId(req.params.videoId)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const video = await Video.findById(req.params.videoId)
        .select(
            "owner isPublished hlsStorageId hlsPlaybackUrl " +
            "+processingStatus"
        )
        .lean()
        .exec();
    if (!video || !video.hlsStorageId) {
        throw new ApiError(404, "HLS media not found");
    }

    const owner = await getOptionalRequestUser(req);
    if (
        !video.isPublished
        && (!owner || String(owner._id) !== String(video.owner))
    ) {
        throw new ApiError(404, "HLS media not found");
    }
    if (
        video.processingStatus !== VIDEO_PROCESSING_STATUS.READY
        && video.processingStatus !== undefined
    ) {
        throw new ApiError(404, "HLS media is not ready");
    }

    let filePath;
    try {
        filePath = getLocalHlsFile(video.hlsStorageId, relativePath);
    } catch {
        throw new ApiError(404, "HLS media not found");
    }

    let details;
    try {
        details = await stat(filePath);
    } catch {
        throw new ApiError(404, "HLS media not found");
    }
    if (!details.isFile() || details.size === 0) {
        throw new ApiError(404, "HLS media not found");
    }

    const extension = extname(filePath).toLowerCase();
    if (extension === ".m3u8") {
        res.setHeader(
            "Content-Type",
            "application/vnd.apple.mpegurl"
        );
        res.setHeader(
            "Cache-Control",
            video.isPublished
                ? "public, max-age=30, must-revalidate"
                : "private, no-store"
        );
    } else if (extension === ".ts") {
        res.setHeader("Content-Type", "video/mp2t");
        res.setHeader(
            "Cache-Control",
            video.isPublished
                ? "public, max-age=30, must-revalidate"
                : "private, no-store"
        );
    } else {
        throw new ApiError(404, "HLS media not found");
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.sendFile(filePath);
};

export const deliverHlsMaster = asyncHandler(async (req, res) => {
    await deliverHlsFile(req, res, "master.m3u8");
});

export const deliverHlsAsset = asyncHandler(async (req, res) => {
    const variant = req.params.variant;
    const asset = req.params.asset;
    if (
        !/^(?:360|480|720|1080|1440|2160)p$/i.test(variant)
        || !/^(?:index\.m3u8|segment-\d{5}\.ts)$/.test(asset)
    ) {
        throw new ApiError(404, "HLS media not found");
    }
    await deliverHlsFile(
        req,
        res,
        `${variant.toLowerCase()}/${asset}`
    );
});
